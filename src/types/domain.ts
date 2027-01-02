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
  mei: 'MEI',
  regime_regular: 'Regime regular (Lucro Presumido ou Real)',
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

export type FeatureKey =
  | 'pdv_offline'
  | 'bulk_fractioning'
  | 'fefo_batches'
  | 'customers_pets'
  | 'register_cash_control'
  | 'basic_reports'
  | 'fiscal_nfce_nfe'
  | 'supplier_xml_auto_import'
  | 'peripherals_scale_thermal'
  | 'crediario_caderneta'
  | 'financial_module'
  | 'predictive_repurchase'
  | 'multi_store'
  | 'tax_audit_intelligence'
  | 'advanced_reports';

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
  /** Dia da próxima cobrança automática, contado da última cobrança. Registro antigo não tem: vale o vencimento. */
  nextChargeOn?: string;
  /** Dia em que a renovação automática foi recusada. Sai quando uma cobrança dá certo. */
  renewalDeclinedAt?: string;
  /** Recorrências de planos anteriores que ainda precisam ser canceladas no Mercado Pago. */
  preapprovalsToCancel?: string[];
  /** Um adicional entrou ou saiu, e o valor cobrado no cartão ainda não foi atualizado no Mercado Pago. */
  recurringAmountPending?: boolean;
  /** O plano para de funcionar após o vencimento e a tolerância. Gravado quando um pagamento real é confirmado. */
  expirationEnforced?: boolean;
  addons: Partial<Record<AddonId, number>>;
  /** Preço mensal contratado, com os adicionais. O preço do catálogo pode mudar depois sem mudar este. */
  monthlyRecurringBrl: number;
  /** Parte de cada adicional nesse preço, somando as unidades. */
  addonsBrl?: Partial<Record<AddonId, number>>;
  /** Contrato aceito que vale para esta assinatura. */
  contractId?: string;
  /** Identifica o plano atual e as renovações dele: é a fatura que começou a sequência. */
  chainId?: string;
  /** Dias trazidos do plano anterior, já convertidos para o preço do plano atual. */
  carriedDays?: number;
  /** Dias ganhos ao desligar um adicional já pago, também pelo preço do plano atual. */
  addonDays?: number;
  /** Vencimento antes da última renovação adiantada, para voltar a ele se ela for devolvida. */
  previousPeriodEnd?: string;
  /** Pedido de encerrar o plano anual antes do fim. O acesso já vai só até `accessUntil`; a devolução é feita pela plataforma. */
  endRequest?: { requestedAt: string; accessUntil: string; monthsToRefund: number; amountBrl: number };
  /** Por que a assinatura terminou antes do fim, para a tela explicar o bloqueio. */
  endedReason?: 'refunded' | 'charged_back' | 'withdrawal' | 'expired';
  /** Assinatura que valia antes do plano atual. Volta a valer se o pagamento do plano atual for devolvido. */
  replaced?: Omit<OrganizationSubscription, 'replaced' | 'preapprovalsToCancel' | 'recurringAmountPending' | 'endRequest' | 'updatedAt'>;
  updatedAt?: unknown;
}

/** O plano como a tela recebe: caixa e estoquista ficam sem o valor pago. */
export type PlanSituation = Omit<OrganizationSubscription, 'monthlyRecurringBrl'> & { monthlyRecurringBrl?: number };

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

