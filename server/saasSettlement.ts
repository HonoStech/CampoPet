/**
 * O que acontece com a assinatura quando o Mercado Pago confirma, devolve ou contesta um pagamento.
 * Assinatura, fatura, contrato e lojas mudam na mesma transação: ou tudo muda, ou o reenvio do aviso refaz tudo.
 */
import { FieldValue } from 'firebase-admin/firestore';
import {
  CARD_RETRY_DAYS,
  changeAddonUnits,
  priceAddons,
  recurringChargeBrl,
  sanitizeAddons,
  type AddonPrices,
  type SelectedAddons,
} from '../src/lib/contracting.ts';
import { calculateRecurringMonthlyBrl, computeEffectiveQuotas, getSubscriptionPeriodState } from '../src/lib/entitlements.ts';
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
import {
  cancelPayment,
  cancelRecurrence,
  closeCheckoutPreference,
  findPayments,
  getMpSaasConfig,
  isCanceledStatus,
  requestMercadoPago,
} from './mercadoPagoSaas.ts';
import { currentPurchases, isSimulatedInvoice, recentInvoices, renewedAddonDays, withoutDroppedAddons } from './paidPurchases.ts';

type Tx = FirebaseFirestore.Transaction;
type OrgRefs = ReturnType<typeof refsOf>;

const refsOf = (organizationId: string) => ({
  subscription: adminDb.doc(`organizations/${organizationId}/subscriptions/current`),
  invoices: adminDb.collection(`organizations/${organizationId}/invoices`),
  stores: adminDb.collection('stores').where('organizationId', '==', organizationId),
});

const withoutUndefined = (value: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));

export function isLivePreapproval(id: string | undefined): id is string {
  return Boolean(id) && !String(id).startsWith('pre_sim_');
}

export function hasActiveRecurrence(sub: OrganizationSubscription): boolean {
  return isLivePreapproval(sub.mpPreapprovalId) && !sub.recurrenceStatus;
}

/** Pagar agora este plano soma ao período em curso, sem perder os dias já pagos. */
export function isEarlyRenewal(sub: OrganizationSubscription | undefined, planId: PlanId, billingCycle: BillingCycle): boolean {
  return (
    Boolean(sub?.mpLastPaymentId || sub?.mpPreapprovalId) &&
    sub?.status === 'active' &&
    sub.planId === planId &&
    sub.billingCycle === billingCycle &&
    sub.currentPeriodEnd > isoToday()
  );
}

/** Período que o adicional avulso paga. Os dias ganhos ao desligar outro adicional não contam: não são outro período. */
export const periodBought = (sub: OrganizationSubscription): NonNullable<BillingInvoice['addonFor']> => ({
  chainId: sub.chainId || '',
  periodEnd: addDaysIso(sub.currentPeriodEnd, -(sub.addonDays || 0)),
});

/** O período que o adicional pagaria já acabou, foi renovado ou trocado. Compras antigas não dizem o período. */
function isAddonLate(invoice: BillingInvoice, sub: OrganizationSubscription): boolean {
  if (sub.status !== 'active') return true;
  if (!invoice.addonFor) return false;
  const now = periodBought(sub);
  return (
    now.chainId !== invoice.addonFor.chainId ||
    now.periodEnd !== invoice.addonFor.periodEnd ||
    getSubscriptionPeriodState(sub) !== 'current' ||
    (!hasActiveRecurrence(sub) && sub.currentPeriodEnd < isoToday())
  );
}

/** Cartão que ainda vai ser cobrado, ou que pode voltar a ser quando a pausa acabar. */
const canStillCharge = (sub: OrganizationSubscription) => isLivePreapproval(sub.mpPreapprovalId) && sub.recurrenceStatus !== 'cancelled';

export async function syncRecurringAmount(subscription: OrganizationSubscription, correlationId: string): Promise<void> {
  if (!isLivePreapproval(subscription.mpPreapprovalId) || !canStillCharge(subscription)) return;
  await requestMercadoPago('PUT', `/preapproval/${encodeURIComponent(subscription.mpPreapprovalId)}`, {
    correlationId,
    body: {
      auto_recurring: { transaction_amount: recurringChargeBrl(subscription), currency_id: 'BRL' },
    },
  });
}

/**
 * Leva ao Mercado Pago o que mudou na assinatura: cancela as recorrências trocadas, para a loja não pagar por dois planos,
 * e acerta o valor do cartão quando um adicional entra ou sai. O que falhar continua marcado, e o reenvio do aviso ou o
 * relógio do servidor tenta de novo.
 */
export async function syncRecurrences(organizationId: string, correlationId: string): Promise<void> {
  const ref = refsOf(organizationId).subscription;
  const sub = (await ref.get()).data() as OrganizationSubscription | undefined;
  for (const id of sub?.preapprovalsToCancel || []) {
    await cancelRecurrence(id, correlationId);
    await ref.update({ preapprovalsToCancel: FieldValue.arrayRemove(id) });
    logStructured('info', 'saas_billing.preapproval_cancelled', correlationId, { organizationId, preapprovalId: id });
  }
  if (!sub?.recurringAmountPending) return;
  await syncRecurringAmount(sub, correlationId);
  await adminDb.runTransaction(async (tx) => {
    const now = (await tx.get(ref)).data() as OrganizationSubscription | undefined;
    // Outro adicional mudou durante o envio: a marca fica para o valor novo.
    if (now?.mpPreapprovalId !== sub.mpPreapprovalId || now?.monthlyRecurringBrl !== sub.monthlyRecurringBrl) return;
    tx.update(ref, { recurringAmountPending: FieldValue.delete() });
  });
}

