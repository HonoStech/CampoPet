import type { ProductBatch, ProductVariant } from '../types/domain.ts';
import { formatQty, isBatchExpired, roundBrl } from './utils.ts';

export interface BatchAllocation {
  batchId: string;
  batchCode: string;
  expiresAt: string;
  deductedQty: number;
  remainingBatchQty: number;
  unitCost: number;
}

export interface FefoAllocationResult {
  requestedQty: number;
  allocatedQty: number;
  remainingUnallocated: number;
  expiredBlockedQty: number;
  allocations: BatchAllocation[];
}

/** Balança pesa em gramas: com 2 casas, o saldo a granel se afastaria do real. */
export function roundQty3(n: number): number {
  return Math.round((n + Number.EPSILON) * 1000) / 1000;
}

/**
 * Ordena lotes validos pela data de vencimento ascendente (FEFO — First Expired, First Out)
 * e aloca baixas atomicas respeitando quantidades fracionadas (kg) ou inteiras (unidades).
 */
export function allocateBatchesFEFO(
  batches: ProductBatch[],
  variantId: string,
  requestedQty: number,
  todayIso: string,
): FefoAllocationResult {
  const safeReq = Math.max(0, roundQty3(requestedQty));
  const candidateBatches = batches
    .filter((b) => b.variantId === variantId && b.quantity > 0)
    .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));

  let expiredBlockedQty = 0;
  const validBatches: ProductBatch[] = [];
  for (const b of candidateBatches) {
    if (b.expiresAt < todayIso || b.status === 'vencido') {
      expiredBlockedQty = roundQty3(expiredBlockedQty + b.quantity);
    } else {
      validBatches.push(b);
    }
  }

  const allocations: BatchAllocation[] = [];
  let remaining = safeReq;

  for (const batch of validBatches) {
    if (remaining <= 0) break;
    const take = roundQty3(Math.min(batch.quantity, remaining));
    if (take <= 0) continue;

    allocations.push({
      batchId: batch.id,
      batchCode: batch.batchCode,
      expiresAt: batch.expiresAt,
      deductedQty: take,
      remainingBatchQty: roundQty3(batch.quantity - take),
      unitCost: Number(batch.costPrice || 0),
    });
    remaining = roundQty3(remaining - take);
  }

  return {
    requestedQty: safeReq,
    allocatedQty: roundQty3(safeReq - remaining),
    remainingUnallocated: remaining,
    expiredBlockedQty,
    allocations,
  };
}

/** Quanto do saldo pode sair da loja: os lotes dentro da validade e o que não está em lote nenhum. `lots` são só os do produto. */
export function sellableQty(stockQty: number, lots: Array<Pick<ProductBatch, 'quantity' | 'expiresAt' | 'status'>>, todayIso: string): number {
  const inLots = lots.reduce((sum, lot) => sum + Math.max(0, lot.quantity), 0);
  const expired = lots.reduce((sum, lot) => sum + (lot.expiresAt < todayIso || lot.status === 'vencido' ? Math.max(0, lot.quantity) : 0), 0);
  return roundQty3(Math.max(0, Math.min(stockQty, inLots - expired + Math.max(0, stockQty - inLots))));
}

export const isLotSellable = (lot: Pick<ProductBatch, 'quantity' | 'expiresAt' | 'status'>, todayIso: string) =>
  lot.quantity > 0 && lot.status !== 'vencido' && !isBatchExpired(lot.expiresAt, todayIso);

/** Por que o saco não pode ser aberto; vazio quando pode. `lots` são só os do saco. */
export function bagOpeningProblem(
  bag: Pick<ProductVariant, 'stockQty' | 'packWeightKg' | 'label'>,
  lots: ProductBatch[],
  lotId: string,
  bags: number,
  todayIso: string,
): string {
  if (!(bag.packWeightKg > 0)) return `Informe o peso de ${bag.label} no Catálogo antes de abrir.`;
  if (bag.stockQty < bags) return `Saldo insuficiente de ${bag.label}. Disponível: ${formatQty(bag.stockQty)}.`;
  if (lotId) {
    const lot = lots.find(({ id }) => id === lotId);
    if (!lot) return 'O lote selecionado não existe mais.';
    if (lot.quantity < bags) return `O lote ${lot.batchCode} possui apenas ${formatQty(lot.quantity)} unidades.`;
    return isLotSellable(lot, todayIso) ? '' : 'Bloqueado: o lote selecionado já está vencido.';
  }
  if (lots.some((lot) => isLotSellable(lot, todayIso))) return 'Escolha o lote que vai ser aberto.';
  const sellable = sellableQty(bag.stockQty, lots, todayIso);
  return bags > sellable ? `Só há ${formatQty(sellable)} de ${bag.label} dentro da validade. Dê baixa no lote vencido.` : '';
}

/**
 * Calcula conversao automatica de saco fechado (ex.: 25 kg) para estoque fracionado a granel (kg/g).
 */
export function computeBulkConversion(params: {
  sourceVariant: ProductVariant;
  bulkVariant: ProductVariant;
  bagsToOpen: number;
}): {
  bagsDeducted: number;
  kgAdded: number;
  newSourceStock: number;
  newBulkStock: number;
  unitBulkCost: number;
} {
  const bags = Math.max(1, Math.floor(params.bagsToOpen));
  const weightPerBag = Math.max(0.1, Number(params.sourceVariant.packWeightKg || 1));
  const kgAdded = roundQty3(bags * weightPerBag);
  const newSourceStock = roundQty3(Math.max(0, params.sourceVariant.stockQty - bags));
  const newBulkStock = roundQty3(params.bulkVariant.stockQty + kgAdded);
  const unitBulkCost = roundBrl(params.sourceVariant.costPrice / weightPerBag);

  return {
    bagsDeducted: bags,
    kgAdded,
    newSourceStock,
    newBulkStock,
    unitBulkCost,
  };
}
