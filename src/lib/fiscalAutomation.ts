import { officialIbsCbsRates } from './ibsCbsRates.ts';
import type {
  FiscalDocument,
  InboundItemTaxAdjustment,
  TaxAreaKey,
  TaxAreaRule,
  TaxRegime,
} from '../types/domain.ts';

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
 * usando aritmética inteira em centavos. Rejeita divergências antes do envio à SEFAZ.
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
  /** Devolução de uma venda da própria loja: a mercadoria volta a entrar. */
  isEntry?: boolean;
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

  if (params.isReturn && params.isEntry) {
    if (isInterstate) return isSt ? '2411' : '2202';
    return isSt ? '1411' : '1202';
  }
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
  /** Data da tributação (AAAA-MM-DD). A alíquota oficial da vigência, quando existe, vale mais que a do cadastro. */
  taxDate?: string;
}): RegularRegimeIbsCbsItem | undefined {
  if (params.taxRegime !== 'regime_regular') {
    return undefined;
  }

  const configuredIbs =
    typeof params.itemIbsPercent === 'number' && Number.isFinite(params.itemIbsPercent)
      ? params.itemIbsPercent
      : typeof params.storeIbsPercent === 'number' && Number.isFinite(params.storeIbsPercent)
        ? params.storeIbsPercent
        : undefined;

  const configuredCbs =
    typeof params.itemCbsPercent === 'number' && Number.isFinite(params.itemCbsPercent)
      ? params.itemCbsPercent
      : typeof params.storeCbsPercent === 'number' && Number.isFinite(params.storeCbsPercent)
        ? params.storeCbsPercent
        : undefined;

  const isConfigured = configuredIbs !== undefined && configuredCbs !== undefined;
  const official = isConfigured && params.taxDate ? officialIbsCbsRates(params.taxDate) : undefined;
  // Depois do ano-teste, 0,9% no cadastro é sobra de 2026, não a alíquota do ano.
  const isStaleTestRate = (params.taxDate ?? '') >= '2027-01-01' && Number(configuredCbs) <= 0.9;
  const pIBS = official ? official.ibsState + official.ibsCity : configuredIbs;
  const pCBS = official?.cbs ?? (isStaleTestRate ? undefined : configuredCbs);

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
    ...(isValidCClassTrib(params.ibsCbsClass) ? { cClassTrib: String(params.ibsCbsClass).trim() } : {}),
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

/** Nota que o serviço antigo recebeu e não respondeu. Sem a chave, que só o painel dele tem, a SEFAZ não pode ser consultada. */
export const isUnansweredLegacyNote = (doc: Pick<FiscalDocument, 'provider' | 'environment' | 'status'>) =>
  doc.provider !== 'sefaz' && doc.environment !== 'simulator' && ['processing', 'pending_contingency'].includes(doc.status);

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
// REGIME, UF E SITUAÇÃO TRIBUTÁRIA — fonte única usada na tela e na emissão
// =============================================================================

interface FiscalIdentitySource {
  taxRegime?: unknown;
  uf?: unknown;
  cityUf?: unknown;
}

function parseTaxRegime(value: unknown): TaxRegime | undefined {
  return value === 'regime_regular' || value === 'simples_nacional' || value === 'mei' ? value : undefined;
}

/** O Hub Fiscal manda; sem definição lá, vale o cadastro da loja. */
export function resolveStoreTaxRegime(fiscal: FiscalIdentitySource, store: FiscalIdentitySource): TaxRegime {
  return parseTaxRegime(fiscal.taxRegime) || parseTaxRegime(store.taxRegime) || 'simples_nacional';
}

/** UF do emitente; retorna '' quando não há como saber (a emissão não pode supor SP). */
export function resolveStoreUf(fiscal: FiscalIdentitySource, store: FiscalIdentitySource): string {
  const explicit = String(fiscal.uf || '').trim().toUpperCase().slice(0, 2);
  if (/^[A-Z]{2}$/.test(explicit)) return explicit;
  const match = String(store.cityUf || '').trim().match(/(?:^|[^A-Za-z])([A-Za-z]{2})$/);
  return match ? match[1].toUpperCase() : '';
}

/** Código de Regime Tributário da nota. Tem de ser o mesmo do cadastro na Receita (rejeição 180). */
export function crtForRegime(regime: TaxRegime): '1' | '3' | '4' {
  if (regime === 'mei') return '4';
  return regime === 'regime_regular' ? '3' : '1';
}

const CSOSN_TO_CST: Record<string, string> = {
  '101': '00',
  '102': '00',
  '103': '40',
  '201': '10',
  '202': '10',
  '203': '30',
  '300': '41',
  '400': '41',
  '500': '60',
  '900': '90',
};

const CST_TO_CSOSN: Record<string, string> = {
  '00': '102',
  '10': '202',
  '20': '102',
  '30': '203',
  '40': '400',
  '41': '400',
  '50': '400',
  '51': '900',
  '60': '500',
  '70': '202',
  '90': '900',
};

/** CST (regime regular) e CSOSN (Simples) são exclusivos: converte o código do cadastro para o do regime. */
export function resolveIcmsSituationCode(raw: unknown, regime: TaxRegime): string {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (regime === 'regime_regular') {
    if (digits.length === 3) return CSOSN_TO_CST[digits] || '00';
    return digits ? digits.padStart(2, '0') : '00';
  }
  if (digits.length === 3) return digits;
  return digits ? CST_TO_CSOSN[digits.padStart(2, '0')] || '102' : '102';
}

/** cClassTrib da Reforma Tributária tem 6 dígitos; os 3 primeiros são o CST do IBS/CBS. */
export function isValidCClassTrib(value: unknown): boolean {
  return /^\d{6}$/.test(String(value ?? '').trim());
}

/**
 * Quando parte dos itens fica fora da nota, desconto, frete e acréscimos acompanham os itens que ficaram.
 */
export function apportionFiscalAdjustments(params: {
  allItems: Array<{ excludeFromFiscal?: boolean; qty: number; unitPrice: number }>;
  discountBrl?: number;
  freightBrl?: number;
  additionsBrl?: number;
}): { discountBrl: number; freightBrl: number; additionsBrl: number } {
  let allCents = 0;
  let fiscalCents = 0;
  for (const it of params.allItems) {
    const cents = computeFiscalItemTotalCents(Number(it.qty), Number(it.unitPrice));
    allCents += cents;
    if (!it.excludeFromFiscal) fiscalCents += cents;
  }
  const share = (value?: number) =>
    allCents > 0 ? fromCents(Math.round((toCents(value ?? 0) * fiscalCents) / allCents)) : 0;
  return {
    discountBrl: share(params.discountBrl),
    freightBrl: share(params.freightBrl),
    additionsBrl: share(params.additionsBrl),
  };
}

/** Data (AAAA-MM-DD) no fuso de São Paulo para um instante ISO. */
export function getDateSaoPaulo(iso: string | null | undefined): string {
  if (!iso) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : getCalendarDateSaoPaulo(date);
}

/** Frase para o operador: "emitida" só quando a SEFAZ autorizou. */
export function describeFiscalOutcome(
  doc: Pick<FiscalDocument, 'model' | 'number' | 'status' | 'friendlyError'>,
): string {
  const label = `${doc.model === '65' ? 'NFC-e' : 'NF-e'} nº ${doc.number}`;
  switch (doc.status) {
    case 'authorized':
      return `${label} autorizada pela SEFAZ.`;
    case 'processing':
      return `${label} enviada; aguardando a resposta da SEFAZ.`;
    case 'pending_contingency':
      return `${label} ainda não foi transmitida. O envio é tentado de novo sozinho; acompanhe em Pendências.`;
    case 'canceled':
      return `${label} está cancelada.`;
    case 'inutilized':
      return `${label} está inutilizada.`;
    default:
      return `${label} foi rejeitada: ${doc.friendlyError || 'confira os dados fiscais'}`;
  }
}
