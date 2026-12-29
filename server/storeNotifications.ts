/** Avisos do painel da loja: as compras que entraram no estoque, lidas ou não. Quem grava é a própria entrada da compra. */
import { FieldValue } from 'firebase-admin/firestore';
import type { StoreNotification } from '../src/types/domain.ts';
import { adminDb } from './firebaseAdmin.ts';
import { FiscalError } from './fiscalErrors.ts';

const notifications = (storeId: string) => adminDb.collection(`stores/${storeId}/notifications`);
const unread = (storeId: string) => notifications(storeId).where('read', '==', false);
const MAX_LISTED = 50;
const PAGE = 400;

export async function listStoreNotifications(storeId: string, limit: number): Promise<{ notifications: StoreNotification[]; unreadCount: number }> {
  const [latest, counted] = await Promise.all([
    notifications(storeId)
      .orderBy('createdAtIso', 'desc')
      .limit(Math.min(MAX_LISTED, Math.max(1, Math.trunc(limit) || 15)))
      .get(),
    unread(storeId).count().get(),
  ]);
  return {
    notifications: latest.docs.map((d) => ({ ...(d.data() as Omit<StoreNotification, 'id'>), id: d.id })),
    unreadCount: counted.data().count,
  };
}

const reading = (actorUid: string) => ({ read: true, readAt: new Date().toISOString(), readByUid: actorUid, updatedAt: FieldValue.serverTimestamp() });

export async function markStoreNotificationRead(storeId: string, id: string, actorUid: string): Promise<void> {
  const ref = notifications(storeId).doc(id);
  await adminDb.runTransaction(async (tx) => {
    const found = (await tx.get(ref)).data() as StoreNotification | undefined;
    if (!found) throw new FiscalError(404, 'NOTIFICATION_NOT_FOUND', 'Este aviso não existe mais.');
    // Fica registrado quem leu primeiro.
    if (!found.read) tx.update(ref, reading(actorUid));
  });
}

export async function markAllStoreNotificationsRead(storeId: string, actorUid: string): Promise<number> {
  let marked = 0;
  for (;;) {
    const count = await adminDb.runTransaction(async (tx) => {
      const { docs } = await tx.get(unread(storeId).limit(PAGE));
      for (const d of docs) tx.update(d.ref, reading(actorUid));
      return docs.length;
    });
    marked += count;
    if (count < PAGE) return marked;
  }
}
