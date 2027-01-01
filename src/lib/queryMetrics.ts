import {
  getDoc,
  getDocs,
  onSnapshot,
  runTransaction,
  type DocumentData,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
  type FirestoreError,
  type Query,
  type QuerySnapshot,
  type Transaction,
  type Unsubscribe,
} from 'firebase/firestore';
import { classifyError, type ErrorCategory } from './errorHandling.ts';

export type TrackedOperation =
  | 'get'
  | 'list'
  | 'snapshot'
  | 'write'
  | 'batch'
  | 'transaction';

export interface ModuleMetric {
  queries: number;
  docsRead: number;
  cacheHits: number;
  snapshotEvents: number;
  errors: number;
  retries: number;
  totalDurationMs: number;
  lastDurationMs: number;
}

export interface QueryTimingSample {
  operation: TrackedOperation;
  logicalPath: string;
  durationMs: number;
  docsCount: number;
  attempts: number;
  errorCategory: ErrorCategory | null;
  errorCode: string | null;
  moduleName: string;
  ts: number;
}

export interface PercentileSummary {
  count: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface SessionQueryMetrics {
  totalQueries: number;
  totalDocsRead: number;
  cacheHits: number;
  totalErrors: number;
  totalRetries: number;
  activeListeners: number;
  peakActiveListeners: number;
  latency: PercentileSummary;
  errorsByCategory: Record<string, number>;
  byModule: Record<string, ModuleMetric>;
}

const MAX_TIMING_SAMPLES = 250;
const recentSamples: QueryTimingSample[] = [];

const state = {
  totalQueries: 0,
  totalDocsRead: 0,
  cacheHits: 0,
  totalErrors: 0,
  totalRetries: 0,
  activeListeners: 0,
  peakActiveListeners: 0,
  errorsByCategory: {} as Record<string, number>,
  byModule: {} as Record<string, ModuleMetric>,
};

function ensureModule(moduleName: string): ModuleMetric {
  if (!state.byModule[moduleName]) {
    state.byModule[moduleName] = {
      queries: 0,
      docsRead: 0,
      cacheHits: 0,
      snapshotEvents: 0,
      errors: 0,
      retries: 0,
      totalDurationMs: 0,
      lastDurationMs: 0,
    };
  }
  return state.byModule[moduleName];
}

/**
 * Normaliza caminhos Firestore para remover IDs dinâmicos, e-mails, UIDs ou dados pessoais.
 * Ex: "stores/loja_abc/customers/cust_123/animals" -> "stores/{storeId}/customers/{id}/animals"
 */
export function sanitizeLogicalPath(rawPath: string | null | undefined): string {
  if (!rawPath) return 'unknown';
  const trimmed = rawPath.trim().replace(/^\/+|\/+$/g, '');
  if (!trimmed) return 'unknown';

  const parts = trimmed.split('/');
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i];
    const prev = i > 0 ? parts[i - 1] : '';
    if (prev === 'stores' && seg !== 'settings') {
      out.push('{storeId}');
    } else if (prev === 'users') {
      out.push('{uid}');
    } else if (prev === 'organizations') {
      out.push('{orgId}');
    } else if (prev === 'storeInvites') {
      out.push('{inviteId}');
    } else if (
      prev === 'products' ||
      prev === 'productVariants' ||
      prev === 'batches' ||
      prev === 'stockMovements' ||
      prev === 'customers' ||
      prev === 'animals' ||
      prev === 'ruralProperties' ||
      prev === 'orders' ||
      prev === 'subscriptions' ||
      prev === 'controlledDispensing' ||
      prev === 'auditLogs' ||
      prev === 'registerSessions' ||
      prev === 'fiscalDocuments' ||
      prev === 'financialEntries' ||
      prev === 'catalogCategories' ||
      prev === 'stockTransfers' ||
      prev === 'platformLeads' ||
      prev === 'invoices' ||
      prev === 'apiKeys' ||
      prev === 'usageMeters'
    ) {
      out.push('{id}');
    } else if (seg.includes('@') || seg.length > 48) {
      out.push('{redacted}');
    } else {
      out.push(seg);
    }
  }
  return out.join('/').slice(0, 120);
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function recordQuerySample(sample: Omit<QueryTimingSample, 'ts'>): void {
  const safePath = sanitizeLogicalPath(sample.logicalPath);
  const safeDuration = Math.max(0, Math.round(sample.durationMs * 100) / 100);
  const safeDocs = Math.max(0, Math.floor(sample.docsCount));
  const safeAttempts = Math.max(1, Math.floor(sample.attempts));
  const retries = Math.max(0, safeAttempts - 1);

  state.totalQueries += 1;
  state.totalDocsRead += safeDocs;
  state.totalRetries += retries;

  const mod = ensureModule(sample.moduleName);
  mod.queries += 1;
  mod.docsRead += safeDocs;
  mod.retries += retries;
  mod.totalDurationMs = Math.round((mod.totalDurationMs + safeDuration) * 100) / 100;
  mod.lastDurationMs = safeDuration;

  if (sample.errorCategory) {
    state.totalErrors += 1;
    mod.errors += 1;
    state.errorsByCategory[sample.errorCategory] =
      (state.errorsByCategory[sample.errorCategory] || 0) + 1;
  }

  recentSamples.push({
    ...sample,
    logicalPath: safePath,
    durationMs: safeDuration,
    docsCount: safeDocs,
    attempts: safeAttempts,
    ts: Date.now(),
  });
  if (recentSamples.length > MAX_TIMING_SAMPLES) {
    recentSamples.splice(0, recentSamples.length - MAX_TIMING_SAMPLES);
  }
}

