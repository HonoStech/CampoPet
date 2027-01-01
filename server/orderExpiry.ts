/** Cancela sozinho o pedido do site que passou do prazo sem pagamento e devolve os produtos ao estoque. */
import { FieldValue } from 'firebase-admin/firestore';
import { unpaidOrderDeadline } from '../src/lib/orderDomain.ts';
import type { FiscalDocument, StoreOrder } from '../src/types/domain.ts';
import { adminDb } from './firebaseAdmin.ts';
import { fiscalJobRef, type FiscalJob } from './fiscalJobs.ts';
import { hasOpenNote } from './fiscalProvider.ts';
import { settleCanceledOrder } from './fiscalSales.ts';
import { logStructured, newCorrelationId } from './logger.ts';
import { restoreOrderStockInTx } from './orderStock.ts';
import { makeServerId } from './serverIds.ts';
import { paymentOrchestrator } from './storePayments.ts';

const SWEEP_EVERY_MS = 3_600_000;
/** Com a agência pagadora fora do ar, o pedido espera mais um dia pela resposta. */
const LOOKUP_GRACE_MS = 24 * 3_600_000;
const ACTOR = { uid: 'system', name: 'Sistema' };

const isOverdue = (order: StoreOrder, lateMs = 0) => {
  const deadline = unpaidOrderDeadline(order);
  return deadline !== null && Date.now() >= deadline.cancelAtMs + lateMs;
};

async function cancelUnpaidOrder(storeId: string, orderId: string): Promise<boolean> {
  return adminDb.runTransaction(async (tx) => {
    const ref = adminDb.doc(`stores/${storeId}/orders/${orderId}`);
    const order = (await tx.get(ref)).data() as StoreOrder | undefined;
    // O pagamento ou o aceite da loja pode ter chegado depois da busca.
    if (!order || !isOverdue(order)) return false;
    const [noteSnap, jobSnap, isNoteOpen] = await Promise.all([
      order.fiscalDocId ? tx.get(adminDb.doc(`stores/${storeId}/fiscalDocuments/${order.fiscalDocId}`)) : null,
      tx.get(fiscalJobRef(adminDb, storeId, orderId)),
      hasOpenNote(tx, storeId, orderId),
    ]);
    await restoreOrderStockInTx(tx, storeId, orderId, order, ACTOR.uid, ACTOR.name, 'Pedido cancelado por falta de pagamento');
    tx.update(ref, {
      status: 'cancelado',
      cancelReason: 'unpaid',
      mpQrCode: '',
      mpQrCodeBase64: '',
      mpCheckoutUrl: '',
      updatedAt: FieldValue.serverTimestamp(),
    });
    settleCanceledOrder(tx, {
      storeId,
      orderId,
      orderNumber: order.orderNumber,
      note: noteSnap?.exists ? { id: noteSnap.id, ...(noteSnap.data() as Omit<FiscalDocument, 'id'>) } : null,
      job: jobSnap.data() as FiscalJob | undefined,
      hasOpenNote: isNoteOpen,
    });
    tx.set(adminDb.doc(`stores/${storeId}/auditLogs/${makeServerId('audit')}`), {
      action: 'CANCEL_UNPAID_ORDER',
      entityType: 'orders',
      entityId: orderId,
      summary: `Pedido ${order.orderNumber} cancelado pelo sistema: passou do prazo sem pagamento.`,
      actorUid: ACTOR.uid,
      actorEmail: '',
      actorRole: 'system',
      createdAt: FieldValue.serverTimestamp(),
    });
    return true;
  });
}

/** Passa por todas as lojas. A falha de um pedido não segura os outros. */
export async function cancelUnpaidOrders(correlationId: string): Promise<{ canceled: number }> {
  let canceled = 0;
  for (const { id: storeId } of (await adminDb.collection('stores').get()).docs) {
    try {
      const waiting = await adminDb.collection(`stores/${storeId}/orders`).where('status', '==', 'aguardando_pagamento').get();
      for (const snap of waiting.docs) {
        try {
          const order = snap.data() as StoreOrder;
          if (!isOverdue(order)) continue;
          // O aviso do pagamento pode ter se perdido: a agência é consultada antes de cancelar.
          const isAnswered = await paymentOrchestrator.checkOpenCharges(storeId, snap.id, correlationId);
          if (!isAnswered && !isOverdue(order, LOOKUP_GRACE_MS)) continue;
          if (await cancelUnpaidOrder(storeId, snap.id)) canceled += 1;
        } catch (err) {
          logStructured('error', 'orders.expiry_failed', correlationId, { storeId, orderId: snap.id, message: err instanceof Error ? err.message : 'erro' });
        }
      }
    } catch (err) {
      logStructured('error', 'orders.expiry_failed', correlationId, { storeId, message: err instanceof Error ? err.message : 'erro' });
    }
  }
  if (canceled > 0) logStructured('info', 'orders.expired', correlationId, { canceled });
  return { canceled };
}

let nextSweepMs = 0;

/** O relógio chama a cada minuto, mas a leitura de todas as lojas roda uma vez por hora. */
export async function runOrderExpiryClock(correlationId = newCorrelationId()): Promise<void> {
  if (Date.now() < nextSweepMs) return;
  nextSweepMs = Date.now() + SWEEP_EVERY_MS;
  await cancelUnpaidOrders(correlationId);
}
