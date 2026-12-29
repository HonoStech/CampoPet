import type {
  OrderLineItem,
  OrderStatus,
  Product,
  ProductVariant,
  StoreOrder,
  UserRole,
} from '../types/domain.ts';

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

export function roundBrl(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Balança pesa em gramas: com 2 casas, o saldo a granel se afastaria do real. */
export function roundQty(value: number): number {
  return Math.round((value + Number.EPSILON) * 1000) / 1000;
}

export function formatKgSafe(qty: number): string {
  return `${roundQty(qty).toLocaleString('pt-BR', { maximumFractionDigits: 3 })} kg`;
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
      roundQty((mergedQtyByVariant.get(variantId) || 0) + qty),
    );
  }

  const lineItems: OrderLineItem[] = [];
  let subtotalBrl = 0;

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

    if (
      product.restrictionType === 'controle_especial' ||
      product.restrictionType === 'prescricao_veterinaria' ||
      product.restrictionType === 'agrotoxico'
    ) {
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

    const availableStock = roundQty(variant.stockQty - (variant.reservedQty || 0));
    if (qty > availableStock) {
      throw new OrderValidationError(
        'INSUFFICIENT_STOCK',
        `Estoque insuficiente para "${product.name} (${variant.label})". Disponível: ${availableStock}.`,
        409,
      );
    }

    const serverUnitPrice = roundBrl(variant.salePrice);
    subtotalBrl = roundBrl(subtotalBrl + roundBrl(serverUnitPrice * qty));

    lineItems.push({
      variantId,
      productId: product.id,
      productName: product.name,
      label: variant.label,
      qty,
      unitPrice: serverUnitPrice,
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
  const discountBrl = roundBrl(subtotalBrl * (discountPercent / 100));
  const totalBrl = roundBrl(Math.max(0, subtotalBrl - discountBrl));

  const itemsSummary = lineItems
    .map((l) =>
      l.isBulk ? `${formatKgSafe(l.qty)} ${l.productName}` : `${l.qty}x ${l.productName} (${l.label})`,
    )
    .join(' · ')
    .slice(0, 490);

  return {
    lineItems,
    itemsSummary,
    subtotalBrl,
    discountBrl,
    totalBrl,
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
    return actorRole === 'admin' || actorRole === 'manager'
      ? { allowed: true }
      : { allowed: false, reason: 'Peça ao gerente ou ao proprietário para desfazer esta venda.' };
  }

  if (actorRole === 'admin' || actorRole === 'manager' || actorRole === 'cashier') {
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