export function computePercentiles(values: number[]): PercentileSummary {
  if (values.length === 0) {
    return { count: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (p: number) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
    return Math.round(sorted[idx] * 100) / 100;
  };
  return {
    count: sorted.length,
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    p99Ms: pick(0.99),
    maxMs: sorted[sorted.length - 1],
  };
}

export function recordCacheHit(moduleName: string): void {
  state.cacheHits += 1;
  ensureModule(moduleName).cacheHits += 1;
}

export type QueryCallMeta =
  | string
  | { module: string; logicalPath?: string; attempts?: number; docsEstimate?: number };

function resolveCallMeta(
  meta: QueryCallMeta,
  fallbackPath: string,
): { moduleName: string; logicalPath: string; attempts: number } {
  if (typeof meta === 'string') {
    return { moduleName: meta, logicalPath: fallbackPath || meta, attempts: 1 };
  }
  return {
    moduleName: meta.module,
    logicalPath: meta.logicalPath || fallbackPath || meta.module,
    attempts: meta.attempts ?? 1,
  };
}

export async function trackedGetDoc<T = DocumentData>(
  ref: DocumentReference<T>,
  meta: QueryCallMeta,
  options?: { logicalPath?: string; attempts?: number },
): Promise<DocumentSnapshot<T>> {
  const started = nowMs();
  const resolved = resolveCallMeta(meta, options?.logicalPath || ref.path);
  const logicalPath = options?.logicalPath || resolved.logicalPath;
  const attempts = options?.attempts ?? resolved.attempts;
  try {
    const snap = await getDoc(ref);
    const docsCount = snap.exists() ? 1 : 0;
    recordQuerySample({
      operation: 'get',
      logicalPath,
      durationMs: nowMs() - started,
      docsCount,
      attempts,
      errorCategory: null,
      errorCode: null,
      moduleName: resolved.moduleName,
    });
    return snap;
  } catch (err) {
    const classified = classifyError(err);
    recordQuerySample({
      operation: 'get',
      logicalPath,
      durationMs: nowMs() - started,
      docsCount: 0,
      attempts,
      errorCategory: classified.category,
      errorCode: classified.safeCode,
      moduleName: resolved.moduleName,
    });
    throw err;
  }
}

export async function trackedGetDocs<T = DocumentData>(
  q: Query<T>,
  meta: QueryCallMeta,
  options?: { logicalPath?: string; attempts?: number },
): Promise<QuerySnapshot<T>> {
  const started = nowMs();
  const resolved = resolveCallMeta(meta, options?.logicalPath || '');
  const logicalPath = options?.logicalPath || resolved.logicalPath;
  const attempts = options?.attempts ?? resolved.attempts;
  try {
    const snap = await getDocs(q);
    recordQuerySample({
      operation: 'list',
      logicalPath,
      durationMs: nowMs() - started,
      docsCount: snap.size,
      attempts,
      errorCategory: null,
      errorCode: null,
      moduleName: resolved.moduleName,
    });
    return snap;
  } catch (err) {
    const classified = classifyError(err);
    recordQuerySample({
      operation: 'list',
      logicalPath,
      durationMs: nowMs() - started,
      docsCount: 0,
      attempts,
      errorCategory: classified.category,
      errorCode: classified.safeCode,
      moduleName: resolved.moduleName,
    });
    throw err;
  }
}

export async function trackedRunTransaction<T>(
  firestoreDb: Firestore,
  updateFunction: (transaction: Transaction) => Promise<T>,
  meta: QueryCallMeta,
  logicalPathArg?: string,
): Promise<T> {
  const started = nowMs();
  const resolved = resolveCallMeta(meta, logicalPathArg || '');
  const logicalPath = logicalPathArg || resolved.logicalPath;
  let attempts = 0;
  try {
    const result = await runTransaction(firestoreDb, async (tx) => {
      attempts += 1;
      return updateFunction(tx);
    });
    recordQuerySample({
      operation: 'transaction',
      logicalPath,
      durationMs: nowMs() - started,
      docsCount: 0,
      attempts: Math.max(1, attempts),
      errorCategory: null,
      errorCode: null,
      moduleName: resolved.moduleName,
    });
    return result;
  } catch (err) {
    const classified = classifyError(err);
    recordQuerySample({
      operation: 'transaction',
      logicalPath,
      durationMs: nowMs() - started,
      docsCount: 0,
      attempts: Math.max(1, attempts),
      errorCategory: classified.category,
      errorCode: classified.safeCode,
      moduleName: resolved.moduleName,
    });
    throw err;
  }
}

export function trackedOnSnapshot<T = DocumentData>(
  q: Query<T>,
  meta: QueryCallMeta,
  onNext: (snapshot: QuerySnapshot<T>) => void,
  onError: (error: FirestoreError) => void,
  logicalPath?: string,
): Unsubscribe {
  const attachStarted = nowMs();
  const resolved = resolveCallMeta(meta, logicalPath || '');
  const moduleName = resolved.moduleName;
  const safePath = sanitizeLogicalPath(logicalPath || resolved.logicalPath);
  state.activeListeners += 1;
  if (state.activeListeners > state.peakActiveListeners) {
    state.peakActiveListeners = state.activeListeners;
  }
  const mod = ensureModule(moduleName);
  mod.queries += 1;
  state.totalQueries += 1;

  let firstEventRecorded = false;
  let cleaned = false;

  const unsub = onSnapshot(
    q,
    (snapshot) => {
      mod.snapshotEvents += 1;
      const changed = firstEventRecorded ? snapshot.docChanges().length : snapshot.docChanges().length || snapshot.size;
      if (!firstEventRecorded) {
        firstEventRecorded = true;
        recordQuerySample({
          operation: 'snapshot',
          logicalPath: safePath,
          durationMs: nowMs() - attachStarted,
          docsCount: changed,
          attempts: 1,
          errorCategory: null,
          errorCode: null,
          moduleName,
        });
        // Evita contagem dupla de totalQueries (já somado ao registrar listener)
        state.totalQueries = Math.max(0, state.totalQueries - 1);
        mod.queries = Math.max(0, mod.queries - 1);
      } else {
        state.totalDocsRead += changed;
        mod.docsRead += changed;
      }
      onNext(snapshot);
    },
    (error) => {
      if (!cleaned) {
        cleaned = true;
        state.activeListeners = Math.max(0, state.activeListeners - 1);
      }
      const classified = classifyError(error);
      recordQuerySample({
        operation: 'snapshot',
        logicalPath: safePath,
        durationMs: nowMs() - attachStarted,
        docsCount: 0,
        attempts: 1,
        errorCategory: classified.category,
        errorCode: classified.safeCode,
        moduleName,
      });
      onError(error);
    },
  );

  return () => {
    if (!cleaned) {
      cleaned = true;
      state.activeListeners = Math.max(0, state.activeListeners - 1);
    }
    unsub();
  };
}

export function getRecentQuerySamples(limitCount = 50): QueryTimingSample[] {
  return recentSamples.slice(-Math.max(1, limitCount)).map((s) => ({ ...s }));
}

export function getSessionQueryMetrics(): SessionQueryMetrics {
  return {
    totalQueries: state.totalQueries,
    totalDocsRead: state.totalDocsRead,
    cacheHits: state.cacheHits,
    totalErrors: state.totalErrors,
    totalRetries: state.totalRetries,
    activeListeners: state.activeListeners,
    peakActiveListeners: state.peakActiveListeners,
    latency: computePercentiles(recentSamples.map((s) => s.durationMs)),
    errorsByCategory: { ...state.errorsByCategory },
    byModule: Object.fromEntries(
      Object.entries(state.byModule).map(([k, v]) => [k, { ...v }]),
    ),
  };
}

export function resetSessionQueryMetrics(): void {
  state.totalQueries = 0;
  state.totalDocsRead = 0;
  state.cacheHits = 0;
  state.totalErrors = 0;
  state.totalRetries = 0;
  state.activeListeners = 0;
  state.peakActiveListeners = 0;
  state.errorsByCategory = {};
  state.byModule = {};
  recentSamples.length = 0;
}
