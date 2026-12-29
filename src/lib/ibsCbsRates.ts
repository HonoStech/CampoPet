/**
 * Alíquotas nacionais de IBS/CBS por vigência e separação do preço de prateleira em produto + tributo.
 *
 * Fontes: LC 214/2025, arts. 343, 344, 346 e 347; Resolução do Senado Federal nº 61/2026 (CBS de referência de 10,5%
 * em 2027, menos 0,1 ponto do art. 347); NT 2025.002-RTC, regras UB18-10 e UB56-20, que rejeitam alíquota diferente.
 * Início da cobrança: comunicado conjunto RFB/CGIBS de 23/12/2026, sujeito a referendo do STF. Se a data ou uma
 * alíquota mudar, é só aqui que se altera.
 */

export interface IbsCbsRates {
  ibsState: number;
  ibsCity: number;
  /** Ausente enquanto o Senado não fixa a alíquota do ano. */
  cbs?: number;
}

/** Da vigência mais nova para a mais antiga. */
const RATE_PERIODS: { from: string; until: string; rates: IbsCbsRates }[] = [
  { from: '2028-01-01', until: '2028-12-31', rates: { ibsState: 0.05, ibsCity: 0.05 } },
  { from: '2027-01-01', until: '2027-12-31', rates: { ibsState: 0.05, ibsCity: 0.05, cbs: 10.4 } },
  { from: '2026-01-01', until: '2026-12-31', rates: { ibsState: 0.1, ibsCity: 0, cbs: 0.9 } },
];

/** A partir daqui IBS e CBS somam ao total da nota, o PIS/COFINS deixa de existir e o Simples passa a informá-los. */
export const TAX_COLLECTION_START = '2027-03-01';

export const isTaxCollected = (date: string) => date >= TAX_COLLECTION_START;

export function officialIbsCbsRates(date: string): IbsCbsRates | undefined {
  return RATE_PERIODS.find((p) => date >= p.from && date <= p.until)?.rates;
}

/**
 * Data que define a tributação de uma nota. A devolução desfaz a operação original, então segue o mês da nota
 * devolvida (posições 3 a 6 da chave de acesso).
 */
export function resolveTaxDate(todayIso: string, returnedAccessKey?: string): string {
  const key = String(returnedAccessKey || '');
  return key.length === 44 ? `20${key.slice(2, 4)}-${key.slice(4, 6)}-01` : todayIso.slice(0, 10);
}

/** Classificações tributárias conferidas para o ramo, com a redução de alíquota de cada uma. */
export const IBS_CBS_CLASSES: Record<string, { text: string; reductionPercent: number }> = {
  '000001': { text: 'tributação integral', reductionPercent: 0 },
  // Anexo VIII (LC 214/2025, art. 136).
  '200035': { text: 'higiene pessoal e limpeza, redução de 60%', reductionPercent: 60 },
  // Produto agropecuário, da pesca ou florestal (art. 137).
  '200036': { text: 'produto agropecuário in natura, redução de 60%', reductionPercent: 60 },
  // Insumos agropecuários e aquícolas do Anexo IX (art. 138).
  '200038': { text: 'insumo agropecuário, redução de 60%', reductionPercent: 60 },
};

export const ibsCbsReductionPercent = (cClassTrib: string): number | undefined => IBS_CBS_CLASSES[cClassTrib]?.reductionPercent;

