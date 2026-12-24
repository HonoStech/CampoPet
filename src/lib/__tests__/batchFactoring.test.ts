import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ALLOWED_BATCH_FACTORS,
  buildFactoredBatchCode,
  computeBatchFactoring,
  computeManualBatchEntry,
  isAllowedBatchFactor,
  type BatchFactorMultiple,
  type ManualEntryFactor,
} from '../batchFactoring.ts';

describe('Batch Factoring (Lançamento Manual & Múltiplos de 5: 5, 10 e 15)', () => {
  it('permite apenas fatores múltiplos de 5: 5, 10 e 15', () => {
    assert.deepEqual([...ALLOWED_BATCH_FACTORS], [5, 10, 15]);
    assert.equal(isAllowedBatchFactor(5), true);
    assert.equal(isAllowedBatchFactor(10), true);
    assert.equal(isAllowedBatchFactor(15), true);
    assert.equal(isAllowedBatchFactor(1), false);
    assert.equal(isAllowedBatchFactor(4), false);
    assert.equal(isAllowedBatchFactor(20), false);
    assert.equal(isAllowedBatchFactor(0), false);
  });

  it('calcula lançamento manual direto (1x) e fatorado em 5x, 10x e 15x', () => {
    const direct = computeManualBatchEntry({
      baseQuantity: 12.5,
      factor: 1,
      variantUnitCost: 18.5,
    });
    assert.equal(direct.isFactored, false);
    assert.equal(direct.finalQuantity, 12.5);
    assert.equal(direct.unitCost, 18.5);

    const by5 = computeManualBatchEntry({
      baseQuantity: 3,
      factor: 5,
      variantUnitCost: 20,
      customVolumeCost: 125,
    });
    assert.equal(by5.isFactored, true);
    assert.equal(by5.baseQuantity, 3);
    assert.equal(by5.finalQuantity, 15);
    assert.equal(by5.unitCost, 25);

    const by10 = computeManualBatchEntry({
      baseQuantity: 2,
      factor: 10,
      variantUnitCost: 9.9,
    });
    assert.equal(by10.finalQuantity, 20);
    assert.equal(by10.unitCost, 9.9);

    const by15 = computeManualBatchEntry({
      baseQuantity: 4,
      factor: 15,
      variantUnitCost: 14,
      customVolumeCost: 180,
    });
    assert.equal(by15.finalQuantity, 60);
    assert.equal(by15.unitCost, 12);
  });

  it('rejeita fator ou quantidade inválidos no lançamento manual', () => {
    assert.throws(
      () =>
        computeManualBatchEntry({
          baseQuantity: 2,
          factor: 7 as unknown as ManualEntryFactor,
          variantUnitCost: 10,
        }),
      /Fator inválido/,
    );
    assert.throws(
      () =>
        computeManualBatchEntry({
          baseQuantity: 0,
          factor: 5,
          variantUnitCost: 10,
        }),
      /maior que zero/,
    );
  });

  it('fatora lote existente entre variações distintas (ex.: saco → fracionado 15x) e marca esgotado ao zerar', () => {
    const res = computeBatchFactoring({
      sourceBatchQty: 2,
      sourceVariantStockQty: 5,
      targetVariantStockQty: 10,
      volumesToFactor: 2,
      factor: 15,
      sourceBatchUnitCost: 150,
      sameVariant: false,
    });

    assert.equal(res.deductedSourceQty, 2);
    assert.equal(res.factoredOutputQty, 30);
    assert.equal(res.nextSourceBatchQty, 0);
    assert.equal(res.nextSourceBatchStatus, 'esgotado');
    assert.equal(res.nextSourceVariantStock, 3);
    assert.equal(res.nextTargetVariantStock, 40);
    assert.equal(res.factoredUnitCost, 10);
  });

  it('fatora lote existente na mesma variação preservando consistência de saldo', () => {
    const res = computeBatchFactoring({
      sourceBatchQty: 4,
      sourceVariantStockQty: 4,
      targetVariantStockQty: 4,
      volumesToFactor: 1,
      factor: 10,
      sourceBatchUnitCost: 85,
      sameVariant: true,
    });

    assert.equal(res.deductedSourceQty, 1);
    assert.equal(res.factoredOutputQty, 10);
    assert.equal(res.nextSourceBatchQty, 3);
    assert.equal(res.nextSourceBatchStatus, 'ativo');
    assert.equal(res.nextSourceVariantStock, 13);
    assert.equal(res.nextTargetVariantStock, 13);
    assert.equal(res.factoredUnitCost, 8.5);
  });

  it('bloqueia fatoramento com saldo insuficiente ou fator fora de 5/10/15', () => {
    assert.throws(
      () =>
        computeBatchFactoring({
          sourceBatchQty: 2,
          sourceVariantStockQty: 10,
          targetVariantStockQty: 0,
          volumesToFactor: 3,
          factor: 5,
          sourceBatchUnitCost: 50,
          sameVariant: false,
        }),
      /Saldo insuficiente no lote/,
    );

    assert.throws(
      () =>
        computeBatchFactoring({
          sourceBatchQty: 5,
          sourceVariantStockQty: 2,
          targetVariantStockQty: 0,
          volumesToFactor: 3,
          factor: 5,
          sourceBatchUnitCost: 50,
          sameVariant: false,
        }),
      /Saldo insuficiente na variação/,
    );

    assert.throws(
      () =>
        computeBatchFactoring({
          sourceBatchQty: 5,
          sourceVariantStockQty: 5,
          targetVariantStockQty: 0,
          volumesToFactor: 1,
          factor: 20 as unknown as BatchFactorMultiple,
          sourceBatchUnitCost: 50,
          sameVariant: false,
        }),
      /múltiplos de 5/,
    );
  });

  it('gera código do lote fatorado respeitando limite de 60 caracteres do Firestore', () => {
    assert.equal(buildFactoredBatchCode('LT2612-CA15', 15), 'LT2612-CA15-F15');
    const longCode = 'L'.repeat(70);
    const built = buildFactoredBatchCode(longCode, 10);
    assert.equal(built.length, 60);
    assert.equal(built.endsWith('-F10'), true);
  });
});
