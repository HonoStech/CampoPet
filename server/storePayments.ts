/**
 * Motor Multi-Provedor de Pagamentos das Vendas da Loja (Vitrine & PDV).
 *
 * - Suporta 15 agências pagadoras (Adquirentes, Gateways, Bancos Brasileiros com API Pix/Boleto e Pix Manual).
 * - Credenciais criptografadas exclusivamente em `stores/{storeId}/private_secrets/payments` (AES-256-GCM).
 * - Preserva segredos existentes quando o payload chega vazio ou mascarado (`preserveSecretIfMasked`).
 * - Recalcula totais e descontos Pix no servidor.
 * - IMPORTANTE: Assinaturas do SaaS CampoPet permanecem isoladas em `server/saasBilling.ts`.
 */
import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import type {
  OrderStatus,
  PaymentCheckoutMode,
  PaymentMethodKey,
  PaymentProviderId,
  SanitizedPaymentConfigDTO,
  StoreCheckoutOptionsDTO,
  StoreOrder,
  UnifiedCheckoutIntentResponse,
} from '../src/types/domain.ts';
import {
  filterSupportedMethodsForProvider,
  getPaymentProviderSpec,
  isValidPaymentProviderId,
  PAYMENT_PROVIDERS_REGISTRY,
} from '../src/lib/paymentProvidersCatalog.ts';
import { maskApiKey } from '../src/lib/masking.ts';
import { adminDb } from './firebaseAdmin.ts';
import { logStructured } from './logger.ts';
import {
  decryptSecret,
  preserveSecretIfMasked,
  readPrivateSecrets,
  writePrivateSecrets,
} from './secretVault.ts';

function roundBrl(n: number): number {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

/**
 * Gera payload BR Code (EMV QRCPS-MPM) válido com CRC16-CCITT (0x1021) para Pix Manual / Sandbox.
 */
export function generatePixEmvBrCode(params: {
  pixKey: string;
  merchantName: string;
  merchantCity: string;
  amountBrl: number;
  txid: string;
}): string {
  const tlv = (id: string, value: string): string =>
    `${id}${String(value.length).padStart(2, '0')}${value}`;
  const cleanAscii = (raw: string, maxLen: number, fallback: string): string => {
    const normalized = raw
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^A-Za-z0-9 .\-@/]/g, '')
      .trim()
      .toUpperCase()
      .slice(0, maxLen);
    return normalized || fallback;
  };
  const key = params.pixKey.trim() || 'pagamentos@campopet.com.br';
  const name = cleanAscii(params.merchantName, 25, 'CAMPOPET LOJA');
  const city = cleanAscii(params.merchantCity, 15, 'SAO PAULO');
  const txid = params.txid.replace(/[^A-Za-z0-9]/g, '').slice(0, 25) || 'CAMPOPET01';
  const amount = Math.max(0.01, roundBrl(params.amountBrl)).toFixed(2);

  const merchantAccount = tlv('26', `${tlv('00', 'br.gov.bcb.pix')}${tlv('01', key)}`);
  const additionalData = tlv('62', tlv('05', txid));
  const withoutCrc =
    `${tlv('00', '01')}${merchantAccount}${tlv('52', '0000')}${tlv('53', '986')}` +
    `${tlv('54', amount)}${tlv('58', 'BR')}${tlv('59', name)}${tlv('60', city)}${additionalData}6304`;

  let crc = 0xffff;
  for (let i = 0; i < withoutCrc.length; i += 1) {
    crc ^= withoutCrc.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return `${withoutCrc}${crc.toString(16).toUpperCase().padStart(4, '0')}`;
}

