export type UserRole =
  | 'super_admin'
  | 'admin'
  | 'manager'
  | 'cashier'
  | 'stockist'
  | 'customer';

export type StoreStatus = 'active' | 'trial' | 'suspended';

export type PlanId = 'starter' | 'essential' | 'pro';
export type StorePlan = PlanId;

export type BillingCycle = 'monthly' | 'annual';

export type SubscriptionBillingStatus =
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'canceled'
  | 'expired';

export type AddonId =
  | 'addon_fiscal'
  | 'addon_extra_register'
  | 'addon_extra_store';

export type TaxRegime = 'simples_nacional' | 'mei' | 'regime_regular';

export const TAX_REGIME_LABELS: Record<TaxRegime, string> = {
  simples_nacional: 'Simples Nacional',
  mei: 'MEI (Microempreendedor Individual)',
  regime_regular: 'Regime Regular (Lucro Presumido / Real)',
};

export type RestrictionType =
  | 'livre'
  | 'prescricao_veterinaria'
  | 'controle_especial'
  | 'agrotoxico'
  | 'somente_retirada';

export type PersonType = 'PF' | 'PJ' | 'PRODUTOR_RURAL';

export type AnimalSize = 'pequeno' | 'medio' | 'grande' | 'gigante';

export type BatchStatus = 'ativo' | 'esgotado' | 'vencido';

export type MovementType =
  | 'entrada_xml'
  | 'entrada_manual'
  | 'conversao_granel_saida'
  | 'conversao_granel_entrada'
  | 'ajuste_inventario'
  | 'perda_vencimento'
  | 'venda_pdv'
  | 'estorno_cancelamento'
  | 'transferencia_saida'
  | 'transferencia_entrada';

export const DEMO_STORE_ID = 'demo_campopet';
export const DEMO_ORG_ID = 'org_demo_campopet';
export const ALL_STORES_ID = 'ALL_STORES';

export type FeatureKey =
  | 'pdv_offline'
  | 'bulk_fractioning'
  | 'fefo_batches'
  | 'customers_pets'
  | 'register_cash_control'
  | 'basic_reports'
  | 'rbac_granular'
  | 'fiscal_nfce_nfe'
  | 'supplier_xml_auto_import'
  | 'peripherals_scale_thermal'
  | 'crediario_caderneta'
  | 'financial_module'
  | 'predictive_repurchase'
  | 'multi_store'
  | 'tax_audit_intelligence'
  | 'advanced_reports'
  | 'api_webhooks'
  | 'priority_support';

export type QuotaKey =
  | 'activeRegisters'
  | 'activeUsers'
  | 'activeStores'
  | 'fiscalDocuments';

export interface PlanDefinition {
  id: PlanId;
  name: string;
  tagline: string;
  badge?: string;
  monthlyPriceBrl: number;
  annualMonthlyPriceBrl: number;
  annualTotalBrl: number;
  annualDiscountPercent: number;
  limits: {
    maxRegisters: number; // -1 = ilimitado
    maxUsers: number; // -1 = ilimitado
    maxStores: number; // -1 = ilimitado
    fiscalMonthlyQuota: number;
  };
  features: FeatureKey[];
  highlights: string[];
}

export interface AddonDefinition {
  id: AddonId;
  name: string;
  description: string;
  monthlyPriceBrl: number;
  eligiblePlans: PlanId[];
  unlocksFeatures?: FeatureKey[];
  addsQuota?: Partial<Record<QuotaKey, number>>;
  repeatable: boolean;
}

