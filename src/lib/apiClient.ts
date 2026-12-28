import { auth } from './firebase.ts';
import {
  AppOperationalError,
  classifyError,
  createCorrelationId,
} from './errorHandling.ts';
import type {
  AddonId,
  BillingCycle,
  BillingInvoice,
  FeatureKey,
  FinancialEntry,
  FiscalDocument,
  FiscalDocumentStatus,
  FiscalEnvironment,
  FiscalProviderKey,
  FiscalReturnSource,
  InboundAcceptanceMode,
  InboundDfeDocument,
  OrderLineItem,
  OrderStatus,
  Organization,
  OrganizationApiKey,
  OrganizationSubscription,
  PaymentMethodKey,
  PaymentProviderId,
  PdvSalePayload,
  PlanId,
  RegisterSession,
  SanitizedFiscalConfigDTO,
  SanitizedPaymentConfigDTO,
  StoreCheckoutOptionsDTO,
  StoreNotification,
  StoreOrder,
  StoreTenant,
  TaxAreaRule,
  TaxRegime,
  UnifiedCheckoutIntentResponse,
  UsageMeters,
} from '../types/domain.ts';
import type { InboundItemTaxOverrideInput } from './fiscalAutomation.ts';
import type { PaymentProviderSpec } from './paymentProvidersCatalog.ts';

export class ApiEntitlementError extends AppOperationalError {
  readonly code: string;
  readonly upgradePlanId?: PlanId;
  readonly addonId?: AddonId;
  readonly current?: number;
  readonly limit?: number;

  constructor(params: {
    code: string;
    message: string;
    correlationId: string;
    upgradePlanId?: PlanId;
    addonId?: AddonId;
    current?: number;
    limit?: number;
  }) {
    super({
      message: params.message,
      userMessage: params.message,
      category: 'permission',
      correlationId: params.correlationId,
      statusCode: 403,
    });
    this.name = 'ApiEntitlementError';
    this.code = params.code;
    this.upgradePlanId = params.upgradePlanId;
    this.addonId = params.addonId;
    this.current = params.current;
    this.limit = params.limit;
  }
}

export interface ServerOrderRequestPayload {
  storeId: string;
  items: Array<{ variantId: string; qty: number }>;
  fulfillmentType: 'entrega' | 'retirada';
  deliveryAddress: string;
  customerPhone: string;
  paymentMethod: 'pix' | 'cartao' | 'dinheiro';
  isRecurring: boolean;
  frequencyDays: number;
  idempotencyKey: string;
}

export interface ServerOrderResponse {
  idempotentReplay: boolean;
  order: StoreOrder;
  subscriptionId?: string | null;
  correlationId: string;
}

export interface OrgBillingOverviewResponse {
  organization: Organization;
  subscription: OrganizationSubscription;
  usage: UsageMeters;
  quotas: {
    effectivePlanId: PlanId;
    maxRegisters: number;
    maxUsers: number;
    maxStores: number;
    fiscalMonthlyQuota: number;
    features: FeatureKey[];
  };
  invoices: BillingInvoice[];
  stores: StoreTenant[];
  apiKeys: OrganizationApiKey[];
  correlationId: string;
}

const FISCAL_TIMEOUT_MS = 35_000;

