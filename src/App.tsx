import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  collection,
  doc,
  limit,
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
  Calculator,
  CheckCircle2,
  CreditCard,
  DollarSign,
  Eye,
  FileCheck2,
  FileSpreadsheet,
  LayoutDashboard,
  Lock,
  LogOut,
  Menu,
  Moon,
  Package,
  Scale,
  Settings,
  ShoppingBag,
  Sparkles,
  Sun,
  TrendingUp,
  Users,
  WifiOff,
  X,
} from 'lucide-react';
import { BrandLogo } from './components/BrandLogo.tsx';
import type { AdminSection } from './components/DashboardHome.tsx';
import { EntryModeSwitcher } from './components/EntryModeSwitcher.tsx';
import type { StockTab } from './components/StockView.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { LoginScreen } from './components/LoginScreen.tsx';
import { SupportContact } from './components/contracting/SupportContact.tsx';
import { OfflineIndicator } from './components/OfflineIndicator.tsx';
import { PWAInstallButton } from './components/PWAInstallButton.tsx';
import { UpgradePromptModal } from './components/UpgradePromptModal.tsx';
import { useBrowserBack } from './hooks/useBrowserBack.ts';
import { useOrdersListener } from './hooks/useOrdersListener.ts';
import { useStoreCatalogLoader } from './hooks/useStoreCatalogLoader.ts';
import { invalidateStoreCatalogCache } from './lib/catalogCache.ts';
import { isPlanPaymentReturn, readContractingLink, worksInAStore } from './lib/contracting.ts';
import { getTrialDaysRemaining } from './lib/entitlements.ts';
import { clearOfflineSnapshots } from './lib/offlineDb.ts';
import { formatOfflineSnapshotTimestamp } from './lib/offlineWorkspaceFallback.ts';
import { describePlanNotice } from './lib/planNotice.ts';
import { PLAN_CATALOG } from './lib/plans.ts';
import { parseStoreIdFromUrl } from './lib/storeLink.ts';
import {
  formatBRL,
  normalizeEmail,
  sortNewestOrders,
} from './lib/utils.ts';

const BillingPlanView = lazy(() =>
  import('./components/BillingPlanView.tsx').then((m) => ({
    default: m.BillingPlanView,
  })),
);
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
const DemoPresenterStudio = lazy(() =>
  import('./components/DemoPresenterStudio.tsx').then((m) => ({
    default: m.DemoPresenterStudio,
  })),
);
const PublicStorefrontShell = lazy(() =>
  import('./components/PublicStorefrontShell.tsx').then((m) => ({
    default: m.PublicStorefrontShell,
  })),
);
const CustomersView = lazy(() =>
  import('./components/CustomersView.tsx').then((m) => ({ default: m.CustomersView })),
);
const DashboardHome = lazy(() =>
  import('./components/DashboardHome.tsx').then((m) => ({ default: m.DashboardHome })),
);
const FinancialView = lazy(() =>
  import('./components/FinancialView.tsx').then((m) => ({
    default: m.FinancialView,
  })),
);
const FiscalAlertsBar = lazy(() =>
  import('./components/fiscal/FiscalAlertsBar.tsx').then((m) => ({
    default: m.FiscalAlertsBar,
  })),
);
const InboundNoticePopup = lazy(() =>
  import('./components/fiscal/InboundNoticePopup.tsx').then((m) => ({
    default: m.InboundNoticePopup,
  })),
);
const FiscalHubView = lazy(() =>
  import('./components/FiscalHubView.tsx').then((m) => ({
    default: m.FiscalHubView,
  })),
);
const OrdersView = lazy(() =>
  import('./components/OrdersView.tsx').then((m) => ({ default: m.OrdersView })),
);
const PdvPosView = lazy(() =>
  import('./components/PdvPosView.tsx').then((m) => ({ default: m.PdvPosView })),
);
const ContractingPage = lazy(() =>
  import('./components/contracting/ContractingPage.tsx').then((m) => ({
    default: m.ContractingPage,
  })),
);
const PlansShowcasePage = lazy(() =>
  import('./components/PlansShowcasePage.tsx').then((m) => ({
    default: m.PlansShowcasePage,
  })),
);
const ProAnalyticsView = lazy(() =>
  import('./components/ProAnalyticsView.tsx').then((m) => ({
    default: m.ProAnalyticsView,
  })),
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
  acceptInviteViaServer,
  ApiEntitlementError,
  bootstrapDemoSaasViaServer,
  fetchOrgBillingOverview,
  simulateDemoPlanViaServer,
  startPublicStoreCatalog,
  toggleAddonViaServer,
  updateOrderStatusViaServer,
  type OrgBillingOverviewResponse,
} from './lib/apiClient.ts';
import { classifyError } from './lib/errorHandling.ts';
import { describeFiscalOutcome } from './lib/fiscalAutomation.ts';
import { issueOrResumeOrderNote, type OrderNoteRecipient } from './lib/fiscalEmission.ts';
import {
  auth,
  db,
  handleFirestoreError,
  logOut as endSession,
  OperationType,
  signInWithGoogle,
} from './lib/firebase.ts';
import { forgetPushDevice } from './lib/pushNotifications.ts';
import type * as PublicDemoDataModule from './lib/publicDemoData.ts';
import {
  trackedGetDoc,
  trackedGetDocs,
} from './lib/queryMetrics.ts';
import {
  DEMO_STORE_ID,
  ROLE_LABELS,
  type AddonId,
  type BillingCycle,
  type FeatureKey,
  type PlanId,
  type StoreInvite,
  type StoreOrder,
  type StoreTenant,
  type UserProfile,
  type UserRole,
} from './types/domain.ts';

// Quem abre o link de uma loja já começa a baixar a vitrine e o catálogo, sem esperar a conta ser conferida.
const linkedStoreId = parseStoreIdFromUrl(window.location.search, window.location.pathname);
if (linkedStoreId) {
  startPublicStoreCatalog(linkedStoreId);
  void import('./components/PublicStorefrontShell.tsx').catch(() => undefined);
}

const PublicPageFallback = () => (
  <div className="flex min-h-screen items-center justify-center bg-[#FAF6EC]">
    <p className="text-sm font-medium text-[#4E5C2E]">Carregando…</p>
  </div>
);