export interface BillingInvoice {
  id: string;
  organizationId: string;
  planId: PlanId;
  billingCycle: BillingCycle;
  description: string;
  amountBrl: number;
  addons?: Partial<Record<AddonId, number>>;
  /** Preço mensal de cada adicional nesta compra, somando as unidades. */
  addonsBrl?: Partial<Record<AddonId, number>>;
  /** Unidades de adicional desta compra que a loja desligou: viraram dias a mais do plano e não voltam em dinheiro. */
  convertedAddons?: Partial<Record<AddonId, number>>;
  /**
   * refund_required: pagamento recebido que não virou período de uso (cobrança repetida ou contratação já trocada).
   * refunded e charged_back: o dinheiro voltou para quem pagou e o período correspondente saiu da assinatura.
   */
  status: 'pending' | 'paid' | 'failed' | 'canceled' | 'refund_required' | 'refunded' | 'charged_back';
  /** 'addon' cobra só um adicional pelo restante do período; o plano e o vencimento não mudam. */
  kind?: 'plan' | 'addon';
  /** Período que o adicional avulso completa. Pago depois que ele mudou, o valor volta. */
  addonFor?: { chainId: string; periodEnd: string };
  /** Contrato aceito que esta cobrança paga. */
  contractId?: string;
  /** Adicional confirmado com resumo na tela. A cópia do aceite pode ser baixada. */
  hasAcceptance?: boolean;
  /** Referência enviada ao Mercado Pago. As faturas criadas antes do Checkout Pro não têm. */
  reference?: string;
  /** Cobranças do Mercado Pago já contabilizadas nesta fatura, inclusive as renovações e as repetidas. */
  chargeIds?: string[];
  /** Pagamentos que quitaram esta fatura. São dois quando o cliente divide a compra entre dois meios. */
  paidBy?: string[];
  paymentMethod: 'pix' | 'cartao_recorrente' | 'checkout_pro';
  mpPaymentId?: string;
  mpPreapprovalId?: string;
  mpPreferenceId?: string;
  qrCode?: string;
  qrCodeBase64?: string;
  checkoutUrl?: string;
  /** Prazo do link de pagamento. */
  checkoutExpiresAt?: string;
  /** Última tentativa ainda não aprovada, com a situação informada pelo Mercado Pago. */
  lastAttempt?: { status: string; method?: string; at: string };
  /** Quando o cliente autorizou a cobrança automática. O plano só é liberado depois da primeira cobrança aprovada. */
  cardAuthorizedAt?: string;
  /** Sequência de renovações a que o período pago pertence. */
  chainId?: string;
  /** Valor devolvido de cada pagamento, pelo número dele. */
  refunds?: Record<string, number>;
  /** Pedido de desistência. A devolução pode terminar depois, mas o pedido já vale. */
  withdrawal?: { requestedAt: string; uid: string; name: string };
  /** O período ou o adicional pago por esta fatura já saiu da assinatura, antes de a devolução terminar. */
  isUndone?: boolean;
  /** Último dia para desistir desta compra. Calculado na resposta do servidor, não fica gravado. */
  withdrawUntil?: string;
  issuedAt: string;
  paidAt?: string;
  /** Momento em que o pagamento foi contado. Põe em ordem as compras do mesmo dia. */
  paidAtMs?: number;
}

/** Pendência da cobrança que a equipe do CampoPet resolve no painel do administrador geral. */
export interface BillingIssue {
  id: string;
  /**
   * refund_due: valor a devolver. dispute: contestação aberta no cartão. unknown_payment: pagamento sem fatura.
   * amount_mismatch: valor pago diferente do cobrado. signup_review: loja criada para quem já trabalha em outra.
   * annual_end: plano anual encerrado antes do fim, com meses a devolver.
   */
  kind: 'refund_due' | 'dispute' | 'unknown_payment' | 'amount_mismatch' | 'signup_review' | 'annual_end';
  detail: string;
  organizationId?: string;
  invoiceId?: string;
  chargeId?: string;
  amountBrl?: number;
  /** Quanto devolver de cada pagamento e quanto dele já tinha voltado. Gravado antes da primeira tentativa. */
  refundParts?: Array<{ paymentId: string; amountBrl: number; returnedBefore: number }>;
  /** Vezes em que o Mercado Pago recusou a devolução. */
  refusedRefunds?: number;
  createdAt: string;
  resolvedAt?: string;
}

/** Quem presta o serviço. Aparece no rodapé da página de planos e no contrato. */
export interface ContractProvider {
  legalName: string;
  /** CNPJ ou CPF, sem pontuação. */
  document: string;
  address: string;
  contactEmail: string;
  contactPhone: string;
  /** Encarregado de dados ou canal de privacidade, com o e-mail. */
  privacyContact: string;
  /** Cidade e estado do foro. */
  forum: string;
}

/** Configuração da contratação pelo site, feita pelo administrador geral. */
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

/** Termos preenchidos com o plano escolhido. O `hash` prova que o texto aceito é o que estava na tela. */
export interface ContractTerms {
  version: string;
  hash: string;
  text: string;
  annex: string;
  confirmations: string[];
}