/** Cancela o Pix ou boleto que saiu do link e ainda não foi pago. Devolve o número dos que já foram pagos. */
async function cancelOpenPayments(invoice: BillingInvoice, correlationId: string): Promise<string[]> {
  const payments = invoice.reference ? await findPayments(invoice.reference, correlationId) : [];
  const open = payments.filter((p) => ['pending', 'in_process', 'authorized'].includes(p.status));
  await Promise.all(open.map((p) => cancelPayment(p.id, correlationId)));
  return payments.filter((p) => p.status === 'approved').map((p) => p.id);
}

/**
 * Segunda conferência de uma cobrança encerrada: o link ainda abre por um minuto depois do pedido de fechar, e um Pix
 * gerado nesse minuto ficaria de pé por dias. O que já foi pago vira devolução.
 */
export async function closeLatePayments(invoice: BillingInvoice, correlationId: string): Promise<void> {
  if (isLivePreapproval(invoice.mpPreapprovalId)) await cancelRecurrence(invoice.mpPreapprovalId, correlationId);
  for (const paymentId of await cancelOpenPayments(invoice, correlationId)) {
    await processSaasWebhook({ eventType: 'payment', resourceId: paymentId, correlationId });
  }
}

const LATE_PAYMENT_CHECK_MS = 3 * 60_000;

/**
 * Guarda na assinatura o dia da próxima cobrança automática e marca a conferência para o dia seguinte, ao meio-dia de
 * Greenwich. O Mercado Pago cobra contando da última cobrança, não do vencimento da loja. Se o aviso da renovação se
 * perder, o relógio do servidor acha o pagamento.
 */
function watchNextCharge(
  tx: Tx,
  organizationId: string,
  invoice: Pick<BillingInvoice, 'id' | 'mpPreapprovalId'>,
  billingCycle: BillingCycle,
  /** Dia em que esta cobrança estava marcada. Paga com atraso, a próxima conta dele: avisar cedo não quebra o prazo do contrato. */
  dueOn?: string,
): void {
  if (!isLivePreapproval(invoice.mpPreapprovalId)) return;
  const today = isoToday();
  const oneCycleAfter = (from: string) => addMonthsIso(from, billingCycle === 'annual' ? 12 : 1);
  const nextChargeOn = oneCycleAfter(dueOn && dueOn <= today && oneCycleAfter(dueOn) > today ? dueOn : today);
  tx.set(refsOf(organizationId).subscription, { nextChargeOn }, { merge: true });
  tx.set(
    adminDb.doc(`billingCharges/${invoice.id}`),
    { organizationId, nextCheckAt: Date.parse(`${addDaysIso(nextChargeOn, 1)}T12:00:00Z`) },
    { merge: true },
  );
}

/** Encerra a fatura na transação e marca a segunda conferência no Mercado Pago. */
export function writeCanceledInvoice(tx: Tx, invoice: BillingInvoice): void {
  tx.update(refsOf(invoice.organizationId).invoices.doc(invoice.id), { status: 'canceled', updatedAt: FieldValue.serverTimestamp() });
  if (isSimulatedInvoice(invoice)) return;
  tx.set(
    adminDb.doc(`billingCharges/${invoice.id}`),
    { organizationId: invoice.organizationId, nextCheckAt: Date.now() + LATE_PAYMENT_CHECK_MS },
    { merge: true },
  );
}

/**
 * Encerra no Mercado Pago uma cobrança que não vale mais: o link, a autorização do cartão e o Pix ou boleto já gerado.
 * Se algo falhar e a pessoa pagar mesmo assim, o pagamento vira devolução. Por isso a falha não interrompe nada.
 */
