import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeCollectedItemTaxes,
  effectiveIbsCbsRate,
  ibsCbsReductionPercent,
  isTaxCollected,
  officialIbsCbsRates,
  percentOf,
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

/** Conta independente sem IBS/CBS na base do ICMS (opção de exclusão / liminar). */
function noteTotalExcluded(base: number, icms: number, reduction: number): number {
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

test('em 2027 o IBS e a CBS entram na base do ICMS por padrão (referência SEFA-PR/Caneva e R$ 300 a 18%)', () => {
  const [sefaPr] = splitTaxIncludedItems([item(12_557, { icmsPercent: 12 })]);
  assert.deepEqual([sefaPr.productCents, sefaPr.totalCents], [11_507, 12_557]);
  const taxesPr = computeCollectedItemTaxes(sefaPr.baseCents, { icmsPercent: 12, reductionPercent: 0, rates: R2027 });
  assert.deepEqual(
    [taxesPr.icms.baseCents, taxesPr.icms.icmsCents, taxesPr.ibsCbsBaseCents, taxesPr.ibsStateCents, taxesPr.ibsCityCents, taxesPr.cbsCents, taxesPr.totalCents],
    [12_557, 1_507, 10_000, 5, 5, 1_040, 12_557],
  );

  const [sale300] = splitTaxIncludedItems([item(30_000, { icmsPercent: 18 })]);
  assert.deepEqual([sale300.productCents, sale300.totalCents], [27_663, 30_000]);
  const taxes300 = computeCollectedItemTaxes(sale300.baseCents, { icmsPercent: 18, reductionPercent: 0, rates: R2027 });
  assert.deepEqual(
    [taxes300.icms.baseCents, taxes300.icms.icmsCents, taxes300.ibsCbsBaseCents, taxes300.totalCents],
    [30_000, 5_400, 22_263, 30_000],
  );
});

test('CST 20 com redução de base e FCP aplica a redução sobre a base com IBS e CBS (Parecer SEFAZ-ES 770/2026)', () => {
  const rule = { icmsPercent: 20, icmsReductionPercent: 60, fcpPercent: 2, reductionPercent: 0, rates: R2027 };
  const [split] = splitTaxIncludedItems([item(20_000, rule)]);
  const taxes = computeCollectedItemTaxes(split.baseCents, rule);
  assert.equal(taxes.totalCents, split.totalCents);
  assert.ok(split.totalCents <= 20_000 && 20_000 - split.totalCents <= 1);
  assert.equal(taxes.icms.baseCents, percentOf(split.baseCents + taxes.ibsCbsCents, 40));
  assert.equal(taxes.icms.icmsCents, percentOf(taxes.icms.baseCents, 20));
  assert.equal(taxes.icms.fcpCents, percentOf(taxes.icms.baseCents, 2));
  assert.equal(taxes.ibsCbsBaseCents, split.baseCents - taxes.icms.icmsCents - taxes.icms.fcpCents);
});

test('o preço de prateleira vira produto + IBS/CBS sem passar do valor pago (com e sem inclusão na base do ICMS)', () => {
  const [plain] = splitTaxIncludedItems([item(11_050)]);
  assert.deepEqual([plain.productCents, plain.totalCents], [10_000, 11_050]);
  const [reducedExcluded] = splitTaxIncludedItems([item(10_000, { reductionPercent: 60, icmsPercent: 18, excludeIbsCbsFromIcmsBase: true })]);
  assert.equal(noteTotalExcluded(reducedExcluded.baseCents, 18, 60), reducedExcluded.totalCents);

  for (const excludeIbsCbsFromIcmsBase of [false, true]) {
    for (const icms of [0, 12, 18, 20.5]) {
      for (const reduction of [0, 60]) {
        const effIbs = effectiveIbsCbsRate(0.05, reduction);
        const effCbs = effectiveIbsCbsRate(10.4, reduction);
        for (let price = 1; price <= 30_000; price += 37) {
          const rule = { icmsPercent: icms, reductionPercent: reduction, rates: R2027, excludeIbsCbsFromIcmsBase };
          const [r] = splitTaxIncludedItems([item(price, rule)]);
          const t = computeCollectedItemTaxes(r.baseCents, rule);
          assert.equal(r.totalCents, t.totalCents, `${price}/${icms}/${reduction}/${excludeIbsCbsFromIcmsBase}`);
          assert.equal(t.icms.icmsCents, percentOf(t.icms.baseCents, icms));
          assert.equal(t.ibsCbsBaseCents, r.baseCents - t.icms.icmsCents - t.icms.fcpCents);
          assert.equal(t.ibsStateCents, percentOf(t.ibsCbsBaseCents, effIbs));
          assert.equal(t.ibsCityCents, percentOf(t.ibsCbsBaseCents, effIbs));
          assert.equal(t.cbsCents, percentOf(t.ibsCbsBaseCents, effCbs));
          if (excludeIbsCbsFromIcmsBase) {
            assert.equal(t.icms.baseCents, r.baseCents);
            assert.equal(r.totalCents, noteTotalExcluded(r.baseCents, icms, reduction));
          } else {
            assert.ok(Math.abs(t.icms.baseCents - r.totalCents) <= 1, `${price}: base ${t.icms.baseCents} vs total ${r.totalCents}`);
          }
          assert.ok(r.totalCents <= price && price - r.totalCents <= 2, `${price}: ${r.totalCents}`);
        }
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

test('desconto total com frete ou acréscimo nunca deixa vDesc maior que vProd (rejeição 483)', () => {
  const [withFreight] = splitTaxIncludedItems([
    {
      grossCents: 1,
      discountCents: 1,
      freightCents: 100,
      additionsCents: 100,
      icmsPercent: 18,
      reductionPercent: 0,
      rates: { ibsState: 0.05, ibsCity: 0.05, cbs: 10.4 },
    },
  ]);
  assert.ok(withFreight.productCents >= withFreight.discountCents, 'vProd deve ser >= vDesc');
  assert.equal(
    withFreight.productCents - withFreight.discountCents + withFreight.freightCents + withFreight.additionsCents,
    withFreight.baseCents,
  );

  const [zeroed] = splitTaxIncludedItems([
    {
      grossCents: 500,
      discountCents: 500,
      freightCents: 0,
      additionsCents: 0,
      icmsPercent: 18,
      reductionPercent: 0,
      rates: { ibsState: 0.05, ibsCity: 0.05, cbs: 10.4 },
    },
  ]);
  assert.deepEqual([zeroed.productCents, zeroed.discountCents, zeroed.totalCents], [500, 500, 0]);
});

test('o centavo redistribuído nunca vai para item que saiu de graça', () => {
  const rates = { ibsState: 0.05, ibsCity: 0.05, cbs: 10.4 };
  const free = item(100, { discountCents: 100, rates });
  const cheap = item(5, { rates });
  const total = splitTaxIncludedItems([free, free, free, cheap, cheap, cheap]).reduce((sum, line) => sum + line.totalCents, 0);
  assert.equal(total, 14, 'a nota fica a um centavo dos 15 que o cliente pagou');
});
