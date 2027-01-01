import {
  AppOperationalError,
  classifyError,
  createCorrelationId,
} from './errorHandling.ts';
import type {
  AddonTerms,
  AddonId,
  BillingCycle,
  BillingInvoice,
  BillingIssue,
  CityServiceRules,
  ContractCompany,
  ContractingChecklistItem,
  ContractingSettings,
  ContractProvider,
  ContractTerms,
  ContractView,
  DeliveryFiscalAddress,
  FeatureKey,
  FinancialEntry,
  OpenCredit,
  FiscalAlerts,
  FiscalAutomationTerm,
  FiscalDocument,
  FiscalDocumentItem,
  FiscalDocumentStatus,
  FiscalEnvironment,
  FiscalIssueTriggers,
  FiscalJobView,
  FiscalReturnSource,
  FiscalSetupStep,
  InboundDfeDocument,
  InboundNotices,
  OrderStatus,
  Organization,
  OrganizationSubscription,
  PlanSituation,
  PaymentMethodKey,
  PaymentProviderId,
  PdvSalePayload,
  PlanId,
  PurchaseAnswer,
  PurchasePreview,
  RecurringSubscription,
  RegisterSession,
  SettlePayment,
  SanitizedFiscalConfigDTO,
  SanitizedPaymentConfigDTO,
  ServiceContract,
  ServiceInvoice,
  StockEntryResult,
  StoreCheckoutOptionsDTO,
  StoreNotification,
  StoreOrder,
  StoreTenant,
  TaxAudit,
  TaxChoice,
  TaxChoiceScope,
  TaxRegime,
  TaxSetupDraft,
  TaxSetupPreview,
  TaxSetupStatus,
  UnifiedCheckoutIntentResponse,
  UsageMeters,
  UserProfile,
  UserRole,
} from '../types/domain.ts';
import { encodeSelection, type PlanQuote, type PlanSelection } from './contracting.ts';
import type { PriceChange } from './pdvCart.ts';
import type { PaymentProviderSpec } from './paymentProvidersCatalog.ts';

/** O preço mudou com o item no cupom: a venda não foi gravada. */
export class PriceChangedError extends AppOperationalError {
  readonly prices: PriceChange[];

  constructor(message: string, correlationId: string, prices: PriceChange[]) {
    super({ message, userMessage: message, category: 'conflict', correlationId, statusCode: 409, code: 'PRICE_CHANGED' });
    this.prices = prices;
  }
}

export class ApiEntitlementError extends AppOperationalError {
  declare readonly code: string;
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
  deliveryFiscalAddress?: DeliveryFiscalAddress;
  customerDocument?: string;
  customerPhone: string;
  paymentMethod: 'pix' | 'cartao' | 'dinheiro' | 'debito' | 'boleto';
  isRecurring: boolean;
  frequencyDays: number;
  idempotencyKey: string;
  /** O total que o cliente viu: o servidor recusa se for outro. */
  expectedTotalBrl: number;
}

export interface ServerOrderResponse {
  idempotentReplay: boolean;
  order: StoreOrder;
  subscriptionId?: string | null;
  correlationId: string;
}

export interface OrgBillingOverviewResponse {
  organization: Organization;
  subscription: PlanSituation;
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
  /** Contratos aceitos pela empresa. Só o administrador da loja recebe. */
  contracts: ServiceContract[];
  isStoreSuspended: boolean;
  /** Motivo escrito por quem suspendeu a loja, com o prazo para corrigir. */
  suspensionReason: string;
  /** Lojas em que a pessoa pode entrar: todas as da empresa para o administrador, só o nome da própria para o resto da equipe. */
  stores: Array<Pick<StoreTenant, 'id' | 'name'> & Partial<StoreTenant>>;
  /** Outras lojas da empresa, para onde o administrador e o gerente transferem estoque. */
  transferTargets: Array<Pick<StoreTenant, 'id' | 'name'>>;
  correlationId: string;
}

/** A emissão espera a SEFAZ; desistir antes faria o operador reenviar uma nota já aceita. */
const FISCAL_TIMEOUT_MS = 45_000;

// A biblioteca do Google só desce quando há uma chamada que precisa da conta: o catálogo do link da loja não espera por ela.
const currentUser = async () => (await import('./firebaseApp.ts')).auth.currentUser;

