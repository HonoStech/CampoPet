/**
 * O que a nota do fornecedor prova sobre cada item: quanto custou, quantas unidades vieram e o que se sabe dos
 * impostos. A alíquota da compra serve ao custo e nunca vira alíquota de venda.
 *
 * Fontes (docs/fiscal-fontes.md): RIR, Decreto 9.580/2018, art. 301 (custo); LC 123/2006, art. 23 (o Simples não toma
 * crédito); LC 87/1996, art. 20 (crédito do ICMS); Lei 10.637/2002, art. 3º (crédito do PIS no lucro real);
 * LC 214/2025, art. 47 (crédito do IBS e da CBS); NT 2023.004 da NF-e (desoneração que abate do total).
 */
import type { PisCofinsKind, TaxGroupKey, TaxRegime } from '../types/domain.ts';
import { isTaxCollected } from './ibsCbsRates.ts';
import { digitsOf, isHumanHygieneNcm, lawPisCofins } from './itemTaxes.ts';
import type { ParsedNfeItem } from './nfeXmlParser.ts';
import { formatBRL } from './utils.ts';

const ST_PAID_BEFORE = new Set(['60', '500']);
/** Situações em que o fornecedor tributou normalmente, sem substituição. */
const NO_ST = new Set(['00', '20', '51', '101', '102']);

export interface PurchaseCostOptions {
  regime: TaxRegime;
  profit?: 'presumido' | 'real';
  issuedAt: string;
  /** Item que a loja revende pagando PIS e COFINS: só ele dá crédito no lucro real. */
  hasPisCofinsCredit: boolean;
}

export const roundTo = (value: number, places: number) => {
  const scale = 10 ** places;
  return Math.round((value + Number.EPSILON) * scale) / scale;
};
const REAL_PROFIT_PIS = 1.65;
const REAL_PROFIT_COFINS = 7.6;

/** Custo total do item: tudo o que a loja pagou, menos o imposto que o regime regular recupera. */
export function purchaseCostBrl(item: ParsedNfeItem, options: PurchaseCostOptions): number {
  const { taxes } = item;
  const collectsIbsCbs = isTaxCollected(options.issuedAt.slice(0, 10));
  const goods = item.totalBrl - item.discountBrl - taxes.icmsReliefBrl + item.freightBrl + item.insuranceBrl + item.otherBrl;
  const gross = goods + taxes.ipiBrl + taxes.icmsStBrl + taxes.importBrl + (collectsIbsCbs ? taxes.ibsCbsBrl : 0);
  if (options.regime !== 'regime_regular') return roundTo(gross, 2);

  const hasSt = taxes.icmsStBrl > 0 || ST_PAID_BEFORE.has(taxes.situation);
  const icms = hasSt ? 0 : taxes.icmsBrl + taxes.simplesCreditBrl;
  const takesPisCofins = options.profit === 'real' && options.hasPisCofinsCredit && !collectsIbsCbs;
  const base = goods - icms;
  const pisCofins = takesPisCofins ? roundTo((base * REAL_PROFIT_PIS) / 100, 2) + roundTo((base * REAL_PROFIT_COFINS) / 100, 2) : 0;
  return roundTo(Math.max(0, gross - icms - pisCofins - (collectsIbsCbs ? taxes.ibsCbsBrl : 0)), 2);
}

export interface StockUnits {
  /** Quantas unidades da loja há em cada unidade da nota. */
  factor: number;
  /** Pergunta para a loja, quando a nota não prova o número. */
  question?: string;
}

/** Um quilo de saco de 15 kg é 0,0666… saco: a conta por embalagem precisa de muitas casas. */
export const FACTOR_PLACES = 10;
export const isWeight = (unit: string) => /^(KG|KGS|QUILO|QUILOS)$/.test(unit.trim().toUpperCase());
/** Peso da embalagem escrito no nome: "saco 22,5 kg". */
const namedWeight = (name: string) => Number((/(\d{1,4}(?:[.,]\d{1,3})?)\s?KG\b/i.exec(name)?.[1] ?? '0').replace(',', '.'));
/** "Para cães de 10 a 20 kg" é o peso do animal. */
const ANIMAL_WEIGHT = /\bAT[EÉ]\b|\d\s?(?:KG)?\s?(?:A|-|\/)\s?\d+(?:[.,]\d+)?\s?KG\b/i;

