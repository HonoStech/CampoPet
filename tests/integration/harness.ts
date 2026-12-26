/**
 * Harness de integração fiscal CampoPet:
 * - Firestore em memória estrito (rejeita qualquer valor `undefined`, suporta transações atômicas
 *   com detecção de conflito + injeção de falha para teste de rollback F18, paginação `startAfter`,
 *   `collectionGroup` e sentinels `FieldValue.serverTimestamp/delete/increment`).
 * - Servidor HTTP local real da Express (`createApiApp`) e servidor HTTP mock local da Notaas.
 * - Somente contas, tokens, CNPJs e documentos sintéticos de homologação/teste.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { createApiApp } from '../../server/app.ts';
import { invalidateOrganizationEntitlementCache } from '../../server/entitlementGuard.ts';
import {
  resetFirebaseAdminForTests,
  setFirebaseAdminForTests,
} from '../../server/firebaseAdmin.ts';
import { encryptSecret } from '../../server/secretVault.ts';
import { computeCnpjCheckDigits, computeNfeAccessKeyDv } from '../../src/lib/fiscalIdentifiers.ts';

process.env.NODE_ENV = 'test';
process.env.CAMPOPET_ALLOW_TEST_HARNESS = '1';

const SERVER_TS_SENTINEL = FieldValue.serverTimestamp();
const DELETE_SENTINEL = FieldValue.delete();

function isServerTimestampSentinel(val: unknown): boolean {
  if (!val || typeof val !== 'object') return false;
  const candidate = val as { isEqual?: (other: unknown) => boolean };
  return typeof candidate.isEqual === 'function' && candidate.isEqual(SERVER_TS_SENTINEL);
}

function isDeleteSentinel(val: unknown): boolean {
  if (!val || typeof val !== 'object') return false;
  const candidate = val as { isEqual?: (other: unknown) => boolean };
  return typeof candidate.isEqual === 'function' && candidate.isEqual(DELETE_SENTINEL);
}

function extractIncrementDelta(val: unknown): number | null {
  if (!val || typeof val !== 'object') return null;
  const name = val.constructor?.name || '';
  if (name === 'NumericIncrementTransform') {
    const raw = (val as { operand?: unknown; _operand?: unknown }).operand ??
      (val as { _operand?: unknown })._operand;
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  }
  return null;
}

/** `FieldValue.arrayUnion/arrayRemove` aplicados ao valor já gravado; null quando não é um deles. */
function applyArrayTransform(val: unknown, existing: unknown): unknown[] | null {
  const name = val && typeof val === 'object' ? val.constructor?.name : '';
  if (name !== 'ArrayUnionTransform' && name !== 'ArrayRemoveTransform') return null;
  const elements = (val as { elements: unknown[] }).elements;
  const prev = Array.isArray(existing) ? existing : [];
  return name === 'ArrayUnionTransform'
    ? [...prev, ...elements.filter((e) => !prev.includes(e))]
    : prev.filter((e) => !elements.includes(e));
}

function isSpecialFirestoreValue(val: unknown): boolean {
  if (val instanceof Date || Buffer.isBuffer(val)) return true;
  if (isServerTimestampSentinel(val) || isDeleteSentinel(val)) return true;
  if (extractIncrementDelta(val) !== null || applyArrayTransform(val, []) !== null) return true;
  return false;
}

function assertNoUndefined(value: unknown, pathLabel = ''): void {
  if (value === undefined) {
    throw new Error(
      `Value for argument "data" is not a valid Firestore document. Cannot use "undefined" as a Firestore value (found in field "${pathLabel || '<root>'}").`,
    );
  }
  if (value === null || typeof value !== 'object' || isSpecialFirestoreValue(value)) {
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => {
      if (Array.isArray(item)) throw new Error(`Nested arrays are not supported (found in field "${pathLabel}[${idx}]").`);
      assertNoUndefined(item, `${pathLabel}[${idx}]`);
    });
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    assertNoUndefined(v, pathLabel ? `${pathLabel}.${k}` : k);
  }
}

/** Como no Firestore real: FieldValue.delete() só vale em update() ou em set() com merge. */
function assertValidSet(data: Record<string, unknown>, merge?: boolean): void {
  assertNoUndefined(data);
  if (merge) return;
  const field = Object.keys(data).find((k) => isDeleteSentinel(data[k]));
  if (field) {
    throw new Error(
      `Value for argument "data" is not a valid Firestore document. FieldValue.delete() must appear at the top-level and can only be used in update() or set() with {merge:true} (found in field "${field}").`,
    );
  }
}

function cloneValue<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
  if (Buffer.isBuffer(value)) return Buffer.from(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => cloneValue(v)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = cloneValue(v);
  }
  return out as T;
}

function getFieldValue(obj: Record<string, unknown>, fieldPath: string): unknown {
  const parts = fieldPath.split('.');
  let cur: unknown = obj;
  for (const p of parts) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

function setFieldValue(target: Record<string, unknown>, fieldPath: string, value: unknown): void {
  const parts = fieldPath.split('.');
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (!cur[key] || typeof cur[key] !== 'object' || Array.isArray(cur[key])) {
      cur[key] = {};
    }
    cur = cur[key] as Record<string, unknown>;
  }
  const lastKey = parts[parts.length - 1];
  if (isDeleteSentinel(value)) {
    delete cur[lastKey];
    return;
  }
  const inc = extractIncrementDelta(value);
  if (inc !== null) {
    const prev = typeof cur[lastKey] === 'number' ? (cur[lastKey] as number) : 0;
    cur[lastKey] = prev + inc;
    return;
  }
  cur[lastKey] = applyArrayTransform(value, cur[lastKey]) ?? resolveSentinels(value, cur[lastKey]);
}

