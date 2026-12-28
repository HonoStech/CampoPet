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

type IcmsRule = Pick<TaxIncludedItem, 'icmsPercent' | 'icmsReductionPercent' | 'fcpPercent'>;

/** ICMS do item como a nota destaca: a redução sai da base e o fundo de pobreza (FCP) usa a mesma base. */
export function computeIcms(cents: number, rule: IcmsRule): { baseCents: number; icmsCents: number; fcpCents: number } {
  const baseCents = rule.icmsReductionPercent ? percentOf(cents, 100 - rule.icmsReductionPercent) : cents;
  return { baseCents, icmsCents: percentOf(baseCents, rule.icmsPercent), fcpCents: percentOf(baseCents, rule.fcpPercent ?? 0) };
}

/**
 * O preço anunciado ao consumidor já inclui os tributos, mas a nota leva o produto sem IBS/CBS e soma os dois por fora.
 * Devolve os valores da nota cujo total é o que o cliente pagou, no máximo um centavo abaixo quando o arredondamento
 * não permite o valor exato; nunca acima, porque a SEFAZ rejeita pagamento menor que o total (rejeição 865).
 */
export function splitTaxIncludedItems(items: TaxIncludedItem[]): TaxExclusiveItem[] {
  const work = items.map((it) => {
    const target = it.grossCents - it.discountCents + it.freightCents + it.additionsCents;
    const keep = 1 - it.reductionPercent / 100;
    const effective = [it.rates.ibsState, it.rates.ibsCity, it.rates.cbs].map((p) => p * keep);
    const totalFor = (base: number) => {
      const { icmsCents, fcpCents } = computeIcms(base, it);
      return base + effective.reduce((sum, p) => sum + percentOf(base - icmsCents - fcpCents, p), 0);
    };
    const icmsShare = ((it.icmsPercent + (it.fcpPercent ?? 0)) / 100) * (1 - (it.icmsReductionPercent ?? 0) / 100);
    const factor = 1 + (1 - icmsShare) * (effective.reduce((a, b) => a + b, 0) / 100);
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
