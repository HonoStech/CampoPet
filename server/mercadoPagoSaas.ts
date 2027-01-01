/**
 * Conversa com o Mercado Pago da plataforma, que cobra a assinatura do CampoPet.
 * As vendas das lojas usam a conta de cada lojista e ficam em `paymentAdapters.ts`.
 */
import { logStructured } from './logger.ts';
import { PaymentError, verifyMercadoPagoSignature } from './paymentAdapters.ts';

const DAY_MS = 86_400_000;
/** Prazo para escolher o meio de pagamento no link. */
export const CHECKOUT_LINK_DAYS = 3;
/** Vencimento do Pix e do boleto gerados no link: quem gera no último dia ainda tem 3 dias, como o Mercado Pago recomenda. */
export const CHECKOUT_DUE_DAYS = 6;
/** Por quantos dias o Mercado Pago tenta de novo a cobrança automática recusada. */
export const CARD_RETRY_DAYS = 10;
/** Depois deste prazo, contado da aprovação, o Mercado Pago não devolve mais o pagamento. */
export const REFUND_LIMIT_DAYS = 180;

export function getMpSaasConfig() {
  return {
    accessToken: (process.env.MERCADOPAGO_SAAS_ACCESS_TOKEN || '').trim(),
    webhookSecret: (process.env.MERCADOPAGO_WEBHOOK_SECRET || '').trim(),
    baseUrl: (process.env.MERCADOPAGO_BASE_URL || 'https://api.mercadopago.com')
      .replace(/\/+$/, '')
      .replace(/\/v1$/, ''),
    appUrl: (process.env.APP_URL || '').trim().replace(/\/+$/, ''),
    timeoutMs: Math.max(2000, Number(process.env.MERCADOPAGO_TIMEOUT_MS || 9000)),
  };
}

export function verifySaasMercadoPagoWebhookSignature(options: {
  xSignature: string | undefined;
  xRequestId: string | undefined;
  dataId: string;
  secret?: string;
}): boolean {
  const secret = (options.secret || getMpSaasConfig().webhookSecret || '').trim();
  // Sem segredo configurado, a confirmação depende só da consulta à API oficial.
  if (!secret) return true;
  return verifyMercadoPagoSignature({ ...options, secret });
}

/** O Mercado Pago recusou ou não respondeu. `refused` diz que ele respondeu e não fez; sem resposta, ele pode ter feito. */
export class MercadoPagoError extends PaymentError {
  readonly refused: boolean;

  constructor(message: string, refused: boolean) {
    super(502, 'BILLING_PROVIDER_ERROR', message);
    this.refused = refused;
  }
}

export async function requestMercadoPago<T>(
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  options: { body?: Record<string, unknown>; idempotencyKey?: string; headers?: Record<string, string>; correlationId: string; failure?: string },
): Promise<{ status: number; data: T }> {
  const cfg = getMpSaasConfig();
  let status = 0;
  let mpError = '';
  try {
    const res = await fetch(`${cfg.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.accessToken}`,
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.idempotencyKey ? { 'X-Idempotency-Key': options.idempotencyKey } : {}),
        ...options.headers,
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    status = res.status;
    if (res.ok || res.status === 404) {
      return { status: res.status, data: (await res.json().catch(() => ({}))) as T };
    }
    // Só o código do erro vai para o registro: o resto do corpo pode repetir dados do comprador.
    const body = (await res.json().catch(() => ({}))) as { error?: unknown };
    mpError = String(body.error || '').replace(/[^\w-]/g, '').slice(0, 60);
  } catch (err) {
    logStructured('warn', 'saas_billing.mp_unreachable', options.correlationId, {
      errorName: err instanceof Error ? err.name : 'unknown',
    });
  }
  logStructured('error', 'saas_billing.mp_error', options.correlationId, { status, mpError });
  throw new MercadoPagoError(
    options.failure || 'Não recebemos a confirmação do Mercado Pago. Tente de novo em alguns minutos.',
    status >= 400 && status < 500 && status !== 408 && status !== 409,
  );
}

