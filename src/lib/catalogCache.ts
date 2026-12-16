import type {
  CatalogCategory,
  Product,
  ProductVariant,
  StoreMainSettings,
  StoreTenant,
} from '../types/domain.ts';

interface CachedCatalogEntry {
  store: StoreTenant | null;
  mainSettings: StoreMainSettings | null;
  categories: CatalogCategory[];
  products: Product[];
  variants: ProductVariant[];
  expiresAt: number;
}

const CATALOG_CACHE_TTL_MS = 60_000;
const memoryCache = new Map<string, CachedCatalogEntry>();

export function getCachedStoreCatalog(storeId: string): CachedCatalogEntry | null {
  const entry = memoryCache.get(storeId);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    memoryCache.delete(storeId);
    return null;
  }
  return entry;
}

export function setCachedStoreCatalog(
  storeId: string,
  payload: Omit<CachedCatalogEntry, 'expiresAt'>,
): void {
  memoryCache.set(storeId, {
    ...payload,
    expiresAt: Date.now() + CATALOG_CACHE_TTL_MS,
  });
}

export function invalidateStoreCatalogCache(storeId?: string): void {
  if (!storeId) {
    memoryCache.clear();
    return;
  }
  memoryCache.delete(storeId);
}
