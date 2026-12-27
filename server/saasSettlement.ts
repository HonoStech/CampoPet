/**
 * O que acontece com a assinatura quando o Mercado Pago confirma, devolve ou contesta um pagamento.
 * Assinatura, fatura, contrato e lojas mudam na mesma transação: ou tudo muda, ou o reenvio do aviso refaz tudo.
 */
import { FieldValue } from 'firebase-admin/firestore';
import { sanitizeAddons, type SelectedAddons } from '../src/lib/contracting.ts';
import { calculateRecurringMonthlyBrl, computeEffectiveQuotas } from '../src/lib/entitlements.ts';
import { ADDON_CATALOG } from '../src/lib/plans.ts';
import type {
  AddonId,
  BillingCycle,
  BillingInvoice,
  OrganizationSubscription,
  PlanId,
  ServiceContract,
  StoreTenant,
} from '../src/types/domain.ts';
import { closeIssue, issueRecord, issueRef, openIssue } from './billingIssues.ts';
import { addDaysIso, addMonthsIso, daysBetweenIso, isoToday } from './brDates.ts';
import { readPendingStore, writeNewStore } from './contractProvisioning.ts';
import { invalidateOrganizationEntitlementCache } from './entitlementGuard.ts';
import { adminDb } from './firebaseAdmin.ts';
import { logStructured } from './logger.ts';
import { cancelPayment, cancelRecurrence, closeCheckoutPreference, findPayments, getMpSaasConfig, requestMercadoPago } from './mercadoPagoSaas.ts';

type Tx = FirebaseFirestore.Transaction;
type OrgRefs = ReturnType<typeof refsOf>;

const refsOf = (organizationId: string) => ({
  subscription: adminDb.doc(`organizations/${organizationId}/subscriptions/current`),
  invoices: adminDb.collection(`organizations/${organizationId}/invoices`),
  stores: adminDb.collection('stores').where('organizationId', '==', organizationId),
});

const withoutUndefined = (value: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));

export function isSimulatedInvoice(invoice: Pick<BillingInvoice, 'mpPaymentId' | 'mpPreapprovalId'>): boolean {
  return (
    String(invoice.mpPaymentId || '').startsWith('mp_sim_') ||
    String(invoice.mpPreapprovalId || '').startsWith('pre_sim_')
  );
}

export function isLivePreapproval(id: string | undefined): id is string {
  return Boolean(id) && !String(id).startsWith('pre_sim_');
}

export function hasActiveRecurrence(sub: OrganizationSubscription): boolean {
  return isLivePreapproval(sub.mpPreapprovalId) && !sub.recurrenceStatus;
}

/** Valor que o cartão recorrente deve cobrar por ciclo com o plano e os adicionais atuais. */
function recurringChargeBrl(subscription: Pick<OrganizationSubscription, 'billingCycle' | 'monthlyRecurringBrl'>): number {
  return subscription.billingCycle === 'annual'
    ? Math.round((subscription.monthlyRecurringBrl * 12 + Number.EPSILON) * 100) / 100
    : subscription.monthlyRecurringBrl;
}

export async function syncRecurringAmount(subscription: OrganizationSubscription, correlationId: string): Promise<void> {
  if (!isLivePreapproval(subscription.mpPreapprovalId) || subscription.recurrenceStatus === 'cancelled') return;
  await requestMercadoPago('PUT', `/preapproval/${encodeURIComponent(subscription.mpPreapprovalId)}`, {
    correlationId,
    body: {
      auto_recurring: { transaction_amount: recurringChargeBrl(subscription), currency_id: 'BRL' },
    },
  });
}

/** Cancela no Mercado Pago as recorrências substituídas, para a loja não pagar por dois planos. */
async function cancelSupersededPreapprovals(organizationId: string, correlationId: string): Promise<void> {
  const ref = refsOf(organizationId).subscription;
  const sub = (await ref.get()).data() as OrganizationSubscription | undefined;
  for (const id of sub?.preapprovalsToCancel || []) {
    await cancelRecurrence(id, correlationId);
    await ref.update({ preapprovalsToCancel: FieldValue.arrayRemove(id) });
    logStructured('info', 'saas_billing.preapproval_cancelled', correlationId, { organizationId, preapprovalId: id });
  }
}

/**
 * Encerra no Mercado Pago uma cobrança que não vale mais: o link, a autorização do cartão e o Pix ou boleto já gerado.
 * Se algo falhar e a pessoa pagar mesmo assim, o pagamento vira devolução. Por isso a falha não interrompe nada.
 */
export async function closeCharge(invoice: BillingInvoice, correlationId: string): Promise<void> {
  const cancelOpenPayments = async () => {
    const payments = invoice.reference ? await findPayments(invoice.reference, correlationId) : [];
    const open = payments.filter((p) => ['pending', 'in_process', 'authorized'].includes(p.status));
    await Promise.all(open.map((p) => cancelPayment(p.id, correlationId)));
  };
  const steps = [
    ...(invoice.mpPreferenceId ? [closeCheckoutPreference(invoice.mpPreferenceId, correlationId).then(cancelOpenPayments)] : []),
    ...(isLivePreapproval(invoice.mpPreapprovalId) ? [cancelRecurrence(invoice.mpPreapprovalId, correlationId)] : []),
  ];
  for (const { status } of await Promise.allSettled(steps)) {
    if (status === 'rejected') logStructured('warn', 'saas_billing.charge_still_open', correlationId, { invoiceId: invoice.id });
  }
}

