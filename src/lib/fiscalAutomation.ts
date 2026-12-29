import type {
  InboundAcceptanceMode,
  InboundDfeDocument,
  InboundItemTaxAdjustment,
  StoreNotification,
  TaxAreaKey,
  TaxAreaRule,
  TaxRegime,
} from '../types/domain.ts';
import { normalizeCnpj } from './fiscalIdentifiers.ts';
import { officialIbsCbsRates } from './ibsCbsRates.ts';

export const TAX_AREA_LABELS: Record<TaxAreaKey, string> = {
  racao_nutricao: 'Ração e Nutrição Animal',
  farmacia_veterinaria: 'Farmácia Veterinária',
  agropecuaria_defensivos: 'Agropecuária e Defensivos',
  higiene_acessorios: 'Higiene, Banho e Acessórios',
  sementes_insumos: 'Sementes, Adubos e Insumos',
  geral: 'Geral / Outros Itens',
};

export const TAX_AREA_KEYS: TaxAreaKey[] = [
  'racao_nutricao',
  'farmacia_veterinaria',
  'agropecuaria_defensivos',
  'higiene_acessorios',
  'sementes_insumos',
  'geral',
];

export const DEFAULT_TAX_AREA_RULES: TaxAreaRule[] = [
  {
    area: 'racao_nutricao',
    label: TAX_AREA_LABELS.racao_nutricao,
    icmsPercent: 12,
    pisPercent: 1.65,
    cofinsPercent: 7.6,
    ibsPercent: 0.1,
    cbsPercent: 0.9,
    cfopEntradaInterna: '1102',
    cfopEntradaInterestadual: '2102',
    csosnPadrao: '102',
    monofasicoPisCofins: false,
    icmsSt: false,
  },
  {
    area: 'farmacia_veterinaria',
    label: TAX_AREA_LABELS.farmacia_veterinaria,
    icmsPercent: 17,
    pisPercent: 0,
    cofinsPercent: 0,
    ibsPercent: 0.1,
    cbsPercent: 0.9,
    cfopEntradaInterna: '1403',
    cfopEntradaInterestadual: '2403',
    csosnPadrao: '500',
    monofasicoPisCofins: true,
    icmsSt: true,
  },
  {
    area: 'agropecuaria_defensivos',
    label: TAX_AREA_LABELS.agropecuaria_defensivos,
    icmsPercent: 7,
    pisPercent: 0,
    cofinsPercent: 0,
    ibsPercent: 0.1,
    cbsPercent: 0.9,
    cfopEntradaInterna: '1102',
    cfopEntradaInterestadual: '2102',
    csosnPadrao: '102',
    monofasicoPisCofins: true,
    icmsSt: false,
  },
  {
    area: 'higiene_acessorios',
    label: TAX_AREA_LABELS.higiene_acessorios,
    icmsPercent: 18,
    pisPercent: 1.65,
    cofinsPercent: 7.6,
    ibsPercent: 0.1,
    cbsPercent: 0.9,
    cfopEntradaInterna: '1403',
    cfopEntradaInterestadual: '2403',
    csosnPadrao: '500',
    monofasicoPisCofins: false,
    icmsSt: true,
  },
  {
    area: 'sementes_insumos',
    label: TAX_AREA_LABELS.sementes_insumos,
    icmsPercent: 4,
    pisPercent: 0,
    cofinsPercent: 0,
    ibsPercent: 0.1,
    cbsPercent: 0.9,
    cfopEntradaInterna: '1102',
    cfopEntradaInterestadual: '2102',
    csosnPadrao: '102',
    monofasicoPisCofins: true,
    icmsSt: false,
  },
  {
    area: 'geral',
    label: TAX_AREA_LABELS.geral,
    icmsPercent: 18,
    pisPercent: 1.65,
    cofinsPercent: 7.6,
    ibsPercent: 0.1,
    cbsPercent: 0.9,
    cfopEntradaInterna: '1102',
    cfopEntradaInterestadual: '2102',
    csosnPadrao: '102',
    monofasicoPisCofins: false,
    icmsSt: false,
  },
];

const IBGE_UF_BY_CODE: Record<string, string> = {
  '11': 'RO',
  '12': 'AC',
  '13': 'AM',
  '14': 'RR',
  '15': 'PA',
  '16': 'AP',
  '17': 'TO',
  '21': 'MA',
  '22': 'PI',
  '23': 'CE',
  '24': 'RN',
  '25': 'PB',
  '26': 'PE',
  '27': 'AL',
  '28': 'SE',
  '29': 'BA',
  '31': 'MG',
  '32': 'ES',
  '33': 'RJ',
  '35': 'SP',
  '41': 'PR',
  '42': 'SC',
  '43': 'RS',
  '50': 'MS',
  '51': 'MT',
  '52': 'GO',
  '53': 'DF',
};

const SOUTH_SOUTHEAST_EXCEPT_ES = new Set(['SP', 'RJ', 'MG', 'PR', 'SC', 'RS']);

export function clampRatePercent(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(100, Math.max(0, n)) * 100) / 100;
}

export function sanitizeCfop(value: unknown, fallback: string): string {
  const digits = String(value || '').replace(/\D/g, '').slice(0, 4);
  return digits.length === 4 ? digits : fallback;
}

export function sanitizeCsosn(value: unknown, fallback: string): string {
  const digits = String(value || '').replace(/\D/g, '').slice(0, 4);
  return digits.length >= 2 ? digits : fallback;
}

export function mergeTaxAreaRules(customRules?: Partial<TaxAreaRule>[] | null): TaxAreaRule[] {
  const customMap = new Map<TaxAreaKey, Partial<TaxAreaRule>>();
  if (Array.isArray(customRules)) {
    for (const rule of customRules) {
      if (rule && rule.area && TAX_AREA_KEYS.includes(rule.area)) {
        customMap.set(rule.area, rule);
      }
    }
  }

  return DEFAULT_TAX_AREA_RULES.map((def) => {
    const custom = customMap.get(def.area);
    if (!custom) return { ...def };
    const monofasico =
      typeof custom.monofasicoPisCofins === 'boolean'
        ? custom.monofasicoPisCofins
        : def.monofasicoPisCofins;
    return {
      area: def.area,
      label: TAX_AREA_LABELS[def.area],
      icmsPercent: clampRatePercent(custom.icmsPercent, def.icmsPercent),
      pisPercent: monofasico ? 0 : clampRatePercent(custom.pisPercent, def.pisPercent),
      cofinsPercent: monofasico ? 0 : clampRatePercent(custom.cofinsPercent, def.cofinsPercent),
      ibsPercent: clampRatePercent(custom.ibsPercent, def.ibsPercent),
      cbsPercent: clampRatePercent(custom.cbsPercent, def.cbsPercent),
      cfopEntradaInterna: sanitizeCfop(custom.cfopEntradaInterna, def.cfopEntradaInterna),
      cfopEntradaInterestadual: sanitizeCfop(
        custom.cfopEntradaInterestadual,
        def.cfopEntradaInterestadual,
      ),
      csosnPadrao: sanitizeCsosn(custom.csosnPadrao, def.csosnPadrao),
      monofasicoPisCofins: monofasico,
      icmsSt: typeof custom.icmsSt === 'boolean' ? custom.icmsSt : def.icmsSt,
    };
  });
}

