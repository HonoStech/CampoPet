/** O que o cliente pede depois de contratar: desistir em 7 dias, parar a cobrança automática ou encerrar o plano anual. */
import { FieldValue } from 'firebase-admin/firestore';
import type { AddonId, BillingInvoice, BillingIssue, OrganizationSubscription } from '../src/types/domain.ts';
import { closeIssue, issueRecord, issueRef, readOpenIssue } from './billingIssues.ts';
import { addDaysIso, addMonthsIso, isoToday, nextBusinessDay, unusedWholeMonths } from './brDates.ts';
import { invalidateOrganizationEntitlementCache } from './entitlementGuard.ts';
import { adminDb } from './firebaseAdmin.ts';
import { logStructured } from './logger.ts';
import { cancelRecurrence, refundPayment } from './mercadoPagoSaas.ts';
import { PaymentError } from './paymentAdapters.ts';
import { hasActiveRecurrence, isLivePreapproval, isSimulatedInvoice, processSaasWebhook } from './saasSettlement.ts';

const WITHDRAWAL_DAYS = 7;
/** O servidor insiste na devolução de hora em hora, por 5 dias. Depois disso, só pela tela do administrador geral. */
export const REFUND_RETRY_MS = 60 * 60_000;
const REFUND_RETRY_DAYS = 5;

const br = (iso: string) => iso.split('-').reverse().join('/');
const orgDoc = (organizationId: string, path: string) => adminDb.doc(`organizations/${organizationId}/${path}`);

/** Último dia para desistir: 7 dias depois do pagamento ou, se cair em dia sem expediente, o próximo dia útil. */
export function withdrawalDeadline(paidAt: string): string {
  return nextBusinessDay(addDaysIso(paidAt, WITHDRAWAL_DAYS));
}

/** Fatura que ainda pode ser devolvida por desistência. */
export function canWithdraw(invoice: BillingInvoice, subscription: OrganizationSubscription | undefined): boolean {
  if (invoice.status !== 'paid' || invoice.withdrawal || !invoice.paidAt || isSimulatedInvoice(invoice)) return false;
  if (isoToday() > withdrawalDeadline(invoice.paidAt)) return false;
  // Adicional já desligado virou dias a mais do plano: devolver também o dinheiro daria as duas coisas.
  return (
    invoice.kind !== 'addon' ||
    Object.entries(invoice.addons || {}).every(([id, qty]) => Number(subscription?.addons?.[id as AddonId] || 0) >= Number(qty || 0))
  );
}

/**
 * Registra a desistência e pede a devolução ao Mercado Pago. O registro vem primeiro e vale mesmo que a devolução falhe:
 * o relógio do servidor tenta de novo, e o pedido aparece para a equipe do CampoPet.
 */
export async function requestWithdrawal(params: {
  organizationId: string;
  invoiceId: string;
  uid: string;
  name: string;
  correlationId: string;
}): Promise<{ isRefunded: boolean }> {
  const { organizationId, invoiceId } = params;
  const invoiceRef = orgDoc(organizationId, `invoices/${invoiceId}`);
  const invoice = await adminDb.runTransaction(async (tx) => {
    const [invoiceSnap, subSnap] = await Promise.all([tx.get(invoiceRef), tx.get(orgDoc(organizationId, 'subscriptions/current'))]);
    if (!invoiceSnap.exists) throw new PaymentError(404, 'INVOICE_NOT_FOUND', 'Pagamento não encontrado.');
    const saved = { ...(invoiceSnap.data() as BillingInvoice), id: invoiceId };
    if (saved.withdrawal) return saved;
    if (!canWithdraw(saved, subSnap.data() as OrganizationSubscription | undefined)) {
      throw new PaymentError(
        409,
        'WITHDRAWAL_NOT_ALLOWED',
        saved.status === 'paid' && saved.paidAt && isoToday() > withdrawalDeadline(saved.paidAt)
          ? `O prazo para desistir desta compra terminou em ${br(withdrawalDeadline(saved.paidAt))}.`
          : 'Não dá para desistir desta cobrança pela tela. Fale com a gente.',
      );
    }
    const withdrawal = { requestedAt: new Date().toISOString(), uid: params.uid, name: params.name.slice(0, 120) };
    tx.update(invoiceRef, { withdrawal, updatedAt: FieldValue.serverTimestamp() });
    tx.set(
      issueRef('refund_due', invoiceId),
      issueRecord({
        kind: 'refund_due',
        organizationId,
        invoiceId,
        chargeId: saved.paidBy?.[0] || saved.mpPaymentId,
        amountBrl: saved.amountBrl,
        detail: `Desistência pedida em ${br(isoToday())}. O sistema tenta devolver sozinho; se passar de 2 dias úteis, devolva por aqui.`,
      }),
    );
    tx.set(
      adminDb.doc(`billingCharges/${invoiceId}`),
      {
        organizationId,
        hasRefundPending: true,
        nextCheckAt: Date.now() + REFUND_RETRY_MS,
        closesAt: Date.now() + REFUND_RETRY_DAYS * 86_400_000,
      },
      { merge: true },
    );
    return { ...saved, withdrawal };
  });
  return { isRefunded: await refundInvoice(invoice, params.correlationId) };
}

