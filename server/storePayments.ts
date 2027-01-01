/**
 * Orquestração dos pagamentos das vendas da loja (vitrine e PDV).
 *
 * - Credenciais criptografadas em `stores/{storeId}/private_secrets/payments` (AES-256-GCM).
 * - O servidor recalcula valores e descontos; o cliente nunca informa quanto pagar.
 * - Baixa, estorno e cancelamento passam por uma única transação idempotente (`settleCharge`).
 * - As assinaturas do SaaS CampoPet ficam isoladas em `server/saasBilling.ts`.
 */
import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import type {
  OrderStatus,
  PaymentMethodKey,
  PaymentProviderId,
  PaymentStatus,
  SanitizedPaymentConfigDTO,
  StoreCheckoutOptionsDTO,
  StoreOrder,
  UnifiedCheckoutIntentResponse,
} from '../src/types/domain.ts';
import { isValidCpfOrCnpj, normalizeCpfOrCnpj } from '../src/lib/fiscalIdentifiers.ts';
import { resolveOnlineDiscountPercent, resolveStoreDiscounts, unpaidOrderDeadline } from '../src/lib/orderDomain.ts';
import {
  filterSupportedMethodsForProvider,
  getPaymentProviderSpec,
  isValidPaymentProviderId,
  PAYMENT_PROVIDERS_REGISTRY,
} from '../src/lib/paymentProvidersCatalog.ts';
import { daysUntil, todayIsoDate } from '../src/lib/utils.ts';
import { maskApiKey } from '../src/lib/masking.ts';
import { adminDb } from './firebaseAdmin.ts';
import { logStructured } from './logger.ts';
import {
  createPaymentAdapter,
  isSimulatedRuntime,
  PaymentError,
  roundBrl,
  type AdapterTestResult,
  type NormalizedChargeStatus,
  type NormalizedPaymentWebhookEvent,
  type PaymentAdapterRuntimeConfig,
  type WebhookRegistration,
} from './paymentAdapters.ts';
import { normalizePixKey } from './pixBrCode.ts';
import { recordStoreAction } from './storeAudit.ts';
import {
  decryptSecret,
  preserveSecretIfMasked,
  readPrivateSecrets,
  writePrivateSecrets,
} from './secretVault.ts';

export { createPaymentAdapter } from './paymentAdapters.ts';
export { generatePixEmvBrCode, normalizePixKey } from './pixBrCode.ts';

const INTENT_ID_RE = /^(pint|pdvpix)_[a-zA-Z0-9]{8,32}$/;
const DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_CHARGE_BRL = 1_000_000;

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value ?? fallback);
  return Math.max(min, Math.min(max, Number.isFinite(n) ? Math.trunc(n) : fallback));
}

/** O Firestore recusa gravação com `undefined`; os provedores devolvem campos opcionais. */
function withoutUndefined<T extends object>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function buildWebhookUrl(originUrl: string, providerId: PaymentProviderId, storeId: string): string {
  const base = (
    process.env.PAYMENT_WEBHOOK_BASE_URL ||
    process.env.APP_URL ||
    originUrl ||
    'http://localhost:3000'
  ).replace(/\/+$/, '');
  return `${base}/api/webhooks/payments/${providerId}/${encodeURIComponent(storeId)}`;
}

const ORDER_METHOD_BY_KEY: Record<PaymentMethodKey, StoreOrder['paymentMethod']> = {
  pix: 'pix',
  credit_card: 'cartao',
  debit_card: 'debito',
  boleto: 'boleto',
  pay_on_delivery: 'dinheiro',
};

const hasPaymentRecorded = (order: StoreOrder) => order.paymentStatus === 'paid' || order.paymentStatus === 'refunded';
const isOrderPayable = (order: StoreOrder) => !hasPaymentRecorded(order) && order.status !== 'cancelado' && order.status !== 'entregue';

/** Situação do pedido que ainda aceita cobrança. */
function assertOrderPayable(order: StoreOrder): void {
  if (hasPaymentRecorded(order)) {
    throw new PaymentError(409, 'ORDER_ALREADY_PAID', 'Este pedido já teve o pagamento registrado.');
  }
  if (!isOrderPayable(order)) {
    throw new PaymentError(409, 'ORDER_NOT_PAYABLE', 'Este pedido foi encerrado e não aceita novos pagamentos.');
  }
}

interface StoredPaymentIntent extends UnifiedCheckoutIntentResponse {
  storeId: string;
  customerUid?: string;
  source?: 'pdv';
  environment?: 'sandbox' | 'production';
  installments?: number;
  createdAtMs?: number;
}

/** Cobrança aberta no formato de um aviso, para consultar a agência. */
const openChargeEvent = (intent: StoredPaymentIntent): NormalizedPaymentWebhookEvent => ({
  eventId: intent.intentId,
  provider: intent.provider,
  reference: intent.intentId,
  externalChargeId: intent.externalChargeId,
  status: 'pending',
});

type StoredOrder = StoreOrder & {
  /** Cobrança em aberto; depois do pagamento, a que quitou o pedido. */
  paymentIntentId?: string;
  paymentProvider?: PaymentProviderId;
  /** Outras cobranças pagas do mesmo pedido, que a loja precisa devolver. */
  extraPaidIntentIds?: string[];
};

function toPublicIntent(intent: StoredPaymentIntent, allowSimulation: boolean): UnifiedCheckoutIntentResponse {
  return withoutUndefined({
    intentId: intent.intentId,
    orderId: intent.orderId,
    orderNumber: intent.orderNumber,
    provider: intent.provider,
    providerName: intent.providerName,
    method: intent.method,
    mode: intent.mode,
    status: intent.status,
    amountBrl: intent.amountBrl,
    originalAmountBrl: intent.originalAmountBrl,
    discountBrl: intent.discountBrl,
    externalChargeId: intent.externalChargeId,
    pix: intent.pix,
    boleto: intent.boleto,
    redirectUrl: intent.redirectUrl,
    card: intent.card,
    canSimulateSandbox: Boolean(intent.canSimulateSandbox) && allowSimulation,
    message: intent.message,
  });
}

/** O pedido fica com o meio, o desconto e o total da cobrança que o quitou, não da última que foi gerada. */
function settledBy(intent: StoredPaymentIntent | null): Partial<StoredOrder> {
  if (!intent || intent.source === 'pdv') return {};
  return withoutUndefined({
    paymentIntentId: intent.intentId,
    paymentProvider: intent.provider,
    paymentMethod: ORDER_METHOD_BY_KEY[intent.method],
    discountBrl: intent.discountBrl,
    totalBrl: intent.amountBrl,
  });
}