/** A documentação do Mercado Pago usa as duas grafias para a recorrência cancelada. */
export const isCanceledStatus = (status: string | undefined) => status === 'cancelled' || status === 'canceled';

const incompleteAnswer = () => new MercadoPagoError('O Mercado Pago respondeu sem os dados da cobrança. Tente de novo.', false);

/**
 * Endereço dos avisos pedido em cada cobrança. Ele passa na frente do cadastrado no painel do Mercado Pago, e só o do
 * painel vem com assinatura garantida. Por isso, com o segredo configurado, vale o do painel.
 */
function notificationUrl(origin: string): { notification_url?: string } {
  if (getMpSaasConfig().webhookSecret || !origin.startsWith('https://')) return {};
  return { notification_url: `${origin}/api/webhooks/mercadopago?source_news=webhooks` };
}

/** `invoiceId` vai como referência da cobrança, que aceita até 64 letras, números, hífens e sublinhados. */
export async function createPixCharge(params: {
  amountBrl: number;
  description: string;
  payerEmail: string;
  invoiceId: string;
  correlationId: string;
}): Promise<{ mpPaymentId: string; qrCode: string; qrCodeBase64?: string }> {
  const { data } = await requestMercadoPago<{
    id?: string | number;
    point_of_interaction?: { transaction_data?: { qr_code?: string; qr_code_base64?: string } };
  }>('POST', '/v1/payments', {
    correlationId: params.correlationId,
    idempotencyKey: params.invoiceId,
    body: {
      transaction_amount: params.amountBrl,
      description: params.description,
      payment_method_id: 'pix',
      external_reference: params.invoiceId,
      ...notificationUrl(getMpSaasConfig().appUrl),
      payer: { email: params.payerEmail },
    },
  });
  const qrCode = data.point_of_interaction?.transaction_data?.qr_code;
  if (!data.id || !qrCode) throw incompleteAnswer();
  return { mpPaymentId: String(data.id), qrCode, qrCodeBase64: data.point_of_interaction?.transaction_data?.qr_code_base64 };
}

/**
 * Cobrança automática (assinatura sem plano). Nasce pendente: o comprador abre o link, escolhe o cartão e autoriza.
 * A primeira cobrança sai depois da autorização, em até 1 hora.
 */
export async function createCardRecurrence(params: {
  amountBrl: number;
  description: string;
  payerEmail: string;
  invoiceId: string;
  months: number;
  returnUrl: string;
  correlationId: string;
}): Promise<{ mpPreapprovalId: string; checkoutUrl: string; checkoutExpiresAt: string }> {
  if (!params.returnUrl.startsWith('https://')) {
    logStructured('error', 'saas_billing.return_url_not_https', params.correlationId, {});
    throw new PaymentError(
      503,
      'BILLING_RETURN_URL_NOT_HTTPS',
      'O pagamento do plano anual não está disponível agora. Fale com o CampoPet.',
    );
  }
  const { data } = await requestMercadoPago<{ id?: string; init_point?: string }>('POST', '/preapproval', {
    correlationId: params.correlationId,
    idempotencyKey: params.invoiceId,
    body: {
      reason: params.description,
      external_reference: params.invoiceId,
      payer_email: params.payerEmail,
      back_url: params.returnUrl,
      status: 'pending',
      auto_recurring: {
        frequency: params.months,
        frequency_type: 'months',
        transaction_amount: params.amountBrl,
        currency_id: 'BRL',
      },
    },
  });
  if (!data.id || !data.init_point) throw incompleteAnswer();
  // Este link não aceita validade no Mercado Pago: quem encerra é o sistema, no mesmo prazo do Checkout Pro.
  const checkoutExpiresAt = new Date(Date.now() + CHECKOUT_LINK_DAYS * DAY_MS).toISOString();
  return { mpPreapprovalId: data.id, checkoutUrl: data.init_point, checkoutExpiresAt };
}