/** Devolve tudo o que quitou a fatura e aplica o resultado. Pode ser repetido: o que já voltou não volta de novo. */
export async function refundInvoice(invoice: BillingInvoice, correlationId: string): Promise<boolean> {
  const payments = invoice.paidBy || (invoice.mpPaymentId ? [invoice.mpPaymentId] : []);
  try {
    if (isLivePreapproval(invoice.mpPreapprovalId)) await cancelRecurrence(invoice.mpPreapprovalId, correlationId);
    for (const paymentId of payments) {
      // Com a contestação aberta no cartão, devolver agora poderia pagar duas vezes.
      if (await readOpenIssue(issueRef('dispute', paymentId).id)) return false;
      // Uma chave por tentativa: a recusa por falta de saldo ficaria presa à chave antiga. O valor inteiro só volta uma vez.
      const refund = refundPayment({ paymentId, key: `total-${paymentId}-${Date.now()}`, correlationId });
      const failure = await refund.then(() => null, (err: unknown) => err);
      await processSaasWebhook({ eventType: 'payment', resourceId: paymentId, correlationId });
      if (failure) throw failure;
    }
  } catch (err) {
    logStructured('error', 'saas_billing.refund_pending', correlationId, {
      invoiceId: invoice.id,
      errorMessage: err instanceof Error ? err.message : 'unknown',
    });
  }
  const now = (await orgDoc(invoice.organizationId, `invoices/${invoice.id}`).get()).data() as BillingInvoice | undefined;
  return now?.status === 'refunded' || now?.status === 'charged_back';
}

/** Devolve pelo Mercado Pago o valor de uma pendência e a encerra. */
export async function refundIssue(issue: BillingIssue, correlationId: string): Promise<void> {
  if (issue.kind === 'dispute' || !issue.chargeId) {
    throw new PaymentError(409, 'NOTHING_TO_REFUND', 'Esta pendência não se resolve com devolução.');
  }
  if (issue.kind === 'refund_due' && issue.organizationId && issue.invoiceId) {
    const invoice = (await orgDoc(issue.organizationId, `invoices/${issue.invoiceId}`).get()).data() as BillingInvoice | undefined;
    if (invoice && (await refundInvoice({ ...invoice, id: issue.invoiceId }, correlationId))) return;
    throw new PaymentError(502, 'REFUND_PENDING', 'O Mercado Pago não confirmou a devolução. Confira o saldo da conta e tente de novo.');
  }
  // Só o fim do plano anual devolve uma parte; os outros casos devolvem o pagamento inteiro.
  await refundPayment({
    paymentId: issue.chargeId,
    amountBrl: issue.kind === 'annual_end' ? issue.amountBrl : undefined,
    key: issue.id,
    correlationId,
  });
  await processSaasWebhook({ eventType: 'payment', resourceId: issue.chargeId, correlationId });
  await closeIssue(issue.id);
}