export function inferUfFromAccessKey(accessKey?: string): string {
  const digits = String(accessKey || '').replace(/\D/g, '');
  if (digits.length < 2) return '';
  return IBGE_UF_BY_CODE[digits.slice(0, 2)] || '';
}

export function classifyItemTaxArea(ncm?: string, productName?: string): TaxAreaKey {
  const cleanNcm = String(ncm || '').replace(/\D/g, '');
  const lowerName = String(productName || '').toLowerCase();

  if (cleanNcm.startsWith('2309') || cleanNcm.startsWith('2308')) {
    return 'racao_nutricao';
  }
  if (
    cleanNcm.startsWith('3002') ||
    cleanNcm.startsWith('3003') ||
    cleanNcm.startsWith('3004') ||
    cleanNcm.startsWith('3005') ||
    cleanNcm.startsWith('3006')
  ) {
    return 'farmacia_veterinaria';
  }
  if (cleanNcm.startsWith('3808')) {
    return 'agropecuaria_defensivos';
  }
  if (
    cleanNcm.startsWith('1209') ||
    cleanNcm.startsWith('3101') ||
    cleanNcm.startsWith('3102') ||
    cleanNcm.startsWith('3103') ||
    cleanNcm.startsWith('3104') ||
    cleanNcm.startsWith('3105')
  ) {
    return 'sementes_insumos';
  }
  if (
    cleanNcm.startsWith('3304') ||
    cleanNcm.startsWith('3305') ||
    cleanNcm.startsWith('3307') ||
    cleanNcm.startsWith('3401') ||
    cleanNcm.startsWith('4201') ||
    cleanNcm.startsWith('9503') ||
    cleanNcm.startsWith('3924')
  ) {
    return 'higiene_acessorios';
  }

  // Fallback semântico por descrição do item
  if (/(raç[aã]o|racao|petisco|sach[eê]|sal mineral|suplemento|feno|nutri)/i.test(lowerName)) {
    return 'racao_nutricao';
  }
  if (/(antipulga|verm[ií]fugo|vacina|antibi[oó]tico|veterin|rem[eé]dio|carrapaticida|col[ií]rio)/i.test(lowerName)) {
    return 'farmacia_veterinaria';
  }
  if (/(herbicida|fungicida|inseticida|defensivo|formicida|raticida|veneno)/i.test(lowerName)) {
    return 'agropecuaria_defensivos';
  }
  if (/(semente|adubo|fertilizante|substrato|calc[aá]rio|h[uú]mus)/i.test(lowerName)) {
    return 'sementes_insumos';
  }
  if (/(shampoo|condicionador|coleira|guia|brinquedo|comedouro|bebedouro|tapete|areia sanit|higiene)/i.test(lowerName)) {
    return 'higiene_acessorios';
  }
  return 'geral';
}

export interface InboundItemTaxOverrideInput {
  itemIndex?: number;
  gtin?: string;
  taxArea?: TaxAreaKey;
  icmsPercent?: number;
  pisPercent?: number;
  cofinsPercent?: number;
  ibsPercent?: number;
  cbsPercent?: number;
  cfop?: string;
  csosn?: string;
  monofasicoPisCofins?: boolean;
}

export interface ComputeInboundItemTaxParams {
  itemNumber: number;
  productName: string;
  ncm: string;
  gtin?: string;
  xmlCfop?: string;
  storeUf?: string;
  emitterUf?: string;
  taxRegime?: TaxRegime;
  storeIbsPercent?: number;
  storeCbsPercent?: number;
  areaRules?: TaxAreaRule[];
  itemOverride?: InboundItemTaxOverrideInput;
}

export function computeInboundItemTaxAdjustment(
  params: ComputeInboundItemTaxParams,
): InboundItemTaxAdjustment {
  const rules = mergeTaxAreaRules(params.areaRules);
  const resolvedArea: TaxAreaKey =
    params.itemOverride?.taxArea && TAX_AREA_KEYS.includes(params.itemOverride.taxArea)
      ? params.itemOverride.taxArea
      : classifyItemTaxArea(params.ncm, params.productName);

  const areaRule = rules.find((r) => r.area === resolvedArea) || rules[rules.length - 1];
  const storeUf = String(params.storeUf || 'SP').toUpperCase().slice(0, 2);
  const emitterUf = String(params.emitterUf || storeUf).toUpperCase().slice(0, 2);
  const isInterstate = Boolean(emitterUf && storeUf && emitterUf !== storeUf);

  const monofasico =
    typeof params.itemOverride?.monofasicoPisCofins === 'boolean'
      ? params.itemOverride.monofasicoPisCofins
      : areaRule.monofasicoPisCofins;

  // ICMS interestadual: 7% de Sul/Sudeste (exceto ES) para N/NE/CO/ES; 12% demais casos interestaduais
  let baseIcms = areaRule.icmsPercent;
  const notes: string[] = [];
  if (isInterstate) {
    const interstateCap =
      SOUTH_SOUTHEAST_EXCEPT_ES.has(emitterUf) && !SOUTH_SOUTHEAST_EXCEPT_ES.has(storeUf)
        ? 7
        : 12;
    if (baseIcms > interstateCap) {
      baseIcms = interstateCap;
      notes.push(`ICMS interestadual ${emitterUf}→${storeUf} ajustado (${interstateCap}%)`);
    } else {
      notes.push(`Operação interestadual ${emitterUf}→${storeUf}`);
    }
  } else {
    notes.push(`Operação interna (${storeUf})`);
  }

  const icmsPercent =
    params.itemOverride?.icmsPercent !== undefined
      ? clampRatePercent(params.itemOverride.icmsPercent, baseIcms)
      : baseIcms;

  const pisPercent = monofasico
    ? 0
    : params.itemOverride?.pisPercent !== undefined
      ? clampRatePercent(params.itemOverride.pisPercent, areaRule.pisPercent)
      : areaRule.pisPercent;

  const cofinsPercent = monofasico
    ? 0
    : params.itemOverride?.cofinsPercent !== undefined
      ? clampRatePercent(params.itemOverride.cofinsPercent, areaRule.cofinsPercent)
      : areaRule.cofinsPercent;

  const defaultIbs =
    typeof params.storeIbsPercent === 'number' && Number.isFinite(params.storeIbsPercent)
      ? clampRatePercent(params.storeIbsPercent, areaRule.ibsPercent)
      : areaRule.ibsPercent;
  const defaultCbs =
    typeof params.storeCbsPercent === 'number' && Number.isFinite(params.storeCbsPercent)
      ? clampRatePercent(params.storeCbsPercent, areaRule.cbsPercent)
      : areaRule.cbsPercent;

  const ibsPercent =
    params.itemOverride?.ibsPercent !== undefined
      ? clampRatePercent(params.itemOverride.ibsPercent, defaultIbs)
      : defaultIbs;
  const cbsPercent =
    params.itemOverride?.cbsPercent !== undefined
      ? clampRatePercent(params.itemOverride.cbsPercent, defaultCbs)
      : defaultCbs;

  const baseCfop = isInterstate
    ? areaRule.cfopEntradaInterestadual
    : areaRule.cfopEntradaInterna;
  const cfop = params.itemOverride?.cfop
    ? sanitizeCfop(params.itemOverride.cfop, baseCfop)
    : baseCfop;

  const defaultCsosn =
    params.taxRegime === 'regime_regular'
      ? areaRule.icmsSt
        ? '60'
        : '00'
      : areaRule.csosnPadrao;
  const csosn = params.itemOverride?.csosn
    ? sanitizeCsosn(params.itemOverride.csosn, defaultCsosn)
    : defaultCsosn;

  if (monofasico) {
    notes.push('PIS/COFINS monofásico (alíquota 0%)');
  }
  if (areaRule.icmsSt) {
    notes.push('Sujeito a ICMS-ST');
  }
  if (params.itemOverride && Object.keys(params.itemOverride).length > 0) {
    notes.push('Ajuste individual por item aplicado');
  }

  return {
    itemNumber: params.itemNumber,
    productName: params.productName,
    ncm: String(params.ncm || '').replace(/\D/g, ''),
    gtin: params.gtin || '',
    taxArea: resolvedArea,
    taxAreaLabel: TAX_AREA_LABELS[resolvedArea],
    emitterUf,
    storeUf,
    interstate: isInterstate,
    cfop,
    csosn,
    icmsPercent,
    pisPercent,
    cofinsPercent,
    ibsPercent,
    cbsPercent,
    monofasicoPisCofins: monofasico,
    adjustmentNote: notes.join(' · '),
  };
}

