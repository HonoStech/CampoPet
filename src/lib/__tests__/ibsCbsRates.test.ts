import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ibsCbsReductionPercent,
  isTaxCollected,
  officialIbsCbsRates,
  resolveTaxDate,
  splitTaxIncludedItems,
  type TaxIncludedItem,
} from '../ibsCbsRates.ts';
import { computeRegularRegimeIbsCbs } from '../fiscalAutomation.ts';

const R2027 = { ibsState: 0.05, ibsCity: 0.05, cbs: 10.4 };
const item = (grossCents: number, extra: Partial<TaxIncludedItem> = {}): TaxIncludedItem => ({
  grossCents,
  discountCents: 0,
  freightCents: 0,
  additionsCents: 0,
  icmsPercent: 0,
  reductionPercent: 0,
  rates: R2027,
  ...extra,
});

/** Conta independente, na ordem descrita pela NT: ICMS sai da base e cada tributo é arredondado. */
function noteTotal(base: number, icms: number, reduction: number): number {
  const r2 = (n: number) => Math.round((n + 1e-9) * 100) / 100;
  const value = base / 100;
  const taxable = r2(value - r2((value * icms) / 100));
  const keep = 1 - reduction / 100;
  return Math.round((value + r2((taxable * 0.05 * keep) / 100) * 2 + r2((taxable * 10.4 * keep) / 100)) * 100);
}

test('alíquotas oficiais de IBS/CBS por ano', () => {
  assert.deepEqual(officialIbsCbsRates('2026-12-31'), { ibsState: 0.1, ibsCity: 0, cbs: 0.9 });
  assert.deepEqual(officialIbsCbsRates('2027-01-01'), R2027);
  assert.equal(officialIbsCbsRates('2028-01-01')?.cbs, undefined);
  assert.equal(officialIbsCbsRates('2030-01-01'), undefined);
  // Em janeiro e fevereiro de 2027 o destaque é teste: as alíquotas mudam, a cobrança não.
  assert.deepEqual(['2027-01-01', '2027-02-28', '2027-03-01'].map(isTaxCollected), [false, false, true]);
});

test('devolução segue o mês da nota devolvida', () => {
  const key = `35${'2612'}${'0'.repeat(38)}`;
  assert.equal(resolveTaxDate('2027-03-10', key), '2026-12-01');
  assert.equal(resolveTaxDate('2027-03-10'), '2027-03-10');
});

test('a alíquota oficial do ano substitui a do cadastro; 0,9% não vale depois do ano-teste', () => {
  const of = (year: number, cbs = 0.9) =>
    computeRegularRegimeIbsCbs({ taxRegime: 'regime_regular', itemNetCents: 10_000, storeIbsPercent: 0.1, storeCbsPercent: cbs, taxDate: `${year}-01-01` });
  assert.deepEqual([of(2026)?.pCBS, of(2027)?.pIBS, of(2027)?.pCBS], [0.9, 0.1, 10.4]);
  assert.throws(() => of(2028), /IBS e CBS/);
  assert.equal(of(2028, 10.7)?.pCBS, 10.7);
});

test('o preço de prateleira vira produto + IBS/CBS sem passar do valor pago', () => {
  const [plain] = splitTaxIncludedItems([item(11_050)]);
  assert.deepEqual([plain.productCents, plain.totalCents], [10_000, 11_050]);
  const [reduced] = splitTaxIncludedItems([item(10_000, { reductionPercent: 60, icmsPercent: 18 })]);
  assert.equal(noteTotal(reduced.baseCents, 18, 60), reduced.totalCents);

  for (const icms of [0, 12, 18, 20.5]) {
    for (const reduction of [0, 60]) {
      for (let price = 1; price <= 30_000; price += 37) {
        const [r] = splitTaxIncludedItems([item(price, { icmsPercent: icms, reductionPercent: reduction })]);
        assert.equal(r.totalCents, noteTotal(r.baseCents, icms, reduction), `${price}/${icms}/${reduction}`);
        assert.ok(r.totalCents <= price && price - r.totalCents <= 2, `${price}: ${r.totalCents}`);
      }
    }
  }
});

test('desconto, frete e acréscimo continuam somando o total pago', () => {
  const items = [
    item(25_990, { discountCents: 1_300, freightCents: 800, icmsPercent: 18 }),
    item(1_999, { additionsCents: 150, reductionPercent: 60 }),
    item(4_575),
  ];
  const paid = items.reduce((sum, i) => sum + i.grossCents - i.discountCents + i.freightCents + i.additionsCents, 0);
  const out = splitTaxIncludedItems(items);
  for (const r of out) assert.equal(r.baseCents, r.productCents - r.discountCents + r.freightCents + r.additionsCents);
  const total = out.reduce((sum, r) => sum + r.totalCents, 0);
  assert.ok(total <= paid && paid - total <= 1, `${paid} x ${total}`);
});

test('itens com alíquotas diferentes são separados cada um com a sua', () => {
  const rates = (cbs: number) => ({ ibsState: 0.05, ibsCity: 0.05, cbs });
  const [low, high] = splitTaxIncludedItems([item(10_000, { rates: rates(5) }), item(10_000, { rates: rates(10) })]);
  assert.deepEqual([low.baseCents, high.baseCents], [9_514, 9_082]);
  assert.ok(20_000 - low.totalCents - high.totalCents <= 1 && low.totalCents + high.totalCents <= 20_000);
});

test('reduções conferidas: 000001 integral e 200038 com 60%', () => {
  assert.deepEqual([ibsCbsReductionPercent('000001'), ibsCbsReductionPercent('200038'), ibsCbsReductionPercent('200999')], [0, 60, undefined]);
});