export async function closeCharge(invoice: BillingInvoice, correlationId: string): Promise<void> {
  const closeLink = async (preferenceId: string) => {
    // Pedir o fechamento de um link vencido abriria ele de novo por um minuto.
    const isExpired = Boolean(invoice.checkoutExpiresAt) && Date.parse(String(invoice.checkoutExpiresAt)) <= Date.now();
    if (!isExpired) await closeCheckoutPreference(preferenceId, correlationId);
    await cancelOpenPayments(invoice, correlationId);
  };
  const steps = [
    ...(invoice.mpPreferenceId ? [closeLink(invoice.mpPreferenceId)] : []),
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
  date_created?: string;
  auto_recurring?: { transaction_amount?: number };
  payment?: { id?: string | number; status?: string };
  order?: { id?: string | number };
}

type ChargeState = 'paid' | 'authorized' | 'refunded' | 'charged_back' | 'disputed' | 'stopped' | 'waiting';

function readChargeState(data: MercadoPagoCharge, isPreapproval: boolean): ChargeState {
  const status = data.payment?.status || data.status;
  // Cartão autorizado ainda não é dinheiro recebido: a primeira cobrança sai depois e pode ser recusada.
  if (isPreapproval) return status === 'authorized' ? 'authorized' : isCanceledStatus(status) || status === 'paused' ? 'stopped' : 'waiting';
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
  const chargeId = String(data.payment?.id || resourceId);
  const target = await findInvoice(reference);
  if (!target) {
    // A conta do Mercado Pago pode vender outras coisas: só interessa o que tem referência de fatura daqui.
    if (state === 'paid' && reference.startsWith('inv_')) {
      await openIssue({ kind: 'unknown_payment', chargeId, amountBrl, detail: `Pagamento com a referência ${reference.slice(0, 64)}, que não existe no sistema.` });
    }
    return { ignored: true, reason: 'invoice_not_found' };
  }

  const { organizationId, invoiceId } = target;
  if (state === 'authorized') {
    const isUseless = await noteAuthorization({ ...target, preapprovalId: resourceId });
    // Autorizada depois que o pedido terminou: sem cancelar, o cartão seria cobrado por nada.
    if (isUseless) await cancelRecurrence(resourceId, correlationId);
    await syncRecurrences(organizationId, correlationId);
    return { approved: false, organizationId, reason: isUseless ? 'invoice_canceled' : 'card_authorized' };
  }
  if (state === 'stopped') {
    // Quem paga e cancela logo depois pagou o período: a cobrança aprovada conta antes do cancelamento.
    for (const payment of await findPayments(reference, correlationId)) {
      if (payment.status === 'approved') await processSaasWebhook({ eventType: 'payment', resourceId: payment.id, correlationId });
    }
    const status = data.status === 'paused' ? 'paused' : 'cancelled';
    const result = await stopRecurrence({ ...target, preapprovalId: resourceId, status });
    await syncRecurrences(organizationId, correlationId);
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
  const last = (await eventRef.get()).data() as { seen?: string } | undefined;
  // Evento gravado antes desta versão não tem `seen`: era sempre um pagamento aprovado.
  if (last && (last.seen ?? 'paid:0') === seen) return { duplicate: true };

  let reason: string | undefined;
  if (state === 'disputed') {
    reason = 'disputed';
    const detail = 'O cliente contestou o pagamento no cartão. Responda no painel do Mercado Pago e anexe o contrato aceito.';
    await openIssue({ kind: 'dispute', ...target, chargeId, amountBrl, detail });
  }
  if (state === 'paid') {
    let result = await settleInvoice({ ...target, chargeIds: [chargeId], paidBrl: amountBrl });
    if (result.reason === 'amount_mismatch') {
      const parts = await approvedPaymentsOfOrder(data, correlationId);
      if (parts.length > 1) {
        const paidBrl = Math.round(parts.reduce((sum, part) => sum + part.amountBrl, 0) * 100) / 100;
        result = await settleInvoice({ ...target, chargeIds: parts.map((part) => part.id), paidBrl });
        if (result.reason !== 'amount_mismatch') await Promise.all(parts.map((part) => closeIssue(issueRef('amount_mismatch', part.id).id)));
      }
    }
    reason = result.reason;
    if (reason === 'amount_mismatch') {
      await openIssue({ kind: 'amount_mismatch', ...target, chargeId, amountBrl, detail: 'O valor pago é menor que o da fatura. O plano não foi liberado.' });
      return { approved: false, reason, organizationId };
    }
    if (reason === 'invoice_not_found') return { ignored: true, reason };
    await Promise.all((result.replacedInvoices || []).map((invoice) => closeCharge(invoice, correlationId)));
  }
  if (returnedBrl > 0) {
    const returned = await returnPayment({ ...target, chargeId, returnedBrl, isChargeback: state === 'charged_back' });
    if (returned === 'invoice_not_found') return { ignored: true, reason: returned };
    reason = returned;
  }
  if (state !== 'disputed') await closeIssue(issueRef('dispute', chargeId).id);

  // Se falhar, o erro faz o Mercado Pago reenviar o aviso; a cobrança já contada não conta de novo.
  await syncRecurrences(organizationId, correlationId);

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

/**
 * Guarda a situação da tentativa para a tela dizer se o pagamento está em análise, aguardando ou foi recusado.
 * Na fatura já paga, a recusa é da renovação automática: fica na assinatura até uma cobrança dar certo.
 */
async function noteAttempt(organizationId: string, invoiceId: string, data: MercadoPagoCharge): Promise<void> {
  const refs = refsOf(organizationId);
  const ref = refs.invoices.doc(invoiceId);
  const status = String(data.payment?.status || data.status || 'pending').slice(0, 40);
  const triedAtMs = data.date_created ? Date.parse(data.date_created) : Number.NaN;
  const triedOn = Number.isFinite(triedAtMs) ? isoToday(new Date(triedAtMs)) : isoToday();
  await adminDb.runTransaction(async (tx) => {
    const [invoiceSnap, subSnap] = await Promise.all([tx.get(ref), tx.get(refs.subscription)]);
    const invoice = invoiceSnap.data() as BillingInvoice | undefined;
    const sub = subSnap.data() as OrganizationSubscription | undefined;
    if (invoice?.status === 'paid') {
      if (status !== 'rejected' && status !== 'recycling') return;
      if (sub?.status !== 'active' || sub.mpPreapprovalId !== invoice.mpPreapprovalId || !hasActiveRecurrence(sub)) return;
      // Recusa de antes da data marcada é da cobrança anterior, avisada com atraso. O dia a menos cobre o fuso.
      const dueOn = sub.nextChargeOn || addDaysIso(sub.currentPeriodEnd, -daysWithoutCharge(sub));
      if (triedOn < addDaysIso(dueOn, -1)) return;
      tx.update(refs.subscription, { renewalDeclinedAt: triedOn, updatedAt: FieldValue.serverTimestamp() });
      return;
    }
    if (invoice?.status !== 'pending') return;
    tx.update(ref, {
      lastAttempt: {
        status,
        ...(data.payment_type_id ? { method: String(data.payment_type_id).slice(0, 40) } : {}),
        at: new Date().toISOString(),
      },
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
  invalidateOrganizationEntitlementCache(organizationId);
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
    const invoice = { ...(invoiceSnap.data() as BillingInvoice), id: params.invoiceId, organizationId };
    if (sub?.mpPreapprovalId !== preapprovalId) {
      // Cancelada antes do primeiro pagamento: o link não serve mais, e o pedido termina.
      if (status === 'cancelled' && invoice.status === 'pending' && !invoice.chainId && invoice.mpPreapprovalId === preapprovalId) {
        const unpaid = await findUnpaidContracts(tx, [invoice]);
        writeCanceledInvoice(tx, invoice);
        for (const contractId of unpaid) closeContract(tx, contractId, 'recurrence_canceled');
      }
      return false;
    }
    tx.update(refs.subscription, { recurrenceStatus: status, updatedAt: FieldValue.serverTimestamp() });
    // Contratação antiga, liberada na autorização, que nunca chegou a pagar: o período termina junto.
    if (status === 'cancelled' && invoice.status === 'pending' && invoice.chainId && invoice.chainId === sub.chainId) {
      tx.update(refs.invoices.doc(params.invoiceId), { status: 'failed', updatedAt: FieldValue.serverTimestamp() });
      undoPeriod(tx, refs, invoice, sub, stores, 'expired');
    }
    return true;
  });
  invalidateOrganizationEntitlementCache(organizationId);
  return { approved: false, organizationId, ...(isCurrent ? { reason: `recurrence_${status}` } : {}) };
}

/**
 * O comprador autorizou a cobrança automática. Nada é liberado aqui: só a primeira cobrança aprovada ativa o plano.
 * Devolve `true` quando o pedido já terminou e a autorização precisa ser cancelada.
 */
async function noteAuthorization(params: { organizationId: string; invoiceId: string; preapprovalId: string }): Promise<boolean> {
  const { organizationId, invoiceId, preapprovalId } = params;
  const refs = refsOf(organizationId);
  const invoiceRef = refs.invoices.doc(invoiceId);
  const chargeRef = adminDb.doc(`billingCharges/${invoiceId}`);
  const isUseless = await adminDb.runTransaction(async (tx) => {
    const [invoiceSnap, subSnap, chargeSnap] = await Promise.all([tx.get(invoiceRef), tx.get(refs.subscription), tx.get(chargeRef)]);
    const invoice = invoiceSnap.data() as BillingInvoice | undefined;
    const sub = subSnap.data() as OrganizationSubscription | undefined;
    if (!invoice) return false;
    if (sub?.mpPreapprovalId === preapprovalId) {
      // A recorrência em vigor tinha parado e voltou.
      if (sub.recurrenceStatus && sub.status === 'active' && !(sub.preapprovalsToCancel || []).includes(preapprovalId)) {
        tx.update(refs.subscription, { recurrenceStatus: FieldValue.delete() });
      }
      // Recorrência de antes desta conferência existir: entra nela agora.
      if (invoice.status === 'paid' && !chargeSnap.data()?.nextCheckAt) {
        const nextCheckAt = Date.parse(`${addDaysIso(sub.currentPeriodEnd, 1)}T12:00:00Z`);
        tx.set(chargeRef, { organizationId, nextCheckAt }, { merge: true });
      }
      return false;
    }
    if (invoice.status !== 'pending') return invoice.status !== 'paid';
    if (invoice.cardAuthorizedAt) return false;
    const at = new Date().toISOString();
    tx.update(invoiceRef, {
      cardAuthorizedAt: at,
      // A recusa da primeira cobrança pode ter avisado antes da autorização: ela continua valendo na tela.
      ...(invoice.lastAttempt ? {} : { lastAttempt: { status: 'authorized', at } }),
      updatedAt: FieldValue.serverTimestamp(),
    });
    // O Mercado Pago tenta de novo a cobrança recusada: o pedido espera até a última tentativa.
    tx.set(chargeRef, { organizationId, closesAt: Date.now() + (CARD_RETRY_DAYS + 1) * 86_400_000 }, { merge: true });
    return false;
  });
  invalidateOrganizationEntitlementCache(organizationId);
  return isUseless;
}

interface SettlementResult {
  /** Por que o pagamento não mudou a assinatura. Sem motivo, ele ativou, renovou ou liberou o que foi pago. */
  reason?: string;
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
  /** Números dos pagamentos aprovados. */
  chargeIds: string[];
  paidBrl: number;
}): Promise<SettlementResult> {
  const { organizationId, invoiceId, chargeIds } = params;
  const refs = refsOf(organizationId);
  const invoiceRef = refs.invoices.doc(invoiceId);
  const mainCharge = chargeIds[0];

  const result = await adminDb.runTransaction(async (tx): Promise<SettlementResult> => {
    const [invoiceSnap, subSnap, stores, pending, recent] = await Promise.all([
      tx.get(invoiceRef),
      tx.get(refs.subscription),
      tx.get(refs.stores),
      tx.get(refs.invoices.where('status', '==', 'pending')),
      tx.get(recentInvoices(organizationId)),
    ]);
    if (!invoiceSnap.exists) return { reason: 'invoice_not_found' };
    const invoice = { ...(invoiceSnap.data() as BillingInvoice), id: invoiceId };
    const sub = subSnap.data() as OrganizationSubscription | undefined;
    const signup = invoice.contractId ? await readPendingStore(tx, invoice.contractId) : null;
    const isRenewal = invoice.status === 'paid' && Boolean(invoice.mpPreapprovalId) && sub?.mpPreapprovalId === invoice.mpPreapprovalId;
    const others =
      isRenewal && sub?.billingCycle === 'annual'
        ? openPlanOrders(pending)
        : isRenewal || invoice.kind === 'addon'
          ? openRenewals(pending, sub)
          : differentPurchases(pending, invoice);
    const unpaidContracts = await findUnpaidContracts(tx, others);

    // Fatura paga antes desta versão não tem `chargeIds`: o pagamento dela é o `mpPaymentId`.
    const counted = invoice.chargeIds || (invoice.status === 'paid' && invoice.mpPaymentId ? [invoice.mpPaymentId] : []);
    if (chargeIds.every((id) => counted.includes(id))) return { reason: 'charge_already_counted' };
    // O aviso da devolução chegou antes do aviso da aprovação.
    if (Number(invoice.refunds?.[mainCharge] || 0) + 0.009 >= params.paidBrl) return { reason: 'charge_returned' };

    const isRecurring = Boolean(invoice.mpPreapprovalId);
    const isCurrentRecurrence = isRecurring && sub?.mpPreapprovalId === invoice.mpPreapprovalId;
    // Retirar um adicional reduz o valor do cartão, então a renovação pode vir menor que a primeira fatura.
    const expectedBrl =
      invoice.status === 'paid' && isCurrentRecurrence && sub ? Math.min(invoice.amountBrl, recurringChargeBrl(sub)) : invoice.amountBrl;
    if (!(params.paidBrl + 0.009 >= expectedBrl)) return { reason: 'amount_mismatch' };

    const today = isoToday();
    const markCounted = { chargeIds: [...new Set([...counted, ...chargeIds])], updatedAt: FieldValue.serverTimestamp() };
    const markPaid = { ...markCounted, status: 'paid', paidAt: today, paidAtMs: Date.now(), mpPaymentId: mainCharge, paidBy: chargeIds };
    const stopThisRecurrence = () => {
      if (!isLivePreapproval(invoice.mpPreapprovalId)) return;
      if (sub) tx.update(refs.subscription, { preapprovalsToCancel: FieldValue.arrayUnion(invoice.mpPreapprovalId) });
      // Loja que não chegou a existir não tem assinatura: a conferência da fatura cancela e insiste se falhar.
      else tx.set(adminDb.doc(`billingCharges/${invoiceId}`), { organizationId, nextCheckAt: Date.now() }, { merge: true });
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

    const refundThis = (detail: string): SettlementResult => {
      tx.update(invoiceRef, { ...markPaid, status: 'refund_required' });
      askRefund(invoiceId, detail);
      return { reason: 'refund_required' };
    };

    const cancelOthers = (): SettlementResult => {
      for (const other of others) {
        writeCanceledInvoice(tx, other);
        if (other.contractId && other.contractId !== invoice.contractId && unpaidContracts.has(other.contractId)) {
          closeContract(tx, other.contractId, 'replaced');
        }
      }
      return { replacedInvoices: others };
    };

    // Contratação encerrada antes do pagamento, ou CNPJ que ganhou outra loja enquanto o cliente pagava.
    if (invoice.status === 'canceled' || signup?.cnpjInUse) {
      stopThisRecurrence();
      if (signup) closeContract(tx, signup.contract.id, signup.cnpjInUse ? 'cnpj_in_use' : 'expired');
      return refundThis(
        signup?.cnpjInUse ? 'O CNPJ ganhou outra loja enquanto o cliente pagava.' : 'Pagamento de um pedido que já estava encerrado.',
      );
    }
    if (invoice.kind === 'addon') {
      if (!sub) return { reason: 'invoice_not_found' };
      if (invoice.status !== 'pending') return oweRefund();
      const bought = Object.entries(sanitizeAddons(invoice.addons)) as Array<[AddonId, number]>;
      // Dois códigos Pix do mesmo adicional, os dois pagos: o segundo não acrescenta nada.
      if (bought.some(([id, qty]) => Number(sub.addons?.[id] || 0) + qty > (ADDON_CATALOG[id].repeatable ? 20 : 1))) {
        return refundThis('Pagamento de um adicional que a loja já tinha.');
      }
      if (isAddonLate(invoice, sub)) return refundThis('O adicional foi pago depois que o período dele acabou, foi renovado ou trocado.');
      tx.update(invoiceRef, markPaid);
      writeAddons(tx, refs, sub, invoice, 1, stores);
      // A renovação em aberto foi pedida sem este adicional: paga depois, ela o desligaria.
      return cancelOthers();
    }
    if (invoice.status === 'pending' && isCurrentRecurrence) {
      // Contratação antiga: a autorização do cartão já liberou o plano, e a primeira cobrança só quita a fatura.
      tx.update(invoiceRef, markPaid);
      watchNextCharge(tx, organizationId, invoice, invoice.billingCycle);
      return { reason: 'first_charge_of_active_plan' };
    }
    if (invoice.status === 'pending' || invoice.status === 'failed') {
      const { subscription: base, converted } =
        sub && isEarlyRenewal(sub, invoice.planId, invoice.billingCycle)
          ? withoutDroppedAddons(sub, currentPurchases(sub, recent), sanitizeAddons(invoice.addons))
          : { subscription: sub, converted: [] };
      const next = writeActivation(
        tx,
        {
          organizationId,
          targetPlanId: invoice.planId,
          billingCycle: invoice.billingCycle,
          addons: invoice.addons,
          // O preço é o do pedido: o catálogo pode ter mudado entre o pedido e o pagamento.
          monthlyBrl: Math.round((invoice.amountBrl * 100) / (invoice.billingCycle === 'annual' ? 12 : 1)) / 100,
          addonsBrl: invoice.addonsBrl,
          invoiceId,
          contractId: invoice.contractId,
          chargeIds,
          ...(isRecurring ? { mpPreapprovalId: invoice.mpPreapprovalId } : {}),
        },
        base,
        stores,
      );
      for (const { id, convertedAddons } of converted) tx.update(refs.invoices.doc(id), { convertedAddons });
      if (signup) writeNewStore(tx, signup, next);
      const closed = cancelOthers();
      watchNextCharge(tx, organizationId, invoice, invoice.billingCycle);
      return closed;
    }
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
        monthlyBrl: sub.monthlyRecurringBrl,
        addonsBrl: sub.addonsBrl,
        invoiceId,
        chargeIds,
        mpPreapprovalId: invoice.mpPreapprovalId,
        automaticRenewal: true,
      },
      sub,
      stores,
    );
    // Cancelada antes de o pagamento chegar, a cobrança automática não volta.
    if (sub.recurrenceStatus !== 'cancelled') watchNextCharge(tx, organizationId, invoice, sub.billingCycle, sub.nextChargeOn);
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
        addonsBrl: sub.addonsBrl,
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
        paidAtMs: Date.now(),
        createdAt: FieldValue.serverTimestamp(),
      }),
    );
    // O plano acabou de ser renovado: pagar também o pedido em aberto seria cobrar duas vezes.
    return cancelOthers();
  });
  invalidateOrganizationEntitlementCache(organizationId);
  return result;
}

