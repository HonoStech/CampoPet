/** Trilha da loja: quem mudou o quê. O texto nunca leva chave nem senha, só o nome do que mudou. */
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './firebaseAdmin.ts';
import { logStructured, newCorrelationId } from './logger.ts';
import { makeServerId } from './serverIds.ts';

/** Registra uma operação que já foi gravada: se o registro falhar, a operação continua valendo, e ele fica no log do servidor. */
export async function recordStoreAction(
  storeId: string,
  actor: { uid: string; email?: string; role?: string },
  entry: { action: string; entityType: string; entityId: string; summary: string },
): Promise<void> {
  const record = {
    ...entry,
    summary: entry.summary.slice(0, 240),
    actorUid: actor.uid,
    actorEmail: String(actor.email || '').slice(0, 160),
    actorRole: actor.role || 'staff',
  };
  try {
    await adminDb.doc(`stores/${storeId}/auditLogs/${makeServerId('aud')}`).set({ ...record, createdAt: FieldValue.serverTimestamp() });
  } catch (err) {
    logStructured('error', 'audit.write_failed', newCorrelationId(), { storeId, ...record, errorMessage: err instanceof Error ? err.message : String(err) });
  }
}
