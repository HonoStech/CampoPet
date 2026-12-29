/**
 * Listas que as telas da equipe usam inteiras. Com uma página só, o produto que ficava fora dela não aparecia no
 * catálogo, no estoque nem no caixa, e os totais do financeiro e o relatório de controlados saíam incompletos.
 */
import { collection, getCountFromServer, query, Timestamp, where, type DocumentData } from 'firebase/firestore';
import { db } from './firebase.ts';
import { createIncrementalLists } from './incrementalList.ts';
import { trackedGetDocs } from './queryMetrics.ts';

export type StoreList = 'products' | 'productVariants' | 'batches' | 'customers' | 'financialEntries' | 'controlledDispensing';

const lists = createIncrementalLists<DocumentData>(async (path, sinceMs) => {
  // Lote sem saldo só interessa ao histórico.
  const isBatches = path.endsWith('/batches');
  // O registro de controlado nunca muda depois de gravado e só tem a data em que foi feito.
  const changeField = path.endsWith('/controlledDispensing') ? 'createdAt' : 'updatedAt';
  const changed = where(changeField, '>', Timestamp.fromMillis(sinceMs));
  // A conta a receber sai da lista quando a venda no crediário é desfeita. As outras listas nunca perdem documentos.
  const total =
    sinceMs > 0 && path.endsWith('/financialEntries')
      ? getCountFromServer(collection(db, path)).then(
          (counted) => counted.data().count,
          () => undefined,
        )
      : undefined;
  const filters = sinceMs > 0 ? [changed] : isBatches ? [where('quantity', '>', 0)] : [];
  const snap = await trackedGetDocs(query(collection(db, path), ...filters), {
    module: 'storeLists',
    logicalPath: path.replace(/^stores\/[^/]+/, 'stores/{storeId}'),
  });
  return {
    isFromServer: !snap.metadata.fromCache,
    total: await total,
    docs: snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        updatedAtMs: (data[changeField] as Timestamp | null | undefined)?.toMillis?.() ?? 0,
        item: isBatches && !(Number(data.quantity) > 0) ? null : { ...data, id: d.id },
      };
    }),
  };
}, 20);

export const readStoreList = <T>(storeId: string, list: StoreList) => lists.load(`stores/${storeId}/${list}`) as Promise<T[]>;

/** Ao sair da conta. */
export const clearStoreLists = () => lists.clear();
