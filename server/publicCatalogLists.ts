/** O que cada loja tem à venda, já sem custo, margem e dados fiscais. A loja virtual mostra tudo, não só uma página. */
import { Timestamp } from 'firebase-admin/firestore';
import { createIncrementalLists } from '../src/lib/incrementalList.ts';
import { toPublicProduct, toPublicVariant } from '../src/lib/storeLink.ts';
import type { Product, ProductVariant } from '../src/types/domain.ts';
import { adminDb } from './firebaseAdmin.ts';

/** Cada loja usa duas listas. Além deste número, a loja que ninguém visita há mais tempo é lida de novo. */
const MAX_LISTS = 100;

const createLists = <T extends { active: boolean }>(toPublic: (item: T) => T) =>
  createIncrementalLists<T>(async (path, sinceMs) => {
    const collection = adminDb.collection(path);
    const query = sinceMs > 0 ? collection.where('updatedAt', '>', Timestamp.fromMillis(sinceMs)) : collection.where('active', '==', true);
    const { docs } = await query.get();
    return {
      isFromServer: true,
      docs: docs.map((d) => {
        const item = { ...(d.data() as T), id: d.id };
        return { id: d.id, updatedAtMs: d.updateTime.toMillis(), item: item.active ? toPublic(item) : null };
      }),
    };
  }, MAX_LISTS / 2);

const products = createLists<Product>(toPublicProduct);
const variants = createLists<ProductVariant>(toPublicVariant);

export async function readPublicCatalogLists(storeId: string): Promise<{ products: Product[]; variants: ProductVariant[] }> {
  const [allProducts, allVariants] = await Promise.all([
    products.load(`stores/${storeId}/products`),
    variants.load(`stores/${storeId}/productVariants`),
  ]);
  return { products: allProducts, variants: allVariants };
}