// =============================================================================
// CONTROLE DE DISPONIBILIDADE DE DOWNLOAD MENSAL DOS XMLs EMITIDOS
// (Liberado exclusivamente a partir do 1º dia do mês subsequente)
// =============================================================================

export interface MonthlyXmlAvailability {
  targetMonth: string; // YYYY-MM
  availableFromIso: string; // YYYY-MM-01 do mês subsequente
  availableFromBr: string; // 01/MM/YYYY
  todayIso: string; // YYYY-MM-DD (America/Sao_Paulo)
  isAvailable: boolean;
  reason: string;
}

export function getCalendarDateSaoPaulo(now: Date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback para ambiente sem ICU completa
  }
  return now.toISOString().slice(0, 10);
}

export function getCurrentYearMonth(now: Date = new Date()): string {
  return getCalendarDateSaoPaulo(now).slice(0, 7);
}

export function getPreviousClosedMonth(now: Date = new Date()): string {
  const today = getCalendarDateSaoPaulo(now);
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  if (month === 1) {
    return `${year - 1}-12`;
  }
  return `${year}-${String(month - 1).padStart(2, '0')}`;
}

export function isValidYearMonth(month: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(month || '').trim());
}

export function getMonthlyXmlAvailability(
  targetMonth: string,
  now: Date = new Date(),
): MonthlyXmlAvailability {
  const trimmed = String(targetMonth || '').trim();
  if (!isValidYearMonth(trimmed)) {
    throw new Error('Competência inválida. Informe no formato AAAA-MM (ex.: 2026-11).');
  }

  const year = Number(trimmed.slice(0, 4));
  const month = Number(trimmed.slice(5, 7));
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextMonthStr = String(nextMonth).padStart(2, '0');

  const availableFromIso = `${nextYear}-${nextMonthStr}-01`;
  const availableFromBr = `01/${nextMonthStr}/${nextYear}`;
  const todayIso = getCalendarDateSaoPaulo(now);
  const isAvailable = todayIso >= availableFromIso;

  return {
    targetMonth: trimmed,
    availableFromIso,
    availableFromBr,
    todayIso,
    isAvailable,
    reason: isAvailable
      ? `Pacote XML de ${trimmed} liberado desde ${availableFromBr}.`
      : `O download dos XMLs emitidos em ${trimmed} ficará disponível somente em ${availableFromBr} (1º dia do mês subsequente).`,
  };
}

// =============================================================================
// FILTRO DE ITENS MANUAIS (NÃO LANÇAR NA NOTA FISCAL)
// =============================================================================

export interface FiscalSplitResult<T> {
  fiscalItems: T[];
  excludedManualItems: T[];
  fiscalSubtotalBrl: number;
  fiscalDiscountBrl: number;
  fiscalTotalBrl: number;
  allExcluded: boolean;
}

export function filterFiscalEligibleItems<
  T extends { excludeFromFiscal?: boolean; qty: number; unitPrice: number },
>(items: T[], discountPercent = 0): FiscalSplitResult<T> {
  const fiscalItems: T[] = [];
  const excludedManualItems: T[] = [];

  for (const item of items) {
    if (item.excludeFromFiscal) {
      excludedManualItems.push(item);
    } else {
      fiscalItems.push(item);
    }
  }

  const clampedDiscount = Math.min(50, Math.max(0, Number(discountPercent) || 0));
  const fiscalSubtotalBrl =
    Math.round(
      (fiscalItems.reduce((acc, item) => acc + item.qty * item.unitPrice, 0) +
        Number.EPSILON) *
        100,
    ) / 100;
  const fiscalDiscountBrl =
    Math.round(((fiscalSubtotalBrl * clampedDiscount) / 100 + Number.EPSILON) * 100) /
    100;
  const fiscalTotalBrl = Math.max(
    0,
    Math.round((fiscalSubtotalBrl - fiscalDiscountBrl + Number.EPSILON) * 100) / 100,
  );

  return {
    fiscalItems,
    excludedManualItems,
    fiscalSubtotalBrl,
    fiscalDiscountBrl,
    fiscalTotalBrl,
    allExcluded: items.length > 0 && fiscalItems.length === 0,
  };
}

/**
 * Rateia desconto, frete e acréscimos do cabeçalho entre todos os itens pelo peso
 * do valor bruto, retornando apenas a soma referente aos itens elegíveis à nota fiscal.
 */
export function apportionFiscalAdjustments<
  T extends { excludeFromFiscal?: boolean; qty: number; unitPrice: number },