function resolveSentinels(value: unknown, existing?: unknown): unknown {
  if (isServerTimestampSentinel(value)) {
    return new Date().toISOString();
  }
  if (isDeleteSentinel(value)) {
    return DELETE_SENTINEL;
  }
  const array = applyArrayTransform(value, existing);
  if (array) return array;
  const inc = extractIncrementDelta(value);
  if (inc !== null) {
    const prev = typeof existing === 'number' ? existing : 0;
    return prev + inc;
  }
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (Array.isArray(value)) {
    return value.map((item) => resolveSentinels(item));
  }
  const prevObj =
    existing && typeof existing === 'object' && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isDeleteSentinel(v)) continue;
    out[k] = resolveSentinels(v, prevObj[k]);
  }
  return out;
}

function mergeObjects(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const result = cloneValue(base);
  for (const [k, v] of Object.entries(patch)) {
    if (isDeleteSentinel(v)) {
      delete result[k];
      continue;
    }
    const inc = extractIncrementDelta(v);
    if (inc !== null) {
      const prev = typeof result[k] === 'number' ? (result[k] as number) : 0;
      result[k] = prev + inc;
      continue;
    }
    if (
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      !isSpecialFirestoreValue(v) &&
      result[k] &&
      typeof result[k] === 'object' &&
      !Array.isArray(result[k])
    ) {
      result[k] = mergeObjects(
        result[k] as Record<string, unknown>,
        v as Record<string, unknown>,
      );
    } else {
      result[k] = resolveSentinels(v, result[k]);
    }
  }
  return result;
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === undefined || a === null) return -1;
  if (b === undefined || b === null) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const sa = a instanceof Date ? a.toISOString() : String(a);
  const sb = b instanceof Date ? b.toISOString() : String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

interface StoredRecord {
  data: Record<string, unknown>;
  version: number;
}

interface QueryFilter {
  field: string;
  op: string;
  value: unknown;
}

interface QueryOrder {
  field: string;
  dir: 'asc' | 'desc';
}

class FakeDocSnapshot {
  readonly id: string;
  readonly ref: FakeDocRef;
  readonly exists: boolean;
  private readonly _data: Record<string, unknown> | undefined;

  constructor(ref: FakeDocRef, data: Record<string, unknown> | undefined) {
    this.ref = ref;
    this.id = ref.id;
    this.exists = data !== undefined;
    this._data = data ? cloneValue(data) : undefined;
  }

  data(): Record<string, unknown> | undefined {
    return this._data ? cloneValue(this._data) : undefined;
  }
}

class FakeQuerySnapshot {
  readonly docs: FakeDocSnapshot[];
  readonly empty: boolean;
  readonly size: number;

  constructor(docs: FakeDocSnapshot[]) {
    this.docs = docs;
    this.size = docs.length;
    this.empty = docs.length === 0;
  }
}

class FakeDocRef {
  readonly path: string;
  readonly id: string;
  private readonly db: InMemoryFirestore;

  constructor(db: InMemoryFirestore, rawPath: string) {
    this.db = db;
    this.path = rawPath.replace(/^\/+|\/+$/g, '');
    const segs = this.path.split('/');
    this.id = segs[segs.length - 1] || '';
  }

  collection(sub: string): FakeCollectionRef {
    return new FakeCollectionRef(this.db, `${this.path}/${sub.replace(/^\/+|\/+$/g, '')}`);
  }

  async get(): Promise<FakeDocSnapshot> {
    const rec = this.db.getRaw(this.path);
    return new FakeDocSnapshot(this, rec?.data);
  }

  async set(data: Record<string, unknown>, options?: { merge?: boolean }): Promise<void> {
    assertValidSet(data, options?.merge);
    this.db.writeDoc(this.path, 'set', data, options?.merge);
  }

  async update(data: Record<string, unknown>): Promise<void> {
    assertNoUndefined(data);
    this.db.writeDoc(this.path, 'update', data, false);
  }

  async delete(): Promise<void> {
    this.db.writeDoc(this.path, 'delete', {}, false);
  }
}

class FakeQuery {
  protected readonly db: InMemoryFirestore;
  protected readonly collectionPath: string;
  protected readonly isGroup: boolean;
  protected readonly filters: QueryFilter[];
  protected readonly orders: QueryOrder[];
  protected readonly limitCount: number | null;
  protected readonly startAfterSnap: FakeDocSnapshot | null;

  constructor(
    db: InMemoryFirestore,
    collectionPath: string,
    isGroup: boolean,
    filters: QueryFilter[] = [],
    orders: QueryOrder[] = [],
    limitCount: number | null = null,
    startAfterSnap: FakeDocSnapshot | null = null,
  ) {
    this.db = db;
    this.collectionPath = collectionPath.replace(/^\/+|\/+$/g, '');
    this.isGroup = isGroup;
    this.filters = filters;
    this.orders = orders;
    this.limitCount = limitCount;
    this.startAfterSnap = startAfterSnap;
  }

  where(field: string, op: string, value: unknown): FakeQuery {
    return new FakeQuery(
      this.db,
      this.collectionPath,
      this.isGroup,
      [...this.filters, { field, op, value }],
      this.orders,
      this.limitCount,
      this.startAfterSnap,
    );
  }

  orderBy(field: string, dir: 'asc' | 'desc' = 'asc'): FakeQuery {
    return new FakeQuery(
      this.db,
      this.collectionPath,
      this.isGroup,
      this.filters,
      [...this.orders, { field, dir }],
      this.limitCount,
      this.startAfterSnap,
    );
  }

  select(...fields: string[]): { get: () => Promise<FakeQuerySnapshot> } {
    return {
      get: async () => {
        const { docs } = await this.get();
        const pick = (data: Record<string, unknown> = {}) => Object.fromEntries(Object.entries(data).filter(([key]) => fields.includes(key)));
        return new FakeQuerySnapshot(docs.map((d) => new FakeDocSnapshot(d.ref, pick(d.data()))));
      },
    };
  }

  limit(n: number): FakeQuery {
    return new FakeQuery(
      this.db,
      this.collectionPath,
      this.isGroup,
      this.filters,
      this.orders,
      n,
      this.startAfterSnap,
    );
  }

