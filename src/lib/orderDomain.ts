import type {
  OrderLineItem,
  OrderStatus,
  Product,
  ProductBatch,
  ProductVariant,
  StoreOrder,
  UserRole,
} from '../types/domain.ts';
import { needsRecipe } from './controlledSale.ts';
import { roundQty3, sellableQty } from './fefoEngine.ts';
import { can } from './permissions.ts';
import { formatBRL, lineTotalBrl, roundBrl, todayIsoDate } from './utils.ts';

export interface RequestedOrderItemInput {
  variantId: string;
  qty: number;
}

export interface OrderPricingResult {
  lineItems: OrderLineItem[];
  itemsSummary: string;
  subtotalBrl: number;
  discountBrl: number;
  totalBrl: number;
  itemCount: number;
}

export class OrderValidationError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 422) {
    super(message);
    this.name = 'OrderValidationError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function formatKgSafe(qty: number): string {
  return `${roundQty3(qty).toLocaleString('pt-BR', { maximumFractionDigits: 3 })} kg`;
}

/** Desconto da vitrine para Pix e para compra recorrente enquanto a loja não define o dela. */
export const DEFAULT_ONLINE_DISCOUNT_PERCENT = 5;
export const MAX_ONLINE_DISCOUNT_PERCENT = 25;

/** Percentual definido pela loja, inclusive zero; sem definição, vale o padrão. */
function discountOrDefault(value: unknown): number {
  const pct = value === null || value === undefined || value === '' ? NaN : Number(value);
  return Number.isFinite(pct)
    ? Math.min(MAX_ONLINE_DISCOUNT_PERCENT, Math.max(0, pct))
    : DEFAULT_ONLINE_DISCOUNT_PERCENT;
}

export function resolveStoreDiscounts(
  settings: { pixDiscountPercent?: unknown; recurringDiscountPercent?: unknown } | null | undefined,
): { pixDiscountPercent: number; recurringDiscountPercent: number } {
  return {
    pixDiscountPercent: discountOrDefault(settings?.pixDiscountPercent),
    recurringDiscountPercent: discountOrDefault(settings?.recurringDiscountPercent),
  };
}

/**
 * Percentual de desconto do pedido on-line. Os benefícios não se somam: vale o maior.
 * Usado na sacola, na criação do pedido e na cobrança, para as três mostrarem o mesmo valor.
 */
export function resolveOnlineDiscountPercent(options: {
  isPix: boolean;
  isRecurring: boolean;
  storePixDiscountPercent?: number;
  storeRecurringDiscountPercent?: number;
}): number {
  return Math.max(
    options.isPix ? discountOrDefault(options.storePixDiscountPercent) : 0,
    options.isRecurring ? discountOrDefault(options.storeRecurringDiscountPercent) : 0,
  );
}

/** Conta da sacola. A tela e o servidor usam a mesma, para o cliente ver o valor que será cobrado. */
export function orderTotals(lines: Array<Pick<OrderLineItem, 'qty' | 'unitPrice'>>, discountPercent: number): Pick<OrderPricingResult, 'subtotalBrl' | 'discountBrl' | 'totalBrl'> {
  const subtotalBrl = roundBrl(lines.reduce((sum, line) => sum + lineTotalBrl(line.qty, roundBrl(line.unitPrice)), 0));
  const discountBrl = roundBrl(subtotalBrl * (discountPercent / 100));
  return { subtotalBrl, discountBrl, totalBrl: roundBrl(Math.max(0, subtotalBrl - discountBrl)) };
}

/** Quanto o site pode anunciar e vender: sem o que está separado para outros pedidos e sem os lotes vencidos. `lots` são só os do produto. */
export const onlineStock = (
  variant: Pick<ProductVariant, 'stockQty' | 'reservedQty'>,
  lots: Array<Pick<ProductBatch, 'quantity' | 'expiresAt' | 'status'>>,
  todayIso: string,
): number => sellableQty(roundQty3(variant.stockQty - (variant.reservedQty || 0)), lots, todayIso);

interface CartLine {
  variant: ProductVariant;
  product: Product;
  qty: number;
}

/** A sacola com o cadastro de agora, e o que mudou desde que o cliente escolheu cada item. */
export function reviewCart<T extends CartLine>(items: T[], products: Product[], variants: ProductVariant[]): { cart: T[]; changes: string[] } {
  // Catálogo ainda não carregado não quer dizer que os itens saíram da loja.
  if (products.length === 0 || variants.length === 0) return { cart: items, changes: [] };
  const changes: string[] = [];
  const cart = items.flatMap((item) => {
    const name = `${item.product.name} (${item.variant.label})`;
    const variant = variants.find((v) => v.id === item.variant.id && v.active);
    const product = products.find((p) => p.id === item.product.id && p.active);
    if (!variant || !product) {
      changes.push(`${name} não está mais à venda.`);
      return [];
    }
    if (variant.salePrice !== item.variant.salePrice) {
      changes.push(`${name} mudou de ${formatBRL(item.variant.salePrice)} para ${formatBRL(variant.salePrice)}.`);
    }
    return [{ ...item, variant, product }];
  });
  return { cart, changes };
}