async function apiFetch<T>(
  url: string,
  options: {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    body?: Record<string, unknown>;
    headers?: Record<string, string>;
    timeoutMs?: number;
  },
): Promise<T> {
  const correlationId = createCorrelationId('cli');
  const user = await currentUser();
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
    prices?: PriceChange[];
  };

  if (!response.ok) {
    const serverCid = data.correlationId || correlationId;
    if (data.error === 'PRICE_CHANGED' && data.prices) throw new PriceChangedError(data.message || '', serverCid, data.prices);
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
      code: data.error,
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
  /** Caixa de onde sai o dinheiro, ao desfazer uma venda do balcão. */
  registerSessionId?: string,
): Promise<{ ok: boolean; status: OrderStatus; fiscalMessage?: string; moneyMessage?: string; correlationId: string }> {
  return apiFetch(`/api/orders/${encodeURIComponent(orderId)}/status`, {
    method: 'POST',
    // Com a emissão automática ligada, a saída do pedido também emite a nota.
    timeoutMs: FISCAL_TIMEOUT_MS,
    body: { storeId, nextStatus, registerSessionId },
  });
}

let startedCatalog: { storeId: string; catalog: ReturnType<typeof requestPublicStoreCatalog> } | null = null;

/** Pede o catálogo antes de a tela da loja terminar de baixar; `fetchPublicStoreCatalog` aproveita a resposta uma vez. */
export function startPublicStoreCatalog(storeId: string): void {
  const catalog = requestPublicStoreCatalog(storeId);
  // A falha aparece na tela da loja, que espera a mesma resposta.
  catalog.catch(() => undefined);
  startedCatalog = { storeId, catalog };
}

/** `fresh` não aproveita a cópia do navegador: quem acabou de comprar, ou viu o preço mudar, precisa do catálogo de agora. */
export function fetchPublicStoreCatalog(storeId: string, fresh = false): ReturnType<typeof requestPublicStoreCatalog> {
  const started = startedCatalog;
  startedCatalog = null;
  return started?.storeId === storeId && !fresh ? started.catalog : requestPublicStoreCatalog(storeId, fresh);
}

async function requestPublicStoreCatalog(storeId: string, fresh = false): Promise<{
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
  // Sem cabeçalho próprio: com ele, o navegador não aproveita o pedido que a página já fez (`server/publicPages.ts`).
  const response = await fetch(`/api/public/stores/${encodeURIComponent(storeId)}/catalog`, {
    signal: AbortSignal.timeout(12_000),
    ...(fresh ? { cache: 'no-cache' as const } : {}),
  });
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
      correlationId: response.headers.get('X-Correlation-Id') || createCorrelationId('pub'),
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

/** Compras recorrentes do próprio cliente na loja virtual. */
export function fetchMyStoreSubscriptions(storeId: string): Promise<{ subscriptions: RecurringSubscription[] }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/my-subscriptions`, { method: 'GET' });
}

export function updateMyStoreSubscription(
  storeId: string,
  subscriptionId: string,
  changes: Partial<Pick<RecurringSubscription, 'status' | 'frequencyDays' | 'nextDeliveryDate'>>,
): Promise<{ ok: boolean }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/my-subscriptions/${encodeURIComponent(subscriptionId)}`, {
    method: 'POST',
    body: changes,
  });
}

/** Com `checkPayment`, o servidor pergunta ao Mercado Pago sobre as cobranças em aberto antes de responder. */
export function fetchOrgBillingOverview(storeId: string, checkPayment = false): Promise<OrgBillingOverviewResponse> {
  return apiFetch(`/api/org/billing?storeId=${encodeURIComponent(storeId)}${checkPayment ? '&check=1' : ''}`, {
    method: 'GET',
    timeoutMs: PAYMENT_TIMEOUT_MS,
  });
}

// ------------------------------------------------------------------ Contratação pelo site

/** Criar a cobrança espera o Mercado Pago. */
const PAYMENT_TIMEOUT_MS = 30_000;

type CheckoutMode = 'mercadopago_live' | 'sandbox_simulation';

/** Aceite como a tela manda: o servidor confere o texto pelo `termHash` e guarda a prova. */
export interface AcceptancePayload {
  termHash: string;
  confirmations: boolean[];
  declaredName: string;
  jobTitle: string;
}

export type ContractCompanyInput = Pick<ContractCompany, 'legalName' | 'storeName' | 'cnpj' | 'cityCode' | 'contactPhone'>;