  startAfter(docSnap: FakeDocSnapshot): FakeQuery {
    return new FakeQuery(
      this.db,
      this.collectionPath,
      this.isGroup,
      this.filters,
      this.orders,
      this.limitCount,
      docSnap,
    );
  }

  async get(): Promise<FakeQuerySnapshot> {
    const entries = this.db.listEntries(this.collectionPath, this.isGroup);
    let matched = entries.filter(({ data }) =>
      this.filters.every((f) => {
        const actual = getFieldValue(data, f.field);
        switch (f.op) {
          case '==':
            return actual === f.value;
          case '!=':
            return actual !== f.value;
          case '>':
            return compareValues(actual, f.value) > 0;
          case '>=':
            return compareValues(actual, f.value) >= 0;
          case '<':
            return compareValues(actual, f.value) < 0;
          case '<=':
            return compareValues(actual, f.value) <= 0;
          case 'in':
            return Array.isArray(f.value) && f.value.includes(actual);
          case 'array-contains':
            return Array.isArray(actual) && actual.includes(f.value);
          default:
            return true;
        }
      }),
    );

    if (this.orders.length > 0) {
      matched = [...matched].sort((a, b) => {
        for (const ord of this.orders) {
          const av = ord.field === '__name__' ? a.path : getFieldValue(a.data, ord.field);
          const bv = ord.field === '__name__' ? b.path : getFieldValue(b.data, ord.field);
          const cmp = compareValues(av, bv);
          if (cmp !== 0) return ord.dir === 'desc' ? -cmp : cmp;
        }
        return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
      });
    } else {
      matched = [...matched].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    }

    if (this.startAfterSnap) {
      const idx = matched.findIndex((e) => e.path === this.startAfterSnap!.ref.path);
      if (idx >= 0) {
        matched = matched.slice(idx + 1);
      }
    }

    if (this.limitCount !== null) {
      matched = matched.slice(0, this.limitCount);
    }

    return new FakeQuerySnapshot(
      matched.map((m) => new FakeDocSnapshot(new FakeDocRef(this.db, m.path), m.data)),
    );
  }
}

class FakeCollectionRef extends FakeQuery {
  constructor(db: InMemoryFirestore, path: string) {
    super(db, path, false);
  }

  doc(id?: string): FakeDocRef {
    const docId = id || `auto_${crypto.randomBytes(8).toString('hex')}`;
    return new FakeDocRef(this.db, `${this.collectionPath}/${docId}`);
  }

  async add(data: Record<string, unknown>): Promise<FakeDocRef> {
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }
}

interface PendingOp {
  path: string;
  kind: 'set' | 'update' | 'delete';
  data?: Record<string, unknown>;
  merge?: boolean;
}

class FakeWriteBatch {
  private readonly db: InMemoryFirestore;
  private readonly ops: PendingOp[] = [];

  constructor(db: InMemoryFirestore) {
    this.db = db;
  }

  set(ref: FakeDocRef, data: Record<string, unknown>, options?: { merge?: boolean }): this {
    assertValidSet(data, options?.merge);
    this.ops.push({ path: ref.path, kind: 'set', data: cloneValuePreserveSentinels(data), merge: options?.merge });
    return this;
  }

  update(ref: FakeDocRef, data: Record<string, unknown>): this {
    assertNoUndefined(data);
    this.ops.push({ path: ref.path, kind: 'update', data: cloneValuePreserveSentinels(data) });
    return this;
  }

  delete(ref: FakeDocRef): this {
    this.ops.push({ path: ref.path, kind: 'delete' });
    return this;
  }

  async commit(): Promise<void> {
    this.db.applyAtomicOps(this.ops);
  }
}

function cloneValuePreserveSentinels<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (isSpecialFirestoreValue(value)) return value;
  if (Array.isArray(value)) return value.map((v) => cloneValuePreserveSentinels(v)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = cloneValuePreserveSentinels(v);
  }
  return out as T;
}

class FakeTransaction {
  private readonly db: InMemoryFirestore;
  readonly readVersions = new Map<string, number>();
  readonly ops: PendingOp[] = [];

  constructor(db: InMemoryFirestore) {
    this.db = db;
  }

  async get(refOrQuery: FakeDocRef | FakeQuery): Promise<FakeDocSnapshot | FakeQuerySnapshot> {
    if (this.ops.length > 0) {
      throw new Error('Firestore transactions require all reads to be executed before all writes.');
    }
    if (refOrQuery instanceof FakeDocRef) {
      const rec = this.db.getRaw(refOrQuery.path);
      if (!this.readVersions.has(refOrQuery.path)) {
        this.readVersions.set(refOrQuery.path, rec ? rec.version : 0);
      }
      return new FakeDocSnapshot(refOrQuery, rec?.data);
    }
    const snap = await refOrQuery.get();
    for (const d of snap.docs) {
      const rec = this.db.getRaw(d.ref.path);
      if (!this.readVersions.has(d.ref.path)) {
        this.readVersions.set(d.ref.path, rec ? rec.version : 0);
      }
    }
    return snap;
  }

  async getAll(...refs: FakeDocRef[]): Promise<FakeDocSnapshot[]> {
    const out: FakeDocSnapshot[] = [];
    for (const r of refs) {
      out.push((await this.get(r)) as FakeDocSnapshot);
    }
    return out;
  }

  set(ref: FakeDocRef, data: Record<string, unknown>, options?: { merge?: boolean }): this {
    assertValidSet(data, options?.merge);
    this.ops.push({ path: ref.path, kind: 'set', data: cloneValuePreserveSentinels(data), merge: options?.merge });
    return this;
  }

  update(ref: FakeDocRef, data: Record<string, unknown>): this {
    assertNoUndefined(data);
    this.ops.push({ path: ref.path, kind: 'update', data: cloneValuePreserveSentinels(data) });
    return this;
  }

  delete(ref: FakeDocRef): this {
    this.ops.push({ path: ref.path, kind: 'delete' });
    return this;
  }
}

export class InMemoryFirestore {
  private readonly store = new Map<string, StoredRecord>();
  failNextCommitPathSubstring: string | null = null;

