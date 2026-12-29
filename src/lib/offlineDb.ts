import type {
  Customer,
  PdvSalePayload,
  Product,
  ProductBatch,
  ProductVariant,
} from '../types/domain.ts';

export interface OutboxTransactionRecord {
  clientTransactionId: string;
  storeId: string;
  payload: PdvSalePayload;
  totalBrl: number;
  itemsCount: number;
  contingencyFiscalModel: 'none' | '65' | '55';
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

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

function openOfflineDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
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
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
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
      tx.onerror = () => reject(tx.error);
    });
    db.close();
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
    db.close();
    return record || inMem || null;
  } catch {
    return inMem || null;
  }
}

export async function enqueueOfflineTransaction(
  record: OutboxTransactionRecord,
): Promise<void> {
  memoryOutbox.set(record.clientTransactionId, record);
  if (!hasIndexedDb()) return;
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(OUTBOX_STORE, 'readwrite');
      tx.objectStore(OUTBOX_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Fallback already stored in memoryOutbox
  }
}

export async function listOfflineOutbox(
  storeId: string,
): Promise<OutboxTransactionRecord[]> {
  if (!hasIndexedDb()) {
    return Array.from(memoryOutbox.values())
      .filter((r) => r.storeId === storeId)
      .sort((a, b) => a.createdAtIso.localeCompare(b.createdAtIso));
  }
  try {
    const db = await openOfflineDb();
    const rows = await new Promise<OutboxTransactionRecord[]>((resolve, reject) => {
      const tx = db.transaction(OUTBOX_STORE, 'readonly');
      const req = tx.objectStore(OUTBOX_STORE).index('storeId').getAll(storeId);
      req.onsuccess = () => resolve((req.result || []) as OutboxTransactionRecord[]);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return rows.sort((a, b) => a.createdAtIso.localeCompare(b.createdAtIso));
  } catch {
    return Array.from(memoryOutbox.values())
      .filter((r) => r.storeId === storeId)
      .sort((a, b) => a.createdAtIso.localeCompare(b.createdAtIso));
  }
}

export async function updateOfflineOutboxRecord(
  clientTransactionId: string,
  patch: Partial<OutboxTransactionRecord>,
): Promise<void> {
  const existingMem = memoryOutbox.get(clientTransactionId);
  if (existingMem) {
    memoryOutbox.set(clientTransactionId, { ...existingMem, ...patch });
  }
  if (!hasIndexedDb()) return;
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(OUTBOX_STORE, 'readwrite');
      const store = tx.objectStore(OUTBOX_STORE);
      const getReq = store.get(clientTransactionId);
      getReq.onsuccess = () => {
        const cur = getReq.result as OutboxTransactionRecord | undefined;
        if (cur) {
          store.put({ ...cur, ...patch });
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // ignore
  }
}

export async function removeOutboxRecord(clientTransactionId: string): Promise<void> {
  memoryOutbox.delete(clientTransactionId);
  if (!hasIndexedDb()) return;
  const db = await openOfflineDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(OUTBOX_STORE, 'readwrite');
    tx.objectStore(OUTBOX_STORE).delete(clientTransactionId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

export async function clearSyncedOutbox(storeId: string): Promise<void> {
  for (const [id, rec] of memoryOutbox.entries()) {
    if (rec.storeId === storeId && rec.status === 'synced') {
      memoryOutbox.delete(id);
    }
  }
  if (!hasIndexedDb()) return;
  try {
    const rows = await listOfflineOutbox(storeId);
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(OUTBOX_STORE, 'readwrite');
      const store = tx.objectStore(OUTBOX_STORE);
      for (const r of rows) {
        if (r.status === 'synced') {
          store.delete(r.clientTransactionId);
        }
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // ignore
  }
}