>(params: {
  allItems: T[];
  discountBrl?: number;
  freightBrl?: number;
  additionsBrl?: number;
}): {
  discountBrl?: number;
  freightBrl?: number;
  additionsBrl?: number;
} {
  const weights = params.allItems.map((item) =>
    Math.max(0, toCents(Number(item.qty || 0) * Number(item.unitPrice || 0))),
  );
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);

  const allocateEligibleCents = (rawAmountBrl?: number): number | undefined => {
    if (rawAmountBrl === undefined || rawAmountBrl === null || !Number.isFinite(rawAmountBrl)) {
      return undefined;
    }
    const totalCents = Math.max(0, toCents(rawAmountBrl));
    if (totalCents === 0 || totalWeight <= 0) return 0;

    let remainingCents = totalCents;
    let remainingWeight = totalWeight;
    let eligibleCents = 0;

    for (let i = 0; i < params.allItems.length; i++) {
      const w = weights[i];
      const shareCents =
        i === params.allItems.length - 1 || remainingWeight <= w
          ? remainingCents
          : Math.round((remainingCents * w) / remainingWeight);
      remainingCents -= shareCents;
      remainingWeight -= w;
      if (!params.allItems[i].excludeFromFiscal) {
        eligibleCents += shareCents;
      }
    }
    return fromCents(Math.max(0, eligibleCents));
  };

  return {
    discountBrl: allocateEligibleCents(params.discountBrl),
    freightBrl: allocateEligibleCents(params.freightBrl),
    additionsBrl: allocateEligibleCents(params.additionsBrl),
  };
}

export function isValidCClassTrib(value?: unknown): boolean {
  return /^\d{6}$/.test(String(value ?? '').trim());
}

export function describeFiscalOutcome(doc: {
  status?: string;
  model?: string;
  number?: number;
  sefazMessage?: string;
  friendlyError?: string;
}): string {
  const label = doc.model === '55' ? 'NF-e' : 'NFC-e';
  const numPart = doc.number ? ` #${doc.number}` : '';
  switch (doc.status) {
    case 'authorized':
      return `${label}${numPart} autorizada pela SEFAZ.`;
    case 'processing':
      return `${label}${numPart} enviada e aguardando retorno da SEFAZ.`;
    case 'pending_contingency':
      return `${label}${numPart} emitida em contingência offline.`;
    case 'rejected':
      return `${label}${numPart} rejeitada: ${doc.friendlyError || doc.sefazMessage || 'revise os dados fiscais.'}`;
    case 'canceled':
      return `${label}${numPart} cancelada.`;
    case 'inutilized':
      return `${label}${numPart} inutilizada.`;
    default:
      return `${label}${numPart} registrada.`;
  }
}

// =============================================================================
// F03 — ARITMÉTICA EM CENTAVOS E CONSISTÊNCIA CONTÁBIL FISCAL
// =============================================================================

export function toCents(amountBrl: number): number {
  const n = Number(amountBrl);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100);
}

export function fromCents(cents: number): number {
  return Math.round(cents) / 100;
}

/**
 * Calcula o valor total de um item em centavos com precisão para quantidades fracionadas
 * (ex.: venda a granel em kg com até 4 casas decimais).
 */
export function computeFiscalItemTotalCents(qty: number, unitPrice: number): number {
  const qScaled = Math.round((Number(qty) + Number.EPSILON) * 10000);
  const pScaled = Math.round((Number(unitPrice) + Number.EPSILON) * 10000);
  // (q * 10^4) * (p * 10^4) = total * 10^8 -> divide por 10^6 para centavos
  return Math.round((qScaled * pScaled) / 1_000_000);
}

export interface FiscalAccountingItemInput {
  name: string;
  qty: number;
  unitPrice: number;
  discountBrl?: number;
}

export interface FiscalAccountingNormalizedItem {
  itemTotalCents: number;
  itemTotalBrl: number;
  itemDiscountCents: number;
  itemDiscountBrl: number;
  itemNetCents: number;
  itemNetBrl: number;
}

export interface FiscalAccountingResult {
  items: FiscalAccountingNormalizedItem[];
  subtotalCents: number;
  subtotalBrl: number;
  discountCents: number;
  discountBrl: number;
  freightCents: number;
  freightBrl: number;
  additionsCents: number;
  additionsBrl: number;
  totalCents: number;
  totalBrl: number;
}

/**
 * Valida a consistência contábil entre itens, descontos, frete/acréscimos e total informado
 * usando aritmética inteira em centavos. Rejeita divergências antes do envio ao provedor.
 */