async function apiFetch<T>(
  url: string,
  options: {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH';
    body?: Record<string, unknown>;
    headers?: Record<string, string>;
    timeoutMs?: number;
  },
): Promise<T> {
  const correlationId = createCorrelationId('cli');
  const user = auth.currentUser;
  if (!user) {
    throw new AppOperationalError({
      message: 'Sessão não autenticada.',
      userMessage: 'Entre com sua conta Google antes de continuar.',
      category: 'permission',
      correlationId,
      statusCode: 401,
    });
  }

  const token = await user.getIdToken();
  const timeoutMs = options.timeoutMs ?? 12_000;

  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-Correlation-Id': correlationId,
        ...(options.headers || {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const classified = classifyError(err);
    throw new AppOperationalError({
      message: `${classified.category} (${correlationId})`,
      userMessage: classified.userMessage,
      category: classified.category,
      correlationId,
    });
  }

  const data = (await response.json().catch(() => ({}))) as {
    message?: string;
    error?: string;
    correlationId?: string;
    upgradePlanId?: PlanId;
    addonId?: AddonId;
    current?: number;
    limit?: number;
  };

  if (!response.ok) {
    const serverCid = data.correlationId || correlationId;
    if (
      response.status === 403 &&
      (data.error === 'PLAN_LIMIT_EXCEEDED' ||
        data.error === 'FEATURE_NOT_INCLUDED' ||
        data.error === 'SUBSCRIPTION_INACTIVE')
    ) {
      throw new ApiEntitlementError({
        code: data.error,
        message: data.message || 'Recurso não disponível no plano atual.',
        correlationId: serverCid,
        upgradePlanId: data.upgradePlanId,
        addonId: data.addonId,
        current: data.current,
        limit: data.limit,
      });
    }

    const classified = classifyError(
      new Error(data.message || data.error || `HTTP ${response.status}`),
      response.status,
    );
    throw new AppOperationalError({
      message: data.message || classified.userMessage,
      userMessage: data.message || classified.userMessage,
      category: classified.category,
      correlationId: serverCid,
      statusCode: response.status,
    });
  }

  return data as T;
}

export function createOrderViaServer(
  payload: ServerOrderRequestPayload,
): Promise<ServerOrderResponse> {
  return apiFetch<ServerOrderResponse>('/api/orders', {
    method: 'POST',
    headers: {
      'Idempotency-Key': payload.idempotencyKey,
    },
    body: payload as unknown as Record<string, unknown>,
  });
}

export function updateOrderStatusViaServer(
  orderId: string,
  storeId: string,
  nextStatus: OrderStatus,
  asStoreStaff = false,
): Promise<{ ok: boolean; status: OrderStatus; correlationId: string }> {
  return apiFetch(`/api/orders/${encodeURIComponent(orderId)}/status`, {
    method: 'POST',
    body: { storeId, nextStatus, asStoreStaff },
  });
}

export async function fetchPublicStoreCatalog(storeId: string): Promise<{
  store: {
    id: string;
    name: string;
    cityUf: string;
    contactPhone: string;
    isDemo: boolean;
  };
  categories: import('../types/domain.ts').CatalogCategory[];
  products: import('../types/domain.ts').Product[];
  variants: import('../types/domain.ts').ProductVariant[];
}> {
  const correlationId = createCorrelationId('pub');
  let response: Response;
  try {
    response = await fetch(
      `/api/public/stores/${encodeURIComponent(storeId)}/catalog`,
      {
        method: 'GET',
        headers: {
          'X-Correlation-Id': correlationId,
        },
        signal: AbortSignal.timeout(12_000),
      },
    );
  } catch (err) {
    const classified = classifyError(err);
    throw new AppOperationalError({
      message:
        classified.category === 'timeout'
          ? 'Tempo esgotado ao carregar o catálogo desta loja.'
          : 'Sem conexão com a internet. Não foi possível carregar o catálogo desta loja.',
      userMessage:
        classified.category === 'timeout'
          ? 'O carregamento do catálogo demorou mais que o esperado. Tente novamente.'
          : 'Sem conexão com a internet. Conecte-se para carregar o catálogo desta loja pela primeira vez.',
      category: classified.category === 'timeout' ? 'timeout' : 'network',
      correlationId,
    });
  }
  const data = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    message?: string;
    store?: {
      id: string;
      name: string;
      cityUf: string;
      contactPhone: string;
      isDemo: boolean;
    };
    categories?: import('../types/domain.ts').CatalogCategory[];
    products?: import('../types/domain.ts').Product[];
    variants?: import('../types/domain.ts').ProductVariant[];
  };
  if (!response.ok || !data.store) {
    throw new AppOperationalError({
      message: data.message || `Falha ao carregar catálogo (${response.status}).`,
      userMessage:
        data.message || 'Não foi possível carregar o catálogo desta loja no momento.',
      category: response.status === 404 ? 'validation' : 'network',
      correlationId,
      statusCode: response.status,
    });
  }
  return {
    store: data.store,
    categories: data.categories || [],
    products: data.products || [],
    variants: data.variants || [],
  };
}

