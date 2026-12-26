import React, { useState } from 'react';
import {
  ArrowLeft,
  BookOpen,
  ChevronDown,
  ChevronUp,
  Presentation,
  RotateCcw,
  ShoppingBag,
  Sparkles,
} from 'lucide-react';
import type { OrgBillingOverviewResponse } from '../lib/apiClient.ts';
import { ADDON_CATALOG, PLAN_CATALOG } from '../lib/plans.ts';
import { formatBRL } from '../lib/utils.ts';
import type { AddonId, BillingCycle, PlanId } from '../types/domain.ts';
import type { AdminSection } from './DashboardHome.tsx';

interface TourStep {
  id: string;
  label: string;
  detail: string;
  action: () => void;
}

interface DemoPresenterStudioProps {
  overview: OrgBillingOverviewResponse | null;
  demoNotice: string | null;
  resettingDemo: boolean;
  switchingPlan: boolean;
  onSimulateScenario: (
    planId: PlanId,
    status: 'active' | 'trialing',
    cycle: BillingCycle,
    addons?: Partial<Record<AddonId, number>>,
  ) => Promise<void>;
  onNavigate: (target: AdminSection, subTab?: string) => void;
  onSwitchToCustomer: () => void;
  onResetDemo: () => void;
  onExitDemo: () => void;
}

const ADDON_ORDER: AddonId[] = [
  'addon_fiscal',
  'addon_extra_register',
  'addon_extra_store',
];

