import type {
  Customer,
  PdvSalePayload,
  Product,
  ProductBatch,
  ProductVariant,
} from '../types/domain.ts';
import { AppOperationalError } from './errorHandling.ts';

const PLAN_REFUSALS = ['PLAN_LIMIT_EXCEEDED', 'FEATURE_NOT_INCLUDED', 'SUBSCRIPTION_INACTIVE'];

/** O sistema leu a venda e a recusou: ela não está gravada. Sessão vencida, falta de resposta e erro interno não provam isso. */
export function wasSaleRefused(error: unknown): boolean {
  if (!(error instanceof AppOperationalError)) return false;
  const { statusCode = 0, code = '' } = error;
  return [400, 409, 422].includes(statusCode) || (statusCode === 403 && PLAN_REFUSALS.includes(code));
}

/** No primeiro envio, só a falta de resposta e o erro interno deixam dúvida: a venda pode ter entrado. */
export function mayHaveBeenRecorded(error: unknown): boolean {
  const statusCode = error instanceof AppOperationalError ? error.statusCode : undefined;
  return statusCode === undefined || statusCode === 408 || statusCode >= 500;
}

export interface OutboxTransactionRecord {
  clientTransactionId: string;
  storeId: string;
  payload: PdvSalePayload;
  totalBrl: number;
  itemsCount: number;
  contingencyFiscalModel: 'none' | '65' | '55';
  /** `error` é recusa do sistema. Sem resposta, a venda pode ter entrado: ela volta a `pending` e é enviada de novo com o mesmo código. */
  status: 'pending' | 'syncing' | 'synced' | 'error';
  lastError?: string;
  createdAtIso: string;
  syncedAtIso?: string;
}

export interface OfflineStoreSnapshot {
  storeId: string;
  products: Product[];
  variants: ProductVariant[];
  batches: ProductBatch[];
  customers: Customer[];
  updatedAtIso: string;
}

/**
 * Monta o envio de uma venda guardada offline.
 * O turno em que ela foi feita pode já ter fechado (ou nem existir): nesse caso entra no caixa aberto agora.
 * A nota escolhida pelo operador é pedida só no envio, porque sem conexão ela não pode ser emitida.
 */
export function buildOutboxSyncPayload(
  record: Pick<OutboxTransactionRecord, 'payload' | 'contingencyFiscalModel' | 'createdAtIso'>,
  openSessionIds: string[],
  activeSessionId: string | undefined,
): PdvSalePayload | null {
  const registerSessionId = openSessionIds.includes(record.payload.registerSessionId)
    ? record.payload.registerSessionId
    : activeSessionId;
  if (!registerSessionId) return null;
  // A conexão pode ter caído no meio do envio: também aí o cliente já levou a compra e pagou o preço do cupom.
  return { ...record.payload, registerSessionId, issueFiscalDoc: record.contingencyFiscalModel, createdOfflineAt: record.createdAtIso };
}

const DB_NAME = 'campopet_offline_db';
const DB_VERSION = 1;
const SNAPSHOT_STORE = 'catalogSnapshots';
const OUTBOX_STORE = 'syncOutbox';

// Fallback em memoria para ambientes sem IndexedDB (ex.: Node/testes unitarios)
const memorySnapshots = new Map<string, OfflineStoreSnapshot>();
const memoryOutbox = new Map<string, OutboxTransactionRecord>();
/** Vendas que o navegador não deixou gravar: existem só enquanto a página está aberta. */
const unsavedSales = new Set<string>();

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

let cachedDbPromise: Promise<IDBDatabase> | null = null;

// As gravações ouvem `onabort`: sem espaço no aparelho o navegador só cancela, sem disparar `onerror`. Erro também cancela.
function openOfflineDb(): Promise<IDBDatabase> {
  if (cachedDbPromise) return cachedDbPromise;
  const promise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SNAPSHOT_STORE)) {
        db.createObjectStore(SNAPSHOT_STORE, { keyPath: 'storeId' });
      }
      if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
        const outbox = db.createObjectStore(OUTBOX_STORE, {
          keyPath: 'clientTransactionId',
        });
        outbox.createIndex('storeId', 'storeId', { unique: false });
        outbox.createIndex('status', 'status', { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      const reset = () => {
        if (cachedDbPromise === promise) cachedDbPromise = null;
      };
      db.onclose = reset;
      db.onversionchange = () => {
        reset();
        db.close();
      };
      resolve(db);
    };
    req.onerror = () => {
      if (cachedDbPromise === promise) cachedDbPromise = null;
      reject(req.error || new Error('IndexedDB open failed'));
    };
  });
  cachedDbPromise = promise;
  return promise;
}

export async function saveOfflineStoreSnapshot(
  snapshot: OfflineStoreSnapshot,
): Promise<void> {
  memorySnapshots.set(snapshot.storeId, snapshot);
  if (!hasIndexedDb()) return;
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(SNAPSHOT_STORE, 'readwrite');
      tx.objectStore(SNAPSHOT_STORE).put(snapshot);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } catch {
    // Graceful degradation to memory snapshot
  }
}

