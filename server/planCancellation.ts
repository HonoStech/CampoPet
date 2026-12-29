/** O que o cliente pede depois de contratar: desistir em 7 dias, parar a cobrança automática ou encerrar o plano anual. */
import { FieldValue } from 'firebase-admin/firestore';
import { contractedAddonPrices, priceAddons } from '../src/lib/contracting.ts';
import type { AddonId, BillingInvoice, BillingIssue, OrganizationSubscription } from '../src/types/domain.ts';
import { closeIssue, issueRecord, issueRef, readOpenIssue } from './billingIssues.ts';
import { addDaysIso, addMonthsIso, daysBetweenIso, isoToday, nextBusinessDay, unusedWholeMonths } from './brDates.ts';
import { invalidateOrganizationEntitlementCache } from './entitlementGuard.ts';
import { adminDb } from './firebaseAdmin.ts';
import { logStructured } from './logger.ts';
import { cancelRecurrence, MercadoPagoError, readPaidAndReturned, refundPayment } from './mercadoPagoSaas.ts';
import { PaymentError } from './paymentAdapters.ts';
import {
  daysWithoutCharge,
  hasActiveRecurrence,
  isLivePreapproval,
  isSimulatedInvoice,
  processSaasWebhook,
  syncRecurrences,
  undoWithdrawnInvoice,
} from './saasSettlement.ts';

const WITHDRAWAL_DAYS = 7;
/** O servidor insiste na devolução de hora em hora, por 5 dias. Depois disso, só pela tela do administrador geral. */
export const REFUND_RETRY_MS = 60 * 60_000;
const REFUND_RETRY_DAYS = 5;

const br = (iso: string) => iso.split('-').reverse().join('/');
const orgDoc = (organizationId: string, path: string) => adminDb.doc(`organizations/${organizationId}/${path}`);
const toCents = (brl: number) => Math.round((brl + Number.EPSILON) * 100);
const returnedCents = (invoice: BillingInvoice) => Object.values(invoice.refunds || {}).reduce((sum, brl) => sum + toCents(brl), 0);
const monthsLabel = (months: number) => `${months} ${months === 1 ? 'mês' : 'meses'}`;

/** Último dia para desistir: 7 dias depois do pagamento ou, se cair em dia sem expediente, o próximo dia útil. */
export function withdrawalDeadline(paidAt: string): string {
  return nextBusinessDay(addDaysIso(paidAt, WITHDRAWAL_DAYS));
}

/** Fatura que ainda pode ser devolvida por desistência. */
export function canWithdraw(invoice: BillingInvoice): boolean {
  if (invoice.status !== 'paid' || invoice.withdrawal || !invoice.paidAt || isSimulatedInvoice(invoice)) return false;
  return isoToday() <= withdrawalDeadline(invoice.paidAt) && !isConvertedAddon(invoice);
}

/** Adicional já desligado virou dias a mais do plano: devolver também o dinheiro daria as duas coisas. */
const isConvertedAddon = (invoice: BillingInvoice) =>
  invoice.kind === 'addon' && Object.values(invoice.convertedAddons || {}).some((units) => Number(units) > 0);

export const recentInvoices = (organizationId: string) =>
  adminDb.collection(`organizations/${organizationId}/invoices`).orderBy('issuedAt', 'desc').limit(50);

/** Compras que sustentam a assinatura de agora, da mais nova para a mais antiga: o plano, as renovações dele e os adicionais. */
export function currentPurchases(sub: OrganizationSubscription, found: FirebaseFirestore.QuerySnapshot): BillingInvoice[] {
  const paidMs = (i: BillingInvoice) => i.paidAtMs ?? Date.parse(`${i.paidAt}T00:00:00-03:00`);
  return found.docs
    .map((doc) => ({ ...(doc.data() as BillingInvoice), id: doc.id }))
    .filter((i) => i.status === 'paid' && !i.isUndone && i.paidAt && !isSimulatedInvoice(i))
    .filter((i) =>
      i.kind === 'addon'
        ? // O comprado antes da troca de plano, no mesmo dia, já virou dias do plano novo.
          String(i.paidAt) > sub.currentPeriodStart || (i.paidAt === sub.currentPeriodStart && i.contractId === sub.contractId)
        : i.billingCycle === sub.billingCycle && (!sub.chainId || i.chainId === sub.chainId),
    )
    .sort((a, b) => paidMs(b) - paidMs(a));
}

