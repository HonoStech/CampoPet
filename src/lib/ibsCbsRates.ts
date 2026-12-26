/**
 * Alíquotas nacionais de IBS/CBS por ano e separação do preço de prateleira em produto + tributo.
 *
 * Fontes: LC 214/2025, arts. 343, 344, 346 e 347; Resolução do Senado Federal nº 61/2026 (CBS de referência de 10,5%
 * em 2027, menos 0,1 ponto do art. 347); NT 2025.002-RTC, regras UB18-10 e UB56-20, que rejeitam alíquota diferente.
 */

export interface IbsCbsRates {
  ibsState: number;
  ibsCity: number;
  /** Ausente enquanto o Senado não fixa a alíquota do ano. */
  cbs?: number;
}

const OFFICIAL_RATES: Record<number, IbsCbsRates> = {
  2026: { ibsState: 0.1, ibsCity: 0, cbs: 0.9 },
  2027: { ibsState: 0.05, ibsCity: 0.05, cbs: 10.4 },
  2028: { ibsState: 0.05, ibsCity: 0.05 },
};

/** Primeiro ano em que IBS e CBS somam ao total da nota e o PIS/COFINS deixa de existir. */
export const FIRST_FULL_CBS_YEAR = 2027;

export function officialIbsCbsRates(year: number): IbsCbsRates | undefined {
  return OFFICIAL_RATES[year];
}

/**
 * Ano da tributação de uma nota. A devolução desfaz a operação original, então segue o ano da nota devolvida
 * (posições 3 e 4 da chave de acesso).
 */
export function resolveTaxYear(todayIso: string, returnedAccessKey?: string): number {
  const key = String(returnedAccessKey || '');
  return key.length === 44 ? 2000 + Number(key.slice(2, 4)) : Number(todayIso.slice(0, 4));
}

/** Redução de alíquota por classificação tributária; só as conferidas para o ramo. */
const REDUCTION_BY_CLASS: Record<string, number> = {
  '000001': 0,
  // Insumos agropecuários e aquícolas do Anexo IX (LC 214/2025, art. 138).
  '200038': 60,
};

export function ibsCbsReductionPercent(cClassTrib: string): number | undefined {
  return REDUCTION_BY_CLASS[cClassTrib];
}

export interface TaxIncludedItem {
  /** Preço cheio, desconto, frete e acréscimos como o cliente vê, com os tributos dentro. */
  grossCents: number;
  discountCents: number;
  freightCents: number;
  additionsCents: number;
  /** ICMS destacado, que sai da base do IBS/CBS; 0 quando o item não destaca. */
  icmsPercent: number;
  reductionPercent: number;
}

export interface TaxExclusiveItem {
  productCents: number;
  discountCents: number;
  freightCents: number;
  additionsCents: number;
  /** Produto - desconto + frete + acréscimos. */
  baseCents: number;
  /** Base mais IBS e CBS: quanto o item pesa no total da nota. */
  totalCents: number;
}

const percentOf = (cents: number, percent: number) => Math.round((cents * Math.round(percent * 10_000)) / 1_000_000);

/**
 * O preço anunciado ao consumidor já inclui os tributos, mas a nota leva o produto sem IBS/CBS e soma os dois por fora.
 * Devolve os valores da nota cujo total é o que o cliente pagou, no máximo um centavo abaixo quando o arredondamento
 * não permite o valor exato; nunca acima, porque a SEFAZ rejeita pagamento menor que o total (rejeição 865).
 */
export function splitTaxIncludedItems(items: TaxIncludedItem[], rates: Required<IbsCbsRates>): TaxExclusiveItem[] {
  const work = items.map((it) => {
    const target = it.grossCents - it.discountCents + it.freightCents + it.additionsCents;
    const keep = 1 - it.reductionPercent / 100;
    const effective = [rates.ibsState, rates.ibsCity, rates.cbs].map((p) => p * keep);
    const totalFor = (base: number) => {
      const taxable = base - percentOf(base, it.icmsPercent);
      return base + effective.reduce((sum, p) => sum + percentOf(taxable, p), 0);
    };
    const factor = 1 + (1 - it.icmsPercent / 100) * (effective.reduce((a, b) => a + b, 0) / 100);
    let base = Math.round(target / factor);
    while (totalFor(base) > target) base -= 1;
    while (totalFor(base + 1) <= target) base += 1;
    return { it, target, totalFor, base };
  });

  // O centavo que faltar em um item pode ser coberto por outro.
  let missing = work.reduce((sum, w) => sum + w.target - w.totalFor(w.base), 0);
  for (const w of work) {
    const step = w.totalFor(w.base + 1) - w.totalFor(w.base);
    if (missing >= step) {
      w.base += 1;
      missing -= step;
    }
  }

  return work.map(({ it, target, totalFor, base }) => {
    const scale = target > 0 ? base / target : 0;
    const discountCents = Math.round(it.discountCents * scale);
    const freightCents = Math.round(it.freightCents * scale);
    const additionsCents = Math.round(it.additionsCents * scale);
    return {
      productCents: base + discountCents - freightCents - additionsCents,
      discountCents,
      freightCents,
      additionsCents,
      baseCents: base,
      totalCents: totalFor(base),
    };
  });
}
