/** Trilha do administrador geral para o que ele muda direto no banco. */
import { collection, doc, limit, orderBy, query, serverTimestamp, type WriteBatch } from 'firebase/firestore';
import { db } from './firebase.ts';
import { auth } from './firebaseApp.ts';
import { trackedGetDocs } from './queryMetrics.ts';
import { makeSafeId } from './utils.ts';

interface PlatformAuditEntry {
  action: string;
  entityType: string;
  entityId: string;
  summary: string;
}

export interface PlatformAuditLog extends PlatformAuditEntry {
  id: string;
  actorEmail: string;
  createdAt?: unknown;
}

/** Entra no mesmo lote da mudança: ou os dois são gravados, ou nenhum. */
export function addPlatformAudit(batch: WriteBatch, entry: PlatformAuditEntry): void {
  const user = auth.currentUser;
  batch.set(doc(db, 'platformAuditLogs', makeSafeId('aud')), {
    ...entry,
    summary: entry.summary.slice(0, 240),
    actorUid: user?.uid ?? '',
    actorEmail: (user?.email ?? '').toLowerCase(),
    createdAt: serverTimestamp(),
  });
}

export async function readPlatformAudit(): Promise<PlatformAuditLog[]> {
  const snap = await trackedGetDocs(query(collection(db, 'platformAuditLogs'), orderBy('createdAt', 'desc'), limit(50)), {
    module: 'superAdmin',
    logicalPath: 'platformAuditLogs',
  });
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }) as PlatformAuditLog);
}