function writeAddons(
  tx: Tx,
  refs: OrgRefs,
  sub: OrganizationSubscription,
  invoice: BillingInvoice,
  direction: 1 | -1,
  stores: FirebaseFirestore.QuerySnapshot,
): { next: OrganizationSubscription; removed: AddonId[] } {
  const removed: AddonId[] = [];
  const prices = invoice.addonsBrl || priceAddons(invoice.addons);
  let next = sub;
  for (const [id, qty] of Object.entries(sanitizeAddons(invoice.addons)) as Array<[AddonId, number]>) {
    // Só sai o que ainda está na assinatura: a unidade que a loja desligou já saiu.
    const units = direction > 0 ? qty : Math.min(qty - Number(invoice.convertedAddons?.[id] || 0), Number(next.addons?.[id] || 0));
    if (direction < 0) for (let i = 0; i < units; i += 1) removed.push(id);
    next = { ...next, ...changeAddonUnits(next, id, direction * units, (direction * Number(prices[id] || 0) * units) / qty) };
  }
  tx.update(refs.subscription, {
    addons: next.addons,
    addonsBrl: next.addonsBrl || {},
    monthlyRecurringBrl: next.monthlyRecurringBrl,
    ...(canStillCharge(sub) ? { recurringAmountPending: true } : {}),
    updatedAt: FieldValue.serverTimestamp(),
  });
  copyPlanToStores(tx, stores, next, { reactivate: false });
  return { next, removed };
}

