/** O que cada loja tem à venda, já sem custo, margem e dados fiscais. A loja virtual mostra tudo, não só uma página. */
import { Timestamp } from 'firebase-admin/firestore';
import { createIncrementalLists } from '../src/lib/incrementalList.ts';
import { onlineStock } from '../src/lib/orderDomain.ts';
import { toPublicProduct, toPublicVariant } from '../src/lib/storeLink.ts';
import { todayIsoDate } from '../src/lib/utils.ts';
import type { Product, ProductBatch, ProductVariant } from '../src/types/domain.ts';
import { adminDb } from './firebaseAdmin.ts';

/** Cada loja usa três listas (250 lojas × 3). Além deste número, a loja que ninguém visita há mais tempo é lida de novo. */
const MAX_LISTS = 750;

type Lot = Pick<ProductBatch, 'id' | 'variantId' | 'quantity' | 'expiresAt' | 'status'>;

const createLists = <T extends object>(firstRead: [string, '==' | '>', unknown], keep: (item: T) => T | null) =>
  createIncrementalLists<T>(async (path, sinceMs) => {
    const collection = adminDb.collection(path);
    const query = sinceMs > 0 ? collection.where('updatedAt', '>', Timestamp.fromMillis(sinceMs)) : collection.where(...firstRead);
    const { docs } = await query.get();
    return {
      isFromServer: true,
      docs: docs.map((d) => {
        const item = { ...(d.data() as T), id: d.id };
        return { id: d.id, updatedAtMs: d.updateTime.toMillis(), item: keep(item) };
      }),
    };
  }, MAX_LISTS / 3);

const products = createLists<Product>(['active', '==', true], (item) => (item.active ? toPublicProduct(item) : null));
const variants = createLists<ProductVariant>(['active', '==', true], (item) => (item.active ? toPublicVariant(item) : null));
// Ficam só no servidor, para o site não anunciar o que está vencido.
const lots = createLists<Lot>(['quantity', '>', 0], ({ id, variantId, quantity, expiresAt, status }) =>
  quantity > 0 ? { id, variantId, quantity, expiresAt, status } : null,
);

export async function readPublicCatalogLists(storeId: string): Promise<{ products: Product[]; variants: ProductVariant[] }> {
  const [allProducts, allVariants, allLots] = await Promise.all([
    products.load(`stores/${storeId}/products`),
    variants.load(`stores/${storeId}/productVariants`),
    lots.load(`stores/${storeId}/batches`),
  ]);
  const today = todayIsoDate();
  const lotsByVariant = Map.groupBy(allLots, (lot) => lot.variantId);
  return {
    products: allProducts,
    variants: allVariants.map((variant) => ({ ...variant, stockQty: onlineStock(variant, lotsByVariant.get(variant.id) ?? [], today) })),
  };
}