type SettleOutcome =
  | 'paid'
  | 'already_paid'
  | 'duplicate'
  | 'amount_mismatch'
  | 'paid_after_cancel'
  | 'duplicate_payment'
  | 'charge_reused'
  | 'refunded'
  | 'updated'
  | 'ignored';

interface StoredPaymentSettingsDoc {
  activeProvider?: PaymentProviderId;
  environment?: 'sandbox' | 'production';
  enabledMethods?: PaymentMethodKey[];
  maxInstallments?: number;
  pixDiscountPercent?: number;
  recurringDiscountPercent?: number;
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

interface ProviderArchive {
  secrets: Record<string, string>;
  accountMetadata: Record<string, string>;
  environment?: 'sandbox' | 'production';
}

/** Credenciais guardadas de uma agência que não é mais a ativa. */
function readProviderArchive(
  rawSecrets: Record<string, unknown>,
  providerId: PaymentProviderId,
): ProviderArchive | undefined {
  const vault = rawSecrets.providerVault as Record<string, ProviderArchive> | undefined;
  return vault?.[providerId];
}

function encryptedFields(source: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(source).filter(
      (entry): entry is [string, string] =>
        entry[0].endsWith('Encrypted') && typeof entry[1] === 'string' && entry[1] !== '',
    ),
  );
}

function hasRequiredCredentials(runtime: PaymentAdapterRuntimeConfig): boolean {
  if (runtime.providerId === 'custom_pix_manual') return Boolean(runtime.pixKey);
  return getPaymentProviderSpec(runtime.providerId)
    .credentialFields.filter((f) => f.required)
    .every((f) =>
      f.secret
        ? Boolean(runtime.secrets[f.key])
        : Boolean(runtime.accountMetadata[f.key] || (f.key === 'publicKey' && runtime.publicKey)),
    );
}

export class PaymentOrchestrator {
  private async loadRuntimeConfig(
    storeId: string,
    originUrl: string,
    /** Webhooks podem chegar de uma agência que a loja já trocou. */
    requestedProvider?: PaymentProviderId,
  ): Promise<{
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
      throw new PaymentError(404, 'STORE_NOT_FOUND', 'Loja não encontrada.');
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

    const archived =
      requestedProvider && requestedProvider !== activeProvider
        ? readProviderArchive(rawSecrets, requestedProvider)
        : undefined;
    if (requestedProvider && requestedProvider !== activeProvider && !archived) {
      throw new PaymentError(401, 'PROVIDER_NOT_CONFIGURED', 'Agência pagadora não configurada para esta loja.');
    }
    const providerId = archived && requestedProvider ? requestedProvider : activeProvider;
    const storedEnvironment = archived ? archived.environment : stored.environment;
    const environment: 'sandbox' | 'production' =
      storedEnvironment === 'production' && !isDemo ? 'production' : 'sandbox';

    const decryptedSecrets: Record<string, string> = {};
    for (const [k, v] of Object.entries(archived ? archived.secrets : rawSecrets)) {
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
      ...((archived ? archived.accountMetadata : stored.accountMetadata) || {}),
    };
    const pixKey = normalizePixKey(String(stored.pixKey || accountMetadata.pixKey || ''));

    const runtime: PaymentAdapterRuntimeConfig = {
      storeId,
      storeName: String(storeData.name || 'Loja CampoPet'),
      providerId,
      environment,
      isDemo,
      publicKey: String(stored.publicKey || rawSecrets.publicKey || ''),
      pixKey,
      pixBeneficiaryName: String(stored.pixBeneficiaryName || storeData.name || 'CAMPOPET LOJA'),
      pixCity: String(stored.pixCity || String(storeData.cityUf || '').split('/')[0]).trim(),
      accountMetadata,
      secrets: decryptedSecrets,
      pixExpirationMinutes: clampInt(stored.pixExpirationMinutes, 30, 5, 1440),
      boletoDaysToExpire: clampInt(stored.boletoDaysToExpire, 3, 1, 30),
      originUrl,
    };

    return { storeData, stored, rawSecrets, runtime };
  }

  /** Métodos habilitados pelo lojista. */
  private configuredMethods(stored: StoredPaymentSettingsDoc, runtime: PaymentAdapterRuntimeConfig): PaymentMethodKey[] {
    const spec = getPaymentProviderSpec(runtime.providerId);
    const allowPayOnDelivery = stored.allowPayOnDelivery !== false;
    return filterSupportedMethodsForProvider(
      runtime.providerId,
      Array.isArray(stored.enabledMethods) && stored.enabledMethods.length > 0
        ? stored.enabledMethods
        : [...spec.supportedMethods, ...(allowPayOnDelivery ? (['pay_on_delivery'] as PaymentMethodKey[]) : [])],
      allowPayOnDelivery,
    );
  }

  /** Métodos habilitados que a loja realmente consegue cobrar agora. */
  private usableMethods(stored: StoredPaymentSettingsDoc, runtime: PaymentAdapterRuntimeConfig): PaymentMethodKey[] {
    const operational = createPaymentAdapter(runtime.providerId).operationalMethods(runtime);
    return this.configuredMethods(stored, runtime).filter(
      (m) => m === 'pay_on_delivery' || operational.includes(m),
    );
  }

