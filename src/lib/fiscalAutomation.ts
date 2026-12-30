import { officialIbsCbsRates } from './ibsCbsRates.ts';
import { formatBRL } from './utils.ts';
import type { FiscalDocument, InboundAcceptanceMode, StoreNotification, TaxRegime } from '../types/domain.ts';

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

export function inferUfFromAccessKey(accessKey?: string): string {
  const digits = String(accessKey || '').replace(/\D/g, '');
  if (digits.length < 2) return '';
  return IBGE_UF_BY_CODE[digits.slice(0, 2)] || '';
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
  const q = Number(qty);
  const p = Number(unitPrice);
  if (!Number.isFinite(q) || !Number.isFinite(p)) return 0;
  const sign = q < 0 !== p < 0 ? -1 : 1;
  const qScaled = BigInt(Math.round((Math.abs(q) + Number.EPSILON) * 10_000));
  const [intPart, fracPart = ''] = Math.abs(p).toFixed(10).split('.');
  const pScaled = BigInt(intPart) * 10_000_000_000n + BigInt(fracPart.padEnd(10, '0').slice(0, 10));
  // (q * 10^4) * (p * 10^10) = total * 10^14 -> divide por 10^12 para centavos (arredondamento metade para cima)
  const cents = Number((qScaled * pScaled + 500_000_000_000n) / 1_000_000_000_000n);
  return sign < 0 ? -cents : cents;
}

