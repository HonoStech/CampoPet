import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, CheckCircle2, Download, Minus, Plus, Sparkles } from 'lucide-react';
import {
  confirmSandboxInvoiceViaServer,
  downloadAddonOrderBlob,
  downloadContractBlob,
  endAnnualPlanViaServer,
  simulateDemoPlanViaServer,
  stopAutomaticChargeViaServer,
  toggleAddonViaServer,
  withdrawPurchaseViaServer,
  type OrgBillingOverviewResponse,
} from '../lib/apiClient.ts';
import { describeAuthorizedCharge, sanitizeAddons, type PlanSelection } from '../lib/contracting.ts';
import { getTrialDaysRemaining } from '../lib/entitlements.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { canPayAnotherWay, describePlanNotice, hasCardRecurrence, nextChargeDate, payAnotherWayLabel } from '../lib/planNotice.ts';
import { ADDON_CATALOG, PLAN_CATALOG, TRIAL_DURATION_DAYS } from '../lib/plans.ts';
import { formatBRL, formatDateBR, redirectToMercadoPagoCheckout, todayIsoDate } from '../lib/utils.ts';
import type { AddonId, AddonTerms, BillingCycle, BillingInvoice, OrganizationSubscription, PlanId, ServiceContract } from '../types/domain.ts';
import { AddonOrderDialog } from './contracting/AddonOrderDialog.tsx';
import { CheckoutLink } from './contracting/CheckoutLink.tsx';
import { PlanCheckoutModal } from './contracting/PlanCheckoutModal.tsx';
import { SupportContact } from './contracting/SupportContact.tsx';
import { saveBlob } from './fiscal/panel.ts';

interface BillingPlanViewProps {
  storeId: string;
  accountEmail: string;
  overview: OrgBillingOverviewResponse | null;
  loading?: boolean;
  isDemo?: boolean;
  /** Só o proprietário contrata, muda ou cancela o plano. */
  isOwner: boolean;
  /** A pessoa acabou de voltar da página de pagamento. */
  isReturning?: boolean;
  onRefresh: (checkPayment?: boolean) => Promise<void>;
  onUpdated?: () => Promise<void>;
}

const INVOICE_STATUS: Record<BillingInvoice['status'], string> = {
  pending: 'Aguardando pagamento',
  paid: 'Pago',
  failed: 'Não pago',
  canceled: 'Cancelado',
  refund_required: 'Valor a devolver',
  refunded: 'Devolvido',
  charged_back: 'Devolvido pelo banco (contestação)',
};

const PAYMENT_LABEL: Record<BillingInvoice['paymentMethod'], string> = {
  pix: 'Pix',
  cartao_recorrente: 'Mercado Pago, cobrança automática',
  checkout_pro: 'Mercado Pago, pagamento único',
};

const SUBSCRIPTION_STATUS: Record<OrganizationSubscription['status'], string> = {
  trialing: 'Teste grátis',
  active: 'Ativo',
  past_due: 'Pagamento atrasado',
  canceled: 'Encerrado',
  expired: 'Vencido',
};

const CONTRACT_STATUS: Record<ServiceContract['status'], string> = {
  awaiting_payment: 'Aguardando pagamento',
  active: 'Em vigor',
  replaced: 'Trocado por outro plano',
  canceled: 'Encerrado',
};

const PLAN_ORDER = Object.keys(PLAN_CATALOG) as PlanId[];
const cycleLabel = (cycle: BillingCycle) => (cycle === 'annual' ? 'anual' : 'mensal');
const isSimulated = (inv: BillingInvoice) => Boolean(inv.mpPaymentId?.startsWith('mp_sim_') || inv.mpPreapprovalId?.startsWith('pre_sim_'));

const CARD = 'rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 dark:border-[#323A27] dark:bg-[#1D2218]';
const HEADING = 'text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]';
const SOFT = 'text-xs text-[#4E5C2E] dark:text-[#B4BEA3]';
const SMALL_BUTTON =
  'inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] px-3 py-1.5 text-xs font-semibold text-[#2C3618] hover:bg-[#F1EBDB] disabled:opacity-50 dark:border-[#323A27] dark:text-[#F4F1E6] dark:hover:bg-[#252B1E] cursor-pointer';