export interface Organization {
  id: string;
  name: string;
  slug: string;
  ownerUid: string;
  ownerName: string;
  ownerEmail: string;
  primaryCnpj: string;
  isDemo?: boolean;
  pricingMode?: 'centralized' | 'per_store';
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface SubscriptionEndRequest {
  requestedAt: string;
  accessUntil: string;
  monthsToRefund: number;
  amountBrl: number;
  endsAt?: string;
  refundableMonths?: number;
  refundBrl?: number;
  remainingMonths?: number;
  status?: string;
}

export interface OrganizationSubscription {
  id: string;
  organizationId: string;
  planId: PlanId;
  effectivePlanId: PlanId;
  billingCycle: BillingCycle;
  status: SubscriptionBillingStatus;
  trialStartsAt: string;
  trialEndsAt: string;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  paymentProvider?: 'mercadopago';
  mpPreapprovalId?: string;
  mpLastPaymentId?: string;
  /** Situação da recorrência no cartão quando o Mercado Pago avisa que ela parou. */
  recurrenceStatus?: 'paused' | 'cancelled';
  /** Recorrências de planos anteriores que ainda precisam ser canceladas no Mercado Pago. */
  preapprovalsToCancel?: string[];
  /** Há um novo valor de recorrência pendente de envio ao Mercado Pago. */
  recurringAmountPending?: boolean;
  /** O plano para de funcionar após o vencimento e a tolerância. Gravado quando um pagamento real é confirmado. */
  expirationEnforced?: boolean;
  addons: Partial<Record<AddonId, number>>;
  addonsBrl?: Partial<Record<AddonId, number>>;
  addonDays?: number;
  carriedDays?: number;
  contractId?: string;
  chainId?: string;
  endedReason?: 'withdrawal' | 'refunded' | 'charged_back' | 'expired';
  endRequest?: SubscriptionEndRequest;
  replaced?: Omit<OrganizationSubscription, 'replaced'>;
  monthlyRecurringBrl: number;
  updatedAt?: unknown;
}

export interface UsageMeters {
  id: string;
  organizationId: string;
  periodKey: string; // YYYY-MM
  fiscalDocumentsCount: number;
  activeRegistersCount: number;
  activeUsersCount: number;
  activeStoresCount: number;
  whatsappMessagesCount: number;
  updatedAt?: unknown;
}

export interface BillingPaymentAttempt {
  status?: string;
  method?: string;
  statusDetail?: string;
  at?: string;
}

export interface BillingInvoice {
  id: string;
  organizationId: string;
  planId: PlanId;
  billingCycle: BillingCycle;
  description: string;
  amountBrl: number;
  addons?: Partial<Record<AddonId, number>>;
  addonsBrl?: Partial<Record<AddonId, number>>;
  convertedAddons?: Partial<Record<AddonId, number>>;
  /** refund_required: o Mercado Pago cobrou uma recorrência que já tinha sido trocada por outro plano. */
  status: 'pending' | 'paid' | 'failed' | 'canceled' | 'refund_required' | 'refunded' | 'charged_back';
  /** 'addon' cobra só um adicional pelo restante do período; o plano e o vencimento não mudam. */
  kind?: 'plan' | 'addon';
  /** Cobranças do Mercado Pago já contabilizadas nesta fatura. */
  chargeIds?: string[];
  paidBy?: string[];
  paymentMethod: 'pix' | 'cartao_recorrente' | 'checkout_pro';
  contractId?: string;
  chainId?: string;
  reference?: string;
  mpPaymentId?: string;
  mpPreferenceId?: string;
  mpPreapprovalId?: string;
  qrCode?: string;
  qrCodeBase64?: string;
  checkoutUrl?: string;
  checkoutExpiresAt?: string;
  lastAttempt?: BillingPaymentAttempt;
  refunds?: Record<string, number>;
  withdrawal?: { requestedAt: string; uid: string; name: string };
  withdrawUntil?: string;
  isUndone?: boolean;
  issuedAt: string;
  paidAt?: string;
  paidAtMs?: number;
}

export interface BillingIssue {
  id: string;
  kind: 'refund_due' | 'annual_end' | 'dispute' | 'unknown_payment' | 'amount_mismatch' | 'signup_review';
  organizationId?: string;
  invoiceId?: string;
  chargeId?: string;
  amountBrl?: number;
  detail: string;
  reason?: string;
  refundParts?: Array<{ paymentId: string; amountBrl: number; returnedBefore: number }>;
  refusedRefunds?: number;
  createdAt: string;
  resolvedAt?: string;
}

export interface ContractProvider {
  legalName: string;
  document: string;
  address: string;
  contactEmail: string;
  contactPhone: string;
  privacyContact: string;
  forum: string;
}

export interface ContractingSettings {
  provider: ContractProvider;
  isEnabled: boolean;
  hasReadTerms: boolean;
  hasDataAddendum: boolean;
  isSameCompany: boolean;
}

export interface ContractingChecklistItem {
  label: string;
  isOk: boolean;
  hint: string;
}

export interface ContractTerms {
  version: string;
  hash: string;
  text: string;
  annex: string;
  confirmations: string[];
}

export interface ContractCompany {
  legalName: string;
  storeName: string;
  cnpj: string;
  uf: string;
  cityCode: string;
  cityUf: string;
  contactPhone: string;
  ownerName: string;
  ownerEmail: string;
}

export type ContractClosedReason =
  | 'expired'
  | 'gave_up'
  | 'replaced'
  | 'cnpj_in_use'
  | 'withdrawal'
  | 'refunded'
  | 'charged_back';

export interface ServiceContract {
  id: string;
  kind: 'new_store' | 'plan_change';
  status: 'awaiting_payment' | 'active' | 'replaced' | 'canceled';
  uid: string;
  organizationId: string;
  storeId: string;
  planId: PlanId;
  billingCycle: BillingCycle;
  addons: Partial<Record<AddonId, number>>;
  monthlyBrl: number;
  chargeBrl: number;
  company: ContractCompany;
  invoiceId: string;
  termVersion: string;
  termHash: string;
  acceptedAt: string;
  closedReason?: ContractClosedReason;
  closedAt?: string;
}

export interface ContractAcceptance extends Omit<ServiceContract, 'id' | 'kind' | 'status'> {
  contractId: string;
  termText: string;
  annexText: string;
  confirmations: string[];
  paymentMethod: BillingInvoice['paymentMethod'];
  declaredName: string;
  jobTitle: string;
  email: string;
  emailVerified: boolean;
  ip: string;
  port: string;
  userAgent: string;
  correlationId: string;
  previousContractId: string;
}

export interface ContractView {
  contract: ServiceContract;
  payment: {
    status: BillingInvoice['status'];
    amountBrl: number;
    checkoutUrl?: string;
    checkoutExpiresAt?: string;
    lastAttempt?: BillingPaymentAttempt;
    isSimulated: boolean;
  };
  hasPendingInvite: boolean;
}

export interface OrganizationApiKey {
  id: string;
  organizationId: string;
  label: string;
  prefix: string;
  scopes: string[];
  webhookUrl: string;
  active: boolean;
  createdByUid: string;
  createdAt?: unknown;
}

export interface StoreTenant {
  id: string;
  organizationId?: string;
  name: string;
  cityUf: string;
  status: StoreStatus;
  plan: StorePlan;
  ownerName: string;
  ownerEmail: string;
  contactPhone: string;
  maxUsers: number;
  cnpj?: string;
  stateRegistration?: string;
  taxRegime?: TaxRegime;
  hasA1Certificate?: boolean;
  a1CertSubject?: string;
  a1CertExpiresAt?: string;
  notaasCompanyId?: string;
  nfceSerie?: string;
  nfceNextNumber?: number;
  nfeSerie?: string;
  nfeNextNumber?: number;
  isDemo?: boolean;
  createdByUid: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface StoreInvite {
  id: string;
  email: string;
  organizationId?: string;
  storeId: string;
  storeName: string;
  role: 'admin' | 'manager' | 'cashier' | 'stockist' | 'customer';
  active: boolean;
  createdByUid: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface UserProfile {
  id: string;
  uid: string;
  email: string;
  displayName: string;
  role: UserRole;
  organizationId?: string;
  storeId: string;
  inviteId: string;
  active: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface StoreMember {
  id: string;
  uid: string;
  organizationId: string;
  storeId: string;
  displayName: string;
  email: string;
  role: 'admin' | 'manager' | 'cashier' | 'stockist';
  permissions: {
    pos: boolean;
    stock: boolean;
    fiscal: boolean;
    financial: boolean;
    settings: boolean;
  };
  active: boolean;
  updatedAt?: unknown;
}

export interface StoreMainSettings {
  storeName: string;
  cityUf: string;
  cnpj: string;
  stateRegistration: string;
  taxRegime: TaxRegime;
  inactivityActiveDays: number;
  inactivityAttentionDays: number;
  inactivityInactiveDays: number;
  feedAlertDaysBefore: number;
  marketingCooldownDays: number;
  ibsCbsRegularStart: string;
  ibsCbsSimplesStart: string;
  ibsRatePercent: number;
  cbsRatePercent: number;
  updatedByUid: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type FiscalProviderKey = 'notaas' | 'nnotas' | 'sefaz';
export type FiscalEnvironment = 'homologacao' | 'producao';

export interface IntegrationSettings {
  fiscalProvider: 'none' | 'notaas' | 'nnotas';
  fiscalEnvironment: 'simulator' | 'homologation' | 'production';
  fiscalTokenHint: string;
  nfceSerie: string;
  nfceNextNumber: number;
  nfeSerie?: string;
  nfeNextNumber?: number;
  cscId?: string;
  whatsappEnvironment: 'simulator' | 'production';
  whatsappPhoneId: string;
  whatsappWabaId: string;
  whatsappMonthlyLimitBrl: number;
  mpConnected?: boolean;
  mpEnvironment?: 'sandbox' | 'production';
  mpPublicKey?: string;
  mpMaskedAccessToken?: string;
  updatedByUid: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface RegisterCashMovement {
  id: string;
  type: 'abertura' | 'sangria' | 'suprimento' | 'venda' | 'fechamento';
  amountBrl: number;
  paymentMethod?: 'dinheiro' | 'pix' | 'debito' | 'credito' | 'crediario';
  note: string;
  actorUid: string;
  actorName: string;
  createdAtIso: string;
}

export interface RegisterSession {
  id: string;
  organizationId: string;
  storeId: string;
  registerName: string;
  operatorUid: string;
  operatorName: string;
  status: 'open' | 'closed';
  openingFloatBrl: number;
  expectedCashBrl: number;
  closingCountedBrl?: number;
  differenceBrl?: number;
  totalSalesBrl: number;
  salesCount: number;
  movements: RegisterCashMovement[];
  openedAt: string;
  closedAt?: string;
  updatedAt?: unknown;
}

export type FiscalDocumentStatus =
  | 'pending_contingency'
  | 'processing'
  | 'authorized'
  | 'canceled'
  | 'rejected'
  | 'inutilized';

export interface FiscalDocumentItem {
  /** Posição do item na nota (nItem). */
  itemNumber: number;
  /** Na devolução: posição do item na nota original. */
  originalItemNumber?: number;
  productId?: string;
  variantId?: string;
  name: string;
  ncm: string;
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
}

/** Nota que pode ser devolvida, com o saldo de cada item. */
export interface FiscalReturnSource {
  /** `sale`: venda da loja, devolvida pelo cliente. `purchase`: compra, devolvida ao fornecedor. */
  kind: 'sale' | 'purchase';
  accessKey: string;
  number: string;
  partyName: string;
  partyDocument: string;
  partyStateRegistration: string;
  partyAddress: { logradouro: string; numero: string; bairro: string; codigoMunicipio: string; cidade: string; uf: string; cep: string } | null;
  items: Array<FiscalDocumentItem & { availableQty: number }>;
}

export interface FiscalDocument {
  id: string;
  organizationId: string;
  storeId: string;
  model: '65' | '55'; // 65 = NFC-e, 55 = NF-e
  serie: string;
  number: number;
  accessKey: string;
  protocol: string;
  status: FiscalDocumentStatus;
  environment: 'homologation' | 'production' | 'simulator';
  provider: FiscalProviderKey;
  externalId: string;
  externalRef?: string;
  orderOrSaleId: string;
  customerName: string;
  customerDocument: string;
  totalBrl: number;
  xmlContent: string;
  danfeSummary: string;
  sefazCode?: string;
  sefazMessage?: string;
  friendlyError?: string;
  contingency?: number;
  cceHistory?: Array<{ seq: number; text: string; protocol: string; createdAt: string }>;
  cancellationReason?: string;
  cancellationProtocol?: string;
  /** Cancelamento enviado ao provedor, ainda sem resposta da SEFAZ. */
  cancellationRequestedAt?: string;
  lastCancellationError?: string;
  lastCancellationCode?: string;
  discountBrl?: number;
  freightBrl?: number;
  additionsBrl?: number;
  /** Itens como foram enviados; servem de base para a devolução. */
  items?: FiscalDocumentItem[];
  isReturn?: boolean;
  referenceAccessKey?: string;
  attemptsHistory?: Array<{
    attempt: number;
    number: number;
    status: FiscalDocumentStatus;
    sefazCode?: string;
    sefazMessage?: string;
    at: string;
  }>;
  issuedAt: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type TaxAreaKey =
  | 'racao_nutricao'
  | 'farmacia_veterinaria'
  | 'agropecuaria_defensivos'
  | 'higiene_acessorios'
  | 'sementes_insumos'
  | 'geral';

export interface TaxAreaRule {
  area: TaxAreaKey;
  label: string;
  icmsPercent: number;
  pisPercent: number;
  cofinsPercent: number;
  ibsPercent: number;
  cbsPercent: number;
  cfopEntradaInterna: string;
  cfopEntradaInterestadual: string;
  csosnPadrao: string;
  monofasicoPisCofins: boolean;
  icmsSt: boolean;
}

export interface InboundItemTaxAdjustment {
  itemNumber: number;
  productName: string;
  ncm: string;
  gtin: string;
  taxArea: TaxAreaKey;
  taxAreaLabel: string;
  emitterUf: string;
  storeUf: string;
  interstate: boolean;
  cfop: string;
  csosn: string;
  icmsPercent: number;
  pisPercent: number;
  cofinsPercent: number;
  ibsPercent: number;
  cbsPercent: number;
  monofasicoPisCofins: boolean;
  adjustmentNote: string;
}

export type InboundAcceptanceMode = 'MANUAL' | 'AUTO';

export type StoreNotificationType =
  | 'inbound_nfe_auto_accepted'
  | 'inbound_nfe_manual_accepted';

export interface StoreNotification {
  id: string;
  storeId: string;
  type: StoreNotificationType;
  title: string;
  message: string;
  acceptanceMode: InboundAcceptanceMode;
  nfeAccessKey: string;
  nfeNumber: string;
  nfeSerie: string;
  supplierName: string;
  totalBrl: number;
  itemsIntegratedCount: number;
  batchesCreatedCount: number;
  read: boolean;
  readAt?: string;
  readByUid?: string;
  createdAtIso: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface FiscalIssueTriggers {
  counter: boolean;
  delivery: boolean;
  pickup: boolean;
}

export interface FiscalAutomationEntry {
  enabled: boolean;
  consentId?: string;
  scope?: string;
  acceptedByName?: string;
  acceptedAt?: string;
  suspendedReason?: string;
}

export interface FiscalAutomationSettings {
  issue?: FiscalAutomationEntry & { triggers?: FiscalIssueTriggers };
  inbound?: FiscalAutomationEntry;
}

export interface FiscalAutomationTerm {
  kind: 'issue' | 'inbound';
  version: string;
  paragraphs: string[];
  confirmations: string[];
  hash: string;
  text: string;
}

export interface FiscalAlerts {
  needsAction: number;
  waiting: number;
  automationSuspended: string;
  emissionPaused: boolean;
}

export type FiscalJobStatus = 'waiting' | 'running' | 'needs_action';
export type FiscalJobTrigger = 'counter' | 'delivery' | 'pickup' | 'manual';

export interface FiscalJobView {
  id: string;
  orderId: string;
  orderNumber: string;
  kind: 'issue' | 'cancel_note';
  trigger: FiscalJobTrigger;
  model: '55' | '65';
  status: FiscalJobStatus;
  attempts: number;
  nextAttemptAt: string;
  lastError: string;
  lastErrorCode: string;
  askedScope: string;
  fiscalDocId: string;
  createdAt: string;
}

export type ServiceInvoiceStatus = 'processing' | 'authorized' | 'rejected' | 'canceled';

export interface ServiceInvoice {
  id: string;
  status: ServiceInvoiceStatus;
  environment: 'simulator' | 'homologation' | 'production';
  serie: string;
  number: number;
  dpsId: string;
  accessKey: string;
  serviceKey: string;
  serviceName: string;
  serviceCode: string;
  description: string;
  customerName: string;
  customerDocument: string;
  cityCode: string;
  cityUf: string;
  totalBrl: number;
  message: string;
  errorCode: string;
  issuedAt: string;
  canceledAt?: string;
}

export interface CityServiceRules {
  cityUf: string;
  blockedReason: string;
  services: Array<{ key: string; issRate: number | null }>;
}

export interface SanitizedFiscalConfigDTO {
  storeId: string;
  provider?: FiscalProviderKey;
  environment: FiscalEnvironment;
  companyId?: string;
  cnpjMasked: string;
  hasCnpj: boolean;
  razaoSocial: string;
  nomeFantasia: string;
  stateRegistration: string;
  municipalRegistration: string;
  phone: string;
  address: {
    logradouro: string;
    numero: string;
    complemento: string;
    bairro: string;
    cep: string;
  };
  uf: string;
  cityCode: string;
  cityName: string;
  cityUf: string;
  taxRegime: TaxRegime;
  crt: '1' | '3' | '4';
  simplesRates?: { ibs: number; cbs: number };
  nfceSerie: string;
  nfceNextNumber: number;
  nfeSerie: string;
  nfeNextNumber: number;
  cscId?: string;
  hasCscToken?: boolean;
  cscTokenMasked?: string;
  hasApiKey?: boolean;
  apiKeyMasked?: string;
  hasApiSecret?: boolean;
  apiSecretMasked?: string;
  certificate: {
    installed: boolean;
    subject: string;
    cnpjMasked?: string;
    validUntil: string;
    thumbprint: string;
    status: 'missing' | 'valid' | 'expiring_soon' | 'expired' | 'unreadable';
  };
  missingFields: string[];
  sefazHosts?: { nfce: string; nfe: string } | null;
  supportsInutilization?: boolean;
  emissionPaused?: boolean;
  automation: {
    issue: {
      enabled: boolean;
      suspendedReason: string;
      triggers: FiscalIssueTriggers;
      acceptedByName: string;
      acceptedAt: string;
    };
    inbound: {
      enabled: boolean;
      suspendedReason: string;
      acceptedByName: string;
      acceptedAt: string;
    };
  };
  inboundAcceptanceMode?: InboundAcceptanceMode;
  autoIntegrateInboundNfe?: boolean;
  taxAreaRules?: TaxAreaRule[];
  isDemo: boolean;
  webhookUrl?: string;
  updatedAt?: string;
}

export interface InboundDfeDocument {
  id: string;
  accessKey: string;
  nsu: string;
  issuerName: string;
  issuerCnpjMasked: string;
  destinationCnpj?: string;
  number: string;
  serie: string;
  issuedAt: string;
  totalBrl: number;
  manifestStatus: 'pendente' | 'ciencia' | 'confirmacao' | 'desconhecimento' | 'nao_realizada';
  xmlAvailable: boolean;
  xmlContent?: string;
  importedToStock?: boolean;
  integratedItemsCount?: number;
  autoIntegratedAt?: string;
  acceptanceModeApplied?: InboundAcceptanceMode;
  acceptedAt?: string;
  acceptedByUid?: string;
  taxAdjustments?: InboundItemTaxAdjustment[];
  captureScope?: string;
  canceledBySupplier?: boolean;
  acknowledgeProblem?: string;
  acknowledgeBy?: string;
  answerBy?: string;
  answerReminderAt?: string;
  noticePending?: boolean;
  stockReview?: boolean;
  provider: FiscalProviderKey;
}

export interface InboundNotice {
  id: string;
  accessKey: string;
  issuerName: string;
  issuerCnpjMasked: string;
  number: string;
  issuedAt: string;
  totalBrl: number;
  acknowledgeBy: string;
  answerBy: string;
  importedToStock: boolean;
}

export interface InboundNotices {
  awaiting: InboundNotice[];
  acknowledged: InboundNotice[];
  unanswered: InboundNotice[];
  review: InboundNotice[];
  problem: string;
  isAutomatic: boolean;
  isTest: boolean;
}

export type PaymentProviderId =
  | 'stone'
  | 'infinitepay'
  | 'pagbank'
  | 'mercadopago'
  | 'asaas'
  | 'efi'
  | 'banco_inter'
  | 'c6_bank'
  | 'sicoob'
  | 'sicredi'
  | 'banco_do_brasil'
  | 'itau'
  | 'bradesco'
  | 'santander'
  | 'custom_pix_manual';

export type PaymentProviderCategory = 'gateway' | 'acquirer' | 'bank' | 'manual';

export type PaymentMethodKey =
  | 'pix'
  | 'credit_card'
  | 'debit_card'
  | 'boleto'
  | 'pay_on_delivery';

export type PaymentCheckoutMode = 'transparent' | 'redirect' | 'hybrid' | 'manual';

export interface SanitizedPaymentConfigDTO {
  storeId: string;
  activeProvider: PaymentProviderId;
  environment: 'sandbox' | 'production';
  enabledMethods: PaymentMethodKey[];
  /** Subconjunto de `enabledMethods` que a loja consegue cobrar com a configuração atual. */
  usableMethods: PaymentMethodKey[];
  integrationNotice?: string;
  maxInstallments: number;
  pixDiscountPercent: number;
  recurringDiscountPercent: number;
  pixExpirationMinutes: number;
  boletoDaysToExpire: number;
  allowPayOnDelivery: boolean;
  publicKey: string;
  pixKey: string;
  pixBeneficiaryName: string;
  pixCity: string;
  accountMetadata: Record<string, string>;
  configuredSecrets: Record<string, { configured: boolean; masked: string }>;
  connected: boolean;
  lastTestedAt?: string;
  lastTestStatus?: 'ok' | 'error';
  lastTestMessage?: string;
  webhookUrl: string;
  isDemo: boolean;
}

export interface StoreCheckoutOptionsDTO {
  storeId: string;
  storeName: string;
  activeProvider: PaymentProviderId;
  providerName: string;
  checkoutMode: PaymentCheckoutMode;
  environment: 'sandbox' | 'production';
  enabledMethods: PaymentMethodKey[];
  /** Métodos em que a agência exige CPF/CNPJ de quem paga. */
  methodsRequiringDocument?: PaymentMethodKey[];
  maxInstallments: number;
  pixDiscountPercent: number;
  recurringDiscountPercent: number;
  pixExpirationMinutes: number;
  boletoDaysToExpire: number;
  allowPayOnDelivery: boolean;
  publicKey?: string;
  isDemo: boolean;
}

export interface UnifiedCheckoutIntentResponse {
  intentId: string;
  orderId: string;
  orderNumber?: string;
  provider: PaymentProviderId;
  providerName: string;
  method: PaymentMethodKey;
  mode: PaymentCheckoutMode;
  status: 'pending' | 'paid' | 'failed' | 'expired' | 'canceled' | 'refunded';
  amountBrl: number;
  originalAmountBrl: number;
  discountBrl: number;
  externalChargeId: string;
  pix?: {
    qrCodeText: string;
    qrCodeBase64?: string;
    expiresAt: string;
    isManual?: boolean;
  };
  boleto?: {
    digitableLine: string;
    barcode?: string;
    pdfUrl?: string;
    dueDate: string;
  };
  redirectUrl?: string;
  card?: {
    statusDetail?: string;
    installments?: number;
    requiresRedirect?: boolean;
  };
  canSimulateSandbox?: boolean;
  message?: string;
}

export interface FinancialEntry {
  id: string;
  organizationId: string;
  storeId: string;
  type: 'pagar' | 'receber' | 'crediario';
  category: string;
  description: string;
  counterpartyName: string;
  customerId?: string;
  saleId?: string;
  paymentMethod: 'dinheiro' | 'pix' | 'debito' | 'credito' | 'boleto' | 'crediario';
  amountBrl: number;
  dueDate: string;
  paidAt?: string;
  status: 'pendente' | 'pago' | 'atrasado';
  createdByUid: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface StockTransfer {
  id: string;
  organizationId: string;
  sourceStoreId: string;
  sourceStoreName: string;
  targetStoreId: string;
  targetStoreName: string;
  variantId: string;
  productName: string;
  variantLabel: string;
  batchCode: string;
  quantity: number;
  status: 'completed';
  actorUid: string;
  actorName: string;
  createdAtIso: string;
}

export interface CatalogCategory {
  id: string;
  name: string;
  slug: string;
  subdivisionLabel: string;
  subdivisions: string[];
  productTypes: string[];
  sortOrder: number;
  active: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface Product {
  id: string;
  name: string;
  sku: string;
  categoryId: string;
  categoryName: string;
  subdivision: string;
  productType: string;
  brand: string;
  supplier: string;
  description: string;
  indication: string;
  imageUrl: string;
  restrictionType: RestrictionType;
  ncm: string;
  cest: string;
  cfop: string;
  csosn: string;
  origin: string;
  unit: string;
  gtin: string;
  ibsCbsClass: string;
  monofasicoPisCofins?: boolean;
  taxArea?: TaxAreaKey;
  icmsPercent?: number;
  pisPercent?: number;
  cofinsPercent?: number;
  ibsPercent?: number;
  cbsPercent?: number;
  active: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ProductVariant {
  id: string;
  productId: string;
  productName: string;
  label: string;
  sku: string;
  barcode: string;
  packWeightKg: number;
  isBulk: boolean;
  bulkSourceVariantId: string;
  costPrice: number;
  salePrice: number;
  marginPercent: number;
  stockQty: number;
  minStock: number;
  reservedQty: number;
  manualEntry?: boolean;
  excludeFromFiscal?: boolean;
  active: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ProductBatch {
  id: string;
  variantId: string;
  productId: string;
  productName: string;
  variantLabel: string;
  batchCode: string;
  expiresAt: string;
  quantity: number;
  initialQty: number;
  costPrice: number;
  supplierName: string;
  nfeNumber: string;
  manualEntry?: boolean;
  excludeFromFiscal?: boolean;
  status: BatchStatus;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface StockMovement {
  id: string;
  variantId: string;
  productId: string;
  productName: string;
  variantLabel: string;
  batchId: string;
  batchCode: string;
  movementType: MovementType;
  quantityDelta: number;
  previousQty: number;
  newQty: number;
  reason: string;
  nfeKey: string;
  actorUid: string;
  actorName: string;
  createdAt?: unknown;
}

export interface Customer {
  id: string;
  name: string;
  personType: PersonType;
  document: string;
  stateRegistration: string;
  whatsapp: string;
  email: string;
  cep: string;
  street: string;
  number: string;
  complement: string;
  neighborhood: string;
  city: string;
  state: string;
  ruralReference: string;
  marketingConsent: boolean;
  consentDate: string;
  consentOrigin: string;
  totalSpent: number;
  orderCount: number;
  avgTicket: number;
  lastPurchaseAt: string;
  creditLimit: number;
  creditBalance: number;
  notes: string;
  anonymized: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface CustomerAnimal {
  id: string;
  customerId: string;
  name: string;
  species: string;
  breed: string;
  size: AnimalSize;
  weightKg: number;
  ageText: string;
  dailyFeedGrams: number;
  lastVaccineName: string;
  nextVaccineDate: string;
  lastDewormerName: string;
  nextDewormerDate: string;
  notes: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface RuralProperty {
  id: string;
  customerId: string;
  propertyName: string;
  city: string;
  reference: string;
  species: string;
  headCount: number;
  notes: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ControlledDispensing {
  id: string;
  productId: string;
  productName: string;
  batchCode: string;
  quantity: number;
  restrictionType: 'controle_especial' | 'prescricao_veterinaria' | 'agrotoxico';
  sipeagroNumber: string;
  recipeNumber: string;
  continuousUse: boolean;
  recipeIssuedAt: string;
  recipeExpiresAt: string;
  professionalName: string;
  professionalRegistry: string;
  customerId: string;
  customerName: string;
  customerDocument: string;
  actorUid: string;
  createdAt?: unknown;
}

export interface AuditLog {
  id: string;
  action: string;
  entityType: string;
  entityId: string;
  summary: string;
  actorUid: string;
  actorEmail: string;
  actorRole: string;
  createdAt?: unknown;
}

export type OrderStatus =
  | 'aguardando_pagamento'
  | 'em_preparo'
  | 'pronto_retirada'
  | 'saiu_entrega'
  | 'entregue'
  | 'cancelado';

export interface OrderLineItem {
  variantId: string;
  productId: string;
  productName: string;
  label: string;
  qty: number;
  unitPrice: number;
  isBulk: boolean;
  excludeFromFiscal?: boolean;
}

export type PaymentStatus =
  | 'pending'
  | 'paid'
  | 'failed'
  | 'canceled'
  | 'refunded';

export interface DeliveryFiscalAddress {
  logradouro: string;
  numero: string;
  complemento?: string;
  bairro: string;
  codigoMunicipio: string;
  cidade: string;
  uf: string;
  cep: string;
}

export interface StoreOrder {
  id: string;
  orderNumber: string;
  customerUid: string;
  customerName: string;
  customerPhone: string;
  customerDocument?: string;
  noteRecipientName?: string;
  fulfillmentType: 'entrega' | 'retirada';
  deliveryAddress: string;
  deliveryFiscalAddress?: DeliveryFiscalAddress;
  paymentMethod: 'pix' | 'cartao' | 'dinheiro' | 'debito' | 'boleto' | 'a_prazo';
  paymentStatus?: PaymentStatus;
  mpPaymentId?: string;
  mpPreferenceId?: string;
  mpCheckoutUrl?: string;
  mpQrCode?: string;
  mpQrCodeBase64?: string;
  mpPaymentStatusDetail?: string;
  paymentProvider?: PaymentProviderId;
  paymentIntentId?: string;
  idempotencyKey?: string;
  stockRestored?: boolean;
  paidAt?: unknown;
  status: OrderStatus;
  itemsSummary: string;
  itemsPayload: string;
  itemCount: number;
  subtotalBrl: number;
  discountBrl: number;
  totalBrl: number;
  isRecurring: boolean;
  frequencyDays: number;
  isDemoShowcase: boolean;
  fiscalDocId?: string;
  fiscalDocModel?: '55' | '65';
  fiscalDocStatus?: FiscalDocumentStatus;
  fiscalQueuedAt?: string;
  fiscalNoteDismissed?: boolean;
  orderDate: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface PdvSalePayload {
  clientTransactionId: string;
  storeId: string;
  registerSessionId: string;
  customerId?: string;
  customerName?: string;
  customerDocument?: string;
  paymentMethod: 'dinheiro' | 'pix' | 'debito' | 'credito' | 'crediario';
  discountPercent?: number;
  issueFiscalDoc?: 'none' | '65' | '55';
  items: Array<{ variantId: string; qty: number }>;
  createdOfflineAt?: string;
}

export type SubscriptionStatus = 'ativa' | 'pausada' | 'cancelada';

export interface RecurringSubscription {
  id: string;
  customerUid: string;
  customerName: string;
  petName: string;
  variantId: string;
  productName: string;
  variantLabel: string;
  quantity: number;
  unitPriceBrl: number;
  discountPercent: number;
  frequencyDays: number;
  status: SubscriptionStatus;
  paymentMethod: 'pix_automatico' | 'cartao';
  nextDeliveryDate: string;
  isDemoShowcase: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  aguardando_pagamento: 'Aguardando confirmação',
  em_preparo: 'Em preparo',
  pronto_retirada: 'Pronto para retirada',
  saiu_entrega: 'Saiu para entrega',
  entregue: 'Entregue',
  cancelado: 'Cancelado',
};

export const ROLE_LABELS: Record<UserRole, string> = {
  super_admin: 'Administrador Geral',
  admin: 'Proprietário / Admin',
  manager: 'Gerente',
  cashier: 'Operador de Caixa',
  stockist: 'Estoquista',
  customer: 'Cliente',
};

export const STORE_STATUS_LABELS: Record<StoreStatus, string> = {
  active: 'Ativa',
  trial: 'Em teste (20 dias)',
  suspended: 'Suspensa',
};

export const STORE_PLAN_LABELS: Record<StorePlan, string> = {
  starter: 'Starter',
  essential: 'Essential',
  pro: 'Pro',
};

export const RESTRICTION_LABELS: Record<RestrictionType, string> = {
  livre: 'Venda livre',
  prescricao_veterinaria: 'Sob prescrição veterinária (Consultar na loja)',
  controle_especial: 'Controle especial SIPEAGRO (Portaria MAPA 837/2025)',
  agrotoxico: 'Agrotóxico — Receituário agronômico (Consultar na loja)',
  somente_retirada: 'Somente retirada presencial na loja',
};