/** Resumo de um adicional, que o proprietário lê e confirma antes de o Pix ser gerado. */
export interface AddonTerms {
  version: string;
  hash: string;
  text: string;
  confirmation: string;
  amountBrl: number;
}

/**
 * Contrato aceito pelo site. O texto aceito e a prova do aceite ficam em `contractAcceptances`, que ninguém altera;
 * aqui só a situação muda.
 */
export interface ServiceContract {
  id: string;
  /** new_store cria a empresa quando o pagamento é confirmado; plan_change é de uma loja que já usa o sistema. */
  kind: 'new_store' | 'plan_change';
  status: 'awaiting_payment' | 'active' | 'replaced' | 'canceled';
  closedReason?: 'refunded' | 'charged_back' | 'cnpj_in_use' | 'gave_up' | 'withdrawal' | 'expired' | 'replaced' | 'recurrence_canceled';
  closedAt?: string;
  activatedAt?: string;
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
  createdAt?: unknown;
  updatedAt?: unknown;
}

/** Prova do aceite: gravada uma vez, sem alteração. Pagamento e situação ficam no contrato. */
export interface ContractAcceptance {
  /** Adicional contratado no meio do período: o texto é o resumo dele, e `contractId` é o número do pedido. */
  kind?: 'addon';
  contractId: string;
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
  termText: string;
  annexText: string;
  /** Texto de cada caixa marcada. Sem todas marcadas não há aceite. */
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
  createdAt?: unknown;
}

