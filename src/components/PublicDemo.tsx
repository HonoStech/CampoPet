import React, { lazy, Suspense } from 'react';
import { Scale } from 'lucide-react';
import {
  PUBLIC_DEMO_ANIMALS,
  PUBLIC_DEMO_BATCHES,
  PUBLIC_DEMO_CATEGORIES,
  PUBLIC_DEMO_CUSTOMERS,
  PUBLIC_DEMO_ORDERS,
  PUBLIC_DEMO_PRODUCTS,
  PUBLIC_DEMO_REGISTER_SESSIONS,
  PUBLIC_DEMO_STORE,
  PUBLIC_DEMO_SUBSCRIPTIONS,
  PUBLIC_DEMO_VARIANTS,
} from '../lib/publicDemoData.ts';
import { BrandLogo } from './BrandLogo.tsx';
import { EntryModeSwitcher } from './EntryModeSwitcher.tsx';

const CustomerStorefrontView = lazy(() =>
  import('./CustomerStorefrontView.tsx').then((m) => ({ default: m.CustomerStorefrontView })),
);
const PdvPosView = lazy(() => import('./PdvPosView.tsx').then((m) => ({ default: m.PdvPosView })));

interface PublicDemoProps {
  mode: 'customer' | 'pdv';
  onOpenCustomerView: () => void;
  onOpenPlans: () => void;
  onOpenLogin: () => void;
}

const nothingToRefresh = async () => {};

/** Demonstração aberta para todos, sem cadastro nem login: a vitrine do cliente ou o caixa com balança. */
export const PublicDemo: React.FC<PublicDemoProps> = ({ mode, onOpenCustomerView, onOpenPlans, onOpenLogin }) => {
  if (mode === 'customer') {
    return (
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
          storeId={PUBLIC_DEMO_STORE.id}
          storeTitle={PUBLIC_DEMO_STORE.name}
          cityUf={PUBLIC_DEMO_STORE.cityUf}
          storePhone={PUBLIC_DEMO_STORE.contactPhone}
          categories={PUBLIC_DEMO_CATEGORIES}
          products={PUBLIC_DEMO_PRODUCTS}
          variants={PUBLIC_DEMO_VARIANTS}
          orders={PUBLIC_DEMO_ORDERS}
          subscriptions={PUBLIC_DEMO_SUBSCRIPTIONS}
          demoAnimals={PUBLIC_DEMO_ANIMALS}
          actorUid="public_demo"
          actorName="Visitante Demonstração"
          actorEmail="demo@campopet.app"
          isPresenter={false}
          publicDemo
          resettingDemo={false}
          onRefresh={nothingToRefresh}
          onExit={onOpenPlans}
        />
      </Suspense>
    );
  }

  return (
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
            <EntryModeSwitcher active="plans" onChange={(next) => (next === 'plans' ? onOpenPlans() : onOpenLogin())} />
            <button
              type="button"
              onClick={onOpenCustomerView}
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
            storeId={PUBLIC_DEMO_STORE.id}
            storeTitle={PUBLIC_DEMO_STORE.name}
            storeCnpj={PUBLIC_DEMO_STORE.cnpj}
            storeCityUf={PUBLIC_DEMO_STORE.cityUf}
            variants={PUBLIC_DEMO_VARIANTS}
            products={PUBLIC_DEMO_PRODUCTS}
            batches={PUBLIC_DEMO_BATCHES}
            customers={PUBLIC_DEMO_CUSTOMERS}
            registerSessions={PUBLIC_DEMO_REGISTER_SESSIONS}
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
            // A demonstração já traz todos os recursos do caixa: não há cota nem plano a avisar.
            onEntitlementError={() => undefined}
            onNavigateToBilling={onOpenPlans}
            onRefresh={nothingToRefresh}
          />
        </Suspense>
      </main>
    </div>
  );
};
