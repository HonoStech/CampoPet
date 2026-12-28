import { useCallback, useRef, useState } from 'react';
import {
  collection,
  doc,
  limit,
  orderBy,
  query,
  startAfter,
  where,
  type QueryDocumentSnapshot,
} from 'firebase/firestore';
import type { AdminSection } from '../components/DashboardHome.tsx';
import {
  getOrLoadStoreCatalog,
  invalidateStoreCatalogCache,
} from '../lib/catalogCache.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { db, handleFirestoreError, OperationType } from '../lib/firebase.ts';
import { saveOfflineStoreSnapshot } from '../lib/offlineDb.ts';
import { resolveOfflineWorkspaceFallback } from '../lib/offlineWorkspaceFallback.ts';
import {
  recordCacheHit,
  trackedGetDoc,
  trackedGetDocs,
} from '../lib/queryMetrics.ts';
import type {
  AuditLog,
  CatalogCategory,
  ControlledDispensing,
  Customer,
  CustomerAnimal,
  FinancialEntry,
  FiscalDocument,
  Product,
  ProductBatch,
  ProductVariant,
  RecurringSubscription,
  RegisterSession,
  StockMovement,
  StockTransfer,
  StoreInvite,
  StoreMainSettings,
  StoreOrder,
  StoreTenant,
  UserProfile,
  UserRole,
} from '../types/domain.ts';

interface UseStoreCatalogLoaderOptions {
  demoMode: 'none' | 'presenter' | 'readonly_preview' | 'customer_demo';
  activeStoreId: string;
  orgIdFallback: string;
  refreshOrgBilling: (storeId: string) => Promise<void>;
  setCustomerOrders: React.Dispatch<React.SetStateAction<StoreOrder[]>>;
  onActionError: (msg: string) => void;
}

const CATALOG_PAGE_SIZE = 24;
const VARIANT_IN_CHUNK_SIZE = 10;