export function fetchMyStoreOrders(
  storeId: string,
): Promise<{ ok: boolean; orders: StoreOrder[]; correlationId: string }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/my-orders`, {
    method: 'GET',
  });
}

export function fetchOrgBillingOverview(
  storeId: string,
): Promise<OrgBillingOverviewResponse> {
  return apiFetch(`/api/org/billing?storeId=${encodeURIComponent(storeId)}`, {
    method: 'GET',
  });
}

export function createSaasCheckoutViaServer(payload: {
  storeId: string;
  targetPlanId: PlanId;
  billingCycle: BillingCycle;
  paymentMethod: 'pix' | 'cartao_recorrente';
  addons?: Partial<Record<AddonId, number>>;
}): Promise<{
  ok: boolean;
  invoice: BillingInvoice;
  subscription: OrganizationSubscription;
  checkoutMode: 'mercadopago_live' | 'sandbox_simulation';
}> {
  return apiFetch('/api/billing/checkout', {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function confirmSandboxInvoiceViaServer(
  storeId: string,
  invoiceId: string,
): Promise<{ ok: boolean; subscription: OrganizationSubscription }> {
  return apiFetch('/api/billing/confirm-sandbox', {
    method: 'POST',
    body: { storeId, invoiceId },
  });
}

export function toggleAddonViaServer(
  storeId: string,
  addonId: AddonId,
  delta: number,
): Promise<{
  ok: boolean;
  subscription: OrganizationSubscription;
  invoice?: BillingInvoice;
  checkoutMode?: 'mercadopago_live' | 'sandbox_simulation';
}> {
  return apiFetch('/api/billing/addons', {
    method: 'POST',
    body: { storeId, addonId, delta },
  });
}

export function simulateDemoPlanViaServer(
  storeId: string,
  planId: PlanId,
  status: 'active' | 'trialing' = 'active',
  billingCycle: BillingCycle = 'monthly',
  addons?: Partial<Record<AddonId, number>>,
): Promise<{ ok: boolean; subscription: OrganizationSubscription }> {
  return apiFetch('/api/billing/simulate-demo-plan', {
    method: 'POST',
    body: { storeId, planId, status, billingCycle, addons },
  });
}

export function bootstrapDemoSaasViaServer(
  storeId: string,
  forceReset = false,
): Promise<{ ok: boolean }> {
  return apiFetch('/api/demo/bootstrap-saas', {
    method: 'POST',
    body: { storeId, forceReset },
  });
}

export function openRegisterSessionViaServer(payload: {
  storeId: string;
  registerName?: string;
  openingFloatBrl: number;
}): Promise<{ ok: boolean; session: RegisterSession }> {
  return apiFetch('/api/registers/open', {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function recordRegisterMovementViaServer(
  sessionId: string,
  payload: {
    storeId: string;
    type: 'sangria' | 'suprimento';
    amountBrl: number;
    note: string;
  },
): Promise<{ ok: boolean; session: RegisterSession }> {
  return apiFetch(`/api/registers/${encodeURIComponent(sessionId)}/movement`, {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function closeRegisterSessionViaServer(
  sessionId: string,
  payload: {
    storeId: string;
    closingCountedBrl: number;
    note?: string;
  },
): Promise<{ ok: boolean; session: RegisterSession }> {
  return apiFetch(`/api/registers/${encodeURIComponent(sessionId)}/close`, {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function syncPdvSaleViaServer(payload: PdvSalePayload): Promise<{
  ok: boolean;
  idempotentReplay: boolean;
  order: StoreOrder;
  fiscalDoc?: FiscalDocument | null;
  fiscalWarning?: string;
  creditWarning?: string;
}> {
  return apiFetch('/api/pdv/sync-sale', {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function onboardFiscalCompanyViaServer(payload: {
  storeId: string;
  cnpj: string;
  ie: string;
  taxRegime: TaxRegime;
  cscId: string;
  cscToken: string;
  nfceSerie: string;
  nfceNextNumber: number;
  nfeSerie: string;
  nfeNextNumber: number;
  pfxBase64?: string;
  pfxPassword?: string;
  a1CertSubject?: string;
  a1CertExpiresAt?: string;
  environment: 'homologation' | 'production' | 'simulator';
}): Promise<{
  ok: boolean;
  notaasCompanyId: string;
  hasA1Certificate: boolean;
  mode: string;
}> {
  return apiFetch('/api/fiscal/onboard', {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function issueFiscalDocViaServer(payload: {
  storeId: string;
  model: '65' | '55';
  orderOrSaleId?: string;
  clientTransactionId?: string;
  customerName: string;
  customerDocument?: string;
  items?: Array<
    OrderLineItem & {
      name?: string;
      ncm?: string;
      cfop?: string;
      csosn?: string;
      unit?: string;
    }
  >;
  discountBrl?: number;
  totalBrl?: number;
  paymentMethod: string;
  contingencyOffline?: boolean;
  confirmResend?: boolean;
}): Promise<{
  ok: boolean;
  document: FiscalDocument;
  usageCount?: number;
  quotaLimit?: number;
  usageWarning80?: boolean;
}> {
  return apiFetch('/api/fiscal/issue', {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function cancelFiscalDocViaServer(
  docId: string,
  storeId: string,
  reason: string,
): Promise<{ ok: boolean; document: FiscalDocument }> {
  return apiFetch(`/api/fiscal/${encodeURIComponent(docId)}/cancel`, {
    method: 'POST',
    body: { storeId, reason },
  });
}

export function sendFiscalCceViaServer(
  docId: string,
  storeId: string,
  correctionText: string,
): Promise<{ ok: boolean; document: FiscalDocument }> {
  return apiFetch(`/api/fiscal/${encodeURIComponent(docId)}/cce`, {
    method: 'POST',
    body: { storeId, correctionText },
  });
}

export function inutilizeFiscalRangeViaServer(payload: {
  storeId: string;
  model: '65' | '55';
  serie: string;
  startNumber: number;
  endNumber: number;
  justification: string;
}): Promise<{ ok: boolean; document: FiscalDocument }> {
  return apiFetch('/api/fiscal/inutilizar', {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function createFinancialEntryViaServer(
  payload: Partial<FinancialEntry> & { storeId: string },
): Promise<{ ok: boolean; entry: FinancialEntry }> {
  return apiFetch('/api/financial/entries', {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function settleFinancialEntryViaServer(
  entryId: string,
  storeId: string,
): Promise<{ ok: boolean; entryId: string; status: 'pago' }> {
  return apiFetch(`/api/financial/entries/${encodeURIComponent(entryId)}/settle`, {
    method: 'POST',
    body: { storeId },
  });
}

export function createProBranchStoreViaServer(payload: {
  sourceStoreId: string;
  name: string;
  cityUf: string;
  cnpj?: string;
  contactPhone?: string;
}): Promise<{ ok: boolean; store: StoreTenant }> {
  return apiFetch('/api/pro/stores', {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function createStockTransferViaServer(payload: {
  sourceStoreId: string;
  targetStoreId: string;
  variantId: string;
  quantity: number;
}): Promise<{ ok: boolean; transferId: string }> {
  return apiFetch('/api/pro/stock-transfer', {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function fetchProTaxAuditViaServer(storeId: string): Promise<{
  ok: boolean;
  auditedProductsCount: number;
  monofasicoCount: number;
  findings: Array<{
    productId: string;
    productName: string;
    ncm: string;
    cfop: string;
    severity: 'alerta' | 'info';
    finding: string;
    monofasicoEligible: boolean;
  }>;
}> {
  return apiFetch(`/api/pro/tax-audit?storeId=${encodeURIComponent(storeId)}`, {
    method: 'GET',
  });
}

export function createProApiKeyViaServer(payload: {
  storeId: string;
  label: string;
  webhookUrl?: string;
}): Promise<{
  ok: boolean;
  apiKey: OrganizationApiKey;
  rawSecretOnce: string;
}> {
  return apiFetch('/api/pro/api-keys', {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export interface StoreMercadoPagoStatusResponse {
  ok: boolean;
  store: {
    connected: boolean;
    environment: 'sandbox' | 'production';
    publicKey: string;
    maskedAccessToken: string;
    hasWebhookSecret: boolean;
    webhookUrl: string;
  };
  saas: {
    configured: boolean;
    webhookSecretConfigured: boolean;
    webhookUrl: string;
  };
}

export function fetchStoreMercadoPagoStatus(
  storeId: string,
): Promise<StoreMercadoPagoStatusResponse> {
  return apiFetch(
    `/api/payments/mercadopago/status?storeId=${encodeURIComponent(storeId)}`,
    { method: 'GET' },
  );
}

export function saveStoreMercadoPagoCredentialsViaServer(payload: {
  storeId: string;
  publicKey: string;
  accessToken: string;
  webhookSecret?: string;
  environment: 'sandbox' | 'production';
  verifyWithApi?: boolean;
}): Promise<{
  ok: boolean;
  maskedAccessToken: string;
  publicKey: string;
  environment: 'sandbox' | 'production';
  validationMode: 'mercadopago_verified' | 'sandbox_local';
  accountNickname?: string;
}> {
  return apiFetch('/api/payments/mercadopago/credentials', {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function disconnectStoreMercadoPagoViaServer(
  storeId: string,
): Promise<{ ok: boolean }> {
  return apiFetch('/api/payments/mercadopago/disconnect', {
    method: 'POST',
    body: { storeId },
  });
}

export function createStoreOrderMercadoPagoPaymentViaServer(payload: {
  storeId: string;
  orderId: string;
  method: 'pix' | 'checkout_pro';
}): Promise<{
  ok: boolean;
  checkoutMode: 'mercadopago_live' | 'sandbox_simulation';
  paymentId?: string;
  preferenceId?: string;
  qrCode?: string;
  qrCodeBase64?: string;
  checkoutUrl?: string;
  order: StoreOrder;
}> {
  return apiFetch('/api/payments/mercadopago/create', {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function simulateStoreOrderPaidViaServer(
  storeId: string,
  orderId: string,
): Promise<{ ok: boolean; orderStatus: OrderStatus }> {
  return apiFetch('/api/payments/mercadopago/simulate-paid', {
    method: 'POST',
    body: { storeId, orderId },
  });
}

export interface PlatformContactLead {
  id: string;
  fullName: string;
  phone: string;
  interestedPlan: 'starter' | 'essential' | 'pro' | 'indeciso';
  destinationEmail: string;
  emailDelivered: boolean;
  status: 'novo' | 'contatado' | 'fechado';
  createdAtIso: string;
}

export async function submitPlatformContactLead(payload: {
  fullName: string;
  phone: string;
  interestedPlan: 'starter' | 'essential' | 'pro' | 'indeciso';
  website?: string;
}): Promise<{
  ok: boolean;
  leadId: string;
  destinationEmail: string;
  emailDelivered: boolean;
}> {
  const res = await fetch('/api/public/contact-lead', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    leadId?: string;
    destinationEmail?: string;
    emailDelivered?: boolean;
    message?: string;
  };
  if (!res.ok || !data.ok) {
    throw new Error(data.message || 'Não foi possível enviar seu contato agora.');
  }
  return {
    ok: true,
    leadId: data.leadId || '',
    destinationEmail: data.destinationEmail || 'erik.honorato_rod@outlook.com',
    emailDelivered: Boolean(data.emailDelivered),
  };
}

export function fetchSuperAdminLeads(): Promise<{
  ok: boolean;
  leads: PlatformContactLead[];
  contactEmail: string;
}> {
  return apiFetch('/api/super-admin/leads', { method: 'GET' });
}

export function updateSuperAdminLeadStatus(
  leadId: string,
  status: 'novo' | 'contatado' | 'fechado',
): Promise<{ ok: boolean }> {
  return apiFetch(`/api/super-admin/leads/${encodeURIComponent(leadId)}`, {
    method: 'PATCH',
    body: { status },
  });
}

export function resetAllApiKeysViaServer(): Promise<{
  ok: boolean;
  clearedSecretsCount: number;
  resetIntegrationsCount: number;
  revokedApiKeysCount: number;
}> {
  return apiFetch('/api/super-admin/reset-api-keys', {
    method: 'POST',
    body: { confirmReset: 'RESET_ALL_KEYS' },
  });
}

// === FASE 1: API Fiscal Dual-Provider (Notaas & NNotas) ===

export function fetchStoreFiscalConfig(
  storeId: string,
): Promise<{ ok: boolean; config: SanitizedFiscalConfigDTO }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/config`, { method: 'GET' });
}