/** Contrato e pagamento como a tela de acompanhamento mostra. */
export interface ContractView {
  contract: ServiceContract;
  payment: Pick<BillingInvoice, 'status' | 'amountBrl' | 'checkoutUrl' | 'checkoutExpiresAt' | 'lastAttempt' | 'cardAuthorizedAt'> & { isSimulated: boolean };
  /** A conta ainda está ligada a outra loja: o convite de administrador espera o desligamento. */
  hasPendingInvite: boolean;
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
  /** Por que a loja foi suspensa e até quando ela pode corrigir. O proprietário lê este texto. */
  suspensionReason?: string;
  hasA1Certificate?: boolean;
  a1CertSubject?: string;
  a1CertExpiresAt?: string;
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
  /** Quem usou o convite. Cada um vale uma vez. */
  acceptedByUid?: string;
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

/** `sefaz` é a emissão direta. Os outros só aparecem em notas antigas, que continuam legíveis. */
export type FiscalProviderKey = 'sefaz' | 'notaas' | 'nnotas';
export type FiscalEnvironment = 'homologacao' | 'producao';

export interface RegisterCashMovement {
  id: string;
  type: 'abertura' | 'sangria' | 'suprimento' | 'venda' | 'recebimento' | 'estorno' | 'fechamento';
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
  cfop?: string;
  cest?: string;
  origin?: string;
  pisCofins?: PisCofinsKind;
  icmsReductionPercent?: number;
  fcpPercent?: number;
  cBenef?: string;
  /** Versão da tabela de impostos que calculou o item. */
  taxVersion?: number;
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
  items: ReturnSourceItem[];
}

export interface ReturnSourceItem extends FiscalDocumentItem {
  availableQty: number;
  /** Imposto da nota original que o sistema ainda não sabe devolver. O item não pode voltar por aqui. */
  blockedReason?: string;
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
  cceHistory?: Array<{ seq: number; text: string; protocol: string; createdAt: string; xml?: string }>;
  /** Cartas enviadas à SEFAZ e ainda sem resposta. */
  pendingCorrections?: Array<{ seq: number; text: string }>;
  cancellationReason?: string;
  cancellationProtocol?: string;
  /** Evento de cancelamento com o protocolo da SEFAZ. */
  cancellationXml?: string;
  lastCancellationError?: string;
  lastCancellationCode?: string;
  discountBrl?: number;
  freightBrl?: number;
  additionsBrl?: number;
  /** Itens como foram enviados; servem de base para a devolução. */
  items?: FiscalDocumentItem[];
  isReturn?: boolean;
  referenceAccessKey?: string;
  /** Em notas do regime regular a partir de 01/03/2027: IBS e CBS ficaram fora da base do ICMS (ex.: decisão judicial). */
  excludeIbsCbsFromIcmsBase?: boolean;
  /** Em notas do Simples a partir de 01/03/2027: IBS e CBS de dentro do DAS informados nesta nota. A devolução repete. */
  simplesRates?: { ibs: number; cbs: number };
  attemptsHistory?: Array<{
    attempt: number;
    number: number;
    status: FiscalDocumentStatus;
    sefazCode?: string;
    sefazMessage?: string;
    at: string;
  }>;
  /** Emissão fora do caminho normal: 9 = NFC-e sem conexão; 6 e 7 = SEFAZ virtual de contingência. */
  contingency?: 6 | 7 | 9;
  emissionLockId?: string;
  issuedAt: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

/** Categorias da tabela de impostos da loja. */
export type TaxGroupKey =
  | 'racao_pet'
  | 'racao_producao'
  | 'medicamento_vet'
  | 'vacina_vet'
  | 'defensivo_agro'
  | 'domissanitario'
  | 'higiene_pet'
  | 'semente_adubo'
  | 'grao_alimento'
  | 'acessorios'
  | 'animal_vivo'
  | 'geral';

/** Animal de estimação ou criação: muda a redução do IBS e da CBS. */
export type TaxPurpose = 'pet' | 'producao';

export type PisCofinsKind = 'tributado' | 'monofasico' | 'aliquota_zero';

/** ICMS da venda. `nota` segue o que a nota do fornecedor provar sobre a substituição tributária (ST). */
export type IcmsTreatment = 'nota' | 'normal' | 'st_paga' | 'reduzida' | 'isento';

/** O que a loja decidiu para um produto ou para um NCM. O que faltar vem da tabela. */
export interface TaxChoice {
  group?: TaxGroupKey;
  purpose?: TaxPurpose;
  icms?: IcmsTreatment;
  icmsPercent?: number;
  /** Fundo de pobreza deste produto. Zero é resposta: há estado que só o cobra de alguns. */
  fcpPercent?: number;
  icmsReductionPercent?: number;
  cBenef?: string;
  cest?: string;
  pisCofins?: PisCofinsKind;
  ibsCbsClass?: string;
  /** CSOSN ou CST fora dos casos acima, indicado pelo contador. */
  situation?: string;
}

export interface TaxGroupRule {
  icms: IcmsTreatment;
  icmsPercent?: number;
  fcpPercent?: number;
  icmsReductionPercent?: number;
  cBenef?: string;
  purpose?: TaxPurpose;
  /** A loja preferiu tratar a categoria inteira como tributada, sem usar a lista da lei. */
  ignorePisCofinsList?: boolean;
}

export interface NcmTaxRule extends TaxChoice {
  ncm: string;
}

/** Respostas da primeira configuração. */
export interface TaxSetupDraft {
  /** Só no regime regular: define as alíquotas de PIS e COFINS. */
  profit?: 'presumido' | 'real';
  /** Só no regime regular: alíquota interna de ICMS e do fundo de pobreza (FCP) do estado da loja. */
  icmsPercent?: number;
  fcpPercent?: number;
  /** Só no regime regular, a partir de 01/03/2027: exclui IBS e CBS da base do ICMS (ex.: decisão judicial). */
  excludeIbsCbsFromIcmsBase?: boolean;
  /** Processo judicial ou administrativo que respalda a exclusão acima (opcional, sai em infAdFisco). */
  icmsBaseProcessNumber?: string;
  groups: Record<TaxGroupKey, TaxGroupRule>;
  ncmRules: NcmTaxRule[];
  /** Produto que chega em nota e a loja ainda não tem: entra inativo para conferir ou já à venda, com a margem dada. */
  newProducts: { active: boolean; markupPercent?: number };
  accountantName?: string;
  accountantCrc?: string;
}

/** Tabela confirmada. Vale só para a empresa, o estado e o regime em que foi confirmada. */
export interface TaxSetup extends TaxSetupDraft {
  version: number;
  cnpj: string;
  uf: string;
  regime: TaxRegime;
  confirmedAt: string;
  confirmedByName: string;
  /** Quando a loja deve conferir de novo: a lei muda. */
  reviewBy: string;
  hash: string;
}

/** O que a tela de ajuste precisa saber do produto. */
export type TaxableProduct = Pick<Product, 'id' | 'name' | 'ncm' | 'cest' | 'origin' | 'taxByTable' | 'taxChoice' | 'stPaid' | 'stPaidFrom'>;

export interface TaxProductNote extends TaxableProduct {
  /** O que falta, o que conferir ou por que o produto ficou fora da tabela. */
  text: string;
}

/** O que a tabela faz com os produtos da loja. As listas vêm cortadas; os totais, não. */
export interface TaxImpact {
  byTableTotal: number;
  /** Continuam com os códigos digitados no cadastro. */
  typedTotal: number;
  changedTotal: number;
  /** Produtos com a mesma mudança vêm juntos. */
  changes: { before: string; after: string; count: number; names: string[] }[];
  /** Sem imposto resolvido: a nota deles não sai. */
  pendingTotal: number;
  pending: TaxProductNote[];
  reviewTotal: number;
  review: TaxProductNote[];
  /** Usam códigos que a tabela não produz e por isso não entram nela. */
  outsideTotal: number;
  outside: TaxProductNote[];
}

export interface TaxSetupStatus {
  setup: TaxSetup | null;
  /** Por que a tabela não vale agora; vazio quando vale. */
  problem: string;
  /** Confirmada há mais de seis meses. */
  isReviewDue: boolean;
  store: { razaoSocial: string; cnpj: string; uf: string; regime: TaxRegime };
  /** Nulo enquanto a tabela não vale. */
  impact: TaxImpact | null;
}

/** Prévia que o proprietário confere antes de confirmar. */
export interface TaxSetupPreview {
  problems: string[];
  confirmations: string[];
  /** Identifica exatamente esta tabela e estes textos. */
  hash: string;
  impact: TaxImpact;
}

export interface TaxAuditFinding {
  productId: string;
  productName: string;
  ncm: string;
  /** `alerta`: a nota não sai ou sai errada. `info`: vale perguntar ao contador. */
  severity: 'alerta' | 'info';
  finding: string;
}

/** Alerta fiscal: os impostos de todo o catálogo contra as listas da lei. */
export interface TaxAudit {
  auditedProductsCount: number;
  /** Produtos com PIS e COFINS já pagos na indústria. No Simples, essa receita vai separada no PGDAS. */
  monofasicoCount: number;
  /** Motivo para a tabela de impostos não valer, quando há produto que depende dela. */
  problem: string;
  findings: TaxAuditFinding[];
}

/** `produto`: só este. `ncm`: todos com o mesmo código. `digitado`: volta aos códigos escritos no cadastro. */
export type TaxChoiceScope = 'produto' | 'ncm' | 'digitado';

/** Aceite do lojista que mantém uma rotina fiscal ligada. */
export interface FiscalAutomationConsentRef {
  enabled: boolean;
  consentId: string;
  /** Empresa, município e ambiente em que o aceite foi dado. */
  scope: string;
  acceptedByName: string;
  acceptedAt: string;
}

/** Quando a nota sai sozinha: venda no caixa, saída para entrega e retirada na loja. */
export interface FiscalIssueTriggers {
  counter: boolean;
  delivery: boolean;
  pickup: boolean;
}

export interface FiscalAutomationSettings {
  issue?: FiscalAutomationConsentRef & { triggers: FiscalIssueTriggers };
  inbound?: FiscalAutomationConsentRef;
}

export type ServiceInvoiceStatus = 'processing' | 'authorized' | 'rejected' | 'canceled';

/** Nota de serviço (NFS-e) emitida pelo sistema nacional. */
export interface ServiceInvoice {
  id: string;
  status: ServiceInvoiceStatus;
  environment: FiscalDocument['environment'];
  serie: string;
  number: number;
  /** Identificação da declaração (DPS): é por ela que se descobre se um envio sem resposta virou nota. */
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

/** O que o município da loja informou ao sistema nacional. */
export interface CityServiceRules {
  cityUf: string;
  /** Vazio quando a loja pode emitir pelo sistema nacional. */
  blockedReason: string;
  services: { key: string; issRate: number | null }[];
}

/** Texto da ciência, com os dados da loja, que o proprietário lê antes de ligar uma rotina automática. */
export interface FiscalAutomationTerm {
  kind: 'issue' | 'inbound';
  version: string;
  paragraphs: string[];
  confirmations: string[];
  hash: string;
  text: string;
}

/** Momento que fez a nota ser pedida; `manual` é a escolha do operador. */
export type FiscalJobTrigger = 'counter' | 'delivery' | 'pickup' | 'manual';
export type FiscalJobStatus = 'waiting' | 'running' | 'needs_action';

export type FiscalSetupStepId =
  | 'company'
  | 'certificate'
  | 'taxes'
  | 'test_note'
  | 'production'
  | 'simples_rates'
  | 'legacy_notes'
  | 'issue'
  | 'inbound'
  | 'devices';

/** Um passo para a loja começar a emitir, conferido pelo servidor. */
export interface FiscalSetupStep {
  id: FiscalSetupStepId;
  title: string;
  /** O que falta, ou como ficou. */
  detail: string;
  isDone: boolean;
  /** A loja funciona sem ele. */
  isOptional?: boolean;
}

/** O que a loja precisa saber sobre as notas sem abrir o Hub Fiscal. */
export interface FiscalAlerts {
  needsAction: number;
  waiting: number;
  /** Por que a emissão automática parou; vazio quando não parou. */
  automationSuspended: string;
  emissionPaused: boolean;
}

/** Nota que devia ter saído e ainda não saiu. */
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
  /** CNPJ, município e ambiente citados no aviso de que a loja mudou; volta ao servidor quando o operador confirma. */
  askedScope: string;
  fiscalDocId: string;
  createdAt: string;
}

export interface SanitizedFiscalConfigDTO {
  storeId: string;
  environment: FiscalEnvironment;
  cnpj: string;
  hasCnpj: boolean;
  razaoSocial: string;
  nomeFantasia: string;
  stateRegistration: string;
  municipalRegistration: string;
  phone: string;
  address: { logradouro: string; numero: string; complemento: string; bairro: string; cep: string };
  uf: string;
  /** Código IBGE do município. */
  cityCode: string;
  cityName: string;
  cityUf: string;
  taxRegime: TaxRegime;
  crt: '1' | '3' | '4';
  /** Alíquotas efetivas de IBS e CBS dentro do Simples; obrigatórias nas notas a partir de março de 2027. */
  simplesRates?: { ibs: number; cbs: number };
  nfceSerie: string;
  nfceNextNumber: number;
  nfeSerie: string;
  nfeNextNumber: number;
  certificate: {
    installed: boolean;
    subject: string;
    cnpj: string;
    validUntil: string;
    thumbprint: string;
    status: 'missing' | 'unreadable' | 'valid' | 'expiring_soon' | 'expired';
  };
  /** O que falta no cadastro para emitir. */
  missingFields: string[];
  /** Servidores que autorizam as notas do município gravado. */
  sefazHosts: { nfe: string; nfce: string } | null;
  supportsInutilization: boolean;
  emissionPaused: boolean;
  automation: {
    issue: {
      enabled: boolean;
      suspendedReason: string;
      triggers: FiscalIssueTriggers;
      acceptedByName: string;
      acceptedAt: string;
    };
    inbound: { enabled: boolean; suspendedReason: string; acceptedByName: string; acceptedAt: string };
  };
  /** Tabela de impostos confirmada e por que ela não vale agora (vazio quando vale). */
  taxSetup: TaxSetup | null;
  taxSetupProblem: string;
  isDemo: boolean;
  updatedAt?: string;
}

export interface InboundStockItem {
  name: string;
  productName: string;
  isNew: boolean;
  units: number;
  unitCostBrl: number;
  /** Impostos da venda deste produto no momento da entrada. */
  taxes: string;
  notices: string[];
}

/** Item de uma compra antes de entrar no estoque. */
export interface PurchaseItemView {
  index: number;
  name: string;
  supplierCode: string;
  gtin: string;
  ncm: string;
  unit: string;
  quantity: number;
  /** Variação da loja que recebe o item; vazio quando é produto novo. */
  variantId: string;
  productName: string;
  /** Unidades da loja em cada unidade da nota. */
  unitsPerPackage: number;
  /** Custo total do item, já com o que foi pago por fora e sem o imposto que a loja recupera. */
  costBrl: number;
  taxes: string;
  /** O que só a loja sabe. Sem resposta, a nota não entra. */
  question?: string;
  notices: string[];
}

export interface PurchasePreview {
  accessKey: string;
  number: string;
  supplierName: string;
  issuedAt: string;
  totalBrl: number;
  alreadyInStock: boolean;
  /** Por que os impostos dos produtos ainda não saem sozinhos; vazio quando a tabela da loja está valendo. */
  taxProblem: string;
  /** Motivos para a loja conferir e confirmar antes de lançar. */
  warnings: string[];
  items: PurchaseItemView[];
}

export interface PurchaseAnswer {
  itemIndex: number;
  /** Variação da loja, `new` para criar o produto ou `skip` para não lançar o item. */
  target: string;
  unitsPerPackage: number;
  /** Produto novo cobrado por quilo e vendido em embalagem fechada. Sem isto, com 1 unidade por quilo, ele nasce a granel. */
  isSealed?: boolean;
}

export interface InboundDfeDocument {
  id: string;
  accessKey: string;
  nsu: string;
  issuerName: string;
  /** Falta nas notas recebidas até dezembro de 2026: leia por `noteIssuerDocument`. */
  issuerDocument?: string;
  destinationCnpj?: string;
  number: string;
  serie: string;
  issuedAt: string;
  totalBrl: number;
  manifestStatus: 'pendente' | 'ciencia' | 'confirmacao' | 'desconhecimento' | 'nao_realizada';
  manifestProtocol?: string;
  xmlAvailable: boolean;
  xmlContent?: string;
  importedToStock?: boolean;
  /** O XML completo chegou e a entrada automática ainda não tratou a nota. */
  stockQueued?: boolean;
  /** A entrada automática deixou a nota para a loja conferir e lançar. */
  stockReview?: boolean;
  integratedItemsCount?: number;
  autoIntegratedAt?: string;
  /** O que entrou no estoque com a nota. */
  stockItems?: InboundStockItem[];
  /** O que a loja precisa responder ou conferir para a nota entrar, ou o que aconteceu com ela depois. */
  stockQuestions?: string[];
  /** O fornecedor cancelou a nota depois de emitir. */
  canceledBySupplier?: boolean;
  /**
   * Limites da SEFAZ, contados da autorização: 10 dias para a ciência e 90 para confirmar ou recusar a compra.
   * Somem quando a loja responde, para as consultas de prazo lerem só o que falta.
   */
  acknowledgeBy?: string;
  answerBy?: string;
  /** Aviso de que o prazo da ciência está acabando, enviado uma vez. */
  acknowledgeReminderAt?: string;
  /** Aviso de que o prazo da resposta final está acabando, enviado uma vez. */
  answerReminderAt?: string;
  /** CNPJ da loja e ambiente em que a nota foi recebida. */
  captureScope?: string;
  manifestedAt?: string;
  /** Resposta em envio à SEFAZ: outra igual espera. */
  acknowledgingUntilMs?: number;
  answeringUntilMs?: number;
  /** A SEFAZ recusou a ciência de vez, com o motivo: não adianta repetir. */
  acknowledgeProblem?: string;
  /** Ciência registrada pela rotina automática, ainda não lida por ninguém da loja. */
  noticePending?: boolean;
  noticeConfirmedAt?: string;
  noticeConfirmedByName?: string;
  provider: FiscalProviderKey;
}

export type InboundNotice = Pick<
  InboundDfeDocument,
  'id' | 'accessKey' | 'issuerName' | 'number' | 'issuedAt' | 'totalBrl' | 'acknowledgeBy' | 'answerBy' | 'importedToStock' | 'stockQuestions'
>;

/** Resultado de uma passagem da entrada automática. */
export interface StockEntryResult {
  integratedNotesCount: number;
  totalItemsIntegrated: number;
  /** Produtos novos que entraram sem preço, à espera da loja. */
  productsToCheckCount: number;
  waitingManualCount: number;
  /** Compras de que a SEFAZ só mandou o resumo: o XML completo vem depois da ciência. */
  waitingXmlCount: number;
  beingAnsweredCount: number;
  skippedAlreadyIntegratedCount: number;
  notes: InboundDfeDocument[];
}

/** `AUTO`: a rotina que o proprietário ligou com a ciência dele. `MANUAL`: alguém da loja lançou a nota. */
export type InboundAcceptanceMode = 'MANUAL' | 'AUTO';

/** Compra que entrou no estoque, como aparece no painel da loja. */
export interface StoreNotification {
  id: string;
  storeId: string;
  type: 'inbound_nfe_auto_accepted' | 'inbound_nfe_manual_accepted';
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

/** O que a janela de aviso mostra. */
export interface InboundNotices {
  /** À espera da ciência, dentro do prazo. */
  awaiting: InboundNotice[];
  /** Ciências que o sistema registrou sozinho e ninguém da loja leu ainda. */
  acknowledged: InboundNotice[];
  /** Compras sem confirmação nem recusa, com o prazo no fim. */
  unanswered: InboundNotice[];
  /** Compras que esperam uma resposta para entrar no estoque e notas canceladas depois de entrarem. */
  review: InboundNotice[];
  /** Por que a busca parou, quando depende da loja (certificado vencido, por exemplo). */
  problem: string;
  /** Vazios enquanto a loja não fez a primeira busca. */
  lastSearchAt: string;
  nextSearchAt: string;
  isAutomatic: boolean;
  /** Loja em homologação: as notas não têm valor fiscal. */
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
  /** A loja emite a nota sozinha na entrega: o CPF ou CNPJ de quem recebe é obrigatório. */
  requiresDeliveryDocument?: boolean;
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
  /** Dia em que a venda foi desfeita depois de paga. O valor não conta mais nas somas. */
  refundedAt?: string;
  status: 'pendente' | 'pago' | 'atrasado';
  createdByUid: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

/** Fiado em aberto como o caixa vê: o nome já vem mascarado do servidor. */
export type OpenCredit = Pick<FinancialEntry, 'id' | 'description' | 'amountBrl' | 'dueDate'> & { customerName: string };

/** Como uma conta foi paga e, se foi em dinheiro, em qual caixa ele entrou. */
export type SettlePayment = {
  paymentMethod: Exclude<FinancialEntry['paymentMethod'], 'crediario'>;
  registerSessionId?: string;
  isOutsideRegister?: boolean;
};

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
  icmsPercent?: number;
  pisPercent?: number;
  cofinsPercent?: number;
  ibsPercent?: number;
  cbsPercent?: number;
  /** Impostos calculados pela tabela da loja. Ausente: valem os códigos digitados no cadastro. */
  taxByTable?: boolean;
  /** Ajuste só deste produto; nenhuma compra muda. Vale para o NCM em que foi feito. */
  taxChoice?: NcmTaxRule;
  /** A última compra provou que o ICMS-ST já foi pago (ou que não foi), e qual nota provou. */
  stPaid?: boolean;
  stPaidFrom?: string;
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
  /** Lotes de onde a venda do balcão saiu, para voltarem a eles se ela for desfeita. */
  lots?: Array<{ batchId: string; qty: number }>;
  /** Quanto a venda tirou do saldo, quando o sistema tinha menos do que saiu da loja. */
  stockTaken?: number;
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
  fulfillmentType: 'entrega' | 'retirada';
  deliveryAddress: string;
  /** CPF ou CNPJ e endereço em campos: a nota de uma venda com entrega exige os dois. */
  customerDocument?: string;
  /** O CPF ou CNPJ pedido no caixa é de outra pessoa: a nota sai com este nome, e não com o do cliente da venda. */
  noteRecipientName?: string;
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
  /** Situação da nota ligada ao pedido, gravada pelo servidor. */
  fiscalDocStatus?: FiscalDocumentStatus;
  fiscalDocModel?: '55' | '65';
  /** Quando a nota do pedido entrou na fila pela última vez. */
  fiscalQueuedAt?: string;
  /** A loja tirou a nota da lista de pendências sem emitir. */
  fiscalNoteDismissed?: boolean;
  /** Caixa em que a venda do balcão entrou. */
  registerSessionId?: string;
  /** O que o gerente precisa conferir numa venda feita sem internet. */
  reviewNote?: string;
  /** Cancelado pelo sistema, e não por uma pessoa. */
  cancelReason?: 'unpaid';
  /** Até quando o cliente pode pagar. O servidor calcula na resposta; não é gravado. */
  payUntil?: string;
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
  /** O preço do cupom só vale na venda feita sem internet: com internet, quem define é o servidor. */
  items: Array<{ variantId: string; qty: number; unitPrice?: number }>;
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

/** Perfis de quem trabalha na loja. */
export const STAFF_ROLES: readonly UserRole[] = ['admin', 'manager', 'cashier', 'stockist'];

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
