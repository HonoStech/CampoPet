import { useCallback, useEffect, useRef, useState } from 'react';
import {
  collection,
  limit,
  orderBy,
  query,
  startAfter,
  where,
  type QueryDocumentSnapshot,
} from 'firebase/firestore';
import { classifyError } from '../lib/errorHandling.ts';
import { db, handleFirestoreError, OperationType } from '../lib/firebase.ts';
import { trackedGetDocs, trackedOnSnapshot } from '../lib/queryMetrics.ts';
import { DEMO_STORE_ID, type StoreOrder } from '../types/domain.ts';

interface UseOrdersListenerOptions {
  authReady: boolean;
  firebaseUid: string | null;
  activeStoreId: string;
  isStoreStaff: boolean;
  isDemoReadonly: boolean;
  demoMode: 'none' | 'presenter' | 'readonly_preview' | 'customer_demo';
  currentStoreId: string | null;
  currentStoreStatus: string | null;
  setCustomerOrders: React.Dispatch<React.SetStateAction<StoreOrder[]>>;
  onActionError: (msg: string) => void;
}

export function useOrdersListener({
  authReady,
  firebaseUid,
  activeStoreId,
  isStoreStaff,
  isDemoReadonly,
  demoMode,
  currentStoreId,
  currentStoreStatus,
  setCustomerOrders,
  onActionError,
}: UseOrdersListenerOptions) {
  const [storeOrders, setStoreOrders] = useState<StoreOrder[]>([]);
  const [extraStoreOrders, setExtraStoreOrders] = useState<StoreOrder[]>([]);
  const [hasMoreOrders, setHasMoreOrders] = useState(false);
  const [loadingMoreOrders, setLoadingMoreOrders] = useState(false);
  const [orderPopupQueue, setOrderPopupQueue] = useState<StoreOrder[]>([]);

  const lastOrderDocRef = useRef<QueryDocumentSnapshot | null>(null);
  const seenOrderIdsRef = useRef<Set<string>>(new Set());
  const dismissedPopupIdsRef = useRef<Set<string>>(new Set());
  const ordersInitialLoadedRef = useRef(false);

  const clearOrdersState = useCallback(() => {
    seenOrderIdsRef.current.clear();
    dismissedPopupIdsRef.current.clear();
    ordersInitialLoadedRef.current = false;
    lastOrderDocRef.current = null;
    setStoreOrders([]);
    setExtraStoreOrders([]);
    setCustomerOrders([]);
    setHasMoreOrders(false);
    setOrderPopupQueue([]);
  }, [setCustomerOrders]);

  const dismissOrderPopup = useCallback((orderId: string) => {
    dismissedPopupIdsRef.current.add(orderId);
    setOrderPopupQueue((prev) => prev.filter((item) => item.id !== orderId));
  }, []);

  // Real-time orders listener for store staff (depends strictly on primitive store id/status
  // so setCurrentStore returning a new object never tears down and re-reads 25 orders).
  useEffect(() => {
    seenOrderIdsRef.current.clear();
    ordersInitialLoadedRef.current = false;
    setOrderPopupQueue([]);
    setExtraStoreOrders([]);
    setHasMoreOrders(false);
    lastOrderDocRef.current = null;

    if (
      !authReady ||
      !firebaseUid ||
      !activeStoreId ||
      !isStoreStaff ||
      demoMode === 'customer_demo' ||
      !currentStoreId ||
      currentStoreStatus === 'suspended'
    ) {
      setStoreOrders([]);
      return;
    }

    const ordersPath = `stores/${activeStoreId}/orders`;
    const ordersQuery = isDemoReadonly
      ? query(
          collection(db, 'stores', activeStoreId, 'orders'),
          where('isDemoShowcase', '==', true),
          limit(15),
        )
      : query(
          collection(db, 'stores', activeStoreId, 'orders'),
          orderBy('createdAt', 'desc'),
          limit(25),
        );

    const unsubscribe = trackedOnSnapshot(
      ordersQuery,
      {
        module: 'ordersListener',
        logicalPath: 'stores/{storeId}/orders',
      },
      (snapshot) => {
        const list = snapshot.docs
          .map((d) => ({ id: d.id, ...d.data() }) as StoreOrder)
          .sort(
            (a, b) =>
              b.orderDate.localeCompare(a.orderDate) ||
              b.orderNumber.localeCompare(a.orderNumber),
          );
        setStoreOrders(list);
        lastOrderDocRef.current = snapshot.docs[snapshot.docs.length - 1] || null;
        if (!isDemoReadonly) {
          setHasMoreOrders(snapshot.docs.length === 25);
        }

        if (!ordersInitialLoadedRef.current) {
          for (const item of list) {
            seenOrderIdsRef.current.add(item.id);
          }
          ordersInitialLoadedRef.current = true;
          if (!isDemoReadonly) {
            const unacknowledgedNew = list.filter(
              (o) =>
                !o.isDemoShowcase &&
                o.status === 'aguardando_pagamento' &&
                !dismissedPopupIdsRef.current.has(o.id),
            );
            if (unacknowledgedNew.length > 0) {
              setOrderPopupQueue(unacknowledgedNew.slice(0, 3));
            }
          }
          return;
        }

        if (!isDemoReadonly) {
          for (const change of snapshot.docChanges()) {
            if (
              change.type === 'added' &&
              !seenOrderIdsRef.current.has(change.doc.id)
            ) {
              seenOrderIdsRef.current.add(change.doc.id);
              const incomingOrder = {
                id: change.doc.id,
                ...change.doc.data(),
              } as StoreOrder;
              if (
                incomingOrder.status === 'aguardando_pagamento' &&
                !dismissedPopupIdsRef.current.has(incomingOrder.id)
              ) {
                setOrderPopupQueue((prev) =>
                  prev.some((p) => p.id === incomingOrder.id)
                    ? prev
                    : [incomingOrder, ...prev],
                );
              }
            }
          }
        }
      },
      (err) => {
        handleFirestoreError(err, OperationType.LIST, ordersPath);
      },
    );

    return unsubscribe;
  }, [
    authReady,
    firebaseUid,
    activeStoreId,
    isStoreStaff,
    isDemoReadonly,
    demoMode,
    currentStoreId,
    currentStoreStatus,
  ]);

  // Real-time orders listener for customer demo mode (scoped strictly to current uid)
  useEffect(() => {
    if (!authReady || !firebaseUid || demoMode !== 'customer_demo') return;
    const ownOrdersQuery = query(
      collection(db, 'stores', DEMO_STORE_ID, 'orders'),
      where('customerUid', '==', firebaseUid),
      limit(20),
    );
    const unsubscribe = trackedOnSnapshot(
      ownOrdersQuery,
      {
        module: 'customerOrdersListener',
        logicalPath: 'stores/{storeId}/orders',
      },
      (snapshot) => {
        const ownOrders = snapshot.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as StoreOrder,
        );
        setCustomerOrders((prev) => {
          const map = new Map<string, StoreOrder>();
          for (const item of prev) {
            if (item.isDemoShowcase) {
              map.set(item.id, item);
            }
          }
          for (const item of ownOrders) {
            map.set(item.id, item);
          }
          return Array.from(map.values()).sort(
            (a, b) =>
              b.orderDate.localeCompare(a.orderDate) ||
              b.orderNumber.localeCompare(a.orderNumber),
          );
        });
      },
      (err) => {
        handleFirestoreError(
          err,
          OperationType.LIST,
          `stores/${DEMO_STORE_ID}/orders`,
        );
      },
    );
    return unsubscribe;
  }, [authReady, firebaseUid, demoMode]);

  const handleLoadMoreOrders = useCallback(async () => {
    if (!activeStoreId || !lastOrderDocRef.current || isDemoReadonly) return;
    setLoadingMoreOrders(true);
    try {
      const nextSnap = await trackedGetDocs(
        query(
          collection(db, 'stores', activeStoreId, 'orders'),
          orderBy('createdAt', 'desc'),
          startAfter(lastOrderDocRef.current),
          limit(25),
        ),
        {
          module: 'ordersPagination',
          logicalPath: 'stores/{storeId}/orders',
        },
      );
      const more = nextSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as StoreOrder);
      setExtraStoreOrders((prev) => {
        const map = new Map(prev.map((o) => [o.id, o]));
        for (const o of more) map.set(o.id, o);
        return Array.from(map.values());
      });
      lastOrderDocRef.current = nextSnap.docs[nextSnap.docs.length - 1] || null;
      setHasMoreOrders(nextSnap.docs.length === 25);
    } catch (err) {
      const classified = classifyError(err);
      onActionError(classified.userMessage);
    } finally {
      setLoadingMoreOrders(false);
    }
  }, [activeStoreId, isDemoReadonly, onActionError]);

  return {
    storeOrders,
    extraStoreOrders,
    hasMoreOrders,
    loadingMoreOrders,
    orderPopupQueue,
    setOrderPopupQueue,
    dismissOrderPopup,
    handleLoadMoreOrders,
    clearOrdersState,
  };
}