  clear(): void {
    this.store.clear();
    this.failNextCommitPathSubstring = null;
  }

  getRaw(path: string): StoredRecord | undefined {
    return this.store.get(path.replace(/^\/+|\/+$/g, ''));
  }

  dumpDoc(path: string): Record<string, unknown> | undefined {
    const rec = this.getRaw(path);
    return rec ? cloneValue(rec.data) : undefined;
  }

  listEntries(
    collectionPath: string,
    isGroup: boolean,
  ): Array<{ path: string; data: Record<string, unknown> }> {
    const out: Array<{ path: string; data: Record<string, unknown> }> = [];
    const targetParts = collectionPath.split('/');
    for (const [docPath, rec] of this.store.entries()) {
      const parts = docPath.split('/');
      if (isGroup) {
        if (parts.length >= 2 && parts[parts.length - 2] === collectionPath) {
          out.push({ path: docPath, data: rec.data });
        }
      } else {
        if (
          parts.length === targetParts.length + 1 &&
          docPath.startsWith(`${collectionPath}/`)
        ) {
          out.push({ path: docPath, data: rec.data });
        }
      }
    }
    return out;
  }

  doc(path: string): FakeDocRef {
    return new FakeDocRef(this, path);
  }

  collection(path: string): FakeCollectionRef {
    return new FakeCollectionRef(this, path);
  }

  collectionGroup(name: string): FakeQuery {
    return new FakeQuery(this, name, true);
  }

  batch(): FakeWriteBatch {
    return new FakeWriteBatch(this);
  }

  async getAll(...refs: FakeDocRef[]): Promise<FakeDocSnapshot[]> {
    return Promise.all(refs.map((r) => r.get()));
  }

  writeDoc(
    path: string,
    kind: 'set' | 'update' | 'delete',
    data: Record<string, unknown>,
    merge?: boolean,
  ): void {
    this.applyAtomicOps([{ path, kind, data, merge }]);
  }

  applyAtomicOps(ops: PendingOp[]): void {
    // Fault injection determinística para testar rollback transacional (F18)
    if (this.failNextCommitPathSubstring) {
      const needle = this.failNextCommitPathSubstring;
      if (ops.some((op) => op.path.includes(needle))) {
        this.failNextCommitPathSubstring = null;
        throw new Error(`SIMULATED_TX_COMMIT_FAILURE:${needle}`);
      }
    }

    // Estágio em cópia temporária para atomicidade completa (tudo ou nada)
    const staged = new Map<string, StoredRecord | null>();
    for (const op of ops) {
      const key = op.path.replace(/^\/+|\/+$/g, '');
      const current = staged.has(key) ? staged.get(key) : this.store.get(key) ?? null;

      if (op.kind === 'delete') {
        staged.set(key, null);
        continue;
      }

      if (op.kind === 'update') {
        if (!current) {
          throw new Error(`NOT_FOUND: No document to update: ${key}`);
        }
        const nextData = cloneValue(current.data);
        for (const [field, val] of Object.entries(op.data || {})) {
          setFieldValue(nextData, field, val);
        }
        staged.set(key, { data: nextData, version: current.version + 1 });
        continue;
      }

      // set
      const raw = op.data || {};
      let nextData: Record<string, unknown>;
      if (op.merge && current) {
        nextData = mergeObjects(current.data, raw);
      } else {
        nextData = resolveSentinels(raw, undefined) as Record<string, unknown>;
      }
      staged.set(key, { data: nextData, version: (current?.version || 0) + 1 });
    }

    for (const [key, val] of staged.entries()) {
      if (val === null) {
        this.store.delete(key);
      } else {
        this.store.set(key, val);
      }
    }
  }

  async runTransaction<T>(fn: (tx: FakeTransaction) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 25; attempt++) {
      const tx = new FakeTransaction(this);
      const result = await fn(tx);

      // Verifica conflito de concorrência otimista nas versões lidas
      let conflict = false;
      for (const [path, expectedVersion] of tx.readVersions.entries()) {
        const curVersion = this.store.get(path)?.version || 0;
        if (curVersion !== expectedVersion) {
          conflict = true;
          break;
        }
      }
      if (conflict) {
        await new Promise((r) => setTimeout(r, 2 + (attempt % 5)));
        continue;
      }

      this.applyAtomicOps(tx.ops);
      return result;
    }
    throw new Error('ABORTED: Firestore transaction contention exceeded max retries');
  }
}

export interface RecordedNotaasRequest {
  method: string;
  url: string;
  pathname: string;
  headers: http.IncomingHttpHeaders;
  rawBody: string;
  body: Record<string, unknown> | null;
}

export type MockNotaasHandler = (
  req: RecordedNotaasRequest,
  res: http.ServerResponse,
  defaultHandle: () => void,
) => void | Promise<void>;

export interface MockNotaasController {
  baseUrl: string;
  requests: RecordedNotaasRequest[];
  documentsByRef: Map<string, Record<string, unknown>>;
  setHandler(handler: MockNotaasHandler | null): void;
  reset(): void;
  close(): Promise<void>;
}

