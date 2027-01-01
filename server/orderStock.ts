/** Devolve ao estoque os itens de um pedido cancelado. */
import { FieldValue } from 'firebase-admin/firestore';
import { roundQty3 } from '../src/lib/fefoEngine.ts';
import { isCounterSale, OrderValidationError, parseOrderLineItems } from '../src/lib/orderDomain.ts';
import type { ProductBatch, ProductVariant, StoreOrder } from '../src/types/domain.ts';
import { adminDb } from './firebaseAdmin.ts';
import { logStructured, newCorrelationId } from './logger.ts';
import { makeServerId } from './serverIds.ts';

export async function restoreOrderStockInTx(
  tx: FirebaseFirestore.Transaction,
  storeId: string,
  orderId: string,
  order: StoreOrder,
  actorUid: string,
  actorName: string,
  reason: string,
): Promise<void> {
  if (order.stockRestored) return;
  const lineItems = parseOrderLineItems(order.itemsPayload);
  if (lineItems.length === 0) {
    if (isCounterSale(order)) {
      throw new OrderValidationError(
        'SALE_ITEMS_UNREADABLE',
        'Não deu para ler os itens desta venda, e o estoque não voltaria. Nada foi desfeito: acerte o saldo em Estoque & Lotes e registre a devolução do dinheiro no caixa.',
        409,
      );
    }
    // Pedidos antigos com muitos itens foram gravados cortados: o estorno precisa ser manual.
    logStructured('error', 'orders.stock_restore_failed', newCorrelationId(), { storeId, orderId });
    return;
  }

  const variantRefs = lineItems.map((l) =>
    adminDb.doc(`stores/${storeId}/productVariants/${l.variantId}`),
  );
  const lots = lineItems.flatMap((line) => line.lots ?? []);
  const [variantSnaps, lotSnaps] = await Promise.all([
    tx.getAll(...variantRefs),
    lots.length > 0 ? tx.getAll(...lots.map((lot) => adminDb.doc(`stores/${storeId}/batches/${lot.batchId}`))) : [],
  ]);
  lotSnaps.forEach((snap, idx) => {
    if (!snap.exists) return;
    const lot = snap.data() as ProductBatch;
    tx.update(snap.ref, {
      quantity: roundQty3(Number(lot.quantity || 0) + lots[idx].qty),
      status: lot.status === 'esgotado' ? 'ativo' : lot.status,
      updatedAt: FieldValue.serverTimestamp(),
    });
  });

  variantSnaps.forEach((snap, idx) => {
    if (!snap.exists) return;
    const line = lineItems[idx];
    const current = snap.data() as ProductVariant;
    const previousQty = Number(current.stockQty || 0);
    const returnedQty = Number(line.stockTaken ?? line.qty ?? 0);
    const newQty = roundQty3(previousQty + returnedQty);
    tx.update(snap.ref, {
      stockQty: newQty,
      updatedAt: FieldValue.serverTimestamp(),
    });
    const movRef = adminDb.doc(
      `stores/${storeId}/stockMovements/${makeServerId('mov')}`,
    );
    tx.set(movRef, {
      variantId: line.variantId,
      productId: line.productId,
      productName: line.productName,
      variantLabel: line.label,
      batchId: '',
      batchCode: '',
      movementType: 'estorno_cancelamento',
      quantityDelta: returnedQty,
      previousQty,
      newQty,
      reason: `${reason} (${order.orderNumber})`.slice(0, 240),
      nfeKey: '',
      actorUid,
      actorName: actorName.slice(0, 120),
      createdAt: FieldValue.serverTimestamp(),
    });
  });

  tx.update(adminDb.doc(`stores/${storeId}/orders/${orderId}`), {
    stockRestored: true,
  });
}
