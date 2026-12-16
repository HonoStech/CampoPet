import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  ArrowLeft,
  BellRing,
  Boxes,
  Building2,
  CheckCircle2,
  Eye,
  FileCheck2,
  LayoutDashboard,
  LogOut,
  Menu,
  Package,
  Presentation,
  RotateCcw,
  Settings,
  ShoppingBag,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import type { AdminSection } from './components/DashboardHome.tsx';
import type { StockTab } from './components/StockView.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { LoginScreen } from './components/LoginScreen.tsx';
import { OfflineIndicator } from './components/OfflineIndicator.tsx';
import { PWAInstallButton } from './components/PWAInstallButton.tsx';
import {
  getCachedStoreCatalog,
  invalidateStoreCatalogCache,
  setCachedStoreCatalog,
} from './lib/catalogCache.ts';
import {
  formatBRL,
  normalizeEmail,
} from './lib/utils.ts';

const CatalogView = lazy(() =>
  import('./components/CatalogView.tsx').then((m) => ({ default: m.CatalogView })),
);
const ControlledView = lazy(() =>
  import('./components/ControlledView.tsx').then((m) => ({
    default: m.ControlledView,
  })),
);
const CustomerStorefrontView = lazy(() =>
  import('./components/CustomerStorefrontView.tsx').then((m) => ({
    default: m.CustomerStorefrontView,
  })),
);
const CustomersView = lazy(() =>
  import('./components/CustomersView.tsx').then((m) => ({ default: m.CustomersView })),
);
const DashboardHome = lazy(() =>
  import('./components/DashboardHome.tsx').then((m) => ({ default: m.DashboardHome })),
);
const OrdersView = lazy(() =>
  import('./components/OrdersView.tsx').then((m) => ({ default: m.OrdersView })),
);
const SettingsAccessView = lazy(() =>
  import('./components/SettingsAccessView.tsx').then((m) => ({
    default: m.SettingsAccessView,
  })),
);
const StockView = lazy(() =>
  import('./components/StockView.tsx').then((m) => ({ default: m.StockView })),
);
const SuperAdminView = lazy(() =>
  import('./components/SuperAdminView.tsx').then((m) => ({
    default: m.SuperAdminView,
  })),
);
import {
  auth,
  db,
  handleFirestoreError,
  logOut,
  OperationType,
} from './lib/firebase.ts';
import {
  ensureAndSeedDemoStore,
  isDatabaseSeeded,
  seedStoreDatabase,
} from './lib/seedData.ts';
import {
  DEMO_STORE_ID,
  ROLE_LABELS,
  type AuditLog,
  type CatalogCategory,
  type ControlledDispensing,
  type Customer,
  type CustomerAnimal,
  type Product,
  type ProductBatch,
  type ProductVariant,
  type RecurringSubscription,
  type StockMovement,
  type StoreInvite,
  type StoreMainSettings,
  type StoreOrder,
  type StoreTenant,
  type UserProfile,
  type UserRole,
} from './types/domain.ts';

const BOOTSTRAP_SUPER_ADMIN_EMAIL = 'aourui098@gmail.com';

