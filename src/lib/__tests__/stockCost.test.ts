import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateAbcCurve, computeMarginPercent } from '../utils.ts';
import { lotsByVariant, mixedUnitCost, stockCostBrl } from '../stockCost.ts';
import type { ProductBatch, ProductVariant } from '../../types/domain.ts';

const lot = (quantity: number, costPrice: number, variantId = 'v') => ({ variantId, quantity, costPrice }) as ProductBatch;

test('o estoque vale o que cada lote custou; só o saldo sem lote usa o custo atual', () => {
  const now = { stockQty: 11, costPrice: 150 };
  assert.equal(stockCostBrl(now, [lot(10, 100), lot(1, 150)]), 1150);
  assert.equal(stockCostBrl(now, [lot(10, 100)]), 1150);
  assert.equal(stockCostBrl(now, []), 1650);
  // Pedido do catálogo baixou o saldo sem escolher o lote.
  assert.equal(stockCostBrl({ stockQty: 5, costPrice: 150 }, [lot(10, 100)]), 500);
  assert.equal(stockCostBrl({ stockQty: 0, costPrice: 150 }, [lot(10, 100)]), 0);
});

test('abrir o saco não cria nem perde valor', () => {
  assert.equal(mixedUnitCost({ qty: 0, costBrl: 10 }, { qty: 15, costBrl: 12 }), 12);
  const mixed = mixedUnitCost({ qty: 5, costBrl: 10 }, { qty: 15, costBrl: 12 });
  assert.equal(mixed, 11.5);
  assert.equal(mixed * 20, 5 * 10 + 15 * 12);
  assert.equal(mixedUnitCost({ qty: -3, costBrl: 10 }, { qty: 15, costBrl: 12 }), 12, 'saldo negativo não entra na conta');
});

test('a curva ABC e o painel usam a mesma conta', () => {
  const variants = [{ id: 'v', productName: 'Ração', label: 'Saco', stockQty: 11, costPrice: 150 }] as ProductVariant[];
  const batches = [lot(10, 100), lot(1, 150), lot(0, 999), lot(3, 5, 'outro')];
  assert.equal(calculateAbcCurve(variants, batches)[0].stockValue, 1150);
  assert.equal(lotsByVariant(batches).get('v')?.length, 2);
});

test('margem muito negativa para no limite que o banco aceita', () => {
  assert.equal(computeMarginPercent(100, 1), -1000);
  assert.equal(computeMarginPercent(12, 14), 14.29);
});