async function startMockNotaasServer(): Promise<MockNotaasController> {
  const requests: RecordedNotaasRequest[] = [];
  const documentsByRef = new Map<string, Record<string, unknown>>();
  let customHandler: MockNotaasHandler | null = null;
  let seq = 1;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsedBody: Record<string, unknown> | null = null;
      if (rawBody.trim()) {
        try {
          parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
        } catch {
          parsedBody = null;
        }
      }
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const recorded: RecordedNotaasRequest = {
        method: req.method || 'GET',
        url: req.url || '/',
        pathname: parsedUrl.pathname,
        headers: req.headers,
        rawBody,
        body: parsedBody,
      };
      requests.push(recorded);

      const defaultHandle = () => {
        const sendJson = (status: number, payload: unknown) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(payload));
        };

        if (recorded.method === 'POST' && recorded.pathname === '/v1/companies') {
          sendJson(200, {
            id: `notaas_comp_${seq++}`,
            status: 'active',
            cnpj: recorded.body?.cnpj,
          });
          return;
        }

        if (recorded.method === 'GET' && recorded.pathname === '/v1/sefaz/status') {
          sendJson(200, { online: true, status: '107', message: 'Serviço em Operação (Homologação Mock)' });
          return;
        }

        if (
          recorded.method === 'POST' &&
          (recorded.pathname === '/v1/nfce' || recorded.pathname === '/v1/nfe')
        ) {
          const body = recorded.body || {};
          const model = recorded.pathname === '/v1/nfe' ? '55' : '65';
          const num = Number(body.number || body.numero || seq++);
          const serie = String(body.serie || '001').padStart(3, '0');
          const ref = String(body.externalRef || `ref_${seq++}`);
          const cnpjEmit = '11222333000181';
          const base43 = `352610${cnpjEmit}${model}${serie}${String(num).padStart(9, '0')}1${String(num).padStart(8, '0')}`;
          const accessKey = `${base43}${computeNfeAccessKeyDv(base43)}`;
          const protocol = `1352600000${String(num).padStart(5, '0')}`;
          const total = Number(body.valorTotal || 0).toFixed(2);
          const xml = `<?xml version="1.0" encoding="UTF-8"?><nfeProc versao="4.00"><NFe><infNFe Id="NFe${accessKey}" versao="4.00"><ide><mod>${model}</mod><serie>${Number(serie)}</serie><nNF>${num}</nNF></ide><emit><CNPJ>${cnpjEmit}</CNPJ><xNome>CampoPet Teste Ltda</xNome></emit><total><ICMSTot><vNF>${total}</vNF></ICMSTot></total></infNFe></NFe><protNFe versao="4.00"><infProt><chNFe>${accessKey}</chNFe><nProt>${protocol}</nProt><cStat>100</cStat><xMotivo>Autorizado o uso da NF-e</xMotivo></infProt></protNFe></nfeProc>`;

          const docResp = {
            id: `notaas_doc_${num}_${seq++}`,
            externalRef: ref,
            status: 'authorized',
            cStat: '100',
            xMotivo: 'Autorizado o uso da NF-e',
            numero: num,
            serie,
            accessKey,
            protocol,
            xml,
          };
          documentsByRef.set(ref, docResp);
          documentsByRef.set(docResp.id, docResp);
          documentsByRef.set(accessKey, docResp);
          sendJson(201, docResp);
          return;
        }

        if (recorded.method === 'GET' && /^\/v1\/documents\/[^/]+$/.test(recorded.pathname)) {
          const idOrKey = decodeURIComponent(recorded.pathname.replace('/v1/documents/', ''));
          const found = documentsByRef.get(idOrKey);
          if (!found) {
            sendJson(404, { error: 'NOT_FOUND', message: 'Documento não encontrado no provedor.' });
            return;
          }
          sendJson(200, found);
          return;
        }

        if (recorded.method === 'GET' && /^\/v1\/documents\/[^/]+\/xml$/.test(recorded.pathname)) {
          const idOrKey = decodeURIComponent(
            recorded.pathname.replace('/v1/documents/', '').replace('/xml', ''),
          );
          const found = documentsByRef.get(idOrKey);
          if (!found || typeof found.xml !== 'string') {
            sendJson(404, { error: 'XML_NOT_FOUND', message: 'XML indisponível.' });
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
          res.end(found.xml);
          return;
        }

        if (recorded.method === 'POST' && /^\/v1\/documents\/[^/]+\/cancel$/.test(recorded.pathname)) {
          const idOrKey = decodeURIComponent(
            recorded.pathname.replace('/v1/documents/', '').replace('/cancel', ''),
          );
          const found = documentsByRef.get(idOrKey);
          if (found) {
            found.status = 'canceled';
          }
          sendJson(200, {
            ok: true,
            approved: true,
            status: 'canceled',
            cStat: '135',
            protocol: `1352699999${String(seq++).padStart(5, '0')}`,
            message: 'Evento registrado e vinculado a NF-e',
          });
          return;
        }

        if (recorded.method === 'POST' && recorded.pathname === '/v1/documents/inutilize') {
          sendJson(200, {
            ok: true,
            approved: true,
            cStat: '102',
            protocol: `1352688888${String(seq++).padStart(5, '0')}`,
            message: 'Inutilização de número homologada',
          });
          return;
        }

        if (recorded.method === 'GET' && recorded.pathname === '/v1/dfe/inbound') {
          sendJson(200, {
            lastNsu: '000000000000001',
            documents: [],
          });
          return;
        }

        sendJson(404, { error: 'MOCK_ROUTE_NOT_FOUND', pathname: recorded.pathname });
      };

      if (customHandler) {
        Promise.resolve(customHandler(recorded, res, defaultHandle)).catch((err) => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: String(err) }));
          }
        });
      } else {
        defaultHandle();
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    requests,
    documentsByRef,
    setHandler(h) {
      customHandler = h;
    },
    reset() {
      requests.length = 0;
      documentsByRef.clear();
      customHandler = null;
      seq = 1;
    },
    async close() {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

export interface ParsedZipEntry {
  filename: string;
  content: Buffer;
}

export function parseZipEntries(zipBuf: Buffer): ParsedZipEntry[] {
  const entries: ParsedZipEntry[] = [];
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const compression = zipBuf.readUInt16LE(offset + 8);
    const compressedSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const filename = zipBuf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const dataStart = nameStart + nameLen + extraLen;
    const rawData = zipBuf.subarray(dataStart, dataStart + compressedSize);
    const content = compression === 8 ? zlib.inflateRawSync(rawData) : Buffer.from(rawData);
    entries.push({ filename, content });
    offset = dataStart + compressedSize;
  }
  return entries;
}

export function makeValidAlphanumericCnpj(base12: string): string {
  const clean12 = base12.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 12);
  const dv = computeCnpjCheckDigits(clean12);
  return `${clean12}${dv}`;
}

