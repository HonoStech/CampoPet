/** Cobranças do plano: contratação, troca de plano e adicionais. O pagamento confirmado é aplicado em `saasSettlement.ts`. */
import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { changeAddonUnits, contractedAddonPrices, priceAddons, quotePlan, sanitizeAddons, type PlanSelection } from '../src/lib/contracting.ts';
import { getDaysUntilPeriodEnd } from '../src/lib/entitlements.ts';
import { ADDON_CATALOG, PLAN_CATALOG } from '../src/lib/plans.ts';
import type { AddonId, BillingInvoice, OrganizationSubscription, StoreTenant } from '../src/types/domain.ts';
import { addDaysIso, isoToday, unusedWholeMonths } from './brDates.ts';
import { ensureOrganizationStateForStore, invalidateOrganizationEntitlementCache } from './entitlementGuard.ts';
import { adminDb } from './firebaseAdmin.ts';
import { logStructured } from './logger.ts';
import {
  CHECKOUT_DUE_DAYS,
  createCardRecurrence,
  createCheckoutPreference,
  createPixCharge,
  findPayments,
  getMpSaasConfig,
} from './mercadoPagoSaas.ts';
import { PaymentError } from './paymentAdapters.ts';
import { refundInvoice, REFUND_RETRY_MS } from './planCancellation.ts';
import {
  closeCharge,
  closeContract,
  closeLatePayments,
  findUnpaidContracts,
  hasActiveRecurrence,
  isSimulatedInvoice,
  processSaasWebhook,
  settleInvoice,
  syncRecurrences,
  syncRecurringAmount,
  writeCanceledInvoice,
} from './saasSettlement.ts';

export type CheckoutMode = 'mercadopago_live' | 'sandbox_simulation';

/** Simulação de cobrança: só na loja de demonstração ou com liberação explícita do ambiente. */
export function isBillingSimulationAllowed(store: { isDemo?: boolean } | null | undefined): boolean {
  return store?.isDemo === true || process.env.BILLING_SANDBOX_ENABLED === 'true';
}

/** `store` fica de fora na contratação de uma loja que ainda não existe. */
export function assertBillingConfigured(store?: Pick<StoreTenant, 'isDemo'>): { simulated: boolean } {
  const { accessToken } = getMpSaasConfig();
  const simulated = store?.isDemo === true || (!accessToken && isBillingSimulationAllowed(store));
  if (!simulated && !accessToken) {
    throw new PaymentError(
      503,
      'BILLING_NOT_CONFIGURED',
      'A contratação on-line está indisponível no momento. Fale com o suporte CampoPet para ativar o plano.',
    );
  }
  return { simulated };
}

