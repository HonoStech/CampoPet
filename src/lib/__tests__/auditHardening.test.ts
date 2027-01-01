import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CATALOG_CACHE_BASE_TTL_MS,
  CATALOG_CACHE_JITTER_RATIO,
  computeJitteredTtlMs,
  getCachedStoreCatalog,
  getCatalogCacheStats,
  getOrLoadStoreCatalog,
  invalidateStoreCatalogCache,
  setCachedStoreCatalog,
  type CachedCatalogEntry,
} from '../catalogCache.ts';
import {
  computePercentiles,
  getRecentQuerySamples,
  getSessionQueryMetrics,
  recordQuerySample,
  resetSessionQueryMetrics,
  sanitizeLogicalPath,
} from '../queryMetrics.ts';
import { createPublicCatalogCache } from '../../../server/app.ts';
import { createBoundedRateLimiter } from '../../../server/rateLimiter.ts';

function makeEntry(storeId: string): Omit<CachedCatalogEntry, 'expiresAt' | 'cachedAt'> {
  return {
    store: {
      id: storeId,
      name: `Loja ${storeId}`,
      cityUf: 'Ribeirão Preto / SP',
      status: 'active',
      plan: 'essential',
      ownerName: 'Owner',
      ownerEmail: 'owner@example.test',
      contactPhone: '',
      maxUsers: 5,
      cnpj: '',
      stateRegistration: '',
      taxRegime: 'simples_nacional',
      hasA1Certificate: false,
      nfceSerie: '001',
      nfceNextNumber: 1,
      isDemo: false,
      createdByUid: 'uid_owner',
    },
    mainSettings: null,
    categories: [],
    products: [],
    variants: [],
  };
}

test('sanitizeLogicalPath masks tenant IDs, UIDs, emails, and long tokens', () => {
  assert.equal(
    sanitizeLogicalPath('stores/store_abc123/orders/ord_999'),
    'stores/{storeId}/orders/{id}',
  );
  assert.equal(
    sanitizeLogicalPath('users/uid_secret_12345'),
    'users/{uid}',
  );
  assert.equal(
    sanitizeLogicalPath('organizations/org_42/stockTransfers/tr_88'),
    'organizations/{orgId}/stockTransfers/{id}',
  );
  assert.equal(
    sanitizeLogicalPath('storeInvites/inv_abc'),
    'storeInvites/{inviteId}',
  );
  assert.equal(
    sanitizeLogicalPath('stores/demo_campopet/customers/maria@exemplo.com.br'),
    'stores/{storeId}/customers/{id}',
  );
  assert.equal(
    sanitizeLogicalPath('audit/maria@exemplo.com.br'),
    'audit/{redacted}',
  );
  const redactedLong = sanitizeLogicalPath('stores/store_a/orders/eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_very_long_token');
  assert.ok(!redactedLong.includes('eyJhbGci'), 'must not expose JWT-like segments');
});

test('queryMetrics records duration percentiles, retries, and error classes without PII', () => {
  resetSessionQueryMetrics();
  for (let i = 1; i <= 100; i += 1) {
    recordQuerySample({
      operation: 'list',
      moduleName: 'workspaceCore',
      logicalPath: 'stores/private_store_999/products',
      durationMs: i * 10,
      docsCount: 24,
      attempts: i % 10 === 0 ? 2 : 1,
      errorCategory: i === 100 ? 'conflict' : null,
      errorCode: i === 100 ? 'aborted' : null,
    });
  }

  const samples = getRecentQuerySamples(100);
  assert.equal(samples.length, 100);
  assert.ok(samples.every((s) => !s.logicalPath.includes('private_store_999')));

  const summary = getSessionQueryMetrics();
  assert.equal(summary.totalQueries, 100);
  assert.equal(summary.totalDocsRead, 2400);
  assert.equal(summary.totalRetries, 10);
  assert.equal(summary.totalErrors, 1);
  assert.equal(summary.errorsByCategory.conflict, 1);
  assert.ok(summary.latency.p50Ms >= 490 && summary.latency.p50Ms <= 520);
  assert.ok(summary.latency.p95Ms >= 940 && summary.latency.p95Ms <= 960);
  assert.ok(summary.latency.p99Ms >= 980 && summary.latency.p99Ms <= 1000);
  assert.equal(computePercentiles([]).p95Ms, 0);
});