export async function getOfflineStoreSnapshot(
  storeId: string,
): Promise<OfflineStoreSnapshot | null> {
  const inMem = memorySnapshots.get(storeId);
  if (!hasIndexedDb()) return inMem || null;
  try {
    const db = await openOfflineDb();
    const record = await new Promise<OfflineStoreSnapshot | undefined>((resolve, reject) => {
      const tx = db.transaction(SNAPSHOT_STORE, 'readonly');
      const req = tx.objectStore(SNAPSHOT_STORE).get(storeId);
      req.onsuccess = () => resolve(req.result as OfflineStoreSnapshot | undefined);
      req.onerror = () => reject(req.error);
    });
    return record || inMem || null;
  } catch {
    return inMem || null;
  }
}

/** Quem sai da conta não deixa clientes e produtos no computador. As vendas ainda não enviadas ficam. */
export async function clearOfflineSnapshots(): Promise<void> {
  memorySnapshots.clear();
  if (!hasIndexedDb()) return;
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(SNAPSHOT_STORE, 'readwrite');
      tx.objectStore(SNAPSHOT_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } catch {
    // Sem acesso ao banco do navegador, também não há cópia para ler.
  }
}

/** Devolve `false` quando a venda ficou só na memória e se perde ao fechar a página. */
export async function enqueueOfflineTransaction(
  record: OutboxTransactionRecord,
): Promise<boolean> {
  memoryOutbox.set(record.clientTransactionId, record);
  unsavedSales.add(record.clientTransactionId);
  if (!hasIndexedDb()) return false;
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(OUTBOX_STORE, 'readwrite');
      tx.objectStore(OUTBOX_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    unsavedSales.delete(record.clientTransactionId);
    return true;
  } catch {
    return false;
  }
}

const memorySales = (storeId: string) => Array.from(memoryOutbox.values()).filter((r) => r.storeId === storeId);

export async function listOfflineOutbox(
  storeId: string,
): Promise<OutboxTransactionRecord[]> {
  if (!hasIndexedDb()) {
    return memorySales(storeId).sort((a, b) => a.createdAtIso.localeCompare(b.createdAtIso));
  }
  try {
    const db = await openOfflineDb();
    const rows = await new Promise<OutboxTransactionRecord[]>((resolve, reject) => {
      const tx = db.transaction(OUTBOX_STORE, 'readonly');
      const req = tx.objectStore(OUTBOX_STORE).index('storeId').getAll(storeId);
      req.onsuccess = () => resolve((req.result || []) as OutboxTransactionRecord[]);
      req.onerror = () => reject(req.error);
    });
    const unsaved = memorySales(storeId).filter((r) => unsavedSales.has(r.clientTransactionId));
    return [...rows, ...unsaved].sort((a, b) => a.createdAtIso.localeCompare(b.createdAtIso));
  } catch {
    return memorySales(storeId).sort((a, b) => a.createdAtIso.localeCompare(b.createdAtIso));
  }
}

/** Devolve `false` quando a venda não está mais na lista. */
export async function updateOfflineOutboxRecord(
  clientTransactionId: string,
  patch: Partial<OutboxTransactionRecord>,
): Promise<boolean> {
  const existingMem = memoryOutbox.get(clientTransactionId);
  if (existingMem) {
    memoryOutbox.set(clientTransactionId, { ...existingMem, ...patch });
  }
  if (!hasIndexedDb() || unsavedSales.has(clientTransactionId)) return Boolean(existingMem);
  let isListed = false;
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(OUTBOX_STORE, 'readwrite');
      const store = tx.objectStore(OUTBOX_STORE);
      const getReq = store.get(clientTransactionId);
      getReq.onsuccess = () => {
        const cur = getReq.result as OutboxTransactionRecord | undefined;
        isListed = Boolean(cur);
        if (cur) {
          store.put({ ...cur, ...patch });
        }
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    return isListed;
  } catch {
    // A mudança não coube no aparelho, mas a venda está lá e precisa ser enviada.
    return isListed || Boolean(existingMem);
  }
}

/** Apaga uma venda que o sistema recusou. A que está sendo enviada, ou ficou sem resposta, continua na lista. */
export async function discardRefusedSale(clientTransactionId: string): Promise<void> {
  if (memoryOutbox.get(clientTransactionId)?.status === 'error') memoryOutbox.delete(clientTransactionId);
  if (!hasIndexedDb() || unsavedSales.has(clientTransactionId)) return;
  const db = await openOfflineDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(OUTBOX_STORE, 'readwrite');
    const store = tx.objectStore(OUTBOX_STORE);
    const getReq = store.get(clientTransactionId);
    getReq.onsuccess = () => {
      if ((getReq.result as OutboxTransactionRecord | undefined)?.status === 'error') store.delete(clientTransactionId);
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

export async function clearSyncedOutbox(storeId: string): Promise<void> {
  for (const [id, rec] of memoryOutbox.entries()) {
    if (rec.storeId === storeId && rec.status === 'synced') {
      memoryOutbox.delete(id);
    }
  }
  if (!hasIndexedDb()) return;
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(OUTBOX_STORE, 'readwrite');
      const req = tx.objectStore(OUTBOX_STORE).index('storeId').openCursor(IDBKeyRange.only(storeId));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const rec = cursor.value as OutboxTransactionRecord;
        if (rec.status === 'synced') {
          cursor.delete();
        }
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } catch {
    // ignore
  }
}