async function publicGet<T>(url: string): Promise<T> {
  const correlationId = createCorrelationId('pub');
  const res = await fetch(url, { headers: { 'X-Correlation-Id': correlationId }, signal: AbortSignal.timeout(12_000) }).catch((err: unknown) => {
    const { category, userMessage } = classifyError(err);
    throw new AppOperationalError({ message: category, userMessage, category, correlationId });
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
  if (!res.ok) {
    const { category, userMessage } = classifyError(new Error(data.message || `HTTP ${res.status}`), res.status);
    const message = data.message || userMessage;
    throw new AppOperationalError({ message, userMessage: message, category, correlationId, statusCode: res.status, code: data.error });
  }
  return data as T;
}

export function fetchContractingStatus(): Promise<{ isOpen: boolean; provider: ContractProvider | null }> {
  return publicGet('/api/public/contracting');
}

export function fetchPublicTerms(selection: PlanSelection): Promise<{ quote: PlanQuote; terms: ContractTerms }> {
  return publicGet(`/api/public/contract-terms?plan=${encodeURIComponent(encodeSelection(selection))}`);
}

export function createContractViaServer(
  payload: PlanSelection & AcceptancePayload & { company: ContractCompanyInput; payerEmail?: string },
): Promise<{ contractId: string; checkoutUrl?: string; checkoutMode: CheckoutMode }> {
  return apiFetch('/api/contracts', { method: 'POST', timeoutMs: PAYMENT_TIMEOUT_MS, body: { ...payload } });
}

/** Pedido aberto pela conta, para quem fechou a aba e voltou. */
export function fetchOwnContract(): Promise<{ view: ContractView | null }> {
  return apiFetch('/api/contracts/mine', { method: 'GET', timeoutMs: PAYMENT_TIMEOUT_MS });
}

const contractUrl = (contractId: string) => `/api/contracts/${encodeURIComponent(contractId)}`;

export function fetchContract(contractId: string): Promise<{ view: ContractView }> {
  return apiFetch(contractUrl(contractId), { method: 'GET', timeoutMs: PAYMENT_TIMEOUT_MS });
}

export function giveUpContractViaServer(contractId: string): Promise<{ view: ContractView }> {
  return apiFetch(`${contractUrl(contractId)}/cancel`, { method: 'POST', timeoutMs: PAYMENT_TIMEOUT_MS });
}

export function confirmSandboxContractViaServer(contractId: string): Promise<{ view: ContractView }> {
  return apiFetch(`${contractUrl(contractId)}/confirm-sandbox`, { method: 'POST' });
}

export function downloadContractBlob(contractId: string): Promise<Blob> {
  return fetchFileBlob(`${contractUrl(contractId)}/document`, 'Não foi possível baixar a cópia do contrato.');
}

export function downloadAddonOrderBlob(storeId: string, invoiceId: string): Promise<Blob> {
  const query = new URLSearchParams({ storeId }).toString();
  return fetchFileBlob(`/api/billing/addon-orders/${encodeURIComponent(invoiceId)}/document?${query}`, 'Não foi possível baixar a cópia do aceite.');
}

/** Termo que a loja precisa aceitar antes de pagar; nulo quando ela já aceitou este mesmo texto. */
export function fetchStoreTerms(
  storeId: string,
  selection: PlanSelection,
): Promise<{ quote: PlanQuote; terms: ContractTerms | null }> {
  const params = new URLSearchParams({ storeId, plan: encodeSelection(selection) });
  return apiFetch(`/api/billing/terms?${params.toString()}`, { method: 'GET' });
}

export function createSaasCheckoutViaServer(
  payload: {
    storeId: string;
    targetPlanId: PlanId;
    billingCycle: BillingCycle;
    /** E-mail da conta do Mercado Pago, usado só na cobrança automática do plano anual. */
    payerEmail?: string;
    addons: Partial<Record<AddonId, number>>;
  } & Partial<AcceptancePayload>,
): Promise<{ invoice: BillingInvoice; checkoutMode: CheckoutMode; contractId?: string }> {
  return apiFetch('/api/billing/checkout', { method: 'POST', timeoutMs: PAYMENT_TIMEOUT_MS, body: { ...payload } });
}

/** Desistência em 7 dias. O pedido vale na hora, mesmo que a devolução termine depois. */
export function withdrawPurchaseViaServer(storeId: string, invoiceId: string): Promise<{ isRefunded: boolean }> {
  return apiFetch('/api/billing/withdraw', { method: 'POST', timeoutMs: PAYMENT_TIMEOUT_MS, body: { storeId, invoiceId } });
}

/** `renewedUntil` vem quando o Mercado Pago já tinha cobrado a renovação. */
export function stopAutomaticChargeViaServer(
  storeId: string,
  seenPeriodEnd?: string,
): Promise<{ ok: boolean; renewedUntil?: string; isRecurrenceKept?: boolean }> {
  return apiFetch('/api/billing/cancel-recurrence', { method: 'POST', timeoutMs: PAYMENT_TIMEOUT_MS, body: { storeId, seenPeriodEnd } });
}

/** Encerra o plano anual. Com `preview`, só mostra até quando vai o acesso e quanto volta. */
export function endAnnualPlanViaServer(
  storeId: string,
  preview: boolean,
): Promise<{ endRequest: NonNullable<OrganizationSubscription['endRequest']> }> {
  return apiFetch('/api/billing/end-annual', { method: 'POST', timeoutMs: PAYMENT_TIMEOUT_MS, body: { storeId, preview } });
}

export interface ContractingAdminResponse {
  settings: ContractingSettings;
  checklist: ContractingChecklistItem[];
  /** Texto do contrato com o que falta preencher entre colchetes. */
  terms: ContractTerms;
  issues: BillingIssue[];
  /** Endereço de avisos a cadastrar no painel do Mercado Pago. */
  webhookUrl: string;
}

export function fetchContractingAdmin(): Promise<ContractingAdminResponse> {
  return apiFetch('/api/super-admin/contracting', { method: 'GET' });
}

export function saveContractingAdmin(
  settings: ContractingSettings,
): Promise<Pick<ContractingAdminResponse, 'settings' | 'checklist'>> {
  return apiFetch('/api/super-admin/contracting', { method: 'PUT', body: { ...settings } });
}

export function settleBillingIssueViaServer(issueId: string, action: 'refund' | 'resolve'): Promise<{ issues: BillingIssue[] }> {
  return apiFetch(`/api/super-admin/billing-issues/${encodeURIComponent(issueId)}/${action}`, {
    method: 'POST',
    timeoutMs: PAYMENT_TIMEOUT_MS,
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

/** Ligar no meio do período pede duas idas: sem `termHash` volta o resumo; com ele, a cobrança é gerada. */
export function toggleAddonViaServer(
  storeId: string,
  addonId: AddonId,
  delta: number,
  termHash?: string,
): Promise<{
  ok: boolean;
  subscription: OrganizationSubscription;
  terms?: AddonTerms;
  /** Presente quando ligar o adicional gerou uma cobrança; ele só vale depois de paga. */
  invoice?: BillingInvoice;
  checkoutMode?: 'mercadopago_live' | 'sandbox_simulation';
}> {
  return apiFetch('/api/billing/addons', {
    method: 'POST',
    timeoutMs: PAYMENT_TIMEOUT_MS,
    body: { storeId, addonId, delta, termHash },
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
  /** A nota ainda está na fila de envio. */
  fiscalPending?: boolean;
  /** O que o gerente precisa conferir numa venda feita sem internet. */
  saleWarning?: string;
}> {
  return apiFetch('/api/pdv/sync-sale', {
    method: 'POST',
    timeoutMs: FISCAL_TIMEOUT_MS,
    body: payload as unknown as Record<string, unknown>,
  });
}

/** Emite a nota de um pedido; itens, desconto e total são lidos do pedido pelo servidor. */
export function issueFiscalDocViaServer(payload: {
  storeId: string;
  /** Sem modelo, o servidor usa o que já foi pedido para esta venda. */
  model?: '65' | '55';
  orderOrSaleId: string;
  customerName: string;
  customerDocument?: string;
  customerAddress?: DeliveryFiscalAddress;
  paymentMethod: string;
  confirmResend?: boolean;
}): Promise<{ ok: boolean; document: FiscalDocument }> {
  return apiFetch('/api/fiscal/issue', {
    method: 'POST',
    timeoutMs: FISCAL_TIMEOUT_MS,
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

/** Fiado em aberto para dar baixa. O servidor procura e devolve o nome mascarado. */
export function fetchOpenCredit(storeId: string, query = ''): Promise<{ entries: OpenCredit[]; total: number }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/open-credit?q=${encodeURIComponent(query)}`, { method: 'GET' });
}

export function settleFinancialEntryViaServer(
  entryId: string,
  storeId: string,
  payment: SettlePayment,
): Promise<{ ok: boolean; entryId: string; status: 'pago'; /** Outra pessoa já tinha dado baixa. */ alreadyPaid: boolean }> {
  return apiFetch(`/api/financial/entries/${encodeURIComponent(entryId)}/settle`, {
    method: 'POST',
    body: { storeId, ...payment },
  });
}

export function createProBranchStoreViaServer(payload: {
  sourceStoreId: string;
  name: string;
  cityCode: string;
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
  /** Uma por tentativa: o servidor não repete a transferência com a mesma chave. */
  transferKey: string;
}): Promise<{ ok: boolean; transferId: string }> {
  return apiFetch('/api/pro/stock-transfer', {
    method: 'POST',
    body: payload as unknown as Record<string, unknown>,
  });
}

export function fetchProTaxAuditViaServer(storeId: string): Promise<{ ok: boolean } & TaxAudit> {
  return apiFetch(`/api/pro/tax-audit?storeId=${encodeURIComponent(storeId)}`, { method: 'GET' });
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
    emailDelivered?: boolean;
    message?: string;
  };
  if (!res.ok || !data.ok) {
    throw new Error(data.message || 'Não foi possível enviar seu contato agora.');
  }
  return {
    ok: true,
    leadId: data.leadId || '',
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

export interface PlatformSecurity {
  /** O código de verificação é obrigatório para os administradores gerais. */
  isRequired: boolean;
  /** Quem pergunta entrou com o código. */
  hasSecondFactor: boolean;
}

export function fetchPlatformSecurity(): Promise<PlatformSecurity> {
  return apiFetch('/api/super-admin/security', { method: 'GET' });
}

export function savePlatformSecurity(isRequired: boolean): Promise<PlatformSecurity> {
  return apiFetch('/api/super-admin/security', { method: 'PUT', body: { isRequired } });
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

// === Módulo fiscal: SEFAZ e NFS-e nacional ===

export function fetchStoreFiscalConfig(
  storeId: string,
): Promise<{ ok: boolean; config: SanitizedFiscalConfigDTO }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/config`, { method: 'GET' });
}

export function fetchFiscalSetupViaServer(storeId: string): Promise<{ ok: boolean; steps: FiscalSetupStep[] }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/setup`, { method: 'GET' });
}

export interface FiscalConfigPayload {
  environment?: FiscalEnvironment;
  cnpj?: string;
  razaoSocial?: string;
  nomeFantasia?: string;
  stateRegistration?: string;
  municipalRegistration?: string;
  phone?: string;
  address?: Partial<Record<'logradouro' | 'numero' | 'complemento' | 'bairro' | 'cep', string>>;
  uf?: string;
  cityCode?: string;
  taxRegime?: TaxRegime;
  simplesRates?: { ibs: number; cbs: number };
  nfceSerie?: string;
  nfceNextNumber?: number;
  nfeSerie?: string;
  nfeNextNumber?: number;
  emissionPaused?: boolean;
}

export function updateStoreFiscalConfig(
  storeId: string,
  payload: FiscalConfigPayload,
): Promise<{ ok: boolean; config: SanitizedFiscalConfigDTO }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/config`, {
    method: 'PUT',
    body: payload as Record<string, unknown>,
  });
}

export interface CityOption {
  code: string;
  name: string;
}

/** Municípios do estado, com o código IBGE. É tabela pública: não exige sessão. */
export async function fetchCitiesOfUf(uf: string): Promise<CityOption[]> {
  const res = await fetch(`/api/fiscal/municipios?uf=${encodeURIComponent(uf)}`, { signal: AbortSignal.timeout(12_000) });
  const data = (await res.json().catch(() => ({}))) as { cities?: CityOption[]; message?: string };
  if (!res.ok || !data.cities) throw new Error(data.message || 'Não foi possível carregar os municípios.');
  return data.cities;
}

type AutomationKind = 'issue' | 'inbound';

export function fetchFiscalAutomationTerm(
  storeId: string,
  kind: AutomationKind,
  triggers?: FiscalIssueTriggers,
): Promise<{ ok: boolean; term: FiscalAutomationTerm }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/automation/${kind}/term`, {
    method: 'POST',
    body: { triggers },
  });
}

export function setFiscalAutomationViaServer(
  storeId: string,
  kind: AutomationKind,
  payload:
    | { enabled: false }
    | { enabled: true; triggers?: FiscalIssueTriggers; termHash: string; confirmations: boolean[]; declaredName: string },
): Promise<{ ok: boolean; config: SanitizedFiscalConfigDTO }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/automation/${kind}`, { method: 'PUT', body: payload });
}

const taxSetupPath = (storeId: string) => `/api/stores/${encodeURIComponent(storeId)}/fiscal/tax-setup`;

export type TaxDraftRequest = {
  draft: TaxSetupDraft;
  /** Os produtos já cadastrados também passam a seguir a tabela. */
  includeExisting: boolean;
};

export function fetchTaxSetupViaServer(storeId: string): Promise<{ ok: boolean; status: TaxSetupStatus }> {
  return apiFetch(taxSetupPath(storeId), { method: 'GET' });
}

export function previewTaxSetupViaServer(storeId: string, request: TaxDraftRequest): Promise<{ ok: boolean; preview: TaxSetupPreview }> {
  return apiFetch(`${taxSetupPath(storeId)}/preview`, { method: 'POST', body: request });
}

export function confirmTaxSetupViaServer(
  storeId: string,
  request: TaxDraftRequest & { termHash: string; confirmations: boolean[]; declaredName: string },
): Promise<{ ok: boolean; joinedCount: number; resumedCount: number; config: SanitizedFiscalConfigDTO }> {
  // Catálogo grande entra na tabela por partes.
  return apiFetch(taxSetupPath(storeId), { method: 'PUT', timeoutMs: FISCAL_TIMEOUT_MS, body: request });
}

export function setProductTaxesViaServer(
  storeId: string,
  productId: string,
  change: { scope: TaxChoiceScope; choice: TaxChoice; ncm?: string },
): Promise<{ ok: boolean; config: SanitizedFiscalConfigDTO }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/products/${encodeURIComponent(productId)}/taxes`, {
    method: 'PUT',
    body: change,
  });
}

export function fetchFiscalAlertsViaServer(storeId: string): Promise<{ ok: boolean; alerts: FiscalAlerts }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/alerts`, { method: 'GET' });
}

export function fetchFiscalJobsViaServer(storeId: string): Promise<{ ok: boolean; jobs: FiscalJobView[] }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/jobs`, { method: 'GET' });
}

/** Sem `jobId`, tenta todas as notas pendentes que não dependem de correção. */
export function runFiscalJobsViaServer(
  storeId: string,
  job?: { jobId: string; confirmedScope: string },
): Promise<{
  ok: boolean;
  processed?: number;
  authorized?: number;
  /** Quantas ficaram para o próximo clique. */
  remaining?: number;
  result?: { document: FiscalDocument | null; problem: string } | null;
}> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/jobs/run`, {
    method: 'POST',
    timeoutMs: FISCAL_TIMEOUT_MS,
    body: job || {},
  });
}