export function validateAndNormalizeFiscalTotals(params: {
  items: FiscalAccountingItemInput[];
  declaredTotalBrl?: number;
  discountBrl?: number;
  freightBrl?: number;
  additionsBrl?: number;
}): FiscalAccountingResult {
  if (!Array.isArray(params.items) || params.items.length === 0) {
    const err = new Error('A nota fiscal exige ao menos um item válido para emissão.');
    (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
    (err as Error & { code?: string }).code = 'FISCAL_EMPTY_ITEMS';
    throw err;
  }

  const rawItemTotalsCents: number[] = [];
  const rawItemDiscountsCents: number[] = [];

  for (let i = 0; i < params.items.length; i += 1) {
    const item = params.items[i];
    const qty = Number(item.qty);
    const unitPrice = Number(item.unitPrice);
    if (!Number.isFinite(qty) || qty <= 0) {
      const err = new Error(`Quantidade inválida no item #${i + 1} (${item.name || 'sem descrição'}).`);
      (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
      (err as Error & { code?: string }).code = 'FISCAL_INVALID_ITEM_QTY';
      throw err;
    }
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      const err = new Error(`Valor unitário inválido no item #${i + 1} (${item.name || 'sem descrição'}).`);
      (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
      (err as Error & { code?: string }).code = 'FISCAL_INVALID_ITEM_PRICE';
      throw err;
    }
    const lineCents = computeFiscalItemTotalCents(qty, unitPrice);
    const itemDiscCents = Math.max(0, toCents(item.discountBrl || 0));
    if (itemDiscCents > lineCents) {
      const err = new Error(`Desconto do item #${i + 1} excede o valor total do item.`);
      (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
      (err as Error & { code?: string }).code = 'FISCAL_INVALID_DISCOUNT';
      throw err;
    }
    rawItemTotalsCents.push(lineCents);
    rawItemDiscountsCents.push(itemDiscCents);
  }

  const subtotalCents = rawItemTotalsCents.reduce((acc, c) => acc + c, 0);
  const sumItemDiscountsCents = rawItemDiscountsCents.reduce((acc, c) => acc + c, 0);
  const headerDiscountCents =
    params.discountBrl !== undefined ? toCents(params.discountBrl) : sumItemDiscountsCents;

  if (headerDiscountCents < 0 || headerDiscountCents > subtotalCents) {
    const err = new Error('Desconto fiscal inválido: não pode ser negativo nem maior que o subtotal dos itens.');
    (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
    (err as Error & { code?: string }).code = 'FISCAL_INVALID_DISCOUNT';
    throw err;
  }

  const freightCents = params.freightBrl !== undefined ? toCents(params.freightBrl) : 0;
  const additionsCents = params.additionsBrl !== undefined ? toCents(params.additionsBrl) : 0;
  if (freightCents < 0 || additionsCents < 0) {
    const err = new Error('Frete ou acréscimos fiscais não podem ser negativos.');
    (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
    (err as Error & { code?: string }).code = 'FISCAL_INVALID_ADDITIONS';
    throw err;
  }

  // Distribui desconto de cabeçalho proporcionalmente nos itens (se informado no cabeçalho e não por item)
  let distributedDiscountsCents = [...rawItemDiscountsCents];
  if (headerDiscountCents > 0 && sumItemDiscountsCents === 0 && subtotalCents > 0) {
    let remaining = headerDiscountCents;
    distributedDiscountsCents = rawItemTotalsCents.map((lineCents, idx) => {
      if (idx === rawItemTotalsCents.length - 1) {
        return Math.min(lineCents, Math.max(0, remaining));
      }
      const share = Math.min(lineCents, Math.floor((lineCents * headerDiscountCents) / subtotalCents));
      remaining -= share;
      return share;
    });
  } else if (
    params.discountBrl !== undefined &&
    sumItemDiscountsCents > 0 &&
    headerDiscountCents !== sumItemDiscountsCents
  ) {
    const err = new Error(
      `Divergência contábil: soma dos descontos dos itens (R$ ${fromCents(sumItemDiscountsCents).toFixed(2)}) difere do desconto total (R$ ${fromCents(headerDiscountCents).toFixed(2)}).`,
    );
    (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
    (err as Error & { code?: string }).code = 'FISCAL_TOTAL_MISMATCH';
    throw err;
  }

  const effectiveDiscountCents = distributedDiscountsCents.reduce((acc, c) => acc + c, 0);
  const expectedTotalCents = subtotalCents - effectiveDiscountCents + freightCents + additionsCents;

  if (params.declaredTotalBrl !== undefined && params.declaredTotalBrl !== null) {
    const declaredNum = Number(params.declaredTotalBrl);
    if (!Number.isFinite(declaredNum) || declaredNum < 0) {
      const err = new Error('Valor total da nota fiscal inválido.');
      (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
      (err as Error & { code?: string }).code = 'FISCAL_INVALID_TOTAL';
      throw err;
    }
    const declaredTotalCents = toCents(declaredNum);
    if (declaredTotalCents !== expectedTotalCents) {
      const err = new Error(
        `Divergência contábil na emissão fiscal: total calculado pelos itens/descontos/acréscimos é R$ ${fromCents(expectedTotalCents).toFixed(2)}, mas foi informado R$ ${fromCents(declaredTotalCents).toFixed(2)}.`,
      );
      (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
      (err as Error & { code?: string }).code = 'FISCAL_TOTAL_MISMATCH';
      throw err;
    }
  }

  const normalizedItems: FiscalAccountingNormalizedItem[] = rawItemTotalsCents.map((lineCents, idx) => {
    const discCents = distributedDiscountsCents[idx];
    const netCents = lineCents - discCents;
    return {
      itemTotalCents: lineCents,
      itemTotalBrl: fromCents(lineCents),
      itemDiscountCents: discCents,
      itemDiscountBrl: fromCents(discCents),
      itemNetCents: netCents,
      itemNetBrl: fromCents(netCents),
    };
  });

  return {
    items: normalizedItems,
    subtotalCents,
    subtotalBrl: fromCents(subtotalCents),
    discountCents: effectiveDiscountCents,
    discountBrl: fromCents(effectiveDiscountCents),
    freightCents,
    freightBrl: fromCents(freightCents),
    additionsCents,
    additionsBrl: fromCents(additionsCents),
    totalCents: expectedTotalCents,
    totalBrl: fromCents(expectedTotalCents),
  };
}

// =============================================================================
// F04 — RESOLUÇÃO DE CFOP DE SAÍDA (NUNCA REUTILIZAR CFOP DE ENTRADA 1xxx/2xxx/3xxx)
// =============================================================================

export function resolveOutboundSaleCfop(params: {
  rawCfop?: string;
  csosn?: string;
  icmsSt?: boolean;
  model: '55' | '65';
  storeUf?: string;
  customerUf?: string;
  isReturn?: boolean;
}): string {
  const cleanCfop = String(params.rawCfop || '').replace(/\D/g, '').slice(0, 4);
  const cleanCsosn = String(params.csosn || '').replace(/\D/g, '');
  const storeUf = String(params.storeUf || 'SP').trim().toUpperCase().slice(0, 2);
  const customerUf = String(params.customerUf || '').trim().toUpperCase().slice(0, 2);
  // NFC-e (Modelo 65) é sempre operação presencial/interna (5xxx); NF-e (55) pode ser interestadual (6xxx)
  const isInterstate =
    params.model === '55' && Boolean(customerUf) && Boolean(storeUf) && customerUf !== storeUf;

  const isSt =
    Boolean(params.icmsSt) ||
    cleanCsosn === '500' ||
    cleanCsosn === '60' ||
    cleanCfop === '1403' ||
    cleanCfop === '2403' ||
    cleanCfop === '5405' ||
    cleanCfop === '6404' ||
    cleanCfop === '5403' ||
    cleanCfop === '6403';

  if (params.isReturn) {
    if (isInterstate) return isSt ? '6411' : '6202';
    return isSt ? '5411' : '5202';
  }

  // Se o CFOP informado já é de saída (5xxx interna ou 6xxx interestadual) compatível com a operação, preserva
  if (cleanCfop.length === 4) {
    const first = cleanCfop[0];
    if (!isInterstate && first === '5') {
      return cleanCfop;
    }
    if (isInterstate && first === '6') {
      return cleanCfop;
    }
    // Se veio 5xxx em operação interestadual, converte prefixo 5 -> 6 (ex.: 5102 -> 6102; 5405 -> 6404)
    if (isInterstate && first === '5') {
      if (cleanCfop === '5405') return '6404';
      return `6${cleanCfop.slice(1)}`;
    }
    // Se veio 6xxx em operação interna (ex.: NFC-e), converte para interno
    if (!isInterstate && first === '6') {
      if (cleanCfop === '6404') return '5405';
      return `5${cleanCfop.slice(1)}`;
    }
  }

  // Nunca reutiliza CFOP de entrada (1xxx, 2xxx, 3xxx) nem vazio
  if (isInterstate) {
    return isSt ? '6404' : '6102';
  }
  return isSt ? '5405' : '5102';
}

// =============================================================================
// F02 — MAPEAMENTO DE MEIOS DE PAGAMENTO SEFAZ (tPag)
// =============================================================================

export function mapPaymentMethodToSefazCode(paymentMethod?: string): string {
  const clean = String(paymentMethod || '')
    .trim()
    .toLowerCase();
  if (clean === 'dinheiro' || clean === 'cash' || clean === '01') return '01';
  if (clean === 'cheque' || clean === '02') return '02';
  if (clean === 'credito' || clean === 'cartao' || clean === 'credit_card' || clean === '03') return '03';
  if (clean === 'debito' || clean === 'debit_card' || clean === '04') return '04';
  if (clean === 'crediario' || clean === 'a_prazo' || clean === '05') return '05';
  if (clean === 'boleto' || clean === '15') return '15';
  if (clean === 'pix' || clean === '17') return '17';
  if (clean === 'transferencia' || clean === '18') return '18';
  if (clean === 'sem_pagamento' || clean === '90') return '90';
  return '99';
}

// =============================================================================
// F11 — CÁLCULO PARAMETRIZADO DE IBS/CBS PARA REGIME REGULAR (SEM INVENTAR ALÍQUOTAS)
// =============================================================================

export interface RegularRegimeIbsCbsItem {
  vBC: number;
  pIBS: number;
  vIBS: number;
  pCBS: number;
  vCBS: number;
  cClassTrib?: string;
}

export function computeRegularRegimeIbsCbs(params: {
  taxRegime: TaxRegime;
  itemNetCents: number;
  itemIbsPercent?: number;
  itemCbsPercent?: number;
  storeIbsPercent?: number;
  storeCbsPercent?: number;
  ibsCbsClass?: string;
  taxYear?: number;
  taxDate?: string;
}): RegularRegimeIbsCbsItem | undefined {
  if (params.taxRegime !== 'regime_regular') {
    return undefined;
  }

  const resolvedDate =
    params.taxDate ||
    (typeof params.taxYear === 'number' ? `${params.taxYear}-01-01` : undefined);
  const resolvedYear = resolvedDate
    ? Number(resolvedDate.slice(0, 4))
    : params.taxYear;
  const official = resolvedDate ? officialIbsCbsRates(resolvedDate) : undefined;
  const officialIbs =
    official !== undefined
      ? Math.round((official.ibsState + official.ibsCity) * 100) / 100
      : undefined;

  const pIBS =
    officialIbs !== undefined
      ? officialIbs
      : typeof params.itemIbsPercent === 'number' && Number.isFinite(params.itemIbsPercent)
        ? params.itemIbsPercent
        : typeof params.storeIbsPercent === 'number' && Number.isFinite(params.storeIbsPercent)
          ? params.storeIbsPercent
          : undefined;

  const rawConfiguredCbs =
    typeof params.itemCbsPercent === 'number' && Number.isFinite(params.itemCbsPercent)
      ? params.itemCbsPercent
      : typeof params.storeCbsPercent === 'number' && Number.isFinite(params.storeCbsPercent)
        ? params.storeCbsPercent
        : undefined;

  // Após o ano-teste de 2026, 0,9% deixa de valer como fallback para CBS se o Senado ainda não fixou a alíquota do ano.
  const isStaleTestYearCbs =
    typeof resolvedYear === 'number' &&
    resolvedYear > 2026 &&
    official?.cbs === undefined &&
    rawConfiguredCbs !== undefined &&
    Math.abs(rawConfiguredCbs - 0.9) < 0.0001;

  const pCBS =
    official?.cbs !== undefined
      ? official.cbs
      : isStaleTestYearCbs
        ? undefined
        : rawConfiguredCbs;

  if (pIBS === undefined || pCBS === undefined || pIBS < 0 || pCBS < 0 || pIBS > 100 || pCBS > 100) {
    const err = new Error(
      'Regime Regular exige alíquotas IBS e CBS parametrizadas nas configurações fiscais da loja ou no cadastro do item.',
    );
    (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
    (err as Error & { code?: string }).code = 'FISCAL_IBS_CBS_NOT_CONFIGURED';
    throw err;
  }

  const vIbsCents = Math.round((params.itemNetCents * Math.round(pIBS * 100)) / 10_000);
  const vCbsCents = Math.round((params.itemNetCents * Math.round(pCBS * 100)) / 10_000);

  return {
    vBC: fromCents(params.itemNetCents),
    pIBS: Math.round(pIBS * 100) / 100,
    vIBS: fromCents(vIbsCents),
    pCBS: Math.round(pCBS * 100) / 100,
    vCBS: fromCents(vCbsCents),
    ...(params.ibsCbsClass ? { cClassTrib: params.ibsCbsClass } : {}),
  };
}

// =============================================================================
// F17 — MÁQUINA DE ESTADOS MONOTÔNICA PARA DOCUMENTOS FISCAIS
// =============================================================================

export function canTransitionFiscalStatus(
  current: string | undefined | null,
  next: string | undefined | null,
  options?: { allowRetryFromRejected?: boolean },
): boolean {
  if (!next) return false;
  if (!current || current === next) return true;

  switch (current) {
    case 'pending_contingency':
      return ['processing', 'authorized', 'rejected', 'inutilized'].includes(next);
    case 'processing':
      return ['authorized', 'rejected', 'canceled', 'pending_contingency'].includes(next);
    case 'rejected':
      return Boolean(options?.allowRetryFromRejected) && ['processing', 'authorized', 'pending_contingency'].includes(next);
    case 'authorized':
      // Documento autorizado só pode avançar para cancelado — nunca regredir para processing/rejected/pending
      return next === 'canceled';
    case 'canceled':
    case 'inutilized':
      // Estados terminais — nunca podem regredir
      return false;
    default:
      return true;
  }
}

// =============================================================================
// F22 — COMPETÊNCIA MENSAL COM FUSO AMERICA/SAO_PAULO
// =============================================================================

/**
 * Converte uma data/timestamp de emissão para a competência AAAA-MM no fuso America/Sao_Paulo,
 * garantindo que emissões próximas à meia-noite na virada de mês (ex.: 23:30 -03:00 = 02:30Z do mês seguinte)
 * sejam classificadas no mês fiscal brasileiro correto.
 */
export function getYearMonthSaoPaulo(issuedAt: string | Date | null | undefined): string {
  if (!issuedAt) return '';
  if (issuedAt instanceof Date) {
    if (Number.isNaN(issuedAt.getTime())) return '';
    return getCalendarDateSaoPaulo(issuedAt).slice(0, 7);
  }
  const raw = String(issuedAt).trim();
  if (!raw) return '';
  // Se for data pura YYYY-MM-DD (sem hora/timezone), preserva exatamente a competência
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return raw.slice(0, 7);
  }
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    return getCalendarDateSaoPaulo(parsed).slice(0, 7);
  }
  if (/^\d{4}-\d{2}/.test(raw)) {
    return raw.slice(0, 7);
  }
  return '';
}

// =============================================================================
// ACEITE MANUAL vs AUTOMÁTICO (AUTO) DE NF-e DESTINADAS AO CNPJ DO LOJISTA
// =============================================================================

export function normalizeInboundAcceptanceMode(
  rawMode?: unknown,
  legacyAutoFlag?: unknown,
): InboundAcceptanceMode {
  if (typeof rawMode === 'string') {
    const upper = rawMode.trim().toUpperCase();
    if (upper === 'AUTO') return 'AUTO';
    if (upper === 'MANUAL') return 'MANUAL';
  }
  if (typeof legacyAutoFlag === 'boolean') {
    return legacyAutoFlag ? 'AUTO' : 'MANUAL';
  }
  return 'MANUAL';
}

export type InboundAutoAcceptanceReasonCode =
  | 'ELIGIBLE'
  | 'MANUAL_MODE_REQUIRED'
  | 'ALREADY_INTEGRATED'
  | 'REJECTED_BY_MERCHANT'
  | 'STORE_CNPJ_MISSING'
  | 'NOTE_DEST_CNPJ_MISSING'
  | 'CNPJ_MISMATCH'
  | 'XML_UNAVAILABLE';

export interface InboundAutoAcceptanceDecision {
  eligible: boolean;
  reasonCode: InboundAutoAcceptanceReasonCode;
  reason: string;
  resolvedStoreCnpj: string;
  resolvedDestCnpj: string;
  cnpjMatches: boolean;
  shouldConfirmOperation: boolean;
}

/**
 * Avalia de forma determinística se uma NF-e recebida pode ser aceita (Confirmação da Operação)
 * e integrada ao estoque automaticamente.
 * Regras obrigatórias:
 * - Em modo MANUAL, nunca aceita automaticamente (exige acionamento manual explícito).
 * - Exige CNPJ do lojista (14 caracteres) e CNPJ destinatário da nota (14 caracteres) estritamente iguais.
 * - Nunca aceita notas já marcadas como desconhecimento ou operação não realizada.
 * - Nunca reintegra notas já integradas ao estoque.
 */
export function evaluateInboundAutoAcceptance(params: {
  acceptanceMode: InboundAcceptanceMode;
  storeCnpj?: string | null;
  noteDestinationCnpj?: string | null;
  xmlDestinationCnpj?: string | null;
  manifestStatus: InboundDfeDocument['manifestStatus'];
  importedToStock?: boolean;
  hasXmlContent: boolean;
  isManualTrigger?: boolean;
}): InboundAutoAcceptanceDecision {
  const resolvedStoreCnpj = normalizeCnpj(params.storeCnpj);
  const resolvedDestCnpj = normalizeCnpj(params.xmlDestinationCnpj || params.noteDestinationCnpj);
  const cnpjMatches =
    resolvedStoreCnpj.length === 14 &&
    resolvedDestCnpj.length === 14 &&
    resolvedStoreCnpj === resolvedDestCnpj;

  if (!params.isManualTrigger && params.acceptanceMode !== 'AUTO') {
    return {
      eligible: false,
      reasonCode: 'MANUAL_MODE_REQUIRED',
      reason: 'Loja configurada em aceite MANUAL: aguardando confirmação expressa do lojista.',
      resolvedStoreCnpj,
      resolvedDestCnpj,
      cnpjMatches,
      shouldConfirmOperation: false,
    };
  }

  if (params.importedToStock) {
    return {
      eligible: false,
      reasonCode: 'ALREADY_INTEGRATED',
      reason: 'Nota fiscal já integrada ao estoque anteriormente.',
      resolvedStoreCnpj,
      resolvedDestCnpj,
      cnpjMatches,
      shouldConfirmOperation: false,
    };
  }

  if (params.manifestStatus === 'desconhecimento' || params.manifestStatus === 'nao_realizada') {
    return {
      eligible: false,
      reasonCode: 'REJECTED_BY_MERCHANT',
      reason: `Nota fiscal com manifestação "${params.manifestStatus}" não pode receber aceite automático.`,
      resolvedStoreCnpj,
      resolvedDestCnpj,
      cnpjMatches,
      shouldConfirmOperation: false,
    };
  }

  if (resolvedStoreCnpj.length !== 14) {
    return {
      eligible: false,
      reasonCode: 'STORE_CNPJ_MISSING',
      reason: 'CNPJ da loja não cadastrado ou inválido (14 caracteres obrigatórios para aceite).',
      resolvedStoreCnpj,
      resolvedDestCnpj,
      cnpjMatches: false,
      shouldConfirmOperation: false,
    };
  }

  if (resolvedDestCnpj.length !== 14) {
    return {
      eligible: false,
      reasonCode: 'NOTE_DEST_CNPJ_MISSING',
      reason: 'CNPJ destinatário ausente ou incompleto na NF-e recebida.',
      resolvedStoreCnpj,
      resolvedDestCnpj,
      cnpjMatches: false,
      shouldConfirmOperation: false,
    };
  }

  if (!cnpjMatches) {
    return {
      eligible: false,
      reasonCode: 'CNPJ_MISMATCH',
      reason: 'CNPJ destinatário da NF-e diverge do CNPJ cadastrado para esta loja.',
      resolvedStoreCnpj,
      resolvedDestCnpj,
      cnpjMatches: false,
      shouldConfirmOperation: false,
    };
  }

  if (!params.hasXmlContent) {
    return {
      eligible: false,
      reasonCode: 'XML_UNAVAILABLE',
      reason: 'XML completo da NF-e ainda indisponível (documento-resumo resNFe).',
      resolvedStoreCnpj,
      resolvedDestCnpj,
      cnpjMatches: true,
      shouldConfirmOperation: params.manifestStatus === 'pendente',
    };
  }

  return {
    eligible: true,
    reasonCode: 'ELIGIBLE',
    reason: 'NF-e elegível para aceite (Confirmação da Operação) e entrada automática de estoque.',
    resolvedStoreCnpj,
    resolvedDestCnpj,
    cnpjMatches: true,
    shouldConfirmOperation: params.manifestStatus !== 'confirmacao',
  };
}

const MANIFEST_STATUS_RANK: Record<InboundDfeDocument['manifestStatus'], number> = {
  pendente: 0,
  ciencia: 1,
  confirmacao: 2,
  desconhecimento: 2,
  nao_realizada: 2,
};

/**
 * Mescla um documento DistDF-e recém-consultado com o registro persistido no Firestore
 * sem jamais regredir `importedToStock`, `manifestStatus`, `taxAdjustments` ou metadados de aceite.
 */
export function mergePersistedInboundNote(
  incoming: InboundDfeDocument,
  existing?: Partial<InboundDfeDocument> | null,
): InboundDfeDocument {
  if (!existing) return { ...incoming };

  const incomingRank = MANIFEST_STATUS_RANK[incoming.manifestStatus] ?? 0;
  const existingStatus = existing.manifestStatus;
  const existingRank = existingStatus ? (MANIFEST_STATUS_RANK[existingStatus] ?? 0) : -1;
  const resolvedManifestStatus =
    existingStatus && existingRank >= incomingRank ? existingStatus : incoming.manifestStatus;

  const alreadyImported = Boolean(existing.importedToStock || incoming.importedToStock);
  const resolvedXmlContent = incoming.xmlContent || existing.xmlContent;

  return {
    ...incoming,
    manifestStatus: resolvedManifestStatus,
    xmlAvailable: Boolean(incoming.xmlAvailable || existing.xmlAvailable || resolvedXmlContent),
    ...(resolvedXmlContent ? { xmlContent: resolvedXmlContent } : {}),
    importedToStock: alreadyImported,
    ...(existing.integratedItemsCount !== undefined
      ? { integratedItemsCount: existing.integratedItemsCount }
      : {}),
    ...(existing.autoIntegratedAt ? { autoIntegratedAt: existing.autoIntegratedAt } : {}),
    ...(existing.acceptanceModeApplied
      ? { acceptanceModeApplied: existing.acceptanceModeApplied }
      : {}),
    ...(existing.acceptedAt ? { acceptedAt: existing.acceptedAt } : {}),
    ...(existing.acceptedByUid ? { acceptedByUid: existing.acceptedByUid } : {}),
    ...(Array.isArray(existing.taxAdjustments) && existing.taxAdjustments.length > 0
      ? { taxAdjustments: existing.taxAdjustments }
      : {}),
  };
}

/**
 * Constrói o payload sanitizado de notificação do Painel Principal do lojista
 * para aceite e entrada de estoque de NF-e, respeitando rigorosamente os limites do schema Firestore.
 */
export function buildInboundAcceptanceNotificationPayload(params: {
  storeId: string;
  accessKey: string;
  nfeNumber: string;
  nfeSerie: string;
  supplierName: string;
  totalBrl: number;
  itemsIntegratedCount: number;
  batchesCreatedCount: number;
  acceptanceMode: InboundAcceptanceMode;
  createdAtIso?: string;
}): Omit<StoreNotification, 'createdAt' | 'updatedAt'> {
  const safeKey = String(params.accessKey || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60);
  const idSuffix = (safeKey.slice(-16) || 'nfe').replace(/[^a-zA-Z0-9_-]/g, '_');
  const id = `notif_nfe_${idSuffix}`.slice(0, 128);
  const numberClean = String(params.nfeNumber || 'S/N').slice(0, 30);
  const serieClean = String(params.nfeSerie || '001').slice(0, 10);
  const supplierClean = String(params.supplierName || 'Fornecedor').slice(0, 120);
  const totalClean = Math.max(0, Math.round((Number(params.totalBrl) || 0) * 100) / 100);
  const itemsCount = Math.max(0, Math.round(Number(params.itemsIntegratedCount) || 0));
  const batchesCount = Math.max(0, Math.round(Number(params.batchesCreatedCount) || 0));
  const isAuto = params.acceptanceMode === 'AUTO';
  const formattedTotal = totalClean.toLocaleString('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  });

  const title = isAuto
    ? `Aceite automático e entrada no estoque · NF-e #${numberClean}`
    : `Aceite manual e entrada no estoque · NF-e #${numberClean}`;

  const message = isAuto
    ? `NF-e #${numberClean} (Série ${serieClean}) de ${supplierClean} no valor de ${formattedTotal} foi aceita automaticamente (CNPJ confirmado) com entrada de ${itemsCount} item(ns) e ${batchesCount} lote(s) no estoque.`
    : `NF-e #${numberClean} (Série ${serieClean}) de ${supplierClean} no valor de ${formattedTotal} foi aceita manualmente com entrada de ${itemsCount} item(ns) e ${batchesCount} lote(s) no estoque.`;

  return {
    id,
    storeId: String(params.storeId).slice(0, 128),
    type: isAuto ? 'inbound_nfe_auto_accepted' : 'inbound_nfe_manual_accepted',
    title: title.slice(0, 160),
    message: message.slice(0, 500),
    acceptanceMode: params.acceptanceMode,
    nfeAccessKey: safeKey,
    nfeNumber: numberClean,
    nfeSerie: serieClean,
    supplierName: supplierClean,
    totalBrl: totalClean,
    itemsIntegratedCount: itemsCount,
    batchesCreatedCount: batchesCount,
    read: false,
    createdAtIso: (params.createdAtIso || new Date().toISOString()).slice(0, 40),
  };
}

export function crtForRegime(regime: TaxRegime): '1' | '3' | '4' {
  if (regime === 'regime_regular') return '3';
  if (regime === 'mei') return '4';
  return '1';
}

export function resolveStoreTaxRegime(
  settings?: { taxRegime?: unknown; crt?: unknown } | null,
  storeData?: { taxRegime?: unknown; crt?: unknown } | null,
): TaxRegime {
  const raw = String(settings?.taxRegime || storeData?.taxRegime || '').trim().toLowerCase();
  if (raw === 'regime_regular' || raw === 'lucro_presumido' || raw === 'lucro_real') return 'regime_regular';
  if (raw === 'mei') return 'mei';
  const crt = String(settings?.crt || storeData?.crt || '').trim();
  if (crt === '3') return 'regime_regular';
  if (crt === '4') return 'mei';
  return 'simples_nacional';
}

const VALID_UFS = new Set(Object.values(IBGE_UF_BY_CODE));

export function resolveStoreUf(
  settings?: { uf?: unknown } | null,
  storeData?: { uf?: unknown; cityUf?: unknown } | null,
): string {
  const direct = String(settings?.uf || storeData?.uf || '').trim().toUpperCase();
  if (VALID_UFS.has(direct)) return direct;
  const cityUf = String(storeData?.cityUf || '').trim().toUpperCase();
  const match = cityUf.match(/(?:\/|-|\s)([A-Z]{2})$/);
  if (match && VALID_UFS.has(match[1])) return match[1];
  return 'SP';
}

/** Notas antigas que ficaram em processamento nos provedores intermediários (Notaas/NNotas) antes da emissão direta na SEFAZ. */
export function isUnansweredLegacyNote(doc: { status?: string; provider?: string }): boolean {
  return doc.status === 'processing' && (doc.provider === 'notaas' || doc.provider === 'nnotas');
}