export function normalizeAndValidateOrderItems(
  requestedItems: RequestedOrderItemInput[],
  variantsById: ReadonlyMap<string, ProductVariant>,
  productsById: ReadonlyMap<string, Product>,
  options: {
    fulfillmentType: 'entrega' | 'retirada';
    paymentMethod: 'pix' | 'cartao' | 'dinheiro' | 'debito' | 'boleto';
    isRecurring: boolean;
    storePixDiscountPercent?: number;
    storeRecurringDiscountPercent?: number;
    /** Lotes dos itens pedidos: com eles, o vencido não é vendido. */
    lots?: ProductBatch[];
    todayIso?: string;
  },
): OrderPricingResult {
  if (!Array.isArray(requestedItems) || requestedItems.length === 0) {
    throw new OrderValidationError('EMPTY_CART', 'O pedido precisa ter pelo menos 1 item.', 400);
  }
  if (requestedItems.length > 50) {
    throw new OrderValidationError(
      'TOO_MANY_ITEMS',
      'Limite máximo de 50 linhas por pedido.',
      400,
    );
  }

  // Consolida eventuais variantes repetidas enviadas pelo cliente
  const mergedQtyByVariant = new Map<string, number>();
  for (const raw of requestedItems) {
    const variantId = typeof raw?.variantId === 'string' ? raw.variantId.trim() : '';
    const qty = Number(raw?.qty);
    if (!variantId || !/^[a-zA-Z0-9_-]{1,128}$/.test(variantId)) {
      throw new OrderValidationError('INVALID_VARIANT_ID', 'Identificador de variante inválido.', 400);
    }
    if (!Number.isFinite(qty) || qty <= 0 || qty > 1000) {
      throw new OrderValidationError('INVALID_QUANTITY', 'Quantidade solicitada inválida.', 400);
    }
    mergedQtyByVariant.set(
      variantId,
      roundQty3((mergedQtyByVariant.get(variantId) || 0) + qty),
    );
  }

  const lineItems: OrderLineItem[] = [];

  for (const [variantId, qty] of mergedQtyByVariant.entries()) {
    const variant = variantsById.get(variantId);
    if (!variant || !variant.active) {
      throw new OrderValidationError(
        'VARIANT_UNAVAILABLE',
        `A variação ${variantId} não está ativa ou não existe nesta unidade.`,
        422,
      );
    }

    const product = productsById.get(variant.productId);
    if (!product || !product.active) {
      throw new OrderValidationError(
        'PRODUCT_UNAVAILABLE',
        `O produto "${variant.productName}" não está disponível para venda.`,
        422,
      );
    }

    if (needsRecipe(product.restrictionType)) {
      throw new OrderValidationError(
        'RESTRICTED_PRODUCT',
        `O item "${product.name}" exige retenção presencial de receita e não pode ser comprado on-line.`,
        422,
      );
    }

    if (
      product.restrictionType === 'somente_retirada' &&
      options.fulfillmentType !== 'retirada'
    ) {
      throw new OrderValidationError(
        'PICKUP_ONLY_PRODUCT',
        `O item "${product.name}" está disponível apenas para retirada presencial na loja.`,
        422,
      );
    }

    if (!variant.isBulk && !Number.isInteger(qty)) {
      throw new OrderValidationError(
        'NON_INTEGER_UNIT_QTY',
        `O item "${product.name} (${variant.label})" exige quantidade inteira.`,
        400,
      );
    }

    if (variant.isBulk && qty < 0.1) {
      throw new OrderValidationError(
        'MIN_BULK_QTY',
        `Quantidade mínima a granel para "${product.name}" é 0,1 kg.`,
        400,
      );
    }

    if (!Number.isFinite(variant.salePrice) || variant.salePrice <= 0) {
      throw new OrderValidationError(
        'INVALID_SERVER_PRICE',
        `Preço inválido configurado no catálogo para "${product.name}".`,
        422,
      );
    }

    const lots = (options.lots ?? []).filter((lot) => lot.variantId === variantId);
    const availableStock = onlineStock(variant, lots, options.todayIso ?? todayIsoDate());
    if (qty > availableStock) {
      throw new OrderValidationError(
        'INSUFFICIENT_STOCK',
        `Estoque insuficiente para "${product.name} (${variant.label})". Disponível: ${availableStock}.`,
        409,
      );
    }

    lineItems.push({
      variantId,
      productId: product.id,
      productName: product.name,
      label: variant.label,
      qty,
      unitPrice: roundBrl(variant.salePrice),
      isBulk: Boolean(variant.isBulk),
      ...(variant.excludeFromFiscal ? { excludeFromFiscal: true } : {}),
    });
  }

  const discountPercent = resolveOnlineDiscountPercent({
    isPix: options.paymentMethod === 'pix',
    isRecurring: options.isRecurring,
    storePixDiscountPercent: options.storePixDiscountPercent,
    storeRecurringDiscountPercent: options.storeRecurringDiscountPercent,
  });
  const itemsSummary = lineItems
    .map((l) =>
      l.isBulk ? `${formatKgSafe(l.qty)} ${l.productName}` : `${l.qty}x ${l.productName} (${l.label})`,
    )
    .join(' · ')
    .slice(0, 490);

  return {
    lineItems,
    itemsSummary,
    ...orderTotals(lineItems, discountPercent),
    itemCount: lineItems.length,
  };
}

