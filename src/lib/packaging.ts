import type { Product, ProductBatch, ProductVariant } from '../types/domain.ts';
import { roundQty3 } from './fefoEngine.ts';
import { lotsByVariant, lotsWithinStock } from './stockCost.ts';
import { isBatchExpired } from './utils.ts';

/** Códigos sugeridos para uma embalagem nova. Repetir o código de barras faria o caixa e a transferência trocarem saco por granel. */
export function nextPackagingCodes(product: Pick<Product, 'sku' | 'gtin'>, existing: Array<Pick<ProductVariant, 'sku'>>): { sku: string; barcode: string } {
  const taken = new Set(existing.map(({ sku }) => sku.toLowerCase()));
  let number = existing.length + 1;
  while (taken.has(`${product.sku}-V${number}`.toLowerCase())) number += 1;
  return { sku: `${product.sku}-V${number}`, barcode: existing.length === 0 ? product.gtin || '' : '' };
}

/** Granel é contado em gramas; o resto, por unidade inteira. */
export const isCountable = (isBulk: boolean, qty: number) => qty >= 0 && (isBulk ? roundQty3(qty) === qty : Number.isInteger(qty));

/** Quanto custou o que venceu e ainda está na loja. Pedidos do site baixam o saldo sem mexer no lote. */
export function expiredStockCostBrl(variants: ProductVariant[], batches: ProductBatch[], todayIso: string): number {
  const lots = lotsByVariant(batches);
  return variants
    .flatMap((variant) => lotsWithinStock(variant.stockQty, lots.get(variant.id) ?? []))
    .filter((lot) => isBatchExpired(lot.expiresAt, todayIso))
    .reduce((sum, lot) => sum + lot.quantity * lot.costPrice, 0);
}