export function dismissFiscalJobViaServer(storeId: string, jobId: string): Promise<{ ok: boolean }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
}

const servicesUrl = (storeId: string) => `/api/stores/${encodeURIComponent(storeId)}/fiscal/services`;

export function fetchCityServiceRulesViaServer(storeId: string): Promise<{ ok: boolean; rules: CityServiceRules }> {
  return apiFetch(`${servicesUrl(storeId)}/city`, { method: 'GET', timeoutMs: FISCAL_TIMEOUT_MS });
}

export function fetchServiceInvoicesViaServer(storeId: string): Promise<{ ok: boolean; invoices: ServiceInvoice[] }> {
  return apiFetch(servicesUrl(storeId), { method: 'GET' });
}

export function issueServiceInvoiceViaServer(
  storeId: string,
  payload: {
    requestId: string;
    serviceKey: string;
    description: string;
    totalBrl: number;
    customerName: string;
    customerDocument: string;
    customerEmail: string;
  },
): Promise<{ ok: boolean; invoice: ServiceInvoice }> {
  return apiFetch(servicesUrl(storeId), { method: 'POST', timeoutMs: FISCAL_TIMEOUT_MS, body: payload });
}

export function checkServiceInvoiceViaServer(storeId: string, id: string): Promise<{ ok: boolean; invoice: ServiceInvoice }> {
  return apiFetch(`${servicesUrl(storeId)}/${encodeURIComponent(id)}/check`, { method: 'POST', timeoutMs: FISCAL_TIMEOUT_MS });
}