test('catalogCache deduplicates 50 concurrent calls via single-flight', async () => {
  invalidateStoreCatalogCache();
  let loaderCalls = 0;

  const promises = Array.from({ length: 50 }, () =>
    getOrLoadStoreCatalog('store_sf_1', async () => {
      loaderCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return makeEntry('store_sf_1');
    }),
  );

  const results = await Promise.all(promises);
  assert.equal(loaderCalls, 1);
  assert.equal(results.length, 50);
  assert.ok(results.every((r) => r.entry.store?.id === 'store_sf_1'));
  assert.equal(results.filter((r) => r.singleFlightJoined).length, 49);

  const stats = getCatalogCacheStats();
  assert.equal(stats.inFlight, 0);
  assert.ok(stats.entries >= 1);
});

test('catalogCache respects jittered TTL bounds and isolates stores', () => {
  invalidateStoreCatalogCache();
  for (let i = 0; i < 40; i += 1) {
    const ttl = computeJitteredTtlMs(CATALOG_CACHE_BASE_TTL_MS, CATALOG_CACHE_JITTER_RATIO);
    assert.ok(ttl >= CATALOG_CACHE_BASE_TTL_MS * 0.8);
    assert.ok(ttl <= CATALOG_CACHE_BASE_TTL_MS * 1.2);
  }

  setCachedStoreCatalog('store_alpha', makeEntry('store_alpha'));
  setCachedStoreCatalog('store_beta', makeEntry('store_beta'));

  assert.equal(getCachedStoreCatalog('store_alpha')?.store?.id, 'store_alpha');
  assert.equal(getCachedStoreCatalog('store_beta')?.store?.id, 'store_beta');
  assert.equal(getCachedStoreCatalog('store_gamma'), null);

  invalidateStoreCatalogCache('store_alpha');
  assert.equal(getCachedStoreCatalog('store_alpha'), null);
  assert.equal(getCachedStoreCatalog('store_beta')?.store?.id, 'store_beta');
});

test('catalogCache prevents stale in-flight write after invalidation and never poisons on error', async () => {
  invalidateStoreCatalogCache();

  let resolveFirst!: (val: Omit<CachedCatalogEntry, 'expiresAt' | 'cachedAt'>) => void;
  const firstPromise = getOrLoadStoreCatalog('store_race', () => {
    return new Promise((resolve) => {
      resolveFirst = resolve;
    });
  });

  // Invalidate while first load is still in flight
  invalidateStoreCatalogCache('store_race');
  resolveFirst(makeEntry('store_race'));
  await firstPromise;

  // Entry MUST NOT be cached because invalidation bumped store version mid-flight
  assert.equal(getCachedStoreCatalog('store_race'), null);

  // Failing loader must not poison the cache
  await assert.rejects(
    () =>
      getOrLoadStoreCatalog('store_err', async () => {
        throw new Error('simulated firestore unavailable');
      }),
    /simulated firestore unavailable/,
  );
  assert.equal(getCachedStoreCatalog('store_err'), null);

  const recovered = await getOrLoadStoreCatalog('store_err', async () => makeEntry('store_err'));
  assert.equal(recovered.entry.store?.id, 'store_err');
});

test('catalogCache caps entries with LRU eviction at 50 stores', () => {
  invalidateStoreCatalogCache();
  for (let i = 0; i < 65; i += 1) {
    setCachedStoreCatalog(`store_${i}`, makeEntry(`store_${i}`));
  }
  assert.ok(getCatalogCacheStats().entries <= 50);
  assert.equal(getCachedStoreCatalog('store_0'), null);
  assert.equal(getCachedStoreCatalog('store_64')?.store?.id, 'store_64');
});

test('server createBoundedRateLimiter enforces window limits and caps memory', () => {
  const limiter = createBoundedRateLimiter({
    windowMs: 1000,
    maxPerWindow: 2,
    maxKeys: 5,
  });

  assert.equal(limiter.checkAndRecord('ip-1', 100).allowed, true);
  assert.equal(limiter.checkAndRecord('ip-1', 200).allowed, true);
  const blocked = limiter.checkAndRecord('ip-1', 300);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 1);
  // Window expires
  assert.equal(limiter.checkAndRecord('ip-1', 1500).allowed, true);

  for (let i = 0; i < 25; i += 1) {
    limiter.checkAndRecord(`ip-flood-${i}`, 2000);
  }
  assert.ok(limiter.size() <= 5);
});