/** Peso de uma embalagem fechada que entra pela nota; zero quando a nota não prova. */
export function packageWeightKg(item: Pick<ParsedNfeItem, 'name' | 'unit'>, unitsPerPackage: number): number {
  if (isWeight(item.unit)) return roundTo(1 / unitsPerPackage, 3);
  return unitsPerPackage === 1 && !ANIMAL_WEIGHT.test(item.name) ? namedWeight(item.name) : 0;
}
/** Peso, volume e medida não dizem quantas embalagens vieram. */
const MEASURE_UNIT = /^(KGS?|QUILOS?|GR?S?|TON|T|L|LTS?|LITROS?|ML|MT?S?|M[23]|CM)$/;
const PACKAGE_UNIT = /^(CX|CXA|CAIXA|FD|FARDO|PCT|PCTE|PACOTE|DP|DISPLAY|DZ|DUZIA|KIT|BDJ|EMB|MC|MACO|RL|PALLET|PLT)\d*$/;
const PACKAGE_TEXT = /\bC\/\s?(\d{1,4})\b|\b(\d{1,3})\s?X\s?\d+(?:[.,]\d+)?\s?(?:G|GR|KG|ML|L|LT)\b|\bCOM\s(\d{1,4})\sUN/i;
/** Código de caixa fechada: 14 dígitos sem zero à esquerda. */
const CASE_BARCODE = /^[1-9]\d{13}$/;

export const sameBarcode = (a: unknown, b: unknown) => {
  const code = digitsOf(a).replace(/^0+/, '');
  return code !== '' && code === digitsOf(b).replace(/^0+/, '');
};

/** Unidades de varejo que a nota declara em cada unidade comprada. */
function notedUnits(item: ParsedNfeItem): number {
  if (!(item.unitQuantity > 0) || MEASURE_UNIT.test(item.unitName.trim().toUpperCase())) return 1;
  return roundTo(item.unitQuantity / item.quantity, FACTOR_PLACES);
}

/** A resposta guardada vale enquanto a nota não mostrar outro número. */
const isStillTrue = (confirmed: number, noted: number) => noted === 1 || Math.abs(noted - confirmed) < 0.0001;

/** Produto vendido por peso: o estoque conta quilos. */
export function resolveStockWeight(item: ParsedNfeItem, confirmedFactor?: number): StockUnits {
  if (isWeight(item.unit)) return { factor: 1 };
  const noted = isWeight(item.unitName) && item.unitQuantity > 0 ? roundTo(item.unitQuantity / item.quantity, FACTOR_PLACES) : undefined;
  const question = `1 ${item.unit} de "${item.name}" tem quantos quilos? Na sua loja, este produto é vendido por peso.`;
  if (confirmedFactor) return isStillTrue(confirmedFactor, noted ?? 1) ? { factor: confirmedFactor } : { factor: noted!, question };
  return noted ? { factor: noted } : { factor: namedWeight(item.name) || 1, question };
}

/** O fornecedor cobrou por quilo. Sem embalagem conhecida, é produto que a loja também vende por quilo. */
function unitsOfWeight(item: ParsedNfeItem, known: KnownUnits): StockUnits {
  const noted = notedUnits(item);
  if (known.confirmedFactor && isStillTrue(known.confirmedFactor, noted)) return { factor: known.confirmedFactor };
  if (noted !== 1 && sameBarcode(known.barcode, item.unitGtin)) return { factor: noted };
  const packWeightKg = known.packWeightKg || namedWeight(item.name);
  if (noted === 1 && !known.isInStore && !packWeightKg) return { factor: 1 };
  return {
    factor: noted === 1 && packWeightKg > 0 ? roundTo(1 / packWeightKg, FACTOR_PLACES) : noted,
    question: `"${item.name}" veio cobrado por quilo. Quantas embalagens chegaram nesta nota?`,
  };
}

export interface KnownUnits {
  barcode?: string;
  /** Resposta que a loja já deu para este item do fornecedor. */
  confirmedFactor?: number;
  /** Peso da embalagem no cadastro da loja. */
  packWeightKg?: number;
  /** O item já tem produto na loja, e ele não é vendido por quilo. */
  isInStore?: boolean;
}

/**
 * Caixa vira unidade só com prova: o código de barras da unidade é o da loja, ou a loja já respondeu para aquele
 * item do fornecedor. Sem prova, pergunta.
 */
export function resolveStockUnits(item: ParsedNfeItem, known: KnownUnits): StockUnits {
  if (isWeight(item.unit)) return unitsOfWeight(item, known);
  const noted = notedUnits(item);
  const question = `1 ${item.unit} de "${item.name}" são quantas unidades na sua loja?`;
  if (known.confirmedFactor) {
    return isStillTrue(known.confirmedFactor, noted) ? { factor: known.confirmedFactor } : { factor: noted, question };
  }
  if (sameBarcode(known.barcode, item.gtin)) return { factor: 1 };
  if (sameBarcode(known.barcode, item.unitGtin)) return Number.isInteger(noted) ? { factor: noted } : { factor: noted, question };
  // A nota traz a menor embalagem de varejo com código de barras. Se é a própria embalagem, não há o que dividir.
  if (noted === 1 && sameBarcode(item.gtin, item.unitGtin) && !CASE_BARCODE.test(item.gtin)) return { factor: 1 };

  const hint = PACKAGE_TEXT.exec(item.name);
  const isPackage = PACKAGE_UNIT.test(item.unit.trim().toUpperCase());
  if (noted === 1 && !hint && !isPackage) return { factor: 1 };
  const named = isPackage ? Number(hint?.[1] ?? hint?.[2] ?? hint?.[3] ?? 1) : 1;
  return { factor: noted === 1 ? named : noted, question };
}