/** Adicionais da compra: unidades, quantas já viraram dias do plano e quanto cada uma custa por mês, pelo preço da compra. */
export function boughtAddons(invoice: BillingInvoice): Array<{ id: AddonId; qty: number; converted: number; unitBrl: number }> {
  const months = invoice.billingCycle === 'annual' ? 12 : 1;
  // O adicional avulso é cobrado pelos dias que faltam: o valor dele não diz o preço do mês.
  const prices =
    invoice.kind === 'addon'
      ? invoice.addonsBrl || priceAddons(invoice.addons)
      : contractedAddonPrices({ ...invoice, addons: invoice.addons || {}, monthlyRecurringBrl: invoice.amountBrl / months });
  return (Object.entries(prices) as Array<[AddonId, number]>).map(([id, brl]) => {
    const qty = Number(invoice.addons?.[id] || 1);
    return { id, qty, converted: Number(invoice.convertedAddons?.[id] || 0), unitBrl: brl / qty };
  });
}

/**
 * Registra a desistência, encerra o que a compra liberou e pede a devolução ao Mercado Pago. O registro vem primeiro e
 * vale mesmo que a devolução falhe: o relógio do servidor tenta de novo, e o pedido aparece para a equipe do CampoPet.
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
    const [invoiceSnap, subSnap, stores] = await Promise.all([
      tx.get(invoiceRef),
      tx.get(orgDoc(organizationId, 'subscriptions/current')),
      tx.get(adminDb.collection('stores').where('organizationId', '==', organizationId)),
    ]);
    if (!invoiceSnap.exists) throw new PaymentError(404, 'INVOICE_NOT_FOUND', 'Pagamento não encontrado.');
    const saved = { ...(invoiceSnap.data() as BillingInvoice), id: invoiceId, organizationId };
    const sub = subSnap.data() as OrganizationSubscription | undefined;
    if (saved.withdrawal) return saved;
    if (!canWithdraw(saved)) {
      throw new PaymentError(
        409,
        'WITHDRAWAL_NOT_ALLOWED',
        saved.status === 'paid' && saved.paidAt && isoToday() > withdrawalDeadline(saved.paidAt)
          ? `O prazo para desistir desta compra terminou em ${br(withdrawalDeadline(saved.paidAt))}.`
          : 'Não dá para desistir desta cobrança pela tela. Fale com o CampoPet: os contatos estão em Meu Plano & Uso.',
      );
    }
    const withdrawal = { requestedAt: new Date().toISOString(), uid: params.uid, name: params.name.slice(0, 120) };
    tx.update(invoiceRef, { withdrawal, isUndone: true, updatedAt: FieldValue.serverTimestamp() });
    // O fim do plano anual já pode ter tirado este período: tirar de novo cortaria o mês que continua pago.
    if (sub && !saved.isUndone) undoWithdrawnInvoice(tx, saved, sub, stores);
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
    return { ...saved, withdrawal, isUndone: true };
  });
  invalidateOrganizationEntitlementCache(organizationId);
  return { isRefunded: await refundInvoice(invoice, params.correlationId) };
}

/** Devolve o que resta do pagamento. Uma chave por tentativa: a recusa por falta de saldo ficaria presa à chave antiga. */
async function refundWhole(paymentId: string, correlationId: string): Promise<void> {
  // Sem perigo de devolver duas vezes: depois da primeira, não resta valor no pagamento.
  await refundPayment({ paymentId, key: `total-${paymentId}-${Date.now()}`, correlationId });
}