export default function App() {
  const [authReady, setAuthReady] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [simulatedRole, setSimulatedRole] = useState<UserRole | null>(null);

  const [section, setSection] = useState<AdminSection>('dashboard');
  const [stockTab, setStockTab] = useState<StockTab>('balances');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [loadingData, setLoadingData] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [needsSeed, setNeedsSeed] = useState(false);

  // Estado exclusivo do Administrador Geral (sem acesso fiscal)
  const [storesList, setStoresList] = useState<StoreTenant[]>([]);
  const [platformInvites, setPlatformInvites] = useState<StoreInvite[]>([]);

  // Estado da Loja Demonstracao (Apresentacao, Preview Somente Leitura ou Cliente Demonstracao)
  const [demoMode, setDemoMode] = useState<
    'none' | 'presenter' | 'readonly_preview' | 'customer_demo'
  >('none');
  const [demoAvailable, setDemoAvailable] = useState(false);
  const [openingDemo, setOpeningDemo] = useState(false);
  const [resettingDemo, setResettingDemo] = useState(false);
  const [demoNotice, setDemoNotice] = useState<string | null>(null);

  // Estado isolado da loja vinculada ao usuario da equipe
  const [currentStore, setCurrentStore] = useState<StoreTenant | null>(null);
  const [mainSettings, setMainSettings] = useState<StoreMainSettings | null>(
    null,
  );
  const [categories, setCategories] = useState<CatalogCategory[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [variants, setVariants] = useState<ProductVariant[]>([]);
  const [batches, setBatches] = useState<ProductBatch[]>([]);
  const [movements, setMovements] = useState<StockMovement[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [controlledRecords, setControlledRecords] = useState<
    ControlledDispensing[]
  >([]);
  const [usersList, setUsersList] = useState<UserProfile[]>([]);
  const [storeInvites, setStoreInvites] = useState<StoreInvite[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);

  // Estado do Cliente Demonstracao (Loja On-line, Pedidos e Recorrencia)
  const [customerOrders, setCustomerOrders] = useState<StoreOrder[]>([]);
  const [customerSubscriptions, setCustomerSubscriptions] = useState<
    RecurringSubscription[]
  >([]);
  const [demoAnimals, setDemoAnimals] = useState<CustomerAnimal[]>([]);

  // Pedidos recebidos em tempo real no painel do lojista + fila de pop-ups
  const [storeOrders, setStoreOrders] = useState<StoreOrder[]>([]);
  const [orderPopupQueue, setOrderPopupQueue] = useState<StoreOrder[]>([]);
  const seenOrderIdsRef = useRef<Set<string>>(new Set());
  const dismissedPopupIdsRef = useRef<Set<string>>(new Set());
  const ordersInitialLoadedRef = useRef(false);

  const realRole: UserRole = userProfile?.role || 'customer';
  const isSuperAdmin = realRole === 'super_admin';
  const isDemoPresenter = Boolean(
    isSuperAdmin && userProfile?.active && demoMode === 'presenter',
  );
  const isDemoReadonly = Boolean(!isSuperAdmin && demoMode === 'readonly_preview');

  const workspaceBaseRole: UserRole = isDemoPresenter
    ? 'admin'
    : isDemoReadonly
      ? 'cashier'
      : realRole;
  const effectiveRole: UserRole =
    workspaceBaseRole === 'admin' && simulatedRole
      ? simulatedRole
      : workspaceBaseRole;

  const isStoreStaff =
    effectiveRole === 'admin' ||
    effectiveRole === 'manager' ||
    effectiveRole === 'cashier';

  const loadSuperAdminData = useCallback(async () => {
    setLoadingData(true);
    try {
      const [storesSnap, invitesSnap, usersSnap] = await Promise.all([
        getDocs(query(collection(db, 'stores'), orderBy('name'), limit(100))),
        getDocs(query(collection(db, 'storeInvites'), limit(200))),
        getDocs(query(collection(db, 'users'), orderBy('displayName'), limit(200))),
      ]);

      setStoresList(
        storesSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as StoreTenant),
      );
      setPlatformInvites(
        invitesSnap.docs
          .map((d) => ({ id: d.id, ...d.data() }) as StoreInvite)
          .sort((a, b) => a.email.localeCompare(b.email)),
      );
      setUsersList(
        usersSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as UserProfile),
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'superAdminWorkspace');
    } finally {
      setLoadingData(false);
    }
  }, []);

  const loadCustomerDemoData = useCallback(
    async (storeId: string, uid: string, forceRefresh = false) => {
      if (!storeId || !uid) return;
      setLoadingData(true);
      try {
        const cached = !forceRefresh ? getCachedStoreCatalog(storeId) : null;

        let resolvedStore = cached?.store ?? null;
        let resolvedMainSettings = cached?.mainSettings ?? null;
        let resolvedCategories = cached?.categories ?? [];
        let resolvedProducts = cached?.products ?? [];
        let resolvedVariants = cached?.variants ?? [];

        if (!cached) {
          const [storeSnap, mainSnap, catSnap, prodSnap, varSnap] =
            await Promise.all([
              getDoc(doc(db, 'stores', storeId)),
              getDoc(doc(db, 'stores', storeId, 'settings', 'main')),
              getDocs(
                query(
                  collection(db, 'stores', storeId, 'catalogCategories'),
                  orderBy('sortOrder'),
                  limit(30),
                ),
              ),
              getDocs(
                query(
                  collection(db, 'stores', storeId, 'products'),
                  orderBy('name'),
                  limit(100),
                ),
              ),
              getDocs(
                query(
                  collection(db, 'stores', storeId, 'productVariants'),
                  orderBy('productName'),
                  limit(200),
                ),
              ),
            ]);

          resolvedStore = storeSnap.exists()
            ? ({ id: storeSnap.id, ...storeSnap.data() } as StoreTenant)
            : null;
          resolvedMainSettings = mainSnap.exists()
            ? (mainSnap.data() as StoreMainSettings)
            : null;
          resolvedCategories = catSnap.docs.map(
            (d) => ({ id: d.id, ...d.data() }) as CatalogCategory,
          );
          resolvedProducts = prodSnap.docs.map(
            (d) => ({ id: d.id, ...d.data() }) as Product,
          );
          resolvedVariants = varSnap.docs.map(
            (d) => ({ id: d.id, ...d.data() }) as ProductVariant,
          );

          setCachedStoreCatalog(storeId, {
            store: resolvedStore,
            mainSettings: resolvedMainSettings,
            categories: resolvedCategories,
            products: resolvedProducts,
            variants: resolvedVariants,
          });
        }

        const [
          animalSnap,
          showcaseOrdersSnap,
          ownOrdersSnap,
          showcaseSubsSnap,
          ownSubsSnap,
        ] = await Promise.all([
          getDocs(
            query(
              collection(
                db,
                'stores',
                storeId,
                'customers',
                'cust_mariana_silva',
                'animals',
              ),
              limit(10),
            ),
          ),
          getDocs(
            query(
              collection(db, 'stores', storeId, 'orders'),
              where('isDemoShowcase', '==', true),
              limit(20),
            ),
          ),
          getDocs(
            query(
              collection(db, 'stores', storeId, 'orders'),
              where('customerUid', '==', uid),
              limit(30),
            ),
          ),
          getDocs(
            query(
              collection(db, 'stores', storeId, 'subscriptions'),
              where('isDemoShowcase', '==', true),
              limit(20),
            ),
          ),
          getDocs(
            query(
              collection(db, 'stores', storeId, 'subscriptions'),
              where('customerUid', '==', uid),
              limit(30),
            ),
          ),
        ]);

        setCurrentStore(resolvedStore);
        setMainSettings(resolvedMainSettings);
        setCategories(resolvedCategories);
        setProducts(resolvedProducts);
        setVariants(resolvedVariants);
        setDemoAnimals(
          animalSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as CustomerAnimal),
        );

        const orderMap = new Map<string, StoreOrder>();
        for (const d of [...showcaseOrdersSnap.docs, ...ownOrdersSnap.docs]) {
          orderMap.set(d.id, { id: d.id, ...d.data() } as StoreOrder);
        }
        setCustomerOrders(
          Array.from(orderMap.values()).sort(
            (a, b) =>
              b.orderDate.localeCompare(a.orderDate) ||
              b.orderNumber.localeCompare(a.orderNumber),
          ),
        );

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
    [],
  );

  const loadStoreWorkspaceData = useCallback(
    async (
      storeId: string,
      role: UserRole,
      options?: { allowSuperAdminDemo?: boolean; readOnlyPreview?: boolean },
    ) => {
      if (!storeId) return;
      if (role === 'customer' && !options?.readOnlyPreview) return;
      if (
        role === 'super_admin' &&
        !(options?.allowSuperAdminDemo && storeId === DEMO_STORE_ID)
      ) {
        return;
      }

      setLoadingData(true);
      try {
        const storeSnap = await getDoc(doc(db, 'stores', storeId));
        if (!storeSnap.exists()) {
          setCurrentStore(null);
          return;
        }
        const storeData = { id: storeSnap.id, ...storeSnap.data() } as StoreTenant;
        setCurrentStore(storeData);

        if (storeData.status === 'suspended') {
          return;
        }

        const seeded = await isDatabaseSeeded(storeId);
        setNeedsSeed(!seeded);

        const [
          mainSnap,
          catSnap,
          prodSnap,
          varSnap,
          batchSnap,
          movSnap,
          custSnap,
          ctrlSnap,
        ] = await Promise.all([
          getDoc(doc(db, 'stores', storeId, 'settings', 'main')),
          getDocs(
            query(
              collection(db, 'stores', storeId, 'catalogCategories'),
              orderBy('sortOrder'),
              limit(30),
            ),
          ),
          getDocs(
            query(
              collection(db, 'stores', storeId, 'products'),
              orderBy('name'),
              limit(100),
            ),
          ),
          getDocs(
            query(
              collection(db, 'stores', storeId, 'productVariants'),
              orderBy('productName'),
              limit(200),
            ),
          ),
          getDocs(
            query(
              collection(db, 'stores', storeId, 'batches'),
              orderBy('expiresAt'),
              limit(200),
            ),
          ),
          getDocs(
            query(
              collection(db, 'stores', storeId, 'stockMovements'),
              orderBy('createdAt', 'desc'),
              limit(60),
            ),
          ),
          getDocs(
            query(
              collection(db, 'stores', storeId, 'customers'),
              orderBy('name'),
              limit(100),
            ),
          ),
          getDocs(
            query(
              collection(db, 'stores', storeId, 'controlledDispensing'),
              orderBy('createdAt', 'desc'),
              limit(60),
            ),
          ),
        ]);

        setMainSettings(
          mainSnap.exists() ? (mainSnap.data() as StoreMainSettings) : null,
        );
        setCategories(
          catSnap.docs.map(
            (d) => ({ id: d.id, ...d.data() }) as CatalogCategory,
          ),
        );
        setProducts(
          prodSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as Product),
        );
        setVariants(
          varSnap.docs.map(
            (d) => ({ id: d.id, ...d.data() }) as ProductVariant,
          ),
        );
        setBatches(
          batchSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as ProductBatch),
        );
        setMovements(
          movSnap.docs.map(
            (d) => ({ id: d.id, ...d.data() }) as StockMovement,
          ),
        );
        setCustomers(
          custSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as Customer),
        );
        setControlledRecords(
          ctrlSnap.docs.map(
            (d) => ({ id: d.id, ...d.data() }) as ControlledDispensing,
          ),
        );

        if (!options?.readOnlyPreview && (role === 'admin' || role === 'manager')) {
          const usersSnap = await getDocs(
            query(
              collection(db, 'users'),
              where('storeId', '==', storeId),
              limit(50),
            ),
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

        if (!options?.readOnlyPreview && role === 'admin') {
          const [auditSnap, invitesSnap] = await Promise.all([
            getDocs(
              query(
                collection(db, 'stores', storeId, 'auditLogs'),
                orderBy('createdAt', 'desc'),
                limit(40),
              ),
            ),
            getDocs(
              query(
                collection(db, 'storeInvites'),
                where('storeId', '==', storeId),
                limit(50),
              ),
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
      } catch (err) {
        handleFirestoreError(err, OperationType.LIST, `stores/${storeId}`);
      } finally {
        setLoadingData(false);
      }
    },
    [],
  );

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (user) => {
      setFirebaseUser(user);
      if (!user) {
        setUserProfile(null);
        setCurrentStore(null);
        setDemoMode('none');
        setDemoAvailable(false);
        setDemoNotice(null);
        setAuthReady(true);
        return;
      }

      try {
        const emailLower = normalizeEmail(user.email || '');
        const isBootstrap =
          emailLower === BOOTSTRAP_SUPER_ADMIN_EMAIL && user.emailVerified;

        const userRef = doc(db, 'users', user.uid);
        const snap = await getDoc(userRef);
        let profile: UserProfile;

        const findActiveInvite = async (): Promise<StoreInvite | null> => {
          if (!emailLower || !user.emailVerified) return null;
          const invSnap = await getDocs(
            query(
              collection(db, 'storeInvites'),
              where('email', '==', emailLower),
              limit(10),
            ),
          );
          const match = invSnap.docs
            .map((d) => ({ id: d.id, ...d.data() }) as StoreInvite)
            .find((inv) => inv.active);
          return match || null;
        };

        if (!snap.exists()) {
          if (isBootstrap) {
            await setDoc(userRef, {
              uid: user.uid,
              email: emailLower,
              displayName: user.displayName || emailLower || 'Administrador Geral',
              role: 'super_admin',
              storeId: '',
              inviteId: '',
              active: true,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
            profile = {
              id: user.uid,
              uid: user.uid,
              email: emailLower,
              displayName: user.displayName || emailLower || 'Administrador Geral',
              role: 'super_admin',
              storeId: '',
              inviteId: '',
              active: true,
            };
          } else {
            const invite = await findActiveInvite();
            const initialRole: UserRole = invite ? invite.role : 'customer';
            const initialStoreId = invite ? invite.storeId : '';
            const inviteId = invite ? invite.id : '';

            await setDoc(userRef, {
              uid: user.uid,
              email: emailLower,
              displayName: user.displayName || emailLower || 'Usuário',
              role: initialRole,
              storeId: initialStoreId,
              inviteId,
              active: true,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
            profile = {
              id: user.uid,
              uid: user.uid,
              email: emailLower,
              displayName: user.displayName || emailLower || 'Usuário',
              role: initialRole,
              storeId: initialStoreId,
              inviteId,
              active: true,
            };
          }
        } else {
          const raw = snap.data() as Partial<UserProfile>;
          profile = {
            id: snap.id,
            uid: raw.uid || user.uid,
            email: raw.email || emailLower,
            displayName: raw.displayName || user.displayName || emailLower,
            role: (raw.role as UserRole) || 'customer',
            storeId: raw.storeId || '',
            inviteId: raw.inviteId || '',
            active: raw.active ?? true,
          };

          if (isBootstrap && (profile.role !== 'super_admin' || profile.storeId !== '')) {
            await updateDoc(userRef, {
              role: 'super_admin',
              storeId: '',
              inviteId: '',
              active: true,
              updatedAt: serverTimestamp(),
            });
            profile = {
              ...profile,
              role: 'super_admin',
              storeId: '',
              inviteId: '',
              active: true,
            };
          } else if (profile.role === 'customer') {
            const invite = await findActiveInvite();
            if (invite) {
              await updateDoc(userRef, {
                role: invite.role,
                storeId: invite.storeId,
                inviteId: invite.id,
                active: true,
                updatedAt: serverTimestamp(),
              });
              profile = {
                ...profile,
                role: invite.role,
                storeId: invite.storeId,
                inviteId: invite.id,
                active: true,
              };
            }
          }
        }

        setUserProfile(profile);
        setAuthReady(true);

        if (profile.role === 'super_admin') {
          await loadSuperAdminData();
        } else if (profile.storeId && profile.role !== 'customer') {
          await loadStoreWorkspaceData(profile.storeId, profile.role);
        } else {
          let isDemoOpen = false;
          try {
            const demoSnap = await getDoc(doc(db, 'stores', DEMO_STORE_ID));
            if (demoSnap.exists()) {
              const demoData = demoSnap.data() as Partial<StoreTenant>;
              isDemoOpen =
                demoData.isDemo === true && demoData.status !== 'suspended';
            }
          } catch {
            isDemoOpen = false;
          }
          setDemoAvailable(isDemoOpen);

          if (
            isDemoOpen &&
            profile.role === 'customer' &&
            profile.storeId === DEMO_STORE_ID &&
            profile.active
          ) {
            setDemoMode('customer_demo');
            await loadCustomerDemoData(DEMO_STORE_ID, user.uid);
          }
        }
      } catch (err) {
        setAuthReady(true);
        handleFirestoreError(err, OperationType.GET, `users/${user.uid}`);
      }
    });

    return unsub;
  }, [loadCustomerDemoData, loadStoreWorkspaceData, loadSuperAdminData]);

  const activeStoreId =
    isDemoPresenter || isDemoReadonly ? DEMO_STORE_ID : userProfile?.storeId || '';

  // Listener em tempo real de pedidos no painel do lojista (gera pop-up imediato ao receber novo pedido)
  useEffect(() => {
    seenOrderIdsRef.current.clear();
    ordersInitialLoadedRef.current = false;
    setOrderPopupQueue([]);

    if (
      !authReady ||
      !firebaseUser ||
      !activeStoreId ||
      !isStoreStaff ||
      demoMode === 'customer_demo' ||
      !currentStore ||
      currentStore.status === 'suspended'
    ) {
      setStoreOrders([]);
      return;
    }

    const ordersPath = `stores/${activeStoreId}/orders`;
    const ordersQuery = isDemoReadonly
      ? query(
          collection(db, 'stores', activeStoreId, 'orders'),
          where('isDemoShowcase', '==', true),
          limit(20),
        )
      : query(
          collection(db, 'stores', activeStoreId, 'orders'),
          orderBy('createdAt', 'desc'),
          limit(40),
        );

    const unsubscribe = onSnapshot(
      ordersQuery,
      (snapshot) => {
        const list = snapshot.docs
          .map((d) => ({ id: d.id, ...d.data() }) as StoreOrder)
          .sort(
            (a, b) =>
              b.orderDate.localeCompare(a.orderDate) ||
              b.orderNumber.localeCompare(a.orderNumber),
          );
        setStoreOrders(list);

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
    firebaseUser,
    activeStoreId,
    isStoreStaff,
    isDemoReadonly,
    demoMode,
    currentStore,
  ]);

  // Listener em tempo real para pedidos do proprio cliente no modo Cliente Demonstracao
  useEffect(() => {
    if (!authReady || !firebaseUser || demoMode !== 'customer_demo') return;
    const uid = firebaseUser.uid;
    const ownOrdersQuery = query(
      collection(db, 'stores', DEMO_STORE_ID, 'orders'),
      where('customerUid', '==', uid),
      limit(30),
    );
    const unsubscribe = onSnapshot(
      ownOrdersQuery,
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
  }, [authReady, firebaseUser, demoMode]);

  const refreshActiveWorkspace = useCallback(async () => {
    if (!activeStoreId) return;
    invalidateStoreCatalogCache(activeStoreId);
    await loadStoreWorkspaceData(activeStoreId, effectiveRole, {
      allowSuperAdminDemo: isDemoPresenter,
      readOnlyPreview: isDemoReadonly,
    });
  }, [
    activeStoreId,
    effectiveRole,
    isDemoPresenter,
    isDemoReadonly,
    loadStoreWorkspaceData,
  ]);

  const handleSeedDatabase = async () => {
    if (!firebaseUser || !userProfile || !activeStoreId || !currentStore) {
      return;
    }
    setSeeding(true);
    try {
      await seedStoreDatabase(
        activeStoreId,
        currentStore.name,
        currentStore.cityUf,
        firebaseUser.uid,
        userProfile.displayName,
        Boolean(currentStore.isDemo),
      );
      invalidateStoreCatalogCache(activeStoreId);
      setNeedsSeed(false);
      await refreshActiveWorkspace();
    } finally {
      setSeeding(false);
    }
  };

  const handleOpenDemoPresenter = async () => {
    if (!firebaseUser || !userProfile || !isSuperAdmin) return;
    setOpeningDemo(true);
    setDemoNotice(null);
    try {
      await ensureAndSeedDemoStore(
        firebaseUser.uid,
        userProfile.email,
        userProfile.displayName,
        false,
      );
      setSimulatedRole(null);
      setDemoMode('presenter');
      setSection('dashboard');
      await loadStoreWorkspaceData(DEMO_STORE_ID, 'admin', {
        allowSuperAdminDemo: true,
      });
    } finally {
      setOpeningDemo(false);
    }
  };

  const handleResetDemoData = async () => {
    if (
      !firebaseUser ||
      !userProfile ||
      !isSuperAdmin ||
      (demoMode !== 'presenter' && demoMode !== 'customer_demo')
    ) {
      return;
    }
    setResettingDemo(true);
    setDemoNotice(null);
    try {
      await ensureAndSeedDemoStore(
        firebaseUser.uid,
        userProfile.email,
        userProfile.displayName,
        true,
      );
      invalidateStoreCatalogCache(DEMO_STORE_ID);
      setDemoNotice(
        'Dados fictícios da Loja Demonstração restaurados com sucesso.',
      );
      if (demoMode === 'customer_demo') {
        await loadCustomerDemoData(DEMO_STORE_ID, firebaseUser.uid, true);
      } else {
        await loadStoreWorkspaceData(DEMO_STORE_ID, effectiveRole, {
          allowSuperAdminDemo: true,
        });
      }
    } finally {
      setResettingDemo(false);
    }
  };

  const handleExitDemoPresenter = async () => {
    setDemoMode('none');
    setSimulatedRole(null);
    setCurrentStore(null);
    setDemoNotice(null);
    await loadSuperAdminData();
  };

  const handleOpenDemoReadonlyPreview = async () => {
    setDemoMode('readonly_preview');
    setSection('dashboard');
    setDemoNotice(null);
    await loadStoreWorkspaceData(DEMO_STORE_ID, 'cashier', {
      readOnlyPreview: true,
    });
  };

  const handleExitDemoReadonlyPreview = () => {
    setDemoMode('none');
    setCurrentStore(null);
    setDemoNotice(null);
  };

  const handleOpenCustomerDemo = async () => {
    if (!firebaseUser || !userProfile) return;
    if (isSuperAdmin) {
      setOpeningDemo(true);
      setDemoNotice(null);
      try {
        await ensureAndSeedDemoStore(
          firebaseUser.uid,
          userProfile.email,
          userProfile.displayName,
          false,
        );
        setDemoMode('customer_demo');
        await loadCustomerDemoData(DEMO_STORE_ID, firebaseUser.uid);
      } finally {
        setOpeningDemo(false);
      }
      return;
    }

    if (!demoAvailable) return;
    setDemoMode('customer_demo');
    setDemoNotice(null);
    await loadCustomerDemoData(DEMO_STORE_ID, firebaseUser.uid);
  };

  const handleSwitchToMerchantFromCustomer = async () => {
    if (!isSuperAdmin) return;
    setSimulatedRole(null);
    setDemoMode('presenter');
    setSection('dashboard');
    setDemoNotice(null);
    await loadStoreWorkspaceData(DEMO_STORE_ID, 'admin', {
      allowSuperAdminDemo: true,
    });
  };

  const handleSwitchToCustomerFromMerchant = async () => {
    if (!firebaseUser || !isSuperAdmin) return;
    setDemoMode('customer_demo');
    setDemoNotice(null);
    await loadCustomerDemoData(DEMO_STORE_ID, firebaseUser.uid);
  };

  const handleExitCustomerDemo = async () => {
    setDemoMode('none');
    setCurrentStore(null);
    setDemoNotice(null);
    if (isSuperAdmin) {
      await loadSuperAdminData();
    }
  };

  const handleNavigate = (target: AdminSection, subTab?: string) => {
    setSection(target);
    if (target === 'stock' && subTab) {
      setStockTab(subTab as StockTab);
    }
    setMobileMenuOpen(false);
  };

  if (!authReady) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#FAF6EC]">
        <p className="text-sm font-medium text-[#4E5C2E]">
          Carregando CampoPet...
        </p>
      </div>
    );
  }

  if (!firebaseUser || !userProfile) {
    return (
      <ErrorBoundary>
        <LoginScreen />
        <OfflineIndicator />
      </ErrorBoundary>
    );
  }

  // Tela Cliente Demonstracao (Loja On-line, Pedidos, Compra Recorrente e Area do Pet)
  if (demoMode === 'customer_demo') {
    const customerStoreTitle =
      mainSettings?.storeName || currentStore?.name || 'CampoPet — Loja Demonstração';
    const customerCityUf =
      mainSettings?.cityUf || currentStore?.cityUf || 'Ribeirão Preto / SP';

    return (
      <ErrorBoundary>
        {loadingData ? (
          <div className="flex min-h-screen items-center justify-center bg-[#FAF6EC]">
            <p className="text-sm font-medium text-[#4E5C2E]">
              Carregando Loja On-line do Cliente Demonstração...
            </p>
          </div>
        ) : (
          <Suspense
            fallback={
              <div className="flex min-h-screen items-center justify-center bg-[#FAF6EC]">
                <p className="text-sm font-medium text-[#4E5C2E]">
                  Preparando loja on-line...
                </p>
              </div>
            }
          >
            <CustomerStorefrontView
              storeId={DEMO_STORE_ID}
              storeTitle={customerStoreTitle}
              cityUf={customerCityUf}
              categories={categories}
              products={products}
              variants={variants}
              orders={customerOrders}
              subscriptions={customerSubscriptions}
              demoAnimals={demoAnimals}
              actorUid={firebaseUser.uid}
              actorName={userProfile.displayName}
              actorEmail={userProfile.email}
              isPresenter={isSuperAdmin}
              resettingDemo={resettingDemo}
              onRefresh={() =>
                loadCustomerDemoData(DEMO_STORE_ID, firebaseUser.uid, true)
              }
              onResetDemo={isSuperAdmin ? handleResetDemoData : undefined}
              onSwitchToMerchant={
                isSuperAdmin ? handleSwitchToMerchantFromCustomer : undefined
              }
              onExit={handleExitCustomerDemo}
            />
          </Suspense>
        )}
        <OfflineIndicator />
      </ErrorBoundary>
    );
  }

  // Painel exclusivo do Administrador Geral (gestão apenas de lojas, sem acesso fiscal, exceto quando abrir a Loja Demonstracao)
  if (isSuperAdmin && userProfile.active && demoMode !== 'presenter') {
    return (
      <ErrorBoundary>
        <div className="min-h-screen bg-[#FAF6EC] flex flex-col lg:flex-row">
          <aside className="hidden lg:flex lg:w-64 lg:flex-col lg:border-r lg:border-[#DFD6BE] lg:bg-[#FFFDF7]">
            <div className="border-b border-[#DFD6BE] px-5 py-5">
              <p className="text-lg font-bold tracking-tight text-[#3D4C20] whitespace-nowrap">
                CampoPet
              </p>
              <p className="mt-0.5 truncate text-xs text-[#4E5C2E]">
                Administração Geral
              </p>
            </div>

            <nav className="flex-1 space-y-1 p-3">
              <div className="flex w-full items-center gap-3 rounded-lg bg-[#3D4C20] px-3.5 py-2.5 text-sm font-medium text-[#FFFDF7] whitespace-nowrap">
                <Building2 className="h-4 w-4 shrink-0" />
                Lojas &amp; Acessos
              </div>
            </nav>

            <div className="border-t border-[#DFD6BE] p-4">
              <div className="flex items-center justify-between gap-2 text-xs">
                <div className="min-w-0">
                  <p className="truncate font-semibold text-[#2C3618]">
                    {userProfile.displayName}
                  </p>
                  <p className="truncate text-[#4E5C2E]">
                    {ROLE_LABELS.super_admin}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => logOut()}
                  title="Sair"
                  className="rounded-lg p-2 text-[#4E5C2E] hover:bg-[#F1EBDB] hover:text-[#964427] cursor-pointer"
                >
                  <LogOut className="h-4 w-4" />
                </button>
              </div>
            </div>
          </aside>

          <div className="flex-1 flex flex-col min-w-0">
            <header className="border-b border-[#DFD6BE] bg-[#FFFDF7] px-4 py-3.5 sm:px-6">
              <div className="flex items-center justify-between gap-4">
                <span className="truncate text-sm font-semibold text-[#2C3618]">
                  CampoPet · Painel do Administrador Geral
                </span>
                <div className="flex items-center gap-2.5 shrink-0">
                  <PWAInstallButton />
                  <button
                    type="button"
                    onClick={() => logOut()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] px-3 py-1.5 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] lg:hidden cursor-pointer"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    Sair
                  </button>
                </div>
              </div>
            </header>

            <main className="mx-auto w-full max-w-7xl flex-1 p-4 sm:p-6">
              {loadingData ? (
                <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center text-sm text-[#4E5C2E]">
                  Carregando cadastro de lojas...
                </div>
              ) : (
                <Suspense
                  fallback={
                    <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center text-sm text-[#4E5C2E]">
                      Carregando administração geral...
                    </div>
                  }
                >
                  <SuperAdminView
                    stores={storesList}
                    invites={platformInvites}
                    usersList={usersList}
                    actorUid={firebaseUser.uid}
                    onRefresh={loadSuperAdminData}
                    onOpenDemoStore={handleOpenDemoPresenter}
                    onOpenCustomerDemo={handleOpenCustomerDemo}
                    openingDemo={openingDemo}
                  />
                </Suspense>
              )}
            </main>
          </div>
        </div>
        <OfflineIndicator />
      </ErrorBoundary>
    );
  }

  // Bloqueio caso usuario nao esteja vinculado a nenhuma loja ou conta inativa (com acesso opcional ao Cliente e Loja Demonstracao)
  if (!isDemoPresenter && !isDemoReadonly && (!isStoreStaff || !userProfile.active || !userProfile.storeId)) {
    return (
      <ErrorBoundary>
        <div className="flex min-h-screen flex-col items-center justify-center bg-[#FAF6EC] p-6">
          <div className="w-full max-w-md rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6 text-center">
            <h1 className="text-xl font-bold text-[#2C3618]">
              Conta aguardando vínculo com uma loja
            </h1>
            <p className="mt-2 text-sm text-[#4E5C2E]">
              Você entrou como <strong>{userProfile.email}</strong> (perfil{' '}
              {ROLE_LABELS[userProfile.role]}). Solicite ao Administrador Geral ou ao Administrador da sua unidade o convite para liberar o acesso à loja, ou teste agora o ambiente de demonstração.
            </p>
            <div className="mt-5 flex flex-col gap-2.5">
              {demoAvailable && (
                <>
                  <button
                    type="button"
                    onClick={handleOpenCustomerDemo}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[#964427] px-4 py-2.5 text-sm font-semibold text-[#FFFDF7] hover:bg-[#7D381F] cursor-pointer"
                  >
                    <ShoppingBag className="h-4 w-4" />
                    Acessar Cliente Demonstração (Loja On-line)
                  </button>
                  <button
                    type="button"
                    onClick={handleOpenDemoReadonlyPreview}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-4 py-2.5 text-sm font-semibold text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
                  >
                    <Eye className="h-4 w-4" />
                    Visualizar Painel da Loja (Somente leitura)
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => logOut()}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[#3D4C20] px-4 py-2 text-sm font-medium text-[#FFFDF7] cursor-pointer"
              >
                <LogOut className="h-4 w-4" />
                Sair da conta
              </button>
            </div>
          </div>
        </div>
        <OfflineIndicator />
      </ErrorBoundary>
    );
  }

  // Bloqueio caso a unidade esteja suspensa ou nao encontrada
  if (!loadingData && (!currentStore || currentStore.status === 'suspended')) {
    return (
      <ErrorBoundary>
        <div className="flex min-h-screen flex-col items-center justify-center bg-[#FAF6EC] p-6">
          <div className="w-full max-w-md rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6 text-center">
            <h1 className="text-xl font-bold text-[#964427]">
              {currentStore?.status === 'suspended'
                ? 'Unidade temporariamente suspensa'
                : 'Unidade não encontrada'}
            </h1>
            <p className="mt-2 text-sm text-[#4E5C2E]">
              O acesso da loja vinculada à conta <strong>{userProfile.email}</strong> está indisponível no momento. Entre em contato com o Administrador Geral do CampoPet.
            </p>
            <button
              type="button"
              onClick={() => logOut()}
              className="mt-5 inline-flex items-center gap-2 rounded-lg bg-[#3D4C20] px-4 py-2 text-sm font-medium text-[#FFFDF7] cursor-pointer"
            >
              <LogOut className="h-4 w-4" />
              Sair da conta
            </button>
          </div>
        </div>
        <OfflineIndicator />
      </ErrorBoundary>
    );
  }

  const pendingOrdersCount = storeOrders.filter(
    (o) => o.status === 'aguardando_pagamento',
  ).length;

  const dismissOrderPopup = (orderId: string) => {
    dismissedPopupIdsRef.current.add(orderId);
    setOrderPopupQueue((prev) => prev.filter((o) => o.id !== orderId));
  };

  const handleAcceptPopupOrder = async (ord: StoreOrder) => {
    if (!activeStoreId || isDemoReadonly) return;
    try {
      await updateDoc(doc(db, 'stores', activeStoreId, 'orders', ord.id), {
        status: 'em_preparo',
        updatedAt: serverTimestamp(),
      });
      dismissOrderPopup(ord.id);
      setSection('orders');
    } catch (err) {
      handleFirestoreError(
        err,
        OperationType.UPDATE,
        `stores/${activeStoreId}/orders/${ord.id}`,
      );
    }
  };

  const navItems: { id: AdminSection; label: string; icon: React.FC<{ className?: string }> }[] = [
    { id: 'dashboard', label: 'Painel Inicial', icon: LayoutDashboard },
    {
      id: 'orders',
      label: pendingOrdersCount > 0 ? `Pedidos (${pendingOrdersCount})` : 'Pedidos',
      icon: ShoppingBag,
    },
    { id: 'customers', label: 'Clientes & Animais', icon: Users },
    { id: 'catalog', label: 'Catálogo & Fiscais', icon: Package },
    { id: 'stock', label: 'Estoque & Lotes', icon: Boxes },
    { id: 'controlled', label: 'Controle Especial', icon: FileCheck2 },
    { id: 'settings', label: 'Configurações', icon: Settings },
  ];

  const storeTitle = mainSettings?.storeName || currentStore?.name || 'CampoPet';
  const storeLocation = mainSettings?.cityUf || currentStore?.cityUf || 'Agropecuária e Pet Shop';

  return (
    <ErrorBoundary>
      <div className="min-h-screen bg-[#FAF6EC] flex flex-col lg:flex-row">
        {/* Barra lateral desktop */}
        <aside className="hidden lg:flex lg:w-64 lg:flex-col lg:border-r lg:border-[#DFD6BE] lg:bg-[#FFFDF7]">
          <div className="border-b border-[#DFD6BE] px-5 py-5">
            <p className="text-lg font-bold tracking-tight text-[#3D4C20] whitespace-nowrap">
              CampoPet
            </p>
            <p className="mt-0.5 truncate text-xs font-medium text-[#2C3618]">
              {storeTitle}
            </p>
            <p className="truncate text-[11px] text-[#4E5C2E]">
              {storeLocation}
            </p>
          </div>

          <nav className="flex-1 space-y-1 p-3">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleNavigate(item.id)}
                  className={`flex w-full items-center gap-3 rounded-lg px-3.5 py-2.5 text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
                    active
                      ? 'bg-[#3D4C20] text-[#FFFDF7]'
                      : 'text-[#4E5C2E] hover:bg-[#F1EBDB] hover:text-[#2C3618]'
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  {item.label}
                </button>
              );
            })}
          </nav>

          <div className="border-t border-[#DFD6BE] p-4 space-y-3">
            {workspaceBaseRole === 'admin' && (
              <div>
                <label className="block text-[11px] font-medium text-[#4E5C2E]">
                  Testar visão por perfil
                </label>
                <select
                  value={simulatedRole || 'admin'}
                  onChange={(e) => {
                    const val = e.target.value as UserRole;
                    setSimulatedRole(val === 'admin' ? null : val);
                  }}
                  className="mt-1 w-full rounded-md border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-1.5 text-xs text-[#2C3618]"
                >
                  <option value="admin">Administrador da Loja (real)</option>
                  <option value="manager">Gerente (simular)</option>
                  <option value="cashier">Vendedor / Caixa (simular)</option>
                </select>
              </div>
            )}

            <div className="flex items-center justify-between gap-2 text-xs">
              <div className="min-w-0">
                <p className="truncate font-semibold text-[#2C3618]">
                  {userProfile.displayName}
                </p>
                <p className="truncate text-[#4E5C2E]">
                  {isDemoReadonly
                    ? 'Visitante · Somente leitura'
                    : ROLE_LABELS[effectiveRole]}
                </p>
              </div>
              <button
                type="button"
                onClick={() => logOut()}
                title="Sair"
                className="rounded-lg p-2 text-[#4E5C2E] hover:bg-[#F1EBDB] hover:text-[#964427] cursor-pointer"
              >
                <LogOut className="h-4 w-4" />
              </button>
            </div>
          </div>
        </aside>

        {/* Conteudo principal */}
        <div className="flex-1 flex flex-col min-w-0">
          <header className="border-b border-[#DFD6BE] bg-[#FFFDF7] px-4 py-3.5 sm:px-6">
            <div className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-3 min-w-0">
                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(true)}
                  aria-label="Abrir menu"
                  className="rounded-lg border border-[#DFD6BE] p-2 text-[#2C3618] lg:hidden cursor-pointer"
                >
                  <Menu className="h-4 w-4" />
                </button>
                <span className="truncate text-sm font-semibold text-[#2C3618]">
                  {storeTitle} · {currentStore?.isDemo ? 'Ambiente de Demonstração' : 'Estoque & Fiscal Independente'}
                </span>
              </div>

              <div className="flex items-center gap-2.5 shrink-0">
                <PWAInstallButton />
                <span className="hidden sm:inline text-xs text-[#4E5C2E] whitespace-nowrap">
                  {isDemoReadonly ? 'Demonstração (Leitura)' : ROLE_LABELS[effectiveRole]}
                </span>
              </div>
            </div>
          </header>

          {/* Menu lateral mobile */}
          {mobileMenuOpen && (
            <div className="fixed inset-0 z-50 flex lg:hidden">
              <div
                className="fixed inset-0 bg-black/40"
                onClick={() => setMobileMenuOpen(false)}
              />
              <div className="relative z-10 flex w-72 flex-col bg-[#FFFDF7] p-4">
                <div className="flex items-center justify-between border-b border-[#DFD6BE] pb-3">
                  <span className="font-bold text-[#3D4C20]">{storeTitle}</span>
                  <button
                    type="button"
                    onClick={() => setMobileMenuOpen(false)}
                    className="p-1 text-[#4E5C2E]"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
                <nav className="mt-3 flex-1 space-y-1">
                  {navItems.map((item) => {
                    const Icon = item.icon;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => handleNavigate(item.id)}
                        className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium ${
                          section === item.id
                            ? 'bg-[#3D4C20] text-[#FFFDF7]'
                            : 'text-[#4E5C2E]'
                        }`}
                      >
                        <Icon className="h-4 w-4" />
                        {item.label}
                      </button>
                    );
                  })}
                </nav>
                <button
                  type="button"
                  onClick={() => logOut()}
                  className="mt-4 flex items-center gap-2 rounded-lg border border-[#DFD6BE] px-3 py-2 text-xs font-medium text-[#964427]"
                >
                  <LogOut className="h-4 w-4" />
                  Sair da conta
                </button>
              </div>
            </div>
          )}

          <main className="mx-auto w-full max-w-7xl flex-1 p-4 sm:p-6 space-y-6">
            {isDemoPresenter && (
              <div className="flex flex-col gap-3 rounded-xl border border-[#964427]/30 bg-[#F8E9DF] px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-start gap-2.5">
                  <Presentation className="mt-0.5 h-4 w-4 shrink-0 text-[#964427]" />
                  <div>
                    <p className="text-xs font-bold text-[#964427]">
                      Modo Apresentação · Loja Demonstração (dados fictícios isolados)
                    </p>
                    <p className="text-xs text-[#2C3618]">
                      Você pode simular vendas, ajustes de estoque, cadastros e perfis sem tocar nos dados fiscais das lojas assinantes.
                    </p>
                    {demoNotice && (
                      <p className="mt-1 text-xs font-semibold text-[#3D4C20]">
                        {demoNotice}
                      </p>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={handleSwitchToCustomerFromMerchant}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#3D4C20]/30 bg-[#FFFDF7] px-3 py-1.5 text-xs font-medium text-[#3D4C20] hover:bg-[#FAF6EC] cursor-pointer whitespace-nowrap"
                  >
                    <ShoppingBag className="h-3.5 w-3.5" />
                    Ver tela do Cliente
                  </button>
                  <button
                    type="button"
                    disabled={resettingDemo}
                    onClick={handleResetDemoData}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#964427]/30 bg-[#FFFDF7] px-3 py-1.5 text-xs font-medium text-[#964427] hover:bg-[#FAF6EC] disabled:opacity-60 cursor-pointer whitespace-nowrap"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    {resettingDemo ? 'Restaurando...' : 'Restaurar dados demo'}
                  </button>
                  <button
                    type="button"
                    onClick={handleExitDemoPresenter}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3 py-1.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer whitespace-nowrap"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    Voltar ao Administrador Geral
                  </button>
                </div>
              </div>
            )}

            {isDemoReadonly && (
              <div className="flex flex-col gap-3 rounded-xl border border-[#556B2F]/35 bg-[#EBF0DB] px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-start gap-2.5">
                  <Eye className="mt-0.5 h-4 w-4 shrink-0 text-[#3D4C20]" />
                  <div>
                    <p className="text-xs font-bold text-[#3D4C20]">
                      Demonstração CampoPet (Somente leitura)
                    </p>
                    <p className="text-xs text-[#2C3618]">
                      Os registros exibidos são fictícios para apresentação. Para testar gravações ou acessar sua unidade, solicite convite ao Administrador Geral.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleExitDemoReadonlyPreview}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3 py-1.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer whitespace-nowrap shrink-0"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  Sair da demonstração
                </button>
              </div>
            )}

            {needsSeed && effectiveRole === 'admin' && (
              <div className="flex flex-col gap-3 rounded-xl border border-[#556B2F]/30 bg-[#EBF0DB] p-5 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <h2 className="flex items-center gap-2 text-base font-semibold text-[#3D4C20]">
                    <Sparkles className="h-4 w-4" />
                    Unidade pronta! Carregue o catálogo inicial desta loja
                  </h2>
                  <p className="mt-1 text-xs text-[#2C3618]">
                    Inicializa as 6 categorias, produtos, lotes FEFO e clientes apenas dentro do estoque e ambiente fiscal independente desta unidade.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={seeding}
                  onClick={handleSeedDatabase}
                  className="rounded-lg bg-[#3D4C20] px-4 py-2.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {seeding
                    ? 'Carregando dados...'
                    : 'Carregar dados iniciais da loja'}
                </button>
              </div>
            )}

            {loadingData ? (
              <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center text-sm text-[#4E5C2E]">
                Sincronizando dados isolados da unidade...
              </div>
            ) : (
              <Suspense
                fallback={
                  <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center text-sm text-[#4E5C2E]">
                    Carregando seção...
                  </div>
                }
              >
                {section === 'dashboard' && (
                  <DashboardHome
                    customers={customers}
                    products={products}
                    variants={variants}
                    batches={batches}
                    movements={movements}
                    pendingOrdersCount={pendingOrdersCount}
                    onNavigate={handleNavigate}
                  />
                )}

                {section === 'orders' && (
                  <OrdersView
                    storeId={activeStoreId}
                    orders={storeOrders}
                    readOnly={isDemoReadonly}
                    onRefresh={refreshActiveWorkspace}
                  />
                )}

                {section === 'customers' && (
                  <CustomersView
                    storeId={activeStoreId}
                    customers={customers}
                    effectiveRole={effectiveRole}
                    actorUid={firebaseUser.uid}
                    readOnly={isDemoReadonly}
                    onRefresh={refreshActiveWorkspace}
                  />
                )}

                {section === 'catalog' && (
                  <CatalogView
                    storeId={activeStoreId}
                    categories={categories}
                    products={products}
                    variants={variants}
                    effectiveRole={effectiveRole}
                    onRefresh={refreshActiveWorkspace}
                  />
                )}

                {section === 'stock' && (
                  <StockView
                    storeId={activeStoreId}
                    variants={variants}
                    batches={batches}
                    movements={movements}
                    actorUid={firebaseUser.uid}
                    actorName={userProfile.displayName}
                    initialTab={stockTab}
                    readOnly={isDemoReadonly}
                    onRefresh={refreshActiveWorkspace}
                  />
                )}

                {section === 'controlled' && (
                  <ControlledView
                    storeId={activeStoreId}
                    products={products}
                    variants={variants}
                    batches={batches}
                    customers={customers}
                    records={controlledRecords}
                    actorUid={firebaseUser.uid}
                    actorName={userProfile.displayName}
                    readOnly={isDemoReadonly}
                    onRefresh={refreshActiveWorkspace}
                  />
                )}

                {section === 'settings' && (
                  <SettingsAccessView
                    storeId={activeStoreId}
                    storeName={storeTitle}
                    mainSettings={mainSettings}
                    usersList={usersList}
                    storeInvites={storeInvites}
                    auditLogs={auditLogs}
                    effectiveRole={effectiveRole}
                    actorUid={firebaseUser.uid}
                    actorEmail={userProfile.email}
                    onRefresh={refreshActiveWorkspace}
                  />
                )}
              </Suspense>
            )}
          </main>
        </div>
      </div>

      {/* Pop-up de notificacao em tempo real ao receber novo pedido no sistema */}
      {orderPopupQueue.length > 0 && !isDemoReadonly && (
        <div
          role="alertdialog"
          aria-label="Novo pedido recebido"
          className="fixed bottom-5 right-5 z-50 w-[calc(100%-2.5rem)] max-w-sm rounded-xl border border-[#964427]/45 bg-[#FFFDF7] p-4 shadow-xl"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2 text-sm font-bold text-[#964427]">
              <BellRing className="h-4 w-4 shrink-0" />
              <span>
                Novo pedido recebido · {orderPopupQueue[0].orderNumber}
              </span>
            </div>
            <button
              type="button"
              onClick={() => dismissOrderPopup(orderPopupQueue[0].id)}
              aria-label="Fechar notificação"
              className="rounded p-1 text-[#4E5C2E] hover:bg-[#F1EBDB] cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="mt-2 space-y-1 text-xs text-[#2C3618]">
            <p className="font-semibold">
              {orderPopupQueue[0].customerName} ·{' '}
              <span className="tabular-nums">
                {formatBRL(orderPopupQueue[0].totalBrl)}
              </span>
            </p>
            <p className="line-clamp-2 text-[#4E5C2E]">
              {orderPopupQueue[0].itemsSummary}
            </p>
            <p className="text-[11px] text-[#4E5C2E]">
              {orderPopupQueue[0].fulfillmentType === 'retirada'
                ? 'Modalidade: Retirada na loja'
                : 'Modalidade: Entrega local'}
            </p>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => handleAcceptPopupOrder(orderPopupQueue[0])}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3 py-1.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer whitespace-nowrap"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              Aceitar e separar
            </button>
            <button
              type="button"
              onClick={() => {
                const id = orderPopupQueue[0].id;
                dismissOrderPopup(id);
                setSection('orders');
              }}
              className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-1.5 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer whitespace-nowrap"
            >
              Abrir Pedidos
            </button>
          </div>
        </div>
      )}

      <OfflineIndicator />
    </ErrorBoundary>
  );
}