export function useStoreCatalogLoader({
  demoMode,
  activeStoreId,
  orgIdFallback,
  refreshOrgBilling,
  setCustomerOrders,
  onActionError,
}: UseStoreCatalogLoaderOptions) {
  const [loadingData, setLoadingData] = useState(false);
  const [needsSeed, setNeedsSeed] = useState(false);

  const [currentStore, setCurrentStore] = useState<StoreTenant | null>(null);
  const [mainSettings, setMainSettings] = useState<StoreMainSettings | null>(null);
  const [categories, setCategories] = useState<CatalogCategory[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [variants, setVariants] = useState<ProductVariant[]>([]);
  const [batches, setBatches] = useState<ProductBatch[]>([]);
  const [movements, setMovements] = useState<StockMovement[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [controlledRecords, setControlledRecords] = useState<ControlledDispensing[]>([]);
  const [usersList, setUsersList] = useState<UserProfile[]>([]);
  const [storeInvites, setStoreInvites] = useState<StoreInvite[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);

  const [customerSubscriptions, setCustomerSubscriptions] = useState<RecurringSubscription[]>([]);
  const [demoAnimals, setDemoAnimals] = useState<CustomerAnimal[]>([]);

  const [registerSessions, setRegisterSessions] = useState<RegisterSession[]>([]);
  const [fiscalDocuments, setFiscalDocuments] = useState<FiscalDocument[]>([]);
  const [financialEntries, setFinancialEntries] = useState<FinancialEntry[]>([]);
  const [stockTransfers, setStockTransfers] = useState<StockTransfer[]>([]);

  const [hasMoreCatalog, setHasMoreCatalog] = useState(false);
  const [loadingMoreCatalog, setLoadingMoreCatalog] = useState(false);
  /** Data da cópia deste aparelho que está na tela. Vazio quando os dados vieram do servidor. */
  const [offlineSnapshotAt, setOfflineSnapshotAt] = useState<string | null>(null);
  const lastProductDocRef = useRef<QueryDocumentSnapshot | null>(null);
  const loadedSectionsRef = useRef<Set<string>>(new Set());
  const activeContextKeyRef = useRef<string>('');

  const resetLoadedSections = useCallback(() => {
    loadedSectionsRef.current.clear();
  }, []);

  const clearWorkspaceState = useCallback(() => {
    loadedSectionsRef.current.clear();
    activeContextKeyRef.current = '';
    lastProductDocRef.current = null;
    invalidateStoreCatalogCache();
    setCurrentStore(null);
    setMainSettings(null);
    setCategories([]);
    setProducts([]);
    setVariants([]);
    setBatches([]);
    setMovements([]);
    setCustomers([]);
    setControlledRecords([]);
    setUsersList([]);
    setStoreInvites([]);
    setAuditLogs([]);
    setCustomerSubscriptions([]);
    setDemoAnimals([]);
    setRegisterSessions([]);
    setFiscalDocuments([]);
    setFinancialEntries([]);
    setStockTransfers([]);
    setHasMoreCatalog(false);
    setNeedsSeed(false);
    setOfflineSnapshotAt(null);
  }, []);

  const fetchCatalogBundleSingleFlight = useCallback(
    async (storeId: string, forceRefresh: boolean, moduleName: string) => {
      const result = await getOrLoadStoreCatalog(
        storeId,
        async () => {
          const [storeSnap, mainSnap, catSnap, prodSnap, varSnap] = await Promise.all([
            trackedGetDoc(doc(db, 'stores', storeId), {
              module: moduleName,
              logicalPath: 'stores/{storeId}',
            }),
            trackedGetDoc(doc(db, 'stores', storeId, 'settings', 'main'), {
              module: moduleName,
              logicalPath: 'stores/{storeId}/settings/main',
            }),
            trackedGetDocs(
              query(
                collection(db, 'stores', storeId, 'catalogCategories'),
                orderBy('sortOrder'),
                limit(20),
              ),
              {
                module: moduleName,
                logicalPath: 'stores/{storeId}/catalogCategories',
              },
            ),
            trackedGetDocs(
              query(
                collection(db, 'stores', storeId, 'products'),
                orderBy('name'),
                limit(CATALOG_PAGE_SIZE),
              ),
              {
                module: moduleName,
                logicalPath: 'stores/{storeId}/products',
              },
            ),
            trackedGetDocs(
              query(
                collection(db, 'stores', storeId, 'productVariants'),
                orderBy('productName'),
                limit(48),
              ),
              {
                module: moduleName,
                logicalPath: 'stores/{storeId}/productVariants',
              },
            ),
          ]);

          const resolvedStore = storeSnap.exists()
            ? ({ id: storeSnap.id, ...storeSnap.data() } as StoreTenant)
            : null;
          const resolvedMainSettings = mainSnap.exists()
            ? (mainSnap.data() as StoreMainSettings)
            : null;
          const resolvedCategories = catSnap.docs.map(
            (d) => ({ id: d.id, ...d.data() }) as CatalogCategory,
          );
          const resolvedProducts = prodSnap.docs.map(
            (d) => ({ id: d.id, ...d.data() }) as Product,
          );
          const resolvedVariants = varSnap.docs.map(
            (d) => ({ id: d.id, ...d.data() }) as ProductVariant,
          );

          lastProductDocRef.current = prodSnap.docs[prodSnap.docs.length - 1] || null;
          setHasMoreCatalog(prodSnap.docs.length === CATALOG_PAGE_SIZE);

          return {
            store: resolvedStore,
            mainSettings: resolvedMainSettings,
            categories: resolvedCategories,
            products: resolvedProducts,
            variants: resolvedVariants,
          };
        },
        { forceRefresh },
      );

      if (result.cacheHit || result.singleFlightJoined) {
        recordCacheHit(moduleName);
      }
      return result.entry;
    },
    [],
  );

  const loadCustomerDemoData = useCallback(
    async (storeId: string, uid: string, forceRefresh = false) => {
      if (!storeId || !uid) return;
      setLoadingData(true);
      try {
        const bundle = await fetchCatalogBundleSingleFlight(
          storeId,
          forceRefresh,
          'customerDemo',
        );

        const [animalSnap, showcaseOrdersSnap, showcaseSubsSnap, ownSubsSnap] =
          await Promise.all([
            trackedGetDocs(
              query(
                collection(
                  db,
                  'stores',
                  storeId,
                  'customers',
                  'cust_mariana_silva',
                  'animals',
                ),
                limit(5),
              ),
              {
                module: 'customerDemo',
                logicalPath: 'stores/{storeId}/customers/{id}/animals',
              },
            ),
            trackedGetDocs(
              query(
                collection(db, 'stores', storeId, 'orders'),
                where('isDemoShowcase', '==', true),
                limit(10),
              ),
              {
                module: 'customerDemo',
                logicalPath: 'stores/{storeId}/orders',
              },
            ),
            trackedGetDocs(
              query(
                collection(db, 'stores', storeId, 'subscriptions'),
                where('isDemoShowcase', '==', true),
                limit(10),
              ),
              {
                module: 'customerDemo',
                logicalPath: 'stores/{storeId}/subscriptions',
              },
            ),
            trackedGetDocs(
              query(
                collection(db, 'stores', storeId, 'subscriptions'),
                where('customerUid', '==', uid),
                limit(15),
              ),
              {
                module: 'customerDemo',
                logicalPath: 'stores/{storeId}/subscriptions',
              },
            ),
          ]);

        setCurrentStore(bundle.store);
        setMainSettings(bundle.mainSettings);
        setCategories(bundle.categories);
        setProducts(bundle.products);
        setVariants(bundle.variants);
        setDemoAnimals(
          animalSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as CustomerAnimal),
        );

        const showcaseOrders = showcaseOrdersSnap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as StoreOrder,
        );
        setCustomerOrders((prev) => {
          const orderMap = new Map<string, StoreOrder>();
          for (const item of showcaseOrders) orderMap.set(item.id, item);
          for (const item of prev) {
            if (!item.isDemoShowcase) orderMap.set(item.id, item);
          }
          return Array.from(orderMap.values()).sort(
            (a, b) =>
              b.orderDate.localeCompare(a.orderDate) ||
              b.orderNumber.localeCompare(a.orderNumber),
          );
        });

        const subMap = new Map<string, RecurringSubscription>();
        for (const d of [...showcaseSubsSnap.docs, ...ownSubsSnap.docs]) {
          subMap.set(d.id, { id: d.id, ...d.data() } as RecurringSubscription);
        }
        setCustomerSubscriptions(
          Array.from(subMap.values()).sort((a, b) =>
            a.nextDeliveryDate.localeCompare(b.nextDeliveryDate),
          ),
        );
      } catch (err) {
        handleFirestoreError(err, OperationType.LIST, `stores/${storeId}/customerDemo`);
      } finally {
        setLoadingData(false);
      }
    },
    [fetchCatalogBundleSingleFlight, setCustomerOrders],
  );

  const loadSectionOnDemand = useCallback(
    async (
      targetSection: AdminSection,
      storeId: string,
      role: UserRole,
      readOnlyPreview = false,
      force = false,
      orgIdHint?: string,
    ) => {
      if (!storeId) return;
      const cacheKey = `${storeId}:${targetSection}`;
      if (!force && loadedSectionsRef.current.has(cacheKey)) {
        recordCacheHit(`section_${targetSection}`);
        return;
      }

      try {
        if (targetSection === 'stock') {
          const movSnap = await trackedGetDocs(
            query(
              collection(db, 'stores', storeId, 'stockMovements'),
              orderBy('createdAt', 'desc'),
              limit(25),
            ),
            {
              module: 'stock',
              logicalPath: 'stores/{storeId}/stockMovements',
            },
          );
          setMovements(
            movSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as StockMovement),
          );
          loadedSectionsRef.current.add(cacheKey);
        } else if (targetSection === 'pdv') {
          const regSnap = await trackedGetDocs(
            query(
              collection(db, 'stores', storeId, 'registerSessions'),
              orderBy('openedAt', 'desc'),
              limit(15),
            ),
            {
              module: 'pdv',
              logicalPath: 'stores/{storeId}/registerSessions',
            },
          );
          setRegisterSessions(
            regSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as RegisterSession),
          );
          loadedSectionsRef.current.add(cacheKey);
        } else if (targetSection === 'fiscal') {
          const fiscSnap = await trackedGetDocs(
            query(
              collection(db, 'stores', storeId, 'fiscalDocuments'),
              orderBy('issuedAt', 'desc'),
              limit(30),
            ),
            {
              module: 'fiscal',
              logicalPath: 'stores/{storeId}/fiscalDocuments',
            },
          );
          setFiscalDocuments(
            fiscSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as FiscalDocument),
          );
          if (!readOnlyPreview) {
            void refreshOrgBilling(storeId);
          }
          loadedSectionsRef.current.add(cacheKey);
        } else if (targetSection === 'financial') {
          const finSnap = await trackedGetDocs(
            query(
              collection(db, 'stores', storeId, 'financialEntries'),
              orderBy('dueDate', 'desc'),
              limit(40),
            ),
            {
              module: 'financial',
              logicalPath: 'stores/{storeId}/financialEntries',
            },
          );
          setFinancialEntries(
            finSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as FinancialEntry),
          );
          loadedSectionsRef.current.add(cacheKey);
        } else if (targetSection === 'pro') {
          const effectiveOrgId = orgIdHint || orgIdFallback || '';
          if (effectiveOrgId) {
            const trSnap = await trackedGetDocs(
              query(
                collection(db, 'organizations', effectiveOrgId, 'stockTransfers'),
                orderBy('createdAtIso', 'desc'),
                limit(25),
              ),
              {
                module: 'pro',
                logicalPath: 'organizations/{orgId}/stockTransfers',
              },
            );
            setStockTransfers(
              trSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as StockTransfer),
            );
          }
          if (!readOnlyPreview) {
            void refreshOrgBilling(storeId);
          }
          loadedSectionsRef.current.add(cacheKey);
        } else if (targetSection === 'billing') {
          if (!readOnlyPreview) {
            await refreshOrgBilling(storeId);
          }
          loadedSectionsRef.current.add(cacheKey);
        } else if (targetSection === 'controlled') {
          const ctrlSnap = await trackedGetDocs(
            query(
              collection(db, 'stores', storeId, 'controlledDispensing'),
              orderBy('createdAt', 'desc'),
              limit(25),
            ),
            {
              module: 'controlled',
              logicalPath: 'stores/{storeId}/controlledDispensing',
            },
          );
          setControlledRecords(
            ctrlSnap.docs.map(
              (d) => ({ id: d.id, ...d.data() }) as ControlledDispensing,
            ),
          );
          loadedSectionsRef.current.add(cacheKey);
        } else if (targetSection === 'settings') {
          if (!readOnlyPreview && (role === 'admin' || role === 'manager')) {
            const usersSnap = await trackedGetDocs(
              query(
                collection(db, 'users'),
                where('storeId', '==', storeId),
                limit(30),
              ),
              {
                module: 'settings',
                logicalPath: 'users',
              },
            );
            setUsersList(
              usersSnap.docs
                .map((d) => ({ id: d.id, ...d.data() }) as UserProfile)
                .filter((u) => u.role !== 'super_admin')
                .sort((a, b) => a.displayName.localeCompare(b.displayName)),
            );
          } else {
            setUsersList([]);
          }

          if (!readOnlyPreview && role === 'admin') {
            const [auditSnap, invitesSnap] = await Promise.all([
              trackedGetDocs(
                query(
                  collection(db, 'stores', storeId, 'auditLogs'),
                  orderBy('createdAt', 'desc'),
                  limit(25),
                ),
                {
                  module: 'settings',
                  logicalPath: 'stores/{storeId}/auditLogs',
                },
              ),
              trackedGetDocs(
                query(
                  collection(db, 'storeInvites'),
                  where('storeId', '==', storeId),
                  limit(30),
                ),
                {
                  module: 'settings',
                  logicalPath: 'storeInvites',
                },
              ),
            ]);
            setAuditLogs(
              auditSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as AuditLog),
            );
            setStoreInvites(
              invitesSnap.docs
                .map((d) => ({ id: d.id, ...d.data() }) as StoreInvite)
                .sort((a, b) => a.email.localeCompare(b.email)),
            );
          } else {
            setAuditLogs([]);
            setStoreInvites([]);
          }
          loadedSectionsRef.current.add(cacheKey);
        }
      } catch (err) {
        handleFirestoreError(
          err,
          OperationType.LIST,
          `stores/${storeId}/${targetSection}`,
        );
      }
    },
    [orgIdFallback, refreshOrgBilling],
  );

  const loadStoreWorkspaceData = useCallback(
    async (
      storeId: string,
      role: UserRole,
      options?: {
        allowSuperAdminDemo?: boolean;
        readOnlyPreview?: boolean;
        forceRefresh?: boolean;
        initialSection?: AdminSection;
      },
    ) => {
      if (!storeId) return;
      if (role === 'customer' && !options?.readOnlyPreview) return;
      if (role === 'super_admin' && !options?.allowSuperAdminDemo) {
        return;
      }

      if (activeContextKeyRef.current !== storeId || options?.forceRefresh) {
        loadedSectionsRef.current.clear();
        activeContextKeyRef.current = storeId;
      }

      setLoadingData(true);
      try {
        const bundle = await fetchCatalogBundleSingleFlight(
          storeId,
          Boolean(options?.forceRefresh),
          'workspaceCore',
        );

        const storeData = bundle.store;
        if (!storeData) {
          setCurrentStore(null);
          return;
        }
        if (role === 'super_admin' && !storeData.isDemo) {
          setCurrentStore(null);
          return;
        }
        setCurrentStore(storeData);

        if (storeData.status === 'suspended') {
          return;
        }

        // Dynamic import keeps seedData (and its product images) out of the entry bundle.
        const { isDatabaseSeeded } = await import('../lib/seedData.ts');
        const seeded = bundle.categories.length > 0 ? true : await isDatabaseSeeded(storeId);
        setNeedsSeed(!seeded);

        const [batchSnap, custSnap] = await Promise.all([
          trackedGetDocs(
            query(
              collection(db, 'stores', storeId, 'batches'),
              orderBy('expiresAt'),
              limit(25),
            ),
            {
              module: 'workspaceCore',
              logicalPath: 'stores/{storeId}/batches',
            },
          ),
          trackedGetDocs(
            query(
              collection(db, 'stores', storeId, 'customers'),
              orderBy('name'),
              limit(25),
            ),
            {
              module: 'workspaceCore',
              logicalPath: 'stores/{storeId}/customers',
            },
          ),
        ]);

        const loadedBatches = batchSnap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as ProductBatch,
        );
        const loadedCusts = custSnap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as Customer,
        );

        setMainSettings(bundle.mainSettings);
        setCategories(bundle.categories);
        setProducts(bundle.products);
        setVariants(bundle.variants);
        setBatches(loadedBatches);
        setCustomers(loadedCusts);
        setOfflineSnapshotAt(null);

        void saveOfflineStoreSnapshot({
          storeId,
          products: bundle.products,
          variants: bundle.variants,
          batches: loadedBatches,
          customers: loadedCusts,
          updatedAtIso: new Date().toISOString(),
        });

        if (!options?.readOnlyPreview) {
          void refreshOrgBilling(storeId);
        }

        const target = options?.initialSection || 'dashboard';
        if (
          target === 'stock' ||
          target === 'controlled' ||
          target === 'settings' ||
          target === 'pdv' ||
          target === 'fiscal' ||
          target === 'financial' ||
          target === 'pro' ||
          target === 'billing'
        ) {
          await loadSectionOnDemand(
            target,
            storeId,
            role,
            Boolean(options?.readOnlyPreview),
            Boolean(options?.forceRefresh),
            storeData.organizationId,
          );
        }
      } catch (err) {
        // Só sem conexão a cópia do aparelho entra no lugar. Quem perdeu o acesso à loja não a vê.
        const offlineCopy = classifyError(err).category === 'network' ? await resolveOfflineWorkspaceFallback(storeId) : null;
        if (offlineCopy) {
          setProducts(offlineCopy.snapshot.products);
          setVariants(offlineCopy.snapshot.variants);
          setBatches(offlineCopy.snapshot.batches);
          setCustomers(offlineCopy.snapshot.customers);
          setOfflineSnapshotAt(offlineCopy.updatedAtIso);
          setCurrentStore((shown) =>
            shown?.id === storeId
              ? shown
              : ({ id: storeId, name: 'Loja (modo offline)', cityUf: '', status: 'active' } as StoreTenant),
          );
          return;
        }
        // A loja suspensa não deixa ler os dados dela. O plano vem do servidor, para quem administra pagar e voltar a usar.
        if (role === 'admin') await refreshOrgBilling(storeId);
        handleFirestoreError(err, OperationType.LIST, `stores/${storeId}`);
      } finally {
        setLoadingData(false);
      }
    },
    [fetchCatalogBundleSingleFlight, loadSectionOnDemand, refreshOrgBilling],
  );

  const handleLoadMoreCatalog = useCallback(async () => {
    const targetStoreId = demoMode === 'customer_demo' ? currentStore?.id || activeStoreId : activeStoreId;
    if (!targetStoreId || !lastProductDocRef.current) return;
    setLoadingMoreCatalog(true);
    try {
      const nextSnap = await trackedGetDocs(
        query(
          collection(db, 'stores', targetStoreId, 'products'),
          orderBy('name'),
          startAfter(lastProductDocRef.current),
          limit(CATALOG_PAGE_SIZE),
        ),
        {
          module: 'catalogPagination',
          logicalPath: 'stores/{storeId}/products',
        },
      );
      const moreProducts = nextSnap.docs.map(
        (d) => ({ id: d.id, ...d.data() }) as Product,
      );

      // Fetch variants matching the newly loaded product page (chunked in <= 10 IDs for Firestore 'in' limit).
      const fetchedVariants: ProductVariant[] = [];
      const newProductIds = moreProducts.map((p) => p.id);
      for (let i = 0; i < newProductIds.length; i += VARIANT_IN_CHUNK_SIZE) {
        const chunk = newProductIds.slice(i, i + VARIANT_IN_CHUNK_SIZE);
        const varSnap = await trackedGetDocs(
          query(
            collection(db, 'stores', targetStoreId, 'productVariants'),
            where('productId', 'in', chunk),
            limit(50),
          ),
          {
            module: 'catalogPagination',
            logicalPath: 'stores/{storeId}/productVariants',
          },
        );
        for (const d of varSnap.docs) {
          fetchedVariants.push({ id: d.id, ...d.data() } as ProductVariant);
        }
      }

      setProducts((prev) => {
        const map = new Map(prev.map((p) => [p.id, p]));
        for (const p of moreProducts) map.set(p.id, p);
        return Array.from(map.values());
      });
      if (fetchedVariants.length > 0) {
        setVariants((prev) => {
          const map = new Map(prev.map((v) => [v.id, v]));
          for (const v of fetchedVariants) map.set(v.id, v);
          return Array.from(map.values());
        });
      }

      lastProductDocRef.current = nextSnap.docs[nextSnap.docs.length - 1] || null;
      setHasMoreCatalog(nextSnap.docs.length === CATALOG_PAGE_SIZE);
    } catch (err) {
      const classified = classifyError(err);
      onActionError(classified.userMessage);
    } finally {
      setLoadingMoreCatalog(false);
    }
  }, [activeStoreId, currentStore?.id, demoMode, onActionError]);

  return {
    loadingData,
    needsSeed,
    setNeedsSeed,
    currentStore,
    setCurrentStore,
    mainSettings,
    categories,
    products,
    variants,
    batches,
    movements,
    customers,
    controlledRecords,
    usersList,
    setUsersList,
    storeInvites,
    auditLogs,
    customerSubscriptions,
    demoAnimals,
    registerSessions,
    fiscalDocuments,
    financialEntries,
    stockTransfers,
    hasMoreCatalog,
    loadingMoreCatalog,
    offlineSnapshotAt,
    loadCustomerDemoData,
    loadSectionOnDemand,
    loadStoreWorkspaceData,
    handleLoadMoreCatalog,
    resetLoadedSections,
    clearWorkspaceState,
  };
}
