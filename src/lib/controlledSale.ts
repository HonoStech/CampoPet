/** Produto que só sai com receita: o que a loja virtual não vende e o que entra no livro de controle especial. */
import type { ControlledDispensing, ProductBatch, RestrictionType } from '../types/domain.ts';
import { isBatchExpired, sortBatchesFefo } from './utils.ts';

const WITH_RECIPE: readonly RestrictionType[] = ['controle_especial', 'prescricao_veterinaria', 'agrotoxico'];

export const needsRecipe = (type: RestrictionType): type is ControlledDispensing['restrictionType'] => WITH_RECIPE.includes(type);

const changedAt = (lot: ProductBatch) => (lot.updatedAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0;

/**
 * Lotes que a receita pode citar. Se a venda já passou pelo caixa, o lote pode ter zerado ou vencido depois dela, e o
 * que saiu por último vem primeiro. Se a baixa ainda vai ser feita, só serve lote com saldo e dentro da validade.
 */
export function recipeLots(batches: ProductBatch[], productId: string, isSold: boolean): ProductBatch[] {
  const lots = batches.filter((b) => b.productId === productId);
  if (isSold) return lots.sort((a, b) => changedAt(b) - changedAt(a));
  return sortBatchesFefo(lots.filter((b) => b.quantity > 0 && !isBatchExpired(b.expiresAt)));
}