/** Divide um valor entre os itens na proporção do total de cada um, sem perder centavos. Itens sem preço dividem por igual. */
export function allocateByWeight(amountBrl: number, weights: number[]): number[] {
  const parts = weights.some((w) => toCents(w) > 0) ? weights.map(toCents) : weights.map(() => 1);
  let remaining = toCents(amountBrl);
  let weightLeft = parts.reduce((acc, w) => acc + w, 0);
  return parts.map((w) => {
    const cents = weightLeft > 0 ? Math.round((remaining * w) / weightLeft) : 0;
    remaining -= cents;
    weightLeft -= w;
    return fromCents(cents);
  });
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
    distributedDiscountsCents = allocateByWeight(fromCents(headerDiscountCents), rawItemTotalsCents.map(fromCents)).map(toCents);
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

/** Revenda de mercadoria, com ou sem ICMS-ST já pago. */
const RESALE_CFOPS = new Set(['5102', '6102', '5405', '6404', '5403', '6403', '6108']);
const ST_CFOPS = new Set(['1403', '2403', '5403', '6403', '5405', '6404', '5656', '6656', '5667', '6667']);

export function resolveOutboundSaleCfop(params: {
  rawCfop?: string;
  csosn?: string;
  icmsSt?: boolean;
  model: '55' | '65';
  storeUf?: string;
  customerUf?: string;
  /** Quem compra não é contribuinte do ICMS. */
  toConsumer?: boolean;
  isReturn?: boolean;
  /** Devolução de uma venda da própria loja: a mercadoria volta a entrar. */
  isEntry?: boolean;
}): string {
  const cfop = String(params.rawCfop || '').replace(/\D/g, '').slice(0, 4);
  const situation = String(params.csosn || '').replace(/\D/g, '');
  const storeUf = String(params.storeUf || '').trim().toUpperCase().slice(0, 2);
  const customerUf = String(params.customerUf || '').trim().toUpperCase().slice(0, 2);
  // NFC-e (Modelo 65) é sempre operação interna (5xxx); NF-e (55) pode ser interestadual (6xxx).
  const isInterstate = params.model === '55' && Boolean(customerUf) && Boolean(storeUf) && customerUf !== storeUf;
  // O CST ou CSOSN diz se o ICMS-ST já foi pago; o CFOP digitado só decide quando ele falta (rejeições 382 e 386).
  const isSt = situation ? situation === '500' || situation === '60' : Boolean(params.icmsSt) || ST_CFOPS.has(cfop);

  if (params.isReturn && params.isEntry) {
    if (isInterstate) return isSt ? '2411' : '2202';
    return isSt ? '1411' : '1202';
  }
  if (params.isReturn) {
    if (isInterstate) return isSt ? '6411' : '6202';
    return isSt ? '5411' : '5202';
  }

  // Consumidor de outro estado tem código próprio, com ou sem ICMS-ST já pago. O MEI usa sempre o 6102 (NT 2024.001).
  if (isInterstate && params.toConsumer) {
    if (['5101', '6101', '6107'].includes(cfop)) return '6107';
    if (!/^[56]\d{3}$/.test(cfop) || RESALE_CFOPS.has(cfop)) return '6108';
  }

  // O CFOP de saída do cadastro fica, ajustado ao destino, enquanto não contradiz o CST. O de entrada nunca é reaproveitado.
  if (/^[56]\d{3}$/.test(cfop) && ST_CFOPS.has(cfop) === isSt) {
    if (isInterstate) return cfop === '5405' ? '6404' : `6${cfop.slice(1)}`;
    return cfop === '6404' ? '5405' : `5${cfop.slice(1)}`;
  }
  if (isInterstate) return isSt ? '6404' : '6102';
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

  const pIbsScaled = Math.round(pIBS * 10_000);
  const pCbsScaled = Math.round(pCBS * 10_000);
  const vIbsCents = Math.round((params.itemNetCents * pIbsScaled) / 1_000_000);
  const vCbsCents = Math.round((params.itemNetCents * pCbsScaled) / 1_000_000);

  return {
    vBC: fromCents(params.itemNetCents),
    pIBS: pIbsScaled / 10_000,
    vIBS: fromCents(vIbsCents),
    pCBS: pCbsScaled / 10_000,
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

/** Os únicos que a SEFAZ aceita do MEI (NT 2024.001, rejeição 782). */
const MEI_CSOSN = new Set(['102', '300', '400', '900']);

/** CST (regime regular) e CSOSN (Simples) são exclusivos: converte o código do cadastro para o do regime. */
export function resolveIcmsSituationCode(raw: unknown, regime: TaxRegime): string {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (regime === 'regime_regular') {
    if (digits.length === 3) return CSOSN_TO_CST[digits] || '00';
    return digits ? digits.padStart(2, '0') : '00';
  }
  const csosn = digits.length === 3 ? digits : (digits && CST_TO_CSOSN[digits.padStart(2, '0')]) || '102';
  return regime === 'mei' && !MEI_CSOSN.has(csosn) ? '102' : csosn;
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

const count = (amount: number, one: string, many: string) => `${amount} ${amount === 1 ? one : many}`;

/** Aviso do painel da loja para a compra que entrou no estoque. Os tamanhos são os do `firebase-blueprint.json`. */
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
  /** Quem da loja lançou a nota. */
  acceptedByName?: string;
  /** Produtos que a loja nunca vendeu e que esperam preço. */
  newProductsCount?: number;
  createdAtIso?: string;
}): Omit<StoreNotification, 'createdAt' | 'updatedAt'> {
  const isAuto = params.acceptanceMode === 'AUTO';
  const nfeNumber = params.nfeNumber.slice(0, 30);
  const nfeSerie = params.nfeSerie.slice(0, 10);
  const supplierName = params.supplierName.slice(0, 120);
  const totalBrl = fromCents(toCents(params.totalBrl));
  const items = params.itemsIntegratedCount;
  const newProducts = params.newProductsCount ?? 0;
  const by = isAuto ? 'aceita automaticamente' : `aceita por ${(params.acceptedByName || 'alguém da loja').slice(0, 80)}`;
  const entry =
    items === 0
      ? 'a loja deixou todos os itens fora do estoque.'
      : `${items === 1 ? 'entrou' : 'entraram'} no estoque ${count(items, 'item', 'itens')}, em ${count(params.batchesCreatedCount, 'lote', 'lotes')}.`;
  const sentences = [
    `NF-e ${nfeNumber}, série ${nfeSerie}, de ${supplierName}, no valor de ${formatBRL(totalBrl)}, ${by}: ${entry}`,
    newProducts > 0 && `${count(newProducts, 'produto novo espera', 'produtos novos esperam')} o preço em Catálogo.`,
    // Entrar no estoque não responde ao Fisco: a loja ainda diz se a compra é dela.
    isAuto && 'Confirmar ou recusar a compra na SEFAZ continua com a loja.',
  ];
  return {
    // A chave inteira: o fim dela se repete entre fornecedores que numeram as notas do mesmo jeito.
    id: `notif_nfe_${params.accessKey}`,
    storeId: params.storeId,
    type: isAuto ? 'inbound_nfe_auto_accepted' : 'inbound_nfe_manual_accepted',
    title: `Entrada ${isAuto ? 'automática' : 'manual'} no estoque: NF-e ${nfeNumber}`,
    message: sentences.filter(Boolean).join(' '),
    acceptanceMode: params.acceptanceMode,
    nfeAccessKey: params.accessKey,
    nfeNumber,
    nfeSerie,
    supplierName,
    totalBrl,
    itemsIntegratedCount: items,
    batchesCreatedCount: params.batchesCreatedCount,
    read: false,
    createdAtIso: params.createdAtIso ?? new Date().toISOString(),
  };
}
