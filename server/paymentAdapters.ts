/**
 * Adaptadores das agências pagadoras das vendas da loja.
 *
 * Regras que valem para todos:
 * - Demonstração e sandbox geram cobranças simuladas, marcadas como tal.
 * - Em produção não existe cobrança simulada: sem credencial ou sem integração, a cobrança é recusada.
 * - A baixa em produção depende da consulta à API do provedor (`lookupCharge`), nunca só do corpo do webhook.
 */
import crypto from 'node:crypto';
import https from 'node:https';
import type {
  PaymentCheckoutMode,
  PaymentMethodKey,
  PaymentProviderId,
  UnifiedCheckoutIntentResponse,
} from '../src/types/domain.ts';
import { getPaymentProviderSpec } from '../src/lib/paymentProvidersCatalog.ts';
import { addDaysIsoDate, todayIsoDate } from '../src/lib/utils.ts';
import { logStructured } from './logger.ts';
import { buildPixTxid, generatePixEmvBrCode } from './pixBrCode.ts';

export function roundBrl(n: number): number {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

const toCents = (brl: number): number => Math.round(roundBrl(brl) * 100);
const fromCents = (cents: unknown): number | undefined => {
  const n = Number(cents);
  return cents !== undefined && cents !== null && Number.isFinite(n) ? roundBrl(n / 100) : undefined;
};

export class PaymentError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'PaymentError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface PaymentAdapterRuntimeConfig {
  storeId: string;
  storeName: string;
  providerId: PaymentProviderId;
  environment: 'sandbox' | 'production';
  isDemo: boolean;
  publicKey: string;
  pixKey: string;
  pixBeneficiaryName: string;
  pixCity: string;
  accountMetadata: Record<string, string>;
  secrets: Record<string, string>;
  pixExpirationMinutes: number;
  boletoDaysToExpire: number;
  originUrl: string;
}

export interface ChargeCreateInput {
  intentId: string;
  orderId: string;
  orderNumber: string;
  method: PaymentMethodKey;
  amountBrl: number;
  originalAmountBrl: number;
  discountBrl: number;
  installments: number;
  payerName: string;
  payerEmail: string;
  payerPhone?: string;
  /** CPF/CNPJ já validado e sem pontuação. */
  payerDocument?: string;
  description: string;
  webhookUrl: string;
  returnUrl: string;
}

export interface AdapterTestResult {
  ok: boolean;
  provider: PaymentProviderId;
  environment: 'sandbox' | 'production';
  mode: 'live' | 'sandbox' | 'demo' | 'manual';
  message: string;
  latencyMs: number;
}

export type NormalizedChargeStatus = 'paid' | 'failed' | 'canceled' | 'refunded' | 'expired' | 'pending';

export interface NormalizedPaymentWebhookEvent {
  eventId: string;
  provider: PaymentProviderId;
  externalChargeId?: string;
  /** Referência enviada na criação da cobrança (intentId; em cobranças antigas, orderId). */
  reference?: string;
  status: NormalizedChargeStatus;
  statusDetail?: string;
  amountBrl?: number;
  /** Notificação que não trata de pagamento. */
  ignored?: boolean;
  /** Dados extras exigidos pela consulta ao provedor. */
  lookup?: Record<string, string>;
}

export interface ChargeLookupResult {
  status: NormalizedChargeStatus;
  statusDetail?: string;
  externalChargeId?: string;
  reference?: string;
  amountBrl?: number;
}

export interface WebhookInput {
  headers: Record<string, string | undefined>;
  body: Record<string, unknown>;
  query: Record<string, unknown>;
  rawBody?: Buffer;
}

/** `unsigned` só é aceito quando a cobrança pode ser consultada na API do provedor. */
export type WebhookSignatureResult = 'valid' | 'invalid' | 'unsigned';

export interface IPaymentGatewayAdapter {
  readonly providerId: PaymentProviderId;
  testConnection(cfg: PaymentAdapterRuntimeConfig): Promise<AdapterTestResult>;
  /** Métodos que a loja consegue cobrar com a configuração atual. */
  operationalMethods(cfg: PaymentAdapterRuntimeConfig): PaymentMethodKey[];
  requiresPayerDocument(cfg: PaymentAdapterRuntimeConfig, method: PaymentMethodKey): boolean;
  createCharge(
    cfg: PaymentAdapterRuntimeConfig,
    input: ChargeCreateInput,
  ): Promise<UnifiedCheckoutIntentResponse>;
  verifyWebhook(cfg: PaymentAdapterRuntimeConfig, input: WebhookInput): WebhookSignatureResult;
  parseWebhook(input: WebhookInput): NormalizedPaymentWebhookEvent[];
  canLookup(cfg: PaymentAdapterRuntimeConfig): boolean;
  /** Retorna `null` quando a cobrança não existe no provedor. */
  lookupCharge(
    cfg: PaymentAdapterRuntimeConfig,
    event: NormalizedPaymentWebhookEvent,
  ): Promise<ChargeLookupResult | null>;
  /** A consulta de status da tela também confirma o pagamento no provedor, sem depender do aviso automático. */
  readonly confirmsByPolling?: boolean;
  /** Cadastra no provedor o endereço que recebe os avisos de pagamento. */
  registerWebhook?(cfg: PaymentAdapterRuntimeConfig, webhookUrl: string, replace: boolean): Promise<WebhookRegistration>;
}

export type WebhookRegistration = { status: 'registered' } | { status: 'conflict'; currentUrl: string };

// ---------------------------------------------------------------------------
// Utilitários
// ---------------------------------------------------------------------------
type Json = Record<string, unknown>;

const asObject = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const asArray = (v: unknown): Json[] => (Array.isArray(v) ? v.map(asObject) : []);
const asText = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');

export function isSimulatedRuntime(cfg: PaymentAdapterRuntimeConfig): boolean {
  return cfg.isDemo || cfg.environment === 'sandbox';
}

export function timingSafeStringEq(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

const httpsOnly = (url: string): string | undefined => (url.startsWith('https://') ? url : undefined);

const saoPauloDateIso = (daysAhead = 0): string => addDaysIsoDate(todayIsoDate(), daysAhead);

/** ISO 8601 com deslocamento explícito de Brasília, exigido por alguns provedores. */
function saoPauloDateTime(minutesAhead: number): string {
  const shifted = new Date(Date.now() + minutesAhead * 60_000 - 3 * 3_600_000).toISOString();
  return shifted.replace('Z', '-03:00');
}

async function providerRequest(
  providerName: string,
  method: 'GET' | 'POST',
  url: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; ok: boolean; data: Json }> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new PaymentError(
      timedOut ? 504 : 502,
      'PAYMENT_PROVIDER_UNAVAILABLE',
      `${providerName} não respondeu${timedOut ? ' no tempo esperado' : ''}. Tente novamente em instantes.`,
    );
  }
  const data = asObject(await res.json().catch(() => ({})));
  return { status: res.status, ok: res.ok, data };
}

