import { canonicalizeProductImageUrl } from './imageAssets.ts';
import type {
  CatalogCategory,
  Product,
  ProductVariant,
  StoreMainSettings,
  StoreTenant,
} from '../types/domain.ts';

export const VALID_STORE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export interface PublicStoreInfo {
  id: string;
  name: string;
  cityUf: string;
  contactPhone: string;
  isDemo: boolean;
}

export interface PublicCatalogPayload {
  store: PublicStoreInfo;
  categories: CatalogCategory[];
  products: Product[];
  variants: ProductVariant[];
}

export interface GuestCartItemSnapshot {
  variantId: string;
  productId: string;
  qty: number;
}

/**
 * Monta a URL pública de acesso ao catálogo de um lojista específico.
 */
export function buildStorefrontUrl(origin: string, storeId: string): string {
  const cleanOrigin = origin.trim().replace(/\/+$/, '');
  const cleanId = storeId.trim();
  if (!cleanOrigin || !VALID_STORE_ID_RE.test(cleanId)) {
    return '';
  }
  return `${cleanOrigin}/?loja=${encodeURIComponent(cleanId)}`;
}

/**
 * Extrai e valida o storeId de `?loja=...`, `?store=...` ou `/loja/<storeId>`.
 */
export function parseStoreIdFromUrl(
  search: string,
  pathname = '/',
): string | null {
  try {
    const params = new URLSearchParams(search || '');
    const fromQuery = (params.get('loja') || params.get('store') || '').trim();
    if (fromQuery && VALID_STORE_ID_RE.test(fromQuery)) {
      return fromQuery;
    }
  } catch {
    // ignore malformed query string
  }

  const pathMatch = (pathname || '').match(/^\/loja\/([^/]+)\/?$/i);
  if (pathMatch && pathMatch[1]) {
    try {
      const decoded = decodeURIComponent(pathMatch[1]).trim();
      if (VALID_STORE_ID_RE.test(decoded)) {
        return decoded;
      }
    } catch {
      return null;
    }
  }

  return null;
}

/** O que a loja virtual mostra do produto. Fornecedor e dados fiscais não saem da loja. */
export function toPublicProduct(p: Product): Product {
  return {
    id: p.id,
    name: p.name,
    sku: p.sku || '',
    categoryId: p.categoryId,
    categoryName: p.categoryName || '',
    subdivision: p.subdivision || '',
    productType: p.productType || '',
    brand: p.brand || '',
    supplier: '',
    description: p.description || '',
    indication: p.indication || '',
    imageUrl: p.imageUrl ? canonicalizeProductImageUrl(p.imageUrl, p) : '',
    restrictionType: p.restrictionType || 'livre',
    ncm: '',
    cest: '',
    cfop: '',
    csosn: '',
    origin: '',
    unit: p.unit || 'UN',
    gtin: '',
    ibsCbsClass: '',
    active: true,
  };
}

/** Preço de custo e margem não saem da loja. O saldo já vem sem o que está reservado. */
export function toPublicVariant(v: ProductVariant): ProductVariant {
  const available = Math.max(0, Math.round(((Number(v.stockQty) || 0) - (Number(v.reservedQty) || 0)) * 1000) / 1000);
  return {
    id: v.id,
    productId: v.productId,
    productName: v.productName,
    label: v.label,
    sku: v.sku || '',
    barcode: '',
    packWeightKg: Number(v.packWeightKg) || 1,
    isBulk: Boolean(v.isBulk),
    bulkSourceVariantId: '',
    costPrice: 0,
    salePrice: Math.max(0, Number(v.salePrice) || 0),
    marginPercent: 0,
    stockQty: available,
    minStock: 0,
    reservedQty: 0,
    active: true,
  };
}

/**
 * Filtra rigorosamente o catálogo público de um lojista para nunca expor
 * preço de custo, margem, fornecedor, dados fiscais internos, CNPJ ou e-mail do proprietário.
 */
export function sanitizePublicStoreCatalog(input: {
  store: StoreTenant;
  mainSettings?: Partial<StoreMainSettings> | null;
  categories: CatalogCategory[];
  products: Product[];
  variants: ProductVariant[];
}): PublicCatalogPayload {
  const { store, mainSettings, categories, products, variants } = input;

  const publicStore: PublicStoreInfo = {
    id: store.id,
    name: (mainSettings?.storeName || store.name || 'Loja CampoPet').slice(0, 140),
    cityUf: (mainSettings?.cityUf || store.cityUf || '').slice(0, 100),
    contactPhone: (store.contactPhone || '').slice(0, 40),
    isDemo: Boolean(store.isDemo),
  };

  const publicCategories: CatalogCategory[] = categories
    .filter((c) => c.active !== false)
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
    .map((c) => ({
      id: c.id,
      name: c.name,
      slug: c.slug,
      subdivisionLabel: c.subdivisionLabel || 'Espécie',
      subdivisions: Array.isArray(c.subdivisions) ? c.subdivisions : [],
      productTypes: Array.isArray(c.productTypes) ? c.productTypes : [],
      sortOrder: c.sortOrder ?? 0,
      active: true,
    }));

  const publicProducts = products
    .filter((p) => p.active !== false)
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'))
    .map(toPublicProduct);
  const activeProductIds = new Set(publicProducts.map((p) => p.id));
  const publicVariants = variants
    .filter((v) => v.active !== false && activeProductIds.has(v.productId))
    .sort((a, b) => a.productName.localeCompare(b.productName, 'pt-BR'))
    .map(toPublicVariant);

  return {
    store: publicStore,
    categories: publicCategories,
    products: publicProducts,
    variants: publicVariants,
  };
}

function guestCartStorageKey(storeId: string): string {
  return `campopet_guest_cart_${storeId}`;
}

export function saveGuestCartSnapshots(
  storeId: string,
  items: GuestCartItemSnapshot[],
): void {
  if (typeof localStorage === 'undefined' || !VALID_STORE_ID_RE.test(storeId)) return;
  try {
    const clean = items
      .filter((i) => i.variantId && i.productId && Number.isFinite(i.qty) && i.qty > 0)
      .slice(0, 50);
    if (clean.length === 0) {
      localStorage.removeItem(guestCartStorageKey(storeId));
    } else {
      localStorage.setItem(guestCartStorageKey(storeId), JSON.stringify(clean));
    }
  } catch {
    // ignore storage quota errors
  }
}

export function loadGuestCartSnapshots(storeId: string): GuestCartItemSnapshot[] {
  if (typeof localStorage === 'undefined' || !VALID_STORE_ID_RE.test(storeId)) return [];
  try {
    const raw = localStorage.getItem(guestCartStorageKey(storeId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (i): i is GuestCartItemSnapshot =>
          Boolean(i) &&
          typeof i.variantId === 'string' &&
          typeof i.productId === 'string' &&
          typeof i.qty === 'number' &&
          i.qty > 0,
      )
      .slice(0, 50);
  } catch {
    return [];
  }
}

export function clearGuestCartSnapshots(storeId: string): void {
  if (typeof localStorage === 'undefined' || !VALID_STORE_ID_RE.test(storeId)) return;
  try {
    localStorage.removeItem(guestCartStorageKey(storeId));
  } catch {
    // ignore storage errors
  }
}
