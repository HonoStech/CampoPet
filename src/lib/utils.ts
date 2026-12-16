import type { ProductBatch, ProductVariant } from '../types/domain.ts';

export function formatBRL(value: number): string {
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  }).format(Number.isFinite(value) ? value : 0);
}

export function formatKg(value: number): string {
  return `${new Intl.NumberFormat('pt-BR', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 3,
  }).format(Number.isFinite(value) ? value : 0)} kg`;
}

export function formatDateBR(isoDate: string): string {
  if (!isoDate) return '—';
  const clean = isoDate.slice(0, 10);
  const parts = clean.split('-');
  if (parts.length !== 3) return isoDate;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

export function todayIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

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
  return Number((((salePrice - costPrice) / salePrice) * 100).toFixed(2));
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
  const random = Math.random().toString(36).slice(2, 8);
  const stamp = Date.now().toString(36);
  return `${prefix}_${stamp}_${random}`.replace(/[^a-zA-Z0-9_-]/g, '');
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

export function calculateAbcCurve(variants: ProductVariant[]): AbcCurveRow[] {
  const rows = variants
    .map((v) => {
      const stockValue = Math.max(0, v.stockQty * v.costPrice);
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
}

export async function lookupCep(rawCep: string): Promise<CepAddressResult> {
  const digits = rawCep.replace(/\D/g, '');
  if (digits.length !== 8) {
    throw new Error('Informe um CEP válido com 8 dígitos.');
  }
  const response = await fetch(`https://viacep.com.br/ws/${digits}/json/`);
  if (!response.ok) {
    throw new Error('Não foi possível consultar o CEP no momento.');
  }
  const data = (await response.json()) as {
    erro?: boolean;
    logradouro?: string;
    bairro?: string;
    localidade?: string;
    uf?: string;
  };
  if (data.erro) {
    throw new Error('CEP não encontrado na base dos Correios.');
  }
  return {
    street: data.logradouro ?? '',
    neighborhood: data.bairro ?? '',
    city: data.localidade ?? '',
    state: data.uf ?? '',
  };
}

export function validateCpfOrCnpjFormat(raw: string): boolean {
  const digits = raw.replace(/\D/g, '');
  return digits.length === 0 || digits.length === 11 || digits.length === 14;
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