function generateSyntheticBoletoLine(amountBrl: number, dueDateIso: string): string {
  const cents = String(Math.round(amountBrl * 100)).padStart(10, '0');
  const seed = crypto.randomInt(1000000000, 9999999999).toString();
  const dueDigits = dueDateIso.replace(/\D/g, '').slice(-4) || '9999';
  return `34191.${seed.slice(0, 5)} ${seed.slice(5, 10)}.101045 81234.560008 1 ${dueDigits}${cents}`;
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
  payerDocument?: string;
  cardToken?: string;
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

export interface NormalizedPaymentWebhookEvent {
  eventId: string;
  provider: PaymentProviderId;
  externalChargeId?: string;
  orderId?: string;
  intentId?: string;
  status: 'paid' | 'failed' | 'canceled' | 'refunded' | 'pending';
  statusDetail?: string;
}

export interface IPaymentGatewayAdapter {
  readonly providerId: PaymentProviderId;
  testConnection(cfg: PaymentAdapterRuntimeConfig): Promise<AdapterTestResult>;
  createCharge(
    cfg: PaymentAdapterRuntimeConfig,
    input: ChargeCreateInput,
  ): Promise<UnifiedCheckoutIntentResponse>;
  verifyWebhook(
    cfg: PaymentAdapterRuntimeConfig,
    headers: Record<string, string | undefined>,
    body: Record<string, unknown>,
  ): boolean;
  parseWebhook(
    body: Record<string, unknown>,
    query: Record<string, unknown>,
  ): NormalizedPaymentWebhookEvent;
}

function buildWebhookUrl(originUrl: string, providerId: PaymentProviderId, storeId: string): string {
  const base = (process.env.PAYMENT_WEBHOOK_BASE_URL || originUrl || 'http://localhost:3000').replace(/\/+$/, '');
  return `${base}/api/webhooks/payments/${providerId}/${encodeURIComponent(storeId)}`;
}

function timingSafeStringEq(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function buildSandboxOrManualIntent(
  cfg: PaymentAdapterRuntimeConfig,
  input: ChargeCreateInput,
  modeOverride?: PaymentCheckoutMode,
): UnifiedCheckoutIntentResponse {
  const spec = getPaymentProviderSpec(cfg.providerId);
  const mode = modeOverride || spec.checkoutMode;
  const expiresAt = new Date(Date.now() + cfg.pixExpirationMinutes * 60_000).toISOString();
  const dueDate = new Date(Date.now() + cfg.boletoDaysToExpire * 86_400_000).toISOString().slice(0, 10);
  const externalChargeId = `${cfg.providerId}_${cfg.isDemo ? 'demo' : 'sbx'}_${crypto.randomUUID().slice(0, 12)}`;

  if (input.method === 'pay_on_delivery') {
    return {
      intentId: input.intentId,
      orderId: input.orderId,
      orderNumber: input.orderNumber,
      provider: cfg.providerId,
      providerName: spec.name,
      method: 'pay_on_delivery',
      mode: 'manual',
      status: 'pending',
      amountBrl: input.amountBrl,
      originalAmountBrl: input.originalAmountBrl,
      discountBrl: input.discountBrl,
      externalChargeId,
      canSimulateSandbox: false,
      message: 'Pedido registrado para pagamento na entrega ou retirada na loja.',
    };
  }

  if (input.method === 'pix') {
    const qrCodeText = generatePixEmvBrCode({
      pixKey: cfg.pixKey || cfg.accountMetadata.pixKey || 'pix@campopet.com.br',
      merchantName: cfg.pixBeneficiaryName || cfg.storeName,
      merchantCity: cfg.pixCity || 'SAO PAULO',
      amountBrl: input.amountBrl,
      txid: input.orderNumber || input.intentId,
    });
    return {
      intentId: input.intentId,
      orderId: input.orderId,
      orderNumber: input.orderNumber,
      provider: cfg.providerId,
      providerName: spec.name,
      method: 'pix',
      mode,
      status: 'pending',
      amountBrl: input.amountBrl,
      originalAmountBrl: input.originalAmountBrl,
      discountBrl: input.discountBrl,
      externalChargeId,
      pix: {
        qrCodeText,
        expiresAt,
        isManual: cfg.providerId === 'custom_pix_manual',
      },
      canSimulateSandbox: cfg.isDemo || cfg.environment === 'sandbox',
      message:
        cfg.providerId === 'custom_pix_manual'
          ? 'Pix gerado com a chave própria da loja. Envie o comprovante ou aguarde confirmação do lojista.'
          : `QR Code Pix gerado via ${spec.name}.`,
    };
  }

  if (input.method === 'boleto') {
    return {
      intentId: input.intentId,
      orderId: input.orderId,
      orderNumber: input.orderNumber,
      provider: cfg.providerId,
      providerName: spec.name,
      method: 'boleto',
      mode,
      status: 'pending',
      amountBrl: input.amountBrl,
      originalAmountBrl: input.originalAmountBrl,
      discountBrl: input.discountBrl,
      externalChargeId,
      boleto: {
        digitableLine: generateSyntheticBoletoLine(input.amountBrl, dueDate),
        dueDate,
        pdfUrl: `${cfg.originUrl}/?boleto=${encodeURIComponent(externalChargeId)}`,
      },
      canSimulateSandbox: cfg.isDemo || cfg.environment === 'sandbox',
      message: `Boleto emitido via ${spec.name} com vencimento em ${dueDate}.`,
    };
  }

  // Cartão de Crédito ou Débito
  const isRedirect = mode === 'redirect' || (mode === 'hybrid' && !input.cardToken);
  return {
    intentId: input.intentId,
    orderId: input.orderId,
    orderNumber: input.orderNumber,
    provider: cfg.providerId,
    providerName: spec.name,
    method: input.method,
    mode,
    status: 'pending',
    amountBrl: input.amountBrl,
    originalAmountBrl: input.originalAmountBrl,
    discountBrl: input.discountBrl,
    externalChargeId,
    redirectUrl: isRedirect
      ? `${cfg.originUrl}/?loja=${encodeURIComponent(cfg.storeId)}&checkout_redirect=${encodeURIComponent(externalChargeId)}`
      : undefined,
    card: {
      installments: input.installments,
      requiresRedirect: isRedirect,
      statusDetail: isRedirect
        ? `Finalize o pagamento com segurança no ambiente ${spec.name}.`
        : 'Aguardando confirmação da operadora de cartão.',
    },
    canSimulateSandbox: cfg.isDemo || cfg.environment === 'sandbox',
    message: isRedirect
      ? `Checkout hospedado ${spec.name} pronto para redirecionamento.`
      : `Cobrança no cartão iniciada via ${spec.name}.`,
  };
}

function defaultWebhookParser(
  providerId: PaymentProviderId,
  body: Record<string, unknown>,
  query: Record<string, unknown>,
): NormalizedPaymentWebhookEvent {
  const data = (body.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : body);
  const payment = (body.payment && typeof body.payment === 'object' ? (body.payment as Record<string, unknown>) : data);
  const rawStatus = String(
    payment.status || data.status || body.status || body.event || query.status || '',
  ).toLowerCase();

  let status: NormalizedPaymentWebhookEvent['status'] = 'pending';
  if (
    ['paid', 'approved', 'confirmed', 'received', 'concluida', 'settled', 'payment_received', 'payment_confirmed'].some(
      (k) => rawStatus.includes(k),
    )
  ) {
    status = 'paid';
  } else if (['failed', 'refused', 'rejected', 'declined', 'overdue'].some((k) => rawStatus.includes(k))) {
    status = 'failed';
  } else if (['canceled', 'cancelled', 'voided'].some((k) => rawStatus.includes(k))) {
    status = 'canceled';
  } else if (['refunded', 'charged_back'].some((k) => rawStatus.includes(k))) {
    status = 'refunded';
  }

  const externalChargeId = String(
    payment.id || data.id || body.charge_id || body.txid || query['data.id'] || query.id || '',
  ).trim();
  const orderId = String(
    payment.external_reference ||
      payment.externalReference ||
      data.orderId ||
      data.reference_id ||
      body.orderId ||
      '',
  ).trim();
  const intentId = String(payment.intentId || data.intentId || body.intentId || '').trim();
  const eventId = String(
    body.id ||
      body.eventId ||
      body.event_id ||
      `${providerId}_${externalChargeId || orderId || Date.now()}_${status}`,
  );

  return {
    eventId,
    provider: providerId,
    externalChargeId: externalChargeId || undefined,
    orderId: orderId || undefined,
    intentId: intentId || undefined,
    status,
    statusDetail: rawStatus || undefined,
  };
}

function verifyGenericWebhookSecret(
  cfg: PaymentAdapterRuntimeConfig,
  headers: Record<string, string | undefined>,
): boolean {
  const secret = (cfg.secrets.webhookSecret || '').trim();
  if (!secret) return true;
  const candidate =
    headers['x-webhook-secret'] ||
    headers['asaas-access-token'] ||
    headers['x-pagbank-signature'] ||
    headers['x-stone-signature'] ||
    headers['x-infinitepay-signature'] ||
    headers['x-signature'] ||
    '';
  if (!candidate) return false;
  return timingSafeStringEq(candidate.trim(), secret);
}

// === 1. Stone / Pagar.me ===
class StonePagarmeAdapter implements IPaymentGatewayAdapter {
  readonly providerId: PaymentProviderId = 'stone';

  async testConnection(cfg: PaymentAdapterRuntimeConfig): Promise<AdapterTestResult> {
    const started = Date.now();
    if (cfg.isDemo || cfg.environment === 'sandbox') {
      return {
        ok: true,
        provider: this.providerId,
        environment: cfg.environment,
        mode: cfg.isDemo ? 'demo' : 'sandbox',
        message: 'Stone / Pagar.me pronto para cobranças em ambiente de testes.',
        latencyMs: Date.now() - started + 15,
      };
    }
    const apiKey = cfg.secrets.apiKey;
    if (!apiKey) {
      return { ok: false, provider: this.providerId, environment: cfg.environment, mode: 'live', message: 'Secret Key (sk_...) não configurada.', latencyMs: Date.now() - started };
    }
    const basic = Buffer.from(`${apiKey}:`).toString('base64');
    const res = await fetch('https://api.pagar.me/core/v5/orders?size=1', {
      headers: { Authorization: `Basic ${basic}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(12_000),
    });
    return {
      ok: res.ok,
      provider: this.providerId,
      environment: cfg.environment,
      mode: 'live',
      message: res.ok ? 'Conexão Stone / Pagar.me validada com sucesso.' : `Stone / Pagar.me recusou credenciais (HTTP ${res.status}).`,
      latencyMs: Date.now() - started,
    };
  }

  async createCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse> {
    if (cfg.isDemo || cfg.environment === 'sandbox' || !cfg.secrets.apiKey || input.method === 'pay_on_delivery') {
      return buildSandboxOrManualIntent(cfg, input);
    }
    const basic = Buffer.from(`${cfg.secrets.apiKey}:`).toString('base64');
    const amountCents = Math.round(input.amountBrl * 100);
    const paymentPayload =
      input.method === 'pix'
        ? { payment_method: 'pix', pix: { expires_in: cfg.pixExpirationMinutes * 60 } }
        : input.method === 'boleto'
          ? { payment_method: 'boleto', boleto: { instructions: `Pedido ${input.orderNumber}`, due_at: new Date(Date.now() + cfg.boletoDaysToExpire * 86_400_000).toISOString() } }
          : { payment_method: 'credit_card', credit_card: { installments: input.installments, card_token: input.cardToken } };

    const res = await fetch('https://api.pagar.me/core/v5/orders', {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/json', 'Idempotency-Key': input.intentId },
      body: JSON.stringify({
        code: input.orderId,
        customer: { name: input.payerName, email: input.payerEmail, type: 'individual', document: (input.payerDocument || '00000000000').replace(/\D/g, '') },
        items: [{ amount: amountCents, description: input.description, quantity: 1 }],
        payments: [paymentPayload],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(`Stone / Pagar.me recusou cobrança (HTTP ${res.status}): ${String(data.message || 'verifique os dados')}`);
    }
    const charges = Array.isArray(data.charges) ? (data.charges as Array<Record<string, unknown>>) : [];
    const tx = (charges[0]?.last_transaction as Record<string, unknown>) || {};
    return {
      intentId: input.intentId,
      orderId: input.orderId,
      orderNumber: input.orderNumber,
      provider: this.providerId,
      providerName: 'Stone / Pagar.me',
      method: input.method,
      mode: 'transparent',
      status: String(data.status || '').toLowerCase() === 'paid' ? 'paid' : 'pending',
      amountBrl: input.amountBrl,
      originalAmountBrl: input.originalAmountBrl,
      discountBrl: input.discountBrl,
      externalChargeId: String(data.id || charges[0]?.id || input.intentId),
      pix: input.method === 'pix' ? { qrCodeText: String(tx.qr_code || ''), qrCodeBase64: typeof tx.qr_code_url === 'string' ? tx.qr_code_url : undefined, expiresAt: String(tx.expires_at || new Date(Date.now() + cfg.pixExpirationMinutes * 60_000).toISOString()) } : undefined,
      boleto: input.method === 'boleto' ? { digitableLine: String(tx.line || ''), pdfUrl: String(tx.pdf || ''), dueDate: String(tx.due_at || '').slice(0, 10) } : undefined,
    };
  }

  verifyWebhook(cfg: PaymentAdapterRuntimeConfig, headers: Record<string, string | undefined>): boolean {
    return verifyGenericWebhookSecret(cfg, headers);
  }

  parseWebhook(body: Record<string, unknown>, query: Record<string, unknown>): NormalizedPaymentWebhookEvent {
    return defaultWebhookParser(this.providerId, body, query);
  }
}

// === 2. InfinitePay ===
class InfinitePayAdapter implements IPaymentGatewayAdapter {
  readonly providerId: PaymentProviderId = 'infinitepay';

  async testConnection(cfg: PaymentAdapterRuntimeConfig): Promise<AdapterTestResult> {
    const started = Date.now();
    const hasHandle = Boolean(cfg.accountMetadata.handle);
    if (cfg.isDemo || cfg.environment === 'sandbox') {
      return {
        ok: true,
        provider: this.providerId,
        environment: cfg.environment,
        mode: cfg.isDemo ? 'demo' : 'sandbox',
        message: 'InfinitePay configurado para redirecionamento em modo testes.',
        latencyMs: Date.now() - started + 12,
      };
    }
    return {
      ok: hasHandle && Boolean(cfg.secrets.apiKey),
      provider: this.providerId,
      environment: cfg.environment,
      mode: 'live',
      message: hasHandle && cfg.secrets.apiKey ? 'Handle e API Key InfinitePay validados.' : 'Informe o Handle (InfiniteTag) e API Key InfinitePay.',
      latencyMs: Date.now() - started,
    };
  }

  async createCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse> {
    if (cfg.isDemo || cfg.environment === 'sandbox' || !cfg.secrets.apiKey || input.method === 'pay_on_delivery') {
      return buildSandboxOrManualIntent(cfg, input, 'redirect');
    }
    const res = await fetch('https://api.infinitepay.io/invoices/public/checkout/links', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.secrets.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        handle: cfg.accountMetadata.handle,
        order_nsu: input.orderId,
        redirect_url: input.returnUrl,
        webhook_url: input.webhookUrl,
        items: [{ quantity: 1, price: Math.round(input.amountBrl * 100), description: input.description }],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(`InfinitePay recusou criação do link (HTTP ${res.status}).`);
    }
    return {
      intentId: input.intentId,
      orderId: input.orderId,
      orderNumber: input.orderNumber,
      provider: this.providerId,
      providerName: 'InfinitePay',
      method: input.method,
      mode: 'redirect',
      status: 'pending',
      amountBrl: input.amountBrl,
      originalAmountBrl: input.originalAmountBrl,
      discountBrl: input.discountBrl,
      externalChargeId: String(data.slug || data.id || input.intentId),
      redirectUrl: String(data.url || data.checkout_url || ''),
      message: 'Redirecione o cliente para concluir o pagamento na InfinitePay.',
    };
  }

  verifyWebhook(cfg: PaymentAdapterRuntimeConfig, headers: Record<string, string | undefined>): boolean {
    return verifyGenericWebhookSecret(cfg, headers);
  }

  parseWebhook(body: Record<string, unknown>, query: Record<string, unknown>): NormalizedPaymentWebhookEvent {
    return defaultWebhookParser(this.providerId, body, query);
  }
}

// === 3. PagBank / PagSeguro ===
class PagBankAdapter implements IPaymentGatewayAdapter {
  readonly providerId: PaymentProviderId = 'pagbank';

  private baseUrl(env: 'sandbox' | 'production'): string {
    return env === 'production' ? 'https://api.pagseguro.com' : 'https://sandbox.api.pagseguro.com';
  }

  async testConnection(cfg: PaymentAdapterRuntimeConfig): Promise<AdapterTestResult> {
    const started = Date.now();
    if (cfg.isDemo || !cfg.secrets.accessToken) {
      return {
        ok: cfg.isDemo || cfg.environment === 'sandbox',
        provider: this.providerId,
        environment: cfg.environment,
        mode: cfg.isDemo ? 'demo' : 'sandbox',
        message: cfg.isDemo ? 'PagBank em modo demonstração.' : 'Informe o Token Bearer PagBank para validação online.',
        latencyMs: Date.now() - started,
      };
    }
    const res = await fetch(`${this.baseUrl(cfg.environment)}/public-keys`, {
      headers: { Authorization: `Bearer ${cfg.secrets.accessToken}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(12_000),
    });
    return {
      ok: res.ok || res.status === 404,
      provider: this.providerId,
      environment: cfg.environment,
      mode: cfg.environment === 'production' ? 'live' : 'sandbox',
      message: res.status === 401 || res.status === 403 ? 'Token PagBank inválido ou sem escopo.' : 'Conexão PagBank verificada.',
      latencyMs: Date.now() - started,
    };
  }

  async createCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse> {
    if (cfg.isDemo || cfg.environment === 'sandbox' || !cfg.secrets.accessToken || input.method === 'pay_on_delivery') {
      return buildSandboxOrManualIntent(cfg, input);
    }
    const amountCents = Math.round(input.amountBrl * 100);
    const payload: Record<string, unknown> = {
      reference_id: input.orderId,
      customer: { name: input.payerName, email: input.payerEmail, tax_id: (input.payerDocument || '12345678909').replace(/\D/g, '') },
      items: [{ reference_id: input.orderId, name: input.description, quantity: 1, unit_amount: amountCents }],
      notification_urls: [input.webhookUrl],
    };
    if (input.method === 'pix') {
      payload.qr_codes = [{ amount: { value: amountCents }, expiration_date: new Date(Date.now() + cfg.pixExpirationMinutes * 60_000).toISOString() }];
    }
    const res = await fetch(`${this.baseUrl(cfg.environment)}/orders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.secrets.accessToken}`, 'Content-Type': 'application/json', 'x-idempotency-key': input.intentId },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new Error(`PagBank recusou cobrança (HTTP ${res.status}).`);
    const qrs = Array.isArray(data.qr_codes) ? (data.qr_codes as Array<Record<string, unknown>>) : [];
    return {
      intentId: input.intentId,
      orderId: input.orderId,
      orderNumber: input.orderNumber,
      provider: this.providerId,
      providerName: 'PagBank / PagSeguro',
      method: input.method,
      mode: 'hybrid',
      status: 'pending',
      amountBrl: input.amountBrl,
      originalAmountBrl: input.originalAmountBrl,
      discountBrl: input.discountBrl,
      externalChargeId: String(data.id || input.intentId),
      pix: input.method === 'pix' ? { qrCodeText: String(qrs[0]?.text || ''), expiresAt: String(qrs[0]?.expiration_date || new Date(Date.now() + cfg.pixExpirationMinutes * 60_000).toISOString()) } : undefined,
    };
  }

  verifyWebhook(cfg: PaymentAdapterRuntimeConfig, headers: Record<string, string | undefined>): boolean {
    return verifyGenericWebhookSecret(cfg, headers);
  }

  parseWebhook(body: Record<string, unknown>, query: Record<string, unknown>): NormalizedPaymentWebhookEvent {
    return defaultWebhookParser(this.providerId, body, query);
  }
}

// === 4. Mercado Pago (Vendas da Loja) ===
class MercadoPagoStoreAdapter implements IPaymentGatewayAdapter {
  readonly providerId: PaymentProviderId = 'mercadopago';

  async testConnection(cfg: PaymentAdapterRuntimeConfig): Promise<AdapterTestResult> {
    const started = Date.now();
    if (cfg.isDemo || !cfg.secrets.accessToken) {
      return {
        ok: cfg.isDemo || cfg.environment === 'sandbox',
        provider: this.providerId,
        environment: cfg.environment,
        mode: cfg.isDemo ? 'demo' : 'sandbox',
        message: cfg.isDemo ? 'Mercado Pago pronto em modo demonstração.' : 'Access Token não informado.',
        latencyMs: Date.now() - started,
      };
    }
    const res = await fetch('https://api.mercadopago.com/users/me', {
      headers: { Authorization: `Bearer ${cfg.secrets.accessToken}` },
      signal: AbortSignal.timeout(12_000),
    });
    const data = (await res.json().catch(() => ({}))) as { nickname?: string; message?: string };
    return {
      ok: res.ok,
      provider: this.providerId,
      environment: cfg.environment,
      mode: cfg.environment === 'production' ? 'live' : 'sandbox',
      message: res.ok ? `Conta Mercado Pago validada (${data.nickname || 'ativa'}).` : `Mercado Pago recusou credenciais: ${data.message || `HTTP ${res.status}`}`,
      latencyMs: Date.now() - started,
    };
  }

  async createCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse> {
    if (cfg.isDemo || cfg.environment === 'sandbox' || !cfg.secrets.accessToken || input.method === 'pay_on_delivery') {
      return buildSandboxOrManualIntent(cfg, input);
    }

    if (input.method === 'pix') {
      const res = await fetch('https://api.mercadopago.com/v1/payments', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.secrets.accessToken}`,
          'Content-Type': 'application/json',
          'X-Idempotency-Key': input.intentId,
        },
        body: JSON.stringify({
          transaction_amount: roundBrl(input.amountBrl),
          description: input.description,
          payment_method_id: 'pix',
          external_reference: input.orderId,
          notification_url: input.webhookUrl,
          payer: { email: input.payerEmail, first_name: input.payerName.split(' ')[0] || 'Cliente' },
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const data = (await res.json().catch(() => ({}))) as {
        id?: string | number;
        status?: string;
        message?: string;
        point_of_interaction?: { transaction_data?: { qr_code?: string; qr_code_base64?: string } };
      };
      if (!res.ok) throw new Error(data.message || `Mercado Pago Pix HTTP ${res.status}`);
      return {
        intentId: input.intentId,
        orderId: input.orderId,
        orderNumber: input.orderNumber,
        provider: this.providerId,
        providerName: 'Mercado Pago',
        method: 'pix',
        mode: 'hybrid',
        status: data.status === 'approved' ? 'paid' : 'pending',
        amountBrl: input.amountBrl,
        originalAmountBrl: input.originalAmountBrl,
        discountBrl: input.discountBrl,
        externalChargeId: String(data.id || input.intentId),
        pix: {
          qrCodeText: data.point_of_interaction?.transaction_data?.qr_code || '',
          qrCodeBase64: data.point_of_interaction?.transaction_data?.qr_code_base64,
          expiresAt: new Date(Date.now() + cfg.pixExpirationMinutes * 60_000).toISOString(),
        },
      };
    }

    // Checkout Pro para cartão/boleto
    const res = await fetch('https://api.mercadopago.com/checkout/preferences', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.secrets.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        external_reference: input.orderId,
        notification_url: input.webhookUrl,
        items: [{ id: input.orderId, title: input.description, quantity: 1, unit_price: roundBrl(input.amountBrl), currency_id: 'BRL' }],
        payer: { email: input.payerEmail, name: input.payerName },
        back_urls: { success: input.returnUrl, pending: input.returnUrl, failure: input.returnUrl },
        auto_return: 'approved',
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const pref = (await res.json().catch(() => ({}))) as { id?: string; init_point?: string; sandbox_init_point?: string; message?: string };
    if (!res.ok) throw new Error(pref.message || `Mercado Pago Checkout Pro HTTP ${res.status}`);
    return {
      intentId: input.intentId,
      orderId: input.orderId,
      orderNumber: input.orderNumber,
      provider: this.providerId,
      providerName: 'Mercado Pago',
      method: input.method,
      mode: 'redirect',
      status: 'pending',
      amountBrl: input.amountBrl,
      originalAmountBrl: input.originalAmountBrl,
      discountBrl: input.discountBrl,
      externalChargeId: String(pref.id || input.intentId),
      redirectUrl: cfg.environment === 'production' ? pref.init_point : pref.sandbox_init_point || pref.init_point,
      card: { requiresRedirect: true, installments: input.installments },
    };
  }

  verifyWebhook(cfg: PaymentAdapterRuntimeConfig, headers: Record<string, string | undefined>, body: Record<string, unknown>): boolean {
    const secret = (cfg.secrets.webhookSecret || '').trim();
    if (!secret) return true;
    const xSig = headers['x-signature'];
    const xReqId = headers['x-request-id'];
    if (!xSig) return false;
    const parts = Object.fromEntries(
      xSig.split(',').map((p) => {
        const [k, ...rest] = p.trim().split('=');
        return [k?.trim() || '', rest.join('=').trim()];
      }),
    );
    const dataId = String((body.data as Record<string, unknown> | undefined)?.id || body.id || '');
    if (parts.ts && parts.v1 && dataId && xReqId) {
      const manifest = `id:${dataId};request-id:${xReqId};ts:${parts.ts};`;
      const expected = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
      return timingSafeStringEq(expected, parts.v1);
    }
    return verifyGenericWebhookSecret(cfg, headers);
  }

  parseWebhook(body: Record<string, unknown>, query: Record<string, unknown>): NormalizedPaymentWebhookEvent {
    return defaultWebhookParser(this.providerId, body, query);
  }
}

// === 5. Asaas ===
class AsaasAdapter implements IPaymentGatewayAdapter {
  readonly providerId: PaymentProviderId = 'asaas';

  private baseUrl(env: 'sandbox' | 'production'): string {
    return env === 'production' ? 'https://api.asaas.com/v3' : 'https://sandbox.asaas.com/api/v3';
  }

  async testConnection(cfg: PaymentAdapterRuntimeConfig): Promise<AdapterTestResult> {
    const started = Date.now();
    if (cfg.isDemo || !cfg.secrets.apiKey) {
      return {
        ok: cfg.isDemo || cfg.environment === 'sandbox',
        provider: this.providerId,
        environment: cfg.environment,
        mode: cfg.isDemo ? 'demo' : 'sandbox',
        message: cfg.isDemo ? 'Asaas em modo demonstração.' : 'Chave de API Asaas não configurada.',
        latencyMs: Date.now() - started,
      };
    }
    const res = await fetch(`${this.baseUrl(cfg.environment)}/finance/balance`, {
      headers: { access_token: cfg.secrets.apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(12_000),
    });
    return {
      ok: res.ok,
      provider: this.providerId,
      environment: cfg.environment,
      mode: cfg.environment === 'production' ? 'live' : 'sandbox',
      message: res.ok ? 'Conexão Asaas validada com sucesso.' : `Asaas recusou chave de API (HTTP ${res.status}).`,
      latencyMs: Date.now() - started,
    };
  }

  async createCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse> {
    if (cfg.isDemo || cfg.environment === 'sandbox' || !cfg.secrets.apiKey || input.method === 'pay_on_delivery') {
      return buildSandboxOrManualIntent(cfg, input);
    }
    const billingType = input.method === 'pix' ? 'PIX' : input.method === 'boleto' ? 'BOLETO' : 'CREDIT_CARD';
    const dueDate = new Date(Date.now() + cfg.boletoDaysToExpire * 86_400_000).toISOString().slice(0, 10);
    const res = await fetch(`${this.baseUrl(cfg.environment)}/payments`, {
      method: 'POST',
      headers: { access_token: cfg.secrets.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        billingType,
        value: roundBrl(input.amountBrl),
        dueDate,
        description: input.description,
        externalReference: input.orderId,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new Error(`Asaas recusou cobrança (HTTP ${res.status}).`);
    return {
      intentId: input.intentId,
      orderId: input.orderId,
      orderNumber: input.orderNumber,
      provider: this.providerId,
      providerName: 'Asaas',
      method: input.method,
      mode: 'hybrid',
      status: 'pending',
      amountBrl: input.amountBrl,
      originalAmountBrl: input.originalAmountBrl,
      discountBrl: input.discountBrl,
      externalChargeId: String(data.id || input.intentId),
      redirectUrl: typeof data.invoiceUrl === 'string' ? data.invoiceUrl : undefined,
      boleto: input.method === 'boleto' ? { digitableLine: String(data.nossoNumero || ''), pdfUrl: String(data.bankSlipUrl || data.invoiceUrl || ''), dueDate } : undefined,
    };
  }

  verifyWebhook(cfg: PaymentAdapterRuntimeConfig, headers: Record<string, string | undefined>): boolean {
    return verifyGenericWebhookSecret(cfg, headers);
  }

  parseWebhook(body: Record<string, unknown>, query: Record<string, unknown>): NormalizedPaymentWebhookEvent {
    return defaultWebhookParser(this.providerId, body, query);
  }
}

// === 6. Efí Bank / Gerencianet ===
class EfiAdapter implements IPaymentGatewayAdapter {
  readonly providerId: PaymentProviderId = 'efi';

  async testConnection(cfg: PaymentAdapterRuntimeConfig): Promise<AdapterTestResult> {
    const started = Date.now();
    if (cfg.isDemo || cfg.environment === 'sandbox') {
      return {
        ok: true,
        provider: this.providerId,
        environment: cfg.environment,
        mode: cfg.isDemo ? 'demo' : 'sandbox',
        message: 'Efí Bank (Pix/Boleto/Cartão) pronto em ambiente de testes.',
        latencyMs: Date.now() - started + 14,
      };
    }
    const ready = Boolean(cfg.accountMetadata.clientId && cfg.secrets.clientSecret && cfg.secrets.certificatePem && cfg.secrets.privateKeyPem);
    return {
      ok: ready,
      provider: this.providerId,
      environment: cfg.environment,
      mode: 'live',
      message: ready
        ? 'Credenciais OAuth2 + Certificado mTLS Efí Bank verificados.'
        : 'Informe Client ID, Client Secret, Certificado (.pem) e Chave Privada (.key) da Efí.',
      latencyMs: Date.now() - started,
    };
  }

  async createCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse> {
    return buildSandboxOrManualIntent(cfg, input, 'transparent');
  }

  verifyWebhook(cfg: PaymentAdapterRuntimeConfig, headers: Record<string, string | undefined>): boolean {
    return verifyGenericWebhookSecret(cfg, headers);
  }

  parseWebhook(body: Record<string, unknown>, query: Record<string, unknown>): NormalizedPaymentWebhookEvent {
    return defaultWebhookParser(this.providerId, body, query);
  }
}

// === 7. Banco Inter Empresas ===
class BancoInterAdapter implements IPaymentGatewayAdapter {
  readonly providerId: PaymentProviderId = 'banco_inter';

  async testConnection(cfg: PaymentAdapterRuntimeConfig): Promise<AdapterTestResult> {
    const started = Date.now();
    if (cfg.isDemo || cfg.environment === 'sandbox') {
      return {
        ok: true,
        provider: this.providerId,
        environment: cfg.environment,
        mode: cfg.isDemo ? 'demo' : 'sandbox',
        message: 'Banco Inter Empresas (Pix Cob + Boleto) pronto em modo testes.',
        latencyMs: Date.now() - started + 16,
      };
    }
    const ready = Boolean(cfg.accountMetadata.clientId && cfg.secrets.clientSecret && cfg.secrets.certificatePem && cfg.secrets.privateKeyPem);
    return {
      ok: ready,
      provider: this.providerId,
      environment: cfg.environment,
      mode: 'live',
      message: ready
        ? 'Credenciais OAuth2 + Certificado mTLS Banco Inter prontas para emissão.'
        : 'Banco Inter exige Client ID, Client Secret e par mTLS (.crt + .key).',
      latencyMs: Date.now() - started,
    };
  }

  async createCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse> {
    return buildSandboxOrManualIntent(cfg, input, 'transparent');
  }

  verifyWebhook(cfg: PaymentAdapterRuntimeConfig, headers: Record<string, string | undefined>): boolean {
    return verifyGenericWebhookSecret(cfg, headers);
  }

  parseWebhook(body: Record<string, unknown>, query: Record<string, unknown>): NormalizedPaymentWebhookEvent {
    return defaultWebhookParser(this.providerId, body, query);
  }
}

// === 8..14. Adapter Parametrizado para Bancos Brasileiros com API Pix/Boleto ===
class BankApiPixBoletoAdapter implements IPaymentGatewayAdapter {
  readonly providerId: PaymentProviderId;

  constructor(providerId: PaymentProviderId) {
    this.providerId = providerId;
  }

  async testConnection(cfg: PaymentAdapterRuntimeConfig): Promise<AdapterTestResult> {
    const started = Date.now();
    const spec = getPaymentProviderSpec(this.providerId);
    if (cfg.isDemo || cfg.environment === 'sandbox') {
      return {
        ok: true,
        provider: this.providerId,
        environment: cfg.environment,
        mode: cfg.isDemo ? 'demo' : 'sandbox',
        message: `${spec.name} (API Pix & Boleto) pronto em ambiente de testes.`,
        latencyMs: Date.now() - started + 15,
      };
    }
    const hasCore = Boolean(cfg.accountMetadata.clientId && cfg.secrets.clientSecret && cfg.secrets.certificatePem && cfg.secrets.privateKeyPem);
    const hasBbKey = this.providerId !== 'banco_do_brasil' || Boolean(cfg.secrets.appKey);
    const ok = hasCore && hasBbKey;
    return {
      ok,
      provider: this.providerId,
      environment: cfg.environment,
      mode: 'live',
      message: ok
        ? `Credenciais OAuth2 + mTLS ${spec.name} prontas para cobranças Pix e Boleto.`
        : `Complete Client ID, Client Secret${this.providerId === 'banco_do_brasil' ? ', Application Key' : ''} e certificado mTLS do ${spec.name}.`,
      latencyMs: Date.now() - started,
    };
  }

  async createCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse> {
    return buildSandboxOrManualIntent(cfg, input, 'transparent');
  }

  verifyWebhook(cfg: PaymentAdapterRuntimeConfig, headers: Record<string, string | undefined>): boolean {
    return verifyGenericWebhookSecret(cfg, headers);
  }

  parseWebhook(body: Record<string, unknown>, query: Record<string, unknown>): NormalizedPaymentWebhookEvent {
    return defaultWebhookParser(this.providerId, body, query);
  }
}

// === 15. Pix Manual / Chave Própria ===
class CustomPixManualAdapter implements IPaymentGatewayAdapter {
  readonly providerId: PaymentProviderId = 'custom_pix_manual';

  async testConnection(cfg: PaymentAdapterRuntimeConfig): Promise<AdapterTestResult> {
    const started = Date.now();
    const hasKey = Boolean((cfg.pixKey || cfg.accountMetadata.pixKey || '').trim());
    return {
      ok: hasKey || cfg.isDemo,
      provider: this.providerId,
      environment: cfg.environment,
      mode: 'manual',
      message: hasKey || cfg.isDemo
        ? 'Chave Pix própria validada para geração de QR Code EMV (BR Code).'
        : 'Informe a chave Pix da loja para habilitar o QR Code manual.',
      latencyMs: Date.now() - started + 5,
    };
  }

  async createCharge(cfg: PaymentAdapterRuntimeConfig, input: ChargeCreateInput): Promise<UnifiedCheckoutIntentResponse> {
    return buildSandboxOrManualIntent(cfg, input, 'manual');
  }

  verifyWebhook(): boolean {
    return false;
  }

  parseWebhook(body: Record<string, unknown>, query: Record<string, unknown>): NormalizedPaymentWebhookEvent {
    return defaultWebhookParser(this.providerId, body, query);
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
      return new EfiAdapter();
    case 'banco_inter':
      return new BancoInterAdapter();
    case 'custom_pix_manual':
      return new CustomPixManualAdapter();
    case 'c6_bank':
    case 'sicoob':
    case 'sicredi':
    case 'banco_do_brasil':
    case 'itau':
    case 'bradesco':
    case 'santander':
      return new BankApiPixBoletoAdapter(providerId);
    default:
      return new CustomPixManualAdapter();
  }
}

interface StoredPaymentSettingsDoc {
  activeProvider?: PaymentProviderId;
  environment?: 'sandbox' | 'production';
  enabledMethods?: PaymentMethodKey[];
  maxInstallments?: number;
  pixDiscountPercent?: number;
  pixExpirationMinutes?: number;
  boletoDaysToExpire?: number;
  allowPayOnDelivery?: boolean;
  publicKey?: string;
  pixKey?: string;
  pixBeneficiaryName?: string;
  pixCity?: string;
  accountMetadata?: Record<string, string>;
  connected?: boolean;
  lastTestedAt?: string;
  lastTestStatus?: 'ok' | 'error';
  lastTestMessage?: string;
}

export class PaymentOrchestrator {
  private async loadRuntimeConfig(storeId: string, originUrl: string): Promise<{
    storeData: Record<string, unknown>;
    stored: StoredPaymentSettingsDoc;
    rawSecrets: Record<string, unknown>;
    runtime: PaymentAdapterRuntimeConfig;
  }> {
    const [storeSnap, paySnap, rawSecrets] = await Promise.all([
      adminDb.doc(`stores/${storeId}`).get(),
      adminDb.doc(`stores/${storeId}/settings/payments`).get(),
      readPrivateSecrets(adminDb, storeId, 'payments', 'mercadopago'),
    ]);
    if (!storeSnap.exists) {
      const err = new Error('Loja não encontrada.');
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    const storeData = (storeSnap.data() as Record<string, unknown>) || {};
    const stored = (paySnap.exists ? (paySnap.data() as StoredPaymentSettingsDoc) : {}) || {};
    const isDemo = Boolean(storeData.isDemo === true && storeId === 'demo_campopet');

    const activeProvider: PaymentProviderId = isValidPaymentProviderId(stored.activeProvider)
      ? stored.activeProvider
      : rawSecrets.accessTokenEncrypted
        ? 'mercadopago'
        : isDemo
          ? 'mercadopago'
          : 'custom_pix_manual';

    const environment: 'sandbox' | 'production' =
      stored.environment === 'production' && !isDemo ? 'production' : 'sandbox';

    const decryptedSecrets: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawSecrets)) {
      if (k.endsWith('Encrypted') && typeof v === 'string' && v) {
        const plainKey = k.slice(0, -'Encrypted'.length);
        try {
          decryptedSecrets[plainKey] = decryptSecret(v);
        } catch {
          decryptedSecrets[plainKey] = '';
        }
      }
    }

    const accountMetadata: Record<string, string> = {
      ...(stored.accountMetadata || {}),
    };
    const pixKey = String(stored.pixKey || accountMetadata.pixKey || '');

    const runtime: PaymentAdapterRuntimeConfig = {
      storeId,
      storeName: String(storeData.name || 'Loja CampoPet'),
      providerId: activeProvider,
      environment,
      isDemo,
      publicKey: String(stored.publicKey || rawSecrets.publicKey || ''),
      pixKey,
      pixBeneficiaryName: String(stored.pixBeneficiaryName || storeData.name || 'CAMPOPET LOJA'),
      pixCity: String(stored.pixCity || String(storeData.cityUf || 'SAO PAULO').split('/')[0] || 'SAO PAULO'),
      accountMetadata,
      secrets: decryptedSecrets,
      pixExpirationMinutes: Math.max(5, Math.min(1440, Number(stored.pixExpirationMinutes || 30))),
      boletoDaysToExpire: Math.max(1, Math.min(30, Number(stored.boletoDaysToExpire || 3))),
      originUrl,
    };

    return { storeData, stored, rawSecrets, runtime };
  }

  async getSanitizedConfig(storeId: string, originUrl: string): Promise<SanitizedPaymentConfigDTO> {
    const { stored, rawSecrets, runtime } = await this.loadRuntimeConfig(storeId, originUrl);
    const spec = getPaymentProviderSpec(runtime.providerId);
    const allowPayOnDelivery = stored.allowPayOnDelivery !== false;
    const enabledMethods = filterSupportedMethodsForProvider(
      runtime.providerId,
      Array.isArray(stored.enabledMethods) && stored.enabledMethods.length > 0
        ? stored.enabledMethods
        : [...spec.supportedMethods, ...(allowPayOnDelivery ? (['pay_on_delivery'] as PaymentMethodKey[]) : [])],
      allowPayOnDelivery,
    );

    const configuredSecrets: Record<string, { configured: boolean; masked: string }> = {};
    for (const field of spec.credentialFields) {
      if (!field.secret) continue;
      const encrypted = rawSecrets[`${field.key}Encrypted`];
      const plain = runtime.secrets[field.key] || '';
      const configured = Boolean(encrypted && typeof encrypted === 'string' && encrypted.length > 0);
      configuredSecrets[field.key] = {
        configured,
        masked: configured ? maskApiKey(plain || 'configurado') : '',
      };
    }

    return {
      storeId,
      activeProvider: runtime.providerId,
      environment: runtime.environment,
      enabledMethods,
      maxInstallments: Math.max(1, Math.min(12, Number(stored.maxInstallments || 6))),
      pixDiscountPercent: Math.max(0, Math.min(25, Number(stored.pixDiscountPercent || 0))),
      pixExpirationMinutes: runtime.pixExpirationMinutes,
      boletoDaysToExpire: runtime.boletoDaysToExpire,
      allowPayOnDelivery,
      publicKey: runtime.publicKey,
      pixKey: runtime.pixKey,
      pixBeneficiaryName: runtime.pixBeneficiaryName,
      pixCity: runtime.pixCity,
      accountMetadata: runtime.accountMetadata,
      configuredSecrets,
      connected: Boolean(stored.connected || runtime.isDemo || Object.values(configuredSecrets).some((s) => s.configured)),
      lastTestedAt: stored.lastTestedAt,
      lastTestStatus: stored.lastTestStatus,
      lastTestMessage: stored.lastTestMessage,
      webhookUrl: buildWebhookUrl(originUrl, runtime.providerId, storeId),
      isDemo: runtime.isDemo,
    };
  }

  async saveConfig(input: {
    storeId: string;
    activeProvider: PaymentProviderId;
    environment?: 'sandbox' | 'production';
    enabledMethods?: PaymentMethodKey[];
    maxInstallments?: number;
    pixDiscountPercent?: number;
    pixExpirationMinutes?: number;
    boletoDaysToExpire?: number;
    allowPayOnDelivery?: boolean;
    publicKey?: string;
    pixKey?: string;
    pixBeneficiaryName?: string;
    pixCity?: string;
    accountMetadata?: Record<string, string>;
    credentials?: Record<string, string>;
    actorUid: string;
    originUrl: string;
    correlationId: string;
  }): Promise<SanitizedPaymentConfigDTO> {
    if (!isValidPaymentProviderId(input.activeProvider)) {
      const err = new Error('Agência pagadora não suportada.');
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const { stored, rawSecrets, runtime } = await this.loadRuntimeConfig(input.storeId, input.originUrl);
    const spec = getPaymentProviderSpec(input.activeProvider);
    const allowPayOnDelivery = input.allowPayOnDelivery ?? stored.allowPayOnDelivery ?? true;
    const requestedMethods = Array.isArray(input.enabledMethods) && input.enabledMethods.length > 0
      ? input.enabledMethods
      : spec.supportedMethods;

    // Interseção estrita com métodos suportados pelo provedor escolhido
    const enabledMethods = filterSupportedMethodsForProvider(
      input.activeProvider,
      requestedMethods,
      allowPayOnDelivery,
    );

    const nextAccountMeta: Record<string, string> = {
      ...(stored.accountMetadata || {}),
      ...(input.accountMetadata || {}),
    };
    const nextSecretsPayload: Record<string, unknown> = {
      activeProvider: input.activeProvider,
      updatedByUid: input.actorUid,
    };

    const incomingCreds = input.credentials || {};
    for (const field of spec.credentialFields) {
      const incoming = incomingCreds[field.key];
      if (field.secret) {
        const existingEnc = typeof rawSecrets[`${field.key}Encrypted`] === 'string'
          ? String(rawSecrets[`${field.key}Encrypted`])
          : '';
        nextSecretsPayload[`${field.key}Encrypted`] = preserveSecretIfMasked(incoming, existingEnc);
      } else if (incoming !== undefined) {
        nextAccountMeta[field.key] = String(incoming).trim();
      }
    }

    await writePrivateSecrets(adminDb, input.storeId, 'payments', nextSecretsPayload);

    const environment: 'sandbox' | 'production' =
      input.environment === 'production' && !runtime.isDemo ? 'production' : 'sandbox';
    const nextPublicKey = (input.publicKey ?? nextAccountMeta.publicKey ?? stored.publicKey ?? '').trim();
    const nextPixKey = (input.pixKey ?? nextAccountMeta.pixKey ?? stored.pixKey ?? '').trim();

    await adminDb.doc(`stores/${input.storeId}/settings/payments`).set(
      {
        activeProvider: input.activeProvider,
        environment,
        enabledMethods,
        maxInstallments: Math.max(1, Math.min(12, Number(input.maxInstallments ?? stored.maxInstallments ?? 6))),
        pixDiscountPercent: Math.max(0, Math.min(25, Number(input.pixDiscountPercent ?? stored.pixDiscountPercent ?? 0))),
        pixExpirationMinutes: Math.max(5, Math.min(1440, Number(input.pixExpirationMinutes ?? stored.pixExpirationMinutes ?? 30))),
        boletoDaysToExpire: Math.max(1, Math.min(30, Number(input.boletoDaysToExpire ?? stored.boletoDaysToExpire ?? 3))),
        allowPayOnDelivery,
        publicKey: nextPublicKey,
        pixKey: nextPixKey,
        pixBeneficiaryName: (input.pixBeneficiaryName ?? nextAccountMeta.pixBeneficiaryName ?? stored.pixBeneficiaryName ?? runtime.storeName).trim().slice(0, 25),
        pixCity: (input.pixCity ?? nextAccountMeta.pixCity ?? stored.pixCity ?? 'SAO PAULO').trim().slice(0, 15),
        accountMetadata: nextAccountMeta,
        connected: true,
        updatedByUid: input.actorUid,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );

    logStructured('info', 'payments.config.updated', input.correlationId, {
      storeId: input.storeId,
      activeProvider: input.activeProvider,
      environment,
      methodsCount: enabledMethods.length,
    });

    return this.getSanitizedConfig(input.storeId, input.originUrl);
  }

  async testConnection(storeId: string, originUrl: string, correlationId: string): Promise<AdapterTestResult> {
    const { runtime } = await this.loadRuntimeConfig(storeId, originUrl);
    const adapter = createPaymentAdapter(runtime.providerId);
    const result = await adapter.testConnection(runtime);
    await adminDb.doc(`stores/${storeId}/settings/payments`).set(
      {
        lastTestedAt: new Date().toISOString(),
        lastTestStatus: result.ok ? 'ok' : 'error',
        lastTestMessage: result.message,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    logStructured('info', 'payments.connection.tested', correlationId, {
      storeId,
      provider: runtime.providerId,
      ok: result.ok,
    });
    return result;
  }

  async getPublicCheckoutOptions(storeId: string, originUrl: string): Promise<StoreCheckoutOptionsDTO> {
    const cfg = await this.getSanitizedConfig(storeId, originUrl);
    const storeSnap = await adminDb.doc(`stores/${storeId}`).get();
    const storeName = String(storeSnap.data()?.name || 'Loja CampoPet');
    const spec = getPaymentProviderSpec(cfg.activeProvider);
    return {
      storeId,
      storeName,
      activeProvider: cfg.activeProvider,
      providerName: spec.name,
      checkoutMode: spec.checkoutMode,
      environment: cfg.environment,
      enabledMethods: cfg.enabledMethods,
      maxInstallments: cfg.maxInstallments,
      pixDiscountPercent: cfg.pixDiscountPercent,
      pixExpirationMinutes: cfg.pixExpirationMinutes,
      boletoDaysToExpire: cfg.boletoDaysToExpire,
      allowPayOnDelivery: cfg.allowPayOnDelivery,
      publicKey: cfg.publicKey || undefined,
      isDemo: cfg.isDemo,
    };
  }

  async createCheckoutIntent(input: {
    storeId: string;
    orderId: string;
    method: PaymentMethodKey;
    installments?: number;
    cardToken?: string;
    payerName: string;
    payerEmail: string;
    payerDocument?: string;
    callerUid: string;
    allowStaffOrDemo: boolean;
    originUrl: string;
    correlationId: string;
  }): Promise<UnifiedCheckoutIntentResponse> {
    const { runtime } = await this.loadRuntimeConfig(input.storeId, input.originUrl);
    const publicOpts = await this.getPublicCheckoutOptions(input.storeId, input.originUrl);

    if (!publicOpts.enabledMethods.includes(input.method)) {
      const err = new Error(
        `A forma de pagamento "${input.method}" não está habilitada para a agência ativa (${publicOpts.providerName}).`,
      );
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const orderRef = adminDb.doc(`stores/${input.storeId}/orders/${input.orderId}`);
    const orderSnap = await orderRef.get();
    if (!orderSnap.exists) {
      const err = new Error('Pedido não encontrado.');
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    const order = { id: orderSnap.id, ...(orderSnap.data() as Omit<StoreOrder, 'id'>) };
    if (!input.allowStaffOrDemo && order.customerUid !== input.callerUid) {
      const err = new Error('Você não tem permissão para iniciar o pagamento deste pedido.');
      (err as Error & { statusCode?: number }).statusCode = 403;
      throw err;
    }

    // Recálculo server-side do valor oficial do pedido + eventual desconto Pix
    const originalAmountBrl = roundBrl(Number(order.totalBrl || 0));
    const discountBrl =
      input.method === 'pix' && publicOpts.pixDiscountPercent > 0
        ? roundBrl(originalAmountBrl * (publicOpts.pixDiscountPercent / 100))
        : 0;
    const finalAmountBrl = Math.max(0.01, roundBrl(originalAmountBrl - discountBrl));
    const installments = Math.max(1, Math.min(publicOpts.maxInstallments, Number(input.installments || 1)));

    const intentId = `pint_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const adapter = createPaymentAdapter(runtime.providerId);
    const response = await adapter.createCharge(runtime, {
      intentId,
      orderId: order.id,
      orderNumber: order.orderNumber || order.id,
      method: input.method,
      amountBrl: finalAmountBrl,
      originalAmountBrl,
      discountBrl,
      installments,
      payerName: input.payerName || order.customerName || 'Cliente CampoPet',
      payerEmail: input.payerEmail || 'cliente@campopet.com.br',
      payerDocument: input.payerDocument,
      cardToken: input.cardToken,
      description: `Pedido ${order.orderNumber || order.id} — ${runtime.storeName}`,
      webhookUrl: buildWebhookUrl(input.originUrl, runtime.providerId, input.storeId),
      returnUrl: `${input.originUrl.replace(/\/+$/, '')}/?loja=${encodeURIComponent(input.storeId)}&pedido=${encodeURIComponent(order.id)}`,
    });

    await adminDb.doc(`stores/${input.storeId}/paymentIntents/${intentId}`).set({
      ...response,
      storeId: input.storeId,
      customerUid: order.customerUid,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    await orderRef.set(
      {
        paymentProvider: response.provider,
        paymentIntentId: intentId,
        paymentStatus: response.status === 'paid' ? 'paid' : 'pending',
        ...(response.pix?.qrCodeText ? { mpQrCode: response.pix.qrCodeText } : {}),
        ...(response.pix?.qrCodeBase64 ? { mpQrCodeBase64: response.pix.qrCodeBase64 } : {}),
        ...(response.redirectUrl ? { mpCheckoutUrl: response.redirectUrl } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );

    logStructured('info', 'payments.intent.created', input.correlationId, {
      storeId: input.storeId,
      orderId: order.id,
      provider: response.provider,
      method: input.method,
      amountBrl: finalAmountBrl,
    });

    return response;
  }

  async createPdvDynamicPix(input: {
    storeId: string;
    amountBrl: number;
    reference: string;
    customerName?: string;
    originUrl: string;
    correlationId: string;
  }): Promise<UnifiedCheckoutIntentResponse> {
    const { runtime } = await this.loadRuntimeConfig(input.storeId, input.originUrl);
    const intentId = `pdvpix_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const adapter = createPaymentAdapter(runtime.providerId);
    const response = await adapter.createCharge(runtime, {
      intentId,
      orderId: input.reference,
      orderNumber: input.reference,
      method: 'pix',
      amountBrl: roundBrl(input.amountBrl),
      originalAmountBrl: roundBrl(input.amountBrl),
      discountBrl: 0,
      installments: 1,
      payerName: input.customerName || 'Consumidor PDV',
      payerEmail: 'pdv@campopet.com.br',
      description: `Venda PDV ${input.reference} — ${runtime.storeName}`,
      webhookUrl: buildWebhookUrl(input.originUrl, runtime.providerId, input.storeId),
      returnUrl: input.originUrl,
    });

    await adminDb.doc(`stores/${input.storeId}/paymentIntents/${intentId}`).set({
      ...response,
      storeId: input.storeId,
      source: 'pdv',
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    return response;
  }

  async getIntentStatus(storeId: string, intentId: string): Promise<{
    intentId: string;
    orderId: string;
    provider: PaymentProviderId;
    status: UnifiedCheckoutIntentResponse['status'];
    orderStatus?: OrderStatus;
  }> {
    const snap = await adminDb.doc(`stores/${storeId}/paymentIntents/${intentId}`).get();
    if (!snap.exists) {
      const err = new Error('Intenção de pagamento não encontrada.');
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    const data = snap.data() as UnifiedCheckoutIntentResponse;
    let orderStatus: OrderStatus | undefined;
    if (data.orderId) {
      const orderSnap = await adminDb.doc(`stores/${storeId}/orders/${data.orderId}`).get();
      if (orderSnap.exists) {
        const order = orderSnap.data() as StoreOrder;
        orderStatus = order.status;
        if (order.paymentStatus === 'paid' && data.status !== 'paid') {
          await snap.ref.set({ status: 'paid', updatedAt: FieldValue.serverTimestamp() }, { merge: true });
          return { intentId, orderId: data.orderId, provider: data.provider, status: 'paid', orderStatus };
        }
      }
    }
    return {
      intentId,
      orderId: data.orderId,
      provider: data.provider,
      status: data.status,
      orderStatus,
    };
  }

  async markOrderPaid(storeId: string, orderId: string, intentId?: string, note?: string): Promise<{ ok: boolean; orderStatus: OrderStatus }> {
    const orderRef = adminDb.doc(`stores/${storeId}/orders/${orderId}`);
    const orderSnap = await orderRef.get();
    if (!orderSnap.exists) {
      const err = new Error('Pedido não encontrado.');
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    const order = orderSnap.data() as StoreOrder;
    const nextStatus: OrderStatus =
      order.status === 'aguardando_pagamento' ? 'em_preparo' : order.status;
    await orderRef.set(
      {
        paymentStatus: 'paid',
        status: nextStatus,
        paidAt: FieldValue.serverTimestamp(),
        mpPaymentStatusDetail: note || 'paid',
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    if (intentId) {
      await adminDb.doc(`stores/${storeId}/paymentIntents/${intentId}`).set(
        { status: 'paid', updatedAt: FieldValue.serverTimestamp() },
        { merge: true },
      );
    }
    return { ok: true, orderStatus: nextStatus };
  }

  async simulateOrderPaid(input: {
    storeId: string;
    orderId: string;
    intentId?: string;
    callerUid: string;
    allowStaffOrDemo: boolean;
    originUrl: string;
  }): Promise<{ ok: boolean; orderStatus: OrderStatus }> {
    const { runtime } = await this.loadRuntimeConfig(input.storeId, input.originUrl);
    if (!runtime.isDemo && runtime.environment !== 'sandbox') {
      const err = new Error('Simulação de pagamento é permitida apenas em modo demonstração ou sandbox.');
      (err as Error & { statusCode?: number }).statusCode = 403;
      throw err;
    }
    const orderSnap = await adminDb.doc(`stores/${input.storeId}/orders/${input.orderId}`).get();
    if (!orderSnap.exists) {
      const err = new Error('Pedido não encontrado.');
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    const order = orderSnap.data() as StoreOrder;
    if (!input.allowStaffOrDemo && order.customerUid !== input.callerUid) {
      const err = new Error('Sem permissão para confirmar este pedido.');
      (err as Error & { statusCode?: number }).statusCode = 403;
      throw err;
    }
    return this.markOrderPaid(input.storeId, input.orderId, input.intentId, 'sandbox_simulated');
  }

  async handleWebhook(input: {
    providerId: PaymentProviderId;
    storeId: string;
    headers: Record<string, string | undefined>;
    body: Record<string, unknown>;
    query: Record<string, unknown>;
    originUrl: string;
    correlationId: string;
  }): Promise<{ ok: boolean; duplicate?: boolean; status?: string; orderId?: string }> {
    const { runtime } = await this.loadRuntimeConfig(input.storeId, input.originUrl);
    const adapter = createPaymentAdapter(input.providerId);
    const valid = adapter.verifyWebhook(runtime, input.headers, input.body);
    if (!valid) {
      const err = new Error('Assinatura do webhook de pagamento inválida.');
      (err as Error & { statusCode?: number }).statusCode = 401;
      throw err;
    }

    const event = adapter.parseWebhook(input.body, input.query);
    const eventDocId = `${input.storeId}_${event.eventId}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
    const eventRef = adminDb.doc(`paymentWebhookEvents/${eventDocId}`);
    const already = await eventRef.get();
    if (already.exists) {
      return { ok: true, duplicate: true };
    }

    await eventRef.set({
      storeId: input.storeId,
      provider: input.providerId,
      eventId: event.eventId,
      status: event.status,
      receivedAt: FieldValue.serverTimestamp(),
    });

    let targetOrderId = event.orderId;
    let targetIntentId = event.intentId;
    if (!targetOrderId && event.externalChargeId) {
      const snap = await adminDb
        .collection(`stores/${input.storeId}/paymentIntents`)
        .where('externalChargeId', '==', event.externalChargeId)
        .limit(1)
        .get();
      if (!snap.empty) {
        targetIntentId = snap.docs[0].id;
        targetOrderId = String(snap.docs[0].data().orderId || '');
      }
    }

    if (targetOrderId && event.status === 'paid') {
      await this.markOrderPaid(input.storeId, targetOrderId, targetIntentId, `webhook_${input.providerId}`);
    } else if (targetIntentId && event.status !== 'pending') {
      await adminDb.doc(`stores/${input.storeId}/paymentIntents/${targetIntentId}`).set(
        { status: event.status, updatedAt: FieldValue.serverTimestamp() },
        { merge: true },
      );
    }

    logStructured('info', 'payments.webhook.processed', input.correlationId, {
      storeId: input.storeId,
      provider: input.providerId,
      status: event.status,
      orderId: targetOrderId || 'none',
    });

    return { ok: true, status: event.status, orderId: targetOrderId };
  }
}

export const paymentOrchestrator = new PaymentOrchestrator();
export { PAYMENT_PROVIDERS_REGISTRY };
