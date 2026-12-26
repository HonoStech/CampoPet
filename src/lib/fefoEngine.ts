import type { ProductBatch, ProductVariant } from '../types/domain.ts';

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
  const unitBulkCost =
    Math.round(((params.sourceVariant.costPrice / weightPerBag) + Number.EPSILON) * 100) /
    100;

  return {
    bagsDeducted: bags,
    kgAdded,
    newSourceStock,
    newBulkStock,
    unitBulkCost,
  };
}