export function updateStoreFiscalConfig(
  storeId: string,
  payload: {
    provider?: FiscalProviderKey;
    environment?: FiscalEnvironment;
    cnpj?: string;
    razaoSocial?: string;
    nomeFantasia?: string;
    stateRegistration?: string;
    uf?: string;
    taxRegime?: TaxRegime;
    crt?: '1' | '3';
    nfceSerie?: string;
    nfceNextNumber?: number;
    nfeSerie?: string;
    nfeNextNumber?: number;
    cscId?: string;
    cscToken?: string;
    apiKey?: string;
    apiSecret?: string;
  },
): Promise<{ ok: boolean; config: SanitizedFiscalConfigDTO }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/config`, {
    method: 'PUT',
    body: payload as Record<string, unknown>,
  });
}

export function syncFiscalCompanyViaServer(
  storeId: string,
): Promise<{ ok: boolean; companyId: string; status: string; message: string; provider: FiscalProviderKey }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/companies/sync`, {
    method: 'POST',
  });
}

export function uploadFiscalCertificateViaServer(
  storeId: string,
  payload: { pfxBase64: string; password: string; subject?: string; validUntil?: string },
): Promise<{
  ok: boolean;
  certificate: { installed: boolean; thumbprint: string; subject: string; validUntil: string; status: string };
}> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/certificate`, {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function testFiscalConnectionViaServer(storeId: string): Promise<{
  ok: boolean;
  provider: FiscalProviderKey;
  environment: FiscalEnvironment;
  uf: string;
  sefazStatus: 'online' | 'unstable' | 'offline' | 'unconfigured';
  cStat: string;
  message: string;
  latencyMs: number;
  checkedAt: string;
  mode: 'live' | 'demo';
}> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/test-connection`, {
    method: 'POST',
  });
}