export function makeValidAccessKey(params: {
  ufCode?: string;
  yymm?: string;
  cnpj14: string;
  model?: '55' | '65';
  serie?: string;
  number: number;
}): string {
  const uf = (params.ufCode || '35').padStart(2, '0');
  const yymm = (params.yymm || '2610').padStart(4, '0');
  const cnpj = params.cnpj14.toUpperCase().replace(/[^0-9A-Z]/g, '').padEnd(14, '0').slice(0, 14);
  const model = params.model || '55';
  const serie = (params.serie || '001').padStart(3, '0');
  const nNF = String(params.number).padStart(9, '0');
  const cNF = String((params.number * 7919) % 99999999).padStart(8, '0');
  const base43 = `${uf}${yymm}${cnpj}${model}${serie}${nNF}1${cNF}`;
  return `${base43}${computeNfeAccessKeyDv(base43)}`;
}

export function buildSupplierNfeXml(params: {
  accessKey: string;
  supplierCnpj: string;
  supplierName?: string;
  destCnpj: string;
  destName?: string;
  number?: number;
  items: Array<{
    code: string;
    name: string;
    ncm: string;
    cfop: string;
    unit?: string;
    qty: number;
    unitPrice: number;
    icmsPct?: number;
    pisPct?: number;
    cofinsPct?: number;
    rastros?: Array<{ nLote: string; qLote: number; dVal: string }>;
  }>;
}): string {
  const dets = params.items
    .map((item, idx) => {
      const vProd = (item.qty * item.unitPrice).toFixed(2);
      const rastrosXml = (item.rastros || [])
        .map(
          (r) =>
            `<rastro><nLote>${r.nLote}</nLote><qLote>${r.qLote}</qLote><dFab>2026-01-10</dFab><dVal>${r.dVal}</dVal></rastro>`,
        )
        .join('');
      return `<det nItem="${idx + 1}"><prod><cProd>${item.code}</cProd><xProd>${item.name}</xProd><NCM>${item.ncm}</NCM><CFOP>${item.cfop}</CFOP><uCom>${item.unit || 'UN'}</uCom><qCom>${item.qty}</qCom><vUnCom>${item.unitPrice.toFixed(2)}</vUnCom><vProd>${vProd}</vProd>${rastrosXml}</prod><imposto><ICMS><ICMS00><CST>00</CST><pICMS>${(item.icmsPct ?? 18).toFixed(2)}</pICMS></ICMS00></ICMS><PIS><PISAliq><pPIS>${(item.pisPct ?? 1.65).toFixed(2)}</pPIS></PISAliq></PIS><COFINS><COFINSAliq><pCOFINS>${(item.cofinsPct ?? 7.6).toFixed(2)}</pCOFINS></COFINSAliq></COFINS></imposto></det>`;
    })
    .join('');

  const total = params.items.reduce((acc, it) => acc + it.qty * it.unitPrice, 0).toFixed(2);
  return `<?xml version="1.0" encoding="UTF-8"?><nfeProc versao="4.00"><NFe><infNFe Id="NFe${params.accessKey}" versao="4.00"><ide><cUF>35</cUF><mod>55</mod><serie>1</serie><nNF>${params.number || 4001}</nNF><dhEmi>2026-10-15T14:20:00-03:00</dhEmi></ide><emit><CNPJ>${params.supplierCnpj}</CNPJ><xNome>${params.supplierName || 'Distribuidora CampoVerde Ltda'}</xNome><enderEmit><UF>SP</UF></enderEmit></emit><dest><CNPJ>${params.destCnpj}</CNPJ><xNome>${params.destName || 'CampoPet Loja Alpha'}</xNome></dest>${dets}<total><ICMSTot><vNF>${total}</vNF></ICMSTot></total></infNFe></NFe></nfeProc>`;
}

export const SYNTHETIC_TOKENS = {
  adminS1: 'token_admin_s1',
  managerS1: 'token_manager_s1',
  cashierS1: 'token_cashier_s1',
  stockistS1: 'token_stockist_s1',
  customerS1: 'token_customer_s1',
  adminS2: 'token_admin_s2',
} as const;

export const SYNTHETIC_STORE_1 = 'store_alpha';
export const SYNTHETIC_ORG_1 = 'org_alpha';
export const SYNTHETIC_STORE_2 = 'store_beta';
export const SYNTHETIC_ORG_2 = 'org_beta';
export const SYNTHETIC_STORE_1_CNPJ = '11222333000181'; // CNPJ sintético válido (DV=81)
export const SYNTHETIC_API_KEY = 'notaas_test_key_SYNTHETIC_99887766';
export const SYNTHETIC_CSC_TOKEN = 'CSC_SYNTHETIC_SECRET_TOKEN_XYZ';
export const SYNTHETIC_WEBHOOK_SECRET = 'whsec_synthetic_campopet_2026_test';

export interface FiscalIntegrationHarness {
  baseUrl: string;
  db: InMemoryFirestore;
  mockNotaas: MockNotaasController;
  resetAndSeed(): Promise<void>;
  request(
    method: string,
    path: string,
    options?: {
      token?: string;
      body?: unknown;
      rawBody?: string;
      headers?: Record<string, string>;
    },
  ): Promise<{
    status: number;
    headers: Headers;
    json: Record<string, unknown> | null;
    text: string;
    buffer: Buffer;
  }>;
  signWebhookBody(rawBody: string, secret?: string): string;
  close(): Promise<void>;
}