const GREEN_BUTTON =
  'inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3.5 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-50 cursor-pointer';

export const BillingPlanView: React.FC<BillingPlanViewProps> = ({
  storeId,
  accountEmail,
  overview,
  loading,
  isDemo,
  isOwner,
  isReturning,
  onRefresh,
  onUpdated,
}) => {
  const [billingCycle, setBillingCycle] = useState<BillingCycle>(overview?.subscription.billingCycle || 'monthly');
  const [checkout, setCheckout] = useState<PlanSelection | null>(null);
  const [addonOrder, setAddonOrder] = useState<{ addonId: AddonId; terms: AddonTerms } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Fatura de versão antiga não tem referência no Mercado Pago: não há o que conferir nem link para abrir.
  const openInvoice = overview?.invoices.find((inv) => inv.status === 'pending' && !inv.chainId && (inv.reference || isSimulated(inv)));
  const openInvoiceId = openInvoice?.id;
  // Fatura que esta tela espera confirmar. Na volta do pagamento, é a mais recente, mesmo que o aviso já tenha chegado.
  const waitingFor = useRef(isReturning ? 'latest' : '');
  const refresh = useRef(onRefresh);
  const updated = useRef(onUpdated);
  const latest = useRef(overview);
  useEffect(() => {
    refresh.current = onRefresh;
    updated.current = onUpdated;
    latest.current = overview;
  });

  // De volta do pagamento, confere sozinho por dois minutos. Depois disso, o botão confere na hora.
  useEffect(() => {
    if (!isReturning || !openInvoiceId) return;
    let tries = 0;
    const check = () => {
      tries += 1;
      if (tries > 20) clearInterval(timer);
      else void refresh.current(true);
    };
    const timer = setInterval(check, 6_000);
    check();
    return () => clearInterval(timer);
  }, [isReturning, openInvoiceId]);

  const isLoaded = overview !== null;
  useEffect(() => {
    if (!isLoaded) return;
    if (openInvoiceId) {
      waitingFor.current = openInvoiceId;
      return;
    }
    const awaited = waitingFor.current;
    waitingFor.current = '';
    const invoice = awaited === 'latest' ? latest.current?.invoices[0] : latest.current?.invoices.find((inv) => inv.id === awaited);
    if (invoice?.status !== 'paid') return;
    setFeedback('Pagamento confirmado. O que você contratou já está liberado.');
    void updated.current?.();
  }, [isLoaded, openInvoiceId]);

  if (!overview) {
    return (
      <div className={`${CARD} text-center text-sm text-[#4E5C2E] dark:text-[#B4BEA3]`}>
        {loading ? 'Carregando o plano da empresa…' : 'Não foi possível carregar o plano agora. Atualize a página para tentar de novo.'}
      </div>
    );
  }

  const { subscription, usage, quotas, invoices, contracts, organization } = overview;
  const notice = describePlanNotice(subscription);
  const isPaidPeriod = subscription.status === 'active' && (hasCardRecurrence(subscription) || subscription.expirationEnforced === true);
  const canManage = isOwner || Boolean(isDemo);

  const run = async (key: string, action: () => Promise<string | void>) => {
    setBusyKey(key);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const text = await action();
      if (text) setFeedback(text);
      await onRefresh();
      await onUpdated?.();
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setBusyKey(null);
    }
  };

  const handleOrdered = (invoice: BillingInvoice) => {
    setCheckout(null);
    if (invoice.checkoutUrl && redirectToMercadoPagoCheckout(invoice.checkoutUrl) === 'redirected') {
      setFeedback('Abrindo o pagamento no Mercado Pago…');
      return;
    }
    void run('order', async () => 'Pedido aberto. Conclua o pagamento abaixo.');
  };

  const handleToggleAddon = (addonId: AddonId, delta: 1 | -1) => {
    const { name } = ADDON_CATALOG[addonId];
    if (delta > 0 && !isPaidPeriod && !isDemo) {
      // Sem período pago não há dias a cobrar: o adicional entra junto com o plano.
      setCheckout({
        planId: subscription.planId,
        billingCycle,
        addons: sanitizeAddons({ ...subscription.addons, [addonId]: (subscription.addons?.[addonId] || 0) + 1 }, subscription.planId),
      });
      return;
    }
    if (delta < 0 && !window.confirm(`Desligar ${name}? Ele deixa de funcionar agora, e os dias já pagos viram dias a mais do plano.`)) return;
    void run(`addon_${addonId}`, async () => {
      const { terms } = await toggleAddonViaServer(storeId, addonId, delta);
      if (!terms) return `${name}: assinatura atualizada.`;
      setAddonOrder({ addonId, terms });
      return undefined;
    });
  };

  const confirmAddon = ({ addonId, terms }: { addonId: AddonId; terms: AddonTerms }) =>
    void run('addon_order', async () => {
      const { invoice } = await toggleAddonViaServer(storeId, addonId, 1, terms.hash);
      setAddonOrder(null);
      return `Pix de ${formatBRL(invoice?.amountBrl ?? terms.amountBrl)} gerado para ${ADDON_CATALOG[addonId].name}. O módulo é liberado quando o pagamento for confirmado.`;
    });

  const downloadCopy = (key: string, name: string, load: () => Promise<Blob>) => {
    setBusyKey(key);
    setErrorMsg(null);
    load()
      .then((blob) => saveBlob(blob, `${name}.pdf`))
      .catch((err: unknown) => setErrorMsg(classifyError(err).userMessage))
      .finally(() => setBusyKey(null));
  };

  const handleWithdraw = (inv: BillingInvoice) => {
    if (!window.confirm(`Desistir desta compra e receber ${formatBRL(inv.amountBrl)} de volta? O que ela liberou deixa de funcionar agora.`)) return;
    void run(`withdraw_${inv.id}`, async () => {
      const { isRefunded } = await withdrawPurchaseViaServer(storeId, inv.id);
      return isRefunded
        ? 'Desistência confirmada. O valor volta pelo mesmo meio de pagamento.'
        : 'Desistência registrada. A devolução será feita em até 2 dias úteis, pelo mesmo meio de pagamento.';
    });
  };

  const handleStopRecurrence = () => {
    const endsOn = formatDateBR(subscription.currentPeriodEnd);
    if (!window.confirm(`Cancelar a cobrança automática? Nada mais será cobrado sozinho, e o plano funciona até ${endsOn}.`)) return;
    void run('stop', async () => {
      const { renewedUntil } = await stopAutomaticChargeViaServer(storeId);
      return `Cobrança automática cancelada. O plano funciona até ${renewedUntil ? formatDateBR(renewedUntil) : endsOn}.`;
    });
  };

  /** Cancela a cobrança antiga antes de abrir o pedido: com as duas vivas, a loja poderia pagar duas vezes. */
  const handlePayAnotherWay = (selection: PlanSelection) => {
    const question =
      'Cancelar a cobrança automática antiga e pagar de novo? O Mercado Pago para de tentar a cobrança antiga, e o plano só renova quando o novo pagamento for aprovado.';
    if (!window.confirm(question)) return;
    void run('pay_again', async () => {
      const { renewedUntil, isRecurrenceKept } = await stopAutomaticChargeViaServer(storeId, subscription.currentPeriodEnd);
      if (isRecurrenceKept && renewedUntil) {
        return `A renovação já foi paga, e o plano vale até ${formatDateBR(renewedUntil)}. Não precisa pagar de novo.`;
      }
      if (renewedUntil) {
        return `A cobrança antiga tinha acabado de ser aprovada, e o plano vale até ${formatDateBR(renewedUntil)}. Não precisa pagar de novo. A cobrança automática foi cancelada.`;
      }
      setCheckout(selection);
      return undefined;
    });
  };

  const handleEndAnnual = () =>
    run('end', async () => {
      const { endRequest } = await endAnnualPlanViaServer(storeId, true);
      const months = `${endRequest.monthsToRefund} ${endRequest.monthsToRefund === 1 ? 'mês' : 'meses'}`;
      const question = `Encerrar o plano anual? O sistema funciona até ${formatDateBR(endRequest.accessUntil)}, e você recebe ${formatBRL(endRequest.amountBrl)} de volta (${months} sem uso) em até 10 dias. Não dá para desfazer.`;
      if (!window.confirm(question)) return undefined;
      await endAnnualPlanViaServer(storeId, false);
      return `Plano anual encerrado a pedido. A devolução de ${formatBRL(endRequest.amountBrl)} sai em até 10 dias.`;
    });

  const handleSimulateDemo = (planId: PlanId, status: 'active' | 'trialing') =>
    run(`demo_${planId}_${status}`, async () => {
      await simulateDemoPlanViaServer(storeId, planId, status, billingCycle);
      return status === 'trialing' ? 'Teste grátis ligado na demonstração.' : `Plano ${PLAN_CATALOG[planId].name} ligado na demonstração.`;
    });

  const meters = [
    { label: 'Caixas abertos', current: usage.activeRegistersCount, limit: quotas.maxRegisters },
    { label: 'Pessoas com acesso e convites em aberto', current: usage.activeUsersCount, limit: quotas.maxUsers },
    { label: 'Lojas (CNPJ)', current: usage.activeStoresCount, limit: quotas.maxStores },
    { label: 'Notas emitidas no mês', current: usage.fiscalDocumentsCount, limit: quotas.fiscalMonthlyQuota },
  ];

  return (
    <div className="space-y-6">
      {checkout && (
        <PlanCheckoutModal storeId={storeId} initialSelection={checkout} accountEmail={accountEmail} onClose={() => setCheckout(null)} onOrdered={handleOrdered} />
      )}
      <SupportContact className={SOFT} />
      {addonOrder && (
        <AddonOrderDialog
          terms={addonOrder.terms}
          busy={busyKey !== null}
          isPaying={busyKey === 'addon_order'}
          errorMsg={errorMsg}
          onConfirm={() => confirmAddon(addonOrder)}
          onClose={() => setAddonOrder(null)}
        />
      )}

      <div className={`flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between ${CARD}`}>
        <div>
          <p className={SOFT}>{organization.name}</p>
          <h1 className="mt-0.5 text-xl font-bold text-[#2C3618] dark:text-[#F4F1E6]">Meu Plano &amp; Uso: {PLAN_CATALOG[quotas.effectivePlanId].name}</h1>
          <p className={`mt-1 ${SOFT}`}>
            {subscription.status === 'trialing'
              ? `Teste grátis de ${TRIAL_DURATION_DAYS} dias, sem cartão. Restam ${getTrialDaysRemaining(subscription)} dia(s).`
              : `${SUBSCRIPTION_STATUS[subscription.status]} · ${cycleLabel(subscription.billingCycle)}${subscription.monthlyRecurringBrl === undefined ? '' : ` · ${formatBRL(subscription.monthlyRecurringBrl)} por mês`}${
                  subscription.expirationEnforced ? ` · pago até ${formatDateBR(subscription.currentPeriodEnd)}` : ''
                }`}
          </p>
          {subscription.status === 'active' && subscription.expirationEnforced && (
            <p className={`mt-1 ${SOFT}`}>
              {hasCardRecurrence(subscription)
                ? subscription.renewalDeclinedAt
                  ? `A cobrança da renovação foi recusada em ${formatDateBR(subscription.renewalDeclinedAt)}.`
                  : `${nextChargeDate(subscription) >= todayIsoDate() ? 'Próxima cobrança automática' : 'Cobrança automática ainda não confirmada'}: ${formatDateBR(nextChargeDate(subscription))}, no cartão ou no meio que você autorizou no Mercado Pago.`
                : subscription.recurrenceStatus
                  ? `A cobrança automática está ${subscription.recurrenceStatus === 'paused' ? 'pausada' : 'cancelada'}. O plano não renova sozinho.`
                  : 'Pagamento único: o plano não renova sozinho.'}
            </p>
          )}
        </div>
        {canManage && (
          <div className="flex flex-wrap gap-2">
            {hasCardRecurrence(subscription) && subscription.status === 'active' && (
              <button type="button" disabled={busyKey !== null} onClick={handleStopRecurrence} className={SMALL_BUTTON}>
                Cancelar cobrança automática
              </button>
            )}
            {isPaidPeriod && subscription.billingCycle === 'annual' && !subscription.endRequest && !isDemo && (
              <button type="button" disabled={busyKey !== null} onClick={() => void handleEndAnnual()} className={SMALL_BUTTON}>
                Encerrar o plano anual
              </button>
            )}
          </div>
        )}
      </div>

      {isDemo && (
        <div className="flex flex-col gap-3 rounded-xl border border-[#556B2F]/35 bg-[#EBF0DB] p-4 sm:flex-row sm:items-center sm:justify-between dark:border-[#6A8339]/45 dark:bg-[#242C1B]">
          <div className="flex items-start gap-2">
            <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-[#3D4C20] dark:text-[#A9BD78]" />
            <div>
              <p className="text-xs font-bold text-[#2C3618] dark:text-[#F4F1E6]">Simulador de planos (demonstração)</p>
              <p className={SOFT}>Troque o plano para ver os limites e os módulos de cada um.</p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busyKey !== null} onClick={() => void handleSimulateDemo('starter', 'trialing')} className={SMALL_BUTTON}>
              Teste grátis
            </button>
            {PLAN_ORDER.map((pid) => (
              <button key={pid} type="button" disabled={busyKey !== null} onClick={() => void handleSimulateDemo(pid, 'active')} className={SMALL_BUTTON}>
                Simular {PLAN_CATALOG[pid].name}
              </button>
            ))}
          </div>
        </div>
      )}

      {notice && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-xl border border-[#964427]/40 bg-[#F8E9DF] px-4 py-3 text-xs font-medium text-[#964427] dark:border-[#964427]/60 dark:bg-[#2F1D17] dark:text-[#F0997B]"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" />
          {notice.text}
        </div>
      )}

      {feedback && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-xl border border-[#556B2F]/35 bg-[#EBF0DB] px-4 py-3 text-xs font-medium text-[#2C3618] dark:border-[#6A8339]/45 dark:bg-[#242C1B] dark:text-[#F4F1E6]"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0 text-[#3D4C20] dark:text-[#A9BD78]" />
          {feedback}
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-xl border border-[#964427]/40 bg-[#F8E9DF] px-4 py-3 text-xs font-medium text-[#964427] dark:border-[#964427]/60 dark:bg-[#2F1D17] dark:text-[#F0997B]"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" />
          {errorMsg}
        </div>
      )}

      {openInvoice && canManage && (
        <div className={CARD}>
          <h2 className={HEADING}>Pagamento em aberto</h2>
          <p className="mt-1 text-xs text-[#2C3618] dark:text-[#F4F1E6]">
            {openInvoice.description} · <span className="font-bold tabular-nums">{formatBRL(openInvoice.amountBrl)}</span>
          </p>
          {openInvoice.qrCode && (
            <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-start">
              {openInvoice.qrCodeBase64 && (
                <img
                  src={`data:image/png;base64,${openInvoice.qrCodeBase64}`}
                  alt="QR Code Pix do Mercado Pago"
                  width={128}
                  height={128}
                  decoding="async"
                  className="h-32 w-32 shrink-0 rounded-lg border border-[#DFD6BE] bg-white p-1.5"
                />
              )}
              <div className="min-w-0 flex-1 space-y-1">
                <p className={SOFT}>Pix copia e cola:</p>
                <pre className="overflow-x-auto rounded border border-[#DFD6BE] bg-[#FAF6EC] p-2 text-[11px] text-[#2C3618] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]">
                  {openInvoice.qrCode}
                </pre>
              </div>
            </div>
          )}
          <p className={`mt-2 ${SOFT}`}>
            {openInvoice.cardAuthorizedAt
              ? describeAuthorizedCharge(openInvoice.lastAttempt?.status)
              : openInvoice.lastAttempt?.status === 'rejected'
              ? 'A última tentativa não foi aprovada, e nada foi cobrado. Tente de novo ou escolha outro meio de pagamento.'
              : `${openInvoice.kind === 'addon' ? 'O módulo' : 'O plano'} é liberado assim que o Mercado Pago confirmar o pagamento.`}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {!openInvoice.cardAuthorizedAt && <CheckoutLink url={openInvoice.checkoutUrl} className={GREEN_BUTTON} />}
            {isSimulated(openInvoice) ? (
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() =>
                  void run('confirm', async () => {
                    await confirmSandboxInvoiceViaServer(storeId, openInvoice.id);
                  })
                }
                className={GREEN_BUTTON}
              >
                Confirmar pagamento (simulação)
              </button>
            ) : (
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() => {
                  setBusyKey('check');
                  void onRefresh(true).finally(() => setBusyKey(null));
                }}
                className={SMALL_BUTTON}
              >
                {busyKey === 'check' ? 'Conferindo…' : 'Já paguei, conferir'}
              </button>
            )}
          </div>
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {meters.map((m) => {
          const isUnlimited = m.limit === -1;
          const pct = isUnlimited ? 0 : m.limit === 0 ? 100 : Math.min(100, Math.round((m.current / m.limit) * 100));
          // Limite de 1 está sempre cheio: o aviso não diria nada.
          const isNearLimit = m.limit > 1 && pct >= 80;
          return (
            <div key={m.label} className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-4 dark:border-[#323A27] dark:bg-[#1D2218]">
              <p className={`font-medium ${SOFT}`}>{m.label}</p>
              <p className="mt-1 text-lg font-bold tabular-nums text-[#2C3618] dark:text-[#F4F1E6]">
                {m.current} / {isUnlimited ? 'sem limite' : m.limit}
              </p>
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[#DFD6BE] dark:bg-[#323A27]">
                <div className={`h-full transition-all ${isNearLimit ? 'bg-[#964427]' : 'bg-[#3D4C20] dark:bg-[#A9BD78]'}`} style={{ width: `${pct}%` }} />
              </div>
              {isNearLimit && <p className="mt-1 text-[11px] font-medium text-[#964427] dark:text-[#F0997B]">Mais de 80% do limite já foi usado</p>}
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className={HEADING}>Planos</h2>
        <div className="flex items-center gap-1 rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] p-1 dark:border-[#323A27] dark:bg-[#1D2218]">
          {(['monthly', 'annual'] as const).map((cycle) => (
            <button
              key={cycle}
              type="button"
              aria-pressed={billingCycle === cycle}
              onClick={() => setBillingCycle(cycle)}
              className={`rounded-md px-3 py-1.5 text-xs font-semibold cursor-pointer ${
                billingCycle === cycle ? 'bg-[#3D4C20] text-[#FFFDF7]' : 'text-[#2C3618] dark:text-[#F4F1E6]'
              }`}
            >
              {cycle === 'annual' ? 'Anual (cerca de 2 meses mais barato)' : 'Mensal'}
            </button>
          ))}
        </div>
      </div>
      {!canManage && <p className={SOFT}>Só o proprietário da loja contrata, muda ou cancela o plano.</p>}
      <div className="grid gap-4 lg:grid-cols-3">
        {PLAN_ORDER.map((pid) => {
          const plan = PLAN_CATALOG[pid];
          const isSamePlan = subscription.status === 'active' && subscription.planId === pid;
          const isSameCycle = subscription.billingCycle === billingCycle;
          // No cartão com cobrança automática o Mercado Pago renova sozinho; nos outros, a renovação é um pagamento novo.
          const isPayingAgain = isSamePlan && isSameCycle && !isDemo && canPayAnotherWay(subscription);
          const isCurrent = isSamePlan && isSameCycle && !isPayingAgain && (hasCardRecurrence(subscription) || Boolean(isDemo));
          const isAnnual = billingCycle === 'annual';
          const selection = { planId: pid, billingCycle, addons: sanitizeAddons(subscription.addons, pid) };
          return (
            <div
              key={pid}
              className={`flex flex-col justify-between rounded-xl border bg-[#FFFDF7] p-5 dark:bg-[#1D2218] ${
                pid === 'essential' ? 'border-[#3D4C20] shadow-sm dark:border-[#A9BD78]' : 'border-[#DFD6BE] dark:border-[#323A27]'
              }`}
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-lg font-bold text-[#2C3618] dark:text-[#F4F1E6]">{plan.name}</h3>
                  {plan.badge && <span className="text-xs font-bold text-[#964427] dark:text-[#F0997B]">{plan.badge}</span>}
                </div>
                <p className={`mt-1 ${SOFT}`}>{plan.tagline}</p>
                <div className="mt-4 border-y border-[#DFD6BE] py-3 dark:border-[#323A27]">
                  <p className="text-2xl font-bold tabular-nums text-[#2C3618] dark:text-[#F4F1E6]">
                    {formatBRL(isAnnual ? plan.annualTotalBrl : plan.monthlyPriceBrl)}
                    <span className={`font-normal ${SOFT}`}>{isAnnual ? ' por ano' : ' por mês'}</span>
                  </p>
                  {isAnnual && <p className={`mt-0.5 tabular-nums ${SOFT}`}>Dá {formatBRL(plan.annualMonthlyPriceBrl)} por mês, cobrado de 12 em 12 meses.</p>}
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
              {canManage && (
                <button
                  type="button"
                  disabled={isCurrent || busyKey !== null}
                  onClick={() => (isPayingAgain ? handlePayAnotherWay(selection) : setCheckout(selection))}
                  className={`mt-5 w-full rounded-lg py-2.5 text-xs font-bold disabled:opacity-55 cursor-pointer disabled:cursor-default ${
                    isCurrent
                      ? 'border border-[#3D4C20] bg-[#EBF0DB] text-[#2C3618] dark:border-[#A9BD78] dark:bg-[#242C1B] dark:text-[#F4F1E6]'
                      : 'bg-[#3D4C20] text-[#FFFDF7] hover:bg-[#4B5D28]'
                  }`}
                >
                  {isCurrent
                    ? 'Plano atual'
                    : isPayingAgain
                      ? payAnotherWayLabel(subscription)
                      : !isSamePlan
                      ? `Contratar ${plan.name}`
                      : isSameCycle
                        ? `Renovar ${plan.name}`
                        : `Mudar para o período ${cycleLabel(billingCycle)}`}
                </button>
              )}
            </div>
          );
        })}
      </div>

      <div className={CARD}>
        <h2 className={HEADING}>Adicionais</h2>
        <p className={`mt-0.5 ${SOFT}`}>
          Com o plano pago, você paga por Pix só os dias que faltam do período. A tela mostra o valor antes de cobrar. Na próxima renovação, o adicional entra no valor do plano.
        </p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          {Object.values(ADDON_CATALOG).map((addon) => {
            const count = Number(subscription.addons?.[addon.id] || 0);
            const isEligible = addon.eligiblePlans.includes(quotas.effectivePlanId);
            return (
              <div
                key={addon.id}
                className="flex items-start justify-between gap-3 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3.5 dark:border-[#323A27] dark:bg-[#141710]"
              >
                <div className="min-w-0">
                  <p className="text-xs font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                    {addon.name} · <span className="tabular-nums text-[#3D4C20] dark:text-[#A9BD78]">+{formatBRL(addon.monthlyPriceBrl)}/mês</span>
                  </p>
                  <p className={`mt-1 ${SOFT}`}>{addon.description}</p>
                  {!isEligible && (
                    <p className="mt-1 text-[11px] font-medium text-[#3D4C20] dark:text-[#A9BD78]">
                      Já incluído no plano {PLAN_CATALOG[quotas.effectivePlanId].name}
                    </p>
                  )}
                </div>
                {isEligible && canManage && (
                  <div className="flex shrink-0 items-center gap-1.5">
                    {addon.repeatable ? (
                      <>
                        <button
                          type="button"
                          disabled={count <= 0 || busyKey !== null}
                          aria-label={`Remover ${addon.name}`}
                          onClick={() => handleToggleAddon(addon.id, -1)}
                          className="rounded border border-[#DFD6BE] p-1 text-[#2C3618] disabled:opacity-40 dark:border-[#323A27] dark:text-[#F4F1E6] cursor-pointer"
                        >
                          <Minus className="h-3.5 w-3.5" />
                        </button>
                        <span className="w-6 text-center text-xs font-bold tabular-nums text-[#2C3618] dark:text-[#F4F1E6]">{count}</span>
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          aria-label={`Adicionar ${addon.name}`}
                          onClick={() => handleToggleAddon(addon.id, 1)}
                          className="rounded border border-[#DFD6BE] p-1 text-[#2C3618] disabled:opacity-40 dark:border-[#323A27] dark:text-[#F4F1E6] cursor-pointer"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={busyKey !== null}
                        onClick={() => handleToggleAddon(addon.id, count > 0 ? -1 : 1)}
                        className={count > 0 ? SMALL_BUTTON : GREEN_BUTTON}
                      >
                        {count > 0 ? 'Desligar' : 'Contratar'}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {contracts.length > 0 && (
        <div className={CARD}>
          <h2 className={HEADING}>Contratos aceitos</h2>
          <ul className="mt-3 divide-y divide-[#DFD6BE]/60 dark:divide-[#323A27]/60">
            {contracts.map((contract) => (
              <li key={contract.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]">
                <span>
                  {formatDateBR(contract.acceptedAt)} · {PLAN_CATALOG[contract.planId].name} {cycleLabel(contract.billingCycle)} ·{' '}
                  <strong>{CONTRACT_STATUS[contract.status]}</strong>
                </span>
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() => downloadCopy(`copy_${contract.id}`, `contrato-campopet-${contract.id}`, () => downloadContractBlob(contract.id))}
                  className={SMALL_BUTTON}
                >
                  <Download className="h-3.5 w-3.5" />
                  Baixar a cópia
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className={CARD}>
        <h2 className={HEADING}>Pagamentos</h2>
        {invoices.length === 0 ? (
          <p className={`mt-3 ${SOFT}`}>Nenhum pagamento até agora.</p>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[#DFD6BE] text-[#4E5C2E] dark:border-[#323A27] dark:text-[#B4BEA3]">
                  <th className="py-2 pr-3 font-semibold">Data</th>
                  <th className="py-2 pr-3 font-semibold">Descrição</th>
                  <th className="py-2 pr-3 font-semibold">Forma</th>
                  <th className="py-2 pr-3 font-semibold">Valor</th>
                  <th className="py-2 font-semibold">Situação</th>
                </tr>
              </thead>
              <tbody className="text-[#2C3618] dark:text-[#F4F1E6]">
                {invoices.map((inv) => (
                  <tr key={inv.id} className="border-b border-[#DFD6BE]/60 align-top dark:border-[#323A27]/60">
                    <td className="py-2 pr-3 tabular-nums">{formatDateBR(inv.issuedAt)}</td>
                    <td className="py-2 pr-3 font-medium">{inv.description}</td>
                    <td className="py-2 pr-3">{PAYMENT_LABEL[inv.paymentMethod]}</td>
                    <td className="py-2 pr-3 font-semibold tabular-nums">{formatBRL(inv.amountBrl)}</td>
                    <td className="space-y-1.5 py-2">
                      <span className={inv.status === 'paid' ? 'font-semibold text-[#3D4C20] dark:text-[#A9BD78]' : ''}>
                        {inv.withdrawal && inv.status === 'paid' ? 'Desistência pedida, devolução em andamento' : INVOICE_STATUS[inv.status]}
                      </span>
                      {inv.withdrawUntil && isOwner && (
                        <span className="block">
                          <button type="button" disabled={busyKey !== null} onClick={() => handleWithdraw(inv)} className={SMALL_BUTTON}>
                            Desistir e receber de volta
                          </button>
                          <span className={`mt-0.5 block ${SOFT}`}>Até {formatDateBR(inv.withdrawUntil)}</span>
                        </span>
                      )}
                      {inv.hasAcceptance && isOwner && (
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => downloadCopy(`copy_${inv.id}`, `adicional-campopet-${inv.id}`, () => downloadAddonOrderBlob(storeId, inv.id))}
                          className={SMALL_BUTTON}
                        >
                          <Download className="h-3.5 w-3.5" />
                          Baixar o aceite
                        </button>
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
