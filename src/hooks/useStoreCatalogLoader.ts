import { useCallback, useEffect, useRef, useState } from 'react';
import { collection, doc, limit, orderBy, query, where, type Timestamp } from 'firebase/firestore';
import { getOrLoadStoreCatalog } from '../lib/catalogCache.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { db, handleFirestoreError, OperationType } from '../lib/firebase.ts';
import { saveOfflineStoreSnapshot } from '../lib/offlineDb.ts';
import { resolveOfflineWorkspaceFallback } from '../lib/offlineWorkspaceFallback.ts';
import { can, homeSection, rolesManagedBy, type StoreSection } from '../lib/permissions.ts';
import {
  recordCacheHit,
  trackedGetDoc,
  trackedGetDocs,
} from '../lib/queryMetrics.ts';
import { readStoreList } from '../lib/storeLists.ts';
import { sortNewestOrders } from '../lib/utils.ts';
import {
  STAFF_ROLES,
  type AuditLog,
  type CatalogCategory,
  type ControlledDispensing,
  type Customer,
  type CustomerAnimal,
  type FinancialEntry,
  type FiscalDocument,
  type Product,
  type ProductBatch,
  type ProductVariant,
  type RecurringSubscription,
  type RegisterSession,
  type StockMovement,
  type StockTransfer,
  type StoreInvite,
  type StoreMainSettings,
  type StoreOrder,
  type StoreTenant,
  type UserProfile,
  type UserRole,
} from '../types/domain.ts';

interface UseStoreCatalogLoaderOptions {
  orgIdFallback: string;
  refreshOrgBilling: (storeId: string) => Promise<void>;
  setCustomerOrders: React.Dispatch<React.SetStateAction<StoreOrder[]>>;
}

const byText = <T,>(textOf: (item: T) => string) => (a: T, b: T) => textOf(a).localeCompare(textOf(b), 'pt-BR');