export interface FiscalRecipientAddressInput {
  logradouro: string;
  numero: string;
  bairro: string;
  codigoMunicipio: string;
  cidade: string;
  uf: string;
  cep: string;
}

export function getFiscalReturnSourceViaServer(
  storeId: string,
  idOrKey: string,
): Promise<{ ok: boolean; source: FiscalReturnSource }> {
  return apiFetch(
    `/api/stores/${encodeURIComponent(storeId)}/fiscal/return-source/${encodeURIComponent(idOrKey)}`,
    { method: 'GET' },
  );
}

export function emitStoreFiscalDocViaServer(
  storeId: string,
  model: '55' | '65',
  payload: {
    orderOrSaleId?: string;
    clientTransactionId?: string;
    customerName: string;
    customerDocument?: string;
    customerStateRegistration?: string;
    customerUf?: string;
    customerAddress?: FiscalRecipientAddressInput;
    paymentMethod: string;
    totalBrl?: number;
    confirmResend?: boolean;
    operationNature?: string;
    isReturn?: boolean;
    referenceAccessKey?: string;
    items: Array<{
      productId?: string;
      variantId?: string;
      name: string;
      ncm: string;
      cfop: string;
      unit: string;
      qty: number;
      unitPrice: number;
      discountBrl?: number;
      csosn?: string;
      icmsPercent?: number;
      pisPercent?: number;
      cofinsPercent?: number;
      monofasicoPisCofins?: boolean;
      ibsPercent?: number;
      cbsPercent?: number;
      ibsCbsClass?: string;
      originalItemNumber?: number;
    }>;
  },
): Promise<{ ok: boolean; document: FiscalDocument }> {
  const path = model === '55' ? 'nfe/emit' : 'nfce/emit';
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/${path}`, {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function searchStoreFiscalDocumentsViaServer(
  storeId: string,
  filters: {
    provider?: FiscalProviderKey;
    model?: '55' | '65';
    status?: FiscalDocumentStatus;
    startDate?: string;
    endDate?: string;
    number?: string;
    chaveAcesso?: string;
    recipientDoc?: string;
    query?: string;
    page?: number;
    pageSize?: number;
    refresh?: boolean;
  } = {},
): Promise<{ ok: boolean; items: FiscalDocument[]; total: number; page: number; pageSize: number }> {
  const params = new URLSearchParams();
  Object.entries(filters).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
  });
  const qs = params.toString();
  return apiFetch(
    `/api/stores/${encodeURIComponent(storeId)}/fiscal/documents${qs ? `?${qs}` : ''}`,
    // Com `refresh`, o servidor consulta o provedor antes de responder.
    { method: 'GET', ...(filters.refresh ? { timeoutMs: FISCAL_TIMEOUT_MS } : {}) },
  );
}

export function refreshFiscalDocumentStatusViaServer(
  storeId: string,
  idOrKey: string,
): Promise<{ ok: boolean; document: FiscalDocument }> {
  return apiFetch(
    `/api/stores/${encodeURIComponent(storeId)}/fiscal/documents/${encodeURIComponent(idOrKey)}?refresh=true`,
    { method: 'GET', timeoutMs: FISCAL_TIMEOUT_MS },
  );
}

/** Nota como está gravada, sem consultar o provedor. */
export function fetchStoredFiscalDocumentViaServer(
  storeId: string,
  idOrKey: string,
): Promise<{ ok: boolean; document: FiscalDocument }> {
  return apiFetch(
    `/api/stores/${encodeURIComponent(storeId)}/fiscal/documents/${encodeURIComponent(idOrKey)}?refresh=false`,
    { method: 'GET' },
  );
}

export async function downloadFiscalArtifactBlob(
  storeId: string,
  idOrKey: string,
  kind: 'xml' | 'pdf',
): Promise<{ blob: Blob; filename: string }> {
  const user = auth.currentUser;
  if (!user) throw new Error('Sessão não autenticada.');
  const token = await user.getIdToken();
  const res = await fetch(
    `/api/stores/${encodeURIComponent(storeId)}/fiscal/documents/${encodeURIComponent(idOrKey)}/${kind}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(errBody.message || `Falha ao baixar ${kind.toUpperCase()} fiscal.`);
  }
  const blob = await res.blob();
  const filename = `${kind === 'xml' ? 'nota' : 'danfe'}_${idOrKey.replace(/[^a-zA-Z0-9_-]/g, '')}.${kind}`;
  return { blob, filename };
}