interface MercadoPagoCharge {
  status?: string;
  status_detail?: string;
  external_reference?: string;
  transaction_amount?: number;
  transaction_amount_refunded?: number;
  payment_type_id?: string;
  auto_recurring?: { transaction_amount?: number };
  payment?: { id?: string | number; status?: string };
  order?: { id?: string | number };
}

type ChargeState = 'paid' | 'refunded' | 'charged_back' | 'disputed' | 'stopped' | 'waiting';

function readChargeState(data: MercadoPagoCharge, isPreapproval: boolean): ChargeState {
  const status = data.payment?.status || data.status;
  if (isPreapproval) return status === 'authorized' ? 'paid' : status === 'cancelled' || status === 'paused' ? 'stopped' : 'waiting';
  if (status === 'approved') return 'paid';
  if (status === 'refunded') return 'refunded';
  if (status === 'charged_back') {
    // reimbursed: o banco decidiu a favor da plataforma. settled: decidiu a favor de quem pagou. O resto é disputa aberta.
    return data.status_detail === 'reimbursed' ? 'paid' : data.status_detail === 'settled' ? 'charged_back' : 'disputed';
  }
  return status === 'in_mediation' ? 'disputed' : 'waiting';
}

export interface WebhookResult {
  approved?: boolean;
  duplicate?: boolean;
  ignored?: boolean;
  reason?: string;
  organizationId?: string;
}

const REFERENCE_PART = /^[a-zA-Z0-9_-]{1,128}$/;

/** Acha a fatura pela referência que volta em todo aviso do Mercado Pago. */
async function findInvoice(reference: string): Promise<{ organizationId: string; invoiceId: string } | null> {
  // Cobranças criadas antes do Checkout Pro levam a empresa e a fatura na própria referência.
  const [organizationId = '', invoiceId = ''] = reference.split('::');
  if (reference.includes('::')) {
    return REFERENCE_PART.test(organizationId) && REFERENCE_PART.test(invoiceId) ? { organizationId, invoiceId } : null;
  }
  if (!REFERENCE_PART.test(reference)) return null;
  const charge = (await adminDb.doc(`billingCharges/${reference}`).get()).data() as { organizationId?: string } | undefined;
  return charge?.organizationId ? { organizationId: charge.organizationId, invoiceId: reference } : null;
}

/**
 * Processa uma notificação do Mercado Pago sobre a assinatura.
 * O corpo recebido serve só como aviso: situação, valor e referência vêm da API oficial, e o plano vem da fatura.
 */