/** Data no formato que o Mercado Pago pede, no horário de Brasília. */
function mercadoPagoDate(ms: number): string {
  return new Date(ms - 3 * 3_600_000).toISOString().replace('Z', '-03:00');
}

/** Link do Checkout Pro: o comprador escolhe Pix, cartão, boleto ou saldo na página do Mercado Pago. */
export async function createCheckoutPreference(params: {
  items: Array<{ id: string; title: string; amountBrl: number }>;
  payerEmail: string;
  invoiceId: string;
  maxInstallments: number;
  /** Endereço do sistema para onde o comprador volta. Só entra na cobrança quando é https, como o Mercado Pago exige. */
  returnUrl: string;
  correlationId: string;
}): Promise<{ mpPreferenceId: string; checkoutUrl: string; checkoutExpiresAt: string }> {
  const now = Date.now();
  const linkEndsMs = now + CHECKOUT_LINK_DAYS * DAY_MS;
  const isPublic = params.returnUrl.startsWith('https://');
  if (!isPublic) logStructured('warn', 'saas_billing.return_url_not_https', params.correlationId, {});
  const { data } = await requestMercadoPago<{ id?: string; init_point?: string }>('POST', '/checkout/preferences', {
    correlationId: params.correlationId,
    idempotencyKey: params.invoiceId,
    body: {
      external_reference: params.invoiceId,
      items: params.items.map((item) => ({
        id: item.id,
        title: item.title,
        category_id: 'services',
        quantity: 1,
        currency_id: 'BRL',
        unit_price: item.amountBrl,
      })),
      payer: { email: params.payerEmail },
      payment_methods: { installments: params.maxInstallments },
      statement_descriptor: 'CAMPOPET',
      expires: true,
      expiration_date_to: mercadoPagoDate(linkEndsMs),
      date_of_expiration: mercadoPagoDate(now + CHECKOUT_DUE_DAYS * DAY_MS),
      ...(isPublic
        ? {
            back_urls: { success: params.returnUrl, pending: params.returnUrl, failure: params.returnUrl },
            auto_return: 'approved',
            ...notificationUrl(new URL(params.returnUrl).origin),
          }
        : {}),
    },
  });
  if (!data.id || !data.init_point) throw incompleteAnswer();
  return { mpPreferenceId: data.id, checkoutUrl: data.init_point, checkoutExpiresAt: new Date(linkEndsMs).toISOString() };
}

/**
 * Encerra o link. O Mercado Pago só aceita um horário futuro, então ele ainda abre por um minuto.
 * O Pix ou boleto que saiu dele continua valendo até ser cancelado.
 */
export async function closeCheckoutPreference(preferenceId: string, correlationId: string): Promise<void> {
  await requestMercadoPago('PUT', `/checkout/preferences/${encodeURIComponent(preferenceId)}`, {
    correlationId,
    failure: 'O Mercado Pago não confirmou o encerramento do link de pagamento.',
    body: { expires: true, expiration_date_to: mercadoPagoDate(Date.now() + 60_000) },
  });
}

/** Pagamentos feitos para a cobrança, do mais novo para o mais antigo. Serve quando o aviso do Mercado Pago não chega. */
export async function findPayments(invoiceId: string, correlationId: string): Promise<Array<{ id: string; status: string }>> {
  const query = new URLSearchParams({
    sort: 'date_created',
    criteria: 'desc',
    external_reference: invoiceId,
    range: 'date_created',
    begin_date: 'NOW-60DAYS',
    end_date: 'NOW',
  });
  const { data } = await requestMercadoPago<{ results?: Array<{ id?: string | number; status?: string }> }>(
    'GET',
    `/v1/payments/search?${query}`,
    { correlationId, failure: 'O Mercado Pago não respondeu à consulta do pagamento.' },
  );
  return (data.results || []).filter((r) => r.id).map((r) => ({ id: String(r.id), status: String(r.status || '') }));
}