export function cancelStoreFiscalDocViaServer(
  storeId: string,
  idOrKey: string,
  reason: string,
): Promise<{ ok: boolean; protocol: string; message: string }> {
  return apiFetch(
    `/api/stores/${encodeURIComponent(storeId)}/fiscal/documents/${encodeURIComponent(idOrKey)}/cancel`,
    { method: 'POST', body: { reason } },
  );
}

export function sendStoreFiscalCceViaServer(
  storeId: string,
  idOrKey: string,
  text: string,
): Promise<{ ok: boolean; seq: number; protocol: string; message: string }> {
  return apiFetch(
    `/api/stores/${encodeURIComponent(storeId)}/fiscal/nfe/${encodeURIComponent(idOrKey)}/cce`,
    { method: 'POST', body: { text } },
  );
}

export function inutilizeStoreFiscalRangeViaServer(
  storeId: string,
  payload: { model: '55' | '65'; serie: string; startNumber: number; endNumber: number; reason: string },
): Promise<{ ok: boolean; protocol: string; message: string }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/inutilize`, {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function searchInboundDfeViaServer(
  storeId: string,
  lastNsu?: string,
): Promise<{
  ok: boolean;
  lastNsu: string;
  maxNsu: string;
  provider: FiscalProviderKey;
  inboundAcceptanceMode: InboundAcceptanceMode;
  documents: InboundDfeDocument[];
}> {
  const qs = lastNsu ? `?lastNsu=${encodeURIComponent(lastNsu)}` : '';
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/inbound/search${qs}`, {
    method: 'GET',
  });
}