export function cancelServiceInvoiceViaServer(
  storeId: string,
  id: string,
  payload: { reasonCode: number; reason: string },
): Promise<{ ok: boolean; invoice: ServiceInvoice }> {
  return apiFetch(`${servicesUrl(storeId)}/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    timeoutMs: FISCAL_TIMEOUT_MS,
    body: payload,
  });
}

export function downloadServiceInvoiceBlob(storeId: string, id: string, kind: 'xml' | 'pdf'): Promise<Blob> {
  return fetchFileBlob(`${servicesUrl(storeId)}/${encodeURIComponent(id)}/${kind}`, 'Falha ao baixar a nota de serviço.');
}

export function removeFiscalCertificateViaServer(storeId: string): Promise<{ ok: boolean; config: SanitizedFiscalConfigDTO }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/certificate`, { method: 'DELETE' });
}

export function uploadFiscalCertificateViaServer(
  storeId: string,
  payload: { pfxBase64: string; password: string },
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
  environment: FiscalEnvironment;
  uf: string;
  sefazStatus: 'online' | 'unstable' | 'offline' | 'unconfigured';
  cStat: string;
  message: string;
  services: Array<{ label: string; ok: boolean; cStat: string; message: string }>;
  latencyMs: number;
  checkedAt: string;
  mode: 'live' | 'demo';
}> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/test-connection`, {
    method: 'POST',
    timeoutMs: FISCAL_TIMEOUT_MS,
  });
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
    paymentMethod: string;
    totalBrl?: number;
    operationNature?: string;
    isReturn?: boolean;
    referenceAccessKey?: string;
    customerUf?: string;
    customerAddress?: DeliveryFiscalAddress;
    isDelivery?: boolean;
    confirmResend?: boolean;
    items: Array<
      { name: string; ncm: string; cfop: string; unit: string; qty: number; unitPrice: number } & Partial<FiscalDocumentItem>
    >;
  },
): Promise<{ ok: boolean; document: FiscalDocument }> {
  const path = model === '55' ? 'nfe/emit' : 'nfce/emit';
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/${path}`, {
    method: 'POST',
    timeoutMs: FISCAL_TIMEOUT_MS,
    body: payload as unknown as Record<string, unknown>,
  });
}