export function getAllowedNextStatusesForStaff(
  currentStatus: OrderStatus,
  fulfillmentType: 'entrega' | 'retirada',
): OrderStatus[] {
  switch (currentStatus) {
    case 'aguardando_pagamento':
      return ['em_preparo', 'cancelado'];
    case 'em_preparo':
      return fulfillmentType === 'retirada'
        ? ['pronto_retirada', 'cancelado']
        : ['saiu_entrega', 'cancelado'];
    case 'pronto_retirada':
    case 'saiu_entrega':
      return ['entregue', 'cancelado'];
    case 'entregue':
    case 'cancelado':
    default:
      return [];
  }
}

export const isCounterSale = (order: Pick<StoreOrder, 'orderNumber'>) => order.orderNumber.startsWith('PDV-');

const HOUR_MS = 3_600_000;
const UNPAID_ORDER_HOURS = 48;
/** O boleto pago no último dia ainda leva até três dias para o banco confirmar. */
const BOLETO_CLEARANCE_HOURS = 72;

/**
 * Até quando o pedido do site pode ser pago, e quando ele é cancelado sozinho. `null` quando a regra não vale:
 * venda do balcão, pagamento na entrega, pedido já pago ou já aceito pela loja.
 */
export function unpaidOrderDeadline(order: Omit<StoreOrder, 'id'>): { payUntilMs: number; cancelAtMs: number } | null {
  if (order.status !== 'aguardando_pagamento' || order.isDemoShowcase || isCounterSale(order)) return null;
  if (['dinheiro', 'a_prazo'].includes(order.paymentMethod) || ['paid', 'refunded'].includes(order.paymentStatus || '')) return null;
  const createdAt = order.createdAt as { toMillis?: () => number } | Date | undefined;
  const createdMs = createdAt instanceof Date ? createdAt.getTime() : createdAt?.toMillis?.();
  if (!createdMs) return null;
  const payUntilMs = createdMs + UNPAID_ORDER_HOURS * HOUR_MS;
  return { payUntilMs, cancelAtMs: payUntilMs + (order.paymentMethod === 'boleto' ? BOLETO_CLEARANCE_HOURS * HOUR_MS : 0) };
}

export function canTransitionOrderStatus(params: {
  actorRole: UserRole;
  isOrderOwner: boolean;
  currentStatus: OrderStatus;
  nextStatus: OrderStatus;
  fulfillmentType: 'entrega' | 'retirada';
  /** Venda do balcão já nasce entregue: desfazê-la é com o gerente. */
  isCounterSale?: boolean;
}): { allowed: boolean; reason?: string } {
  const { actorRole, isOrderOwner, currentStatus, nextStatus, fulfillmentType, isCounterSale } = params;

  if (currentStatus === nextStatus) {
    return { allowed: false, reason: 'O pedido já se encontra neste status.' };
  }

  if (isCounterSale && currentStatus === 'entregue' && nextStatus === 'cancelado') {
    return can(actorRole, 'manageNotes')
      ? { allowed: true }
      : { allowed: false, reason: 'Peça ao gerente ou ao proprietário para desfazer esta venda.' };
  }

  if (can(actorRole, 'sell')) {
    const allowedNext = getAllowedNextStatusesForStaff(currentStatus, fulfillmentType);
    if (!allowedNext.includes(nextStatus)) {
      return {
        allowed: false,
        reason: `Transição inválida de "${currentStatus}" para "${nextStatus}" na modalidade "${fulfillmentType}".`,
      };
    }
    return { allowed: true };
  }

  if (actorRole === 'customer') {
    if (!isOrderOwner) {
      return { allowed: false, reason: 'Cliente não pode alterar pedido de terceiros.' };
    }
    if (currentStatus === 'aguardando_pagamento' && nextStatus === 'cancelado') {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason:
        'Clientes só podem cancelar pedidos enquanto estiverem em "aguardando_pagamento".',
    };
  }

  return { allowed: false, reason: 'Perfil sem permissão para alterar status do pedido.' };
}

export function parseOrderLineItems(itemsPayload: string | undefined): OrderLineItem[] {
  try {
    const parsed: unknown = JSON.parse(itemsPayload || '[]');
    return Array.isArray(parsed) ? (parsed as OrderLineItem[]) : [];
  } catch {
    return [];
  }
}