export const DemoPresenterStudio: React.FC<DemoPresenterStudioProps> = ({
  overview,
  demoNotice,
  resettingDemo,
  switchingPlan,
  onSimulateScenario,
  onNavigate,
  onSwitchToCustomer,
  onResetDemo,
  onExitDemo,
}) => {
  const [tourOpen, setTourOpen] = useState(true);

  const sub = overview?.subscription;
  const quotas = overview?.quotas;
  const usage = overview?.usage;

  const activePlanId: PlanId = sub?.planId || 'pro';
  const activeStatus: 'active' | 'trialing' =
    sub?.status === 'trialing' ? 'trialing' : 'active';
  const activeCycle: BillingCycle = sub?.billingCycle || 'monthly';
  const activeAddons: Partial<Record<AddonId, number>> = sub?.addons || {};
  const effectivePlanId: PlanId = quotas?.effectivePlanId || activePlanId;

  const handleToggleAddon = async (addonId: AddonId) => {
    const def = ADDON_CATALOG[addonId];
    const currentQty = Number(activeAddons[addonId] || 0);
    const nextQty = def.repeatable ? (currentQty > 0 ? 0 : 1) : currentQty > 0 ? 0 : 1;
    const nextAddons: Partial<Record<AddonId, number>> = { ...activeAddons };
    if (nextQty > 0) nextAddons[addonId] = nextQty;
    else delete nextAddons[addonId];
    await onSimulateScenario(activePlanId, activeStatus, activeCycle, nextAddons);
  };

  const tourSteps: TourStep[] =
    activeStatus === 'trialing'
      ? [
          {
            id: 'trial_billing',
            label: '1. Contador 20 dias (sem cartão)',
            detail: 'Veja o banner Trial + recursos Essential liberados',
            action: () => onNavigate('billing'),
          },
          {
            id: 'trial_pdv',
            label: '2. PDV c/ Balança & NFC-e',
            detail: 'Simule balança 2,5kg e fechamento fiscal',
            action: () => onNavigate('pdv'),
          },
          {
            id: 'trial_fiscal',
            label: '3. Central Fiscal Notaas',
            detail: 'Inspecione XML, CC-e e emissão avulsa',
            action: () => onNavigate('fiscal'),
          },
          {
            id: 'trial_fin',
            label: '4. Financeiro & Recompra',
            detail: 'Contas a pagar/receber + alertas preditivos',
            action: () => onNavigate('financial'),
          },
        ]
      : effectivePlanId === 'starter'
        ? [
            {
              id: 'st_pdv',
              label: '1. PDV Offline + Crediário',
              detail: 'Venda no fiado, offline demo e teste +Novo Caixa (bloqueia no 2º)',
              action: () => onNavigate('pdv'),
            },
            {
              id: 'st_stock',
              label: '2. Granel & Lotes FEFO',
              detail: 'Converta saco 15 kg → granel e valide vencimentos',
              action: () => onNavigate('stock', 'balances'),
            },
            {
              id: 'st_caderneta',
              label: '3. Caderneta de Fiado',
              detail: 'Lance e dê baixa em crediários (AP/AR bloqueado)',
              action: () => onNavigate('financial'),
            },
            {
              id: 'st_catalog',
              label: '4. Catálogo On-line (Cliente)',
              detail: 'Mostre a vitrine mobile e envio de pedido',
              action: onSwitchToCustomer,
            },
            {
              id: 'st_upsell',
              label: '5. Add-on Fiscal / Bloqueio',
              detail: 'Mostre módulo bloqueado ou ative +Fiscal acima',
              action: () => onNavigate('fiscal'),
            },
          ]
        : effectivePlanId === 'essential'
          ? [
              {
                id: 'es_xml',
                label: '1. Importar XML NF-e Fornecedor',
                detail: 'Carregue XML exemplo c/ lote, custo e margem automática',
                action: () => onNavigate('stock', 'xml'),
              },
              {
                id: 'es_pdv',
                label: '2. Balança EAN-13 + 3 Caixas + NFC-e',
                detail: 'Bipe Balança 2,5 kg e emita NFC-e (65) no cupom',
                action: () => onNavigate('pdv'),
              },
              {
                id: 'es_fiscal',
                label: '3. Central Fiscal Notaas (500/mês)',
                detail: 'NFC-e, NF-e, CC-e, cancelamento e inutilização',
                action: () => onNavigate('fiscal'),
              },
              {
                id: 'es_fin',
                label: '4. Financeiro & Recompra Preditiva',
                detail: 'Fluxo de caixa completo + radar de clientes',
                action: () => onNavigate('financial'),
              },
              {
                id: 'es_rbac',
                label: '5. RBAC Granular (5 usuários)',
                detail: 'Use "Testar visão por perfil" na barra lateral',
                action: () => onNavigate('settings'),
              },
            ]
          : [
              {
                id: 'pro_multi',
                label: '1. Multi-Loja (Matriz ↔ Filial Sul)',
                detail: 'Alterne unidades no topo ou veja as 2 lojas consolidadas',
                action: () => onNavigate('pro'),
              },
              {
                id: 'pro_trf',
                label: '2. Transferência FEFO entre Lojas',
                detail: 'Envie estoque da Matriz para a Filial Sul em 1 clique',
                action: () => onNavigate('pro'),
              },
              {
                id: 'pro_audit',
                label: '3. Auditoria NCM / Monofásico',
                detail: 'Identifique economia de PIS/COFINS no catálogo',
                action: () => onNavigate('pro'),
              },
              {
                id: 'pro_abc',
                label: '4. Curva ABC & Chaves API/Webhook',
                detail: 'Capital imobilizado, perdas e integração ERP',
                action: () => onNavigate('pro'),
              },
              {
                id: 'pro_billing',
                label: '5. Planos & Faturamento Anual',
                detail: 'Mostre desconto anual (~18% off) e medidores ilimitados',
                action: () => onNavigate('billing'),
              },
            ];

  const eligibleAddons = ADDON_ORDER.filter((aid) =>
    ADDON_CATALOG[aid].eligiblePlans.includes(effectivePlanId),
  );

  return (
    <div className="rounded-xl border border-[#964427]/30 bg-[#F8E9DF] px-4 py-3.5 space-y-3 dark:border-[#964427]/45 dark:bg-[#2F1D17]">
      {/* Cabeçalho principal do Console */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex items-start gap-2.5">
          <Presentation className="mt-0.5 h-4 w-4 shrink-0 text-[#964427] dark:text-[#F0997B]" />
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs font-bold text-[#964427] dark:text-[#F0997B]">
                Modo Apresentação · Console Comercial de Planos
              </p>
              {sub && quotas && usage && (
                <span className="rounded-md border border-[#3D4C20]/30 bg-[#FFFDF7] px-2 py-0.5 text-[11px] font-semibold tabular-nums text-[#2C3618] dark:border-[#6A8339]/40 dark:bg-[#1D2218] dark:text-[#F4F1E6]">
                  {activeStatus === 'trialing'
                    ? 'Trial 20 dias (Essential)'
                    : PLAN_CATALOG[activePlanId].name}{' '}
                  · {activeCycle === 'annual' ? 'Anual' : 'Mensal'} (
                  {formatBRL(sub.monthlyRecurringBrl)}/mês) · PDVs:{' '}
                  {usage.activeRegistersCount}/
                  {quotas.maxRegisters === -1 ? '∞' : quotas.maxRegisters} · Notas:{' '}
                  {usage.fiscalDocumentsCount}/{quotas.fiscalMonthlyQuota} · Lojas:{' '}
                  {usage.activeStoresCount}/{quotas.maxStores}
                </span>
              )}
            </div>
            {demoNotice && (
              <p className="mt-1 text-xs font-semibold text-[#3D4C20] dark:text-[#A9BD78]">
                {demoNotice}
              </p>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setTourOpen((prev) => !prev)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#3D4C20]/30 bg-[#FFFDF7] px-3 py-1.5 text-xs font-medium text-[#2C3618] hover:bg-[#FAF6EC] dark:border-[#6A8339]/40 dark:bg-[#1D2218] dark:text-[#F4F1E6] cursor-pointer whitespace-nowrap"
          >
            <BookOpen className="h-3.5 w-3.5" />
            Roteiro
            {tourOpen ? (
              <ChevronUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
          </button>
          <button
            type="button"
            onClick={onSwitchToCustomer}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#3D4C20]/30 bg-[#FFFDF7] px-3 py-1.5 text-xs font-medium text-[#3D4C20] hover:bg-[#FAF6EC] dark:border-[#6A8339]/40 dark:bg-[#1D2218] dark:text-[#F4F1E6] cursor-pointer whitespace-nowrap"
          >
            <ShoppingBag className="h-3.5 w-3.5" />
            Tela do Cliente
          </button>
          <button
            type="button"
            disabled={resettingDemo || switchingPlan}
            onClick={onResetDemo}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#964427]/30 bg-[#FFFDF7] px-3 py-1.5 text-xs font-medium text-[#964427] hover:bg-[#FAF6EC] disabled:opacity-60 dark:border-[#964427]/50 dark:bg-[#1D2218] dark:text-[#F0997B] cursor-pointer whitespace-nowrap"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            {resettingDemo ? 'Restaurando...' : 'Restaurar dados'}
          </button>
          <button
            type="button"
            onClick={onExitDemo}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3 py-1.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer whitespace-nowrap"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Admin Geral
          </button>
        </div>
      </div>

      {/* Seletor rápido de Planos + Ciclo + Add-ons Modulares */}
      <div className="flex flex-col gap-2 border-t border-[#964427]/20 pt-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 text-[11px] font-bold text-[#964427] dark:text-[#F0997B] mr-1">
            <Sparkles className="h-3 w-3" />
            Simular Plano:
          </span>
          {(
            [
              {
                id: 'starter',
                status: 'active' as const,
                label: `Starter (${formatBRL(PLAN_CATALOG.starter.monthlyPriceBrl)})`,
                isSelected: activeStatus === 'active' && activePlanId === 'starter',
              },
              {
                id: 'starter',
                status: 'trialing' as const,
                label: 'Trial 20 dias',
                isSelected: activeStatus === 'trialing',
              },
              {
                id: 'essential',
                status: 'active' as const,
                label: `Essential (${formatBRL(PLAN_CATALOG.essential.monthlyPriceBrl)})`,
                isSelected: activeStatus === 'active' && activePlanId === 'essential',
              },
              {
                id: 'pro',
                status: 'active' as const,
                label: `Pro Multi-Loja (${formatBRL(PLAN_CATALOG.pro.monthlyPriceBrl)})`,
                isSelected: activeStatus === 'active' && activePlanId === 'pro',
              },
            ] as const
          ).map((btn) => (
            <button
              key={`${btn.id}_${btn.status}`}
              type="button"
              disabled={switchingPlan}
              onClick={() =>
                void onSimulateScenario(btn.id as PlanId, btn.status, activeCycle, {})
              }
              className={`rounded-lg border px-2.5 py-1 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-60 ${
                btn.isSelected
                  ? 'border-[#3D4C20] bg-[#3D4C20] text-[#FFFDF7]'
                  : 'border-[#DFD6BE] bg-[#FFFDF7] text-[#2C3618] hover:bg-[#FAF6EC] dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#F4F1E6]'
              }`}
            >
              {btn.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] p-0.5 dark:border-[#323A27] dark:bg-[#1D2218]">
            <button
              type="button"
              disabled={switchingPlan}
              onClick={() =>
                void onSimulateScenario(activePlanId, activeStatus, 'monthly', activeAddons)
              }
              className={`rounded px-2 py-0.5 text-[11px] font-semibold cursor-pointer ${
                activeCycle === 'monthly'
                  ? 'bg-[#3D4C20] text-[#FFFDF7]'
                  : 'text-[#4E5C2E] dark:text-[#B4BEA3]'
              }`}
            >
              Mensal
            </button>
            <button
              type="button"
              disabled={switchingPlan}
              onClick={() =>
                void onSimulateScenario(activePlanId, activeStatus, 'annual', activeAddons)
              }
              className={`rounded px-2 py-0.5 text-[11px] font-semibold cursor-pointer ${
                activeCycle === 'annual'
                  ? 'bg-[#3D4C20] text-[#FFFDF7]'
                  : 'text-[#4E5C2E] dark:text-[#B4BEA3]'
              }`}
            >
              Anual (-18%)
            </button>
          </div>

          {eligibleAddons.map((aid) => {
            const def = ADDON_CATALOG[aid];
            const active = Number(activeAddons[aid] || 0) > 0;
            const shortName =
              aid === 'addon_fiscal'
                ? '+Fiscal'
                : aid === 'addon_extra_register'
                  ? '+Caixa'
                  : '+Loja/CNPJ';
            return (
              <button
                key={aid}
                type="button"
                disabled={switchingPlan}
                onClick={() => void handleToggleAddon(aid)}
                title={`${def.name} (+${formatBRL(def.monthlyPriceBrl)}/mês)`}
                className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold cursor-pointer disabled:opacity-60 ${
                  active
                    ? 'border-[#3D4C20] bg-[#EBF0DB] text-[#3D4C20] dark:border-[#A9BD78] dark:bg-[#242C1B] dark:text-[#A9BD78]'
                    : 'border-[#DFD6BE] bg-[#FFFDF7] text-[#4E5C2E] hover:bg-[#FAF6EC] dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#B4BEA3]'
                }`}
              >
                {active ? `✓ ${shortName}` : shortName}
              </button>
            );
          })}
        </div>
      </div>

      {/* Roteiro Guiado por Plano */}
      {tourOpen && (
        <div className="border-t border-[#964427]/20 pt-2.5">
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
            {tourSteps.map((step) => (
              <button
                key={step.id}
                type="button"
                onClick={step.action}
                className="rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-left transition-colors hover:border-[#3D4C20] hover:bg-[#FAF6EC] dark:border-[#323A27] dark:bg-[#1D2218] dark:hover:border-[#A9BD78] cursor-pointer"
              >
                <p className="text-[11px] font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                  {step.label}
                </p>
                <p className="mt-0.5 text-[10px] leading-snug text-[#4E5C2E] dark:text-[#B4BEA3]">
                  {step.detail}
                </p>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
