import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { User } from 'firebase/auth';
import type { PanelHandle } from './App.tsx';
import { BrandLogo } from './components/BrandLogo.tsx';
import type { StoreSection } from './lib/permissions.ts';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { LoginScreen } from './components/LoginScreen.tsx';
import { OfflineIndicator } from './components/OfflineIndicator.tsx';
import { useBrowserBack } from './hooks/useBrowserBack.ts';
import type { Account } from './lib/account.ts';
import { startPublicStoreCatalog } from './lib/apiClient.ts';
import { classifyError } from './lib/errorHandling.ts';
import { isPlanPaymentReturn, readContractingLink, worksInAStore } from './lib/contracting.ts';
import { isCopyToClear, readSession, rememberSession } from './lib/session.ts';
import { separateScreen } from './lib/screen.ts';
import { readCodeRequest, watchCodeRequest } from './lib/secondFactor.ts';
import { signInWithGoogle } from './lib/signIn.ts';
import { parseStoreIdFromUrl } from './lib/storeLink.ts';

const loadAccountModule = () => import('./lib/account.ts');

const { Screen: Panel, download: downloadPanel } = separateScreen(() => import('./App.tsx').then((m) => m.default));
const { Screen: PublicStorefrontShell, download: downloadStorefront } = separateScreen(() =>
  import('./components/PublicStorefrontShell.tsx').then((m) => m.PublicStorefrontShell),
);
const { Screen: ContractingPage, download: downloadContracting } = separateScreen(() =>
  import('./components/contracting/ContractingPage.tsx').then((m) => m.ContractingPage),
);
const PublicDemo = lazy(() => import('./components/PublicDemo.tsx').then((m) => ({ default: m.PublicDemo })));
const PlansShowcasePage = lazy(() =>
  import('./components/PlansShowcasePage.tsx').then((m) => ({ default: m.PlansShowcasePage })),
);

const SecondFactorDialog = lazy(() => import('./components/SecondFactorDialog.tsx'));

/** Baixa antes da hora. Se falhar, quem precisar do arquivo tenta de novo e mostra o erro. */
const downloadEarly = (...downloads: Array<() => Promise<unknown>>) =>
  Promise.all(downloads.map((download) => download().catch(() => undefined)));

const linkedStoreId = parseStoreIdFromUrl(window.location.search, window.location.pathname);
const linkedContracting = readContractingLink(window.location.search);
const mayHaveAccount = readSession() !== 'out';

/** O que `main.tsx` espera antes de desenhar: a página já mostra "Carregando...", e a tela do link entra pronta no lugar. */
export const firstScreen = (async () => {
  if (linkedStoreId) {
    startPublicStoreCatalog(linkedStoreId);
    await downloadEarly(downloadStorefront);
  } else if (linkedContracting) {
    await downloadEarly(downloadContracting);
  } else if (mayHaveAccount) {
    void downloadEarly(loadAccountModule, downloadPanel);
  }
})();