/** Requisição com certificado de cliente (mTLS), exigido pela API Pix dos bancos. O `fetch` não o envia. */
function mtlsRequest(
  providerName: string,
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  certificate: { cert: string; key: string },
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; ok: boolean; data: Json }> {
  return new Promise((resolve, reject) => {
    const unavailable = (timedOut: boolean) =>
      new PaymentError(
        timedOut ? 504 : 502,
        'PAYMENT_PROVIDER_UNAVAILABLE',
        `${providerName} não respondeu${timedOut ? ' no tempo esperado' : ''}. Tente novamente em instantes.`,
      );
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    let req: ReturnType<typeof https.request>;
    try {
      req = https.request(
        url,
        {
          method,
          ...certificate,
          minVersion: 'TLSv1.2',
          signal: AbortSignal.timeout(15_000),
          headers: {
            Accept: 'application/json',
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {}),
            ...headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('error', () => reject(unavailable(false)));
          res.on('end', () => {
            let data: Json = {};
            try {
              data = asObject(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
              // Resposta vazia ou fora do formato: vale só o código HTTP.
            }
            const status = res.statusCode || 0;
            resolve({ status, ok: status >= 200 && status < 300, data });
          });
        },
      );
    } catch {
      // O Node recusa certificado ou chave ilegível antes de abrir a conexão.
      reject(
        new PaymentError(
          422,
          'PAYMENT_CERTIFICATE_INVALID',
          `O certificado ou a chave privada de ${providerName} não pôde ser lido. Cole o conteúdo em formato PEM, sem senha.`,
        ),
      );
      return;
    }
    req.on('error', (err) => reject(unavailable(err.name === 'TimeoutError' || err.name === 'AbortError')));
    req.end(payload);
  });
}

function throwProviderRejection(providerName: string, status: number, detail: string): never {
  if (status === 401 || status === 403) {
    throw new PaymentError(
      502,
      'PAYMENT_PROVIDER_AUTH',
      `${providerName} recusou as credenciais da loja. Revise a chave em Configurações > Pagamentos.`,
    );
  }
  const suffix = detail ? `: ${detail.slice(0, 300)}` : ` (HTTP ${status}).`;
  throw new PaymentError(
    status >= 500 ? 502 : 422,
    status >= 500 ? 'PAYMENT_PROVIDER_UNAVAILABLE' : 'PAYMENT_PROVIDER_REJECTED',
    `${providerName} recusou a cobrança${suffix}`,
  );
}

function throwLookupFailure(providerName: string, status: number): never {
  throw new PaymentError(
    502,
    'PAYMENT_LOOKUP_FAILED',
    `Não foi possível confirmar o pagamento em ${providerName} (HTTP ${status}).`,
  );
}

/**
 * Tradução exata de status. Comparar por trecho ("unpaid" contém "paid") libera pedido não pago.
 */
const CHARGE_STATUS_MAP: Record<string, NormalizedChargeStatus> = {
  paid: 'paid',
  approved: 'paid',
  confirmed: 'paid',
  received: 'paid',
  received_in_cash: 'paid',
  concluida: 'paid',
  settled: 'paid',
  overpaid: 'paid',
  payment_received: 'paid',
  payment_confirmed: 'paid',
  order_paid: 'paid',
  charge_paid: 'paid',
  failed: 'failed',
  refused: 'failed',
  rejected: 'failed',
  declined: 'failed',
  payment_failed: 'failed',
  order_payment_failed: 'failed',
  charge_payment_failed: 'failed',
  canceled: 'canceled',
  cancelled: 'canceled',
  voided: 'canceled',
  deleted: 'canceled',
  payment_deleted: 'canceled',
  order_canceled: 'canceled',
  removida_pelo_usuario_recebedor: 'canceled',
  removida_pelo_psp: 'canceled',
  refunded: 'refunded',
  charged_back: 'refunded',
  chargedback: 'refunded',
  payment_refunded: 'refunded',
  charge_refunded: 'refunded',
  chargeback_requested: 'refunded',
  chargeback_dispute: 'refunded',
  devolvida: 'refunded',
  overdue: 'expired',
  expired: 'expired',
  payment_overdue: 'expired',
};

export function normalizeChargeStatus(raw: unknown): NormalizedChargeStatus {
  const key = asText(raw)
    .toLowerCase()
    .replace(/[\s.\-]+/g, '_');
  return CHARGE_STATUS_MAP[key] || 'pending';
}

function baseIntent(
  cfg: PaymentAdapterRuntimeConfig,
  input: ChargeCreateInput,
  extra: Partial<UnifiedCheckoutIntentResponse> &
    Pick<UnifiedCheckoutIntentResponse, 'mode' | 'externalChargeId'>,
): UnifiedCheckoutIntentResponse {
  return {
    intentId: input.intentId,
    orderId: input.orderId,
    orderNumber: input.orderNumber,
    provider: cfg.providerId,
    providerName: getPaymentProviderSpec(cfg.providerId).name,
    method: input.method,
    status: 'pending',
    amountBrl: input.amountBrl,
    originalAmountBrl: input.originalAmountBrl,
    discountBrl: input.discountBrl,
    ...extra,
  };
}

function payOnDeliveryIntent(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): UnifiedCheckoutIntentResponse {
  return baseIntent(cfg, input, {
    mode: 'manual',
    externalChargeId: `entrega_${input.intentId}`,
    canSimulateSandbox: false,
    message: 'Pedido registrado para pagamento na entrega ou retirada na loja.',
  });
}

/** QR Code Pix estático com a chave da própria loja. A baixa é conferida pelo lojista. */
function staticPixIntent(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): UnifiedCheckoutIntentResponse {
  const txid = buildPixTxid(input.orderNumber, input.intentId);
  return baseIntent(cfg, input, {
    mode: 'manual',
    externalChargeId: txid,
    pix: {
      qrCodeText: generatePixEmvBrCode({
        pixKey: cfg.pixKey,
        merchantName: cfg.pixBeneficiaryName || cfg.storeName,
        merchantCity: cfg.pixCity,
        amountBrl: input.amountBrl,
        txid,
      }),
      expiresAt: new Date(Date.now() + cfg.pixExpirationMinutes * 60_000).toISOString(),
      isManual: true,
    },
    canSimulateSandbox: false,
    message: 'Pix gerado com a chave da loja. Envie o comprovante ou aguarde a confirmação do lojista.',
  });
}

/** Cobrança simulada. Nunca é usada em produção. */
function simulatedIntent(
  cfg: PaymentAdapterRuntimeConfig,
  input: ChargeCreateInput,
  mode: PaymentCheckoutMode,
): UnifiedCheckoutIntentResponse {
  const spec = getPaymentProviderSpec(cfg.providerId);
  const externalChargeId = `${cfg.providerId}_${cfg.isDemo ? 'demo' : 'sbx'}_${crypto.randomUUID().slice(0, 12)}`;

  if (input.method === 'pix') {
    return baseIntent(cfg, input, {
      mode,
      externalChargeId,
      pix: {
        qrCodeText: generatePixEmvBrCode({
          // Domínio reservado (RFC 2606): sem chave da loja, o banco recusa a leitura e ninguém paga por engano.
          pixKey: cfg.pixKey || 'sandbox@exemplo.invalid',
          merchantName: cfg.pixBeneficiaryName || cfg.storeName,
          merchantCity: cfg.pixCity,
          amountBrl: input.amountBrl,
          txid: buildPixTxid(input.orderNumber, input.intentId),
        }),
        expiresAt: new Date(Date.now() + cfg.pixExpirationMinutes * 60_000).toISOString(),
        isManual: cfg.providerId === 'custom_pix_manual',
      },
      canSimulateSandbox: true,
      message: `QR Code Pix em modo de testes (${spec.name}).`,
    });
  }

  if (input.method === 'boleto') {
    const dueDate = saoPauloDateIso(cfg.boletoDaysToExpire);
    return baseIntent(cfg, input, {
      mode,
      externalChargeId,
      boleto: {
        digitableLine: '00000.00000 00000.000000 00000.000000 0 00000000000000',
        dueDate,
      },
      canSimulateSandbox: true,
      message: `Boleto de teste (${spec.name}), sem valor para pagamento.`,
    });
  }

  const isRedirect = mode !== 'transparent';
  return baseIntent(cfg, input, {
    mode,
    externalChargeId,
    ...(isRedirect
      ? {
          redirectUrl: `${cfg.originUrl}/?loja=${encodeURIComponent(cfg.storeId)}&checkout_redirect=${encodeURIComponent(externalChargeId)}`,
        }
      : {}),
    card: {
      installments: input.installments,
      requiresRedirect: isRedirect,
      statusDetail: `Cobrança de teste em cartão (${spec.name}).`,
    },
    canSimulateSandbox: true,
    message: `Cobrança de teste em cartão via ${spec.name}.`,
  });
}

function verifySharedSecret(cfg: PaymentAdapterRuntimeConfig, headers: WebhookInput['headers']): WebhookSignatureResult {
  const secret = (cfg.secrets.webhookSecret || '').trim();
  if (!secret) return 'unsigned';
  const candidates = [
    headers['x-webhook-secret'],
    headers['asaas-access-token'],
    headers['x-stone-signature'],
    headers['x-signature'],
  ];
  const basic = /^Basic\s+(.+)$/i.exec(headers.authorization || '')?.[1];
  if (basic) {
    const decoded = Buffer.from(basic, 'base64').toString('utf8');
    candidates.push(decoded, decoded.slice(decoded.indexOf(':') + 1));
  }
  return candidates.some((c) => c && timingSafeStringEq(c.trim(), secret)) ? 'valid' : 'invalid';
}

function genericWebhookParser(providerId: PaymentProviderId, input: WebhookInput): NormalizedPaymentWebhookEvent[] {
  const { body, query } = input;

  // Padrão Bacen (API Pix): { pix: [{ endToEndId, txid, valor, devolucoes }] }
  const pixList = asArray(body.pix);
  if (pixList.length > 0) {
    return pixList.map((p) => {
      const amountBrl = Number(p.valor);
      const returned = asArray(p.devolucoes)
        .filter((d) => asText(d.status).toUpperCase() === 'DEVOLVIDO')
        .reduce((sum, d) => sum + Number(d.valor || 0), 0);
      const refunded = returned > 0 && roundBrl(returned) >= roundBrl(amountBrl);
      const txid = asText(p.txid);
      return {
        eventId: `${asText(p.endToEndId) || txid}`,
        provider: providerId,
        ...(txid ? { externalChargeId: txid } : {}),
        status: refunded ? 'refunded' : 'paid',
        statusDetail: refunded ? 'pix_devolvido' : 'pix_recebido',
        ...(Number.isFinite(amountBrl) ? { amountBrl: roundBrl(amountBrl) } : {}),
      };
    });
  }

  const data = Object.keys(asObject(body.data)).length > 0 ? asObject(body.data) : body;
  const payment = Object.keys(asObject(body.payment)).length > 0 ? asObject(body.payment) : data;
  const rawStatus =
    asText(payment.status) || asText(data.status) || asText(body.status) || asText(body.event) || asText(body.type);
  // Em corpos simples, `id` identifica o evento, não a cobrança.
  const externalChargeId = asText(body.charge_id) || asText(body.txid) || (payment !== body ? asText(payment.id) : '');
  const reference =
    asText(payment.external_reference) ||
    asText(payment.externalReference) ||
    asText(payment.reference_id) ||
    asText(payment.code) ||
    asText(data.orderId) ||
    asText(data.intentId);
  const eventId =
    asText(body.id) || asText(body.eventId) || asText(body.event_id) || externalChargeId || reference || asText(query.id);
  return [
    {
      eventId,
      provider: providerId,
      ...(externalChargeId ? { externalChargeId } : {}),
      ...(reference ? { reference } : {}),
      status: normalizeChargeStatus(rawStatus),
      ...(rawStatus ? { statusDetail: rawStatus.toLowerCase().slice(0, 80) } : {}),
    },
  ];
}

abstract class BaseAdapter implements IPaymentGatewayAdapter {
  abstract readonly providerId: PaymentProviderId;

  protected get name(): string {
    return getPaymentProviderSpec(this.providerId).name;
  }

  protected abstract hasLiveCredentials(cfg: PaymentAdapterRuntimeConfig): boolean;
  protected abstract liveCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse>;
  protected abstract probe(cfg: PaymentAdapterRuntimeConfig): Promise<{ ok: boolean; message: string }>;

  async testConnection(cfg: PaymentAdapterRuntimeConfig): Promise<AdapterTestResult> {
    const started = Date.now();
    const done = (ok: boolean, mode: AdapterTestResult['mode'], message: string): AdapterTestResult => ({
      ok,
      provider: this.providerId,
      environment: cfg.environment,
      mode,
      message,
      latencyMs: Date.now() - started,
    });
    if (cfg.isDemo) return done(true, 'demo', `${this.name} em modo demonstração: cobranças simuladas.`);
    if (!this.hasLiveCredentials(cfg)) {
      return cfg.environment === 'sandbox'
        ? done(true, 'sandbox', `${this.name} em modo de testes: cobranças simuladas. Informe as credenciais antes de ir para produção.`)
        : done(false, 'live', `Credenciais obrigatórias de ${this.name} não configuradas. Nenhuma cobrança será gerada.`);
    }
    try {
      const result = await this.probe(cfg);
      return done(result.ok, cfg.environment === 'production' ? 'live' : 'sandbox', result.message);
    } catch (err) {
      return done(false, 'live', err instanceof Error ? err.message : `${this.name} não respondeu.`);
    }
  }

  operationalMethods(cfg: PaymentAdapterRuntimeConfig): PaymentMethodKey[] {
    const supported = getPaymentProviderSpec(this.providerId).supportedMethods;
    return isSimulatedRuntime(cfg) || this.hasLiveCredentials(cfg) ? [...supported] : [];
  }

  requiresPayerDocument(_cfg: PaymentAdapterRuntimeConfig, _method: PaymentMethodKey): boolean {
    return false;
  }

  async createCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse> {
    if (input.method === 'pay_on_delivery') return payOnDeliveryIntent(cfg, input);
    if (isSimulatedRuntime(cfg)) {
      return simulatedIntent(cfg, input, getPaymentProviderSpec(this.providerId).checkoutMode);
    }
    if (!this.operationalMethods(cfg).includes(input.method)) {
      throw new PaymentError(
        409,
        'PAYMENT_METHOD_UNAVAILABLE',
        `A loja ainda não está pronta para receber por este meio via ${this.name}. Escolha outra forma de pagamento.`,
      );
    }
    if (this.requiresPayerDocument(cfg, input.method) && !input.payerDocument) {
      throw new PaymentError(
        422,
        'PAYER_DOCUMENT_REQUIRED',
        `${this.name} exige CPF ou CNPJ de quem paga. Informe o documento para continuar.`,
      );
    }
    return this.liveCharge(cfg, input);
  }

  verifyWebhook(cfg: PaymentAdapterRuntimeConfig, input: WebhookInput): WebhookSignatureResult {
    return verifySharedSecret(cfg, input.headers);
  }

  parseWebhook(input: WebhookInput): NormalizedPaymentWebhookEvent[] {
    return genericWebhookParser(this.providerId, input);
  }

  canLookup(cfg: PaymentAdapterRuntimeConfig): boolean {
    return !isSimulatedRuntime(cfg) && this.hasLiveCredentials(cfg);
  }

  async lookupCharge(
    _cfg: PaymentAdapterRuntimeConfig,
    _event: NormalizedPaymentWebhookEvent,
  ): Promise<ChargeLookupResult | null> {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 1. Stone / Pagar.me (API v5)
// ---------------------------------------------------------------------------
class StonePagarmeAdapter extends BaseAdapter {
  readonly providerId: PaymentProviderId = 'stone';
  private readonly base = 'https://api.pagar.me/core/v5';

  private auth(cfg: PaymentAdapterRuntimeConfig): Record<string, string> {
    return { Authorization: `Basic ${Buffer.from(`${cfg.secrets.apiKey}:`).toString('base64')}` };
  }

  protected hasLiveCredentials(cfg: PaymentAdapterRuntimeConfig): boolean {
    return Boolean(cfg.secrets.apiKey);
  }

  requiresPayerDocument(cfg: PaymentAdapterRuntimeConfig, method: PaymentMethodKey): boolean {
    return this.canLookup(cfg) && method !== 'pay_on_delivery';
  }

  protected async probe(cfg: PaymentAdapterRuntimeConfig) {
    const res = await providerRequest(this.name, 'GET', `${this.base}/orders?size=1`, this.auth(cfg));
    return {
      ok: res.ok,
      message: res.ok ? 'Conexão Stone / Pagar.me validada.' : `Stone / Pagar.me recusou a chave (HTTP ${res.status}).`,
    };
  }

  protected async liveCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse> {
    const amount = toCents(input.amountBrl);
    const dueDate = saoPauloDateIso(cfg.boletoDaysToExpire);
    const cardMethod = input.method === 'debit_card' ? 'debit_card' : 'credit_card';
    const payment =
      input.method === 'pix'
        ? { payment_method: 'pix', pix: { expires_in: cfg.pixExpirationMinutes * 60 } }
        : input.method === 'boleto'
          ? { payment_method: 'boleto', boleto: { instructions: `Pedido ${input.orderNumber}`, due_at: `${dueDate}T23:59:59-03:00` } }
          : {
              // Dados do cartão são digitados na página hospedada do Pagar.me, nunca no CampoPet.
              payment_method: 'checkout',
              amount,
              checkout: {
                expires_in: 120,
                accepted_payment_methods: [cardMethod],
                accepted_multi_payment_methods: [],
                accepted_brands: [],
                success_url: input.returnUrl,
                customer_editable: true,
                skip_checkout_success_page: false,
                billing_address_editable: true,
                ...(cardMethod === 'credit_card'
                  ? {
                      credit_card: {
                        capture: true,
                        installments: Array.from({ length: input.installments }, (_, i) => ({ number: i + 1, total: amount })),
                      },
                    }
                  : {}),
              },
            };

    const phoneDigits = (input.payerPhone || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
    const document = input.payerDocument || '';
    const res = await providerRequest(
      this.name,
      'POST',
      `${this.base}/orders`,
      { ...this.auth(cfg), 'Idempotency-Key': input.intentId },
      {
        code: input.intentId,
        customer: {
          name: input.payerName.slice(0, 64),
          email: input.payerEmail,
          type: document.length === 14 ? 'company' : 'individual',
          document_type: document.length === 14 ? 'CNPJ' : 'CPF',
          document,
          ...(phoneDigits.length === 10 || phoneDigits.length === 11
            ? { phones: { mobile_phone: { country_code: '55', area_code: phoneDigits.slice(0, 2), number: phoneDigits.slice(2) } } }
            : {}),
        },
        items: [{ amount, description: input.description.slice(0, 256), quantity: 1, code: input.orderNumber }],
        payments: [payment],
        metadata: { order_id: input.orderId },
      },
    );
    const charges = asArray(res.data.charges);
    const tx = asObject(charges[0]?.last_transaction);
    const gatewayErrors = asArray(asObject(tx.gateway_response).errors)
      .map((e) => asText(e.message))
      .filter(Boolean)
      .join(' ');
    if (!res.ok) throwProviderRejection(this.name, res.status, asText(res.data.message));
    // O Pagar.me responde HTTP 200 mesmo quando a cobrança falha.
    if (asText(res.data.status).toLowerCase() === 'failed') {
      throwProviderRejection(this.name, 422, gatewayErrors || 'cobrança não autorizada');
    }

    const externalChargeId = asText(res.data.id) || input.intentId;
    if (input.method === 'pix') {
      const qrCodeText = asText(tx.qr_code);
      if (!qrCodeText) throwProviderRejection(this.name, 422, gatewayErrors || 'o QR Code Pix não foi gerado');
      return baseIntent(cfg, input, {
        mode: 'transparent',
        externalChargeId,
        pix: {
          qrCodeText,
          ...(asText(tx.qr_code_url) ? { qrCodeBase64: asText(tx.qr_code_url) } : {}),
          expiresAt: asText(tx.expires_at) || new Date(Date.now() + cfg.pixExpirationMinutes * 60_000).toISOString(),
        },
      });
    }
    if (input.method === 'boleto') {
      const digitableLine = asText(tx.line);
      if (!digitableLine) throwProviderRejection(this.name, 422, gatewayErrors || 'o boleto não foi registrado');
      return baseIntent(cfg, input, {
        mode: 'transparent',
        externalChargeId,
        boleto: {
          digitableLine,
          ...(asText(tx.barcode) ? { barcode: asText(tx.barcode) } : {}),
          ...(asText(tx.pdf) ? { pdfUrl: asText(tx.pdf) } : {}),
          dueDate: asText(tx.due_at).slice(0, 10) || dueDate,
        },
      });
    }
    const redirectUrl = asText(asArray(res.data.checkouts)[0]?.payment_url);
    if (!redirectUrl) throwProviderRejection(this.name, 422, 'a página de pagamento não foi criada');
    return baseIntent(cfg, input, {
      mode: 'redirect',
      externalChargeId,
      redirectUrl,
      card: { installments: input.installments, requiresRedirect: true },
    });
  }

  parseWebhook(input: WebhookInput): NormalizedPaymentWebhookEvent[] {
    const data = asObject(input.body.data);
    const order = asObject(data.order);
    const orderId = asText(order.id) || (asText(data.id).startsWith('or_') ? asText(data.id) : '');
    const type = asText(input.body.type);
    const reference = asText(order.code) || asText(data.code);
    return [
      {
        eventId: asText(input.body.id) || `${orderId}_${type}`,
        provider: this.providerId,
        ...(orderId ? { externalChargeId: orderId } : {}),
        ...(reference ? { reference } : {}),
        status: normalizeChargeStatus(type || data.status),
        ...(type ? { statusDetail: type } : {}),
        ...(type && !/^(order|charge)\./.test(type) ? { ignored: true } : {}),
      },
    ];
  }

  async lookupCharge(cfg: PaymentAdapterRuntimeConfig, event: NormalizedPaymentWebhookEvent): Promise<ChargeLookupResult | null> {
    if (!event.externalChargeId) return null;
    const res = await providerRequest(this.name, 'GET', `${this.base}/orders/${encodeURIComponent(event.externalChargeId)}`, this.auth(cfg));
    if (res.status === 404) return null;
    if (!res.ok) throwLookupFailure(this.name, res.status);
    const charges = asArray(res.data.charges);
    let status = normalizeChargeStatus(res.data.status);
    if (status === 'canceled' && charges.some((c) => asText(c.paid_at))) status = 'refunded';
    const paidCents = charges.reduce((sum, c) => sum + (Number(c.paid_amount) || 0), 0);
    return {
      status,
      statusDetail: asText(res.data.status),
      externalChargeId: event.externalChargeId,
      reference: asText(res.data.code),
      amountBrl: paidCents > 0 ? fromCents(paidCents) : fromCents(res.data.amount),
    };
  }
}

// ---------------------------------------------------------------------------
// 2. InfinitePay (Checkout Integrado)
// ---------------------------------------------------------------------------
class InfinitePayAdapter extends BaseAdapter {
  readonly providerId: PaymentProviderId = 'infinitepay';
  private readonly base = 'https://api.checkout.infinitepay.io';

  private handle(cfg: PaymentAdapterRuntimeConfig): string {
    return (cfg.accountMetadata.handle || '').trim().replace(/^\$/, '');
  }

  private auth(cfg: PaymentAdapterRuntimeConfig): Record<string, string> {
    return cfg.secrets.apiKey ? { 'X-Api-Key': cfg.secrets.apiKey } : {};
  }

  protected hasLiveCredentials(cfg: PaymentAdapterRuntimeConfig): boolean {
    return Boolean(this.handle(cfg));
  }

  protected async probe() {
    return {
      ok: true,
      message: 'InfiniteTag informada. A InfinitePay não oferece teste de conexão: faça uma cobrança de valor baixo para validar.',
    };
  }

  protected async liveCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse> {
    const webhookUrl = httpsOnly(input.webhookUrl);
    const res = await providerRequest(this.name, 'POST', `${this.base}/links`, this.auth(cfg), {
      handle: this.handle(cfg),
      order_nsu: input.intentId,
      redirect_url: input.returnUrl,
      ...(webhookUrl ? { webhook_url: webhookUrl } : {}),
      items: [{ quantity: 1, price: toCents(input.amountBrl), description: input.description }],
      customer: { name: input.payerName, email: input.payerEmail },
    });
    if (!res.ok) throwProviderRejection(this.name, res.status, asText(res.data.message));
    const redirectUrl = asText(res.data.url) || asText(res.data.checkout_url);
    if (!redirectUrl) throwProviderRejection(this.name, 422, 'o link de pagamento não foi criado');
    return baseIntent(cfg, input, {
      mode: 'redirect',
      externalChargeId: asText(res.data.slug) || input.intentId,
      redirectUrl,
      ...(input.method !== 'pix' ? { card: { installments: input.installments, requiresRedirect: true } } : {}),
      message: 'Conclua o pagamento na página segura da InfinitePay.',
    });
  }

  /** A InfinitePay não assina o webhook: a confirmação vem sempre de `payment_check`. */
  verifyWebhook(): WebhookSignatureResult {
    return 'unsigned';
  }

  parseWebhook(input: WebhookInput): NormalizedPaymentWebhookEvent[] {
    const { body } = input;
    const reference = asText(body.order_nsu);
    const transactionNsu = asText(body.transaction_nsu);
    const slug = asText(body.invoice_slug) || asText(body.slug);
    return [
      {
        eventId: transactionNsu || reference,
        provider: this.providerId,
        ...(reference ? { reference } : {}),
        status: 'pending',
        ignored: !reference || !transactionNsu,
        lookup: { transactionNsu, slug },
      },
    ];
  }

  async lookupCharge(cfg: PaymentAdapterRuntimeConfig, event: NormalizedPaymentWebhookEvent): Promise<ChargeLookupResult | null> {
    const res = await providerRequest(this.name, 'POST', `${this.base}/payment_check`, this.auth(cfg), {
      handle: this.handle(cfg),
      order_nsu: event.reference,
      transaction_nsu: event.lookup?.transactionNsu,
      slug: event.lookup?.slug,
    });
    if (res.status === 404) return null;
    if (!res.ok) throwLookupFailure(this.name, res.status);
    const paid = res.data.success === true && res.data.paid === true;
    return {
      status: paid ? 'paid' : 'pending',
      statusDetail: asText(res.data.capture_method) || (paid ? 'paid' : 'pending'),
      reference: event.reference,
      amountBrl: fromCents(res.data.paid_amount ?? res.data.amount),
    };
  }
}

// ---------------------------------------------------------------------------
// 3. PagBank / PagSeguro
// ---------------------------------------------------------------------------
class PagBankAdapter extends BaseAdapter {
  readonly providerId: PaymentProviderId = 'pagbank';

  private baseUrl(cfg: PaymentAdapterRuntimeConfig): string {
    return cfg.environment === 'production' ? 'https://api.pagseguro.com' : 'https://sandbox.api.pagseguro.com';
  }

  private auth(cfg: PaymentAdapterRuntimeConfig): Record<string, string> {
    return { Authorization: `Bearer ${cfg.secrets.accessToken}` };
  }

  protected hasLiveCredentials(cfg: PaymentAdapterRuntimeConfig): boolean {
    return Boolean(cfg.secrets.accessToken);
  }

  requiresPayerDocument(cfg: PaymentAdapterRuntimeConfig, method: PaymentMethodKey): boolean {
    return this.canLookup(cfg) && method === 'pix';
  }

  protected async probe(cfg: PaymentAdapterRuntimeConfig) {
    const res = await providerRequest(this.name, 'GET', `${this.baseUrl(cfg)}/public-keys/card`, this.auth(cfg));
    // 404 indica token aceito, porém sem chave pública criada
    const ok = res.ok || res.status === 404;
    return {
      ok,
      message: ok
        ? 'Conexão PagBank validada.'
        : res.status === 401 || res.status === 403
          ? 'Token PagBank inválido ou sem permissão.'
          : `PagBank respondeu HTTP ${res.status}.`,
    };
  }

  protected async liveCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse> {
    const amount = toCents(input.amountBrl);
    const webhookUrl = httpsOnly(input.webhookUrl);
    const items = [{ reference_id: input.orderNumber.slice(0, 64), name: input.description.slice(0, 100), quantity: 1, unit_amount: amount }];
    const customer = {
      name: input.payerName.slice(0, 100),
      email: input.payerEmail,
      ...(input.payerDocument ? { tax_id: input.payerDocument } : {}),
    };
    const errorText = (data: Json): string =>
      asArray(data.error_messages)
        .map((e) => asText(e.description) || asText(e.code))
        .filter(Boolean)
        .join(' ');

    if (input.method === 'pix') {
      const res = await providerRequest(
        this.name,
        'POST',
        `${this.baseUrl(cfg)}/orders`,
        { ...this.auth(cfg), 'x-idempotency-key': input.intentId },
        {
          reference_id: input.intentId,
          customer,
          items,
          qr_codes: [{ amount: { value: amount }, expiration_date: saoPauloDateTime(cfg.pixExpirationMinutes) }],
          ...(webhookUrl ? { notification_urls: [webhookUrl] } : {}),
        },
      );
      if (!res.ok) throwProviderRejection(this.name, res.status, errorText(res.data));
      const qr = asArray(res.data.qr_codes)[0] || {};
      if (!asText(qr.text)) throwProviderRejection(this.name, 422, 'o QR Code Pix não foi gerado');
      const png = asText(asArray(qr.links).find((l) => asText(l.media) === 'image/png')?.href);
      return baseIntent(cfg, input, {
        mode: 'transparent',
        externalChargeId: asText(res.data.id) || input.intentId,
        pix: {
          qrCodeText: asText(qr.text),
          ...(png ? { qrCodeBase64: png } : {}),
          expiresAt: asText(qr.expiration_date) || new Date(Date.now() + cfg.pixExpirationMinutes * 60_000).toISOString(),
        },
      });
    }

    // Cartão e boleto: página hospedada. O /orders sem `charges` não gera nenhuma cobrança.
    const type = input.method === 'boleto' ? 'BOLETO' : input.method === 'debit_card' ? 'DEBIT_CARD' : 'CREDIT_CARD';
    const res = await providerRequest(
      this.name,
      'POST',
      `${this.baseUrl(cfg)}/checkouts`,
      { ...this.auth(cfg), 'x-idempotency-key': input.intentId },
      {
        reference_id: input.intentId,
        ...(input.payerDocument ? { customer, customer_modifiable: true } : {}),
        items,
        payment_methods: [{ type }],
        ...(httpsOnly(input.returnUrl) ? { redirect_url: input.returnUrl.slice(0, 255) } : {}),
        ...(webhookUrl ? { payment_notification_urls: [webhookUrl] } : {}),
      },
    );
    if (!res.ok) throwProviderRejection(this.name, res.status, errorText(res.data));
    const redirectUrl = asText(asArray(res.data.links).find((l) => asText(l.rel).toUpperCase() === 'PAY')?.href);
    if (!redirectUrl) throwProviderRejection(this.name, 422, 'a página de pagamento não foi criada');
    return baseIntent(cfg, input, {
      mode: 'redirect',
      externalChargeId: asText(res.data.id) || input.intentId,
      redirectUrl,
      ...(input.method !== 'boleto' ? { card: { installments: input.installments, requiresRedirect: true } } : {}),
      message: 'Conclua o pagamento na página segura do PagBank.',
    });
  }

  /** `x-authenticity-token` = SHA-256 de `{token}-{corpo bruto}`. */
  verifyWebhook(cfg: PaymentAdapterRuntimeConfig, input: WebhookInput): WebhookSignatureResult {
    const received = (input.headers['x-authenticity-token'] || '').trim().toLowerCase();
    if (received && cfg.secrets.accessToken && input.rawBody) {
      const expected = crypto
        .createHash('sha256')
        .update(`${cfg.secrets.accessToken}-`)
        .update(input.rawBody)
        .digest('hex');
      return timingSafeStringEq(received, expected) ? 'valid' : 'invalid';
    }
    return input.headers['x-webhook-secret'] ? verifySharedSecret(cfg, input.headers) : 'unsigned';
  }

  parseWebhook(input: WebhookInput): NormalizedPaymentWebhookEvent[] {
    const { body } = input;
    const id = asText(body.id);
    const reference = asText(body.reference_id);
    const charge = asArray(body.charges)[0];
    return [
      {
        eventId: `${id}_${asText(charge?.id)}_${asText(charge?.status)}`,
        provider: this.providerId,
        ...(id ? { externalChargeId: id } : {}),
        ...(reference ? { reference } : {}),
        status: normalizeChargeStatus(charge?.status),
        // Eventos do próprio checkout (CHEC_...) não representam pagamento.
        ignored: !id || id.startsWith('CHEC_'),
      },
    ];
  }

  async lookupCharge(cfg: PaymentAdapterRuntimeConfig, event: NormalizedPaymentWebhookEvent): Promise<ChargeLookupResult | null> {
    if (!event.externalChargeId) return null;
    const res = await providerRequest(
      this.name,
      'GET',
      `${this.baseUrl(cfg)}/orders/${encodeURIComponent(event.externalChargeId)}`,
      this.auth(cfg),
    );
    if (res.status === 404) return null;
    if (!res.ok) throwLookupFailure(this.name, res.status);
    const charges = asArray(res.data.charges);
    const paid = charges.filter((c) => normalizeChargeStatus(c.status) === 'paid');
    const last = charges[charges.length - 1];
    let status = paid.length > 0 ? ('paid' as const) : normalizeChargeStatus(last?.status);
    const refundedCents = Number(asObject(asObject(last?.amount).summary).refunded) || 0;
    if (status === 'canceled' && refundedCents > 0) status = 'refunded';
    const paidCents = paid.reduce((sum, c) => {
      const amount = asObject(c.amount);
      return sum + (Number(asObject(amount.summary).paid) || Number(amount.value) || 0);
    }, 0);
    return {
      status,
      statusDetail: asText(last?.status) || 'WAITING',
      externalChargeId: event.externalChargeId,
      reference: asText(res.data.reference_id),
      ...(paid.length > 0 ? { amountBrl: fromCents(paidCents) } : {}),
    };
  }
}

// ---------------------------------------------------------------------------
// 4. Mercado Pago (vendas da loja)
// ---------------------------------------------------------------------------
class MercadoPagoStoreAdapter extends BaseAdapter {
  readonly providerId: PaymentProviderId = 'mercadopago';
  private readonly base = 'https://api.mercadopago.com';

  private auth(cfg: PaymentAdapterRuntimeConfig): Record<string, string> {
    return { Authorization: `Bearer ${cfg.secrets.accessToken}` };
  }

  protected hasLiveCredentials(cfg: PaymentAdapterRuntimeConfig): boolean {
    return Boolean(cfg.secrets.accessToken);
  }

  protected async probe(cfg: PaymentAdapterRuntimeConfig) {
    const res = await providerRequest(this.name, 'GET', `${this.base}/users/me`, this.auth(cfg));
    return {
      ok: res.ok,
      message: res.ok
        ? `Conta Mercado Pago validada (${asText(res.data.nickname) || 'ativa'}).`
        : `Mercado Pago recusou as credenciais (${asText(res.data.message) || `HTTP ${res.status}`}).`,
    };
  }

  protected async liveCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse> {
    const webhookUrl = httpsOnly(input.webhookUrl);
    const [firstName, ...rest] = input.payerName.trim().split(/\s+/);
    const identification = input.payerDocument
      ? { identification: { type: input.payerDocument.length === 14 ? 'CNPJ' : 'CPF', number: input.payerDocument } }
      : {};

    if (input.method === 'pix') {
      // O Mercado Pago aceita validade de 30 minutos a 30 dias.
      const minutes = Math.max(30, cfg.pixExpirationMinutes);
      const expiresAt = saoPauloDateTime(minutes);
      const res = await providerRequest(
        this.name,
        'POST',
        `${this.base}/v1/payments`,
        { ...this.auth(cfg), 'X-Idempotency-Key': input.intentId },
        {
          transaction_amount: roundBrl(input.amountBrl),
          description: input.description,
          payment_method_id: 'pix',
          external_reference: input.intentId,
          date_of_expiration: expiresAt,
          ...(webhookUrl ? { notification_url: webhookUrl } : {}),
          payer: {
            email: input.payerEmail,
            first_name: firstName || 'Cliente',
            ...(rest.length > 0 ? { last_name: rest.join(' ') } : {}),
            ...identification,
          },
        },
      );
      if (!res.ok) throwProviderRejection(this.name, res.status, asText(res.data.message));
      const txData = asObject(asObject(res.data.point_of_interaction).transaction_data);
      if (!asText(txData.qr_code)) throwProviderRejection(this.name, 422, 'o QR Code Pix não foi gerado');
      return baseIntent(cfg, input, {
        mode: 'transparent',
        externalChargeId: asText(res.data.id) || input.intentId,
        pix: {
          qrCodeText: asText(txData.qr_code),
          ...(asText(txData.qr_code_base64) ? { qrCodeBase64: asText(txData.qr_code_base64) } : {}),
          expiresAt,
        },
      });
    }

    // Checkout Pro restrito ao meio escolhido, para o valor cobrado corresponder ao anunciado.
    const excludedByMethod: Record<string, string[]> = {
      credit_card: ['ticket', 'bank_transfer', 'atm', 'debit_card'],
      debit_card: ['ticket', 'bank_transfer', 'atm', 'credit_card'],
      boleto: ['credit_card', 'debit_card', 'prepaid_card', 'bank_transfer', 'atm'],
    };
    const res = await providerRequest(
      this.name,
      'POST',
      `${this.base}/checkout/preferences`,
      { ...this.auth(cfg), 'X-Idempotency-Key': input.intentId },
      {
        external_reference: input.intentId,
        ...(webhookUrl ? { notification_url: webhookUrl } : {}),
        items: [{ id: input.orderNumber, title: input.description, quantity: 1, unit_price: roundBrl(input.amountBrl), currency_id: 'BRL' }],
        payer: { email: input.payerEmail, name: input.payerName, ...identification },
        payment_methods: {
          excluded_payment_types: (excludedByMethod[input.method] || []).map((id) => ({ id })),
          installments: input.installments,
        },
        back_urls: { success: input.returnUrl, pending: input.returnUrl, failure: input.returnUrl },
        ...(httpsOnly(input.returnUrl) ? { auto_return: 'approved' } : {}),
      },
    );
    if (!res.ok) throwProviderRejection(this.name, res.status, asText(res.data.message));
    const redirectUrl = asText(res.data.init_point);
    if (!redirectUrl) throwProviderRejection(this.name, 422, 'a página de pagamento não foi criada');
    return baseIntent(cfg, input, {
      mode: 'redirect',
      externalChargeId: asText(res.data.id) || input.intentId,
      redirectUrl,
      ...(input.method !== 'boleto' ? { card: { requiresRedirect: true, installments: input.installments } } : {}),
      message: 'Conclua o pagamento na página segura do Mercado Pago.',
    });
  }

  verifyWebhook(cfg: PaymentAdapterRuntimeConfig, input: WebhookInput): WebhookSignatureResult {
    const secret = (cfg.secrets.webhookSecret || '').trim();
    if (!secret) return 'unsigned';
    return verifyMercadoPagoSignature({
      secret,
      xSignature: input.headers['x-signature'],
      xRequestId: input.headers['x-request-id'],
      dataId: asText(input.query['data.id']) || asText(asObject(input.body.data).id),
    })
      ? 'valid'
      : 'invalid';
  }

  parseWebhook(input: WebhookInput): NormalizedPaymentWebhookEvent[] {
    const { body, query } = input;
    const topic = (asText(body.type) || asText(query.type) || asText(query.topic) || asText(body.topic) || asText(body.action)).toLowerCase();
    const paymentId =
      asText(query['data.id']) ||
      asText(asObject(body.data).id) ||
      asText(query.id) ||
      (asText(body.resource).split('/').pop() || '');
    return [
      {
        eventId: paymentId,
        provider: this.providerId,
        ...(paymentId ? { externalChargeId: paymentId } : {}),
        // Sem consulta à API só um corpo assinado chega a ser usado.
        status: normalizeChargeStatus(asObject(body.data).status ?? body.status),
        ...(asText(body.external_reference) ? { reference: asText(body.external_reference) } : {}),
        ignored: !paymentId || (topic !== '' && !topic.startsWith('payment')),
      },
    ];
  }

  async lookupCharge(cfg: PaymentAdapterRuntimeConfig, event: NormalizedPaymentWebhookEvent): Promise<ChargeLookupResult | null> {
    const res = await providerRequest(
      this.name,
      'GET',
      `${this.base}/v1/payments/${encodeURIComponent(event.externalChargeId || '')}`,
      this.auth(cfg),
    );
    if (res.status === 404) return null;
    if (!res.ok) throwLookupFailure(this.name, res.status);
    const amount = Number(res.data.transaction_amount);
    return {
      status: normalizeChargeStatus(res.data.status),
      statusDetail: asText(res.data.status_detail) || asText(res.data.status),
      externalChargeId: asText(res.data.id) || event.externalChargeId,
      reference: asText(res.data.external_reference),
      ...(Number.isFinite(amount) ? { amountBrl: roundBrl(amount) } : {}),
    };
  }
}

/**
 * Assinatura `x-signature` do Mercado Pago (HMAC-SHA256 de `id:…;request-id:…;ts:…;`).
 * Pares ausentes são omitidos do manifesto, como no SDK oficial.
 */
export function verifyMercadoPagoSignature(options: {
  secret: string;
  xSignature?: string;
  xRequestId?: string;
  dataId: string;
}): boolean {
  if (!options.xSignature) return false;
  const parts = new Map(
    options.xSignature.split(',').map((p) => {
      const idx = p.indexOf('=');
      return [p.slice(0, idx).trim(), p.slice(idx + 1).trim()] as const;
    }),
  );
  const ts = parts.get('ts');
  const v1 = (parts.get('v1') || '').toLowerCase();
  if (!ts || !v1) return false;
  // A documentação pede o ID alfanumérico em minúsculas; aceita também o valor recebido.
  return Array.from(new Set([options.dataId, options.dataId.toLowerCase()])).some((id) => {
    const manifest = `${id ? `id:${id};` : ''}${options.xRequestId ? `request-id:${options.xRequestId};` : ''}ts:${ts};`;
    return timingSafeStringEq(crypto.createHmac('sha256', options.secret).update(manifest).digest('hex'), v1);
  });
}

// ---------------------------------------------------------------------------
// 5. Asaas
// ---------------------------------------------------------------------------
class AsaasAdapter extends BaseAdapter {
  readonly providerId: PaymentProviderId = 'asaas';

  private baseUrl(cfg: PaymentAdapterRuntimeConfig): string {
    return cfg.environment === 'production' ? 'https://api.asaas.com/v3' : 'https://sandbox.asaas.com/api/v3';
  }

  private auth(cfg: PaymentAdapterRuntimeConfig): Record<string, string> {
    return { access_token: cfg.secrets.apiKey };
  }

  protected hasLiveCredentials(cfg: PaymentAdapterRuntimeConfig): boolean {
    return Boolean(cfg.secrets.apiKey);
  }

  requiresPayerDocument(cfg: PaymentAdapterRuntimeConfig, method: PaymentMethodKey): boolean {
    return this.canLookup(cfg) && method !== 'pay_on_delivery';
  }

  protected async probe(cfg: PaymentAdapterRuntimeConfig) {
    const res = await providerRequest(this.name, 'GET', `${this.baseUrl(cfg)}/finance/balance`, this.auth(cfg));
    return { ok: res.ok, message: res.ok ? 'Conexão Asaas validada.' : `Asaas recusou a chave de API (HTTP ${res.status}).` };
  }

  private async call(cfg: PaymentAdapterRuntimeConfig, method: 'GET' | 'POST', path: string, body?: unknown): Promise<Json> {
    const res = await providerRequest(this.name, method, `${this.baseUrl(cfg)}${path}`, this.auth(cfg), body);
    if (!res.ok) {
      const detail = asArray(res.data.errors)
        .map((e) => asText(e.description))
        .filter(Boolean)
        .join(' ');
      throwProviderRejection(this.name, res.status, detail);
    }
    return res.data;
  }

  /** A cobrança Asaas exige o identificador do cliente; reaproveita o cadastro pelo documento. */
  private async ensureCustomer(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<string> {
    const found = await this.call(cfg, 'GET', `/customers?cpfCnpj=${encodeURIComponent(input.payerDocument || '')}&limit=1`);
    const existing = asText(asArray(found.data)[0]?.id);
    if (existing) return existing;
    const created = await this.call(cfg, 'POST', '/customers', {
      name: input.payerName,
      cpfCnpj: input.payerDocument,
      email: input.payerEmail,
      notificationDisabled: true,
    });
    return asText(created.id);
  }

  protected async liveCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse> {
    const customer = await this.ensureCustomer(cfg, input);
    const dueDate = input.method === 'boleto' ? saoPauloDateIso(cfg.boletoDaysToExpire) : saoPauloDateIso();
    const value = roundBrl(input.amountBrl);
    const charge = await this.call(cfg, 'POST', '/payments', {
      customer,
      billingType: input.method === 'pix' ? 'PIX' : input.method === 'boleto' ? 'BOLETO' : 'CREDIT_CARD',
      ...(input.method === 'credit_card' && input.installments > 1
        ? { installmentCount: input.installments, totalValue: value }
        : { value }),
      dueDate,
      description: input.description,
      externalReference: input.intentId,
    });
    const chargeId = asText(charge.id);
    if (!chargeId) throwProviderRejection(this.name, 422, 'a cobrança não foi criada');
    const invoiceUrl = asText(charge.invoiceUrl);
    // A cobrança já existe no Asaas: sem o QR Code ou a linha digitável, o cliente paga nela pela página do Asaas.
    const readDetails = async (path: string, field: string): Promise<Json | null> => {
      try {
        const details = await this.call(cfg, 'GET', `/payments/${encodeURIComponent(chargeId)}/${path}`);
        if (asText(details[field])) return details;
        throwProviderRejection(this.name, 422, 'os dados de pagamento não foram gerados');
      } catch (err) {
        if (!invoiceUrl) throw err;
      }
      return null;
    };
    const hostedPage = () =>
      baseIntent(cfg, input, {
        mode: 'redirect',
        externalChargeId: chargeId,
        redirectUrl: invoiceUrl,
        message: 'Conclua o pagamento na página segura do Asaas.',
      });

    if (input.method === 'pix') {
      const qr = await readDetails('pixQrCode', 'payload');
      if (!qr) return hostedPage();
      const expiration = asText(qr.expirationDate);
      return baseIntent(cfg, input, {
        mode: 'transparent',
        externalChargeId: chargeId,
        pix: {
          qrCodeText: asText(qr.payload),
          ...(asText(qr.encodedImage) ? { qrCodeBase64: asText(qr.encodedImage) } : {}),
          // O Asaas devolve "AAAA-MM-DD HH:MM:SS" no horário de Brasília.
          expiresAt: expiration
            ? new Date(`${expiration.replace(' ', 'T')}-03:00`).toISOString()
            : new Date(Date.now() + cfg.pixExpirationMinutes * 60_000).toISOString(),
        },
      });
    }
    if (input.method === 'boleto') {
      const field = await readDetails('identificationField', 'identificationField');
      if (!field) return hostedPage();
      const pdfUrl = asText(charge.bankSlipUrl) || invoiceUrl;
      return baseIntent(cfg, input, {
        mode: 'transparent',
        externalChargeId: chargeId,
        boleto: {
          digitableLine: asText(field.identificationField),
          ...(asText(field.barCode) ? { barcode: asText(field.barCode) } : {}),
          ...(pdfUrl ? { pdfUrl } : {}),
          dueDate,
        },
      });
    }
    if (!invoiceUrl) throwProviderRejection(this.name, 422, 'a página de pagamento não foi criada');
    return baseIntent(cfg, input, {
      mode: 'redirect',
      externalChargeId: chargeId,
      redirectUrl: invoiceUrl,
      card: { installments: input.installments, requiresRedirect: true },
      message: 'Conclua o pagamento na página segura do Asaas.',
    });
  }

  parseWebhook(input: WebhookInput): NormalizedPaymentWebhookEvent[] {
    const payment = asObject(input.body.payment);
    const id = asText(payment.id);
    const reference = asText(payment.externalReference);
    const amount = Number(payment.value);
    return [
      {
        eventId: asText(input.body.id) || `${id}_${asText(input.body.event)}`,
        provider: this.providerId,
        ...(id ? { externalChargeId: id } : {}),
        ...(reference ? { reference } : {}),
        status: normalizeChargeStatus(payment.status ?? input.body.event),
        statusDetail: asText(input.body.event),
        ...(Number.isFinite(amount) && !payment.installment ? { amountBrl: roundBrl(amount) } : {}),
        ignored: !id,
      },
    ];
  }

  async lookupCharge(cfg: PaymentAdapterRuntimeConfig, event: NormalizedPaymentWebhookEvent): Promise<ChargeLookupResult | null> {
    const res = await providerRequest(
      this.name,
      'GET',
      `${this.baseUrl(cfg)}/payments/${encodeURIComponent(event.externalChargeId || '')}`,
      this.auth(cfg),
    );
    if (res.status === 404) return null;
    if (!res.ok) throwLookupFailure(this.name, res.status);
    const amount = Number(res.data.value);
    return {
      status: res.data.deleted === true ? 'canceled' : normalizeChargeStatus(res.data.status),
      statusDetail: asText(res.data.status),
      externalChargeId: asText(res.data.id) || event.externalChargeId,
      reference: asText(res.data.externalReference),
      // Em parcelamento, `value` é o valor da parcela, não o total.
      ...(Number.isFinite(amount) && !res.data.installment ? { amountBrl: roundBrl(amount) } : {}),
    };
  }
}

// ---------------------------------------------------------------------------
// 7..14. Bancos com API própria (Inter, C6, Sicoob, Sicredi, BB, Itaú, Bradesco, Santander)
//
// O CampoPet ainda não chama a API desses bancos. Em produção eles funcionam somente com Pix
// estático na chave da loja; boleto e cartão são recusados em vez de simulados.
// ---------------------------------------------------------------------------
class BankStaticPixAdapter extends BaseAdapter {
  readonly providerId: PaymentProviderId;

  constructor(providerId: PaymentProviderId) {
    super();
    this.providerId = providerId;
  }

  protected hasLiveCredentials(cfg: PaymentAdapterRuntimeConfig): boolean {
    return Boolean(cfg.pixKey);
  }

  protected async probe(_cfg: PaymentAdapterRuntimeConfig) {
    return {
      ok: true,
      message:
        `Chave Pix da loja pronta para ${this.name}. A cobrança automática pela API do banco ainda não está disponível: ` +
        'o Pix usa QR Code estático com conferência manual, e boleto e cartão ficam desativados em produção.',
    };
  }

  operationalMethods(cfg: PaymentAdapterRuntimeConfig): PaymentMethodKey[] {
    if (isSimulatedRuntime(cfg)) return super.operationalMethods(cfg);
    return cfg.pixKey ? ['pix'] : [];
  }

  protected async liveCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput) {
    return staticPixIntent(cfg, input);
  }

  canLookup(_cfg: PaymentAdapterRuntimeConfig): boolean {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 6. Efí Bank — Pix dinâmico pela API Pix (OAuth2 + certificado de cliente)
//
// Sem as credenciais completas continua no Pix estático. Boleto e cartão usam outra API da Efí,
// que o CampoPet não chama.
// ---------------------------------------------------------------------------
const EFI_TXID_RE = /^[a-zA-Z0-9]{26,35}$/;
const EFI_MAX_SESSIONS = 500;
const efiSessions = new Map<string, { token: string; scope: string; expiresAtMs: number }>();

class EfiPixAdapter extends BankStaticPixAdapter {
  readonly confirmsByPolling = true;

  constructor() {
    super('efi');
  }

  private hasApi(cfg: PaymentAdapterRuntimeConfig): boolean {
    const { clientSecret, certificatePem, privateKeyPem } = cfg.secrets;
    return Boolean(cfg.pixKey && cfg.accountMetadata.clientId && clientSecret && certificatePem && privateKeyPem);
  }

  private request(cfg: PaymentAdapterRuntimeConfig, method: 'GET' | 'POST' | 'PUT', path: string, headers: Record<string, string>, body?: unknown) {
    const host = cfg.environment === 'production' ? 'https://pix.api.efipay.com.br' : 'https://pix-h.api.efipay.com.br';
    return mtlsRequest(this.name, method, `${host}${path}`, { cert: cfg.secrets.certificatePem, key: cfg.secrets.privateKeyPem }, headers, body);
  }

  /** O token vale uma hora e é reaproveitado; `renew` descarta o que a Efí recusou. */
  private async session(cfg: PaymentAdapterRuntimeConfig, renew = false) {
    const basic = Buffer.from(`${cfg.accountMetadata.clientId}:${cfg.secrets.clientSecret}`).toString('base64');
    const cacheKey = crypto.createHash('sha256').update(`${cfg.environment}|${basic}|${cfg.secrets.certificatePem}`).digest('hex');
    const now = Date.now();
    const cached = efiSessions.get(cacheKey);
    if (cached && !renew && cached.expiresAtMs > now) return cached;
    const auth = await this.request(cfg, 'POST', '/oauth/token', { Authorization: `Basic ${basic}` }, { grant_type: 'client_credentials' });
    const token = asText(auth.data.access_token);
    if (!auth.ok || !token) throwProviderRejection(this.name, auth.ok ? 401 : auth.status, this.detail(auth.data));
    const session = {
      token,
      scope: asText(auth.data.scope),
      expiresAtMs: Date.now() + (Number(auth.data.expires_in) || 300) * 1000 - 60_000,
    };
    if (efiSessions.size >= EFI_MAX_SESSIONS) {
      for (const [k, v] of efiSessions) {
        if (v.expiresAtMs <= now) efiSessions.delete(k);
      }
      if (efiSessions.size >= EFI_MAX_SESSIONS) {
        const oldest = efiSessions.keys().next().value;
        if (oldest !== undefined) efiSessions.delete(oldest);
      }
    }
    efiSessions.set(cacheKey, session);
    return session;
  }

  private async call(cfg: PaymentAdapterRuntimeConfig, method: 'GET' | 'PUT', path: string, body?: unknown, headers: Record<string, string> = {}) {
    const send = async (renew: boolean) =>
      this.request(cfg, method, path, { ...headers, Authorization: `Bearer ${(await this.session(cfg, renew)).token}` }, body);
    const res = await send(false);
    return res.status === 401 ? send(true) : res;
  }

  private detail(data: Json): string {
    return asText(data.mensagem) || asText(data.detail) || asText(data.error_description);
  }

  protected async probe(cfg: PaymentAdapterRuntimeConfig) {
    if (!this.hasApi(cfg)) return super.probe(cfg);
    const { scope } = await this.session(cfg, true);
    const missing = ['cob.write', 'cob.read'].filter((s) => !scope.split(/\s+/).includes(s));
    return missing.length > 0
      ? { ok: false, message: `A Efí aceitou o acesso, mas falta liberar ${missing.join(' e ')} na aplicação (API > Aplicações).` }
      : { ok: true, message: 'Conexão Efí validada. O Pix sai com QR Code dinâmico e baixa automática.' };
  }

  protected async liveCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse> {
    if (!this.hasApi(cfg)) return super.liveCharge(cfg, input);
    try {
      return await this.dynamicCharge(cfg, input);
    } catch (err) {
      if (!(err instanceof PaymentError)) throw err;
      // A venda não para: o Pix sai na mesma chave da loja, com conferência manual.
      logStructured('warn', 'payments.efi.static_fallback', input.intentId, { storeId: cfg.storeId, code: err.code });
      return super.liveCharge(cfg, input);
    }
  }

  private async dynamicCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse> {
    const txid = crypto.createHash('sha256').update(`${cfg.storeId}|${input.intentId}`).digest('hex').slice(0, 32);
    const document = input.payerDocument || '';
    const res = await this.call(cfg, 'PUT', `/v2/cob/${txid}`, {
      calendario: { expiracao: cfg.pixExpirationMinutes * 60 },
      ...(document ? { devedor: { [document.length === 14 ? 'cnpj' : 'cpf']: document, nome: input.payerName.slice(0, 200) } } : {}),
      valor: { original: input.amountBrl.toFixed(2) },
      chave: cfg.pixKey,
      solicitacaoPagador: input.description.slice(0, 140),
    });
    if (!res.ok) throwProviderRejection(this.name, res.status, this.detail(res.data));
    const qrCodeText = asText(res.data.pixCopiaECola);
    if (!qrCodeText) throwProviderRejection(this.name, 422, 'o QR Code Pix não foi gerado');
    return baseIntent(cfg, input, {
      mode: 'transparent',
      externalChargeId: txid,
      pix: { qrCodeText, expiresAt: new Date(Date.now() + cfg.pixExpirationMinutes * 60_000).toISOString() },
    });
  }

  /** O aviso da Efí não traz assinatura: cada pagamento é conferido na API antes da baixa. */
  verifyWebhook(cfg: PaymentAdapterRuntimeConfig, input: WebhookInput): WebhookSignatureResult {
    return this.canLookup(cfg) ? 'unsigned' : verifySharedSecret(cfg, input.headers);
  }

  parseWebhook(input: WebhookInput): NormalizedPaymentWebhookEvent[] {
    return genericWebhookParser(this.providerId, input).filter((e) => EFI_TXID_RE.test(e.externalChargeId || ''));
  }

  canLookup(cfg: PaymentAdapterRuntimeConfig): boolean {
    return !isSimulatedRuntime(cfg) && this.hasApi(cfg);
  }

  async lookupCharge(cfg: PaymentAdapterRuntimeConfig, event: NormalizedPaymentWebhookEvent): Promise<ChargeLookupResult | null> {
    const txid = event.externalChargeId || '';
    // Pix estático gerado antes das credenciais usa outro formato e não existe na API.
    if (!EFI_TXID_RE.test(txid)) return null;
    const res = await this.call(cfg, 'GET', `/v2/cob/${txid}`);
    if (res.status === 404 || asText(res.data.nome) === 'cobranca_nao_encontrada') return null;
    if (!res.ok) throwLookupFailure(this.name, res.status);
    const status = asText(res.data.status).toUpperCase();
    if (status.startsWith('REMOVIDA')) return { status: 'canceled', statusDetail: status.toLowerCase(), externalChargeId: txid };
    if (status !== 'CONCLUIDA') return { status: 'pending', statusDetail: status.toLowerCase(), externalChargeId: txid };
    const received = asArray(res.data.pix);
    const amount = received.reduce((sum, p) => sum + Number(p.valor || 0), 0) || Number(asObject(res.data.valor).original);
    const returned = received
      .flatMap((p) => asArray(p.devolucoes))
      .filter((d) => asText(d.status).toUpperCase() === 'DEVOLVIDO')
      .reduce((sum, d) => sum + Number(d.valor || 0), 0);
    const refunded = returned > 0 && roundBrl(returned) >= roundBrl(amount);
    return {
      status: refunded ? 'refunded' : 'paid',
      statusDetail: refunded ? 'pix_devolvido' : 'pix_recebido',
      externalChargeId: txid,
      amountBrl: roundBrl(amount),
    };
  }

  /** Cada chave Pix aceita um único endereço de aviso: o de outro sistema só é trocado com confirmação. */
  async registerWebhook(cfg: PaymentAdapterRuntimeConfig, webhookUrl: string, replace: boolean): Promise<WebhookRegistration> {
    if (!this.canLookup(cfg)) {
      throw new PaymentError(409, 'PAYMENT_CREDENTIALS_MISSING', `Salve ${this.name} em produção com todas as credenciais antes de ativar o aviso.`);
    }
    const path = `/v2/webhook/${encodeURIComponent(cfg.pixKey)}`;
    // `ignorar=` evita que a Efí acrescente "/pix" ao caminho.
    const target = `${webhookUrl}?ignorar=`;
    const current = await this.call(cfg, 'GET', path);
    if (!current.ok && current.status !== 404 && !asText(current.data.nome).includes('nao_encontrad')) {
      throwProviderRejection(this.name, current.status, this.detail(current.data) || 'libere os escopos webhook.read e webhook.write');
    }
    const currentUrl = current.ok ? asText(current.data.webhookUrl) : '';
    if (currentUrl === target) return { status: 'registered' };
    if (currentUrl && !replace) return { status: 'conflict', currentUrl };
    const res = await this.call(cfg, 'PUT', path, { webhookUrl: target }, { 'x-skip-mtls-checking': 'true' });
    if (!res.ok) throwProviderRejection(this.name, res.status, this.detail(res.data));
    return { status: 'registered' };
  }
}

// ---------------------------------------------------------------------------
// 15. Pix manual / chave própria
// ---------------------------------------------------------------------------
class CustomPixManualAdapter extends BankStaticPixAdapter {
  constructor() {
    super('custom_pix_manual');
  }

  async testConnection(cfg: PaymentAdapterRuntimeConfig): Promise<AdapterTestResult> {
    const ok = Boolean(cfg.pixKey) || cfg.isDemo;
    return {
      ok,
      provider: this.providerId,
      environment: cfg.environment,
      mode: 'manual',
      message: ok
        ? 'Chave Pix da loja pronta para gerar QR Code. A confirmação do pagamento é manual.'
        : 'Informe a chave Pix da loja para habilitar o QR Code.',
      latencyMs: 0,
    };
  }

  /** Pix manual não tem ambiente de testes: sem chave da loja não há cobrança. */
  operationalMethods(cfg: PaymentAdapterRuntimeConfig): PaymentMethodKey[] {
    return cfg.isDemo || cfg.pixKey ? ['pix'] : [];
  }

  async createCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse> {
    if (cfg.isDemo) return super.createCharge(cfg, input);
    return super.createCharge({ ...cfg, environment: 'production' }, input);
  }

  verifyWebhook(): WebhookSignatureResult {
    return 'invalid';
  }
}

export function createPaymentAdapter(providerId: PaymentProviderId): IPaymentGatewayAdapter {
  switch (providerId) {
    case 'stone':
      return new StonePagarmeAdapter();
    case 'infinitepay':
      return new InfinitePayAdapter();
    case 'pagbank':
      return new PagBankAdapter();
    case 'mercadopago':
      return new MercadoPagoStoreAdapter();
    case 'asaas':
      return new AsaasAdapter();
    case 'efi':
      return new EfiPixAdapter();
    case 'banco_inter':
    case 'c6_bank':
    case 'sicoob':
    case 'sicredi':
    case 'banco_do_brasil':
    case 'itau':
    case 'bradesco':
    case 'santander':
      return new BankStaticPixAdapter(providerId);
    default:
      return new CustomPixManualAdapter();
  }
}