export default function App() {
  const [authReady, setAuthReady] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [simulatedRole, setSimulatedRole] = useState<UserRole | null>(null);

  const [isReturningToPlan] = useState(() => isPlanPaymentReturn(window.location.search));
  const [requestedSection, setSection] = useState<AdminSection>(isReturningToPlan ? 'billing' : 'dashboard');
  const [stockTab, setStockTab] = useState<StockTab>('balances');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [loadingSuperAdmin, setLoadingSuperAdmin] = useState(false);
  const [seeding, setSeeding] = useState(false);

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
  const [switchingDemoPlan, setSwitchingDemoPlan] = useState(false);
  const [demoNotice, setDemoNotice] = useState<string | null>(null);

  // Pedidos do cliente (compartilhados entre loader de demo e listener em tempo real)
  const [customerOrders, setCustomerOrders] = useState<StoreOrder[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  // Loja da notificação em que a pessoa tocou: a janela de notas abre nela. Vazio quando não há pedido em aberto.
  const [inboundRequest, setInboundRequest] = useState(() =>
    typeof window === 'undefined' ? '' : new URLSearchParams(window.location.search).get('notas') || '',
  );
  const [inboundRefresh, setInboundRefresh] = useState(0);
  const [hubInboundSignal, setHubInboundSignal] = useState(0);

  const [showPlansInfo, setShowPlansInfo] = useState(false);
  // Contratação de uma loja nova: aberta pela página de planos, pelo link ou na volta do pagamento.
  const [contracting, setContracting] = useState(() => readContractingLink(window.location.search));
  const isContracting = useRef(false);
  isContracting.current = contracting !== null;
  const [publicDemoMode, setPublicDemoMode] = useState<'none' | 'customer' | 'pdv'>('none');
  const [publicDemoBundle, setPublicDemoBundle] = useState<typeof PublicDemoDataModule | null>(null);
  const [publicStorefrontId, setPublicStorefrontId] = useState<string | null>(linkedStoreId);
  const [storefrontAuthLoading, setStorefrontAuthLoading] = useState(false);

  // Carrega o dataset de demonstração pública apenas quando o visitante abre uma demo
  useEffect(() => {
    if (publicDemoMode === 'none' || publicDemoBundle) return;
    let cancelled = false;
    void import('./lib/publicDemoData.ts').then((mod) => {
      if (!cancelled) setPublicDemoBundle(mod);
    });
    return () => {
      cancelled = true;
    };
  }, [publicDemoMode, publicDemoBundle]);

  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      return localStorage.getItem('campopet_theme') === 'dark' ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  });

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.classList.toggle('dark', theme === 'dark');
    }
    try {
      localStorage.setItem('campopet_theme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  const [orgBilling, setOrgBilling] = useState<OrgBillingOverviewResponse | null>(null);
  const [loadingBilling, setLoadingBilling] = useState(false);
  const [selectedBranchStoreId, setSelectedBranchStoreId] = useState<string>('');
  const [entitlementModal, setEntitlementModal] = useState<{
    open: boolean;
    title?: string;
    reason: string;
    upgradePlanId?: PlanId;
    addonId?: AddonId;
    current?: number;
    limit?: number;
  } | null>(null);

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
    effectiveRole === 'cashier' ||
    effectiveRole === 'stockist';

  // Financeiro e Multi-Loja leem dados que as regras só abrem para a gerência e para a visita à demonstração.
  const isManagement = effectiveRole === 'admin' || effectiveRole === 'manager' || isDemoReadonly;
  const openableSection = (id: AdminSection): AdminSection => (isManagement || (id !== 'financial' && id !== 'pro') ? id : 'dashboard');
  const section = openableSection(requestedSection);

  const handleEntitlementError = useCallback((err: ApiEntitlementError) => {
    setEntitlementModal({
      open: true,
      title: 'Recurso ou cota do plano',
      reason: err.userMessage || err.message,
      upgradePlanId: err.upgradePlanId,
      addonId: err.addonId,
      current: err.current,
      limit: err.limit,
    });
  }, []);

  const refreshOrgBilling = useCallback(async (storeId: string, checkPayment = false) => {
    if (!storeId) return;
    setLoadingBilling(true);
    try {
      const overview = await fetchOrgBillingOverview(storeId, checkPayment);
      setOrgBilling(overview);
    } catch {
      // Silencioso em modo offline/somente leitura
    } finally {
      setLoadingBilling(false);
    }
  }, []);

  const activeStoreId = isDemoReadonly
    ? DEMO_STORE_ID
    : isDemoPresenter
      ? selectedBranchStoreId || DEMO_STORE_ID
      : selectedBranchStoreId || userProfile?.storeId || '';

  const {
    loadingData: loadingWorkspaceData,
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
    offlineSnapshotAt,
    loadCustomerDemoData,
    loadSectionOnDemand,
    loadStoreWorkspaceData,
    resetLoadedSections,
    clearWorkspaceState,
  } = useStoreCatalogLoader({
    orgIdFallback: orgBilling?.organization?.id || '',
    refreshOrgBilling,
    setCustomerOrders,
  });

  const loadingData = loadingSuperAdmin || loadingWorkspaceData;

  const {
    storeOrders,
    extraStoreOrders,
    hasMoreOrders,
    loadingMoreOrders,
    orderPopupQueue,
    dismissOrderPopup,
    handleLoadMoreOrders,
    clearOrdersState,
  } = useOrdersListener({
    authReady,
    firebaseUid: firebaseUser?.uid ?? null,
    activeStoreId,
    isStoreStaff,
    isDemoReadonly,
    demoMode,
    currentStoreId: currentStore?.id ?? null,
    currentStoreStatus: currentStore?.status ?? null,
    setCustomerOrders,
    onActionError: setActionError,
  });

  const loadSuperAdminData = useCallback(async ({ isUpdate = false } = {}) => {
    // Atualizar não fecha a tela: a mensagem do que acabou de ser feito continua nela.
    if (!isUpdate) setLoadingSuperAdmin(true);
    try {
      const [storesSnap, invitesSnap, usersSnap] = await Promise.all([
        trackedGetDocs(query(collection(db, 'stores'), orderBy('name'), limit(50)), {
          module: 'superAdmin',
          logicalPath: 'stores',
        }),
        trackedGetDocs(query(collection(db, 'storeInvites'), limit(100)), {
          module: 'superAdmin',
          logicalPath: 'storeInvites',
        }),
        trackedGetDocs(query(collection(db, 'users'), orderBy('displayName'), limit(100)), {
          module: 'superAdmin',
          logicalPath: 'users',
        }),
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
      setLoadingSuperAdmin(false);
    }
  }, [setUsersList]);

  useEffect(() => {
    let wasSignedIn = false;
    const unsub = onAuthStateChanged(auth, async (user) => {
      setFirebaseUser(user);
      if (user) wasSignedIn = true;
      if (!user) {
        // Clear all tenant state and caches on logout to prevent cross-user/cross-store flashes.
        setUserProfile(null);
        setSimulatedRole(null);
        setSelectedBranchStoreId('');
        setStoresList([]);
        setPlatformInvites([]);
        setOrgBilling(null);
        setDemoMode('none');
        setDemoAvailable(false);
        setDemoNotice(null);
        setActionError(null);
        clearOrdersState();
        clearWorkspaceState();
        setAuthReady(true);
        if (wasSignedIn) {
          wasSignedIn = false;
          await clearOfflineSnapshots();
          // Recomeçar tira da memória o que era da conta. Na contratação, a pessoa só troca de conta e continua o que preencheu.
          if (!isContracting.current) window.location.reload();
        }
        return;
      }

      try {
        const emailLower = normalizeEmail(user.email || '');
        const token = await user.getIdTokenResult().catch(() => null);
        const hasSuperAdminClaim = token?.claims.super_admin === true && user.emailVerified;

        const userRef = doc(db, 'users', user.uid);
        const snap = await trackedGetDoc(userRef, 'authProfile');
        let profile: UserProfile;

        // O convite vale uma vez, e quem confere é o servidor.
        const acceptOpenInvite = async (usedInviteId: string): Promise<UserProfile | null> => {
          if (!emailLower || !user.emailVerified) return null;
          const invSnap = await trackedGetDocs(
            query(
              collection(db, 'storeInvites'),
              where('email', '==', emailLower),
              where('active', '==', true),
              limit(10),
            ),
            'authProfile',
          );
          for (const invite of invSnap.docs) {
            if (invite.get('active') !== true || invite.id === usedInviteId) continue;
            try {
              const accepted = (await acceptInviteViaServer(invite.id)).profile;
              setActionError(null);
              return accepted;
            } catch (err) {
              setActionError(classifyError(err).userMessage);
            }
          }
          return null;
        };

        if (!snap.exists()) {
          if (hasSuperAdminClaim) {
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
            const invited = await acceptOpenInvite('');
            if (invited) profile = invited;
            else {
              const customer = {
                uid: user.uid,
                email: emailLower,
                displayName: user.displayName || emailLower || 'Usuário',
                role: 'customer' as const,
                storeId: '',
                inviteId: '',
                active: true,
              };
              await setDoc(userRef, { ...customer, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
              profile = { id: user.uid, ...customer };
            }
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

          if (hasSuperAdminClaim && (profile.role !== 'super_admin' || profile.storeId !== '')) {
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
          } else if (profile.role === 'customer' || !profile.active) {
            profile = (await acceptOpenInvite(profile.inviteId)) ?? profile;
          }
        }

        setUserProfile(profile);
        setPublicDemoMode('none');
        setShowPlansInfo(false);
        setAuthReady(true);

        if (profile.role === 'super_admin') {
          await loadSuperAdminData();
        } else if (profile.active && profile.storeId && profile.role !== 'customer') {
          // A falha já foi registrada, e a tela de loja indisponível a explica.
          await loadStoreWorkspaceData(profile.storeId, profile.role).catch(() => undefined);
        } else {
          let isDemoOpen = false;
          try {
            const demoSnap = await trackedGetDoc(doc(db, 'stores', DEMO_STORE_ID), 'authProfile');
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
            profile.active &&
            profile.role === 'customer' &&
            profile.storeId === DEMO_STORE_ID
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
  }, [clearOrdersState, clearWorkspaceState, loadCustomerDemoData, loadStoreWorkspaceData, loadSuperAdminData]);

  const refreshActiveWorkspace = useCallback(async () => {
    if (!activeStoreId) return;
    invalidateStoreCatalogCache(activeStoreId);
    await loadStoreWorkspaceData(activeStoreId, effectiveRole, {
      allowSuperAdminDemo: isDemoPresenter,
      readOnlyPreview: isDemoReadonly,
      forceRefresh: true,
      initialSection: section,
    });
  }, [
    activeStoreId,
    effectiveRole,
    isDemoPresenter,
    isDemoReadonly,
    loadStoreWorkspaceData,
    section,
  ]);

  const handleSeedDatabase = async () => {
    if (!firebaseUser || !userProfile || !activeStoreId || !currentStore) {
      return;
    }
    setSeeding(true);
    try {
      const { createInitialCategories, seedDemoDatabase } = await import('./lib/seedData.ts');
      if (currentStore.isDemo) {
        await seedDemoDatabase(
          activeStoreId,
          currentStore.name,
          currentStore.cityUf,
          firebaseUser.uid,
          userProfile.displayName,
          userProfile.email,
        );
      } else {
        await createInitialCategories(activeStoreId);
      }
      setNeedsSeed(false);
      await refreshActiveWorkspace();
    } catch (err) {
      setActionError(classifyError(err).userMessage);
    } finally {
      setSeeding(false);
    }
  };

  const handleOpenDemoPresenter = async () => {
    if (!firebaseUser || !userProfile || !isSuperAdmin) return;
    setOpeningDemo(true);
    setDemoNotice(null);
    setSelectedBranchStoreId('');
    try {
      const { ensureAndSeedDemoStore } = await import('./lib/seedData.ts');
      await ensureAndSeedDemoStore(
        firebaseUser.uid,
        userProfile.email,
        userProfile.displayName,
        false,
      );
      try {
        await bootstrapDemoSaasViaServer(DEMO_STORE_ID, false);
      } catch {
        // Nao bloqueia abertura caso servidor ainda esteja aquecendo
      }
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
    setSelectedBranchStoreId('');
    try {
      const { ensureAndSeedDemoStore } = await import('./lib/seedData.ts');
      await ensureAndSeedDemoStore(
        firebaseUser.uid,
        userProfile.email,
        userProfile.displayName,
        true,
      );
      await bootstrapDemoSaasViaServer(DEMO_STORE_ID, true);
      invalidateStoreCatalogCache(DEMO_STORE_ID);
      setDemoNotice(
        'Dados fictícios da Loja Demonstração restaurados com sucesso.',
      );
      if (demoMode === 'customer_demo') {
        await loadCustomerDemoData(DEMO_STORE_ID, firebaseUser.uid, true);
      } else {
        await loadStoreWorkspaceData(DEMO_STORE_ID, effectiveRole, {
          allowSuperAdminDemo: true,
          forceRefresh: true,
          initialSection: section,
        });
      }
    } catch (err) {
      setActionError(classifyError(err).userMessage);
    } finally {
      setResettingDemo(false);
    }
  };

  const handleSimulateDemoScenario = async (
    planId: PlanId,
    status: 'active' | 'trialing',
    cycle: BillingCycle,
    addons?: Partial<Record<AddonId, number>>,
  ) => {
    if (!isDemoPresenter) return;
    setSwitchingDemoPlan(true);
    setActionError(null);
    try {
      await simulateDemoPlanViaServer(DEMO_STORE_ID, planId, status, cycle, addons);
      const wantsMultiStore =
        planId === 'pro' || Number(addons?.addon_extra_store || 0) > 0;
      const targetStoreId =
        wantsMultiStore && selectedBranchStoreId ? selectedBranchStoreId : DEMO_STORE_ID;
      if (!wantsMultiStore && selectedBranchStoreId) {
        setSelectedBranchStoreId('');
      }
      resetLoadedSections();
      await refreshOrgBilling(targetStoreId);
      await loadStoreWorkspaceData(targetStoreId, effectiveRole, {
        allowSuperAdminDemo: true,
        forceRefresh: true,
        initialSection: section,
      });

      const activeAddonNames = Object.entries(addons || {})
        .filter(([, q]) => Number(q) > 0)
        .map(([id]) => id.replace('addon_', '+'));
      const addonSuffix =
        activeAddonNames.length > 0 ? ` (${activeAddonNames.join(', ')})` : '';
      setDemoNotice(
        status === 'trialing'
          ? `Modo Trial de 20 dias ativado (recursos do plano Essential liberados sem cartão).`
          : `Cenário ativo: Plano ${PLAN_CATALOG[planId].name}${addonSuffix} · Ciclo ${cycle === 'annual' ? 'Anual' : 'Mensal'}.`,
      );
    } catch (err) {
      setActionError(classifyError(err).userMessage);
    } finally {
      setSwitchingDemoPlan(false);
    }
  };

  const handleExitDemoPresenter = async () => {
    setDemoMode('none');
    setSimulatedRole(null);
    setSelectedBranchStoreId('');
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
        const { ensureAndSeedDemoStore } = await import('./lib/seedData.ts');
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
    setHubInboundSignal(target === 'fiscal' && subTab === 'inbound' ? Date.now() : 0);
    if (target === 'stock' && subTab) {
      setStockTab(subTab as StockTab);
    }
    setMobileMenuOpen(false);
    if (activeStoreId) {
      void loadSectionOnDemand(
        target,
        activeStoreId,
        effectiveRole,
        isDemoReadonly,
        false,
        currentStore?.organizationId,
      );
    }
  };

  useBrowserBack(
    { storefrontId: publicStorefrontId, contracting, plans: showPlansInfo, demo: publicDemoMode, section },
    (screen) => {
      setPublicStorefrontId(screen.storefrontId);
      setContracting(screen.contracting);
      setShowPlansInfo(screen.plans);
      setPublicDemoMode(screen.demo);
      const shown = { ...screen, section: openableSection(screen.section) };
      if (shown.section !== section) handleNavigate(shown.section);
      return shown;
    },
  );

  const handleSelectBranchStore = async (targetStoreId: string) => {
    if (!targetStoreId || targetStoreId === activeStoreId) return;
    setInboundRequest((requested) => (requested === targetStoreId ? requested : ''));
    setSelectedBranchStoreId(targetStoreId);
    setSection('dashboard');
    await loadStoreWorkspaceData(targetStoreId, effectiveRole, {
      allowSuperAdminDemo: isDemoPresenter,
      readOnlyPreview: isDemoReadonly,
      forceRefresh: true,
    });
  };

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; storeId?: string; open?: boolean } | null;
      if (data?.type !== 'campopet:inbound') return;
      if (data.open) setInboundRequest(String(data.storeId || ''));
      else setInboundRefresh(Date.now());
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, []);

  // A notificação pode ser de outra unidade da mesma empresa.
  useEffect(() => {
    if (!isDemoReadonly && orgBilling?.stores.some((store) => store.id === inboundRequest)) void handleSelectBranchStore(inboundRequest);
  }, [inboundRequest, orgBilling, isDemoReadonly]);

  const logOut = async () => {
    await forgetPushDevice();
    await endSession();
    // Quem entrar depois neste navegador começa no painel, e não na tela da pessoa anterior.
    setSection('dashboard');
  };

  const combinedStoreOrders = React.useMemo(() => {
    if (extraStoreOrders.length === 0) return storeOrders;
    const map = new Map<string, StoreOrder>();
    for (const o of [...storeOrders, ...extraStoreOrders]) map.set(o.id, o);
    return sortNewestOrders(map.values());
  }, [storeOrders, extraStoreOrders]);

  if (!authReady) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-[#FAF6EC]">
        <BrandLogo size="lg" />
        <p className="text-sm font-medium text-[#4E5C2E]">
          Carregando...
        </p>
      </div>
    );
  }

  // Vitrine pública de um lojista específico (/?loja=<storeId> ou /loja/<storeId>)
  if (publicStorefrontId) {
    const handleRequestStorefrontGoogleSignIn = async (): Promise<boolean> => {
      setStorefrontAuthLoading(true);
      try {
        await signInWithGoogle();
        return true;
      } catch {
        return false;
      } finally {
        setStorefrontAuthLoading(false);
      }
    };

    return (
      <ErrorBoundary>
        <Suspense
          fallback={
            <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-[#FAF6EC]">
              <BrandLogo size="lg" />
              <p className="text-sm font-medium text-[#4E5C2E]">
                Carregando catálogo da loja...
              </p>
            </div>
          }
        >
          <PublicStorefrontShell
            storeId={publicStorefrontId}
            firebaseUser={firebaseUser}
            userProfile={userProfile}
            authLoading={storefrontAuthLoading}
            onRequestGoogleSignIn={handleRequestStorefrontGoogleSignIn}
            onExitToApp={() => setPublicStorefrontId(null)}
          />
        </Suspense>
        <OfflineIndicator />
      </ErrorBoundary>
    );
  }

  // Modo Demonstração público aberto para TODOS (sem exigir cadastro ou login)
  if (publicDemoMode !== 'none') {
    if (!publicDemoBundle) {
      return (
        <ErrorBoundary>
          <div className="flex min-h-screen items-center justify-center bg-[#FAF6EC]">
            <p className="text-sm font-medium text-[#4E5C2E]">
              Carregando demonstração...
            </p>
          </div>
          <OfflineIndicator />
        </ErrorBoundary>
      );
    }

    if (publicDemoMode === 'customer') {
      return (
        <ErrorBoundary>
          <Suspense
            fallback={
              <div className="flex min-h-screen items-center justify-center bg-[#FAF6EC]">
                <p className="text-sm font-medium text-[#4E5C2E]">
                  Abrindo vitrine de demonstração...
                </p>
              </div>
            }
          >
            <CustomerStorefrontView
              storeId={publicDemoBundle.PUBLIC_DEMO_STORE.id}
              storeTitle={publicDemoBundle.PUBLIC_DEMO_STORE.name}
              cityUf={publicDemoBundle.PUBLIC_DEMO_STORE.cityUf}
              storePhone={publicDemoBundle.PUBLIC_DEMO_STORE.contactPhone}
              categories={publicDemoBundle.PUBLIC_DEMO_CATEGORIES}
              products={publicDemoBundle.PUBLIC_DEMO_PRODUCTS}
              variants={publicDemoBundle.PUBLIC_DEMO_VARIANTS}
              orders={publicDemoBundle.PUBLIC_DEMO_ORDERS}
              subscriptions={publicDemoBundle.PUBLIC_DEMO_SUBSCRIPTIONS}
              demoAnimals={publicDemoBundle.PUBLIC_DEMO_ANIMALS}
              actorUid="public_demo"
              actorName="Visitante Demonstração"
              actorEmail="demo@campopet.app"
              isPresenter={false}
              publicDemo
              resettingDemo={false}
              onRefresh={async () => {}}
              onExit={() => {
                setPublicDemoMode('none');
                setShowPlansInfo(true);
              }}
            />
          </Suspense>
          <OfflineIndicator />
        </ErrorBoundary>
      );
    }

    return (
      <ErrorBoundary>
        <div className="min-h-screen bg-[#FAF6EC] flex flex-col">
          <header className="sticky top-0 z-20 border-b border-[#DFD6BE] bg-[#FFFDF7]/95 backdrop-blur px-4 py-3.5 sm:px-6">
            <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <BrandLogo size="md" />
                <span className="hidden sm:inline-flex items-center gap-1.5 text-xs font-semibold text-[#3D4C20]">
                  <Scale className="h-3.5 w-3.5" />
                  PDV Balança Demonstração
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <EntryModeSwitcher
                  active="plans"
                  onChange={(mode) => {
                    setPublicDemoMode('none');
                    setShowPlansInfo(mode === 'plans');
                  }}
                />
                <button
                  type="button"
                  onClick={() => setPublicDemoMode('customer')}
                  className="rounded-xl border border-[#3D4C20]/30 bg-[#EBF0DB] px-3 py-2 text-xs font-semibold text-[#2C3618] hover:bg-[#DFE8C6] cursor-pointer whitespace-nowrap"
                >
                  Vitrine Cliente
                </button>
              </div>
            </div>
          </header>

          <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6">
            <Suspense
              fallback={
                <div className="flex min-h-[300px] items-center justify-center">
                  <p className="text-sm font-medium text-[#4E5C2E]">
                    Carregando PDV com balança...
                  </p>
                </div>
              }
            >
              <PdvPosView
                storeId={publicDemoBundle.PUBLIC_DEMO_STORE.id}
                storeTitle={publicDemoBundle.PUBLIC_DEMO_STORE.name}
                storeCnpj={publicDemoBundle.PUBLIC_DEMO_STORE.cnpj}
                storeCityUf={publicDemoBundle.PUBLIC_DEMO_STORE.cityUf}
                variants={publicDemoBundle.PUBLIC_DEMO_VARIANTS}
                products={publicDemoBundle.PUBLIC_DEMO_PRODUCTS}
                batches={publicDemoBundle.PUBLIC_DEMO_BATCHES}
                customers={publicDemoBundle.PUBLIC_DEMO_CUSTOMERS}
                registerSessions={publicDemoBundle.PUBLIC_DEMO_REGISTER_SESSIONS}
                effectiveFeatures={[
                  'pdv_offline',
                  'bulk_fractioning',
                  'fefo_batches',
                  'peripherals_scale_thermal',
                  'fiscal_nfce_nfe',
                  'financial_module',
                  'crediario_caderneta',
                ]}
                actorUid="public_demo"
                actorName="Visitante Demonstração"
                publicDemo
                onEntitlementError={(err) => handleEntitlementError(err)}
                onNavigateToBilling={() => {
                  setPublicDemoMode('none');
                  setShowPlansInfo(true);
                }}
                onRefresh={async () => {}}
              />
            </Suspense>
          </main>
        </div>
        <OfflineIndicator />
      </ErrorBoundary>
    );
  }

  // Antes da tela de login: a pessoa entra com o Google no meio da contratação sem perder o que preencheu.
  if (contracting) {
    const accountStoreRole = !worksInAStore(userProfile) ? null : realRole === 'admin' ? 'admin' : 'staff';
    return (
      <ErrorBoundary>
        <Suspense fallback={<PublicPageFallback />}>
          <ContractingPage
            initialSelection={contracting.selection}
            initialContractId={contracting.contractId}
            accountEmail={firebaseUser && userProfile ? userProfile.email : null}
            accountStoreRole={accountStoreRole}
            onExit={() => {
              setContracting(null);
              setShowPlansInfo(true);
            }}
            onSignOut={logOut}
            onEnterStore={() => window.location.replace('/')}
          />
        </Suspense>
        <OfflineIndicator />
      </ErrorBoundary>
    );
  }

  const canContract = !worksInAStore(userProfile);
  if (showPlansInfo && canContract) {
    return (
      <ErrorBoundary>
        <Suspense fallback={<PublicPageFallback />}>
          <PlansShowcasePage
            onBack={() => setShowPlansInfo(false)}
            onContract={(selection) => setContracting({ selection, contractId: '' })}
            onOpenPublicCustomerDemo={() => setPublicDemoMode('customer')}
            onOpenPublicPdvDemo={() => setPublicDemoMode('pdv')}
          />
        </Suspense>
        <OfflineIndicator />
      </ErrorBoundary>
    );
  }

  if (!firebaseUser || !userProfile) {
    return (
      <ErrorBoundary>
        <LoginScreen onOpenPlansInfo={() => setShowPlansInfo(true)} />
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
              storePhone={currentStore?.contactPhone}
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
              <BrandLogo size="lg" />
              <p className="mt-2 truncate text-xs text-[#4E5C2E]">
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
                <div className="flex items-center gap-2.5 min-w-0">
                  <BrandLogo size="sm" className="lg:hidden" />
                  <span className="truncate text-sm font-semibold text-[#2C3618]">
                    Painel do Administrador Geral
                  </span>
                </div>
                <div className="flex items-center gap-2.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
                    aria-label={theme === 'dark' ? 'Ativar tema claro' : 'Ativar tema escuro'}
                    className="rounded-lg border border-[#DFD6BE] p-2 text-[#2C3618] hover:bg-[#F1EBDB] dark:border-[#323A27] dark:text-[#F4F1E6] dark:hover:bg-[#242C1B] cursor-pointer"
                  >
                    {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
                  </button>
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
                    onRefresh={() => loadSuperAdminData({ isUpdate: true })}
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
              {ROLE_LABELS[userProfile.role]}). Peça o convite a quem administra a loja. Se a loja ainda não usa o CampoPet, contrate um plano.
            </p>
            {actionError && (
              <p role="alert" className="mt-3 rounded-lg bg-[#F8E9DF] px-3 py-2 text-sm font-medium text-[#964427]">
                {actionError}
              </p>
            )}
            <div className="mt-5 flex flex-col gap-2.5">
              {canContract && (
                <button
                  type="button"
                  onClick={() => setShowPlansInfo(true)}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-[#3D4C20] bg-[#EBF0DB] px-4 py-2.5 text-sm font-semibold text-[#2C3618] hover:bg-[#DFE7C8] cursor-pointer"
                >
                  <CreditCard className="h-4 w-4" />
                  Ver planos, contratar ou acompanhar o pedido
                </button>
              )}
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
    const isSuspended = currentStore?.status === 'suspended' || orgBilling?.isStoreSuspended;
    // Suspensa por falta de pagamento, a loja paga por aqui e volta a funcionar.
    const canPayHere = effectiveRole === 'admin' && orgBilling !== null;
    return (
      <ErrorBoundary>
        <div className="flex min-h-screen flex-col items-center justify-center gap-5 bg-[#FAF6EC] p-6 dark:bg-[#141710]">
          <div className="w-full max-w-md rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6 text-center">
            <h1 className="text-xl font-bold text-[#964427]">
              {isSuspended ? 'Unidade temporariamente suspensa' : 'Unidade indisponível'}
            </h1>
            <p className="mt-2 text-sm text-[#4E5C2E]">
              O acesso da loja vinculada à conta <strong>{userProfile.email}</strong> está indisponível no momento. Entre em contato com o CampoPet.
              {canPayHere && ' O plano continua à mão abaixo.'}
            </p>
            {orgBilling?.suspensionReason && (
              <p className="mt-3 whitespace-pre-line rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3 text-left text-sm text-[#2C3618]">
                <strong>Motivo:</strong> {orgBilling.suspensionReason}
              </p>
            )}
            {/* A tela do plano, logo abaixo, já mostra os contatos. */}
            {!canPayHere && <SupportContact className="mt-3 text-sm text-[#2C3618]" />}
            <button
              type="button"
              onClick={() => logOut()}
              className="mt-5 inline-flex items-center gap-2 rounded-lg bg-[#3D4C20] px-4 py-2 text-sm font-medium text-[#FFFDF7] cursor-pointer"
            >
              <LogOut className="h-4 w-4" />
              Sair da conta
            </button>
          </div>
          {canPayHere && (
            <div className="w-full max-w-6xl">
              <Suspense fallback={null}>
                <BillingPlanView
                  storeId={activeStoreId}
                  overview={orgBilling}
                  loading={loadingBilling}
                  isOwner
                  isReturning={isReturningToPlan}
                  onRefresh={(checkPayment) => refreshOrgBilling(activeStoreId, checkPayment)}
                  onUpdated={refreshActiveWorkspace}
                />
              </Suspense>
            </div>
          )}
        </div>
        <OfflineIndicator />
      </ErrorBoundary>
    );
  }

  // Quem opera o caixa só vê o aviso que já parou a loja; os de vencimento vão para quem administra.
  const currentPlanNotice = orgBilling && !currentStore?.isDemo && section !== 'billing' ? describePlanNotice(orgBilling.subscription) : null;
  const planNotice = currentPlanNotice?.isBlocked || effectiveRole === 'admin' || effectiveRole === 'manager' ? currentPlanNotice : null;

  const pendingOrdersCount = combinedStoreOrders.filter(
    (o) => o.status === 'aguardando_pagamento',
  ).length;

  const handleAcceptPopupOrder = async (ord: StoreOrder) => {
    if (!activeStoreId || isDemoReadonly) return;
    setActionError(null);
    try {
      await updateOrderStatusViaServer(ord.id, activeStoreId, 'em_preparo');
      dismissOrderPopup(ord.id);
      setSection('orders');
    } catch (err) {
      const classified = classifyError(err);
      setActionError(classified.userMessage);
    }
  };

  const effectiveFeatures: FeatureKey[] = orgBilling?.quotas.features || [
    'pdv_offline',
    'bulk_fractioning',
    'fefo_batches',
    'customers_pets',
    'register_cash_control',
    'basic_reports',
    'crediario_caderneta',
  ];
  const hasFiscalFeature = effectiveFeatures.includes('fiscal_nfce_nfe');
  const hasCrediarioFeature =
    effectiveFeatures.includes('crediario_caderneta') ||
    effectiveFeatures.includes('financial_module');
  const hasFinancialFeature = effectiveFeatures.includes('financial_module');
  const hasProMultiStore = effectiveFeatures.includes('multi_store');
  const hasTaxAudit = effectiveFeatures.includes('tax_audit_intelligence');
  const hasAdvancedReports = effectiveFeatures.includes('advanced_reports');

  const allSections: {
    id: AdminSection;
    label: string;
    icon: React.FC<{ className?: string }>;
    locked?: boolean;
  }[] = [
    { id: 'dashboard', label: 'Painel Inicial', icon: LayoutDashboard },
    { id: 'pdv', label: 'PDV Balcão', icon: Calculator },
    {
      id: 'orders',
      label: pendingOrdersCount > 0 ? `Pedidos (${pendingOrdersCount})` : 'Pedidos',
      icon: ShoppingBag,
    },
    { id: 'customers', label: 'Clientes & Animais', icon: Users },
    { id: 'catalog', label: 'Catálogo & NCM', icon: Package },
    { id: 'stock', label: 'Estoque & Lotes', icon: Boxes },
    { id: 'controlled', label: 'Controle Especial', icon: FileCheck2 },
    {
      id: 'fiscal',
      label: 'Fiscal (NFC-e/NF-e)',
      icon: FileSpreadsheet,
      locked: !hasFiscalFeature,
    },
    {
      id: 'financial',
      label: 'Caderneta & Financeiro',
      icon: DollarSign,
      locked: !hasCrediarioFeature && !hasFinancialFeature,
    },
    {
      id: 'pro',
      label: 'Multi-Loja & Pro',
      icon: TrendingUp,
      locked: !hasProMultiStore && !hasTaxAudit,
    },
    { id: 'billing', label: 'Meu Plano & Uso', icon: CreditCard },
    { id: 'settings', label: 'Configurações', icon: Settings },
  ];
  const navItems = allSections.filter(({ id }) => openableSection(id) === id);

  const handleIssueFiscalForOrder = async (ord: StoreOrder, recipient?: OrderNoteRecipient): Promise<string | null> => {
    if (!activeStoreId || isDemoReadonly) return null;
    if (!hasFiscalFeature) {
      handleEntitlementError(
        new ApiEntitlementError({
          code: 'FEATURE_NOT_INCLUDED',
          message:
            'A emissão de notas para pedidos on-line faz parte do plano Essential ou do adicional fiscal.',
          correlationId: 'orders_fiscal',
          upgradePlanId: 'essential',
          addonId: 'addon_fiscal',
        }),
      );
      return null;
    }
    try {
      const note = await issueOrResumeOrderNote(activeStoreId, ord, recipient);
      await loadSectionOnDemand(
        'fiscal',
        activeStoreId,
        effectiveRole,
        isDemoReadonly,
        true,
        currentStore?.organizationId,
      );
      await refreshActiveWorkspace();
      return `${describeFiscalOutcome(note)} Pedido ${ord.orderNumber}.`;
    } catch (err) {
      if (err instanceof ApiEntitlementError) {
        handleEntitlementError(err);
        return null;
      }
      throw err;
    }
  };

  const storeTitle = mainSettings?.storeName || currentStore?.name || 'CampoPet';
  const storeLocation = mainSettings?.cityUf || currentStore?.cityUf || 'Agropecuária e Pet Shop';
  const activePlanLabel = orgBilling
    ? PLAN_CATALOG[orgBilling.quotas.effectivePlanId].name
    : PLAN_CATALOG[currentStore?.plan || 'starter'].name;
  const trialDaysLeft = orgBilling?.subscription
    ? getTrialDaysRemaining(orgBilling.subscription)
    : 0;

  return (
    <ErrorBoundary>
      <div className="min-h-screen bg-[#FAF6EC] text-[#2C3618] flex flex-col lg:flex-row dark:bg-[#141710] dark:text-[#F4F1E6]">
        {/* Barra lateral desktop */}
        <aside className="hidden lg:flex lg:w-64 lg:flex-col lg:border-r lg:border-[#DFD6BE] lg:bg-[#FFFDF7] dark:lg:border-[#323A27] dark:lg:bg-[#1D2218]">
          <div className="border-b border-[#DFD6BE] px-5 py-5 dark:border-[#323A27]">
            <BrandLogo size="lg" />
            <p className="mt-2 truncate text-xs font-medium text-[#2C3618] dark:text-[#F4F1E6]">
              {storeTitle}
            </p>
            <p className="truncate text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
              {storeLocation}
            </p>
          </div>

          <nav className="flex-1 space-y-1 overflow-y-auto p-3">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleNavigate(item.id)}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-3.5 py-2 text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
                    active
                      ? 'bg-[#3D4C20] text-[#FFFDF7]'
                      : 'text-[#4E5C2E] hover:bg-[#F1EBDB] hover:text-[#2C3618] dark:text-[#B4BEA3] dark:hover:bg-[#242C1B] dark:hover:text-[#F4F1E6]'
                  }`}
                >
                  <span className="flex items-center gap-3 min-w-0">
                    <Icon className="h-4 w-4 shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </span>
                  {item.locked && <Lock className="h-3 w-3 shrink-0 opacity-60" />}
                </button>
              );
            })}
          </nav>

          <div className="border-t border-[#DFD6BE] p-4 space-y-3 dark:border-[#323A27]">
            <button
              type="button"
              onClick={() => handleNavigate('billing')}
              className="w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-left text-xs hover:bg-[#F1EBDB] dark:border-[#323A27] dark:bg-[#141710] dark:hover:bg-[#242C1B] cursor-pointer"
            >
              <div className="flex items-center justify-between">
                <span className="font-bold text-[#3D4C20] dark:text-[#A9BD78]">
                  Plano {activePlanLabel}
                </span>
                {orgBilling?.subscription.status === 'trialing' && (
                  <span className="tabular-nums text-[10px] font-semibold text-[#964427] dark:text-[#F0997B]">
                    Trial {trialDaysLeft}d
                  </span>
                )}
              </div>
              {orgBilling && (
                <p className="mt-0.5 tabular-nums text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                  PDVs: {orgBilling.usage.activeRegistersCount}/
                  {orgBilling.quotas.maxRegisters === -1
                    ? '∞'
                    : orgBilling.quotas.maxRegisters}{' '}
                  · Notas: {orgBilling.usage.fiscalDocumentsCount}/
                  {orgBilling.quotas.fiscalMonthlyQuota}
                </p>
              )}
            </button>

            {workspaceBaseRole === 'admin' && (
              <div>
                <label className="block text-[11px] font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                  Testar visão por perfil
                </label>
                <select
                  value={simulatedRole || 'admin'}
                  onChange={(e) => {
                    const val = e.target.value as UserRole;
                    setSimulatedRole(val === 'admin' ? null : val);
                    setSection('dashboard');
                  }}
                  className="mt-1 w-full rounded-md border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-1.5 text-xs text-[#2C3618] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                >
                  <option value="admin">Administrador da Loja (real)</option>
                  <option value="manager">Gerente (simular)</option>
                  <option value="cashier">Operador de Caixa (simular)</option>
                  <option value="stockist">Estoquista (simular)</option>
                </select>
              </div>
            )}

            <div className="flex items-center justify-between gap-2 text-xs">
              <div className="min-w-0">
                <p className="truncate font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                  {userProfile.displayName}
                </p>
                <p className="truncate text-[#4E5C2E] dark:text-[#B4BEA3]">
                  {isDemoReadonly
                    ? 'Visitante · Somente leitura'
                    : ROLE_LABELS[effectiveRole]}
                </p>
              </div>
              <button
                type="button"
                onClick={() => logOut()}
                title="Sair"
                className="rounded-lg p-2 text-[#4E5C2E] hover:bg-[#F1EBDB] hover:text-[#964427] dark:text-[#B4BEA3] dark:hover:bg-[#242C1B] cursor-pointer"
              >
                <LogOut className="h-4 w-4" />
              </button>
            </div>
          </div>
        </aside>

        {/* Conteudo principal */}
        <div className="flex-1 flex flex-col min-w-0">
          <header className="border-b border-[#DFD6BE] bg-[#FFFDF7] px-4 py-3.5 sm:px-6 dark:border-[#323A27] dark:bg-[#1D2218]">
            <div className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-3 min-w-0">
                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(true)}
                  aria-label="Abrir menu"
                  className="rounded-lg border border-[#DFD6BE] p-2 text-[#2C3618] lg:hidden dark:border-[#323A27] dark:text-[#F4F1E6] cursor-pointer"
                >
                  <Menu className="h-4 w-4" />
                </button>
                <span className="truncate text-sm font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                  {storeTitle} · {currentStore?.isDemo ? 'Ambiente de Demonstração' : 'Operação & Estoque Independente'}
                </span>
                {orgBilling && orgBilling.stores.length > 1 && !isDemoReadonly && (
                  <select
                    value={activeStoreId}
                    onChange={(e) => void handleSelectBranchStore(e.target.value)}
                    aria-label="Selecionar unidade ou filial"
                    className="min-w-0 max-w-40 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-1 text-xs font-medium text-[#2C3618] sm:max-w-none dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                  >
                    {orgBilling.stores.map((st) => (
                      <option key={st.id} value={st.id}>
                        Filial: {st.name}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="flex items-center gap-2.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
                  aria-label={theme === 'dark' ? 'Ativar tema claro' : 'Ativar tema escuro'}
                  className="rounded-lg border border-[#DFD6BE] p-2 text-[#2C3618] hover:bg-[#F1EBDB] dark:border-[#323A27] dark:text-[#F4F1E6] dark:hover:bg-[#242C1B] cursor-pointer"
                >
                  {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
                </button>
                <PWAInstallButton />
                <span className="hidden sm:inline text-xs text-[#4E5C2E] whitespace-nowrap dark:text-[#B4BEA3]">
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
              <div className="relative z-10 flex w-72 flex-col bg-[#FFFDF7] p-4 dark:bg-[#1D2218]">
                <div className="flex items-center justify-between border-b border-[#DFD6BE] pb-3 dark:border-[#323A27]">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <BrandLogo size="sm" />
                    {storeTitle !== 'CampoPet' && (
                      <span className="truncate font-bold text-[#3D4C20] dark:text-[#A9BD78]">
                        {storeTitle}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setMobileMenuOpen(false)}
                    className="p-1 text-[#4E5C2E] dark:text-[#B4BEA3]"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
                <nav className="mt-3 flex-1 space-y-1 overflow-y-auto">
                  {navItems.map((item) => {
                    const Icon = item.icon;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => handleNavigate(item.id)}
                        className={`flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm font-medium ${
                          section === item.id
                            ? 'bg-[#3D4C20] text-[#FFFDF7]'
                            : 'text-[#4E5C2E] dark:text-[#B4BEA3]'
                        }`}
                      >
                        <span className="flex items-center gap-3">
                          <Icon className="h-4 w-4" />
                          {item.label}
                        </span>
                        {item.locked && <Lock className="h-3 w-3 opacity-60" />}
                      </button>
                    );
                  })}
                </nav>
                <button
                  type="button"
                  onClick={() => logOut()}
                  className="mt-4 flex items-center gap-2 rounded-lg border border-[#DFD6BE] px-3 py-2 text-xs font-medium text-[#964427] dark:border-[#323A27] dark:text-[#F0997B]"
                >
                  <LogOut className="h-4 w-4" />
                  Sair da conta
                </button>
              </div>
            </div>
          )}

          <main className="mx-auto w-full max-w-7xl flex-1 p-4 sm:p-6 space-y-6">
            {actionError && (
              <div
                role="alert"
                className="flex items-center justify-between gap-3 rounded-xl border border-[#964427]/35 bg-[#F8E9DF] px-4 py-3 text-xs text-[#964427] dark:border-[#964427]/55 dark:bg-[#2F1D17] dark:text-[#F0997B]"
              >
                <span>{actionError}</span>
                <button
                  type="button"
                  onClick={() => setActionError(null)}
                  aria-label="Fechar aviso"
                  className="rounded p-1 hover:bg-[#964427]/10 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
            {planNotice && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#964427]/35 bg-[#F8E9DF] px-4 py-3 text-xs text-[#964427] dark:border-[#964427]/55 dark:bg-[#2F1D17] dark:text-[#F0997B]"
              >
                <span className="min-w-0 flex-1">{planNotice.text}</span>
                {effectiveRole === 'admin' && (
                  <button
                    type="button"
                    onClick={() => handleNavigate('billing')}
                    className="rounded-lg bg-[#964427] px-3 py-1.5 font-semibold text-[#FFFDF7] hover:bg-[#7D381F] cursor-pointer"
                  >
                    Abrir Meu Plano
                  </button>
                )}
              </div>
            )}
            {hasFiscalFeature && !isDemoReadonly && ['admin', 'manager', 'cashier'].includes(effectiveRole) && activeStoreId && (
              <Suspense fallback={null}>
                <FiscalAlertsBar storeId={activeStoreId} section={section} onOpenHub={() => handleNavigate('fiscal')} />
              </Suspense>
            )}
            {hasFiscalFeature && !isDemoReadonly && ['admin', 'manager', 'stockist'].includes(effectiveRole) && activeStoreId && (
              <Suspense fallback={null}>
                {/* Outra loja, outra janela: resposta de uma ação da loja anterior não aparece aqui. */}
                <InboundNoticePopup
                  key={activeStoreId}
                  storeId={activeStoreId}
                  isRequested={inboundRequest === activeStoreId}
                  onRequestHandled={() => setInboundRequest('')}
                  refreshSignal={inboundRefresh}
                  isCompact={section === 'pdv'}
                  isCovered={orderPopupQueue.length > 0}
                  onOpenHub={() => handleNavigate('fiscal', 'inbound')}
                />
              </Suspense>
            )}
            {isDemoPresenter && (
              <Suspense fallback={null}>
                <DemoPresenterStudio
                  overview={orgBilling}
                  demoNotice={demoNotice}
                  resettingDemo={resettingDemo}
                  switchingPlan={switchingDemoPlan}
                  onSimulateScenario={handleSimulateDemoScenario}
                  onNavigate={handleNavigate}
                  onSwitchToCustomer={handleSwitchToCustomerFromMerchant}
                  onResetDemo={handleResetDemoData}
                  onExitDemo={handleExitDemoPresenter}
                />
              </Suspense>
            )}

            {isDemoReadonly && (
              <div className="flex flex-col gap-3 rounded-xl border border-[#556B2F]/35 bg-[#EBF0DB] px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between dark:border-[#6A8339]/45 dark:bg-[#242C1B]">
                <div className="flex items-start gap-2.5">
                  <Eye className="mt-0.5 h-4 w-4 shrink-0 text-[#3D4C20] dark:text-[#A9BD78]" />
                  <div>
                    <p className="text-xs font-bold text-[#3D4C20] dark:text-[#A9BD78]">
                      Demonstração (Somente leitura)
                    </p>
                    <p className="text-xs text-[#2C3618] dark:text-[#F4F1E6]">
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

            {offlineSnapshotAt && (
              <div
                role="status"
                className="flex flex-col gap-2 rounded-xl border border-[#B77B2F]/40 bg-[#FDF5E6] px-4 py-3 text-xs text-[#6B4311] sm:flex-row sm:items-center sm:justify-between dark:border-[#B77B2F]/50 dark:bg-[#2B2418] dark:text-[#F0D3A0]"
              >
                <div className="flex items-start gap-2.5">
                  <WifiOff className="mt-0.5 h-4 w-4 shrink-0" />
                  <div>
                    <p className="font-bold">Modo offline — exibindo cópia salva localmente</p>
                    <p>
                      Não foi possível conectar ao servidor. Os dados desta loja refletem o último salvamento em{' '}
                      <strong>{formatOfflineSnapshotTimestamp(offlineSnapshotAt)}</strong>.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void refreshActiveWorkspace()}
                  className="rounded-lg border border-[#B77B2F]/40 bg-[#FFFDF7] px-3 py-1.5 text-xs font-semibold text-[#6B4311] hover:bg-[#F5E9CE] whitespace-nowrap shrink-0 cursor-pointer dark:bg-[#1D2218] dark:text-[#F0D3A0] dark:hover:bg-[#242C1B]"
                >
                  Tentar reconectar
                </button>
              </div>
            )}

            {needsSeed && effectiveRole === 'admin' && (
              <div className="flex flex-col gap-3 rounded-xl border border-[#556B2F]/30 bg-[#EBF0DB] p-5 sm:flex-row sm:items-center sm:justify-between dark:border-[#6A8339]/40 dark:bg-[#242C1B]">
                <div>
                  <h2 className="flex items-center gap-2 text-base font-semibold text-[#3D4C20] dark:text-[#A9BD78]">
                    <Sparkles className="h-4 w-4" />
                    {currentStore?.isDemo ? 'Carregue os dados de exemplo da demonstração' : 'Comece pelas categorias da loja'}
                  </h2>
                  <p className="mt-1 text-xs text-[#2C3618] dark:text-[#F4F1E6]">
                    {currentStore?.isDemo
                      ? 'Categorias, produtos, lotes e clientes fictícios, só nesta loja de demonstração.'
                      : 'Rações, Medicamentos, Acessórios, Utensílios, Pesca e Jardinagem. Depois, cadastre os produtos em Catálogo ou dê entrada na primeira nota de compra.'}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={seeding}
                  onClick={handleSeedDatabase}
                  className="rounded-lg bg-[#3D4C20] px-4 py-2.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {seeding
                    ? 'Criando...'
                    : currentStore?.isDemo
                      ? 'Carregar dados de exemplo'
                      : 'Criar as categorias'}
                </button>
              </div>
            )}

            {loadingData ? (
              <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center text-sm text-[#4E5C2E] dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#B4BEA3]">
                Sincronizando dados isolados da unidade...
              </div>
            ) : (
              <Suspense
                fallback={
                  <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center text-sm text-[#4E5C2E] dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#B4BEA3]">
                    Carregando seção...
                  </div>
                }
              >
                {section === 'dashboard' && (
                  <DashboardHome
                    storeId={activeStoreId}
                    storeName={storeTitle}
                    customers={customers}
                    products={products}
                    variants={variants}
                    batches={batches}
                    movements={movements}
                    pendingOrdersCount={pendingOrdersCount}
                    hasFiscalFeature={hasFiscalFeature}
                    arrivals={
                      !isDemoReadonly && ['admin', 'manager', 'stockist'].includes(effectiveRole)
                        ? { isOwner: effectiveRole === 'admin', refreshSignal: inboundRefresh, onStockChanged: refreshActiveWorkspace }
                        : undefined
                    }
                    onNavigate={handleNavigate}
                  />
                )}

                {section === 'pdv' && (
                  <PdvPosView
                    storeId={activeStoreId}
                    storeTitle={storeTitle}
                    storeCnpj={mainSettings?.cnpj || currentStore?.cnpj}
                    storeCityUf={storeLocation}
                    variants={variants}
                    products={products}
                    batches={batches}
                    customers={customers}
                    registerSessions={registerSessions}
                    effectiveFeatures={effectiveFeatures}
                    billingStatus={orgBilling?.subscription.status}
                    actorUid={firebaseUser.uid}
                    actorName={userProfile.displayName}
                    readOnly={isDemoReadonly}
                    isDemoPresenter={isDemoPresenter}
                    onEntitlementError={handleEntitlementError}
                    onNavigateToBilling={() => handleNavigate('billing')}
                    onRefresh={refreshActiveWorkspace}
                  />
                )}

                {section === 'orders' && (
                  <OrdersView
                    storeId={activeStoreId}
                    orders={combinedStoreOrders}
                    canIssueFiscal={hasFiscalFeature}
                    readOnly={isDemoReadonly}
                    canUndoSale={effectiveRole === 'admin' || effectiveRole === 'manager'}
                    hasMoreOrders={hasMoreOrders}
                    loadingMoreOrders={loadingMoreOrders}
                    onLoadMoreOrders={handleLoadMoreOrders}
                    onIssueFiscalForOrder={handleIssueFiscalForOrder}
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
                    hasFiscalFeature={hasFiscalFeature}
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

                {section === 'fiscal' && (
                  <FiscalHubView
                    storeId={activeStoreId}
                    currentStore={currentStore}
                    role={effectiveRole}
                    inboundSignal={hubInboundSignal}
                    fiscalDocuments={fiscalDocuments}
                    variants={variants}
                    usageMeters={orgBilling?.usage}
                    fiscalQuota={orgBilling?.quotas.fiscalMonthlyQuota ?? 0}
                    hasFiscalFeature={hasFiscalFeature}
                    onUpgradeClick={() => handleNavigate('billing')}
                    onEntitlementError={handleEntitlementError}
                    onRefresh={refreshActiveWorkspace}
                  />
                )}

                {section === 'financial' && (
                  <FinancialView
                    storeId={activeStoreId}
                    entries={financialEntries}
                    customers={customers}
                    hasCrediarioFeature={hasCrediarioFeature}
                    hasFinancialFeature={hasFinancialFeature}
                    onUpgradeClick={() => handleNavigate('billing')}
                    onEntitlementError={handleEntitlementError}
                    onRefresh={async () => {
                      await loadSectionOnDemand(
                        'financial',
                        activeStoreId,
                        effectiveRole,
                        isDemoReadonly,
                        true,
                        currentStore?.organizationId,
                      );
                    }}
                  />
                )}

                {section === 'pro' && (
                  <ProAnalyticsView
                    storeId={activeStoreId}
                    overview={orgBilling}
                    products={products}
                    variants={variants}
                    batches={batches}
                    stockTransfers={stockTransfers}
                    hasProMultiStore={hasProMultiStore}
                    hasTaxAudit={hasTaxAudit}
                    hasAdvancedReports={hasAdvancedReports}
                    onUpgradeClick={() => handleNavigate('billing')}
                    onEntitlementError={handleEntitlementError}
                    onSelectStore={(id) => void handleSelectBranchStore(id)}
                    onRefresh={async () => {
                      await loadSectionOnDemand(
                        'pro',
                        activeStoreId,
                        effectiveRole,
                        isDemoReadonly,
                        true,
                        currentStore?.organizationId,
                      );
                      await refreshActiveWorkspace();
                    }}
                  />
                )}

                {section === 'billing' && (
                  <BillingPlanView
                    storeId={activeStoreId}
                    overview={orgBilling}
                    loading={loadingBilling}
                    isDemo={Boolean(currentStore?.isDemo)}
                    isOwner={effectiveRole === 'admin'}
                    isReturning={isReturningToPlan}
                    onRefresh={(checkPayment) => refreshOrgBilling(activeStoreId, checkPayment)}
                    onUpdated={refreshActiveWorkspace}
                  />
                )}

                {section === 'settings' && (
                  <SettingsAccessView
                    storeId={activeStoreId}
                    storeName={storeTitle}
                    currentStore={currentStore}
                    mainSettings={mainSettings}
                    usersList={usersList}
                    storeInvites={storeInvites}
                    auditLogs={auditLogs}
                    effectiveRole={effectiveRole}
                    seats={orgBilling ? { used: orgBilling.usage.activeUsersCount, limit: orgBilling.quotas.maxUsers } : undefined}
                    actorUid={firebaseUser.uid}
                    actorEmail={userProfile.email}
                    onNavigate={(target) => handleNavigate(target)}
                    onRefresh={refreshActiveWorkspace}
                  />
                )}
              </Suspense>
            )}
          </main>
        </div>
      </div>

      {entitlementModal && (
        <UpgradePromptModal
          open={entitlementModal.open}
          onClose={() => setEntitlementModal(null)}
          title={entitlementModal.title}
          reason={entitlementModal.reason}
          current={entitlementModal.current}
          limit={entitlementModal.limit}
          upgradePlanId={entitlementModal.upgradePlanId}
          addonId={entitlementModal.addonId}
          isDemo={Boolean(currentStore?.isDemo)}
          onGoToBilling={() => handleNavigate('billing')}
          // Na loja real, o adicional gera um Pix: a cobrança fica em Meu Plano, onde dá para ver e pagar.
          onActivateAddon={
            currentStore?.isDemo
              ? async (addonId) => {
                  await toggleAddonViaServer(activeStoreId, addonId, 1);
                  await refreshOrgBilling(activeStoreId);
                  await refreshActiveWorkspace();
                }
              : undefined
          }
          onSimulatePlan={
            isDemoPresenter
              ? async (pid) => {
                  await simulateDemoPlanViaServer(DEMO_STORE_ID, pid, 'active');
                  await refreshOrgBilling(activeStoreId);
                  await refreshActiveWorkspace();
                }
              : undefined
          }
        />
      )}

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