/** Pedidos de plano em aberto. Os 12 meses que o cartão acabou de pagar fecham todos eles, também os de outro plano. */
function openPlanOrders(pending: FirebaseFirestore.QuerySnapshot): BillingInvoice[] {
  return pending.docs.map((doc) => ({ ...(doc.data() as BillingInvoice), id: doc.id })).filter((i) => i.kind !== 'addon' && !i.chainId);
}

/** Renovações do plano de agora que ficaram em aberto. */
function openRenewals(pending: FirebaseFirestore.QuerySnapshot, sub: OrganizationSubscription | undefined): BillingInvoice[] {
  return openPlanOrders(pending).filter((i) => i.planId === sub?.planId && i.billingCycle === sub.billingCycle);
}

/** Contratações diferentes que ficaram em aberto: pagas depois, trocariam o plano que a loja acabou de escolher. */
function differentPurchases(pending: FirebaseFirestore.QuerySnapshot, paid: BillingInvoice): BillingInvoice[] {
  const isSamePurchase = (a: BillingInvoice) =>
    a.planId === paid.planId &&
    a.billingCycle === paid.billingCycle &&
    (Object.keys(ADDON_CATALOG) as AddonId[]).every((id) => Number(a.addons?.[id] || 0) === Number(paid.addons?.[id] || 0));
  return pending.docs
    .map((doc) => ({ ...(doc.data() as BillingInvoice), id: doc.id }))
    .filter((other) => other.id !== paid.id && other.kind !== 'addon' && !isSamePurchase(other));
}