export function useStoreCatalogLoader({
  orgIdFallback,
  refreshOrgBilling,
  setCustomerOrders,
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

  /** Data da cópia deste aparelho que está na tela. Vazio quando os dados vieram do servidor. */
  const [offlineSnapshotAt, setOfflineSnapshotAt] = useState<string | null>(null);
  /** Por que a loja escolhida não abriu, ou abriu incompleta. */
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const loadedSectionsRef = useRef<Set<string>>(new Set());
  const activeContextKeyRef = useRef<string>('');
  // Em uma ref, a resposta da cobrança não muda as funções de leitura, e a loja não é lida outra vez.
  const orgIdRef = useRef(orgIdFallback);
  useEffect(() => {
    orgIdRef.current = orgIdFallback;
  }, [orgIdFallback]);

  const resetLoadedSections = useCallback(() => {
    loadedSectionsRef.current.clear();
  }, []);

  /** A resposta de uma loja que já não é a da tela não pode aparecer na outra. */
  const isActiveStore = (storeId: string) => activeContextKeyRef.current === storeId;

  /** Ao trocar de loja, nada da anterior fica na memória: se a leitura falhar, a tela não mostra dados da outra. */
  const clearStore = useCallback(() => {
    setCurrentStore(null);
    setMainSettings(null);
    setNeedsSeed(false);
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
    setRegisterSessions([]);
    setFiscalDocuments([]);
    setFinancialEntries([]);
    setStockTransfers([]);
    setOfflineSnapshotAt(null);
  }, []);

  const fetchCatalogBundleSingleFlight = useCallback(
    async (storeId: string, forceRefresh: boolean, moduleName: string) => {
      const result = await getOrLoadStoreCatalog(
        storeId,
        async () => {
          const [storeSnap, mainSnap, catSnap, allProducts, allVariants] = await Promise.all([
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
              ),
              {
                module: moduleName,
                logicalPath: 'stores/{storeId}/catalogCategories',
              },
            ),
            readStoreList<Product>(storeId, 'products'),
            readStoreList<ProductVariant>(storeId, 'productVariants'),
          ]);

          return {
            store: storeSnap.exists() ? ({ id: storeSnap.id, ...storeSnap.data() } as StoreTenant) : null,
            mainSettings: mainSnap.exists() ? (mainSnap.data() as StoreMainSettings) : null,
            categories: catSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as CatalogCategory),
            products: allProducts.sort(byText((p) => p.name)),
            variants: allVariants.sort(byText((v) => v.productName)),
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
          return sortNewestOrders(orderMap.values());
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
      targetSection: StoreSection,
      storeId: string,
      role: UserRole,
      readOnlyPreview = false,
      force = false,
      orgIdHint?: string,
    ) => {
      if (!storeId) return;
      // O painel mostra as mesmas movimentações da tela de estoque.
      const cacheKey = `${storeId}:${targetSection === 'dashboard' ? 'stock' : targetSection}`;
      if (!force && loadedSectionsRef.current.has(cacheKey)) {
        recordCacheHit(`section_${targetSection}`);
        return;
      }
      const show = (apply?: () => void) => {
        if (!isActiveStore(storeId)) return;
        apply?.();
        loadedSectionsRef.current.add(cacheKey);
      };

      try {
        if (targetSection === 'stock' || targetSection === 'dashboard') {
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
          show(() => setMovements(movSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as StockMovement)));
        } else if (targetSection === 'pdv') {
          const sessions = collection(db, 'stores', storeId, 'registerSessions');
          const metric = { module: 'pdv', logicalPath: 'stores/{storeId}/registerSessions' };
          // Um caixa esquecido aberto há dias também precisa aparecer, senão ninguém consegue fechá-lo.
          const [recent, open] = await Promise.all([
            trackedGetDocs(query(sessions, orderBy('openedAt', 'desc'), limit(15)), metric),
            trackedGetDocs(query(sessions, where('status', '==', 'open')), metric),
          ]);
          const byId = new Map([...recent.docs, ...open.docs].map((d) => [d.id, { id: d.id, ...d.data() } as RegisterSession]));
          show(() => setRegisterSessions([...byId.values()]));
        } else if (targetSection === 'fiscal') {
          if (!readOnlyPreview) void refreshOrgBilling(storeId);
          // O estoquista recebe notas de compra; as emitidas são de quem vende.
          if (!readOnlyPreview && !can(role, 'sell')) return show();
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
          show(() => setFiscalDocuments(fiscSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as FiscalDocument)));
        } else if (targetSection === 'financial') {
          // O caixa recebe do servidor só o fiado em aberto.
          if (!readOnlyPreview && !can(role, 'finance')) return show();
          const entries = await readStoreList<FinancialEntry>(storeId, 'financialEntries');
          show(() => setFinancialEntries(entries.sort((a, b) => b.dueDate.localeCompare(a.dueDate))));
        } else if (targetSection === 'pro') {
          const effectiveOrgId = orgIdHint || orgIdRef.current;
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
            show(() => setStockTransfers(trSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as StockTransfer)));
          }
          show(() => {
            if (!readOnlyPreview) void refreshOrgBilling(storeId);
          });
        } else if (targetSection === 'billing') {
          if (!readOnlyPreview) {
            await refreshOrgBilling(storeId);
          }
          show();
        } else if (targetSection === 'controlled') {
          const records = await readStoreList<ControlledDispensing>(storeId, 'controlledDispensing');
          const madeAt = (record: ControlledDispensing) => (record.createdAt as Timestamp | undefined)?.toMillis?.() ?? 0;
          show(() => setControlledRecords(records.sort((a, b) => madeAt(b) - madeAt(a))));
        } else if (targetSection === 'settings') {
          const seesTeam = !readOnlyPreview && can(role, 'team');
          const managed = rolesManagedBy(role);
          if (seesTeam) {
            const usersSnap = await trackedGetDocs(
              // Sem o perfil na consulta, as regras negam a lista inteira.
              query(
                collection(db, 'users'),
                where('storeId', '==', storeId),
                where('role', 'in', STAFF_ROLES),
              ),
              {
                module: 'settings',
                logicalPath: 'users',
              },
            );
            show(() =>
              setUsersList(
                usersSnap.docs
                  .map((d) => ({ id: d.id, ...d.data() }) as UserProfile)
                  .sort((a, b) => a.displayName.localeCompare(b.displayName)),
              ),
            );
          } else {
            setUsersList([]);
          }

          if (seesTeam) {
            const invitesSnap = await trackedGetDocs(
              // As regras só mostram ao gerente os convites dos cargos que ele cuida: a consulta precisa pedir o mesmo.
              query(collection(db, 'storeInvites'), where('storeId', '==', storeId), where('role', 'in', managed), limit(200)),
              { module: 'settings', logicalPath: 'storeInvites' },
            );
            show(() =>
              setStoreInvites(
                invitesSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as StoreInvite).sort((a, b) => a.email.localeCompare(b.email)),
              ),
            );
          } else {
            setStoreInvites([]);
          }

          if (!readOnlyPreview && can(role, 'ownStore')) {
            const auditSnap = await trackedGetDocs(
              query(collection(db, 'stores', storeId, 'auditLogs'), orderBy('createdAt', 'desc'), limit(25)),
              { module: 'settings', logicalPath: 'stores/{storeId}/auditLogs' },
            );
            show(() => setAuditLogs(auditSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as AuditLog)));
          } else {
            setAuditLogs([]);
          }
        }
      } catch (err) {
        handleFirestoreError(
          err,
          OperationType.LIST,
          `stores/${storeId}/${targetSection}`,
        );
      }
    },
    [refreshOrgBilling],
  );

  const loadStoreWorkspaceData = useCallback(
    async (
      storeId: string,
      role: UserRole,
      options?: {
        allowSuperAdminDemo?: boolean;
        readOnlyPreview?: boolean;
        forceRefresh?: boolean;
        initialSection?: StoreSection;
      },
    ) => {
      if (!storeId) return;
      if (role === 'customer' && !options?.readOnlyPreview) return;
      if (role === 'super_admin' && !options?.allowSuperAdminDemo) {
        return;
      }

      // Atualizar a mesma loja não fecha a tela aberta: a mensagem, o cupom e o formulário continuam nela.
      const isUpdate = Boolean(options?.forceRefresh) && isActiveStore(storeId);
      if (!isActiveStore(storeId)) clearStore();
      if (!isActiveStore(storeId) || options?.forceRefresh) {
        loadedSectionsRef.current.clear();
        activeContextKeyRef.current = storeId;
      }

      if (!isUpdate) setLoadingData(true);
      setWorkspaceError(null);
      // O estoque e os clientes na tela já são desta loja.
      let isStoreShown = isUpdate;
      try {
        const bundle = await fetchCatalogBundleSingleFlight(
          storeId,
          Boolean(options?.forceRefresh),
          'workspaceCore',
        );
        if (!isActiveStore(storeId)) return;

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

        const seesCustomers = Boolean(options?.readOnlyPreview) || can(role, 'sell');
        const [loadedBatches, loadedCusts] = await Promise.all([
          readStoreList<ProductBatch>(storeId, 'batches'),
          seesCustomers ? readStoreList<Customer>(storeId, 'customers') : [],
        ]);
        if (!isActiveStore(storeId)) return;
        loadedBatches.sort(byText((b) => b.expiresAt));
        loadedCusts.sort(byText((c) => c.name));

        setMainSettings(bundle.mainSettings);
        setCategories(bundle.categories);
        setProducts(bundle.products);
        setVariants(bundle.variants);
        setBatches(loadedBatches);
        setCustomers(loadedCusts);
        setOfflineSnapshotAt(null);
        isStoreShown = true;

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

        await loadSectionOnDemand(
          options?.initialSection || (options?.readOnlyPreview ? 'dashboard' : homeSection(role)),
          storeId,
          role,
          Boolean(options?.readOnlyPreview),
          Boolean(options?.forceRefresh),
          storeData.organizationId,
        );
      } catch (err) {
        // Só sem conexão a cópia do aparelho entra no lugar. Quem perdeu o acesso à loja não a vê.
        const offlineCopy = classifyError(err).category === 'network' ? await resolveOfflineWorkspaceFallback(storeId) : null;
        // Enquanto a cópia era lida, a pessoa pode ter trocado de loja.
        if (!isActiveStore(storeId)) return;
        if (offlineCopy) {
          setProducts(offlineCopy.snapshot.products);
          setVariants(offlineCopy.snapshot.variants);
          setBatches(offlineCopy.snapshot.batches);
          // A cópia pode ter sido gravada por quem vende, no mesmo aparelho.
          setCustomers(can(role, 'sell') ? offlineCopy.snapshot.customers : []);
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
        if (!isActiveStore(storeId)) return;
        // Sem os dados, o nome da loja nova não pode aparecer sobre um estoque vazio.
        if (!isStoreShown) setCurrentStore(null);
        if (!isUpdate) setWorkspaceError(classifyError(err).userMessage);
        handleFirestoreError(err, OperationType.LIST, `stores/${storeId}`);
      } finally {
        if (isActiveStore(storeId)) setLoadingData(false);
      }
    },
    [clearStore, fetchCatalogBundleSingleFlight, loadSectionOnDemand, refreshOrgBilling],
  );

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
    storeInvites,
    auditLogs,
    customerSubscriptions,
    demoAnimals,
    registerSessions,
    fiscalDocuments,
    financialEntries,
    stockTransfers,
    offlineSnapshotAt,
    workspaceError,
    loadCustomerDemoData,
    loadSectionOnDemand,
    loadStoreWorkspaceData,
    resetLoadedSections,
  };
}
