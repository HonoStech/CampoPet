/** Trilha do que o administrador geral faz na plataforma. Ninguém altera nem apaga: ver `platformAuditLogs` em firestore.rules. */
import type { DecodedIdToken } from 'firebase-admin/auth';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './firebaseAdmin.ts';
import { logStructured } from './logger.ts';
import { makeServerId } from './serverIds.ts';

export interface PlatformAction {
  action: string;
  entityType: string;
  entityId: string;
  summary: string;
}

/** A ação já aconteceu: se a trilha falhar, o servidor avisa no registro e não desfaz o que foi feito. */
export async function recordPlatformAction(actor: Pick<DecodedIdToken, 'uid' | 'email'>, entry: PlatformAction): Promise<void> {
  try {
    await adminDb.doc(`platformAuditLogs/${makeServerId('aud')}`).set({
      action: entry.action.slice(0, 80),
      entityType: entry.entityType.slice(0, 60),
      entityId: entry.entityId.slice(0, 128),
      summary: entry.summary.slice(0, 240),
      actorUid: actor.uid,
      actorEmail: String(actor.email || '').slice(0, 160),
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    logStructured('error', 'security.platform_audit_failed', actor.uid, {
      action: entry.action,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}