export async function processSaasWebhook(params: {
  eventType: string;
  resourceId: string;
  correlationId: string;
}): Promise<WebhookResult> {
  if (!getMpSaasConfig().accessToken) return { ignored: true, reason: 'billing_not_configured' };

  const { correlationId, resourceId } = params;
  const id = encodeURIComponent(resourceId);
  const isPreapproval = params.eventType.includes('preapproval');
  const path = params.eventType.includes('authorized_payment')
    ? `/authorized_payments/${id}`
    : isPreapproval
      ? `/preapproval/${id}`
      : `/v1/payments/${id}`;

  const { status, data } = await requestMercadoPago<MercadoPagoCharge>('GET', path, { correlationId });
  if (status === 404) return { ignored: true, reason: 'charge_not_found' };

  const state = readChargeState(data, isPreapproval);
  const amountBrl = Number(data.transaction_amount ?? data.auto_recurring?.transaction_amount);
  const reference = String(data.external_reference || '');
  // A mesma cobrança do cartão chega em dois avisos ("payment" e "authorized_payment"): vale o número do pagamento.
  const chargeId = isPreapproval ? undefined : String(data.payment?.id || resourceId);
  const target = await findInvoice(reference);
  if (!target) {
    // A conta do Mercado Pago pode vender outras coisas: só interessa o que tem referência de fatura daqui.
    if (state === 'paid' && reference.startsWith('inv_')) {
      await openIssue({ kind: 'unknown_payment', chargeId, amountBrl, detail: `Pagamento com a referência ${reference.slice(0, 64)}, que não existe no sistema.` });
    }
    return { ignored: true, reason: 'invoice_not_found' };
  }

  const { organizationId, invoiceId } = target;
  if (state === 'stopped') {
    const result = await stopRecurrence({ ...target, preapprovalId: resourceId, status: data.status as 'cancelled' | 'paused' });
    await cancelSupersededPreapprovals(organizationId, correlationId);
    return result;
  }
  if (state === 'waiting') {
    if (!isPreapproval) await noteAttempt(organizationId, invoiceId, data);
    return { approved: false, organizationId };
  }

  // O mesmo pagamento avisa mais de uma vez, com o mesmo número: aprovado, depois devolvido ou contestado.
  const returnedBrl = state === 'paid' || state === 'disputed' ? Number(data.transaction_amount_refunded || 0) : amountBrl;
  const seen = `${state}:${returnedBrl}`;
  const eventDocId = `saas_${path}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  const eventRef = adminDb.doc(`billingWebhooks/${eventDocId}`);
  if (!isPreapproval) {
    const last = (await eventRef.get()).data() as { seen?: string } | undefined;
    // Evento gravado antes desta versão não tem `seen`: era sempre um pagamento aprovado.
    if (last && (last.seen ?? 'paid:0') === seen) return { duplicate: true };
  }

  let reason: string | undefined;
  if (state === 'disputed' && chargeId) {
    reason = 'disputed';
    const detail = 'O cliente contestou o pagamento no cartão. Responda no painel do Mercado Pago e anexe o contrato aceito.';
    await openIssue({ kind: 'dispute', ...target, chargeId, amountBrl, detail });
  }
  if (state === 'paid') {
    const paid = { ...target, preapprovalId: isPreapproval ? resourceId : undefined };
    let result = await settleInvoice({ ...paid, chargeIds: chargeId ? [chargeId] : [], paidBrl: amountBrl });
    if (result.reason === 'amount_mismatch') {
      const parts = await approvedPaymentsOfOrder(data, correlationId);
      if (parts.length > 1) {
        const paidBrl = Math.round(parts.reduce((sum, part) => sum + part.amountBrl, 0) * 100) / 100;
        result = await settleInvoice({ ...paid, chargeIds: parts.map((part) => part.id), paidBrl });
        if (result.reason !== 'amount_mismatch') await Promise.all(parts.map((part) => closeIssue(issueRef('amount_mismatch', part.id).id)));
      }
    }
    reason = result.reason;
    if (reason === 'amount_mismatch') {
      await openIssue({ kind: 'amount_mismatch', ...target, chargeId, amountBrl, detail: 'O valor pago é menor que o da fatura. O plano não foi liberado.' });
      return { approved: false, reason, organizationId };
    }
    if (reason === 'invoice_not_found') return { ignored: true, reason };
    if (isPreapproval) await clearRecurrenceStop(organizationId, resourceId);
    if (result.releasedAddon) await syncRecurringAmount(result.releasedAddon, correlationId);
    await Promise.all((result.replacedInvoices || []).map((invoice) => closeCharge(invoice, correlationId)));
  }
  if (chargeId && returnedBrl > 0) {
    const returned = await returnPayment({ ...target, chargeId, returnedBrl, isChargeback: state === 'charged_back' });
    if (returned === 'invoice_not_found') return { ignored: true, reason: returned };
    reason = returned;
  }
  if (chargeId && state !== 'disputed') await closeIssue(issueRef('dispute', chargeId).id);

  // Se o cancelamento falhar, o erro faz o Mercado Pago reenviar o aviso; a cobrança já contada não conta de novo.
  await cancelSupersededPreapprovals(organizationId, correlationId);

  await eventRef.set({
    eventId: eventDocId,
    eventType: params.eventType,
    resourceId,
    seen,
    processedAt: FieldValue.serverTimestamp(),
    correlationId,
  });
  return { approved: state === 'paid', organizationId, ...(reason ? { reason } : {}) };
}

/**
 * Quem paga com dois meios gera dois pagamentos para a mesma compra, cada um com parte do valor.
 * A compra inteira está na ordem do Mercado Pago, e só ela diz se o total foi pago.
 */
async function approvedPaymentsOfOrder(data: MercadoPagoCharge, correlationId: string): Promise<Array<{ id: string; amountBrl: number }>> {
  if (!data.order?.id) return [];
  const { data: order } = await requestMercadoPago<{
    external_reference?: string;
    payments?: Array<{ id?: string | number; status?: string; transaction_amount?: number }>;
  }>('GET', `/merchant_orders/${encodeURIComponent(String(data.order.id))}`, { correlationId });
  if (order.external_reference !== data.external_reference) return [];
  return (order.payments || [])
    .filter((p) => p.id && p.status === 'approved')
    .map((p) => ({ id: String(p.id), amountBrl: Number(p.transaction_amount || 0) }));
}

/** Guarda a situação da tentativa para a tela dizer se o pagamento está em análise, aguardando ou foi recusado. */
async function noteAttempt(organizationId: string, invoiceId: string, data: MercadoPagoCharge): Promise<void> {
  const ref = refsOf(organizationId).invoices.doc(invoiceId);
  await adminDb.runTransaction(async (tx) => {
    const invoice = (await tx.get(ref)).data() as BillingInvoice | undefined;
    if (invoice?.status !== 'pending') return;
    tx.update(ref, {
      lastAttempt: {
        status: String(data.payment?.status || data.status || 'pending').slice(0, 40),
        ...(data.payment_type_id ? { method: String(data.payment_type_id).slice(0, 40) } : {}),
        at: new Date().toISOString(),
      },
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
}

async function stopRecurrence(params: {
  organizationId: string;
  invoiceId: string;
  preapprovalId: string;
  status: 'cancelled' | 'paused';
}): Promise<WebhookResult> {
  const { organizationId, preapprovalId, status } = params;
  const refs = refsOf(organizationId);
  const isCurrent = await adminDb.runTransaction(async (tx) => {
    const [invoiceSnap, subSnap, stores] = await Promise.all([
      tx.get(refs.invoices.doc(params.invoiceId)),
      tx.get(refs.subscription),
      tx.get(refs.stores),
    ]);
    const sub = subSnap.data() as OrganizationSubscription | undefined;
    if (sub?.mpPreapprovalId !== preapprovalId) return false;
    tx.update(refs.subscription, { recurrenceStatus: status, updatedAt: FieldValue.serverTimestamp() });
    const invoice = { ...(invoiceSnap.data() as BillingInvoice), id: params.invoiceId };
    // Cartão autorizado que nunca chegou a pagar: o período liberado na autorização termina junto.
    if (status === 'cancelled' && invoice.status === 'pending' && invoice.chainId && invoice.chainId === sub.chainId) {
      tx.update(refs.invoices.doc(params.invoiceId), { status: 'failed', updatedAt: FieldValue.serverTimestamp() });
      undoPeriod(tx, refs, invoice, sub, stores, 'expired');
    }
    return true;
  });
  invalidateOrganizationEntitlementCache(organizationId);
  return { approved: false, organizationId, ...(isCurrent ? { reason: `recurrence_${status}` } : {}) };
}

/** Recorrência que tinha parado e voltou a ser autorizada no Mercado Pago. */
async function clearRecurrenceStop(organizationId: string, preapprovalId: string): Promise<void> {
  const subRef = refsOf(organizationId).subscription;
  const sub = (await subRef.get()).data() as OrganizationSubscription | undefined;
  if (!sub?.recurrenceStatus || sub.mpPreapprovalId !== preapprovalId) return;
  await subRef.update({ recurrenceStatus: FieldValue.delete() });
  invalidateOrganizationEntitlementCache(organizationId);
}

interface SettlementResult {
  /** Por que o pagamento não mudou a assinatura. Sem motivo, ele ativou, renovou ou liberou o que foi pago. */
  reason?: string;
  /** Assinatura depois de liberar um adicional, para acertar o valor do cartão. */
  releasedAddon?: OrganizationSubscription;
  /** Contratações em aberto trocadas por esta, para encerrar no Mercado Pago. */
  replacedInvoices?: BillingInvoice[];
}

/**
 * Aplica um pagamento à fatura. A primeira cobrança ativa o plano; as seguintes, no cartão recorrente, renovam o período.
 * A fatura é lida dentro da transação: dois avisos do mesmo pagamento, ao mesmo tempo, contam uma vez só.
 */
export async function settleInvoice(params: {
  organizationId: string;
  invoiceId: string;
  /** Números dos pagamentos. A autorização da recorrência no cartão ainda não tem nenhum. */
  chargeIds: string[];
  preapprovalId?: string;
  paidBrl: number;
}): Promise<SettlementResult> {
  const { organizationId, invoiceId, chargeIds } = params;
  const refs = refsOf(organizationId);
  const invoiceRef = refs.invoices.doc(invoiceId);
  const mainCharge = chargeIds[0] as string | undefined;

  const result = await adminDb.runTransaction(async (tx): Promise<SettlementResult> => {
    const [invoiceSnap, subSnap, stores, pending] = await Promise.all([
      tx.get(invoiceRef),
      tx.get(refs.subscription),
      tx.get(refs.stores),
      tx.get(refs.invoices.where('status', '==', 'pending')),
    ]);
    if (!invoiceSnap.exists) return { reason: 'invoice_not_found' };
    const invoice = { ...(invoiceSnap.data() as BillingInvoice), id: invoiceId };
    const sub = subSnap.data() as OrganizationSubscription | undefined;
    const signup = invoice.contractId ? await readPendingStore(tx, invoice.contractId) : null;

    // Fatura paga antes desta versão não tem `chargeIds`: o pagamento dela é o `mpPaymentId`.
    const counted = invoice.chargeIds || (invoice.status === 'paid' && invoice.mpPaymentId ? [invoice.mpPaymentId] : []);
    if (mainCharge && chargeIds.every((id) => counted.includes(id))) return { reason: 'charge_already_counted' };
    // O aviso da devolução chegou antes do aviso da aprovação.
    if (mainCharge && Number(invoice.refunds?.[mainCharge] || 0) + 0.009 >= params.paidBrl) return { reason: 'charge_returned' };

    const isRecurring = Boolean(invoice.mpPreapprovalId);
    const isCurrentRecurrence = isRecurring && sub?.mpPreapprovalId === invoice.mpPreapprovalId;
    // Retirar um adicional reduz o valor do cartão, então a renovação pode vir menor que a primeira fatura.
    const expectedBrl =
      invoice.status === 'paid' && isCurrentRecurrence && sub ? Math.min(invoice.amountBrl, recurringChargeBrl(sub)) : invoice.amountBrl;
    if (!(params.paidBrl + 0.009 >= expectedBrl)) return { reason: 'amount_mismatch' };

    const today = isoToday();
    const markCounted = { chargeIds: [...new Set([...counted, ...chargeIds])], updatedAt: FieldValue.serverTimestamp() };
    const markPaid = { ...markCounted, status: 'paid', paidAt: today, mpPaymentId: mainCharge, paidBy: chargeIds };
    const stopThisRecurrence = () => {
      if (isLivePreapproval(invoice.mpPreapprovalId) && sub) {
        tx.update(refs.subscription, { preapprovalsToCancel: FieldValue.arrayUnion(invoice.mpPreapprovalId) });
      }
    };
    const askRefund = (invoiceToRefund: string, detail: string) =>
      tx.set(
        issueRef('refund_due', invoiceToRefund),
        issueRecord({ kind: 'refund_due', organizationId, invoiceId: invoiceToRefund, chargeId: mainCharge, amountBrl: params.paidBrl, detail }),
      );
    /** Pagamento que não vira período de uso: ganha uma fatura própria, para a plataforma devolver. */
    const oweRefund = (): SettlementResult => {
      const id = `${invoice.id}-${mainCharge}`;
      tx.update(invoiceRef, markCounted);
      tx.set(
        refs.invoices.doc(id),
        withoutUndefined({
          id,
          organizationId,
          planId: invoice.planId,
          billingCycle: invoice.billingCycle,
          description: `${invoice.description} · cobrança repetida, devolver`,
          amountBrl: params.paidBrl,
          status: 'refund_required',
          paymentMethod: invoice.paymentMethod,
          contractId: invoice.contractId,
          chargeIds,
          paidBy: chargeIds,
          mpPaymentId: mainCharge,
          mpPreapprovalId: invoice.mpPreapprovalId,
          issuedAt: today,
          paidAt: today,
          createdAt: FieldValue.serverTimestamp(),
        }),
      );
      askRefund(id, 'Pagamento repetido da mesma fatura.');
      stopThisRecurrence();
      return { reason: 'refund_required' };
    };

    // Contratação encerrada antes do pagamento, ou CNPJ que ganhou outra loja enquanto o cliente pagava.
    if (invoice.status === 'canceled' || signup?.cnpjInUse) {
      stopThisRecurrence();
      if (!mainCharge) return { reason: 'invoice_canceled' };
      tx.update(invoiceRef, { ...markPaid, status: 'refund_required' });
      askRefund(
        invoiceId,
        signup?.cnpjInUse ? 'O CNPJ ganhou outra loja enquanto o cliente pagava.' : 'Pagamento de um pedido que já estava encerrado.',
      );
      if (signup) closeContract(tx, signup.contract.id, signup.cnpjInUse ? 'cnpj_in_use' : 'expired');
      return { reason: 'refund_required' };
    }
    if (invoice.kind === 'addon') {
      if (!sub || !mainCharge) return { reason: 'invoice_not_found' };
      if (invoice.status !== 'pending') return oweRefund();
      const addons = { ...(sub.addons || {}) };
      for (const [id, qty] of Object.entries(sanitizeAddons(invoice.addons)) as Array<[AddonId, number]>) {
        addons[id] = ADDON_CATALOG[id].repeatable ? Math.min(20, Number(addons[id] || 0) + qty) : 1;
      }
      tx.update(invoiceRef, markPaid);
      return { releasedAddon: writeAddons(tx, refs, sub, addons, stores) };
    }
    if (invoice.status === 'pending' && isCurrentRecurrence) {
      // A autorização do cartão já liberou o plano; a primeira cobrança só quita a fatura.
      if (!mainCharge) return { reason: 'already_active' };
      tx.update(invoiceRef, markPaid);
      return { reason: 'first_charge_of_active_plan' };
    }
    if (invoice.status === 'pending' || invoice.status === 'failed') {
      const next = writeActivation(
        tx,
        {
          organizationId,
          targetPlanId: invoice.planId,
          billingCycle: invoice.billingCycle,
          addons: invoice.addons,
          invoiceId,
          contractId: invoice.contractId,
          chargeIds,
          ...(isRecurring || params.preapprovalId ? { mpPreapprovalId: invoice.mpPreapprovalId || params.preapprovalId } : {}),
        },
        sub,
        stores,
      );
      if (signup) writeNewStore(tx, signup, next);
      return { replacedInvoices: cancelOtherPending(tx, pending, invoice) };
    }
    if (!mainCharge) return { reason: 'already_active' };
    if (invoice.status !== 'paid') return oweRefund();

    // Até esta versão, a autorização do cartão já marcava a fatura como paga.
    if (isRecurring && counted.length === 0 && today <= addDaysIso(invoice.paidAt || invoice.issuedAt, 10)) {
      tx.update(invoiceRef, markCounted);
      return { reason: 'first_charge_of_active_plan' };
    }
    if (!isCurrentRecurrence || !sub) return oweRefund();

    const next = writeActivation(
      tx,
      {
        organizationId,
        targetPlanId: sub.planId,
        billingCycle: sub.billingCycle,
        addons: sub.addons,
        invoiceId,
        chargeIds,
        mpPreapprovalId: invoice.mpPreapprovalId,
        automaticRenewal: true,
      },
      sub,
      stores,
    );
    const renewalId = `${invoice.id}-${mainCharge}`;
    tx.set(
      refs.invoices.doc(renewalId),
      withoutUndefined({
        id: renewalId,
        organizationId,
        planId: sub.planId,
        billingCycle: sub.billingCycle,
        description: `${invoice.description} · renovação`,
        amountBrl: params.paidBrl,
        addons: sub.addons,
        status: 'paid',
        paymentMethod: invoice.paymentMethod,
        contractId: invoice.contractId,
        chargeIds,
        paidBy: chargeIds,
        chainId: next.chainId,
        mpPaymentId: mainCharge,
        mpPreapprovalId: invoice.mpPreapprovalId,
        issuedAt: today,
        paidAt: today,
        createdAt: FieldValue.serverTimestamp(),
      }),
    );
    return {};
  });
  invalidateOrganizationEntitlementCache(organizationId);
  return result;
}

function writeAddons(
  tx: Tx,
  refs: OrgRefs,
  sub: OrganizationSubscription,
  addons: SelectedAddons,
  stores: FirebaseFirestore.QuerySnapshot,
): OrganizationSubscription {
  const monthlyRecurringBrl = calculateRecurringMonthlyBrl(sub.planId, sub.billingCycle, addons);
  tx.update(refs.subscription, { addons, monthlyRecurringBrl, updatedAt: FieldValue.serverTimestamp() });
  const next = { ...sub, addons, monthlyRecurringBrl };
  copyPlanToStores(tx, stores, next, { reactivate: false });
  return next;
}

/** Contratações diferentes que ficaram em aberto: pagas depois, trocariam o plano que a loja acabou de escolher. */
function cancelOtherPending(tx: Tx, pending: FirebaseFirestore.QuerySnapshot, paid: BillingInvoice): BillingInvoice[] {
  const isSamePurchase = (a: BillingInvoice) =>
    a.planId === paid.planId &&
    a.billingCycle === paid.billingCycle &&
    (Object.keys(ADDON_CATALOG) as AddonId[]).every((id) => Number(a.addons?.[id] || 0) === Number(paid.addons?.[id] || 0));
  const others = pending.docs
    .map((doc) => ({ ...(doc.data() as BillingInvoice), id: doc.id }))
    .filter((other) => other.id !== paid.id && other.kind !== 'addon' && !isSamePurchase(other));
  for (const other of others) {
    tx.update(refsOf(paid.organizationId).invoices.doc(other.id), { status: 'canceled', updatedAt: FieldValue.serverTimestamp() });
    if (other.contractId && other.contractId !== paid.contractId) closeContract(tx, other.contractId, 'replaced');
  }
  return others;
}

/**
 * Registra dinheiro que voltou para quem pagou. Devolvido o valor inteiro da fatura, o período dela sai da assinatura;
 * uma devolução parcial fica só anotada.
 */
async function returnPayment(params: {
  organizationId: string;
  invoiceId: string;
  chargeId: string;
  returnedBrl: number;
  isChargeback: boolean;
}): Promise<string> {
  const { organizationId, chargeId } = params;
  const refs = refsOf(organizationId);
  const reason = await adminDb.runTransaction(async (tx) => {
    // A renovação e a cobrança repetida têm fatura própria, com o número do pagamento no fim.
    const [baseSnap, ownSnap, subSnap, stores] = await Promise.all([
      tx.get(refs.invoices.doc(params.invoiceId)),
      tx.get(refs.invoices.doc(`${params.invoiceId}-${chargeId}`)),
      tx.get(refs.subscription),
      tx.get(refs.stores),
    ]);
    const snap = ownSnap.exists ? ownSnap : baseSnap;
    if (!snap.exists) return 'invoice_not_found';
    const dueSnap = await tx.get(issueRef('refund_due', snap.id));
    const invoice = { ...(snap.data() as BillingInvoice), id: snap.id };
    const sub = subSnap.data() as OrganizationSubscription | undefined;
    const refunds = { ...(invoice.refunds || {}), [chargeId]: params.returnedBrl };
    tx.update(snap.ref, { refunds, updatedAt: FieldValue.serverTimestamp() });

    const isWhole = Object.values(refunds).reduce((sum, value) => sum + value, 0) + 0.009 >= invoice.amountBrl;
    const wasCounted = (invoice.chargeIds || [invoice.mpPaymentId]).includes(chargeId);
    if (!wasCounted || !['paid', 'refund_required'].includes(invoice.status)) return 'nothing_to_undo';
    if (!isWhole) return 'partial_refund';

    const status = params.isChargeback ? 'charged_back' : 'refunded';
    tx.update(snap.ref, { status });
    if ((dueSnap.data() as { isOpen?: boolean } | undefined)?.isOpen) {
      tx.update(dueSnap.ref, { isOpen: false, resolvedAt: new Date().toISOString() });
    }
    if (invoice.status !== 'paid' || !sub) return status;
    if (invoice.kind === 'addon') {
      const addons = { ...(sub.addons || {}) };
      for (const [id, qty] of Object.entries(sanitizeAddons(invoice.addons)) as Array<[AddonId, number]>) {
        const left = Number(addons[id] || 0) - qty;
        if (left > 0) addons[id] = left;
        else delete addons[id];
      }
      writeAddons(tx, refs, sub, addons, stores);
      return status;
    }
    undoPeriod(tx, refs, invoice, sub, stores, invoice.withdrawal ? 'withdrawal' : status);
    return status;
  });
  invalidateOrganizationEntitlementCache(organizationId);
  return reason;
}

/** Tira da assinatura o período que a fatura pagou. Sem período pago restante, volta o que valia antes, ou a assinatura termina. */
function undoPeriod(
  tx: Tx,
  refs: OrgRefs,
  invoice: BillingInvoice,
  sub: OrganizationSubscription,
  stores: FirebaseFirestore.QuerySnapshot,
  closedReason: NonNullable<OrganizationSubscription['endedReason']>,
): void {
  // Fatura e assinatura gravadas antes desta versão não têm `chainId`: valem o plano, o ciclo e a data.
  const isCurrentChain = invoice.chainId
    ? invoice.chainId === sub.chainId
    : invoice.planId === sub.planId && invoice.billingCycle === sub.billingCycle && String(invoice.paidAt || '') >= sub.currentPeriodStart;
  // Período de um plano que a loja já trocou: a assinatura atual não muda.
  if (!isCurrentChain || sub.status !== 'active') return;

  const ownsRecurrence = isLivePreapproval(invoice.mpPreapprovalId) && invoice.mpPreapprovalId === sub.mpPreapprovalId;
  const stamp = {
    preapprovalsToCancel: [
      ...(sub.preapprovalsToCancel || []),
      ...(ownsRecurrence && closedReason !== 'expired' ? [String(invoice.mpPreapprovalId)] : []),
    ],
    updatedAt: FieldValue.serverTimestamp(),
  };
  const recurrence = ownsRecurrence ? { recurrenceStatus: 'cancelled' } : {};

  const newEnd = addMonthsIso(sub.currentPeriodEnd, sub.billingCycle === 'annual' ? -12 : -1);
  const paidDaysLeft = daysBetweenIso(addDaysIso(sub.currentPeriodStart, sub.carriedDays || 0), newEnd);
  // Um mês tem pelo menos 28 dias: abaixo disso sobrou só a diferença entre meses de tamanhos diferentes.
  if (paidDaysLeft > 14) {
    tx.update(refs.subscription, { currentPeriodEnd: newEnd, ...recurrence, ...stamp });
    return;
  }

  const previous = sub.replaced;
  if (previous) {
    // O cartão antigo foi cancelado na troca: o período dele vale até o fim, sem cobrança nova.
    tx.set(refs.subscription, { ...previous, ...(previous.mpPreapprovalId ? { recurrenceStatus: 'cancelled' } : {}), ...stamp });
    copyPlanToStores(tx, stores, previous, { reactivate: false });
    if (previous.contractId) {
      tx.set(adminDb.doc(`contracts/${previous.contractId}`), { status: 'active', updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    }
  } else {
    tx.update(refs.subscription, { status: 'canceled', endedReason: closedReason, ...recurrence, ...stamp });
  }
  if (sub.contractId && sub.contractId !== previous?.contractId) closeContract(tx, sub.contractId, closedReason);
}

export function closeContract(tx: Tx, contractId: string, closedReason: NonNullable<ServiceContract['closedReason']>): void {
  tx.set(
    adminDb.doc(`contracts/${contractId}`),
    { status: 'canceled', closedReason, closedAt: isoToday(), updatedAt: FieldValue.serverTimestamp() },
    { merge: true },
  );
}

interface ActivationParams {
  organizationId: string;
  targetPlanId: PlanId;
  billingCycle: BillingCycle;
  addons?: SelectedAddons;
  invoiceId?: string;
  contractId?: string;
  chargeIds?: string[];
  mpPreapprovalId?: string;
  /** Cobrança mensal do cartão: renova o período, mas não tira a suspensão que o operador colocou. */
  automaticRenewal?: boolean;
}

/** Troca o plano sem fatura. Só a loja de demonstração usa. */
export async function activateDemoPlan(
  params: Pick<ActivationParams, 'organizationId' | 'targetPlanId' | 'billingCycle' | 'addons'>,
): Promise<OrganizationSubscription> {
  const refs = refsOf(params.organizationId);
  const updated = await adminDb.runTransaction(async (tx) => {
    const [subSnap, stores] = await Promise.all([tx.get(refs.subscription), tx.get(refs.stores)]);
    return writeActivation(tx, params, subSnap.data() as OrganizationSubscription | undefined, stores);
  });
  invalidateOrganizationEntitlementCache(params.organizationId);
  return updated;
}

function writeActivation(
  tx: Tx,
  params: ActivationParams,
  existing: OrganizationSubscription | undefined,
  stores: FirebaseFirestore.QuerySnapshot,
): OrganizationSubscription {
  const refs = refsOf(params.organizationId);
  const today = isoToday();
  const paymentId = params.chargeIds?.[0];
  const addons = params.addons ?? existing?.addons ?? {};
  const monthlyRecurringBrl = calculateRecurringMonthlyBrl(params.targetPlanId, params.billingCycle, addons);

  // Renovar antes do vencimento soma ao período em curso, sem perder os dias já pagos.
  const renewed =
    Boolean(existing?.mpLastPaymentId || existing?.mpPreapprovalId) &&
    existing?.status === 'active' &&
    existing.planId === params.targetPlanId &&
    existing.billingCycle === params.billingCycle &&
    existing.currentPeriodEnd > today
      ? existing
      : undefined;
  const isRealCharge =
    Boolean(paymentId || params.mpPreapprovalId) && !isSimulatedInvoice({ mpPaymentId: paymentId, mpPreapprovalId: params.mpPreapprovalId });
  // Pagamento avulso encerra a recorrência no cartão; plano novo no cartão substitui a recorrência anterior.
  const previousPreapproval = existing?.mpPreapprovalId;
  const isSwitch = Boolean(params.invoiceId) && previousPreapproval !== params.mpPreapprovalId;
  const supersededPreapproval = isSwitch && isLivePreapproval(previousPreapproval) ? previousPreapproval : undefined;

  const newDays = renewed ? 0 : unusedDaysInNewPlan(existing, monthlyRecurringBrl, today);
  const carriedDays = renewed ? renewed.carriedDays || 0 : newDays;
  const periodEnd = addMonthsIso(renewed ? renewed.currentPeriodEnd : today, params.billingCycle === 'annual' ? 12 : 1);
  const contractId = params.contractId || existing?.contractId;
  const chainId = renewed?.chainId || params.invoiceId;
  const replaced = renewed ? renewed.replaced : params.invoiceId ? snapshotOf(existing) : undefined;
  const lastPaymentId = paymentId || existing?.mpLastPaymentId;
  const nextSub: OrganizationSubscription = {
    id: 'current',
    organizationId: params.organizationId,
    planId: params.targetPlanId,
    effectivePlanId: params.targetPlanId,
    billingCycle: params.billingCycle,
    status: 'active',
    trialStartsAt: existing?.trialStartsAt || today,
    trialEndsAt: existing?.trialEndsAt || today,
    currentPeriodStart: renewed ? renewed.currentPeriodStart : today,
    currentPeriodEnd: addDaysIso(periodEnd, newDays),
    paymentProvider: 'mercadopago',
    ...(params.mpPreapprovalId ? { mpPreapprovalId: params.mpPreapprovalId } : {}),
    ...(lastPaymentId ? { mpLastPaymentId: lastPaymentId } : {}),
    ...(contractId ? { contractId } : {}),
    ...(chainId ? { chainId } : {}),
    ...(carriedDays > 0 ? { carriedDays } : {}),
    addons,
    monthlyRecurringBrl,
  };

  tx.set(
    refs.subscription,
    {
      ...nextSub,
      ...(params.mpPreapprovalId ? {} : { mpPreapprovalId: FieldValue.delete() }),
      ...(chainId ? {} : { chainId: FieldValue.delete() }),
      ...(carriedDays > 0 ? {} : { carriedDays: FieldValue.delete() }),
      replaced: replaced || FieldValue.delete(),
      recurrenceStatus: FieldValue.delete(),
      endRequest: FieldValue.delete(),
      endedReason: FieldValue.delete(),
      expirationEnforced: isRealCharge,
      ...(supersededPreapproval ? { preapprovalsToCancel: FieldValue.arrayUnion(supersededPreapproval) } : {}),
      // `merge` juntaria os adicionais antigos aos novos; a lista gravada precisa ser a da fatura.
      addons: Object.fromEntries(
        (Object.keys(ADDON_CATALOG) as AddonId[]).map((id) => [id, addons[id] ? addons[id] : FieldValue.delete()]),
      ),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true },
  );

  if (params.invoiceId) {
    tx.update(refs.invoices.doc(params.invoiceId), {
      ...(params.chargeIds?.length ? { chargeIds: FieldValue.arrayUnion(...params.chargeIds) } : {}),
      // Na renovação, a fatura da contratação só guarda o número da cobrança: a renovação tem fatura própria.
      ...(params.automaticRenewal
        ? {}
        : paymentId
          ? { status: 'paid', paidAt: today, chainId, mpPaymentId: paymentId, paidBy: params.chargeIds }
          : { chainId, lastAttempt: { status: 'authorized', at: new Date().toISOString() } }),
      updatedAt: FieldValue.serverTimestamp(),
    });
  }
  if (params.contractId) {
    tx.set(adminDb.doc(`contracts/${params.contractId}`), { status: 'active', activatedAt: today, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    if (existing?.contractId && existing.contractId !== params.contractId && existing.status === 'active') {
      tx.set(adminDb.doc(`contracts/${existing.contractId}`), { status: 'replaced', updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    }
  }
  copyPlanToStores(tx, stores, nextSub, { reactivate: !params.automaticRenewal });
  return nextSub;
}

/** Trocar de plano não perde o que já foi pago: os dias que sobravam viram dias do plano novo, na proporção dos preços. */
function unusedDaysInNewPlan(existing: OrganizationSubscription | undefined, newMonthlyBrl: number, today: string): number {
  if (!existing || existing.status !== 'active' || !existing.expirationEnforced || !(newMonthlyBrl > 0)) return 0;
  const left = daysBetweenIso(today, existing.currentPeriodEnd);
  return left > 0 ? Math.floor((left * existing.monthlyRecurringBrl) / newMonthlyBrl) : 0;
}

/** Guarda a assinatura trocada, sem a que ela mesma tinha trocado antes. */
function snapshotOf(existing: OrganizationSubscription | undefined): OrganizationSubscription['replaced'] {
  // Plano já encerrado não volta quando a loja desiste do novo.
  if (!existing || existing.status === 'canceled' || existing.status === 'expired') return undefined;
  const { replaced: _older, preapprovalsToCancel: _pending, endRequest: _ended, updatedAt: _when, ...rest } = existing;
  return withoutUndefined(rest) as OrganizationSubscription['replaced'];
}

/**
 * Copia o plano para as lojas na mesma transação que muda a assinatura.
 * Só a contratação de um plano tira a suspensão que o operador colocou; renovação e adicional não.
 */
function copyPlanToStores(
  tx: Tx,
  stores: FirebaseFirestore.QuerySnapshot,
  subscription: Pick<OrganizationSubscription, 'planId' | 'status' | 'addons'>,
  options: { reactivate: boolean },
): void {
  const quotas = computeEffectiveQuotas(subscription);
  for (const s of stores.docs) {
    const keepSuspended = (s.data() as StoreTenant).status === 'suspended' && !options.reactivate;
    tx.update(s.ref, {
      plan: subscription.planId,
      ...(keepSuspended ? {} : { status: subscription.status === 'trialing' ? 'trial' : 'active' }),
      maxUsers: quotas.maxUsers === -1 ? 500 : quotas.maxUsers,
      updatedAt: FieldValue.serverTimestamp(),
    });
  }
}
