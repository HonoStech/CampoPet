export type UserRole = 'super_admin' | 'admin' | 'manager' | 'cashier' | 'customer';

export type StoreStatus = 'active' | 'trial' | 'suspended';

export type StorePlan = 'starter' | 'pro' | 'enterprise';

export type TaxRegime = 'simples_nacional' | 'regime_regular';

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
  | 'venda_pdv';

export const DEMO_STORE_ID = 'demo_campopet';

export interface StoreTenant {
  id: string;
  name: string;
  cityUf: string;
  status: StoreStatus;
  plan: StorePlan;
  ownerName: string;
  ownerEmail: string;
  contactPhone: string;
  maxUsers: number;
  isDemo?: boolean;
  createdByUid: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface StoreInvite {
  id: string;
  email: string;
  storeId: string;
  storeName: string;
  role: 'admin' | 'manager' | 'cashier' | 'customer';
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

export interface IntegrationSettings {
  paymentProvider: 'pagarme' | 'mercadopago' | 'asaas';
  paymentEnvironment: 'simulator' | 'sandbox' | 'production';
  paymentKeyHint: string;
  fiscalProvider: 'focus_nfe' | 'nfe_io' | 'plugnotas';
  fiscalEnvironment: 'simulator' | 'homologation' | 'production';
  fiscalTokenHint: string;
  nfceSerie: string;
  nfceNextNumber: number;
  whatsappEnvironment: 'simulator' | 'production';
  whatsappPhoneId: string;
  whatsappWabaId: string;
  whatsappMonthlyLimitBrl: number;
  updatedByUid: string;
  createdAt?: unknown;
  updatedAt?: unknown;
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
}

export interface StoreOrder {
  id: string;
  orderNumber: string;
  customerUid: string;
  customerName: string;
  customerPhone: string;
  fulfillmentType: 'entrega' | 'retirada';
  deliveryAddress: string;
  paymentMethod: 'pix' | 'cartao' | 'boleto' | 'a_prazo';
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
  orderDate: string;
  createdAt?: unknown;
  updatedAt?: unknown;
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
  aguardando_pagamento: 'Aguardando pagamento',
  em_preparo: 'Em preparo',
  pronto_retirada: 'Pronto para retirada',
  saiu_entrega: 'Saiu para entrega',
  entregue: 'Entregue',
  cancelado: 'Cancelado',
};

export const ROLE_LABELS: Record<UserRole, string> = {
  super_admin: 'Administrador Geral',
  admin: 'Administrador da Loja',
  manager: 'Gerente',
  cashier: 'Vendedor / Caixa',
  customer: 'Cliente',
};

export const STORE_STATUS_LABELS: Record<StoreStatus, string> = {
  active: 'Ativa',
  trial: 'Em teste',
  suspended: 'Suspensa',
};

export const STORE_PLAN_LABELS: Record<StorePlan, string> = {
  starter: 'Essencial',
  pro: 'Profissional',
  enterprise: 'Multiunidade',
};

export const RESTRICTION_LABELS: Record<RestrictionType, string> = {
  livre: 'Venda livre',
  prescricao_veterinaria: 'Sob prescrição veterinária (Consultar na loja)',
  controle_especial: 'Controle especial SIPEAGRO (Portaria MAPA 837/2025)',
  agrotoxico: 'Agrotóxico — Receituário agronômico (Consultar na loja)',
  somente_retirada: 'Somente retirada na loja (ex.: refrigerado)',
};

export const FIELD_LIMITS = {
  NAME_MAX: 140,
  SKU_MAX: 40,
  SHORT_MAX: 60,
  NOTES_MAX: 500,
  DESC_MAX: 1000,
  SLUG_REGEX: /^[a-z0-9-]+$/,
  ID_REGEX: /^[a-zA-Z0-9_-]+$/,
} as const;
