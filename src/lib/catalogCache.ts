import type {
  CatalogCategory,
  Product,
  ProductVariant,
  StoreMainSettings,
  StoreTenant,
} from '../types/domain.ts';

export interface CachedCatalogEntry {
  store: StoreTenant | null;
  mainSettings: StoreMainSettings | null;
  categories: CatalogCategory[];
  products: Product[];
  variants: ProductVariant[];
  expiresAt: number;
  cachedAt: number;
}

export const CATALOG_CACHE_BASE_TTL_MS = 60_000;
export const CATALOG_CACHE_JITTER_RATIO = 0.2; // ±20% jitter anti-thundering-herd
const MAX_CACHE_ENTRIES = 50;

const memoryCache = new Map<string, CachedCatalogEntry>();
const inFlightRequests = new Map<string, Promise<Omit<CachedCatalogEntry, 'expiresAt' | 'cachedAt'>>>();
const storeVersions = new Map<string, number>();

export function computeJitteredTtlMs(
  baseTtlMs = CATALOG_CACHE_BASE_TTL_MS,
  jitterRatio = CATALOG_CACHE_JITTER_RATIO,
  randomFn: () => number = Math.random,
): number {
  const safeBase = Math.max(1_000, baseTtlMs);
  const clampedJitter = Math.min(0.5, Math.max(0, jitterRatio));
  const offset = (randomFn() * 2 - 1) * clampedJitter;
  return Math.round(safeBase * (1 + offset));
}

function getVersion(storeId: string): number {
  return storeVersions.get(storeId) || 0;
}

function bumpVersion(storeId?: string): void {
  if (!storeId) {
    for (const key of new Set([...memoryCache.keys(), ...inFlightRequests.keys(), ...storeVersions.keys()])) {
      storeVersions.set(key, getVersion(key) + 1);
    }
    return;
  }
  storeVersions.set(storeId, getVersion(storeId) + 1);
}

function evictOverflowIfNeeded(): void {
  while (memoryCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value;
    if (!oldestKey) break;
    memoryCache.delete(oldestKey);
  }
}

export function getCachedStoreCatalog(storeId: string): CachedCatalogEntry | null {
  if (!storeId) return null;
  const entry = memoryCache.get(storeId);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    memoryCache.delete(storeId);
    return null;
  }
  // Renova posição LRU
  memoryCache.delete(storeId);
  memoryCache.set(storeId, entry);
  return entry;
}

export function setCachedStoreCatalog(
  storeId: string,
  payload: Omit<CachedCatalogEntry, 'expiresAt' | 'cachedAt'>,
  options?: { baseTtlMs?: number; randomFn?: () => number },
): void {
  if (!storeId) return;
  const now = Date.now();
  const ttlMs = computeJitteredTtlMs(
    options?.baseTtlMs ?? CATALOG_CACHE_BASE_TTL_MS,
    CATALOG_CACHE_JITTER_RATIO,
    options?.randomFn,
  );
  if (memoryCache.has(storeId)) {
    memoryCache.delete(storeId);
  }
  memoryCache.set(storeId, {
    ...payload,
    cachedAt: now,
    expiresAt: now + ttlMs,
  });
  evictOverflowIfNeeded();
}

/**
 * Executa carregamento de catálogo por loja com:
 * - isolamento estrito por `storeId`
 * - deduplicação single-flight de chamadas simultâneas
 * - expiração com jitter (±20%)
 * - proteção contra gravação de resposta antiga após invalidação (`storeVersions`)
 * - falhas não ficam envenenadas em cache nem em `inFlightRequests`
 */
export async function getOrLoadStoreCatalog(
  storeId: string,
  loader: () => Promise<Omit<CachedCatalogEntry, 'expiresAt' | 'cachedAt'>>,
  options?: { forceRefresh?: boolean; baseTtlMs?: number; randomFn?: () => number },
): Promise<{ entry: Omit<CachedCatalogEntry, 'expiresAt' | 'cachedAt'>; cacheHit: boolean; singleFlightJoined: boolean }> {
  if (!storeId) {
    throw new Error('storeId obrigatório para cache de catálogo.');
  }

  if (!options?.forceRefresh) {
    const cached = getCachedStoreCatalog(storeId);
    if (cached) {
      return {
        entry: {
          store: cached.store,
          mainSettings: cached.mainSettings,
          categories: cached.categories,
          products: cached.products,
          variants: cached.variants,
        },
        cacheHit: true,
        singleFlightJoined: false,
      };
    }

    const existingFlight = inFlightRequests.get(storeId);
    if (existingFlight) {
      const entry = await existingFlight;
      return { entry, cacheHit: false, singleFlightJoined: true };
    }
  }

  const startVersion = getVersion(storeId);
  const promise = loader()
    .then((result) => {
      // Apenas grava no cache se nenhuma invalidação ocorreu durante o voo
      if (getVersion(storeId) === startVersion) {
        setCachedStoreCatalog(storeId, result, {
          baseTtlMs: options?.baseTtlMs,
          randomFn: options?.randomFn,
        });
      }
      return result;
    })
    .finally(() => {
      if (inFlightRequests.get(storeId) === promise) {
        inFlightRequests.delete(storeId);
      }
    });

  if (!options?.forceRefresh) {
    inFlightRequests.set(storeId, promise);
  }

  const entry = await promise;
  return { entry, cacheHit: false, singleFlightJoined: false };
}

export function invalidateStoreCatalogCache(storeId?: string): void {
  bumpVersion(storeId);
  if (!storeId) {
    memoryCache.clear();
    inFlightRequests.clear();
    return;
  }
  memoryCache.delete(storeId);
  inFlightRequests.delete(storeId);
}

export function getCatalogCacheStats(): {
  entries: number;
  inFlight: number;
  maxEntries: number;
} {
  return {
    entries: memoryCache.size,
    inFlight: inFlightRequests.size,
    maxEntries: MAX_CACHE_ENTRIES,
  };
}
