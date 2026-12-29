/** Quanto vale o estoque: cada lote pelo que custou, e só o saldo sem lote pelo custo atual do produto. */
import type { ProductBatch, ProductVariant } from '../types/domain.ts';

/** Item miúdo custa fração de centavo: com 2 casas, o estoque valeria outra coisa. */
export const COST_PLACES = 4;
export const roundCost = (value: number) => Math.round((value + Number.EPSILON) * 10 ** COST_PLACES) / 10 ** COST_PLACES;

/** Custo de cada unidade depois de juntar o que havia com o que chegou, sem criar nem perder valor. */
export function mixedUnitCost(before: { qty: number; costBrl: number }, added: { qty: number; costBrl: number }): number {
  const kept = Math.max(0, before.qty);
  if (!(kept + added.qty > 0)) return roundCost(added.costBrl);
  return roundCost((kept * before.costBrl + added.qty * added.costBrl) / (kept + added.qty));
}

type Lot = Pick<ProductBatch, 'variantId' | 'quantity' | 'costPrice'>;

export function lotsByVariant<T extends Lot>(batches: T[]): Map<string, T[]> {
  const byVariant = new Map<string, T[]>();
  for (const lot of batches) if (lot.quantity > 0) byVariant.set(lot.variantId, [...(byVariant.get(lot.variantId) ?? []), lot]);
  return byVariant;
}

export function stockCostBrl(variant: Pick<ProductVariant, 'stockQty' | 'costPrice'>, lots: Lot[]): number {
  const stock = Math.max(0, variant.stockQty);
  const inLots = lots.reduce((sum, lot) => sum + lot.quantity, 0);
  const lotsBrl = lots.reduce((sum, lot) => sum + lot.quantity * lot.costPrice, 0);
  // Pedidos do catálogo baixam o saldo sem escolher o lote: aí os lotes somam mais do que há na loja.
  return inLots > stock ? (lotsBrl / inLots) * stock : lotsBrl + (stock - inLots) * variant.costPrice;
}