async function readSubscription(organizationId: string): Promise<OrganizationSubscription> {
  const sub = (await orgDoc(organizationId, 'subscriptions/current').get()).data() as OrganizationSubscription | undefined;
  if (!sub) throw new PaymentError(404, 'SUBSCRIPTION_NOT_FOUND', 'Assinatura não encontrada.');
  return sub;
}

/** Para a cobrança automática no cartão. O período já pago continua valendo até o fim. */
export async function stopAutomaticCharge(organizationId: string, correlationId: string): Promise<void> {
  const sub = await readSubscription(organizationId);
  if (!hasActiveRecurrence(sub) || !sub.mpPreapprovalId) {
    throw new PaymentError(409, 'NO_AUTOMATIC_CHARGE', 'Não há cobrança automática ativa nesta assinatura.');
  }
  await cancelRecurrence(sub.mpPreapprovalId, correlationId);
  await processSaasWebhook({ eventType: 'subscription_preapproval', resourceId: sub.mpPreapprovalId, correlationId });
}

/**
 * Encerra o plano anual antes do fim: o acesso vai até o fim do mês em curso, e os meses inteiros não usados viram uma
 * devolução que a equipe do CampoPet confere e faz. Com `isPreview`, só devolve a conta, para a pessoa decidir.
 */
export async function requestAnnualEnd(
  organizationId: string,
  correlationId: string,
  { isPreview = false } = {},
): Promise<NonNullable<OrganizationSubscription['endRequest']>> {
  const sub = await readSubscription(organizationId);
  if (sub.endRequest) return sub.endRequest;
  const invoices = (await adminDb.collection(`organizations/${organizationId}/invoices`).orderBy('issuedAt', 'desc').limit(50).get()).docs.map(
    (doc) => ({ ...(doc.data() as BillingInvoice), id: doc.id }),
  );
  const paid = invoices.find(
    (i) => i.status === 'paid' && i.kind !== 'addon' && i.billingCycle === 'annual' && !isSimulatedInvoice(i) && (!sub.chainId || i.chainId === sub.chainId),
  );
  if (sub.status !== 'active' || sub.billingCycle !== 'annual' || !paid) {
    throw new PaymentError(409, 'NOT_ANNUAL', 'Só o plano anual pago tem devolução de meses não usados.');
  }
  const months = unusedWholeMonths(isoToday(), addDaysIso(sub.currentPeriodEnd, -(sub.carriedDays || 0)));
  if (months < 1) {
    throw new PaymentError(409, 'NO_WHOLE_MONTH', `Falta menos de um mês inteiro. O plano vale até ${br(sub.currentPeriodEnd)}.`);
  }
  const endRequest = {
    requestedAt: new Date().toISOString(),
    accessUntil: addMonthsIso(sub.currentPeriodEnd, -months),
    monthsToRefund: months,
    amountBrl: Math.round(((paid.amountBrl * months) / 12) * 100) / 100,
  };
  if (isPreview) return endRequest;
  if (hasActiveRecurrence(sub)) await stopAutomaticCharge(organizationId, correlationId);
  const batch = adminDb.batch();
  batch.update(orgDoc(organizationId, 'subscriptions/current'), {
    endRequest,
    currentPeriodEnd: endRequest.accessUntil,
    updatedAt: FieldValue.serverTimestamp(),
  });
  batch.set(
    issueRef('annual_end', paid.id),
    issueRecord({
      kind: 'annual_end',
      organizationId,
      invoiceId: paid.id,
      chargeId: paid.paidBy?.[0] || paid.mpPaymentId,
      amountBrl: endRequest.amountBrl,
      detail: `Plano anual encerrado a pedido em ${br(isoToday())}: devolver ${months} ${months === 1 ? 'mês' : 'meses'} em até 10 dias.`,
    }),
  );
  await batch.commit();
  invalidateOrganizationEntitlementCache(organizationId);
  return endRequest;
}