export function getFiscalReturnSourceViaServer(
  storeId: string,
  idOrKey: string,
): Promise<{ ok: boolean; source: FiscalReturnSource }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/return-source/${encodeURIComponent(idOrKey)}`, {
    method: 'GET',
  });
}

export function searchStoreFiscalDocumentsViaServer(
  storeId: string,
  filters: {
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
    // Com `refresh`, o servidor consulta a SEFAZ antes de responder.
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

/** Encerra a nota que o serviço antigo não respondeu: pela chave do painel dele, ou declarando que ela não existe lá. */
export function settleLegacyNoteViaServer(
  storeId: string,
  id: string,
  answer: { accessKey: string } | { notIssued: true },
): Promise<{ ok: boolean; document: FiscalDocument }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/documents/${encodeURIComponent(id)}/legacy`, {
    method: 'POST',
    body: answer,
    timeoutMs: FISCAL_TIMEOUT_MS,
  });
}

/** Nota como está gravada, sem consultar a SEFAZ. */
export function fetchStoredFiscalDocumentViaServer(
  storeId: string,
  idOrKey: string,
): Promise<{ ok: boolean; document: FiscalDocument }> {
  return apiFetch(
    `/api/stores/${encodeURIComponent(storeId)}/fiscal/documents/${encodeURIComponent(idOrKey)}?refresh=false`,
    { method: 'GET' },
  );
}