/** Código de barras da unidade que fica na loja; vazio quando a nota não o traz. */
export function stockBarcode(item: ParsedNfeItem, factor: number): string {
  const noted = notedUnits(item);
  if (factor === 1) return item.gtin || (noted === 1 ? item.unitGtin : '');
  return noted === factor && !CASE_BARCODE.test(item.unitGtin) ? item.unitGtin : '';
}

/** Custo muito diferente do que a loja pagava costuma ser caixa lançada como unidade, ou o contrário. */
export function costJumpQuestion(item: ParsedNfeItem, unitCostBrl: number, currentCostBrl: number): string | undefined {
  if (!(unitCostBrl > 0) || !(currentCostBrl > 0)) return undefined;
  const ratio = unitCostBrl / currentCostBrl;
  if (ratio > 0.55 && ratio < 1.8) return undefined;
  return `O custo de "${item.name}" passou de ${formatBRL(currentCostBrl)} para ${formatBRL(unitCostBrl)} por unidade. Confira quantas unidades vêm em 1 ${item.unit}.`;
}

/** O total dos itens fecha com o da nota: prova de que nenhum valor ficou de fora do custo. */
export function closesWithNoteTotal(items: ParsedNfeItem[], issuedAt: string, totalsBrl: number[]): boolean {
  if (totalsBrl.length === 0) return true;
  const paid = { regime: 'simples_nacional' as const, issuedAt, hasPisCofinsCredit: false };
  const sum = items.filter((item) => item.countsInTotal).reduce((acc, item) => acc + purchaseCostBrl(item, paid), 0);
  return totalsBrl.some((total) => Math.abs(total - sum) <= 0.01 * items.length + 0.005);
}

export interface PurchaseTaxes {
  /** ICMS-ST: `true` já pago, `false` não cobrado, ausente quando a nota não prova nada. */
  stPaid?: boolean;
  cest: string;
  origin: string;
  notices: string[];
}

/** O produto importado pelo fornecedor passa a ser "adquirido no mercado interno" quando a loja o revende. */
const RESALE_ORIGIN: Record<string, string> = { '1': '2', '6': '7' };
const SUPPLIER_PIS_COFINS: Record<string, PisCofinsKind> = {
  '01': 'tributado',
  '02': 'monofasico',
  '03': 'monofasico',
  '04': 'monofasico',
  '06': 'aliquota_zero',
};

export function readPurchaseTaxes(item: ParsedNfeItem, route: { supplierUf: string; storeUf: string; group: TaxGroupKey | null }): PurchaseTaxes {
  const { situation, icmsStBrl, origin, pisCofinsSituation } = item.taxes;
  const notices: string[] = [];
  const isSameUf = route.supplierUf === route.storeUf;
  let stPaid: boolean | undefined;
  if (icmsStBrl > 0) stPaid = true;
  else if (isSameUf && ST_PAID_BEFORE.has(situation)) stPaid = true;
  else if (isSameUf && NO_ST.has(situation)) stPaid = false;
  else if (!isSameUf && ST_PAID_BEFORE.has(situation)) {
    notices.push(`O ICMS-ST desta nota foi pago ao estado do fornecedor (${route.supplierUf}). Veja com o contador se falta recolher para ${route.storeUf}.`);
  }

  const ncm = digitsOf(item.ncm);
  const cest = digitsOf(item.cest);
  const isVetMedicine = /^300[1-4]/.test(ncm);
  const noted = SUPPLIER_PIS_COFINS[pisCofinsSituation];
  const byLaw = route.group ? lawPisCofins(ncm, route.group) : 'tributado';
  if (noted && noted !== byLaw && noted !== 'tributado') {
    notices.push(noted === 'monofasico' && isHumanHygieneNcm(ncm)
      ? 'O fornecedor informou PIS e COFINS já pagos na indústria. Para a Receita Federal, isso não vale para higiene de animal. Se o produto for de uso humano, confirme com o contador e ajuste.'
      : 'O fornecedor informou um PIS/COFINS diferente do que a lei prevê para este NCM. Confira o NCM com o contador.');
  }
  return {
    ...(stPaid === undefined ? {} : { stPaid }),
    // Todo CEST de medicamento exclui o uso veterinário.
    cest: cest.length === 7 && !(isVetMedicine && cest.startsWith('13')) ? cest : '',
    origin: RESALE_ORIGIN[origin] ?? origin,
    notices,
  };
}