export function manifestInboundDfeViaServer(
  storeId: string,
  chave: string,
  eventType: 'ciencia' | 'confirmacao' | 'desconhecimento' | 'nao_realizada',
  justification?: string,
): Promise<{ ok: boolean; protocol: string; status: InboundDfeDocument['manifestStatus']; message: string }> {
  return apiFetch(
    `/api/stores/${encodeURIComponent(storeId)}/fiscal/inbound/${encodeURIComponent(chave)}/manifest`,
    { method: 'POST', body: { eventType, justification } },
  );
}

export async function downloadMonthlyFiscalXmlZipBlob(
  storeId: string,
  month: string,
): Promise<{ blob: Blob; filename: string; count: number }> {
  const user = auth.currentUser;
  if (!user) throw new Error('Sessão não autenticada.');
  const token = await user.getIdToken();
  const res = await fetch(
    `/api/stores/${encodeURIComponent(storeId)}/fiscal/documents/monthly-xml?month=${encodeURIComponent(month)}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(errBody.message || 'Falha ao baixar o pacote mensal de XMLs.');
  }
  const blob = await res.blob();
  const count = Number(res.headers.get('X-Fiscal-Xml-Count') || '0');
  return {
    blob,
    filename: `xmls_emitidos_${month.replace(/[^0-9-]/g, '')}.zip`,
    count: Number.isFinite(count) ? count : 0,
  };
}

export interface InboundIntegrationResponse {
  ok: boolean;
  acceptanceMode: InboundAcceptanceMode;
  integratedNotesCount: number;
  skippedAlreadyIntegratedCount: number;
  skippedCnpjMismatchCount: number;
  skippedManualModeCount: number;
  updatedTaxNotesCount: number;
  totalItemsIntegrated: number;
  createdNotifications: StoreNotification[];
  notes: InboundDfeDocument[];
}

export function autoIntegrateInboundDfeViaServer(
  storeId: string,
  payload: {
    lastNsu?: string;
    targetAccessKey?: string;
    reapplyTaxOnly?: boolean;
    triggerSource?: 'auto' | 'manual';
    itemOverrides?: InboundItemTaxOverrideInput[];
  } = {},
): Promise<InboundIntegrationResponse> {
  return apiFetch(
    `/api/stores/${encodeURIComponent(storeId)}/fiscal/inbound/auto-integrate`,
    { method: 'POST', body: payload as unknown as Record<string, unknown> },
  );
}

export function acceptInboundNfeManuallyViaServer(
  storeId: string,
  chave: string,
  itemOverrides?: InboundItemTaxOverrideInput[],
): Promise<InboundIntegrationResponse> {
  return apiFetch(
    `/api/stores/${encodeURIComponent(storeId)}/fiscal/inbound/${encodeURIComponent(chave)}/accept`,
    { method: 'POST', body: (itemOverrides ? { itemOverrides } : {}) as Record<string, unknown> },
  );
}

export function updateStoreTaxAreaRulesViaServer(
  storeId: string,
  payload: {
    taxAreaRules?: Partial<TaxAreaRule>[];
    inboundAcceptanceMode?: InboundAcceptanceMode;
    autoIntegrateInboundNfe?: boolean;
  },
): Promise<{ ok: boolean; config: SanitizedFiscalConfigDTO }> {
  return apiFetch(
    `/api/stores/${encodeURIComponent(storeId)}/fiscal/tax-areas`,
    { method: 'PUT', body: payload as unknown as Record<string, unknown> },
  );
}

export function updateStoreInboundAcceptanceModeViaServer(
  storeId: string,
  mode: InboundAcceptanceMode,
): Promise<{ ok: boolean; mode: InboundAcceptanceMode; config: SanitizedFiscalConfigDTO }> {
  return apiFetch(
    `/api/stores/${encodeURIComponent(storeId)}/fiscal/acceptance-mode`,
    { method: 'PUT', body: { mode } },
  );
}

export function fetchStoreNotificationsViaServer(
  storeId: string,
  limit = 20,
): Promise<{
  ok: boolean;
  notifications: StoreNotification[];
  unreadCount: number;
  inboundAcceptanceMode: InboundAcceptanceMode;
}> {
  return apiFetch(
    `/api/stores/${encodeURIComponent(storeId)}/notifications?limit=${encodeURIComponent(String(limit))}`,
    { method: 'GET' },
  );
}

export function markStoreNotificationReadViaServer(
  storeId: string,
  notificationId: string,
): Promise<{ ok: boolean; notificationId: string }> {
  return apiFetch(
    `/api/stores/${encodeURIComponent(storeId)}/notifications/${encodeURIComponent(notificationId)}/read`,
    { method: 'POST', body: {} },
  );
}

export function markAllStoreNotificationsReadViaServer(
  storeId: string,
): Promise<{ ok: boolean; updatedCount: number }> {
  return apiFetch(
    `/api/stores/${encodeURIComponent(storeId)}/notifications/read-all`,
    { method: 'POST', body: {} },
  );
}

// === FASE 2: API Multi-Provedor de Pagamentos da Loja (15 Agências) ===

export function fetchStorePaymentProviders(storeId: string): Promise<{
  ok: boolean;
  providers: PaymentProviderSpec[];
  config: SanitizedPaymentConfigDTO;
}> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/payments/providers`, {
    method: 'GET',
  });
}

