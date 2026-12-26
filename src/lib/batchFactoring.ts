import { roundQty3 } from './fefoEngine.ts';
import type { BatchStatus } from '../types/domain.ts';

export const ALLOWED_BATCH_FACTORS = [5, 10, 15] as const;

export type BatchFactorMultiple = (typeof ALLOWED_BATCH_FACTORS)[number];
export type ManualEntryFactor = 1 | BatchFactorMultiple;

export function isAllowedBatchFactor(value: number): value is BatchFactorMultiple {
  return (ALLOWED_BATCH_FACTORS as readonly number[]).includes(value);
}

export function isValidManualFactor(value: number): value is ManualEntryFactor {
  return value === 1 || isAllowedBatchFactor(value);
}

function roundMoney2(n: number): number {
  return Math.round((Math.max(0, n) + Number.EPSILON) * 100) / 100;
}

export interface ManualBatchEntryInput {
  baseQuantity: number;
  factor: ManualEntryFactor;
  variantUnitCost: number;
  customVolumeCost?: number | null;
}

export interface ManualBatchEntryResult {
  baseQuantity: number;
  factor: ManualEntryFactor;
  finalQuantity: number;
  unitCost: number;
  isFactored: boolean;
}

/**
 * Calcula quantidade final e custo unitario para lancamento manual de lote,
 * suportando entrada direta (1x) ou fatoramento em multiplos de 5 (5, 10, 15).
 */
export function computeManualBatchEntry(
  input: ManualBatchEntryInput,
): ManualBatchEntryResult {
  if (!isValidManualFactor(input.factor)) {
    throw new Error('Fator inválido. Utilize 1x (direto) ou múltiplos de 5: 5, 10 ou 15.');
  }

  const rawBase = Number(input.baseQuantity);
  if (!Number.isFinite(rawBase) || rawBase <= 0) {
    throw new Error('Informe uma quantidade maior que zero.');
  }

  const isFactored = input.factor > 1;
  const baseQuantity = isFactored ? Math.max(1, Math.floor(rawBase)) : roundQty3(rawBase);
  const finalQuantity = roundQty3(baseQuantity * input.factor);

  const hasCustomCost =
    input.customVolumeCost !== undefined &&
    input.customVolumeCost !== null &&
    Number.isFinite(Number(input.customVolumeCost)) &&
    Number(input.customVolumeCost) > 0;

  const baseCost = hasCustomCost
    ? Number(input.customVolumeCost)
    : Math.max(0, Number(input.variantUnitCost) || 0);

  const unitCost =
    isFactored && hasCustomCost
      ? roundMoney2(baseCost / input.factor)
      : roundMoney2(baseCost);

  return {
    baseQuantity,
    factor: input.factor,
    finalQuantity,
    unitCost,
    isFactored,
  };
}

export interface BatchFactoringInput {
  sourceBatchQty: number;
  sourceVariantStockQty: number;
  targetVariantStockQty: number;
  volumesToFactor: number;
  factor: BatchFactorMultiple;
  sourceBatchUnitCost: number;
  sameVariant: boolean;
}

export interface BatchFactoringResult {
  deductedSourceQty: number;
  factoredOutputQty: number;
  nextSourceBatchQty: number;
  nextSourceBatchStatus: BatchStatus;
  nextSourceVariantStock: number;
  nextTargetVariantStock: number;
  factoredUnitCost: number;
}

/**
 * Calcula o desmembramento/fatoramento de um lote ativo em multiplos de 5 (5, 10 ou 15),
 * preservando consistencia entre lote de origem, novo lote fatorado e saldos das variacoes.
 */
export function computeBatchFactoring(
  input: BatchFactoringInput,
): BatchFactoringResult {
  if (!isAllowedBatchFactor(input.factor)) {
    throw new Error('O fatoramento aceita apenas múltiplos de 5: 5, 10 ou 15.');
  }

  const volumes = Math.floor(Number(input.volumesToFactor));
  if (!Number.isFinite(volumes) || volumes < 1) {
    throw new Error('Informe ao menos 1 volume inteiro para fatorar.');
  }

  const sourceBatchQty = roundQty3(Math.max(0, Number(input.sourceBatchQty) || 0));
  const sourceVariantStockQty = roundQty3(
    Math.max(0, Number(input.sourceVariantStockQty) || 0),
  );
  const targetVariantStockQty = roundQty3(
    Math.max(0, Number(input.targetVariantStockQty) || 0),
  );

  if (volumes > sourceBatchQty) {
    throw new Error(
      `Saldo insuficiente no lote de origem. Disponível: ${sourceBatchQty}.`,
    );
  }
  if (volumes > sourceVariantStockQty) {
    throw new Error(
      `Saldo insuficiente na variação de origem. Disponível: ${sourceVariantStockQty}.`,
    );
  }

  const deductedSourceQty = roundQty3(volumes);
  const factoredOutputQty = roundQty3(volumes * input.factor);
  const nextSourceBatchQty = roundQty3(Math.max(0, sourceBatchQty - deductedSourceQty));
  const nextSourceBatchStatus: BatchStatus =
    nextSourceBatchQty <= 0 ? 'esgotado' : 'ativo';

  const nextSourceVariantStock = input.sameVariant
    ? roundQty3(
        Math.max(0, sourceVariantStockQty - deductedSourceQty + factoredOutputQty),
      )
    : roundQty3(Math.max(0, sourceVariantStockQty - deductedSourceQty));

  const nextTargetVariantStock = input.sameVariant
    ? nextSourceVariantStock
    : roundQty3(targetVariantStockQty + factoredOutputQty);

  const factoredUnitCost = roundMoney2(
    (Number(input.sourceBatchUnitCost) || 0) / input.factor,
  );

  return {
    deductedSourceQty,
    factoredOutputQty,
    nextSourceBatchQty,
    nextSourceBatchStatus,
    nextSourceVariantStock,
    nextTargetVariantStock,
    factoredUnitCost,
  };
}

export function buildFactoredBatchCode(
  sourceBatchCode: string,
  factor: BatchFactorMultiple,
): string {
  const clean = sourceBatchCode.trim() || 'LOTE';
  const suffix = `-F${factor}`;
  const maxBaseLen = 60 - suffix.length;
  return `${clean.slice(0, maxBaseLen)}${suffix}`;
}