/**
 * Contratos destas faturas que ainda esperam o primeiro pagamento. A renovação em aberto aponta para o contrato em vigor:
 * ele não termina porque a loja deixou de pagar a renovação adiantada.
 */
export async function findUnpaidContracts(tx: Tx, invoices: BillingInvoice[]): Promise<Set<string>> {
  const ids = [...new Set(invoices.flatMap((i) => (i.contractId && i.kind !== 'addon' ? [i.contractId] : [])))];
  const found = await Promise.all(ids.map((id) => tx.get(adminDb.doc(`contracts/${id}`))));
  return new Set(found.filter((doc) => (doc.data() as ServiceContract | undefined)?.status === 'awaiting_payment').map((doc) => doc.id));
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
    const [baseSnap, ownSnap, subSnap, stores, recent] = await Promise.all([
      tx.get(refs.invoices.doc(params.invoiceId)),
      tx.get(refs.invoices.doc(`${params.invoiceId}-${chargeId}`)),
      tx.get(refs.subscription),
      tx.get(refs.stores),
      tx.get(recentInvoices(organizationId)),
    ]);
    const snap = ownSnap.exists ? ownSnap : baseSnap;
    if (!snap.exists) return 'invoice_not_found';
    const issues = await Promise.all([tx.get(issueRef('refund_due', snap.id)), tx.get(issueRef('annual_end', snap.id))]);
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
    for (const issue of issues) {
      if ((issue.data() as { isOpen?: boolean } | undefined)?.isOpen) {
        tx.update(issue.ref, { isOpen: false, resolvedAt: new Date().toISOString() });
      }
    }
    // Na desistência e no fim do plano anual, o período sai na hora do pedido: a devolução não tira de novo.
    if (invoice.status === 'paid' && sub && !invoice.isUndone) {
      undoInvoice(tx, refs, invoice, sub, stores, recent, invoice.withdrawal ? 'withdrawal' : status);
    }
    return status;
  });
  invalidateOrganizationEntitlementCache(organizationId);
  return reason;
}

