import type { ProductBatch, ProductVariant, StoreOrder } from '../types/domain.ts';
import { lotsByVariant, stockCostBrl } from './stockCost.ts';

/**
 * Lê um valor em reais digitado no formato brasileiro ("1.250,00", "R$ 12,5") ou com ponto decimal ("12.50").
 * Devolve `null` quando não dá para entender, para a tela avisar em vez de gravar outro valor.
 */
export function parseBrlInput(raw: string): number | null {
  const clean = raw.replace(/R\$|\s/g, '');
  // "1.250,00", "1.250" ou "12,5"; sem vírgula e sem grupos de milhar, o ponto é decimal ("12.50").
  const parts = clean.match(/^([1-9]\d{0,2}(?:\.\d{3})+|\d+)(?:,(\d+))?$/) || clean.match(/^(\d+)\.(\d+)$/);
  if (!parts) return null;
  const [, whole, fraction = ''] = parts;
  // Arredonda pelos dígitos: em ponto flutuante, 10,075 viraria 10,07.
  const cents = Number(whole.replace(/\./g, '')) * 100 + Number(fraction.slice(0, 2).padEnd(2, '0'));
  return (cents + (Number(fraction[2] || 0) >= 5 ? 1 : 0)) / 100;
}

/** Lê uma quantidade ou um percentual digitado ("1.250,5", "12,5" ou "12.5"). `null` quando não dá para entender. */
export function parseDecimalInput(raw: string): number | null {
  const clean = raw.replace(/\s/g, '');
  if (/^([1-9]\d{0,2}(\.\d{3})+|\d+)(,\d+)?$/.test(clean)) return Number(clean.replace(/\./g, '').replace(',', '.'));
  return /^\d+\.\d+$/.test(clean) ? Number(clean) : null;
}

export function formatBRL(value: number): string {
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  }).format(Number.isFinite(value) ? value : 0);
}

/** Quantidade com até três casas: "1.250,5". */
export function formatQty(value: number): string {
  return new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 3 }).format(Number.isFinite(value) ? value : 0);
}

export function formatKg(value: number): string {
  return `${formatQty(value)} kg`;
}

/** Dia e hora de Brasília, como "03/01/2027, 14:30". */
export const formatDateTimeBR = (time: string | number) =>
  time ? new Date(time).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo' }) : '';

