/** Transferência de saldo entre lojas da mesma empresa. Leva o lote que vence antes, com validade e custo. Não emite nota. */
import { createHash } from 'node:crypto';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { allocateBatchesFEFO, roundQty3, sellableQty } from '../src/lib/fefoEngine.ts';
import { OrderValidationError } from '../src/lib/orderDomain.ts';
import { lotsWithinStock } from '../src/lib/stockCost.ts';
import { formatQty, NO_EXPIRY_DATE, todayIsoDate } from '../src/lib/utils.ts';
import type { Product, ProductBatch, ProductVariant, StockMovement, StockTransfer, StoreTenant } from '../src/types/domain.ts';
import { makeServerId } from './serverIds.ts';

export interface StockTransferInput {
  organizationId: string;
  source: StoreTenant;
  target: StoreTenant;
  variantId: string;
  quantity: number;
  actor: { uid: string; name: string };
  /** Uma por tentativa da tela: a repetição por queda da internet não move o estoque de novo. */
  transferKey?: string;
}

/** O cadastro vai junto na primeira vez. O ajuste de imposto e o ICMS-ST já pago só valem no mesmo estado. */
function productForStore(product: Product, isSameState: boolean): Product {
  if (isSameState) return product;
  const { taxChoice: _choice, stPaid: _stPaid, stPaidFrom: _stPaidFrom, ...rest } = product;
  return rest;
}

