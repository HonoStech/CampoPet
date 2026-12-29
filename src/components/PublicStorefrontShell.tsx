import React, { useCallback, useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import { ArrowLeft, RefreshCw, Store } from 'lucide-react';
import {
  fetchMyStoreOrders,
  fetchPublicStoreCatalog,
} from '../lib/apiClient.ts';
import { classifyError } from '../lib/errorHandling.ts';
import type { PublicCatalogPayload } from '../lib/storeLink.ts';
import type { StoreOrder, UserProfile } from '../types/domain.ts';
import { BrandLogo } from './BrandLogo.tsx';
import { CustomerStorefrontView } from './CustomerStorefrontView.tsx';

interface PublicStorefrontShellProps {
  storeId: string;
  firebaseUser: User | null;
  userProfile: UserProfile | null;
  authLoading: boolean;
  onRequestGoogleSignIn: () => Promise<boolean>;
  /** O catálogo chegou, ou a tela que explica por que ele não veio. */
  onShown: () => void;
  onExitToApp: () => void;
}

export const PublicStorefrontShell: React.FC<PublicStorefrontShellProps> = ({
  storeId,
  firebaseUser,
  userProfile,
  authLoading,
  onRequestGoogleSignIn,
  onShown,
  onExitToApp,
}) => {
  const [catalog, setCatalog] = useState<PublicCatalogPayload | null>(null);
  const [orders, setOrders] = useState<StoreOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const loadCatalog = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const data = await fetchPublicStoreCatalog(storeId);
      setCatalog(data);
    } catch (err) {
      setCatalog(null);
      const classified = classifyError(err);
      setErrorMessage(
        classified.userMessage || 'Não foi possível carregar o catálogo desta loja.',
      );
    } finally {
      setLoading(false);
    }
  }, [storeId]);

  const loadMyOrders = useCallback(async () => {
    if (!firebaseUser || !firebaseUser.emailVerified) {
      setOrders([]);
      return;
    }
    try {
      const res = await fetchMyStoreOrders(storeId);
      setOrders(res.orders);
    } catch {
      // Silenciosamente mantém lista vazia se o cliente ainda não tiver pedidos ou estiver sem conexão
      setOrders([]);
    }
  }, [firebaseUser, storeId]);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  useEffect(() => {
    void loadMyOrders();
  }, [loadMyOrders]);

  useEffect(() => {
    if (!loading) onShown();
  }, [loading, onShown]);

  const handleRefresh = useCallback(async () => {
    await Promise.all([loadCatalog(), loadMyOrders()]);
  }, [loadCatalog, loadMyOrders]);

  if (loading && !catalog) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-[#FAF6EC] px-4">
        <BrandLogo size="lg" />
        <p className="text-sm font-medium text-[#4E5C2E]">
          Carregando catálogo da loja...
        </p>
      </div>
    );
  }

  if (!catalog || errorMessage) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-[#FAF6EC] px-4">
        <div className="w-full max-w-md rounded-2xl border border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center space-y-4">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-[#F8E9DF] text-[#964427]">
            <Store className="h-6 w-6" />
          </div>
          <h1 className="text-lg font-bold text-[#2C3618]">
            Loja indisponível no momento
          </h1>
          <p className="text-sm text-[#4E5C2E]">
            {errorMessage || 'Verifique o link enviado pelo lojista e tente novamente.'}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
            <button
              type="button"
              onClick={() => void loadCatalog()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-4 py-2 text-xs font-semibold text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Tentar novamente
            </button>
            <button
              type="button"
              onClick={onExitToApp}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Voltar ao CampoPet
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <CustomerStorefrontView
      storeId={catalog.store.id}
      storeTitle={catalog.store.name}
      cityUf={catalog.store.cityUf}
      storePhone={catalog.store.contactPhone}
      categories={catalog.categories}
      products={catalog.products}
      variants={catalog.variants}
      orders={orders}
      subscriptions={[]}
      demoAnimals={[]}
      actorUid={firebaseUser?.uid || ''}
      actorName={userProfile?.displayName || firebaseUser?.displayName || ''}
      actorEmail={userProfile?.email || firebaseUser?.email || ''}
      isPresenter={false}
      livePublicStore
      requireAuthOnCheckout={!firebaseUser}
      persistGuestCart
      authLoading={authLoading}
      onRequestAuthForCheckout={onRequestGoogleSignIn}
      resettingDemo={false}
      onRefresh={handleRefresh}
      onExit={onExitToApp}
    />
  );
};