/** Devolve tudo o que quitou a fatura e aplica o resultado. Pode ser repetido: o que já voltou não volta de novo. */
export async function refundInvoice(invoice: BillingInvoice, correlationId: string): Promise<boolean> {
  const isOver = (status: BillingInvoice['status'] | undefined) => status === 'refunded' || status === 'charged_back';
  if (isOver(invoice.status)) return true;
  const payments = invoice.paidBy || (invoice.mpPaymentId ? [invoice.mpPaymentId] : []);
  try {
    // O cartão primeiro: a recorrência desta compra termina, e a do plano deixa de cobrar o adicional devolvido.
    await syncRecurrences(invoice.organizationId, correlationId);
    if (isLivePreapproval(invoice.mpPreapprovalId)) await cancelRecurrence(invoice.mpPreapprovalId, correlationId);
    for (const paymentId of payments) {
      // Com a contestação aberta no cartão, devolver agora poderia pagar duas vezes.
      if (await readOpenIssue(issueRef('dispute', paymentId).id)) return false;
      // Na compra dividida em dois pagamentos, um pode ter voltado e o outro não: só se pede o que falta.
      const { paidBrl, returnedBrl } = await readPaidAndReturned(paymentId, correlationId);
      const isBack = toCents(returnedBrl) >= toCents(paidBrl);
      const failure = isBack ? null : await refundWhole(paymentId, correlationId).then(() => null, (err: unknown) => err);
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
  return isOver(now?.status);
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
  if (issue.kind === 'annual_end') await refundUnusedMonths(issue, correlationId);
  else {
    await refundWhole(issue.chargeId, correlationId);
    await processSaasWebhook({ eventType: 'payment', resourceId: issue.chargeId, correlationId });
  }
  await closeIssue(issue.id);
}

/** Reparte a devolução entre os pagamentos da compra: quem dividiu em dois meios recebe conforme o que resta em cada um. */
async function splitRefund(issue: BillingIssue, correlationId: string): Promise<NonNullable<BillingIssue['refundParts']>> {
  const invoice = (await orgDoc(String(issue.organizationId), `invoices/${issue.invoiceId}`).get()).data() as BillingInvoice | undefined;
  const parts: NonNullable<BillingIssue['refundParts']> = [];
  let left = toCents(Number(issue.amountBrl || 0));
  for (const paymentId of invoice?.paidBy || [String(issue.chargeId)]) {
    const { paidBrl, returnedBrl } = await readPaidAndReturned(paymentId, correlationId);
    const cents = Math.min(left, toCents(paidBrl - returnedBrl));
    if (cents <= 0) continue;
    parts.push({ paymentId, amountBrl: cents / 100, returnedBefore: returnedBrl });
    left -= cents;
  }
  if (left > 0 || parts.length === 0) {
    throw new PaymentError(
      409,
      'REFUND_ABOVE_BALANCE',
      'O pagamento não tem mais todo o valor a devolver. Confira no painel do Mercado Pago quanto já voltou para o cliente.',
    );
  }
  return parts;
}

/** Devolve os meses não usados do plano anual. Pode ser repetido: a divisão fica gravada, e o que já voltou não volta de novo. */
async function refundUnusedMonths(issue: BillingIssue, correlationId: string): Promise<void> {
  const ref = adminDb.doc(`billingIssues/${issue.id}`);
  const split = issue.refundParts || (await splitRefund(issue, correlationId));
  const parts = await adminDb.runTransaction(async (tx) => {
    const saved = ((await tx.get(ref)).data() as BillingIssue | undefined)?.refundParts;
    if (!saved) tx.update(ref, { refundParts: split });
    return saved || split;
  });
  for (const { paymentId, amountBrl, returnedBefore } of parts) {
    if (await readOpenIssue(issueRef('dispute', paymentId).id)) {
      throw new PaymentError(409, 'PAYMENT_IN_DISPUTE', 'O cliente contestou este pagamento no cartão. Espere a decisão do banco antes de devolver.');
    }
    const { returnedBrl } = await readPaidAndReturned(paymentId, correlationId);
    if (toCents(returnedBrl) < toCents(returnedBefore + amountBrl)) {
      const refused = issue.refusedRefunds || 0;
      try {
        await refundPayment({ paymentId, amountBrl, key: `${issue.id}-${paymentId}-${refused}`, correlationId });
      } catch (err) {
        // Recusado, a próxima tentativa usa outra chave, ou receberia a resposta antiga. Sem resposta, a chave é a mesma:
        // o Mercado Pago pode ter devolvido, e uma chave nova devolveria outra vez.
        if (err instanceof MercadoPagoError && err.refused) await ref.update({ refusedRefunds: refused + 1 });
        throw err;
      }
    }
    await processSaasWebhook({ eventType: 'payment', resourceId: paymentId, correlationId });
  }
}

async function readSubscription(organizationId: string): Promise<OrganizationSubscription> {
  const sub = (await orgDoc(organizationId, 'subscriptions/current').get()).data() as OrganizationSubscription | undefined;
  if (!sub) throw new PaymentError(404, 'SUBSCRIPTION_NOT_FOUND', 'Assinatura não encontrada.');
  return sub;
}

/** Para a cobrança automática no cartão. O período já pago continua valendo até o fim. */
export async function stopAutomaticCharge(organizationId: string, correlationId: string): Promise<void> {
  const { mpPreapprovalId, ...sub } = await readSubscription(organizationId);
  if (!mpPreapprovalId || !hasActiveRecurrence({ ...sub, mpPreapprovalId })) {
    throw new PaymentError(409, 'NO_AUTOMATIC_CHARGE', 'Não há cobrança automática ativa nesta assinatura.');
  }
  await cancelRecurrence(mpPreapprovalId, correlationId);
  await processSaasWebhook({ eventType: 'subscription_preapproval', resourceId: mpPreapprovalId, correlationId });
  // A recorrência que o Mercado Pago já apagou não tem aviso para processar: a situação é gravada aqui.
  const ref = orgDoc(organizationId, 'subscriptions/current');
  await adminDb.runTransaction(async (tx) => {
    const now = (await tx.get(ref)).data() as OrganizationSubscription | undefined;
    if (now?.mpPreapprovalId === mpPreapprovalId && !now.recurrenceStatus) {
      tx.update(ref, { recurrenceStatus: 'cancelled', updatedAt: FieldValue.serverTimestamp() });
    }
  });
  invalidateOrganizationEntitlementCache(organizationId);
}

interface AnnualEnd {
  endRequest: NonNullable<OrganizationSubscription['endRequest']>;
  refunds: Array<{ invoice: BillingInvoice; months: number; amountBrl: number }>;
}

/**
 * Conta do fim antecipado: os meses inteiros que faltam, da fatura mais nova para a mais antiga. Quem renovou adiantado
 * recebe das duas. O adicional comprado no meio do período tem cobrança própria e volta na mesma proporção.
 */
function computeAnnualEnd(sub: OrganizationSubscription, purchases: BillingInvoice[]): AnnualEnd {
  const plans = purchases.filter((i) => i.kind !== 'addon');
  if (sub.status !== 'active' || sub.billingCycle !== 'annual' || plans.length === 0) {
    throw new PaymentError(409, 'NOT_ANNUAL', 'Só o plano anual pago tem devolução de meses não usados.');
  }
  const months = unusedWholeMonths(isoToday(), addDaysIso(sub.currentPeriodEnd, -daysWithoutCharge(sub)));
  if (months < 1) {
    throw new PaymentError(409, 'NO_WHOLE_MONTH', `Falta menos de um mês inteiro. O plano vale até ${br(sub.currentPeriodEnd)}.`);
  }
  const accessUntil = addMonthsIso(sub.currentPeriodEnd, -months);
  const refunds: AnnualEnd['refunds'] = [];
  const add = (invoice: BillingInvoice, count: number, monthlyBrl: number) => {
    const amountBrl = Math.min(toCents(invoice.amountBrl) - returnedCents(invoice), toCents(monthlyBrl * count)) / 100;
    if (count > 0 && amountBrl > 0) refunds.push({ invoice, months: count, amountBrl });
  };

  let left = months;
  for (const invoice of plans) {
    const count = Math.min(12, left);
    left -= count;
    // O adicional desligado já virou dias a mais do plano: devolver também o dinheiro daria as duas coisas.
    const convertedBrl = boughtAddons(invoice).reduce((sum, { unitBrl, converted }) => sum + unitBrl * converted, 0);
    add(invoice, count, invoice.amountBrl / 12 - convertedBrl);
  }

  for (const invoice of purchases) {
    if (invoice.kind !== 'addon' || isConvertedAddon(invoice)) continue;
    // A cobrança foi proporcional aos dias que faltavam: o valor diz quantos meses de 30 dias ela cobriu.
    const monthlyBrl = boughtAddons(invoice).reduce((sum, { unitBrl, qty }) => sum + unitBrl * qty, 0);
    const usedMonths = daysBetweenIso(String(invoice.paidAt), accessUntil) / 30;
    add(invoice, Math.min(months, Math.floor(invoice.amountBrl / monthlyBrl - usedMonths + 0.2)), monthlyBrl);
  }
  return {
    endRequest: {
      requestedAt: new Date().toISOString(),
      accessUntil,
      monthsToRefund: months,
      amountBrl: refunds.reduce((sum, r) => sum + toCents(r.amountBrl), 0) / 100,
    },
    refunds,
  };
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
  const subRef = orgDoc(organizationId, 'subscriptions/current');
  const recent = recentInvoices(organizationId);

  const asked = await readSubscription(organizationId);
  if (asked.endRequest) return asked.endRequest;
  const preview = computeAnnualEnd(asked, currentPurchases(asked, await recent.get()));
  if (isPreview) return preview.endRequest;
  if (hasActiveRecurrence(asked)) await stopAutomaticCharge(organizationId, correlationId);

  // A conta é refeita aqui dentro: um pagamento confirmado enquanto o cartão era cancelado mudaria o vencimento.
  const endRequest = await adminDb.runTransaction(async (tx) => {
    const [subSnap, found] = await Promise.all([tx.get(subRef), tx.get(recent)]);
    const sub = subSnap.data() as OrganizationSubscription;
    if (sub.endRequest) return sub.endRequest;
    if (sub.chainId !== asked.chainId || sub.planId !== asked.planId) {
      throw new PaymentError(409, 'PLAN_CHANGED', 'O plano mudou enquanto você pedia o encerramento. Atualize a tela e confira antes de pedir de novo.');
    }
    const result = computeAnnualEnd(sub, currentPurchases(sub, found));
    tx.update(subRef, {
      endRequest: result.endRequest,
      currentPeriodEnd: result.endRequest.accessUntil,
      updatedAt: FieldValue.serverTimestamp(),
    });
    for (const { invoice, months, amountBrl } of result.refunds) {
      const item = invoice.kind === 'addon' ? 'Adicional do plano anual encerrado' : 'Plano anual encerrado';
      tx.set(
        issueRef('annual_end', invoice.id),
        issueRecord({
          kind: 'annual_end',
          organizationId,
          invoiceId: invoice.id,
          chargeId: invoice.paidBy?.[0] || invoice.mpPaymentId,
          amountBrl,
          detail: `${item} a pedido em ${br(isoToday())}: devolver ${monthsLabel(months)} em até 10 dias.`,
        }),
      );
      // Devolvida inteira, contando o que já voltou antes, a fatura tiraria o período outra vez quando o Mercado Pago confirmasse.
      if (toCents(amountBrl) + returnedCents(invoice) >= toCents(invoice.amountBrl)) {
        tx.update(orgDoc(organizationId, `invoices/${invoice.id}`), { isUndone: true });
      }
    }
    return result.endRequest;
  });
  invalidateOrganizationEntitlementCache(organizationId);
  return endRequest;
}