export interface TaxIncludedItem {
  /** Preço cheio, desconto, frete e acréscimos como o cliente vê, com os tributos dentro. */
  grossCents: number;
  discountCents: number;
  freightCents: number;
  additionsCents: number;
  /** ICMS destacado, que sai da base do IBS/CBS; 0 quando o item não destaca. */
  icmsPercent: number;
  /** Redução da base do ICMS (CST 20) e fundo de pobreza, cobrado sobre a mesma base. */
  icmsReductionPercent?: number;
  fcpPercent?: number;
  /** Redução da alíquota do IBS e da CBS. */
  reductionPercent: number;
  /** As mesmas alíquotas do destaque do item: sem alíquota oficial no ano, cada produto pode ter a sua. */
  rates: Required<IbsCbsRates>;
  /** Quando true (ex.: decisão judicial), o IBS e a CBS não entram na base de cálculo do ICMS. */
  excludeIbsCbsFromIcmsBase?: boolean;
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

export const percentOf = (cents: number, percent: number) => Math.round((cents * Math.round(percent * 10_000)) / 1_000_000);

export const effectiveIbsCbsRate = (percent: number, reductionPercent: number) =>
  Math.round(percent * (1 - reductionPercent / 100) * 10_000) / 10_000;

type IcmsRule = Pick<TaxIncludedItem, 'icmsPercent' | 'icmsReductionPercent' | 'fcpPercent'>;

/** ICMS do item como a nota destaca: a redução sai da base e o fundo de pobreza (FCP) usa a mesma base. */
export function computeIcms(cents: number, rule: IcmsRule): { baseCents: number; icmsCents: number; fcpCents: number } {
  const baseCents = rule.icmsReductionPercent ? percentOf(cents, 100 - rule.icmsReductionPercent) : cents;
  return { baseCents, icmsCents: percentOf(baseCents, rule.icmsPercent), fcpCents: percentOf(baseCents, rule.fcpPercent ?? 0) };
}

export interface CollectedItemTaxesRule {
  icmsPercent: number;
  icmsReductionPercent?: number;
  fcpPercent?: number;
  reductionPercent: number;
  rates: Required<IbsCbsRates>;
  excludeIbsCbsFromIcmsBase?: boolean;
}

export interface CollectedItemTaxes {
  icms: { baseCents: number; icmsCents: number; fcpCents: number };
  ibsCbsBaseCents: number;
  ibsStateCents: number;
  ibsCityCents: number;
  cbsCents: number;
  ibsCbsCents: number;
  totalCents: number;
}

/**
 * Calcula ICMS/FCP e IBS/CBS a partir de `baseCents` (`vProd - vDesc + vFrete + vOutro`, já com ICMS por dentro e sem IBS/CBS).
 * Por padrão (posição das SEFAZ estaduais a partir de 01/03/2027), IBS e CBS entram na base do ICMS; a loja pode optar
 * por excluí-los na tabela de impostos (ex.: decisão judicial).
 */
export function computeCollectedItemTaxes(baseCents: number, rule: CollectedItemTaxesRule): CollectedItemTaxes {
  const eff: [number, number, number] = [
    effectiveIbsCbsRate(rule.rates.ibsState, rule.reductionPercent),
    effectiveIbsCbsRate(rule.rates.ibsCity, rule.reductionPercent),
    effectiveIbsCbsRate(rule.rates.cbs, rule.reductionPercent),
  ];
  const ibsFor = (net: number) => {
    const ibsCbsBaseCents = Math.max(0, net);
    const ibsStateCents = percentOf(ibsCbsBaseCents, eff[0]);
    const ibsCityCents = percentOf(ibsCbsBaseCents, eff[1]);
    const cbsCents = percentOf(ibsCbsBaseCents, eff[2]);
    return {
      ibsCbsBaseCents,
      ibsStateCents,
      ibsCityCents,
      cbsCents,
      ibsCbsCents: ibsStateCents + ibsCityCents + cbsCents,
    };
  };

  if (rule.excludeIbsCbsFromIcmsBase) {
    const icms = computeIcms(baseCents, rule);
    const ibs = ibsFor(baseCents - icms.icmsCents - icms.fcpCents);
    return { icms, ...ibs, totalCents: baseCents + ibs.ibsCbsCents };
  }

  const sIcms = ((rule.icmsPercent + (rule.fcpPercent ?? 0)) / 100) * (1 - (rule.icmsReductionPercent ?? 0) / 100);
  const sIbs = (eff[0] + eff[1] + eff[2]) / 100;
  const icmsEst = Math.round((baseCents * sIcms * (1 + sIbs)) / (1 + sIcms * sIbs));
  const evalAt = (k: number) => {
    const icms = computeIcms(baseCents + k, rule);
    const ibs = ibsFor(baseCents - icms.icmsCents - icms.fcpCents);
    return { k, gap: Math.abs(ibs.ibsCbsCents - k), result: { icms, ...ibs, totalCents: baseCents + ibs.ibsCbsCents } };
  };
  const first = evalAt(ibsFor(baseCents - icmsEst).ibsCbsCents);
  if (first.gap === 0) return first.result;
  const second = evalAt(first.result.ibsCbsCents);
  if (second.gap === 0) return second.result;
  const mid = evalAt(Math.round((first.k + second.k) / 2));
  const best = [second, mid, first].reduce((acc, cur) => (cur.gap < acc.gap ? cur : acc));
  return best.result;
}

/**
 * O preço anunciado ao consumidor já inclui os tributos, mas a nota leva o produto sem IBS/CBS e soma os dois por fora.
 * Devolve os valores da nota cujo total é o que o cliente pagou, um centavo abaixo (raramente dois) quando o arredondamento
 * não permite o valor exato; nunca acima, porque a SEFAZ rejeita pagamento menor que o total (rejeição 865).
 */
export function splitTaxIncludedItems(items: TaxIncludedItem[]): TaxExclusiveItem[] {
  const work = items.map((it) => {
    const target = it.grossCents - it.discountCents + it.freightCents + it.additionsCents;
    const effSum =
      effectiveIbsCbsRate(it.rates.ibsState, it.reductionPercent) +
      effectiveIbsCbsRate(it.rates.ibsCity, it.reductionPercent) +
      effectiveIbsCbsRate(it.rates.cbs, it.reductionPercent);
    const totalFor = (base: number) => computeCollectedItemTaxes(base, it).totalCents;
    const sIcms = ((it.icmsPercent + (it.fcpPercent ?? 0)) / 100) * (1 - (it.icmsReductionPercent ?? 0) / 100);
    const sIbs = effSum / 100;
    const factor = it.excludeIbsCbsFromIcmsBase ? 1 + (1 - sIcms) * sIbs : (1 + sIbs) / (1 + sIcms * sIbs);
    let base = Math.round(target / factor);
    while (totalFor(base) > target) base -= 1;
    while (totalFor(base + 1) <= target) base += 1;
    return { it, target, totalFor, base };
  });

  // O centavo que faltar em um item pode ser coberto por outro.
  let missing = work.reduce((sum, w) => sum + w.target - w.totalFor(w.base), 0);
  for (const w of work) {
    if (w.target <= 0) continue;
    const step = w.totalFor(w.base + 1) - w.totalFor(w.base);
    if (missing >= step) {
      w.base += 1;
      missing -= step;
    }
  }

  return work.map(({ it, target, totalFor, base }) => {
    if (target <= 0) {
      const productCents = Math.max(0, it.grossCents);
      const discountCents = Math.min(productCents, Math.max(0, it.discountCents));
      return { productCents, discountCents, freightCents: 0, additionsCents: 0, baseCents: 0, totalCents: 0 };
    }
    const scale = base / target;
    const discountCents = Math.round(it.discountCents * scale);
    let freightCents = Math.round(it.freightCents * scale);
    let additionsCents = Math.round(it.additionsCents * scale);
    // Garante freight + additions <= base para que productCents >= discountCents (evita rejeição 483: vDesc > vProd).
    let overflow = freightCents + additionsCents - base;
    if (overflow > 0) {
      const cutAdd = Math.min(additionsCents, overflow);
      additionsCents -= cutAdd;
      overflow -= cutAdd;
      const cutFreight = Math.min(freightCents, overflow);
      freightCents -= cutFreight;
    }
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