export async function transferStock(db: Firestore, { organizationId, source, target, variantId, quantity, actor, transferKey }: StockTransferInput): Promise<string> {
  if (target.status === 'suspended') {
    throw new OrderValidationError('TARGET_STORE_SUSPENDED', `A loja ${target.name} está suspensa e não recebe estoque.`, 409);
  }
  const transferId = transferKey ? `trf_${createHash('sha256').update(`${source.id}:${transferKey}`).digest('hex').slice(0, 32)}` : makeServerId('trf');
  const recordRef = db.doc(`organizations/${organizationId}/stockTransfers/${transferId}`);
  await db.runTransaction(async (tx) => {
    const done = (await tx.get(recordRef)).data() as StockTransfer | undefined;
    if (done) {
      if (done.targetStoreId === target.id && done.variantId === variantId && done.quantity === quantity) return;
      throw new OrderValidationError('TRANSFER_KEY_REUSED', 'Esta transferência já foi feita com outros dados. Atualize a tela e confira o saldo.', 409);
    }
    const inStore = (store: StoreTenant, path: string) => db.doc(`stores/${store.id}/${path}`);
    const [from, sameId, fiscalFrom, fiscalTo] = await tx.getAll(
      inStore(source, `productVariants/${variantId}`),
      inStore(target, `productVariants/${variantId}`),
      inStore(source, 'settings/fiscal'),
      inStore(target, 'settings/fiscal'),
    );
    if (!from.exists) throw new OrderValidationError('VARIANT_NOT_FOUND', 'Este produto não existe mais na loja de origem.', 404);
    const variant = from.data() as ProductVariant;
    // Cada loja pode ter cadastrado o mesmo produto por conta própria: o código de barras diz que é o mesmo.
    // Saco e granel do mesmo produto podem ter o mesmo código, e um não recebe o saldo do outro.
    const isSameKind = (data: unknown) => Boolean((data as ProductVariant).isBulk) === Boolean(variant.isBulk);
    const withBarcode =
      !sameId.exists && variant.barcode
        ? (await tx.get(db.collection(`stores/${target.id}/productVariants`).where('barcode', '==', variant.barcode))).docs.filter((snap) => isSameKind(snap.data()))
        : [];
    const onSale = withBarcode.filter((snap) => snap.data().active);
    const [sameBarcode, ...repeated] = onSale.length > 0 ? onSale : withBarcode;
    if (repeated.length > 0) {
      throw new OrderValidationError('TARGET_BARCODE_REPEATED', `Na loja ${target.name}, mais de um produto usa o código de barras ${variant.barcode}. Corrija o cadastro antes de transferir.`, 409);
    }
    if (sameId.exists && !isSameKind(sameId.data())) {
      throw new OrderValidationError('TARGET_KIND_DIFFERS', `Na loja ${target.name}, ${variant.productName} é vendido de outra forma (quilo ou unidade). Corrija o cadastro antes de transferir.`, 409);
    }
    const to = sameBarcode ?? sameId;
    const there = to.exists ? (to.data() as ProductVariant) : variant;
    const productPath = `products/${there.productId}`;
    const [product, productThere] = await tx.getAll(inStore(source, productPath), inStore(target, productPath));
    const lotSnaps = await tx.get(db.collection(`stores/${source.id}/batches`).where('variantId', '==', variantId));
    const savedLots = lotSnaps.docs.map((snap) => ({ ...(snap.data() as Omit<ProductBatch, 'id'>), id: snap.id }));
    const lots = lotsWithinStock(variant.stockQty, savedLots);

    if (!variant.isBulk && !Number.isInteger(quantity)) {
      throw new OrderValidationError('INVALID_QUANTITY', `${variant.productName} (${variant.label}) sai por unidade inteira.`, 400);
    }
    const available = roundQty3(variant.stockQty - (variant.reservedQty || 0));
    if (quantity > available) {
      throw new OrderValidationError('INSUFFICIENT_STOCK', `Saldo insuficiente de ${variant.productName} (${variant.label}): há ${formatQty(available)} na loja de origem.`, 409);
    }

    const picked = allocateBatchesFEFO(lots, variantId, quantity, todayIsoDate());
    const movable = sellableQty(variant.stockQty, lots, todayIsoDate());
    if (quantity > movable) {
      throw new OrderValidationError(
        'EXPIRED_STOCK',
        `Parte do saldo de ${variant.productName} (${variant.label}) está em lote vencido, que não é transferido. Dê baixa nele em Estoque & Lotes. Dá para transferir ${formatQty(movable)}.`,
        409,
      );
    }

    const now = FieldValue.serverTimestamp();
    const left = roundQty3(variant.stockQty - quantity);
    const before = to.exists ? there.stockQty : 0;
    const after = roundQty3(before + quantity);
    tx.update(from.ref, { stockQty: left, updatedAt: now });
    if (to.exists) tx.update(to.ref, { stockQty: after, updatedAt: now });
    else tx.set(to.ref, { ...variant, stockQty: after, reservedQty: 0, createdAt: now, updatedAt: now });
    if (product.exists && !productThere.exists) {
      const uf = fiscalFrom.data()?.uf;
      const copy = productForStore(product.data() as Product, Boolean(uf) && uf === fiscalTo.data()?.uf);
      tx.set(productThere.ref, { ...copy, createdAt: now, updatedAt: now });
    }

    const move = (
      store: StoreTenant,
      moved: Pick<ProductVariant, 'id' | 'productId' | 'productName' | 'label'>,
      details: Pick<StockMovement, 'batchId' | 'batchCode' | 'movementType' | 'quantityDelta' | 'previousQty' | 'newQty' | 'reason'>,
    ) =>
      tx.set(inStore(store, `stockMovements/${makeServerId('mov')}`), {
        variantId: moved.id,
        productId: moved.productId,
        productName: moved.productName,
        variantLabel: moved.label,
        nfeKey: '',
        actorUid: actor.uid,
        actorName: actor.name,
        createdAt: now,
        ...details,
      });
    const taken = new Map(picked.allocations.map((part) => [part.batchId, part.deductedQty]));
    for (const lot of lots) {
      const saved = savedLots.find(({ id }) => id === lot.id);
      const rest = roundQty3(lot.quantity - (taken.get(lot.id) ?? 0));
      if (rest === saved?.quantity && lot.costPrice === saved.costPrice) continue;
      tx.update(inStore(source, `batches/${lot.id}`), { quantity: rest, costPrice: lot.costPrice, status: rest > 0 ? lot.status : 'esgotado', updatedAt: now });
    }
    let sourceBalance = variant.stockQty;
    let targetBalance = before;
    const parts = [
      ...picked.allocations.map(({ batchId, deductedQty }) => ({ lot: lots.find((lot) => lot.id === batchId), qty: deductedQty })),
      ...(picked.remainingUnallocated > 0 ? [{ lot: undefined, qty: picked.remainingUnallocated }] : []),
    ];
    for (const { lot, qty } of parts) {
      // O saldo sem lote também chega como lote, para a filial não o avaliar pelo custo dela.
      const batchId = makeServerId('lot');
      const batchCode = lot?.batchCode || 'TRANSFERENCIA';
      const { id: _id, ...origin } = lot ?? { id: '', supplierName: '', nfeNumber: '', expiresAt: NO_EXPIRY_DATE, costPrice: Number(variant.costPrice) || 0 };
      tx.set(inStore(target, `batches/${batchId}`), {
        ...origin,
        batchCode,
        variantId: to.id,
        productId: there.productId,
        productName: there.productName,
        variantLabel: there.label,
        quantity: qty,
        initialQty: qty,
        status: 'ativo',
        createdAt: now,
        updatedAt: now,
      });
      const sourceNext = roundQty3(sourceBalance - qty);
      const targetNext = roundQty3(targetBalance + qty);
      move(source, { ...variant, id: from.id }, {
        batchId: lot?.id ?? '',
        batchCode: lot?.batchCode ?? '',
        movementType: 'transferencia_saida',
        quantityDelta: -qty,
        previousQty: sourceBalance,
        newQty: sourceNext,
        reason: `Transferência para ${target.name}`,
      });
      move(target, { ...there, id: to.id }, {
        batchId,
        batchCode,
        movementType: 'transferencia_entrada',
        quantityDelta: qty,
        previousQty: targetBalance,
        newQty: targetNext,
        reason: `Transferência recebida de ${source.name}`,
      });
      sourceBalance = sourceNext;
      targetBalance = targetNext;
    }

    const record: StockTransfer = {
      id: transferId,
      organizationId,
      sourceStoreId: source.id,
      sourceStoreName: source.name,
      targetStoreId: target.id,
      targetStoreName: target.name,
      variantId,
      productName: variant.productName,
      variantLabel: variant.label,
      batchCode: picked.allocations.map((part) => part.batchCode).join(', ').slice(0, 120),
      quantity,
      status: 'completed',
      actorUid: actor.uid,
      actorName: actor.name,
      createdAtIso: new Date().toISOString(),
    };
    tx.set(recordRef, record);
  });
  return transferId;
}