async function fetchFileBlob(url: string, fallbackMessage: string): Promise<Blob> {
  const user = await currentUser();
  if (!user) throw new Error('Sessão não autenticada.');
  const token = await user.getIdToken();
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(errBody.message || fallbackMessage);
  }
  return res.blob();
}

export async function downloadFiscalArtifactBlob(
  storeId: string,
  idOrKey: string,
  kind: 'xml' | 'pdf',
): Promise<{ blob: Blob; filename: string }> {
  const blob = await fetchFileBlob(
    `/api/stores/${encodeURIComponent(storeId)}/fiscal/documents/${encodeURIComponent(idOrKey)}/${kind}`,
    `Falha ao baixar ${kind.toUpperCase()} fiscal.`,
  );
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
    { method: 'POST', timeoutMs: FISCAL_TIMEOUT_MS, body: { reason } },
  );
}

export function sendStoreFiscalCceViaServer(
  storeId: string,
  idOrKey: string,
  text: string,
): Promise<{ ok: boolean; seq: number; protocol: string; message: string }> {
  return apiFetch(
    `/api/stores/${encodeURIComponent(storeId)}/fiscal/nfe/${encodeURIComponent(idOrKey)}/cce`,
    { method: 'POST', timeoutMs: FISCAL_TIMEOUT_MS, body: { text } },
  );
}

export function inutilizeStoreFiscalRangeViaServer(
  storeId: string,
  payload: { model: '55' | '65'; serie: string; startNumber: number; endNumber: number; reason: string },
): Promise<{ ok: boolean; protocol: string; message: string }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/inutilize`, {
    method: 'POST',
    timeoutMs: FISCAL_TIMEOUT_MS,
    body: payload as unknown as Record<string, unknown>,
  });
}

export function searchInboundDfeViaServer(
  storeId: string,
): Promise<{ ok: boolean; documents: InboundDfeDocument[]; nextSearchAt?: string }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/inbound/search`, {
    method: 'GET',
    timeoutMs: FISCAL_TIMEOUT_MS,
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
    { method: 'POST', timeoutMs: FISCAL_TIMEOUT_MS, body: { eventType, justification } },
  );
}

const noticesPath = (storeId: string) => `/api/stores/${encodeURIComponent(storeId)}/fiscal/inbound/notices`;
const pushPath = (storeId: string) => `/api/stores/${encodeURIComponent(storeId)}/push`;

export function fetchInboundNoticesViaServer(storeId: string): Promise<{ ok: boolean; notices: InboundNotices }> {
  return apiFetch(noticesPath(storeId), { method: 'GET' });
}

export function confirmInboundNoticesViaServer(
  storeId: string,
  kind: 'acknowledged' | 'review',
  ids: string[],
): Promise<{ ok: boolean; confirmed: number }> {
  return apiFetch(`${noticesPath(storeId)}/confirm`, { method: 'POST', body: { kind, ids } });
}

const teamPath = (storeId: string) => `/api/stores/${encodeURIComponent(storeId)}/team`;

export function inviteMemberViaServer(storeId: string, invite: { email: string; role: UserRole }): Promise<{ ok: boolean; inviteId: string }> {
  return apiFetch(`${teamPath(storeId)}/invites`, { method: 'POST', body: invite });
}

