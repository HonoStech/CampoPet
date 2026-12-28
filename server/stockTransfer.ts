/** Transferência de saldo entre lojas da mesma empresa. Não leva lote nem validade e não emite nota. */
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { roundQty3 } from '../src/lib/fefoEngine.ts';
import { OrderValidationError } from '../src/lib/orderDomain.ts';
import { formatQty } from '../src/lib/utils.ts';
import type { Product, ProductVariant, StockMovement, StockTransfer, StoreTenant } from '../src/types/domain.ts';
import { makeServerId } from './serverIds.ts';

export interface StockTransferInput {
  organizationId: string;
  source: StoreTenant;
  target: StoreTenant;
  variantId: string;
  quantity: number;
  actor: { uid: string; name: string };
}

/** O cadastro vai junto na primeira vez. O ajuste de imposto e o ICMS-ST já pago só valem no mesmo estado. */
function productForStore(product: Product, isSameState: boolean): Product {
  if (isSameState) return product;
  const { taxChoice: _choice, stPaid: _stPaid, stPaidFrom: _stPaidFrom, ...rest } = product;
  return rest;
}

export async function transferStock(db: Firestore, { organizationId, source, target, variantId, quantity, actor }: StockTransferInput): Promise<string> {
  if (target.status === 'suspended') {
    throw new OrderValidationError('TARGET_STORE_SUSPENDED', `A loja ${target.name} está suspensa e não recebe estoque.`, 409);
  }
  const transferId = makeServerId('trf');
  await db.runTransaction(async (tx) => {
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
    const sameBarcode =
      !sameId.exists && variant.barcode
        ? (await tx.get(db.collection(`stores/${target.id}/productVariants`).where('barcode', '==', variant.barcode).limit(1))).docs[0]
        : undefined;
    const to = sameBarcode ?? sameId;
    const there = to.exists ? (to.data() as ProductVariant) : variant;
    const productPath = `products/${there.productId}`;
    const [product, productThere] = await tx.getAll(inStore(source, productPath), inStore(target, productPath));

    if (!variant.isBulk && !Number.isInteger(quantity)) {
      throw new OrderValidationError('INVALID_QUANTITY', `${variant.productName} (${variant.label}) sai por unidade inteira.`, 400);
    }
    const available = roundQty3(variant.stockQty - (variant.reservedQty || 0));
    if (quantity > available) {
      throw new OrderValidationError('INSUFFICIENT_STOCK', `Saldo insuficiente de ${variant.productName} (${variant.label}): há ${formatQty(available)} na loja de origem.`, 409);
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
      details: Pick<StockMovement, 'movementType' | 'quantityDelta' | 'previousQty' | 'newQty' | 'reason'>,
    ) =>
      tx.set(inStore(store, `stockMovements/${makeServerId('mov')}`), {
        variantId: moved.id,
        productId: moved.productId,
        productName: moved.productName,
        variantLabel: moved.label,
        batchId: '',
        batchCode: '',
        nfeKey: '',
        actorUid: actor.uid,
        actorName: actor.name,
        createdAt: now,
        ...details,
      });
    move(source, { ...variant, id: from.id }, {
      movementType: 'transferencia_saida',
      quantityDelta: -quantity,
      previousQty: variant.stockQty,
      newQty: left,
      reason: `Transferência para ${target.name}`,
    });
    move(target, { ...there, id: to.id }, {
      movementType: 'transferencia_entrada',
      quantityDelta: quantity,
      previousQty: before,
      newQty: after,
      reason: `Transferência recebida de ${source.name}`,
    });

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
      batchCode: '',
      quantity,
      status: 'completed',
      actorUid: actor.uid,
      actorName: actor.name,
      createdAtIso: new Date().toISOString(),
    };
    tx.set(db.doc(`organizations/${organizationId}/stockTransfers/${transferId}`), record);
  });
  return transferId;
}
