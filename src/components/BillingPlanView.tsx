import React, { useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  CreditCard,
  Minus,
  Plus,
  QrCode,
  Sparkles,
} from 'lucide-react';
import {
  confirmSandboxInvoiceViaServer,
  createSaasCheckoutViaServer,
  simulateDemoPlanViaServer,
  toggleAddonViaServer,
  type OrgBillingOverviewResponse,
} from '../lib/apiClient.ts';
import {
  calculateRecurringMonthlyBrl,
  getDaysUntilPeriodEnd,
  getSubscriptionPeriodState,
  getTrialDaysRemaining,
  SUBSCRIPTION_GRACE_DAYS,
} from '../lib/entitlements.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { ADDON_CATALOG, PLAN_CATALOG } from '../lib/plans.ts';
import {
  formatBRL,
  formatDateBR,
  isSafeMercadoPagoCheckoutUrl,
  redirectToMercadoPagoCheckout,
} from '../lib/utils.ts';
import type { AddonId, BillingCycle, BillingInvoice, PlanId } from '../types/domain.ts';

interface BillingPlanViewProps {
  storeId: string;
  overview: OrgBillingOverviewResponse | null;
  loading?: boolean;
  isDemo?: boolean;
  onRefresh: () => Promise<void>;
  onUpdated?: () => Promise<void>;
}

const INVOICE_STATUS_LABEL: Partial<Record<BillingInvoice['status'], string>> = {
  failed: 'Falhou',
  canceled: 'Cancelada',
  refund_required: 'Cobrada em dobro · peça a devolução ao suporte',
};

const PLAN_ORDER: PlanId[] = ['starter', 'essential', 'pro'];
const ADDON_ORDER: AddonId[] = [
  'addon_fiscal',
  'addon_extra_register',
  'addon_extra_store',
];