export function saveStorePaymentConfigViaServer(
  storeId: string,
  payload: {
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
  },
): Promise<{ ok: boolean; config: SanitizedPaymentConfigDTO }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/payments/config`, {
    method: 'PUT',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function testStorePaymentConnectionViaServer(storeId: string): Promise<{
  ok: boolean;
  provider: PaymentProviderId;
  environment: 'sandbox' | 'production';
  mode: string;
  message: string;
  latencyMs: number;
}> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/payments/test-connection`, {
    method: 'POST',
  });
}

export function registerPaymentWebhookViaServer(
  storeId: string,
  replace = false,
): Promise<{ ok: boolean; status: 'registered' | 'conflict'; currentUrl?: string }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/payments/webhook/register`, {
    method: 'POST',
    body: { replace },
  });
}

export function createPdvDynamicPixViaServer(
  storeId: string,
  payload: { amountBrl: number; reference: string; customerName?: string; customerDocument?: string },
): Promise<{ ok: boolean; intent: UnifiedCheckoutIntentResponse }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/payments/pdv-pix`, {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export async function fetchPublicCheckoutOptions(
  storeSlugOrId: string,
): Promise<{ ok: boolean; options: StoreCheckoutOptionsDTO }> {
  const res = await fetch(
    `/api/public/stores/${encodeURIComponent(storeSlugOrId)}/checkout-options`,
    { method: 'GET' },
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    options?: StoreCheckoutOptionsDTO;
    message?: string;
  };
  if (!res.ok || !data.ok || !data.options) {
    throw new Error(data.message || 'Não foi possível carregar as formas de pagamento da loja.');
  }
  return { ok: true, options: data.options };
}

export function createDynamicCheckoutIntentViaServer(
  storeSlugOrId: string,
  payload: {
    orderId: string;
    method: PaymentMethodKey;
    installments?: number;
    cardToken?: string;
    payerName?: string;
    payerDocument?: string;
  },
): Promise<{ ok: boolean; intent: UnifiedCheckoutIntentResponse }> {
  return apiFetch(`/api/public/stores/${encodeURIComponent(storeSlugOrId)}/checkout/intents`, {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function pollCheckoutIntentStatusViaServer(
  storeSlugOrId: string,
  intentId: string,
): Promise<{
  ok: boolean;
  intentId: string;
  orderId: string;
  provider: PaymentProviderId;
  status: UnifiedCheckoutIntentResponse['status'];
  orderStatus?: OrderStatus;
}> {
  return apiFetch(
    `/api/public/stores/${encodeURIComponent(storeSlugOrId)}/checkout/intents/${encodeURIComponent(intentId)}/status`,
    { method: 'GET' },
  );
}

export function simulateDynamicCheckoutPaidViaServer(
  storeSlugOrId: string,
  intentId: string,
  orderId: string,
): Promise<{ ok: boolean; orderStatus: OrderStatus }> {
  return apiFetch(
    `/api/public/stores/${encodeURIComponent(storeSlugOrId)}/checkout/intents/${encodeURIComponent(intentId)}/simulate-paid`,
    { method: 'POST', body: { orderId } },
  );
}