export async function startFiscalIntegrationHarness(): Promise<FiscalIntegrationHarness> {
  const db = new InMemoryFirestore();
  const mockNotaas = await startMockNotaasServer();

  const tokenMap = new Map<string, DecodedIdToken>([
    [
      SYNTHETIC_TOKENS.adminS1,
      { uid: 'uid_admin_s1', email: 'admin.alpha@test.campopet.local', email_verified: true } as DecodedIdToken,
    ],
    [
      SYNTHETIC_TOKENS.managerS1,
      { uid: 'uid_manager_s1', email: 'manager.alpha@test.campopet.local', email_verified: true } as DecodedIdToken,
    ],
    [
      SYNTHETIC_TOKENS.cashierS1,
      { uid: 'uid_cashier_s1', email: 'cashier.alpha@test.campopet.local', email_verified: true } as DecodedIdToken,
    ],
    [
      SYNTHETIC_TOKENS.stockistS1,
      { uid: 'uid_stockist_s1', email: 'stockist.alpha@test.campopet.local', email_verified: true } as DecodedIdToken,
    ],
    [
      SYNTHETIC_TOKENS.customerS1,
      { uid: 'uid_customer_s1', email: 'cliente@test.campopet.local', email_verified: true } as DecodedIdToken,
    ],
    [
      SYNTHETIC_TOKENS.adminS2,
      { uid: 'uid_admin_s2', email: 'admin.beta@test.campopet.local', email_verified: true } as DecodedIdToken,
    ],
  ]);

  const fakeAuth = {
    async verifyIdToken(token: string): Promise<DecodedIdToken> {
      const found = tokenMap.get(token);
      if (!found) {
        const err = new Error('Token Firebase inválido ou expirado.');
        (err as Error & { statusCode?: number }).statusCode = 401;
        throw err;
      }
      return found;
    },
  };

  process.env.NOTAAS_HOMOLOG_URL = mockNotaas.baseUrl;
  process.env.NOTAAS_BASE_URL = mockNotaas.baseUrl;
  process.env.NOTAAS_WEBHOOK_SECRET = SYNTHETIC_WEBHOOK_SECRET;
  process.env.FISCAL_WEBHOOK_SECRET = SYNTHETIC_WEBHOOK_SECRET;
  process.env.APP_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  setFirebaseAdminForTests({
    db: db as unknown as Firestore,
    auth: fakeAuth as unknown as Parameters<typeof setFirebaseAdminForTests>[0]['auth'],
  });

  const app = createApiApp();
  const httpServer = http.createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function seedBase(): Promise<void> {
    const nowIso = new Date().toISOString();
    const todayMonth = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
    })
      .format(new Date())
      .slice(0, 7);

    // Organizações, assinaturas Pro e medidores de uso
    for (const [orgId, storeId, storeName, cnpj] of [
      [SYNTHETIC_ORG_1, SYNTHETIC_STORE_1, 'CampoPet Alpha Homologação', SYNTHETIC_STORE_1_CNPJ],
      [SYNTHETIC_ORG_2, SYNTHETIC_STORE_2, 'CampoPet Beta Homologação', '45997418000153'],
    ]) {
      await db.doc(`organizations/${orgId}`).set({
        id: orgId,
        name: storeName,
        ownerUid: storeId === SYNTHETIC_STORE_1 ? 'uid_admin_s1' : 'uid_admin_s2',
        ownerEmail: `${storeId}@test.campopet.local`,
        primaryStoreId: storeId,
        createdAt: nowIso,
      });
      await db.doc(`organizations/${orgId}/subscriptions/current`).set({
        organizationId: orgId,
        planId: 'pro',
        effectivePlanId: 'pro',
        status: 'active',
        billingCycle: 'monthly',
        addons: { addon_fiscal: 1 },
        currentPeriodEnd: '2027-12-31',
      });
      await db.doc(`organizations/${orgId}/usageMeters/current`).set({
        organizationId: orgId,
        periodKey: todayMonth,
        activeStoresCount: 1,
        activeUsersCount: 4,
        activeRegistersCount: 1,
        fiscalDocumentsCount: 0,
      });

      await db.doc(`stores/${storeId}`).set({
        id: storeId,
        organizationId: orgId,
        name: storeName,
        cityUf: 'Ribeirão Preto / SP',
        status: 'active',
        plan: 'pro',
        ownerName: 'Gestor Teste',
        ownerEmail: `${storeId}@test.campopet.local`,
        cnpj,
        stateRegistration: '123456789012',
        taxRegime: 'simples_nacional',
        nfceSerie: '001',
        nfceNextNumber: 1,
        nfeSerie: '001',
        nfeNextNumber: 1,
        isDemo: false,
      });

      await db.doc(`stores/${storeId}/settings/main`).set({
        storeName,
        cityUf: 'Ribeirão Preto / SP',
        cnpj,
        stateRegistration: '123456789012',
        taxRegime: 'simples_nacional',
        nfceSerie: '001',
        nfceNextNumber: 1,
        nfeSerie: '001',
        nfeNextNumber: 1,
      });

      await db.doc(`stores/${storeId}/settings/fiscal`).set({
        provider: 'notaas',
        environment: 'homologacao',
        companyId: `comp_${storeId}`,
        razaoSocial: storeName,
        nomeFantasia: storeName,
        stateRegistration: '123456789012',
        uf: 'SP',
        taxRegime: 'simples_nacional',
        crt: '1',
        nfceSerie: '001',
        nfceNextNumber: 1,
        nfeSerie: '001',
        nfeNextNumber: 1,
        cscId: '000001',
        certificateInstalled: true,
        certificateSubject: `CN=${storeName}`,
        certificateValidUntil: '2027-12-31',
        autoIntegrateInboundNfe: true,
        updatedAtIso: nowIso,
      });

      await db.doc(`stores/${storeId}/private_secrets/fiscal`).set({
        apiKeyEncrypted: encryptSecret(SYNTHETIC_API_KEY),
        cscTokenEncrypted: encryptSecret(SYNTHETIC_CSC_TOKEN),
      });
    }

    // Usuários sintéticos
    const users: Array<{
      uid: string;
      email: string;
      role: string;
      storeId: string;
      orgId: string;
      name: string;
    }> = [
      { uid: 'uid_admin_s1', email: 'admin.alpha@test.campopet.local', role: 'admin', storeId: SYNTHETIC_STORE_1, orgId: SYNTHETIC_ORG_1, name: 'Admin Alpha' },
      { uid: 'uid_manager_s1', email: 'manager.alpha@test.campopet.local', role: 'manager', storeId: SYNTHETIC_STORE_1, orgId: SYNTHETIC_ORG_1, name: 'Gerente Alpha' },
      { uid: 'uid_cashier_s1', email: 'cashier.alpha@test.campopet.local', role: 'cashier', storeId: SYNTHETIC_STORE_1, orgId: SYNTHETIC_ORG_1, name: 'Caixa Alpha' },
      { uid: 'uid_stockist_s1', email: 'stockist.alpha@test.campopet.local', role: 'stockist', storeId: SYNTHETIC_STORE_1, orgId: SYNTHETIC_ORG_1, name: 'Estoquista Alpha' },
      { uid: 'uid_customer_s1', email: 'cliente@test.campopet.local', role: 'customer', storeId: SYNTHETIC_STORE_1, orgId: SYNTHETIC_ORG_1, name: 'Cliente Alpha' },
      { uid: 'uid_admin_s2', email: 'admin.beta@test.campopet.local', role: 'admin', storeId: SYNTHETIC_STORE_2, orgId: SYNTHETIC_ORG_2, name: 'Admin Beta' },
    ];
    for (const u of users) {
      await db.doc(`users/${u.uid}`).set({
        uid: u.uid,
        email: u.email,
        displayName: u.name,
        role: u.role,
        storeId: u.storeId,
        organizationId: u.orgId,
        active: true,
      });
    }

    // Produtos e variantes base para F04/F05
    await db.doc(`stores/${SYNTHETIC_STORE_1}/products/prod_racao_01`).set({
      id: 'prod_racao_01',
      name: 'Ração Premium Cães Adultos 15kg',
      category: 'Rações',
      ncm: '23091000',
      cfop: '5102',
      csosn: '102',
      active: true,
    });
    await db.doc(`stores/${SYNTHETIC_STORE_1}/productVariants/var_racao_01`).set({
      id: 'var_racao_01',
      productId: 'prod_racao_01',
      productName: 'Ração Premium Cães Adultos 15kg',
      label: 'Saco 15kg',
      sku: 'RAC-15KG',
      unit: 'UN',
      priceBrl: 150.0,
      costBrl: 100.0,
      stockQty: 20,
      reservedQty: 0,
      active: true,
    });

    // Produto legado com CFOP de entrada (1102 / 1403) para validar F04
    await db.doc(`stores/${SYNTHETIC_STORE_1}/products/prod_entrada_cfop`).set({
      id: 'prod_entrada_cfop',
      name: 'Antipulgas Importado XML',
      category: 'Farmácia',
      ncm: '30049099',
      cfop: '1403', // CFOP de entrada salvo erroneamente por versão antiga
      csosn: '500',
      active: true,
    });
    await db.doc(`stores/${SYNTHETIC_STORE_1}/productVariants/var_entrada_cfop`).set({
      id: 'var_entrada_cfop',
      productId: 'prod_entrada_cfop',
      productName: 'Antipulgas Importado XML',
      label: 'Caixa 1un',
      sku: 'ANT-01',
      unit: 'UN',
      priceBrl: 89.9,
      costBrl: 52.0,
      stockQty: 15,
      reservedQty: 0,
      active: true,
    });

    // Produto sem NCM válido para validar bloqueio F05
    await db.doc(`stores/${SYNTHETIC_STORE_1}/products/prod_sem_ncm`).set({
      id: 'prod_sem_ncm',
      name: 'Brinquedo Sem NCM',
      category: 'Acessórios',
      ncm: '',
      cfop: '5102',
      active: true,
    });
    await db.doc(`stores/${SYNTHETIC_STORE_1}/productVariants/var_sem_ncm`).set({
      id: 'var_sem_ncm',
      productId: 'prod_sem_ncm',
      productName: 'Brinquedo Sem NCM',
      label: 'UN',
      sku: 'BRQ-00',
      unit: 'UN',
      priceBrl: 25.0,
      stockQty: 10,
      reservedQty: 0,
      active: true,
    });
  }

  return {
    baseUrl,
    db,
    mockNotaas,
    async resetAndSeed() {
      db.clear();
      mockNotaas.reset();
      invalidateOrganizationEntitlementCache();
      process.env.NOTAAS_HOMOLOG_URL = mockNotaas.baseUrl;
      process.env.NOTAAS_BASE_URL = mockNotaas.baseUrl;
      process.env.NOTAAS_WEBHOOK_SECRET = SYNTHETIC_WEBHOOK_SECRET;
      process.env.FISCAL_WEBHOOK_SECRET = SYNTHETIC_WEBHOOK_SECRET;
      await seedBase();
    },
    async request(method, reqPath, options = {}) {
      const headers: Record<string, string> = { ...(options.headers || {}) };
      if (options.token) {
        headers.Authorization = `Bearer ${options.token}`;
      }
      let payloadBody: string | undefined;
      if (options.rawBody !== undefined) {
        payloadBody = options.rawBody;
        if (!headers['Content-Type'] && !headers['content-type']) {
          headers['Content-Type'] = 'application/json';
        }
      } else if (options.body !== undefined) {
        payloadBody = JSON.stringify(options.body);
        if (!headers['Content-Type'] && !headers['content-type']) {
          headers['Content-Type'] = 'application/json';
        }
      }

      const response = await fetch(`${baseUrl}${reqPath}`, {
        method,
        headers,
        body: payloadBody,
      });
      const arrayBuf = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuf);
      const text = buffer.toString('utf8');
      let json: Record<string, unknown> | null = null;
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        json = null;
      }
      return {
        status: response.status,
        headers: response.headers,
        json,
        text,
        buffer,
      };
    },
    signWebhookBody(rawBody: string, secret = SYNTHETIC_WEBHOOK_SECRET): string {
      const mac = crypto.createHmac('sha256', secret).update(Buffer.from(rawBody, 'utf8')).digest('hex');
      return `sha256=${mac}`;
    },
    async close() {
      await new Promise<void>((resolve, reject) =>
        httpServer.close((err) => (err ? reject(err) : resolve())),
      );
      await mockNotaas.close();
      resetFirebaseAdminForTests();
    },
  };
}