export function setInviteViaServer(storeId: string, inviteId: string, active: boolean): Promise<{ ok: boolean }> {
  return apiFetch(`${teamPath(storeId)}/invites/${encodeURIComponent(inviteId)}`, { method: 'PUT', body: { active } });
}

export function updateMemberViaServer(storeId: string, uid: string, patch: { role?: UserRole; active?: boolean }): Promise<{ ok: boolean }> {
  return apiFetch(`${teamPath(storeId)}/members/${encodeURIComponent(uid)}`, { method: 'PUT', body: patch });
}

/** Dá o acesso do convite à conta que entrou. */
export function acceptInviteViaServer(inviteId: string): Promise<{ ok: boolean; profile: UserProfile }> {
  return apiFetch('/api/team/accept-invite', { method: 'POST', body: { inviteId } });
}

const notificationsPath = (storeId: string) => `/api/stores/${encodeURIComponent(storeId)}/notifications`;

/** Compras que entraram no estoque e se a rotina que as lança sozinha está ligada. */
export function fetchStoreNotificationsViaServer(
  storeId: string,
  limit: number,
): Promise<{
  ok: boolean;
  notifications: StoreNotification[];
  unreadCount: number;
  automation: SanitizedFiscalConfigDTO['automation']['inbound'];
}> {
  return apiFetch(`${notificationsPath(storeId)}?limit=${limit}`, { method: 'GET' });
}

export function markStoreNotificationReadViaServer(storeId: string, notificationId: string): Promise<{ ok: boolean }> {
  return apiFetch(`${notificationsPath(storeId)}/${encodeURIComponent(notificationId)}/read`, { method: 'POST', body: {} });
}

export function markAllStoreNotificationsReadViaServer(storeId: string): Promise<{ ok: boolean; updatedCount: number }> {
  return apiFetch(`${notificationsPath(storeId)}/read-all`, { method: 'POST', body: {} });
}

export function fetchPushStatusViaServer(storeId: string, device: string): Promise<{ ok: boolean; publicKey: string; isActive: boolean }> {
  return apiFetch(`${pushPath(storeId)}?device=${encodeURIComponent(device)}`, { method: 'GET' });
}

export function savePushDeviceViaServer(storeId: string, subscription: PushSubscriptionJSON): Promise<{ ok: boolean }> {
  return apiFetch(pushPath(storeId), { method: 'POST', body: { subscription } });
}

export function removePushDeviceViaServer(storeId: string, endpoint: string): Promise<{ ok: boolean }> {
  return apiFetch(pushPath(storeId), { method: 'DELETE', body: { endpoint } });
}

/** Desliga o aparelho em todas as lojas da pessoa. */
export function forgetPushDeviceViaServer(endpoint: string): Promise<{ ok: boolean }> {
  return apiFetch('/api/push/device', { method: 'DELETE', body: { endpoint }, timeoutMs: 5_000 });
}

export function sendTestPushViaServer(storeId: string): Promise<{ ok: boolean; sent: number; failed: number }> {
  return apiFetch(`${pushPath(storeId)}/test`, { method: 'POST', body: {} });
}

export async function downloadMonthlyFiscalXmlZipBlob(
  storeId: string,
  month: string,
): Promise<{ blob: Blob; filename: string; count: number }> {
  const user = await currentUser();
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

export function autoIntegrateInboundDfeViaServer(
  storeId: string,
): Promise<{ ok: boolean } & StockEntryResult> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/fiscal/inbound/auto-integrate`, { method: 'POST', timeoutMs: FISCAL_TIMEOUT_MS, body: {} });
}

/** A nota que chegou da SEFAZ, pela chave, ou o arquivo XML do fornecedor. */
export type PurchaseSource = { accessKey: string } | { xml: string };

const purchasesPath = (storeId: string) => `/api/stores/${encodeURIComponent(storeId)}/stock/purchases`;

export function previewPurchaseViaServer(storeId: string, source: PurchaseSource): Promise<{ ok: boolean; purchase: PurchasePreview }> {
  return apiFetch(`${purchasesPath(storeId)}/preview`, { method: 'POST', body: source });
}

export function enterPurchaseViaServer(
  storeId: string,
  source: PurchaseSource,
  answers: PurchaseAnswer[],
  confirmed: boolean,
): Promise<{ ok: boolean; itemsCount: number; toCheck: string[] }> {
  return apiFetch(purchasesPath(storeId), { method: 'POST', timeoutMs: FISCAL_TIMEOUT_MS, body: { ...source, answers, confirmed } });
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
  replace: boolean,
): Promise<{ ok: boolean; status: 'registered' | 'conflict'; currentUrl?: string }> {
  return apiFetch(`/api/stores/${encodeURIComponent(storeId)}/payments/webhook`, { method: 'POST', body: { replace } });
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


