import { useCallback, useRef, useState } from 'react';
import { collection, limit, orderBy, query, startAfter, type QueryDocumentSnapshot } from 'firebase/firestore';
import { classifyError } from '../lib/errorHandling.ts';
import { db } from '../lib/firebase.ts';
import { readPage } from '../lib/pagedList.ts';
import { trackedGetDocs } from '../lib/queryMetrics.ts';
import type { StoreInvite, StoreTenant, UserProfile } from '../types/domain.ts';

const LISTS = {
  stores: { path: 'stores', order: 'name', size: 50 },
  invites: { path: 'storeInvites', order: 'email', size: 100 },
  users: { path: 'users', order: 'displayName', size: 100 },
} as const;

export type PlatformList = keyof typeof LISTS;
type Pages = Record<PlatformList, { items: QueryDocumentSnapshot[]; hasMore: boolean }>;

const EMPTY: Pages = {
  stores: { items: [], hasMore: false },
  invites: { items: [], hasMore: false },
  users: { items: [], hasMore: false },
};

const readList = (list: PlatformList, size: number, after?: QueryDocumentSnapshot) => {
  const { path, order } = LISTS[list];
  return readPage<QueryDocumentSnapshot>(
    async (max, last) =>
      (
        await trackedGetDocs(query(collection(db, path), orderBy(order), ...(last ? [startAfter(last)] : []), limit(max)), {
          module: 'superAdmin',
          logicalPath: path,
        })
      ).docs,
    size,
    after,
  );
};

const itemsOf = <T,>(docs: QueryDocumentSnapshot[]) => docs.map((d) => ({ id: d.id, ...d.data() }) as T);

/** Lojas, convites e pessoas do painel do administrador geral. Uma falha vira aviso e não apaga o que já está na tela. */
export function usePlatformLists() {
  const [pages, setPages] = useState(EMPTY);
  const shown = useRef(EMPTY);
  const [isLoading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState<PlatformList | null>(null);
  const [error, setError] = useState<string | null>(null);

  const show = (next: Pages) => {
    shown.current = next;
    setPages(next);
  };

  /** Lê de novo tudo o que já estava aberto. Com `isUpdate`, a tela não fecha enquanto isso. */
  const reload = useCallback(async ({ isUpdate = false } = {}) => {
    if (!isUpdate) setLoading(true);
    setError(null);
    try {
      const read = (list: PlatformList) => readList(list, Math.max(LISTS[list].size, shown.current[list].items.length));
      const [stores, invites, users] = await Promise.all([read('stores'), read('invites'), read('users')]);
      show({ stores, invites, users });
    } catch (err) {
      setError(classifyError(err).userMessage);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadMore = useCallback(async (list: PlatformList) => {
    setLoadingMore(list);
    setError(null);
    const before = shown.current[list].items;
    try {
      const page = await readList(list, LISTS[list].size, before.at(-1));
      // Se a lista foi relida enquanto isso, esta parte já não encaixa no fim dela.
      if (shown.current[list].items === before) {
        show({ ...shown.current, [list]: { items: [...before, ...page.items], hasMore: page.hasMore } });
      }
    } catch (err) {
      setError(classifyError(err).userMessage);
    } finally {
      setLoadingMore(null);
    }
  }, []);

  return {
    stores: itemsOf<StoreTenant>(pages.stores.items),
    invites: itemsOf<StoreInvite>(pages.invites.items),
    users: itemsOf<UserProfile>(pages.users.items),
    hasMore: { stores: pages.stores.hasMore, invites: pages.invites.hasMore, users: pages.users.hasMore },
    isLoading,
    loadingMore,
    error,
    reload,
    loadMore,
  };
}