/** Aceita a desistência: o que a fatura liberou sai agora, e a devolução confirma depois sem tirar de novo. */
export function undoWithdrawnInvoice(
  tx: Tx,
  invoice: BillingInvoice,
  sub: OrganizationSubscription,
  stores: FirebaseFirestore.QuerySnapshot,
  recent: FirebaseFirestore.QuerySnapshot,
): void {
  undoInvoice(tx, refsOf(invoice.organizationId), invoice, sub, stores, recent, 'withdrawal');
}

/** Tira da assinatura o que a fatura liberou: as unidades do adicional ou o período do plano. */
function undoInvoice(
  tx: Tx,
  refs: OrgRefs,
  invoice: BillingInvoice,
  sub: OrganizationSubscription,
  stores: FirebaseFirestore.QuerySnapshot,
  recent: FirebaseFirestore.QuerySnapshot,
  closedReason: NonNullable<OrganizationSubscription['endedReason']>,
): void {
  if (invoice.kind !== 'addon') {
    undoPeriod(tx, refs, invoice, sub, stores, closedReason);
    return;
  }
  const { next, removed } = writeAddons(tx, refs, sub, invoice, -1, stores);
  const purchases = sub.status === 'active' ? currentPurchases(sub, recent) : [];
  // Cada compra avulsa tem uma unidade só.
  const { converted, period } = removed[0] ? renewedAddonDays(next, purchases, invoice, removed[0]) : { converted: [], period: null };
  if (period) tx.update(refs.subscription, period);
  for (const { id, convertedAddons } of converted) tx.update(refs.invoices.doc(id), { convertedAddons });
}

/** A fatura pagou um período desta assinatura. As gravadas antes do `chainId` valem pelo plano, o ciclo e a data. */
function paidFor(invoice: BillingInvoice, sub: Pick<OrganizationSubscription, 'chainId' | 'planId' | 'billingCycle' | 'currentPeriodStart'>): boolean {
  return invoice.chainId
    ? invoice.chainId === sub.chainId
    : invoice.planId === sub.planId && invoice.billingCycle === sub.billingCycle && String(invoice.paidAt || '') >= sub.currentPeriodStart;
}

/** Dias do período que não vieram de uma cobrança deste plano: o valor deles já foi pago em outro plano ou adicional. */
export const daysWithoutCharge = (sub: Pick<OrganizationSubscription, 'carriedDays' | 'addonDays'>) => (sub.carriedDays || 0) + (sub.addonDays || 0);

/** Vencimento sem o último período somado. Voltar pelo calendário perderia dias: de 31/01 para 28/02, e daí para 28/01. */
function oneCycleBefore(sub: Pick<OrganizationSubscription, 'currentPeriodEnd' | 'previousPeriodEnd' | 'billingCycle'>): string {
  const months = sub.billingCycle === 'annual' ? 12 : 1;
  const saved = sub.previousPeriodEnd;
  return saved && addMonthsIso(saved, months) === sub.currentPeriodEnd ? saved : addMonthsIso(sub.currentPeriodEnd, -months);
}

/**
 * Devolvido um período do plano que a loja já trocou: os dias dele que viraram dias do plano atual saem, porque o dinheiro
 * voltou. O plano antigo só continua guardado se ainda sobrar período pago.
 */