export const BillingPlanView: React.FC<BillingPlanViewProps> = ({
  storeId,
  overview,
  loading,
  isDemo,
  onRefresh,
  onUpdated,
}) => {
  const [billingCycle, setBillingCycle] = useState<BillingCycle>(
    overview?.subscription.billingCycle || 'monthly',
  );
  const [paymentMethod, setPaymentMethod] = useState<'pix' | 'cartao_recorrente'>('pix');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [activeInvoice, setActiveInvoice] = useState<BillingInvoice | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  if (loading && !overview) {
    return (
      <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center text-sm text-[#4E5C2E] dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#B4BEA3]">
        Carregando dados da assinatura e uso da organização...
      </div>
    );
  }

  if (!overview) {
    return (
      <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6 text-sm text-[#4E5C2E] dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#B4BEA3]">
        Não foi possível carregar o faturamento da organização agora.
      </div>
    );
  }

  const { subscription, usage, quotas, invoices, organization } = overview;
  const trialDaysLeft = getTrialDaysRemaining(subscription);
  const hasCardRecurrence = Boolean(subscription.mpPreapprovalId) && !subscription.recurrenceStatus;
  const periodState = getSubscriptionPeriodState(subscription);
  const daysToRenew = getDaysUntilPeriodEnd(subscription);
  const renewalNotice =
    periodState === 'expired'
      ? `O plano venceu em ${formatDateBR(subscription.currentPeriodEnd)} e os recursos pagos estão bloqueados. Renove abaixo para liberar na hora da confirmação do pagamento.`
      : periodState === 'grace'
        ? `O plano venceu em ${formatDateBR(subscription.currentPeriodEnd)}. A loja segue funcionando por até ${SUBSCRIPTION_GRACE_DAYS} dias após o vencimento; renove abaixo para não parar.`
        : subscription.expirationEnforced && !hasCardRecurrence && daysToRenew <= 7
          ? `O plano vence em ${formatDateBR(subscription.currentPeriodEnd)}. Renove abaixo; os dias que faltam são somados ao novo período.`
          : null;

  const reloadAll = async () => {
    await onRefresh();
    if (onUpdated) await onUpdated();
  };

  const handleSubscribePlan = async (targetPlanId: PlanId) => {
    setBusyKey(`plan_${targetPlanId}`);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await createSaasCheckoutViaServer({
        storeId,
        targetPlanId,
        billingCycle,
        paymentMethod,
        addons: subscription.addons,
      });
      setActiveInvoice(res.invoice);
      if (
        res.checkoutMode === 'mercadopago_live' &&
        res.invoice.checkoutUrl &&
        isSafeMercadoPagoCheckoutUrl(res.invoice.checkoutUrl)
      ) {
        const navResult = redirectToMercadoPagoCheckout(res.invoice.checkoutUrl);
        if (navResult === 'redirected') {
          setFeedback('Redirecionando para o checkout seguro do Mercado Pago...');
          return;
        }
      }
      setFeedback(
        res.checkoutMode === 'mercadopago_live'
          ? `Cobrança Mercado Pago gerada para o plano ${PLAN_CATALOG[targetPlanId].name}.`
          : `Fatura de demonstração gerada para o plano ${PLAN_CATALOG[targetPlanId].name}. Conclua abaixo para ativar imediatamente.`,
      );
      await reloadAll();
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setBusyKey(null);
    }
  };

  const isSimulatedInvoice = (inv: BillingInvoice) =>
    Boolean(inv.mpPaymentId?.startsWith('mp_sim_') || inv.mpPreapprovalId?.startsWith('pre_sim_'));

  const handleConfirmSandbox = async (invoiceId: string) => {
    setBusyKey(`confirm_${invoiceId}`);
    setErrorMsg(null);
    try {
      await confirmSandboxInvoiceViaServer(storeId, invoiceId);
      setActiveInvoice(null);
      setFeedback('Assinatura confirmada e recursos liberados para toda a organização.');
      await reloadAll();
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleAddon = async (addonId: AddonId, delta: number) => {
    setBusyKey(`addon_${addonId}`);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await toggleAddonViaServer(storeId, addonId, delta);
      if (res.invoice) {
        setActiveInvoice(res.invoice);
        setFeedback(
          `Cobrança de ${formatBRL(res.invoice.amountBrl)} gerada para ${ADDON_CATALOG[addonId].name}. O módulo é liberado quando o pagamento for confirmado.`,
        );
      } else {
        setFeedback(`Módulo ${ADDON_CATALOG[addonId].name} atualizado na assinatura.`);
      }
      await reloadAll();
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setBusyKey(null);
    }
  };

  const handleSimulateDemo = async (planId: PlanId, status: 'active' | 'trialing') => {
    setBusyKey(`demo_${planId}_${status}`);
    setErrorMsg(null);
    try {
      await simulateDemoPlanViaServer(storeId, planId, status, billingCycle);
      setFeedback(
        status === 'trialing'
          ? 'Modo Trial de 20 dias ativado na demonstração (recursos Essential liberados).'
          : `Plano ${PLAN_CATALOG[planId].name} ativado na demonstração.`,
      );
      await reloadAll();
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setBusyKey(null);
    }
  };

  const meters = [
    {
      label: 'Caixas PDV ativos',
      current: usage.activeRegistersCount,
      limit: quotas.maxRegisters,
    },
    {
      label: 'Usuários ativos',
      current: usage.activeUsersCount,
      limit: quotas.maxUsers,
    },
    {
      label: 'Lojas / CNPJs',
      current: usage.activeStoresCount,
      limit: quotas.maxStores,
    },
    {
      label: 'Emissões fiscais no mês',
      current: usage.fiscalDocumentsCount,
      limit: quotas.fiscalMonthlyQuota,
    },
  ];

  const projectedMonthly = calculateRecurringMonthlyBrl(
    subscription.planId,
    billingCycle,
    subscription.addons,
  );

  return (
    <div className="space-y-6">
      {/* Banner Trial ou Status da Assinatura */}
      <div className="flex flex-col gap-3 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 sm:flex-row sm:items-center sm:justify-between dark:border-[#323A27] dark:bg-[#1D2218]">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-[#4E5C2E] dark:text-[#B4BEA3]">
            Organização · {organization.name}
          </p>
          <h1 className="mt-0.5 text-xl font-bold text-[#2C3618] dark:text-[#F4F1E6]">
            Meu Plano &amp; Faturamento — {PLAN_CATALOG[quotas.effectivePlanId].name}
          </h1>
          <p className="mt-1 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
            {subscription.status === 'trialing'
              ? `Teste grátis de 20 dias sem cartão · restam ${trialDaysLeft} dia(s) com recursos Essential liberados.`
              : `Status: ${subscription.status === 'active' ? 'Ativo' : subscription.status} · Ciclo ${subscription.billingCycle === 'annual' ? 'Anual' : 'Mensal'} · Recorrência atual ${formatBRL(subscription.monthlyRecurringBrl)}/mês${subscription.expirationEnforced ? ` · Pago até ${formatDateBR(subscription.currentPeriodEnd)}` : ''}`}
          </p>
          {subscription.recurrenceStatus && (
            <p className="mt-1 text-xs font-medium text-[#964427] dark:text-[#F0997B]">
              A cobrança automática no cartão foi {subscription.recurrenceStatus === 'paused' ? 'pausada' : 'cancelada'} no
              Mercado Pago. Assine de novo antes do vencimento para continuar.
            </p>
          )}
        </div>

        <div className="flex items-center gap-2 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-1 dark:border-[#323A27] dark:bg-[#141710]">
          <button
            type="button"
            onClick={() => setBillingCycle('monthly')}
            className={`rounded-md px-3 py-1.5 text-xs font-semibold cursor-pointer ${
              billingCycle === 'monthly'
                ? 'bg-[#3D4C20] text-[#FFFDF7]'
                : 'text-[#2C3618] dark:text-[#F4F1E6]'
            }`}
          >
            Mensal
          </button>
          <button
            type="button"
            onClick={() => setBillingCycle('annual')}
            className={`rounded-md px-3 py-1.5 text-xs font-semibold cursor-pointer ${
              billingCycle === 'annual'
                ? 'bg-[#3D4C20] text-[#FFFDF7]'
                : 'text-[#2C3618] dark:text-[#F4F1E6]'
            }`}
          >
            Anual (2 meses grátis · ~18% off)
          </button>
        </div>
      </div>

      {/* Simulador rapido de planos na conta Demo */}
      {isDemo && (
        <div className="flex flex-col gap-3 rounded-xl border border-[#556B2F]/35 bg-[#EBF0DB] p-4 sm:flex-row sm:items-center sm:justify-between dark:border-[#6A8339]/45 dark:bg-[#242C1B]">
          <div className="flex items-start gap-2">
            <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-[#3D4C20] dark:text-[#A9BD78]" />
            <div>
              <p className="text-xs font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                Simulador de Planos (Ambiente Demonstração)
              </p>
              <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                Alterne o plano ativo instantaneamente para testar hard limits e módulos por perfil.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => void handleSimulateDemo('starter', 'trialing')}
              className="rounded-lg border border-[#3D4C20]/30 bg-[#FFFDF7] px-3 py-1.5 text-xs font-semibold text-[#2C3618] hover:bg-[#FAF6EC] dark:border-[#6A8339]/40 dark:bg-[#1D2218] dark:text-[#F4F1E6] cursor-pointer"
            >
              Trial 20 dias
            </button>
            {PLAN_ORDER.map((pid) => (
              <button
                key={pid}
                type="button"
                disabled={busyKey !== null}
                onClick={() => void handleSimulateDemo(pid, 'active')}
                className="rounded-lg border border-[#3D4C20]/30 bg-[#FFFDF7] px-3 py-1.5 text-xs font-semibold text-[#2C3618] hover:bg-[#FAF6EC] dark:border-[#6A8339]/40 dark:bg-[#1D2218] dark:text-[#F4F1E6] cursor-pointer"
              >
                Simular {PLAN_CATALOG[pid].name}
              </button>
            ))}
          </div>
        </div>
      )}

      {renewalNotice && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-xl border border-[#964427]/40 bg-[#F8E9DF] px-4 py-3 text-xs font-medium text-[#964427] dark:border-[#964427]/60 dark:bg-[#2F1D17] dark:text-[#F0997B]"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" />
          {renewalNotice}
        </div>
      )}

      {feedback && (
        <div className="flex items-center gap-2 rounded-xl border border-[#556B2F]/35 bg-[#EBF0DB] px-4 py-3 text-xs font-medium text-[#2C3618] dark:border-[#6A8339]/45 dark:bg-[#242C1B] dark:text-[#F4F1E6]">
          <CheckCircle2 className="h-4 w-4 text-[#3D4C20] dark:text-[#A9BD78]" />
          {feedback}
        </div>
      )}

      {errorMsg && (
        <div className="flex items-center gap-2 rounded-xl border border-[#964427]/40 bg-[#F8E9DF] px-4 py-3 text-xs font-medium text-[#964427] dark:border-[#964427]/60 dark:bg-[#2F1D17] dark:text-[#F0997B]">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          {errorMsg}
        </div>
      )}

      {/* 4 Medidores de Cota */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {meters.map((m) => {
          const unlimited = m.limit === -1;
          const pct = unlimited
            ? 15
            : m.limit === 0
              ? 100
              : Math.min(100, Math.round((m.current / m.limit) * 100));
          const warn = !unlimited && m.limit > 0 && pct >= 80;
          return (
            <div
              key={m.label}
              className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-4 dark:border-[#323A27] dark:bg-[#1D2218]"
            >
              <p className="text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                {m.label}
              </p>
              <p className="mt-1 tabular-nums text-lg font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                {m.current} / {unlimited ? 'Ilimitado' : m.limit}
              </p>
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[#DFD6BE] dark:bg-[#323A27]">
                <div
                  className={`h-full transition-all ${
                    warn ? 'bg-[#964427]' : 'bg-[#3D4C20] dark:bg-[#A9BD78]'
                  }`}
                  style={{ width: `${unlimited ? 20 : pct}%` }}
                />
              </div>
              {warn && (
                <p className="mt-1 text-[11px] font-medium text-[#964427] dark:text-[#F0997B]">
                  Uso acima de 80% da franquia
                </p>
              )}
            </div>
          );
        })}
      </div>

      {/* Forma de pagamento Mercado Pago SaaS + Resumo de Checkout pendente */}
      <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-4 dark:border-[#323A27] dark:bg-[#1D2218]">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="text-xs font-bold text-[#2C3618] dark:text-[#F4F1E6]">
              Método de cobrança recorrente da assinatura CampoPet (Mercado Pago)
            </p>
            <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
              Total projetado no ciclo {billingCycle === 'annual' ? 'anual' : 'mensal'}:{' '}
              <strong className="tabular-nums">{formatBRL(projectedMonthly)}/mês</strong>
            </p>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setPaymentMethod('pix')}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold cursor-pointer ${
                paymentMethod === 'pix'
                  ? 'border-[#3D4C20] bg-[#3D4C20] text-[#FFFDF7]'
                  : 'border-[#DFD6BE] bg-[#FAF6EC] text-[#2C3618] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]'
              }`}
            >
              <QrCode className="h-3.5 w-3.5" />
              Pix
            </button>
            <button
              type="button"
              onClick={() => setPaymentMethod('cartao_recorrente')}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold cursor-pointer ${
                paymentMethod === 'cartao_recorrente'
                  ? 'border-[#3D4C20] bg-[#3D4C20] text-[#FFFDF7]'
                  : 'border-[#DFD6BE] bg-[#FAF6EC] text-[#2C3618] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]'
              }`}
            >
              <CreditCard className="h-3.5 w-3.5" />
              Cartão Recorrente
            </button>
          </div>
        </div>

        {activeInvoice && activeInvoice.status === 'pending' && (
          <div className="mt-4 rounded-lg border border-[#3D4C20]/30 bg-[#FAF6EC] p-4 dark:border-[#6A8339]/40 dark:bg-[#141710]">
            <p className="text-xs font-bold text-[#2C3618] dark:text-[#F4F1E6]">
              Fatura aberta: {activeInvoice.description} ·{' '}
              <span className="tabular-nums">{formatBRL(activeInvoice.amountBrl)}</span>
            </p>
            {activeInvoice.qrCode && (
              <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-start">
                {activeInvoice.qrCodeBase64 && (
                  <img
                    src={`data:image/png;base64,${activeInvoice.qrCodeBase64}`}
                    alt="QR Code Pix Mercado Pago"
                    width={128}
                    height={128}
                    decoding="async"
                    className="h-32 w-32 shrink-0 rounded-lg border border-[#DFD6BE] bg-white p-1.5"
                  />
                )}
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="text-[11px] font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                    Código Pix Copia e Cola:
                  </p>
                  <pre className="overflow-x-auto rounded border border-[#DFD6BE] bg-[#FFFDF7] p-2 text-[11px] text-[#2C3618] dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#F4F1E6]">
                    {activeInvoice.qrCode}
                  </pre>
                </div>
              </div>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              {activeInvoice.checkoutUrl &&
                isSafeMercadoPagoCheckoutUrl(activeInvoice.checkoutUrl) && (
                  <a
                    href={activeInvoice.checkoutUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(ev) => {
                      const res = redirectToMercadoPagoCheckout(activeInvoice.checkoutUrl!);
                      if (res === 'redirected') {
                        ev.preventDefault();
                      }
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#3D4C20] px-3 py-1.5 text-xs font-semibold text-[#3D4C20] dark:border-[#A9BD78] dark:text-[#A9BD78]"
                  >
                    Abrir checkout Mercado Pago
                  </a>
                )}
              {isSimulatedInvoice(activeInvoice) ? (
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() => void handleConfirmSandbox(activeInvoice.id)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3.5 py-1.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Confirmar pagamento (simulação)
                </button>
              ) : (
                <p className="text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                  {activeInvoice.kind === 'addon' ? 'O módulo' : 'O plano'} é liberado assim que o Mercado Pago confirmar o
                  pagamento.
                </p>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 3 Planos Good-Better-Best */}
      <div className="grid gap-4 lg:grid-cols-3">
        {PLAN_ORDER.map((pid) => {
          const plan = PLAN_CATALOG[pid];
          const isSamePlan = subscription.status === 'active' && subscription.planId === pid;
          // No Pix a renovação é manual; no cartão o Mercado Pago cobra sozinho.
          const isCurrent =
            isSamePlan && subscription.billingCycle === billingCycle && (hasCardRecurrence || Boolean(isDemo));
          const displayPrice =
            billingCycle === 'annual'
              ? plan.annualMonthlyPriceBrl
              : plan.monthlyPriceBrl;

          return (
            <div
              key={pid}
              className={`flex flex-col justify-between rounded-xl border p-5 ${
                pid === 'essential'
                  ? 'border-[#3D4C20] bg-[#FFFDF7] shadow-sm dark:border-[#A9BD78] dark:bg-[#1D2218]'
                  : 'border-[#DFD6BE] bg-[#FFFDF7] dark:border-[#323A27] dark:bg-[#1D2218]'
              }`}
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-lg font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                    {plan.name}
                  </h2>
                  {plan.badge && (
                    <span className="text-xs font-bold uppercase tracking-wide text-[#964427] dark:text-[#F0997B]">
                      {plan.badge}
                    </span>
                  )}
                </div>
                <p className="mt-1 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                  {plan.tagline}
                </p>

                <div className="mt-4 border-y border-[#DFD6BE] py-3 dark:border-[#323A27]">
                  <p className="tabular-nums text-2xl font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                    {formatBRL(displayPrice)}
                    <span className="text-xs font-normal text-[#4E5C2E] dark:text-[#B4BEA3]">
                      /mês
                    </span>
                  </p>
                  {billingCycle === 'annual' && (
                    <p className="mt-0.5 tabular-nums text-[11px] font-medium text-[#3D4C20] dark:text-[#A9BD78]">
                      Cobrado anualmente: {formatBRL(plan.annualTotalBrl)}/ano ({plan.annualDiscountPercent}% off)
                    </p>
                  )}
                </div>

                <ul className="mt-4 space-y-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]">
                  {plan.highlights.map((item) => (
                    <li key={item} className="flex items-start gap-2">
                      <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#3D4C20] dark:text-[#A9BD78]" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <button
                type="button"
                disabled={isCurrent || busyKey !== null}
                onClick={() => void handleSubscribePlan(pid)}
                className={`mt-5 w-full rounded-lg py-2.5 text-xs font-bold cursor-pointer disabled:opacity-55 ${
                  isCurrent
                    ? 'border border-[#3D4C20] bg-[#EBF0DB] text-[#2C3618] dark:border-[#A9BD78] dark:bg-[#242C1B] dark:text-[#F4F1E6]'
                    : 'bg-[#3D4C20] text-[#FFFDF7] hover:bg-[#4B5D28]'
                }`}
              >
                {isCurrent
                  ? 'Plano atual contratado'
                  : busyKey === `plan_${pid}`
                    ? 'Gerando cobrança...'
                    : isSamePlan && subscription.billingCycle === billingCycle
                      ? `Renovar ${plan.name}`
                      : isSamePlan
                        ? `Mudar para o ciclo ${billingCycle === 'annual' ? 'anual' : 'mensal'}`
                        : `Assinar ${plan.name}`}
              </button>
            </div>
          );
        })}
      </div>

      {/* Add-ons Modulares */}
      <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 dark:border-[#323A27] dark:bg-[#1D2218]">
        <h2 className="text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
          Módulos Adicionais (Add-ons)
        </h2>
        <p className="mt-0.5 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
          Expanda caixas PDV, CNPJs ou habilite emissão fiscal sem trocar de faixa de plano. Ao ativar, você paga por Pix os
          dias que faltam do período; a partir da renovação, o valor entra na mensalidade.
        </p>

        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          {ADDON_ORDER.map((aid) => {
            const addon = ADDON_CATALOG[aid];
            const count = Number(subscription.addons?.[aid] || 0);
            const eligible = addon.eligiblePlans.includes(quotas.effectivePlanId);

            return (
              <div
                key={aid}
                className="flex items-start justify-between gap-3 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3.5 dark:border-[#323A27] dark:bg-[#141710]"
              >
                <div className="min-w-0">
                  <p className="text-xs font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                    {addon.name} ·{' '}
                    <span className="tabular-nums text-[#3D4C20] dark:text-[#A9BD78]">
                      +{formatBRL(addon.monthlyPriceBrl)}/mês
                    </span>
                  </p>
                  <p className="mt-1 text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                    {addon.description}
                  </p>
                  {!eligible && (
                    <p className="mt-1 text-[11px] font-medium text-[#3D4C20] dark:text-[#A9BD78]">
                      Já incluso no plano {PLAN_CATALOG[quotas.effectivePlanId].name}
                    </p>
                  )}
                </div>

                {eligible && (
                  <div className="flex shrink-0 items-center gap-1.5">
                    {addon.repeatable ? (
                      <>
                        <button
                          type="button"
                          disabled={count <= 0 || busyKey !== null}
                          aria-label={`Remover ${addon.name}`}
                          onClick={() => void handleToggleAddon(aid, -1)}
                          className="rounded border border-[#DFD6BE] p-1 text-[#2C3618] disabled:opacity-40 dark:border-[#323A27] dark:text-[#F4F1E6] cursor-pointer"
                        >
                          <Minus className="h-3.5 w-3.5" />
                        </button>
                        <span className="w-6 text-center text-xs font-bold tabular-nums text-[#2C3618] dark:text-[#F4F1E6]">
                          {count}
                        </span>
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          aria-label={`Adicionar ${addon.name}`}
                          onClick={() => void handleToggleAddon(aid, 1)}
                          className="rounded border border-[#DFD6BE] p-1 text-[#2C3618] disabled:opacity-40 dark:border-[#323A27] dark:text-[#F4F1E6] cursor-pointer"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={busyKey !== null}
                        onClick={() => void handleToggleAddon(aid, count > 0 ? -1 : 1)}
                        className={`rounded-lg px-3 py-1.5 text-xs font-semibold cursor-pointer ${
                          count > 0
                            ? 'border border-[#964427]/40 bg-[#F8E9DF] text-[#964427] dark:bg-[#2F1D17] dark:text-[#F0997B]'
                            : 'bg-[#3D4C20] text-[#FFFDF7]'
                        }`}
                      >
                        {count > 0 ? 'Desativar' : 'Ativar'}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Historico de faturas */}
      <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 dark:border-[#323A27] dark:bg-[#1D2218]">
        <h2 className="text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
          Histórico de Faturas da Organização
        </h2>
        {invoices.length === 0 ? (
          <p className="mt-3 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
            Nenhuma cobrança emitida até o momento.
          </p>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[#DFD6BE] text-[#4E5C2E] dark:border-[#323A27] dark:text-[#B4BEA3]">
                  <th className="py-2 pr-3 font-semibold">Data</th>
                  <th className="py-2 pr-3 font-semibold">Descrição</th>
                  <th className="py-2 pr-3 font-semibold">Pagamento</th>
                  <th className="py-2 pr-3 font-semibold">Valor</th>
                  <th className="py-2 font-semibold">Status</th>
                </tr>
              </thead>
              <tbody>
                {invoices.map((inv) => (
                  <tr
                    key={inv.id}
                    className="border-b border-[#DFD6BE]/60 dark:border-[#323A27]/60"
                  >
                    <td className="py-2 pr-3 tabular-nums text-[#4E5C2E] dark:text-[#B4BEA3]">
                      {formatDateBR(inv.issuedAt)}
                    </td>
                    <td className="py-2 pr-3 font-medium text-[#2C3618] dark:text-[#F4F1E6]">
                      {inv.description}
                    </td>
                    <td className="py-2 pr-3 text-[#4E5C2E] dark:text-[#B4BEA3]">
                      {inv.paymentMethod === 'pix' ? 'Pix' : 'Cartão Recorrente'}
                    </td>
                    <td className="py-2 pr-3 tabular-nums font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                      {formatBRL(inv.amountBrl)}
                    </td>
                    <td className="py-2">
                      {inv.status === 'paid' ? (
                        <span className="font-semibold text-[#3D4C20] dark:text-[#A9BD78]">
                          Pago
                        </span>
                      ) : inv.status === 'pending' && !isSimulatedInvoice(inv) ? (
                        <button
                          type="button"
                          onClick={() => setActiveInvoice(inv)}
                          className="font-semibold text-[#964427] underline dark:text-[#F0997B] cursor-pointer"
                        >
                          Aguardando pagamento (ver cobrança)
                        </button>
                      ) : inv.status === 'pending' ? (
                        <button
                          type="button"
                          onClick={() => void handleConfirmSandbox(inv.id)}
                          className="font-semibold text-[#964427] underline dark:text-[#F0997B] cursor-pointer"
                        >
                          Pendente (confirmar simulação)
                        </button>
                      ) : (
                        <span className="text-[#4E5C2E] dark:text-[#B4BEA3]">
                          {INVOICE_STATUS_LABEL[inv.status] || inv.status}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
