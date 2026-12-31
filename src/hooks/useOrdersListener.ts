import { useCallback, useEffect, useRef, useState } from 'react';
import {
  collection,
  limit,
  orderBy,
  query,
  where,
} from 'firebase/firestore';
import { classifyError } from '../lib/errorHandling.ts';
import { db, handleFirestoreError, OperationType } from '../lib/firebase.ts';
import { findArrivedOrders } from '../lib/orderWindow.ts';
import { trackedOnSnapshot } from '../lib/queryMetrics.ts';
import { sortNewestOrders } from '../lib/utils.ts';
import { DEMO_STORE_ID, type StoreOrder } from '../types/domain.ts';

interface UseOrdersListenerOptions {
  authReady: boolean;
  firebaseUid: string | null;
  activeStoreId: string;
  /** Quem não vende não recebe os pedidos: as regras do banco recusam a leitura. */
  canSell: boolean;
  isDemoReadonly: boolean;
  demoMode: 'none' | 'presenter' | 'readonly_preview' | 'customer_demo';
  currentStoreId: string | null;
  currentStoreStatus: string | null;
  setCustomerOrders: React.Dispatch<React.SetStateAction<StoreOrder[]>>;
  onActionError: (msg: string) => void;
}

const PAGE = 25;

export function useOrdersListener({
  authReady,
  firebaseUid,
  activeStoreId,
  canSell,
  isDemoReadonly,
  demoMode,
  currentStoreId,
  currentStoreStatus,
  setCustomerOrders,
  onActionError,
}: UseOrdersListenerOptions) {
  const [storeOrders, setStoreOrders] = useState<StoreOrder[]>([]);
  const [hasMoreOrders, setHasMoreOrders] = useState(false);
  const [loadingMoreOrders, setLoadingMoreOrders] = useState(false);
  const [orderPopupQueue, setOrderPopupQueue] = useState<StoreOrder[]>([]);

  // A lista inteira é acompanhada ao vivo: "Carregar mais" só aumenta o tamanho dela. Outra loja volta ao começo.
  const [orderWindow, setOrderWindow] = useState({ storeId: '', size: PAGE });
  const windowSize = orderWindow.storeId === activeStoreId ? orderWindow.size : PAGE;
  const seenOrderIdsRef = useRef<Set<string>>(new Set());
  const dismissedPopupIdsRef = useRef<Set<string>>(new Set());
  const ordersInitialLoadedRef = useRef(false);
  const onActionErrorRef = useRef(onActionError);
  onActionErrorRef.current = onActionError;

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
    setStoreOrders([]);
    setHasMoreOrders(false);
    setLoadingMoreOrders(false);
  }, [authReady, firebaseUid, activeStoreId, canSell, isDemoReadonly, demoMode, currentStoreId, currentStoreStatus]);

  useEffect(() => {
    if (
      !authReady ||
      !firebaseUid ||
      !activeStoreId ||
      !canSell ||
      demoMode === 'customer_demo' ||
      !currentStoreId ||
      currentStoreStatus === 'suspended'
    ) {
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
          limit(windowSize),
        );

    const unsubscribe = trackedOnSnapshot(
      ordersQuery,
      {
        module: 'ordersListener',
        logicalPath: 'stores/{storeId}/orders',
      },
      (snapshot) => {
        const newestFirst = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }) as StoreOrder);
        const list = sortNewestOrders(newestFirst);
        setStoreOrders(list);
        setLoadingMoreOrders(false);
        if (!isDemoReadonly) {
          setHasMoreOrders(snapshot.docs.length === windowSize);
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

        if (isDemoReadonly) return;
        const arrived = findArrivedOrders(newestFirst, seenOrderIdsRef.current);
        for (const order of newestFirst) seenOrderIdsRef.current.add(order.id);
        for (const order of arrived) {
          if (order.status !== 'aguardando_pagamento' || dismissedPopupIdsRef.current.has(order.id)) continue;
          setOrderPopupQueue((prev) => (prev.some((p) => p.id === order.id) ? prev : [order, ...prev]));
        }
      },
      (err) => {
        setLoadingMoreOrders(false);
        onActionErrorRef.current(`Os pedidos pararam de atualizar. ${classifyError(err).userMessage} Depois recarregue a página.`);
        handleFirestoreError(err, OperationType.LIST, ordersPath);
      },
    );

    return unsubscribe;
  }, [
    authReady,
    firebaseUid,
    activeStoreId,
    canSell,
    isDemoReadonly,
    demoMode,
    currentStoreId,
    currentStoreStatus,
    windowSize,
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
          return sortNewestOrders(map.values());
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

  const handleLoadMoreOrders = useCallback(() => {
    if (!activeStoreId || isDemoReadonly) return;
    setLoadingMoreOrders(true);
    setOrderWindow({ storeId: activeStoreId, size: windowSize + PAGE });
  }, [activeStoreId, isDemoReadonly, windowSize]);

  return {
    storeOrders,
    hasMoreOrders,
    loadingMoreOrders,
    orderPopupQueue,
    setOrderPopupQueue,
    dismissOrderPopup,
    handleLoadMoreOrders,
  };
}