  async getSanitizedConfig(storeId: string, originUrl: string): Promise<SanitizedPaymentConfigDTO> {
    const { stored, rawSecrets, runtime } = await this.loadRuntimeConfig(storeId, originUrl);
    const spec = getPaymentProviderSpec(runtime.providerId);

    const configuredSecrets: Record<string, { configured: boolean; masked: string }> = {};
    for (const field of spec.credentialFields) {
      if (!field.secret) continue;
      const encrypted = rawSecrets[`${field.key}Encrypted`];
      const configured = typeof encrypted === 'string' && encrypted.length > 0;
      configuredSecrets[field.key] = {
        configured,
        masked: configured ? maskApiKey(runtime.secrets[field.key] || 'configurado') : '',
      };
    }

    const enabledMethods = this.configuredMethods(stored, runtime);
    const usableMethods = this.usableMethods(stored, runtime);
    const unavailable = enabledMethods.filter((m) => !usableMethods.includes(m));

    return {
      storeId,
      activeProvider: runtime.providerId,
      environment: runtime.environment,
      enabledMethods,
      usableMethods,
      ...(unavailable.length > 0
        ? {
            integrationNotice:
              usableMethods.some((m) => m !== 'pay_on_delivery')
                ? `Em produção, ${spec.name} aceita somente Pix com a chave da loja. Os demais métodos não aparecem para o cliente.`
                : `Complete a configuração de ${spec.name}: a vitrine não oferece pagamento on-line até lá.`,
          }
        : {}),
      maxInstallments: clampInt(stored.maxInstallments, 6, 1, 12),
      ...resolveStoreDiscounts(stored),
      pixExpirationMinutes: runtime.pixExpirationMinutes,
      boletoDaysToExpire: runtime.boletoDaysToExpire,
      allowPayOnDelivery: stored.allowPayOnDelivery !== false,
      publicKey: runtime.publicKey,
      pixKey: runtime.pixKey,
      pixBeneficiaryName: runtime.pixBeneficiaryName,
      pixCity: runtime.pixCity,
      accountMetadata: runtime.accountMetadata,
      configuredSecrets,
      connected: runtime.isDemo || hasRequiredCredentials(runtime),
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
    recurringDiscountPercent?: number;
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
    actorEmail?: string;
    actorRole?: string;
    originUrl: string;
    correlationId: string;
  }): Promise<SanitizedPaymentConfigDTO> {
    if (!isValidPaymentProviderId(input.activeProvider)) {
      throw new PaymentError(400, 'INVALID_PROVIDER', 'Agência pagadora não suportada.');
    }

    const { stored, rawSecrets, runtime } = await this.loadRuntimeConfig(input.storeId, input.originUrl);
    const spec = getPaymentProviderSpec(input.activeProvider);
    const sameProvider = runtime.providerId === input.activeProvider;
    const allowPayOnDelivery = input.allowPayOnDelivery ?? stored.allowPayOnDelivery ?? true;

    // Interseção estrita com métodos suportados pelo provedor escolhido
    const requestedMethods =
      Array.isArray(input.enabledMethods) && input.enabledMethods.length > 0
        ? input.enabledMethods
        : spec.supportedMethods;
    const enabledMethods = filterSupportedMethodsForProvider(
      input.activeProvider,
      // `allowPayOnDelivery` é a fonte única para "pagar na entrega".
      allowPayOnDelivery ? [...requestedMethods, 'pay_on_delivery'] : requestedMethods,
      allowPayOnDelivery,
    );

    // Chaves como `apiKey` e `webhookSecret` se repetem entre agências. Ao trocar, a credencial
    // anterior vai para um cofre próprio e nunca é enviada à nova agência.
    const currentSecrets = encryptedFields(rawSecrets);
    const archive = sameProvider ? undefined : readProviderArchive(rawSecrets, input.activeProvider);
    const baseSecrets = sameProvider ? currentSecrets : archive?.secrets || {};
    const baseMetadata = sameProvider ? stored.accountMetadata || {} : archive?.accountMetadata || {};

    const nextAccountMeta: Record<string, string> = {
      ...Object.fromEntries(Object.keys(stored.accountMetadata || {}).map((k) => [k, ''])),
      ...baseMetadata,
    };
    const nextSecretsPayload: Record<string, unknown> = {
      ...Object.fromEntries(Object.keys(currentSecrets).map((k) => [k, ''])),
      activeProvider: input.activeProvider,
      updatedByUid: input.actorUid,
      // Agência sem segredo (InfinitePay usa só a InfiniteTag) também é guardada: o aviso de um pagamento em aberto ainda chega.
      ...(!sameProvider && (stored.activeProvider || Object.keys(currentSecrets).length > 0)
        ? {
            providerVault: {
              [runtime.providerId]: {
                secrets: currentSecrets,
                accountMetadata: stored.accountMetadata || {},
                environment: runtime.environment,
              },
            },
          }
        : {}),
    };

    for (const field of spec.credentialFields) {
      const incoming = input.credentials?.[field.key];
      if (field.secret) {
        nextSecretsPayload[`${field.key}Encrypted`] = preserveSecretIfMasked(
          incoming,
          baseSecrets[`${field.key}Encrypted`],
        );
        continue;
      }
      const value = incoming ?? input.accountMetadata?.[field.key];
      if (value !== undefined) nextAccountMeta[field.key] = String(value).trim().slice(0, 300);
    }

    await writePrivateSecrets(adminDb, input.storeId, 'payments', nextSecretsPayload);

    const environment: 'sandbox' | 'production' =
      input.environment === 'production' && !runtime.isDemo ? 'production' : 'sandbox';
    const nextPublicKey = input.publicKey ?? nextAccountMeta.publicKey ?? (sameProvider ? stored.publicKey : '') ?? '';
    const nextPixKey = normalizePixKey(String(input.pixKey ?? (nextAccountMeta.pixKey || stored.pixKey || ''))).slice(0, 77);
    const changedSecrets = spec.credentialFields.filter(
      ({ key, secret }) => secret && nextSecretsPayload[`${key}Encrypted`] !== (baseSecrets[`${key}Encrypted`] || ''),
    );

    await adminDb.doc(`stores/${input.storeId}/settings/payments`).set(
      {
        activeProvider: input.activeProvider,
        environment,
        enabledMethods,
        maxInstallments: clampInt(input.maxInstallments ?? stored.maxInstallments, 6, 1, 12),
        ...resolveStoreDiscounts({
          pixDiscountPercent: input.pixDiscountPercent ?? stored.pixDiscountPercent,
          recurringDiscountPercent: input.recurringDiscountPercent ?? stored.recurringDiscountPercent,
        }),
        pixExpirationMinutes: clampInt(input.pixExpirationMinutes ?? stored.pixExpirationMinutes, 30, 5, 1440),
        boletoDaysToExpire: clampInt(input.boletoDaysToExpire ?? stored.boletoDaysToExpire, 3, 1, 30),
        allowPayOnDelivery,
        publicKey: String(nextPublicKey).trim().slice(0, 300),
        pixKey: nextPixKey,
        pixBeneficiaryName: (input.pixBeneficiaryName ?? stored.pixBeneficiaryName ?? runtime.storeName).trim().slice(0, 25),
        pixCity: (input.pixCity ?? stored.pixCity ?? runtime.pixCity).trim().slice(0, 15).trim(),
        accountMetadata: nextAccountMeta,
        // Trocar de agência invalida o último teste de conexão.
        ...(sameProvider ? {} : { lastTestedAt: '', lastTestMessage: '' }),
        updatedByUid: input.actorUid,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );

    const config = await this.getSanitizedConfig(input.storeId, input.originUrl);
    await adminDb
      .doc(`stores/${input.storeId}/settings/payments`)
      .set({ connected: config.connected }, { merge: true });

    // É por aqui que alguém desviaria o dinheiro da loja: a trilha diz o que mudou, sem mostrar a chave.
    await recordStoreAction(input.storeId, { uid: input.actorUid, email: input.actorEmail, role: input.actorRole }, {
      action: 'payments.config',
      entityType: 'settings',
      entityId: 'payments',
      summary: [
        `Recebimento: ${spec.name} em ${environment === 'production' ? 'produção' : 'teste'}`,
        ...(sameProvider ? [] : ['agência trocada']),
        ...(nextPixKey === String(stored.pixKey || '') ? [] : ['chave Pix trocada']),
        ...(changedSecrets.length > 0 ? [`credenciais trocadas: ${changedSecrets.map(({ label }) => label).join(', ')}`] : []),
      ].join('; '),
    });

    logStructured('info', 'payments.config.updated', input.correlationId, {
      storeId: input.storeId,
      activeProvider: input.activeProvider,
      environment,
      methodsCount: enabledMethods.length,
    });
    return config;
  }

  async testConnection(storeId: string, originUrl: string, correlationId: string): Promise<AdapterTestResult> {
    const { runtime } = await this.loadRuntimeConfig(storeId, originUrl);
    const result = await createPaymentAdapter(runtime.providerId).testConnection(runtime);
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
    const { stored, runtime } = await this.loadRuntimeConfig(storeId, originUrl);
    const spec = getPaymentProviderSpec(runtime.providerId);
    const adapter = createPaymentAdapter(runtime.providerId);
    const enabledMethods = this.usableMethods(stored, runtime);
    return {
      storeId,
      storeName: runtime.storeName,
      activeProvider: runtime.providerId,
      providerName: spec.name,
      checkoutMode: spec.checkoutMode,
      environment: runtime.environment,
      enabledMethods,
      methodsRequiringDocument: enabledMethods.filter((m) => adapter.requiresPayerDocument(runtime, m)),
      maxInstallments: clampInt(stored.maxInstallments, 6, 1, 12),
      ...resolveStoreDiscounts(stored),
      pixExpirationMinutes: runtime.pixExpirationMinutes,
      boletoDaysToExpire: runtime.boletoDaysToExpire,
      allowPayOnDelivery: stored.allowPayOnDelivery !== false,
      ...(runtime.publicKey ? { publicKey: runtime.publicKey } : {}),
      isDemo: runtime.isDemo,
    };
  }

  async createCheckoutIntent(input: {
    storeId: string;
    orderId: string;
    method: PaymentMethodKey;
    installments?: number;
    payerName: string;
    payerEmail: string;
    payerDocument?: string;
    callerUid: string;
    isStaff: boolean;
    originUrl: string;
    correlationId: string;
  }): Promise<UnifiedCheckoutIntentResponse> {
    const { stored, runtime } = await this.loadRuntimeConfig(input.storeId, input.originUrl);
    const allowSimulation = runtime.isDemo || input.isStaff;

    const orderRef = adminDb.doc(`stores/${input.storeId}/orders/${input.orderId}`);
    const orderSnap = await orderRef.get();
    if (!orderSnap.exists) {
      throw new PaymentError(404, 'ORDER_NOT_FOUND', 'Pedido não encontrado.');
    }
    const order = { ...(orderSnap.data() as StoredOrder), id: orderSnap.id };
    if (!input.isStaff && !runtime.isDemo && order.customerUid !== input.callerUid) {
      throw new PaymentError(403, 'FORBIDDEN', 'Você não tem permissão para iniciar o pagamento deste pedido.');
    }
    assertOrderPayable(order);
    const payUntilMs = unpaidOrderDeadline(order)?.payUntilMs;
    if (payUntilMs && Date.now() >= payUntilMs) {
      throw new PaymentError(409, 'ORDER_PAYMENT_EXPIRED', 'O prazo para pagar este pedido terminou. Faça um pedido novo.');
    }
    // O boleto não pode vencer depois do dia em que o prazo do pedido termina.
    if (payUntilMs) runtime.boletoDaysToExpire = Math.min(runtime.boletoDaysToExpire, daysUntil(todayIsoDate(new Date(payUntilMs))));

    if (!this.usableMethods(stored, runtime).includes(input.method)) {
      const providerName = getPaymentProviderSpec(runtime.providerId).name;
      throw new PaymentError(
        this.configuredMethods(stored, runtime).includes(input.method) ? 409 : 400,
        'PAYMENT_METHOD_UNAVAILABLE',
        `Esta forma de pagamento não está disponível nesta loja (${providerName}). Escolha outra opção.`,
      );
    }

    const payerDocument = normalizeCpfOrCnpj(input.payerDocument || '');
    if (payerDocument && !isValidCpfOrCnpj(payerDocument)) {
      throw new PaymentError(422, 'INVALID_PAYER_DOCUMENT', 'CPF ou CNPJ inválido. Confira os números digitados.');
    }

    // O desconto depende do meio realmente usado: parte sempre do subtotal, para nunca acumular
    // e para sair do valor quando o cliente troca Pix por cartão.
    const subtotalBrl = roundBrl(
      Number(order.subtotalBrl) > 0
        ? Number(order.subtotalBrl)
        : Number(order.totalBrl || 0) + Number(order.discountBrl || 0),
    );
    const orderMethod = ORDER_METHOD_BY_KEY[input.method];
    const discountPercent = resolveOnlineDiscountPercent({
      isPix: input.method === 'pix',
      isRecurring: Boolean(order.isRecurring),
      storePixDiscountPercent: stored.pixDiscountPercent,
      storeRecurringDiscountPercent: stored.recurringDiscountPercent,
    });
    const discountBrl = roundBrl(subtotalBrl * (discountPercent / 100));
    const amountBrl = roundBrl(subtotalBrl - discountBrl);
    if (!(amountBrl >= 0.01 && amountBrl <= MAX_CHARGE_BRL)) {
      throw new PaymentError(422, 'INVALID_AMOUNT', 'O pedido não tem um valor válido para cobrança.');
    }
    const installments =
      input.method === 'credit_card'
        ? clampInt(input.installments, 1, 1, clampInt(stored.maxInstallments, 6, 1, 12))
        : 1;

    const reusable = await this.findReusableIntent(input.storeId, order, {
      provider: runtime.providerId,
      environment: runtime.environment,
      method: input.method,
      amountBrl,
      installments,
    });
    if (reusable) return toPublicIntent(reusable, allowSimulation);

    const intentId = `pint_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const orderNumber = order.orderNumber || order.id;
    const response = await createPaymentAdapter(runtime.providerId).createCharge(runtime, {
      intentId,
      orderId: order.id,
      orderNumber,
      method: input.method,
      amountBrl,
      originalAmountBrl: subtotalBrl,
      discountBrl,
      installments,
      payerName: input.payerName || order.customerName || 'Cliente',
      payerEmail: input.payerEmail,
      ...(order.customerPhone ? { payerPhone: order.customerPhone } : {}),
      ...(payerDocument ? { payerDocument } : {}),
      description: `Pedido ${orderNumber} — ${runtime.storeName}`,
      webhookUrl: buildWebhookUrl(input.originUrl, runtime.providerId, input.storeId),
      returnUrl: `${(process.env.APP_URL || input.originUrl || 'http://localhost:3000').replace(/\/+$/, '')}/?loja=${encodeURIComponent(input.storeId)}&pedido=${encodeURIComponent(order.id)}`,
    });

    const intentDoc: StoredPaymentIntent = {
      ...response,
      storeId: input.storeId,
      customerUid: order.customerUid || '',
      environment: runtime.environment,
      installments,
      createdAtMs: Date.now(),
    };

    const current = await adminDb.runTransaction(async (tx) => {
      const fresh = (await tx.get(orderRef)).data() as StoredOrder;
      tx.set(adminDb.doc(`stores/${input.storeId}/paymentIntents/${intentId}`), {
        ...withoutUndefined(intentDoc),
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      if (!isOrderPayable(fresh)) return fresh;
      tx.set(
        orderRef,
        {
          paymentProvider: response.provider,
          paymentIntentId: intentId,
          paymentStatus: 'pending',
          paymentMethod: orderMethod,
          discountBrl,
          totalBrl: amountBrl,
          mpQrCode: response.pix?.qrCodeText || '',
          mpQrCodeBase64: response.pix?.qrCodeBase64 || '',
          mpCheckoutUrl: response.redirectUrl || '',
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      return fresh;
    });
    // O pedido pode ter sido pago, estornado ou cancelado enquanto a agência criava a cobrança. Ela fica
    // guardada, para um pagamento tardio ainda achar o pedido, mas o cliente não recebe o código.
    assertOrderPayable(current);

    logStructured('info', 'payments.intent.created', input.correlationId, {
      storeId: input.storeId,
      orderId: order.id,
      provider: response.provider,
      method: input.method,
      amountBrl,
    });

    return toPublicIntent(intentDoc, allowSimulation);
  }

  /** Reaproveita a cobrança pendente idêntica, para clique duplo não gerar duas cobranças. */
  private async findReusableIntent(
    storeId: string,
    order: StoredOrder,
    wanted: Pick<StoredPaymentIntent, 'provider' | 'environment' | 'method' | 'amountBrl' | 'installments'>,
  ): Promise<StoredPaymentIntent | null> {
    if (!order.paymentIntentId || !INTENT_ID_RE.test(order.paymentIntentId)) return null;
    const snap = await adminDb.doc(`stores/${storeId}/paymentIntents/${order.paymentIntentId}`).get();
    if (!snap.exists) return null;
    const intent = snap.data() as StoredPaymentIntent;
    const same = (Object.keys(wanted) as Array<keyof typeof wanted>).every((k) => intent[k] === wanted[k]);
    if (!same || intent.status !== 'pending') return null;
    const validUntil = intent.pix
      ? new Date(intent.pix.expiresAt).getTime() - 60_000
      : (intent.createdAtMs || 0) + 60 * 60_000;
    return validUntil > Date.now() ? intent : null;
  }

  async createPdvDynamicPix(input: {
    storeId: string;
    amountBrl: number;
    reference: string;
    customerName?: string;
    customerDocument?: string;
    originUrl: string;
    correlationId: string;
  }): Promise<UnifiedCheckoutIntentResponse> {
    const { stored, runtime } = await this.loadRuntimeConfig(input.storeId, input.originUrl);
    if (!this.usableMethods(stored, runtime).includes('pix')) {
      throw new PaymentError(
        409,
        'PAYMENT_METHOD_UNAVAILABLE',
        'Pix ainda não configurado para esta loja. Informe a chave ou as credenciais em Configurações > Pagamentos.',
      );
    }
    const amountBrl = roundBrl(input.amountBrl);
    if (!(amountBrl >= 0.01 && amountBrl <= MAX_CHARGE_BRL)) {
      throw new PaymentError(400, 'INVALID_AMOUNT', 'Valor inválido para cobrança Pix.');
    }
    const payerDocument = normalizeCpfOrCnpj(input.customerDocument || '');
    const intentId = `pdvpix_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    // A referência vira parte de caminhos do Firestore: só caracteres seguros.
    const reference = input.reference.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || intentId;
    const response = await createPaymentAdapter(runtime.providerId).createCharge(runtime, {
      intentId,
      orderId: reference,
      orderNumber: reference,
      method: 'pix',
      amountBrl,
      originalAmountBrl: amountBrl,
      discountBrl: 0,
      installments: 1,
      payerName: input.customerName || 'Consumidor PDV',
      payerEmail: 'pdv@campopet.com.br',
      ...(payerDocument && isValidCpfOrCnpj(payerDocument) ? { payerDocument } : {}),
      description: `Venda PDV ${reference} — ${runtime.storeName}`,
      webhookUrl: buildWebhookUrl(input.originUrl, runtime.providerId, input.storeId),
      returnUrl: (process.env.APP_URL || input.originUrl || 'http://localhost:3000').replace(/\/+$/, ''),
    });

    const intentDoc: StoredPaymentIntent = {
      ...response,
      storeId: input.storeId,
      source: 'pdv',
      environment: runtime.environment,
      installments: 1,
      createdAtMs: Date.now(),
    };
    await adminDb.doc(`stores/${input.storeId}/paymentIntents/${intentId}`).set({
      ...withoutUndefined(intentDoc),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return toPublicIntent(intentDoc, true);
  }

  async getIntentStatus(
    storeId: string,
    intentId: string,
    caller: { uid: string; isStaff: boolean },
  ): Promise<{
    intentId: string;
    orderId: string;
    provider: PaymentProviderId;
    status: UnifiedCheckoutIntentResponse['status'];
    orderStatus?: OrderStatus;
  }> {
    const snap = await adminDb.doc(`stores/${storeId}/paymentIntents/${intentId}`).get();
    if (!snap.exists) {
      throw new PaymentError(404, 'INTENT_NOT_FOUND', 'Cobrança não encontrada.');
    }
    const data = snap.data() as StoredPaymentIntent;
    if (!caller.isStaff && data.customerUid !== caller.uid) {
      throw new PaymentError(403, 'FORBIDDEN', 'Você não tem permissão para consultar esta cobrança.');
    }
    const status = data.status === 'pending' ? await this.refreshPendingCharge(storeId, data) : data.status;
    const result = { intentId, orderId: data.orderId, provider: data.provider, status };
    if (data.source === 'pdv' || !DOC_ID_RE.test(data.orderId || '')) return result;
    const orderSnap = await adminDb.doc(`stores/${storeId}/orders/${data.orderId}`).get();
    if (!orderSnap.exists) return result;
    const order = orderSnap.data() as StoreOrder;
    return {
      ...result,
      // O lojista pode ter dado baixa manual no pedido.
      status: order.paymentStatus === 'paid' ? 'paid' : status,
      orderStatus: order.status,
    };
  }

  private readonly lastPollMs = new Map<string, number>();

  /** Pergunta ao provedor se a cobrança aberta já foi paga e dá a baixa. Falha não derruba a consulta da tela. */
  private async refreshPendingCharge(storeId: string, intent: StoredPaymentIntent): Promise<StoredPaymentIntent['status']> {
    if (intent.environment !== 'production' || !createPaymentAdapter(intent.provider).confirmsByPolling) return intent.status;
    if (Date.now() - (this.lastPollMs.get(intent.intentId) || 0) < 8_000) return intent.status;
    if (this.lastPollMs.size > 5_000) this.lastPollMs.clear();
    this.lastPollMs.set(intent.intentId, Date.now());
    try {
      const { runtime } = await this.loadRuntimeConfig(storeId, '', intent.provider);
      if (!createPaymentAdapter(intent.provider).canLookup(runtime)) return intent.status;
      const { status } = await this.processWebhookEvent(
        storeId,
        runtime,
        true,
        openChargeEvent(intent),
        intent.intentId,
      );
      if (status === 'pending') return intent.status;
      // Vale o que ficou gravado: um estorno registrado durante a consulta não pode aparecer como pago.
      const saved = await adminDb.doc(`stores/${storeId}/paymentIntents/${intent.intentId}`).get();
      return (saved.data() as StoredPaymentIntent).status;
    } catch (err) {
      logStructured('warn', 'payments.poll.failed', intent.intentId, {
        storeId,
        provider: intent.provider,
        code: err instanceof PaymentError ? err.code : 'UNKNOWN',
      });
      return intent.status;
    }
  }

  /** Pergunta à agência se alguma cobrança aberta do pedido foi paga, e dá a baixa. Devolve `false` se a consulta falhou; sem ninguém a quem perguntar (Pix na chave da loja, InfinitePay), esperar não traria resposta. */
  async checkOpenCharges(storeId: string, orderId: string, correlationId: string): Promise<boolean> {
    const snap = await adminDb.collection(`stores/${storeId}/paymentIntents`).where('orderId', '==', orderId).get();
    let isAnswered = true;
    for (const doc of snap.docs) {
      const intent = doc.data() as StoredPaymentIntent;
      // A InfinitePay só responde com o número do pagamento, que chega no aviso.
      if (intent.status !== 'pending' || intent.environment !== 'production' || intent.provider === 'infinitepay') continue;
      try {
        const { runtime } = await this.loadRuntimeConfig(storeId, '', intent.provider);
        if (!createPaymentAdapter(intent.provider).canLookup(runtime)) continue;
        await this.processWebhookEvent(storeId, runtime, true, openChargeEvent(intent), correlationId);
      } catch (err) {
        isAnswered = false;
        logStructured('warn', 'payments.expiry_lookup.failed', correlationId, { storeId, orderId, provider: intent.provider, code: err instanceof PaymentError ? err.code : 'UNKNOWN' });
      }
    }
    return isAnswered;
  }

  async registerWebhook(storeId: string, originUrl: string, replace: boolean, correlationId: string): Promise<WebhookRegistration> {
    const { runtime } = await this.loadRuntimeConfig(storeId, originUrl);
    const adapter = createPaymentAdapter(runtime.providerId);
    if (!adapter.registerWebhook) {
      throw new PaymentError(409, 'WEBHOOK_REGISTRATION_UNSUPPORTED', 'Cadastre o endereço do aviso no painel da agência pagadora.');
    }
    const result = await adapter.registerWebhook(runtime, buildWebhookUrl(originUrl, runtime.providerId, storeId), replace);
    logStructured('info', 'payments.webhook.registration', correlationId, { storeId, provider: runtime.providerId, status: result.status, replace });
    return result;
  }

  /**
   * Único ponto que muda a situação de uma cobrança e do pedido.
   * Lê e grava na mesma transação; a repetição do mesmo evento não tem efeito.
   */
  private async settleCharge(input: {
    storeId: string;
    provider: PaymentProviderId;
    intentId?: string;
    orderId?: string;
    status: NormalizedChargeStatus;
    amountBrl?: number;
    detail: string;
    eventDocId?: string;
    /** Marca o pagamento usado: ele quita uma cobrança só. */
    paymentDocId?: string;
  }): Promise<{ outcome: SettleOutcome; orderStatus?: OrderStatus }> {
    const base = `stores/${input.storeId}`;
    return adminDb.runTransaction(async (tx) => {
      const eventRef = input.eventDocId ? adminDb.doc(`paymentWebhookEvents/${input.eventDocId}`) : null;
      if (eventRef && (await tx.get(eventRef)).exists) return { outcome: 'duplicate' as const };
      const paymentRef = input.paymentDocId && input.status === 'paid' ? adminDb.doc(`paymentWebhookEvents/${input.paymentDocId}`) : null;
      const usedBy = paymentRef ? (await tx.get(paymentRef)).data() : undefined;

      const intentRef = input.intentId ? adminDb.doc(`${base}/paymentIntents/${input.intentId}`) : null;
      const intentSnap = intentRef ? await tx.get(intentRef) : null;
      const intent = intentSnap?.exists ? (intentSnap.data() as StoredPaymentIntent) : null;
      const orderId = input.orderId || (intent && intent.source !== 'pdv' ? intent.orderId : '');
      const orderRef = orderId && DOC_ID_RE.test(orderId) ? adminDb.doc(`${base}/orders/${orderId}`) : null;
      const orderSnap = orderRef ? await tx.get(orderRef) : null;
      const order = orderSnap?.exists ? (orderSnap.data() as StoredOrder) : null;
      if (!intent && !order) return { outcome: 'ignored' as const };
      const isSameCharge = usedBy?.orderId ? usedBy.orderId === orderId : usedBy?.intentId === input.intentId;
      if (usedBy && !isSameCharge) return { outcome: 'charge_reused' as const, orderStatus: order?.status };
      const extraPaidIds = order?.extraPaidIntentIds || [];
      const settledIntentId = order?.paymentIntentId;
      // Só o estorno olha outra cobrança do pedido: a que quitou, ou a paga a mais que assume o lugar dela.
      const otherIntentId =
        input.status !== 'refunded' || !input.intentId
          ? undefined
          : settledIntentId !== input.intentId
            ? settledIntentId
            : extraPaidIds.find((id) => id !== input.intentId);
      const otherSnap = otherIntentId ? await tx.get(adminDb.doc(`${base}/paymentIntents/${otherIntentId}`)) : null;
      const otherPaidIntent =
        otherSnap?.exists && otherSnap.data()?.status === 'paid' ? (otherSnap.data() as StoredPaymentIntent) : null;

      const now = FieldValue.serverTimestamp();
      const patchIntent = (patch: Record<string, unknown>) => {
        if (intentRef && intent) tx.set(intentRef, { ...patch, updatedAt: now }, { merge: true });
      };
      const patchOrder = (patch: Record<string, unknown>) => {
        if (orderRef && order) tx.set(orderRef, { ...patch, updatedAt: now }, { merge: true });
      };
      const registerEvent = () => {
        for (const ref of [eventRef, usedBy ? null : paymentRef]) {
          if (!ref) continue;
          tx.set(ref, {
            storeId: input.storeId,
            provider: input.provider,
            status: input.status,
            ...(input.intentId ? { intentId: input.intentId } : {}),
            ...(orderId ? { orderId } : {}),
            processedAt: now,
          });
        }
      };

      if (input.status === 'paid') {
        // Consulta feita antes do estorno e gravada depois dele: a situação mais nova vale.
        if (intent?.status === 'refunded') {
          registerEvent();
          return { outcome: 'ignored' as const, orderStatus: order?.status };
        }
        const expected = roundBrl(Number(intent?.amountBrl ?? order?.totalBrl ?? 0));
        if (input.amountBrl !== undefined && input.amountBrl + 0.009 < expected) {
          patchIntent({ statusDetail: 'amount_mismatch', receivedAmountBrl: input.amountBrl });
          if (order && order.paymentStatus !== 'paid') patchOrder({ mpPaymentStatusDetail: 'amount_mismatch' });
          return { outcome: 'amount_mismatch' as const, orderStatus: order?.status };
        }
        registerEvent();
        const intentWasPaid = intent?.status === 'paid';
        patchIntent({ status: 'paid', statusDetail: input.detail, ...(intentWasPaid ? {} : { paidAt: now }) });
        if (!order) return { outcome: 'paid' as const };
        if (order.paymentStatus === 'paid') {
          // Duas cobranças diferentes pagas para o mesmo pedido: a loja precisa devolver uma.
          if (intent && !intentWasPaid) {
            patchOrder({
              // No pedido cancelado, a loja devolve tudo, e não só uma das cobranças.
              mpPaymentStatusDetail: order.status === 'cancelado' ? 'refund_required' : 'duplicate_payment',
              extraPaidIntentIds: FieldValue.arrayUnion(intent.intentId),
            });
            return { outcome: 'duplicate_payment' as const, orderStatus: order.status };
          }
          return { outcome: 'already_paid' as const, orderStatus: order.status };
        }
        if (order.status === 'cancelado') {
          patchOrder({ ...settledBy(intent), paymentStatus: 'paid', paidAt: now, mpPaymentStatusDetail: 'paid_after_cancel' });
          return { outcome: 'paid_after_cancel' as const, orderStatus: order.status };
        }
        const orderStatus: OrderStatus = order.status === 'aguardando_pagamento' ? 'em_preparo' : order.status;
        patchOrder({
          ...settledBy(intent),
          paymentStatus: 'paid',
          status: orderStatus,
          paidAt: now,
          mpPaymentStatusDetail: input.detail.slice(0, 120),
        });
        return { outcome: 'paid' as const, orderStatus };
      }

      if (input.status === 'pending') return { outcome: 'ignored' as const, orderStatus: order?.status };

      registerEvent();
      if (input.status === 'refunded') {
        const settledOrder = order?.paymentStatus === 'paid' && (!intent || intent.status === 'paid');
        patchIntent({ status: 'refunded', statusDetail: input.detail });
        if (settledOrder && otherPaidIntent) {
          // Pagou duas vezes e uma foi devolvida: o pedido segue pago pela outra.
          const remaining = extraPaidIds.filter((id) => id !== input.intentId && id !== otherPaidIntent.intentId);
          const duplicateDetail = remaining.length > 0 ? 'duplicate_payment' : 'duplicate_refunded';
          patchOrder({
            ...settledBy(otherPaidIntent),
            extraPaidIntentIds: remaining,
            mpPaymentStatusDetail: order.status === 'cancelado' ? 'refund_required' : duplicateDetail,
          });
        } else if (settledOrder) {
          patchOrder({ paymentStatus: 'refunded', mpPaymentStatusDetail: input.detail.slice(0, 120) });
        }
        return { outcome: 'refunded' as const, orderStatus: order?.status };
      }

      // Falha, cancelamento ou vencimento só afetam a cobrança que ainda não foi paga.
      if (intent?.status === 'paid' || intent?.status === 'refunded') {
        return { outcome: 'ignored' as const, orderStatus: order?.status };
      }
      patchIntent({ status: input.status, statusDetail: input.detail });
      const isCurrentCharge = !intent || order?.paymentIntentId === input.intentId;
      if (order && isCurrentCharge && order.paymentStatus !== 'paid' && order.paymentStatus !== 'refunded') {
        const paymentStatus: PaymentStatus = input.status === 'expired' ? 'pending' : input.status;
        patchOrder({
          paymentStatus,
          mpPaymentStatusDetail: input.detail.slice(0, 120),
          // Remove o QR Code e o link que já não valem, liberando uma nova cobrança.
          mpQrCode: '',
          mpQrCodeBase64: '',
          mpCheckoutUrl: '',
        });
      }
      return { outcome: 'updated' as const, orderStatus: order?.status };
    });
  }

  async simulateOrderPaid(input: {
    storeId: string;
    orderId: string;
    intentId: string;
    callerUid: string;
    isStaff: boolean;
    originUrl: string;
  }): Promise<{ ok: boolean; orderStatus?: OrderStatus }> {
    const { runtime } = await this.loadRuntimeConfig(input.storeId, input.originUrl);
    if (!isSimulatedRuntime(runtime)) {
      throw new PaymentError(403, 'SIMULATION_DISABLED', 'A simulação de pagamento só existe em demonstração ou sandbox.');
    }
    if (!runtime.isDemo && !input.isStaff) {
      throw new PaymentError(403, 'FORBIDDEN', 'Somente a equipe da loja pode simular pagamentos em sandbox.');
    }
    const base = `stores/${input.storeId}`;
    const [orderSnap, intentSnap] = await Promise.all([
      adminDb.doc(`${base}/orders/${input.orderId}`).get(),
      adminDb.doc(`${base}/paymentIntents/${input.intentId}`).get(),
    ]);
    if (!orderSnap.exists || !intentSnap.exists) {
      throw new PaymentError(404, 'INTENT_NOT_FOUND', 'Pedido ou cobrança não encontrados.');
    }
    const order = orderSnap.data() as StoreOrder;
    const intent = intentSnap.data() as StoredPaymentIntent;
    if (!input.isStaff && order.customerUid !== input.callerUid) {
      throw new PaymentError(403, 'FORBIDDEN', 'Sem permissão para confirmar este pedido.');
    }
    if (intent.orderId !== input.orderId || !intent.canSimulateSandbox) {
      throw new PaymentError(409, 'INTENT_MISMATCH', 'Esta cobrança não pertence ao pedido ou não é de teste.');
    }
    const result = await this.settleCharge({
      storeId: input.storeId,
      provider: intent.provider,
      intentId: input.intentId,
      orderId: input.orderId,
      status: 'paid',
      detail: 'sandbox_simulated',
    });
    return { ok: true, orderStatus: result.orderStatus };
  }

  /** Localiza a cobrança pela referência enviada ao provedor ou pelo identificador dele. */
  private async resolveChargeTarget(
    storeId: string,
    provider: PaymentProviderId,
    event: { externalChargeId?: string; reference?: string },
  ): Promise<{ intentId?: string; orderId?: string }> {
    const base = `stores/${storeId}`;
    if (event.reference && INTENT_ID_RE.test(event.reference)) {
      const snap = await adminDb.doc(`${base}/paymentIntents/${event.reference}`).get();
      if (snap.exists) return { intentId: snap.id };
      // A notificação pode chegar antes de a cobrança terminar de ser gravada: pede reenvio.
      throw new PaymentError(409, 'INTENT_NOT_READY', 'Cobrança ainda não registrada. Reenvie a notificação.');
    }
    if (event.externalChargeId) {
      const found = await adminDb
        .collection(`${base}/paymentIntents`)
        .where('externalChargeId', '==', event.externalChargeId)
        .limit(1)
        .get();
      if (!found.empty) return { intentId: found.docs[0].id };
    }
    // Cobranças criadas antes desta versão usavam o ID do pedido como referência.
    if (event.reference && DOC_ID_RE.test(event.reference)) {
      const orderSnap = await adminDb.doc(`${base}/orders/${event.reference}`).get();
      if (orderSnap.exists) {
        const order = orderSnap.data() as StoredOrder;
        const linked = order.paymentProvider === provider && INTENT_ID_RE.test(order.paymentIntentId || '');
        return { orderId: orderSnap.id, ...(linked ? { intentId: order.paymentIntentId } : {}) };
      }
    }
    return {};
  }

  private async processWebhookEvent(
    storeId: string,
    runtime: PaymentAdapterRuntimeConfig,
    signed: boolean,
    received: NormalizedPaymentWebhookEvent,
    correlationId: string,
  ): Promise<{ status: string; orderId?: string; duplicate?: boolean }> {
    const adapter = createPaymentAdapter(runtime.providerId);
    let event = received;
    if (adapter.canLookup(runtime)) {
      const official = await adapter.lookupCharge(runtime, received);
      if (!official) return { status: 'ignored' };
      // O endereço do aviso é público: o pedido vem da consulta, e nunca da referência que chegou no corpo.
      event = { ...received, reference: undefined, ...withoutUndefined(official) };
    } else if (!signed) {
      throw new PaymentError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Webhook sem assinatura válida.');
    }
    if (event.status === 'pending') return { status: 'pending' };

    const target = await this.resolveChargeTarget(storeId, runtime.providerId, event);
    if (!target.intentId && !target.orderId) return { status: 'ignored' };

    const docIdOf = (...parts: Array<string | undefined>) =>
      `${storeId.slice(0, 60)}_${crypto.createHash('sha256').update([runtime.providerId, ...parts].join('|')).digest('hex').slice(0, 40)}`;
    // Só a InfinitePay não devolve o pedido na consulta: ali o número do pagamento garante que ele valha uma vez.
    const paymentId = event.lookup?.transactionNsu;
    const eventDocId = docIdOf(target.intentId || target.orderId, event.externalChargeId || event.eventId, event.status);
    const result = await this.settleCharge({
      storeId,
      provider: runtime.providerId,
      ...target,
      status: event.status,
      ...(event.amountBrl !== undefined ? { amountBrl: event.amountBrl } : {}),
      detail: event.statusDetail || event.status,
      eventDocId,
      ...(paymentId ? { paymentDocId: docIdOf('usado', paymentId) } : {}),
    });
    const attention = ['amount_mismatch', 'paid_after_cancel', 'duplicate_payment', 'charge_reused'].includes(result.outcome);
    logStructured(attention ? 'warn' : 'info', 'payments.webhook.processed', correlationId, {
      storeId,
      provider: runtime.providerId,
      status: event.status,
      outcome: result.outcome,
      orderId: target.orderId || 'none',
      intentId: target.intentId || 'none',
    });
    return {
      status: result.outcome === 'amount_mismatch' || result.outcome === 'charge_reused' ? result.outcome : event.status,
      ...(target.orderId ? { orderId: target.orderId } : {}),
      ...(result.outcome === 'duplicate' ? { duplicate: true } : {}),
    };
  }

  async handleWebhook(input: {
    providerId: PaymentProviderId;
    storeId: string;
    headers: Record<string, string | undefined>;
    body: Record<string, unknown>;
    query: Record<string, unknown>;
    rawBody?: Buffer;
    originUrl: string;
    correlationId: string;
  }): Promise<{ ok: boolean; duplicate?: boolean; ignored?: boolean; status?: string; orderId?: string }> {
    const { runtime } = await this.loadRuntimeConfig(input.storeId, input.originUrl, input.providerId);
    const adapter = createPaymentAdapter(input.providerId);
    const signature = adapter.verifyWebhook(runtime, input);
    // Sem assinatura, só segue quem pode ser conferido na API oficial do provedor.
    if (signature === 'invalid' || (signature === 'unsigned' && !adapter.canLookup(runtime))) {
      throw new PaymentError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Assinatura do webhook de pagamento inválida.');
    }

    const events = adapter.parseWebhook(input).filter((e) => !e.ignored);
    if (events.length === 0) return { ok: true, ignored: true };

    const results: Array<{ status: string; orderId?: string; duplicate?: boolean }> = [];
    for (const event of events) {
      results.push(
        await this.processWebhookEvent(input.storeId, runtime, signature === 'valid', event, input.correlationId),
      );
    }
    const last = results[results.length - 1];
    return {
      ok: true,
      ...last,
      ...(results.every((r) => r.status === 'ignored') ? { ignored: true } : {}),
    };
  }
}

export const paymentOrchestrator = new PaymentOrchestrator();
export { PAYMENT_PROVIDERS_REGISTRY };
