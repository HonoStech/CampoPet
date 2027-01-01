import type { ProductVariant } from '../types/domain.ts';
import { MAX_DISCOUNT_PERCENT } from './permissions.ts';
import { lineTotalBrl, roundBrl } from './utils.ts';

export const clampDiscount = (percent: number, max = MAX_DISCOUNT_PERCENT) => Math.max(0, Math.min(max, Number(percent) || 0));

/** Totais do cupom, com a mesma conta que o servidor grava. */
export function cartTotals(lines: Array<{ qty: number; unitPrice: number }>, discountPercent: number) {
  const subtotalBrl = lines.reduce((sum, line) => roundBrl(sum + lineTotalBrl(line.qty, line.unitPrice)), 0);
  const percent = clampDiscount(discountPercent);
  const discountBrl = roundBrl(subtotalBrl * (percent / 100));
  return { subtotalBrl, discountBrl, totalBrl: roundBrl(Math.max(0, subtotalBrl - discountBrl)) };
}

export interface PriceChange {
  variantId: string;
  salePrice: number;
}

/** Troca só o preço que mudou enquanto o item estava no cupom. */
export function repriceCart<T extends { variant: ProductVariant; unitPrice: number }>(lines: T[], prices: PriceChange[]): T[] {
  const byVariant = new Map(prices.map((price) => [price.variantId, price.salePrice]));
  return lines.map((line) => {
    const salePrice = byVariant.get(line.variant.id);
    return salePrice === undefined ? line : { ...line, unitPrice: salePrice, variant: { ...line.variant, salePrice } };
  });
}