const Loading = ({ text }: { text: string }) => (
  <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-[#FAF6EC]">
    <BrandLogo size="lg" />
    <p className="text-sm font-medium text-[#4E5C2E]">{text}</p>
  </div>
);

const readTheme = (): 'light' | 'dark' => {
  try {
    return localStorage.getItem('campopet_theme') === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
};

/**
 * Telas abertas a todos: entrada, link da loja, planos, contratação e demonstração. O painel (`App.tsx`), a conta e o banco
 * só baixam para quem entra. Não importe aqui nada que traga `firebase.ts`: a primeira tela volta a esperar por ele.
 */
export default function Entrance() {
  // `checking`: a resposta do Google ainda não veio. Sem sinal de conta neste navegador, a tela de entrada aparece sem esperar.
  // `reading`: a pessoa acabou de entrar, e o cadastro dela está sendo lido.
  const [accountStep, setAccountStep] = useState<'checking' | 'reading' | 'known'>(mayHaveAccount ? 'checking' : 'known');
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [account, setAccount] = useState<Account | null>(null);
  // Por que o cadastro de quem entrou não abriu.
  const [accountError, setAccountError] = useState<string | null>(null);
  const readAccountAgain = useRef(() => {});

  const [isReturningToPlan] = useState(() => isPlanPaymentReturn(window.location.search));
  const [section, setSection] = useState<StoreSection>(isReturningToPlan ? 'billing' : 'dashboard');
  const panel = useRef<PanelHandle>(null);

  const [plansOpen, setPlansOpen] = useState(false);
  // Contratação de uma loja nova: aberta pela página de planos, pelo link ou na volta do pagamento.
  const [contracting, setContracting] = useState(linkedContracting);
  const [demo, setDemo] = useState<'none' | 'customer' | 'pdv'>('none');
  const [storefrontId, setStorefrontId] = useState<string | null>(linkedStoreId);
  const [isStorefrontShown, setStorefrontShown] = useState(false);
  const [isSigningIn, setSigningIn] = useState(false);
  const openPage = useRef({ contracting, storefrontId });
  openPage.current = { contracting, storefrontId };

  // Loja da notificação em que a pessoa tocou: a janela de notas abre nela. Vazio quando não há pedido em aberto.
  const [inboundRequest, setInboundRequest] = useState(() => new URLSearchParams(window.location.search).get('notas') || '');
  const [inboundRefresh, setInboundRefresh] = useState(0);

  const [theme, setTheme] = useState(readTheme);
  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      localStorage.setItem('campopet_theme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  // No link da loja, a conta espera a vitrine aparecer para não disputar a internet com ela.
  const canCheckAccount = !storefrontId || isStorefrontShown;
  useEffect(() => {
    if (!canCheckAccount) return;
    let isWatching = true;
    let stopWatching = () => {};
    let current: User | null = null;

    const onAccountChange = async (user: User | null) => {
      const hasLeft = current !== null && user === null;
      current = user;
      rememberSession(user !== null);
      setFirebaseUser(user);
      setAccount(null);
      setAccountError(null);
      if (!user) {
        setAccountStep('known');
        if (!hasLeft) return;
        await (await loadAccountModule()).forgetAccountData();
        // Recomeçar a página apaga a cópia local do banco. Na contratação, a pessoa continua de onde estava.
        if (!openPage.current.contracting) window.location.reload();
        return;
      }
      readAccountAgain.current = () => void onAccountChange(user);
      setAccountStep((step) => (step === 'checking' ? step : 'reading'));
      if (!openPage.current.contracting && !openPage.current.storefrontId) void downloadEarly(downloadPanel);
      try {
        const loaded = await (await loadAccountModule()).loadAccount(user);
        // Enquanto o cadastro era lido, a pessoa pode ter saído ou trocado de conta.
        if (current !== user) return;
        setAccount(loaded);
        setDemo('none');
        setPlansOpen(false);
      } catch (err) {
        if (current === user) setAccountError(classifyError(err).userMessage);
      } finally {
        if (current === user) setAccountStep('known');
      }
    };

    void import('./lib/firebaseApp.ts').then(
      ({ watchAccount }) => {
        if (isWatching) stopWatching = watchAccount((user) => void onAccountChange(user));
      },
      // Sem a biblioteca não há como entrar: o botão da tela de entrada explica o que fazer.
      () => setAccountStep('known'),
    );
    // Saída da conta na última visita: o banco apaga a cópia local assim que carrega.
    if (isCopyToClear()) void downloadEarly(() => import('./lib/firebase.ts'));

    return () => {
      isWatching = false;
      stopWatching();
    };
  }, [canCheckAccount]);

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

  useBrowserBack({ storefrontId, contracting, plans: plansOpen, demo, section }, (screen) => {
    setStorefrontId(screen.storefrontId);
    setContracting(screen.contracting);
    setPlansOpen(screen.plans);
    setDemo(screen.demo);
    if (panel.current) return { ...screen, section: panel.current.show(screen.section) };
    setSection(screen.section);
    return screen;
  });

  const logOut = async () => {
    await (await loadAccountModule()).leaveAccount();
    // Quem entrar depois neste navegador começa no painel, e não na tela da pessoa anterior.
    setSection('dashboard');
  };

  const signInAtStorefront = async (): Promise<boolean> => {
    setSigningIn(true);
    try {
      await signInWithGoogle();
      return true;
    } catch {
      return false;
    } finally {
      setSigningIn(false);
    }
  };

  // Quem ligou a verificação em duas etapas digita o código depois de escolher a conta Google.
  const codeRequest = useSyncExternalStore(watchCodeRequest, readCodeRequest);

  const profile = account?.profile ?? null;
  const hasStore = worksInAStore(profile);

  const page = () => {
    // Vitrine pública de um lojista específico (/?loja=<storeId> ou /loja/<storeId>)
    if (storefrontId) {
      return (
        <PublicStorefrontShell
          storeId={storefrontId}
          firebaseUser={firebaseUser}
          userProfile={profile}
          authLoading={isSigningIn || accountStep === 'checking'}
          onRequestGoogleSignIn={signInAtStorefront}
          onShown={() => setStorefrontShown(true)}
          onExitToApp={() => setStorefrontId(null)}
        />
      );
    }
    if (accountStep === 'checking') return <Loading text="Carregando..." />;
    if (demo !== 'none') {
      return (
        <PublicDemo
          mode={demo}
          onOpenCustomerView={() => setDemo('customer')}
          onOpenPlans={() => {
            setDemo('none');
            setPlansOpen(true);
          }}
          onOpenLogin={() => {
            setDemo('none');
            setPlansOpen(false);
          }}
        />
      );
    }
    // Antes da tela de login: a pessoa entra com o Google no meio da contratação sem perder o que preencheu.
    if (contracting) {
      return (
        <ContractingPage
          initialSelection={contracting.selection}
          initialContractId={contracting.contractId}
          accountEmail={profile?.email ?? null}
          accountStoreRole={!hasStore ? null : profile?.role === 'admin' ? 'admin' : 'staff'}
          onExit={() => {
            setContracting(null);
            setPlansOpen(true);
          }}
          onSignOut={logOut}
          onEnterStore={() => window.location.replace('/')}
        />
      );
    }
    if (plansOpen && !hasStore) {
      return (
        <PlansShowcasePage
          onBack={() => setPlansOpen(false)}
          onContract={(selection) => setContracting({ selection, contractId: '' })}
          onOpenPublicCustomerDemo={() => setDemo('customer')}
          onOpenPublicPdvDemo={() => setDemo('pdv')}
        />
      );
    }
    if (accountStep === 'reading') return <Loading text="Carregando..." />;
    if (accountError) {
      return (
        <div className="flex min-h-screen flex-col items-center justify-center gap-5 bg-[#FAF6EC] p-6">
          <BrandLogo size="lg" />
          <div className="w-full max-w-md rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6 text-center">
            <h1 className="text-xl font-bold text-[#964427]">Não foi possível abrir sua conta</h1>
            <p role="alert" className="mt-2 text-sm text-[#4E5C2E]">{accountError}</p>
            <div className="mt-5 flex flex-col gap-2.5">
              <button
                type="button"
                onClick={() => readAccountAgain.current()}
                className="w-full rounded-lg bg-[#3D4C20] px-4 py-2.5 text-sm font-semibold text-[#FFFDF7] cursor-pointer"
              >
                Tentar de novo
              </button>
              <button
                type="button"
                onClick={() => void logOut()}
                className="w-full rounded-lg border border-[#DFD6BE] px-4 py-2.5 text-sm font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
              >
                Sair da conta
              </button>
            </div>
          </div>
        </div>
      );
    }
    if (!account) return <LoginScreen onOpenPlansInfo={() => setPlansOpen(true)} />;
    return (
      <Panel
        key={account.user.uid}
        account={account}
        handle={panel}
        requestedSection={section}
        setSection={setSection}
        isReturningToPlan={isReturningToPlan}
        inboundRequest={inboundRequest}
        setInboundRequest={setInboundRequest}
        inboundRefresh={inboundRefresh}
        theme={theme}
        onToggleTheme={() => setTheme((shown) => (shown === 'dark' ? 'light' : 'dark'))}
        onOpenPlans={hasStore ? undefined : () => setPlansOpen(true)}
        logOut={logOut}
      />
    );
  };

  return (
    <ErrorBoundary>
      {/* Na loja virtual, na contratação e nos planos a página continua aberta, com o aviso em cima. */}
      {accountError && (storefrontId || contracting || plansOpen) && (
        <div role="alert" className="flex flex-wrap items-center justify-center gap-3 bg-[#F8E9DF] px-4 py-2.5 text-sm text-[#964427]">
          <span>Não foi possível abrir sua conta. {accountError}</span>
          <button type="button" onClick={() => readAccountAgain.current()} className="font-semibold underline cursor-pointer">
            Tentar de novo
          </button>
        </div>
      )}
      <Suspense fallback={<Loading text={storefrontId ? 'Carregando catálogo da loja...' : 'Carregando...'} />}>{page()}</Suspense>
      {codeRequest && (
        <Suspense fallback={null}>
          <SecondFactorDialog request={codeRequest} />
        </Suspense>
      )}
      <OfflineIndicator />
    </ErrorBoundary>
  );
}