export const newInvoiceId = () => `inv_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;

const invoiceRef = (organizationId: string, invoiceId: string) =>
  adminDb.doc(`organizations/${organizationId}/invoices/${invoiceId}`);

/** De quanto em quanto tempo o servidor procura o pagamento de uma fatura em aberto. */
const LOOKUP_EVERY_MS = 10 * 60_000;

type Writer = Pick<FirebaseFirestore.Transaction | FirebaseFirestore.WriteBatch, 'set'>;

/**
 * Grava a fatura e o índice que leva da referência do Mercado Pago até ela.
 * O índice também é a fila de conferência: enquanto tem `nextCheckAt`, o servidor procura o pagamento.
 */
export function writeInvoice(writer: Writer, invoice: BillingInvoice): void {
  const now = Date.now();
  (writer as FirebaseFirestore.WriteBatch).set(invoiceRef(invoice.organizationId, invoice.id), {
    ...Object.fromEntries(Object.entries(invoice).filter(([, v]) => v !== undefined)),
    createdAt: FieldValue.serverTimestamp(),
  });
  (writer as FirebaseFirestore.WriteBatch).set(adminDb.doc(`billingCharges/${invoice.id}`), {
    organizationId: invoice.organizationId,
    createdAt: FieldValue.serverTimestamp(),
    ...(isSimulatedInvoice(invoice)
      ? {}
      : {
          nextCheckAt: now + LOOKUP_EVERY_MS,
          // Pix e boleto compensam até 3 dias úteis depois do vencimento.
          closesAt: now + (CHECKOUT_DUE_DAYS + 5) * 86_400_000,
        }),
  });
}

/**
 * Gera a cobrança de um plano no Mercado Pago. Quem chama grava a fatura antes de entregar o link:
 * um link pago sem fatura gravada não ativaria nada.
 */
export async function createPlanCharge(params: {
  organizationId: string;
  selection: PlanSelection;
  paymentMethod: 'checkout_pro' | 'cartao_recorrente';
  payerEmail: string;
  contractId?: string;
  /** Página do sistema que recebe o comprador depois do pagamento. */
  returnUrl: string;
  simulated: boolean;
  correlationId: string;
}): Promise<BillingInvoice> {
  const { organizationId, selection, paymentMethod, simulated } = params;
  const quote = quotePlan(selection);
  const isAnnual = selection.billingCycle === 'annual';
  const invoiceId = newInvoiceId();
  const description = `CampoPet · Plano ${PLAN_CATALOG[selection.planId].name} (${isAnnual ? 'anual' : 'mensal'})`;
  const charge = {
    payerEmail: params.payerEmail,
    invoiceId,
    returnUrl: params.returnUrl,
    correlationId: params.correlationId,
  };

  let provider: Partial<BillingInvoice>;
  if (simulated) {
    provider = paymentMethod === 'cartao_recorrente' ? { mpPreapprovalId: `pre_sim_${invoiceId}` } : { mpPaymentId: `mp_sim_${invoiceId}` };
  } else if (paymentMethod === 'cartao_recorrente') {
    provider = await createCardRecurrence({ ...charge, amountBrl: quote.chargeBrl, description, months: quote.months });
  } else {
    provider = await createCheckoutPreference({
      ...charge,
      items: quote.lines.map((line, i) => ({
        id: i === 0 ? selection.planId : `adicional-${i}`,
        title: `CampoPet · ${line.label} (${isAnnual ? '12 meses' : '1 mês'})`,
        amountBrl: line.amountBrl,
      })),
      maxInstallments: isAnnual ? 12 : 1,
    });
  }

  return {
    id: invoiceId,
    organizationId,
    planId: selection.planId,
    billingCycle: selection.billingCycle,
    description,
    amountBrl: quote.chargeBrl,
    addons: selection.addons,
    addonsBrl: priceAddons(selection.addons),
    status: 'pending',
    paymentMethod,
    contractId: params.contractId,
    reference: invoiceId,
    ...provider,
    issuedAt: isoToday(),
  };
}

/** Ativa uma fatura simulada. Fatura real só é ativada pela confirmação do Mercado Pago. */
export async function confirmSimulatedInvoice(params: {
  organizationId: string;
  store?: Pick<StoreTenant, 'isDemo'>;
  invoiceId: string;
}): Promise<void> {
  const invoice = (await invoiceRef(params.organizationId, params.invoiceId).get()).data() as BillingInvoice | undefined;
  if (!invoice) throw new PaymentError(404, 'INVOICE_NOT_FOUND', 'Fatura não encontrada.');
  if (!isSimulatedInvoice(invoice) || !isBillingSimulationAllowed(params.store)) {
    throw new PaymentError(
      403,
      'LIVE_PAYMENT_REQUIRES_WEBHOOK',
      'Pagamentos reais são liberados somente pela confirmação do Mercado Pago.',
    );
  }
  if (invoice.status === 'paid') return;
  await settleInvoice({
    organizationId: params.organizationId,
    invoiceId: params.invoiceId,
    chargeIds: [invoice.mpPaymentId || `mp_sim_${params.invoiceId}`],
    paidBrl: invoice.amountBrl,
  });
}

const lastLookupMs = new Map<string, number>();

/**
 * Pergunta ao Mercado Pago sobre uma fatura em aberto, para o caso de o aviso automático não ter chegado.
 * A tela de acompanhamento chama isto várias vezes; a consulta sai no máximo a cada 10 segundos por fatura.
 */
export async function refreshPendingInvoice(invoice: BillingInvoice, correlationId: string): Promise<void> {
  if (invoice.status !== 'pending' || isSimulatedInvoice(invoice) || !getMpSaasConfig().accessToken) return;
  const now = Date.now();
  if (now - (lastLookupMs.get(invoice.id) || 0) < 10_000) return;
  if (lastLookupMs.size > 5000) lastLookupMs.clear();
  lastLookupMs.set(invoice.id, now);

  if (invoice.mpPreapprovalId && !invoice.chainId) {
    await processSaasWebhook({ eventType: 'subscription_preapproval', resourceId: invoice.mpPreapprovalId, correlationId });
  }
  if (!invoice.reference) return;
  for (const payment of (await findPayments(invoice.reference, correlationId)).slice(0, 5)) {
    await processSaasWebhook({ eventType: 'payment', resourceId: payment.id, correlationId });
  }
}

/** Confere as faturas em aberto da empresa, para quem volta do pagamento ver o plano liberado sem esperar o aviso. */
export async function refreshOpenInvoices(organizationId: string, correlationId: string): Promise<void> {
  const open = await adminDb.collection(`organizations/${organizationId}/invoices`).where('status', '==', 'pending').limit(5).get();
  for (const doc of open.docs) {
    // Sem resposta do Mercado Pago, a tela mostra o que está gravado e pergunta de novo depois.
    await refreshPendingInvoice({ ...(doc.data() as BillingInvoice), id: doc.id }, correlationId).catch(() => undefined);
  }
}

/**
 * Confere as faturas em aberto: acha o pagamento cujo aviso se perdeu, encerra o pedido que venceu sem pagamento e
 * insiste no que falhou no Mercado Pago (devolução, link encerrado, cartão). Roda no relógio do servidor, poucas por vez.
 */
export async function checkOpenCharges(correlationId: string, limit = 5): Promise<{ isFull: boolean }> {
  if (!getMpSaasConfig().accessToken) return { isFull: false };
  const now = Date.now();
  const due = await adminDb.collection('billingCharges').where('nextCheckAt', '<=', now).orderBy('nextCheckAt').limit(limit).get();
  for (const doc of due.docs) {
    const { organizationId, closesAt, hasRefundPending } = doc.data() as { organizationId: string; closesAt: number; hasRefundPending?: boolean };
    const ref = invoiceRef(organizationId, doc.id);
    const read = async () => ({ ...((await ref.get()).data() as BillingInvoice), id: doc.id });
    // Marca a próxima antes de consultar: se o Mercado Pago falhar, esta fatura não segura as outras.
    await doc.ref.update({ nextCheckAt: now + (hasRefundPending ? REFUND_RETRY_MS : LOOKUP_EVERY_MS) });
    try {
      if (hasRefundPending) {
        if (!(await refundInvoice(await read(), correlationId)) && now < closesAt) continue;
      } else {
        await refreshPendingInvoice(await read(), correlationId);
        const invoice = await read();
        if (invoice.status === 'pending' && now < closesAt) continue;
        if (invoice.status === 'pending' && !invoice.chainId) {
          // O pedido encerrado marca a própria conferência, para daqui a pouco.
          await cancelPendingInvoice(invoice, 'expired', correlationId);
          continue;
        }
        if (invoice.status === 'canceled') await closeLatePayments(invoice, correlationId);
      }
      await syncRecurrences(organizationId, correlationId);
      await doc.ref.update({ nextCheckAt: FieldValue.delete(), hasRefundPending: FieldValue.delete() });
    } catch (err) {
      logStructured('warn', 'saas_billing.lookup_failed', correlationId, {
        invoiceId: doc.id,
        errorMessage: err instanceof Error ? err.message : 'unknown',
      });
    }
  }
  return { isFull: due.size === limit };
}

/** Encerra uma fatura que não foi paga, com o contrato dela, e fecha a cobrança no Mercado Pago. */
export async function cancelPendingInvoice(
  invoice: BillingInvoice,
  closedReason: 'expired' | 'gave_up' | 'replaced',
  correlationId: string,
): Promise<boolean> {
  const ref = invoiceRef(invoice.organizationId, invoice.id);
  const wasCanceled = await adminDb.runTransaction(async (tx) => {
    const current = (await tx.get(ref)).data() as BillingInvoice | undefined;
    if (current?.status !== 'pending' || current.chainId) return false;
    const unpaid = await findUnpaidContracts(tx, [current]);
    writeCanceledInvoice(tx, { ...current, id: invoice.id, organizationId: invoice.organizationId });
    for (const contractId of unpaid) closeContract(tx, contractId, closedReason);
    return true;
  });
  if (wasCanceled) await closeCharge(invoice, correlationId);
  return wasCanceled;
}

/** Plano pago em curso: só ele aceita um adicional cobrado pelos dias que faltam. */
function daysLeftInPaidPeriod(subscription: OrganizationSubscription): number {
  // Com cartão ativo, o vencimento gravado pode estar parado: cobra um mês e o cartão segue com o novo valor.
  const recurring = hasActiveRecurrence(subscription);
  if (subscription.status !== 'active' || !(recurring || subscription.expirationEnforced === true)) return 0;
  const days = getDaysUntilPeriodEnd(subscription) + 1;
  return recurring && days < 1 ? 30 : Math.max(0, days);
}

/**
 * Liga ou desliga um adicional. Ligar gera uma cobrança Pix proporcional aos dias que faltam do período e só libera
 * depois do pagamento. Desligar vale na hora.
 */
export async function changeSubscriptionAddon(params: {
  storeId: string;
  store: StoreTenant;
  addonId: AddonId;
  delta: number; // +1 ou -1
  payerEmail: string;
  correlationId: string;
}): Promise<{
  subscription: OrganizationSubscription;
  invoice?: BillingInvoice;
  checkoutMode?: CheckoutMode;
}> {
  const def = Object.hasOwn(ADDON_CATALOG, params.addonId) ? ADDON_CATALOG[params.addonId] : undefined;
  if (!def || (params.delta !== 1 && params.delta !== -1)) {
    throw new PaymentError(400, 'INVALID_ADDON', 'Add-on ou quantidade inválida.');
  }
  const { organization, subscription } = await ensureOrganizationStateForStore(params.storeId, params.store);
  const currentQty = Number(subscription.addons?.[params.addonId] || 0);

  if (params.delta < 0 || params.store.isDemo) {
    if (params.delta < 0 ? currentQty === 0 : currentQty >= (def.repeatable ? 20 : 1)) return { subscription };
    // O módulo sai pelo preço que a loja contratou, e não pelo de hoje.
    const unitBrl = params.delta < 0 ? Number(contractedAddonPrices(subscription)[params.addonId] || 0) / currentQty : def.monthlyPriceBrl;
    const change = changeAddonUnits(subscription, params.addonId, params.delta, params.delta * unitBrl);
    // Os dias já pagos do módulo desligado viram dias a mais do plano.
    const isPaidPeriod = subscription.status === 'active' && subscription.expirationEnforced === true;
    const paidDays = params.delta < 0 && isPaidPeriod ? Math.max(0, getDaysUntilPeriodEnd(subscription)) : 0;
    const extraDays = Math.floor((paidDays * unitBrl) / change.monthlyRecurringBrl);
    const updated: OrganizationSubscription = {
      ...subscription,
      ...change,
      ...(extraDays > 0
        ? { currentPeriodEnd: addDaysIso(subscription.currentPeriodEnd, extraDays), addonDays: (subscription.addonDays || 0) + extraDays }
        : {}),
    };
    // O valor do cartão muda antes: se o Mercado Pago falhar, a loja não perde o adicional pagando o preço cheio.
    await syncRecurringAmount(updated, params.correlationId);
    await adminDb.doc(`organizations/${organization.id}/subscriptions/current`).update({
      ...change,
      currentPeriodEnd: updated.currentPeriodEnd,
      ...(updated.addonDays ? { addonDays: updated.addonDays } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    });
    invalidateOrganizationEntitlementCache(organization.id);
    return { subscription: updated };
  }

  if (!def.eligiblePlans.includes(subscription.effectivePlanId || subscription.planId)) {
    throw new PaymentError(409, 'ADDON_ALREADY_INCLUDED', 'O plano atual já inclui este módulo.');
  }
  if (currentQty >= (def.repeatable ? 20 : 1)) {
    throw new PaymentError(409, 'ADDON_LIMIT_REACHED', 'Este módulo já está no limite da assinatura.');
  }
  const daysLeft = daysLeftInPaidPeriod(subscription);
  if (daysLeft < 1) {
    // Sem período pago não há proporção a cobrar: o adicional entra na contratação do plano, com o termo.
    throw new PaymentError(
      409,
      'ADDON_NEEDS_PLAN',
      'Este módulo entra junto com o plano. Escolha o plano com o módulo incluído e siga para o pagamento.',
    );
  }

  const { simulated } = assertBillingConfigured(params.store);
  const invoiceId = newInvoiceId();
  // Mês de 31 dias, contado por 30, passaria do preço do mês inteiro.
  const months = Math.min(daysLeft / 30, unusedWholeMonths(isoToday(), subscription.currentPeriodEnd) + 1);
  const amountBrl = Math.max(1, Math.round(def.monthlyPriceBrl * months * 100) / 100);
  const description = `CampoPet · ${def.name} (proporcional a ${daysLeft} ${daysLeft === 1 ? 'dia' : 'dias'})`;
  const charge = simulated
    ? { mpPaymentId: `mp_sim_${invoiceId}`, qrCode: `DEMONSTRACAO-SEM-VALOR-${invoiceId}` }
    : await createPixCharge({
        amountBrl,
        description,
        payerEmail: params.payerEmail || organization.ownerEmail,
        invoiceId,
        correlationId: params.correlationId,
      });
  const invoice: BillingInvoice = {
    id: invoiceId,
    organizationId: organization.id,
    kind: 'addon',
    planId: subscription.planId,
    billingCycle: subscription.billingCycle,
    description,
    amountBrl,
    addons: { [params.addonId]: 1 },
    addonsBrl: { [params.addonId]: def.monthlyPriceBrl },
    status: 'pending',
    paymentMethod: 'pix',
    contractId: subscription.contractId,
    reference: invoiceId,
    ...charge,
    issuedAt: isoToday(),
  };
  const batch = adminDb.batch();
  writeInvoice(batch, invoice);
  await batch.commit();
  return { subscription, invoice, checkoutMode: simulated ? 'sandbox_simulation' : 'mercadopago_live' };
}

/** Adicionais que o plano escolhido aceita: os pedidos agora ou, sem pedido, os que a loja já tem. */
export function addonsForPlan(planId: PlanSelection['planId'], requested: unknown, current: PlanSelection['addons']) {
  return sanitizeAddons(requested ?? current, planId);
}