/** Cancela um Pix ou boleto que ainda não foi pago. */
export async function cancelPayment(paymentId: string, correlationId: string): Promise<void> {
  await requestMercadoPago('PUT', `/v1/payments/${encodeURIComponent(paymentId)}`, {
    correlationId,
    failure: 'O Mercado Pago não confirmou o cancelamento da cobrança em aberto.',
    body: { status: 'cancelled' },
  });
}

/** Cancela a cobrança automática no cartão. Pode ser repetido. */
export async function cancelRecurrence(preapprovalId: string, correlationId: string): Promise<void> {
  const path = `/preapproval/${encodeURIComponent(preapprovalId)}`;
  const failure = 'O Mercado Pago não confirmou o cancelamento da cobrança automática.';
  // 404: a recorrência não existe mais, então não há o que cancelar.
  const isOver = (answer: { status: number; data: { status?: string } }) => answer.status === 404 || isCanceledStatus(answer.data.status);
  const cancel = (status: string) =>
    requestMercadoPago<{ status?: string }>('PUT', path, { correlationId, body: { status }, failure }).catch(
      // Cancelar de novo o que já está cancelado pode ser recusado: vale a situação gravada no Mercado Pago.
      () => requestMercadoPago<{ status?: string }>('GET', path, { correlationId, failure }),
    );
  let answer = await cancel('cancelled');
  if (!isOver(answer)) answer = await cancel('canceled');
  if (isOver(answer)) return;
  logStructured('error', 'saas_billing.preapproval_not_cancelled', correlationId, { preapprovalId, status: answer.data.status });
  throw new MercadoPagoError(failure, true);
}

/** Quanto foi pago e quanto já voltou para quem pagou. */
export async function readPaidAndReturned(paymentId: string, correlationId: string): Promise<{ paidBrl: number; returnedBrl: number }> {
  const { data } = await requestMercadoPago<{ transaction_amount?: number; transaction_amount_refunded?: number }>(
    'GET',
    `/v1/payments/${encodeURIComponent(paymentId)}`,
    { correlationId, failure: 'O Mercado Pago não respondeu à consulta do pagamento.' },
  );
  return { paidBrl: Number(data.transaction_amount || 0), returnedBrl: Number(data.transaction_amount_refunded || 0) };
}

/**
 * Devolve o pagamento. Sem valor informado, devolve tudo. O dinheiro sai do saldo da conta no Mercado Pago.
 * `key` identifica o pedido: repetir a mesma chave não devolve duas vezes.
 */
export async function refundPayment(params: { paymentId: string; amountBrl?: number; key: string; correlationId: string }): Promise<void> {
  const failure = 'O Mercado Pago não confirmou a devolução. Confira o saldo da conta no Mercado Pago e tente de novo.';
  const { status, data } = await requestMercadoPago<{ status?: string }>(
    'POST',
    `/v1/payments/${encodeURIComponent(params.paymentId)}/refunds`,
    {
      correlationId: params.correlationId,
      idempotencyKey: params.key,
      // Sem isto, a devolução de Pix que entra em análise volta como erro 400, igual a uma recusa.
      headers: { 'X-Render-In-Process-Refunds': 'true' },
      body: params.amountBrl === undefined ? {} : { amount: params.amountBrl },
      failure,
    },
  );
  // "in_process" também serve: a devolução foi aceita e o aviso confirma quando terminar.
  if (data.status === 'approved' || data.status === 'in_process') return;
  // Resposta cortada ou sem a situação não é recusa: a devolução pode ter sido feita.
  throw new MercadoPagoError(failure, status === 404 || data.status === 'rejected' || data.status === 'cancelled');
}