test('server createPublicCatalogCache coalesces concurrent requests and honors invalidation', async () => {
  const cache = createPublicCatalogCache<{ version: number; notFound?: boolean }>({
    baseTtlMs: 30_000,
    jitterRatio: 0.2,
    maxEntries: 10,
  });

  let loads = 0;
  const results = await Promise.all(
    Array.from({ length: 20 }, () =>
      cache.getOrLoad('store_pub_1', async () => {
        loads += 1;
        await new Promise((r) => setTimeout(r, 15));
        return { version: loads };
      }),
    ),
  );
  assert.equal(loads, 1);
  assert.equal(results.filter((r) => r.cacheStatus === 'MISS').length, 1);
  assert.equal(results.filter((r) => r.cacheStatus === 'COALESCED').length, 19);

  const hit = await cache.getOrLoad('store_pub_1', async () => ({ version: 99 }));
  assert.equal(hit.cacheStatus, 'HIT');
  assert.equal(hit.value.version, 1);

  cache.invalidate('store_pub_1');
  const afterInv = await cache.getOrLoad('store_pub_1', async () => ({ version: 2 }));
  assert.equal(afterInv.cacheStatus, 'MISS');
  assert.equal(afterInv.value.version, 2);

  // Negative cache TTL override works cleanly
  const neg = await cache.getOrLoad(
    'missing_store',
    async () => ({ version: 0, notFound: true }),
    { resolveTtlMs: (v) => (v.notFound ? 5_000 : undefined) },
  );
  assert.equal(neg.cacheStatus, 'MISS');
  const negHit = await cache.getOrLoad('missing_store', async () => ({ version: 99 }));
  assert.equal(negHit.cacheStatus, 'HIT');
  assert.equal(negHit.value.notFound, true);
});

test('catálogo público: consulta iniciada antes de duas mudanças seguidas não fica guardada', async () => {
  // A última mudança pode vir com a loja ou sem ela (limpa tudo), em qualquer ordem.
  const sequences: Array<Array<string | undefined>> = [
    ['loja_1', 'loja_1'],
    ['loja_1', undefined],
    [undefined, 'loja_1'],
    [undefined, undefined],
    [undefined],
  ];
  for (const sequence of sequences) {
    const cache = createPublicCatalogCache<string>();
    let finishOld = (_value: string) => {};
    const old = cache.getOrLoad('loja_1', () => new Promise<string>((resolve) => { finishOld = resolve; }));
    await new Promise((resolve) => setImmediate(resolve));
    for (const storeId of sequence) cache.invalidate(storeId);
    finishOld('preço antigo');
    await old;
    assert.equal(cache.size(), 0, `guardou o antigo depois de ${JSON.stringify(sequence)}`);
    const next = await cache.getOrLoad('loja_1', async () => 'preço novo');
    assert.deepEqual(next, { value: 'preço novo', cacheStatus: 'MISS' });
  }
});

test('catálogo público: a consulta antiga que termina por último não troca a nova nem derruba a que está em curso', async () => {
  const cache = createPublicCatalogCache<string>();
  const finish: Array<(value: string) => void> = [];
  const load = () => cache.getOrLoad('loja_1', () => new Promise<string>((resolve) => { finish.push(resolve); }));
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  const first = load();
  await tick();
  cache.invalidate('loja_1');
  cache.invalidate('loja_1');
  const second = load();
  await tick();
  finish[0]('antigo');
  await first;
  const joined = load();
  await tick();
  assert.equal(finish.length, 2, 'a terceira consulta aproveita a segunda');
  finish[1]('novo');
  assert.equal((await second).value, 'novo');
  assert.deepEqual(await joined, { value: 'novo', cacheStatus: 'COALESCED' });
  assert.deepEqual(await load(), { value: 'novo', cacheStatus: 'HIT' });
});

test('catálogo público: consulta que falha não fica presa', async () => {
  const cache = createPublicCatalogCache<string>();
  await assert.rejects(cache.getOrLoad('loja_1', async () => { throw new Error('banco fora do ar'); }), /banco fora/);
  assert.equal((await cache.getOrLoad('loja_1', async () => 'voltou')).value, 'voltou');
});
