/** Categorias da loja no servidor: as que toda loja nova recebe e a de um produto que chega por nota. */
import { FieldValue, type Firestore, type Transaction } from 'firebase-admin/firestore';
import { INITIAL_CATEGORIES, initialCategoryFor } from '../src/lib/initialCategories.ts';
import type { CatalogCategory, TaxGroupKey } from '../src/types/domain.ts';

type StoredCategory = Omit<CatalogCategory, 'createdAt' | 'updatedAt'>;

export const categoriesRef = (db: Firestore, storeId: string) => db.collection(`stores/${storeId}/catalogCategories`);

export const toCategories = (docs: FirebaseFirestore.QueryDocumentSnapshot[]): StoredCategory[] =>
  docs.map((d) => ({ ...(d.data() as StoredCategory), id: d.id }));

/** Sem categoria, a loja não consegue cadastrar produto. A filial começa com as da loja que a criou. */
export function writeCategories(db: Firestore, tx: Transaction, storeId: string, categories: StoredCategory[] = []): void {
  const stamps = { createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() };
  for (const { id, ...category } of categories.length > 0 ? categories : INITIAL_CATEGORIES) {
    tx.set(categoriesRef(db, storeId).doc(id), { ...category, ...stamps });
  }
}

/** Categoria do produto novo de uma nota: a do ramo dele, se a loja a tem, ou a primeira da lista. */
export function categoryForPurchase(categories: StoredCategory[], ncm: string, group: TaxGroupKey): Pick<CatalogCategory, 'id' | 'name'> {
  const id = initialCategoryFor(ncm, group);
  const listed = categories.length > 0 ? categories : INITIAL_CATEGORIES;
  return listed.find((c) => c.id === id) ?? listed.reduce((first, c) => (c.sortOrder < first.sortOrder ? c : first));
}