export function formatDateBR(isoDate: string): string {
  if (!isoDate) return '—';
  const clean = isoDate.slice(0, 10);
  const parts = clean.split('-');
  if (parts.length !== 3) return isoDate;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

/** Validade ainda não informada. Fica no fim da fila FEFO e não conta como vencido nem a vencer. */
export const NO_EXPIRY_DATE = '9999-12-31';

export function describeBatchExpiry(expiresAt: string): string {
  return !expiresAt || expiresAt === NO_EXPIRY_DATE ? 'Sem validade informada' : `Vence ${formatDateBR(expiresAt)}`;
}

/** O dia em Brasília, "AAAA-MM-DD". */
export function todayIsoDate(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** `true` só para um dia que existe no calendário: 2027-02-30 não passa. */
export function isRealIsoDate(value: string): boolean {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value) : NaN;
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
}

export function roundBrl(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Valor de um item em centavos, com conta exata para o granel (até 4 casas no peso). Carrinho, sacola, servidor e nota
 * fiscal usam esta conta: com o arredondamento de cada um, o total da tela saía diferente do gravado.
 */
export function lineTotalCents(qty: number, unitPrice: number): number {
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

export const lineTotalBrl = (qty: number, unitPrice: number): number => lineTotalCents(qty, unitPrice) / 100;

export function addDaysIsoDate(baseIso: string, days: number): string {
  const [y, m, d] = baseIso.slice(0, 10).split('-').map(Number);
  const date = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function daysUntil(isoDate: string, referenceIso = todayIsoDate()): number {
  if (!isoDate) return 9999;
  const [y1, m1, d1] = referenceIso.slice(0, 10).split('-').map(Number);
  const [y2, m2, d2] = isoDate.slice(0, 10).split('-').map(Number);
  const t1 = Date.UTC(y1, (m1 || 1) - 1, d1 || 1);
  const t2 = Date.UTC(y2, (m2 || 1) - 1, d2 || 1);
  return Math.round((t2 - t1) / 86400000);
}

export function computeMarginPercent(costPrice: number, salePrice: number): number {
  if (salePrice <= 0) return 0;
  // Preço de centavos com custo alto passaria do que o banco aceita, e a gravação seria negada.
  return Math.max(-1000, Number((((salePrice - costPrice) / salePrice) * 100).toFixed(2)));
}

/** Texto para busca: sem acento, maiúscula ou pontuação. */
export function normalizeSearchText(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Busca por palavras, em qualquer ordem: todas precisam aparecer em algum dos textos. */
export function textFilter(search: string): (...texts: string[]) => boolean {
  const words = normalizeSearchText(search).split(' ').filter(Boolean);
  return (...texts) => {
    const all = normalizeSearchText(texts.join(' '));
    return words.every((word) => all.includes(word));
  };
}

export function sanitizeSlug(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50) || 'categoria';
}

export function makeSafeId(prefix: string): string {
  const uuid =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Date.now().toString(36);
  const stamp = Date.now().toString(36);
  return `${prefix}_${stamp}_${uuid}`.replace(/[^a-zA-Z0-9_-]/g, '');
}

const createdAtMs = (order: StoreOrder) => (order.createdAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0;

/** O mais novo primeiro. O fim do número do pedido é sorteado: no mesmo dia, quem diz a ordem é a hora da gravação. */
export function sortNewestOrders(orders: Iterable<StoreOrder>): StoreOrder[] {
  return [...orders].sort(
    (a, b) => b.orderDate.localeCompare(a.orderDate) || createdAtMs(b) - createdAtMs(a) || b.orderNumber.localeCompare(a.orderNumber),
  );
}

export function sortBatchesFefo(batches: ProductBatch[]): ProductBatch[] {
  return [...batches].sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
}

export function isBatchExpired(expiresAt: string, referenceIso = todayIsoDate()): boolean {
  return daysUntil(expiresAt, referenceIso) < 0;
}

export interface AbcCurveRow {
  variantId: string;
  productName: string;
  label: string;
  stockQty: number;
  unitCost: number;
  stockValue: number;
  sharePercent: number;
  cumulativePercent: number;
  abcClass: 'A' | 'B' | 'C';
}

export function calculateAbcCurve(variants: ProductVariant[], batches: ProductBatch[]): AbcCurveRow[] {
  const lots = lotsByVariant(batches);
  const rows = variants
    .map((v) => {
      const stockValue = stockCostBrl(v, lots.get(v.id) ?? []);
      return {
        variantId: v.id,
        productName: v.productName,
        label: v.label,
        stockQty: v.stockQty,
        unitCost: v.costPrice,
        stockValue,
      };
    })
    .sort((a, b) => b.stockValue - a.stockValue);

  const totalValue = rows.reduce((sum, r) => sum + r.stockValue, 0);
  let cumulative = 0;

  return rows.map((r, idx) => {
    const sharePercent = totalValue > 0 ? (r.stockValue / totalValue) * 100 : 0;
    const prevCumulative = cumulative;
    cumulative += sharePercent;
    const abcClass: 'A' | 'B' | 'C' =
      idx === 0 || prevCumulative < 80
        ? 'A'
        : prevCumulative < 95
          ? 'B'
          : 'C';
    return {
      ...r,
      sharePercent: Number(sharePercent.toFixed(1)),
      cumulativePercent: Number(Math.min(100, cumulative).toFixed(1)),
      abcClass,
    };
  });
}

export interface CepAddressResult {
  street: string;
  neighborhood: string;
  city: string;
  state: string;
  /** Código IBGE do município (7 dígitos), exigido no endereço da NF-e. */
  ibgeCode: string;
}

/** Preenche o endereço da nota com o CEP consultado, sem apagar o que o CEP não traz. */
export function mergeCepIntoAddress<
  T extends { logradouro: string; bairro: string; cidade: string; uf: string; codigoMunicipio: string },
>(address: T, found: CepAddressResult): T {
  return {
    ...address,
    logradouro: found.street || address.logradouro,
    bairro: found.neighborhood || address.bairro,
    cidade: found.city || address.cidade,
    uf: found.state || address.uf,
    codigoMunicipio: found.ibgeCode || address.codigoMunicipio,
  };
}

const cepCache = new Map<string, CepAddressResult>();
const CEP_TIMEOUT_MS = 8000;

export async function lookupCep(rawCep: string): Promise<CepAddressResult> {
  const digits = rawCep.replace(/\D/g, '');
  if (digits.length !== 8) {
    throw new Error('Informe um CEP válido com 8 dígitos.');
  }
  const cached = cepCache.get(digits);
  if (cached) {
    return cached;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CEP_TIMEOUT_MS);
  try {
    const response = await fetch(`https://viacep.com.br/ws/${digits}/json/`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error('Não foi possível consultar o CEP no momento.');
    }
    const data = (await response.json()) as {
      erro?: boolean;
      logradouro?: string;
      bairro?: string;
      localidade?: string;
      uf?: string;
      ibge?: string;
    };
    if (data.erro) {
      throw new Error('CEP não encontrado na base dos Correios.');
    }
    const result: CepAddressResult = {
      street: data.logradouro ?? '',
      neighborhood: data.bairro ?? '',
      city: data.localidade ?? '',
      state: data.uf ?? '',
      ibgeCode: data.ibge ?? '',
    };
    cepCache.set(digits, result);
    return result;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('Consulta de CEP excedeu o tempo limite. Tente novamente.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function isValidCpfDigits(digits: string): boolean {
  if (digits.length !== 11 || /^(\d)\1{10}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += Number(digits[i]) * (10 - i);
  let check = (sum * 10) % 11;
  if (check === 10) check = 0;
  if (check !== Number(digits[9])) return false;

  sum = 0;
  for (let i = 0; i < 10; i++) sum += Number(digits[i]) * (11 - i);
  check = (sum * 10) % 11;
  if (check === 10) check = 0;
  return check === Number(digits[10]);
}

function isValidCnpjDigits(digits: string): boolean {
  if (digits.length !== 14 || /^(\d)\1{13}$/.test(digits)) return false;
  const weights1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const weights2 = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];

  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(digits[i]) * weights1[i];
  let rem = sum % 11;
  const d1 = rem < 2 ? 0 : 11 - rem;
  if (d1 !== Number(digits[12])) return false;

  sum = 0;
  for (let i = 0; i < 13; i++) sum += Number(digits[i]) * weights2[i];
  rem = sum % 11;
  const d2 = rem < 2 ? 0 : 11 - rem;
  return d2 === Number(digits[13]);
}

export function validateCpfOrCnpjFormat(raw: string): boolean {
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 0) return true;
  if (digits.length === 11) return isValidCpfDigits(digits);
  if (digits.length === 14) return isValidCnpjDigits(digits);
  return false;
}

export function sanitizeCsvCell(value: unknown): string {
  const raw = String(value ?? '');
  const trimmedStart = raw.replace(/^\s+/, '');
  const neutralized = /^[=+\-@\t\r]/.test(trimmedStart) ? `'${raw}` : raw;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

export function calculateRecipeExpiry(issuedAtIso: string, continuousUse: boolean): string {
  // Portaria SDA/MAPA nº 837/2025: 30 dias padrao ou ate 180 dias para uso continuo
  return addDaysIsoDate(issuedAtIso, continuousUse ? 180 : 30);
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isValidStoreId(storeId: string): boolean {
  return /^[a-zA-Z0-9_-]{1,128}$/.test(storeId);
}

export function storeSubpath(storeId: string, subcollection: string): string {
  if (!isValidStoreId(storeId)) {
    throw new Error('Identificador de loja inválido.');
  }
  return `stores/${storeId}/${subcollection}`;
}

const MERCADOPAGO_ALLOWED_DOMAINS = [
  'mercadopago.com.br',
  'mercadopago.com',
  'mercadopago.com.ar',
  'mercadopago.com.mx',
  'mercadopago.cl',
  'mercadopago.com.co',
  'mercadopago.com.pe',
  'mercadopago.com.uy',
];

export function isSafeMercadoPagoCheckoutUrl(rawUrl?: string | null): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return MERCADOPAGO_ALLOWED_DOMAINS.some(
      (domain) => host === domain || host.endsWith(`.${domain}`),
    );
  } catch {
    return false;
  }
}

export function redirectToMercadoPagoCheckout(
  rawUrl: string,
): 'redirected' | 'iframe' | 'invalid' {
  if (!isSafeMercadoPagoCheckoutUrl(rawUrl)) return 'invalid';
  if (typeof window === 'undefined') return 'invalid';
  const cleanUrl = new URL(rawUrl.trim()).toString();
  try {
    if (window.self !== window.top) {
      return 'iframe';
    }
  } catch {
    return 'iframe';
  }
  window.location.href = cleanUrl;
  return 'redirected';
}