function undoReplacedPeriod(
  tx: Tx,
  refs: OrgRefs,
  sub: OrganizationSubscription,
  replaced: NonNullable<OrganizationSubscription['replaced']>,
  closedReason: NonNullable<OrganizationSubscription['endedReason']>,
): void {
  const switchedAt = sub.currentPeriodStart;
  const newEnd = oneCycleBefore(replaced);
  const daysBefore = daysBetweenIso(switchedAt, replaced.currentPeriodEnd);
  const daysLeft = Math.max(0, daysBetweenIso(switchedAt, newEnd));
  const carriedBefore = sub.carriedDays || 0;
  const carriedDays = daysBefore > 0 ? Math.floor((carriedBefore * daysLeft) / daysBefore) : 0;
  tx.update(refs.subscription, {
    currentPeriodEnd: addDaysIso(sub.currentPeriodEnd, carriedDays - carriedBefore),
    carriedDays: carriedDays > 0 ? carriedDays : FieldValue.delete(),
    replaced: daysLeft > 0 ? { ...replaced, currentPeriodEnd: newEnd } : FieldValue.delete(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  if (daysLeft === 0 && replaced.contractId && replaced.contractId !== sub.contractId) closeContract(tx, replaced.contractId, closedReason);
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
  if (sub.status !== 'active') return;
  if (!paidFor(invoice, sub)) {
    if (sub.replaced && paidFor(invoice, sub.replaced)) undoReplacedPeriod(tx, refs, sub, sub.replaced, closedReason);
    return;
  }

  const ownsRecurrence = isLivePreapproval(invoice.mpPreapprovalId) && invoice.mpPreapprovalId === sub.mpPreapprovalId;
  const stamp = {
    preapprovalsToCancel: [
      ...(sub.preapprovalsToCancel || []),
      ...(ownsRecurrence && closedReason !== 'expired' ? [String(invoice.mpPreapprovalId)] : []),
    ],
    updatedAt: FieldValue.serverTimestamp(),
  };
  const recurrence = ownsRecurrence ? { recurrenceStatus: 'cancelled' } : {};

  const newEnd = oneCycleBefore(sub);
  const paidDaysLeft = daysBetweenIso(addDaysIso(sub.currentPeriodStart, daysWithoutCharge(sub)), newEnd);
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
  /** Preço contratado. Sem ele, vale o catálogo de hoje. */
  monthlyBrl?: number;
  addonsBrl?: AddonPrices;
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
  const { addonsBrl } = params;
  const monthlyRecurringBrl = params.monthlyBrl ?? calculateRecurringMonthlyBrl(params.targetPlanId, params.billingCycle, addons);

  // Renovar antes do vencimento soma ao período em curso, sem perder os dias já pagos.
  const renewed = isEarlyRenewal(existing, params.targetPlanId, params.billingCycle) ? existing : undefined;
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
    ...(renewed?.addonDays ? { addonDays: renewed.addonDays } : {}),
    ...(renewed ? { previousPeriodEnd: renewed.currentPeriodEnd } : {}),
    addons,
    monthlyRecurringBrl,
    ...(addonsBrl ? { addonsBrl } : {}),
  };
  // `merge` juntaria os adicionais antigos aos novos: os que não vieram precisam sair.
  const replaceAll = (values: SelectedAddons) =>
    Object.fromEntries((Object.keys(ADDON_CATALOG) as AddonId[]).map((id) => [id, values[id] || FieldValue.delete()]));

  tx.set(
    refs.subscription,
    {
      ...nextSub,
      ...(params.mpPreapprovalId ? {} : { mpPreapprovalId: FieldValue.delete() }),
      ...(chainId ? {} : { chainId: FieldValue.delete() }),
      ...(carriedDays > 0 ? {} : { carriedDays: FieldValue.delete() }),
      ...(renewed ? {} : { addonDays: FieldValue.delete(), previousPeriodEnd: FieldValue.delete() }),
      replaced: replaced || FieldValue.delete(),
      // Pagamento atrasado de uma cobrança automática já cancelada renova o período, mas não a religa.
      recurrenceStatus: params.automaticRenewal && existing?.recurrenceStatus === 'cancelled' ? 'cancelled' : FieldValue.delete(),
      // A cobrança automática grava a data nova logo depois, na mesma transação.
      nextChargeOn: FieldValue.delete(),
      renewalDeclinedAt: FieldValue.delete(),
      endRequest: FieldValue.delete(),
      endedReason: FieldValue.delete(),
      // Cartão novo, ou nenhum: o valor que faltava acertar era do cartão anterior.
      ...(isSwitch ? { recurringAmountPending: FieldValue.delete() } : {}),
      expirationEnforced: isRealCharge,
      ...(supersededPreapproval ? { preapprovalsToCancel: FieldValue.arrayUnion(supersededPreapproval) } : {}),
      addons: replaceAll(addons),
      addonsBrl: addonsBrl ? replaceAll(addonsBrl) : FieldValue.delete(),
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
        : { status: 'paid', paidAt: today, paidAtMs: Date.now(), chainId, mpPaymentId: paymentId, paidBy: params.chargeIds }),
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
  const { replaced: _older, preapprovalsToCancel: _pending, recurringAmountPending: _amount, endRequest: _ended, updatedAt: _when, ...rest } = existing;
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
