/** Cobranças do plano: contratação, troca de plano e adicionais. O pagamento confirmado é aplicado em `saasSettlement.ts`. */
import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { changeAddonUnits, paymentMethodFor, priceAddons, quotePlan, sanitizeAddons, type PlanSelection } from '../src/lib/contracting.ts';
import { getDaysUntilPeriodEnd, getSubscriptionPeriodState } from '../src/lib/entitlements.ts';
import { ADDON_CATALOG, PLAN_CATALOG } from '../src/lib/plans.ts';
import type { AddonDefinition, AddonId, BillingInvoice, OrganizationSubscription, StoreTenant } from '../src/types/domain.ts';
import { isoToday, unusedWholeMonths } from './brDates.ts';
import { invalidateOrganizationEntitlementCache } from './entitlementGuard.ts';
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
import { currentPurchases, isSimulatedInvoice, recentInvoices, withoutAddonUnit } from './paidPurchases.ts';
import { PaymentError } from './paymentAdapters.ts';
import { refundInvoice, REFUND_RETRY_MS } from './planCancellation.ts';
import {
  closeCharge,
  closeContract,
  closeLatePayments,
  findUnpaidContracts,
  periodBought,
  hasActiveRecurrence,
  isEarlyRenewal,
  processSaasWebhook,
  settleInvoice,
  syncRecurrences,
  syncRecurringAmount,
  writeCanceledInvoice,
} from './saasSettlement.ts';
import { stripUndefined } from './stripUndefined.ts';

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
  payerEmail: string;
  contractId?: string;
  /** Página do sistema que recebe o comprador depois do pagamento. */
  returnUrl: string;
  simulated: boolean;
  correlationId: string;
}): Promise<BillingInvoice> {
  const { organizationId, selection, simulated } = params;
  const paymentMethod = paymentMethodFor(selection.billingCycle);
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
        title: `CampoPet · ${line.label} (1 mês)`,
        amountBrl: line.amountBrl,
      })),
      maxInstallments: 1,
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

  await askMercadoPago(invoice, correlationId);
}

/** Lê no Mercado Pago os pagamentos da fatura e a situação da cobrança automática dela. */
async function askMercadoPago(invoice: BillingInvoice, correlationId: string): Promise<void> {
  // Cobranças criadas antes do Checkout Pro levam a empresa e a fatura na própria referência.
  const reference = invoice.reference || (invoice.mpPreapprovalId ? `${invoice.organizationId}::${invoice.id}` : '');
  // O aprovado primeiro. Os outros, do mais antigo para o mais novo: a recusa de ontem não aparece no lugar da situação de hoje.
  const found = reference ? (await findPayments(reference, correlationId)).slice(0, 5).reverse() : [];
  const isApproved = (payment: { status: string }) => payment.status === 'approved';
  for (const payment of [...found.filter(isApproved), ...found.filter((p) => !isApproved(p))]) {
    await processSaasWebhook({ eventType: 'payment', resourceId: payment.id, correlationId });
  }
  if (invoice.mpPreapprovalId) {
    await processSaasWebhook({ eventType: 'subscription_preapproval', resourceId: invoice.mpPreapprovalId, correlationId });
  }
}

const DAY_MS = 86_400_000;

/**
 * Renovação automática: no dia seguinte ao da cobrança, procura o pagamento cujo aviso se perdeu, e repete uma vez por dia
 * até ele aparecer ou a cobrança automática parar. Devolve `false` quando não há mais o que esperar.
 */
async function checkAutomaticRenewal(invoice: BillingInvoice, correlationId: string): Promise<boolean> {
  const isWaiting = async () => {
    const sub = (await adminDb.doc(`organizations/${invoice.organizationId}/subscriptions/current`).get()).data() as
      | OrganizationSubscription
      | undefined;
    return sub?.status === 'active' && sub.mpPreapprovalId === invoice.mpPreapprovalId && hasActiveRecurrence(sub);
  };
  if (!(await isWaiting())) return false;
  await askMercadoPago(invoice, correlationId);
  return isWaiting();
}

/** Até quando a fatura em aberto espera: o prazo do link ou, com o cartão autorizado, as novas tentativas de cobrança. */
function waitsUntil(invoice: BillingInvoice, closesAt: number): number {
  const isLinkOnly = Boolean(invoice.mpPreapprovalId) && !invoice.cardAuthorizedAt && !invoice.chainId;
  return isLinkOnly && invoice.checkoutExpiresAt ? Date.parse(invoice.checkoutExpiresAt) : closesAt;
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
    const { organizationId, hasRefundPending, ...saved } = doc.data() as { organizationId: string; closesAt: number; hasRefundPending?: boolean };
    const ref = invoiceRef(organizationId, doc.id);
    const read = async () => ({ ...((await ref.get()).data() as BillingInvoice), id: doc.id });
    // Marca a próxima antes de consultar: se o Mercado Pago falhar, esta fatura não segura as outras.
    const nextCheckAt = now + (hasRefundPending ? REFUND_RETRY_MS : LOOKUP_EVERY_MS);
    await doc.ref.update({ nextCheckAt });
    try {
      if (hasRefundPending) {
        if (!(await refundInvoice(await read(), correlationId)) && now < saved.closesAt) continue;
      } else {
        await refreshPendingInvoice(await read(), correlationId);
        const invoice = await read();
        // A autorização do cartão, achada agora, muda o prazo.
        const closesAt = Number((await doc.ref.get()).data()?.closesAt ?? saved.closesAt);
        if (invoice.status === 'pending' && now < waitsUntil(invoice, closesAt)) continue;
        if (invoice.status === 'pending' && !invoice.chainId) {
          // O pedido encerrado marca a própria conferência, para daqui a pouco.
          await cancelPendingInvoice(invoice, 'expired', correlationId);
          continue;
        }
        if (invoice.status === 'canceled' || invoice.status === 'refund_required') await closeLatePayments(invoice, correlationId);
        if (invoice.status === 'paid' && (await checkAutomaticRenewal(invoice, correlationId))) {
          await adminDb.runTransaction(async (tx) => {
            // A renovação achada agora já marcou a conferência do próximo ano.
            if ((await tx.get(doc.ref)).data()?.nextCheckAt === nextCheckAt) tx.update(doc.ref, { nextCheckAt: now + DAY_MS });
          });
          continue;
        }
      }
      await syncRecurrences(organizationId, correlationId);
      await adminDb.runTransaction(async (tx) => {
        // A desistência ou o cancelamento pedido durante a consulta marcou a própria conferência: essa fica.
        if ((await tx.get(doc.ref)).data()?.nextCheckAt !== nextCheckAt) return;
        tx.update(doc.ref, { nextCheckAt: FieldValue.delete(), hasRefundPending: FieldValue.delete() });
      });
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
  // Assinatura antiga no cartão, sem vencimento exigido, pode ter a data parada: cobra um mês e o cartão segue com o novo valor.
  const recurring = hasActiveRecurrence(subscription);
  if (subscription.status !== 'active' || !(recurring || subscription.expirationEnforced === true)) return 0;
  const days = getDaysUntilPeriodEnd(subscription) + 1;
  return recurring && days < 1 ? 30 : Math.max(0, days);
}

/** Desliga uma unidade do adicional. Vale na hora. */
async function turnOffAddon(
  organizationId: string,
  asked: OrganizationSubscription,
  id: AddonId,
  correlationId: string,
): Promise<OrganizationSubscription> {
  const subRef = adminDb.doc(`organizations/${organizationId}/subscriptions/current`);
  const recent = recentInvoices(organizationId);
  const planned = withoutAddonUnit(asked, currentPurchases(asked, await recent.get()), id).subscription;
  // O valor do cartão muda antes: se o Mercado Pago falhar, a loja não perde o adicional pagando o preço cheio.
  await syncRecurringAmount(planned, correlationId);
  const updated = await adminDb.runTransaction(async (tx) => {
    const [subSnap, found] = await Promise.all([tx.get(subRef), tx.get(recent)]);
    const now = subSnap.data() as OrganizationSubscription;
    // Dois toques no botão pedem a mesma unidade: o segundo não tira outra.
    const { subscription, converted } =
      now.addons?.[id] === asked.addons?.[id]
        ? withoutAddonUnit(now, currentPurchases(now, found), id)
        : { subscription: now, converted: [] };
    const { addons, addonsBrl, monthlyRecurringBrl, currentPeriodEnd, addonDays } = subscription;
    tx.update(
      subRef,
      stripUndefined({
        addons,
        addonsBrl,
        monthlyRecurringBrl,
        currentPeriodEnd,
        addonDays,
        // Outra mudança entrou no meio: o valor enviado ao cartão não vale mais.
        recurringAmountPending: monthlyRecurringBrl === planned.monthlyRecurringBrl ? undefined : true,
        updatedAt: FieldValue.serverTimestamp(),
      }),
    );
    for (const { id: invoiceId, convertedAddons } of converted) tx.update(invoiceRef(organizationId, invoiceId), { convertedAddons });
    return subscription;
  });
  if (updated.monthlyRecurringBrl !== planned.monthlyRecurringBrl) await syncRecurrences(organizationId, correlationId);
  invalidateOrganizationEntitlementCache(organizationId);
  return updated;
}

/**
 * Renovar antes do vencimento com um módulo que a loja ainda não tem o liberaria de graça até o fim do período de agora.
 * Os dias que faltam se pagam na compra do módulo, e a renovação já sai com ele.
 */
export function assertNoNewAddonOnRenewal(subscription: OrganizationSubscription, selection: PlanSelection): void {
  if (!isEarlyRenewal(subscription, selection.planId, selection.billingCycle) || daysLeftInPaidPeriod(subscription) < 1) return;
  const added = Object.values(ADDON_CATALOG).filter((def) => Number(selection.addons[def.id] || 0) > unitsOf(subscription, def));
  if (added.length === 0) return;
  throw new PaymentError(
    409,
    'ADDON_BEFORE_RENEWAL',
    `Contrate antes ${added.map((def) => `"${def.name}"`).join(' e ')}, em Meu Plano & Uso: você paga só os dias que faltam. Depois renove, já com ${added.length > 1 ? 'eles' : 'ele'} no valor.`,
  );
}

interface AddonRequest {
  store: StoreTenant;
  subscription: OrganizationSubscription;
  addonId: unknown;
  correlationId: string;
}

function findAddon(addonId: unknown): AddonDefinition {
  const def = typeof addonId === 'string' && Object.hasOwn(ADDON_CATALOG, addonId) ? ADDON_CATALOG[addonId as AddonId] : undefined;
  if (!def) throw new PaymentError(400, 'INVALID_ADDON', 'Adicional ou quantidade inválida.');
  return def;
}

const unitsOf = (subscription: OrganizationSubscription, def: AddonDefinition) => Number(subscription.addons?.[def.id] || 0);
const maxUnits = (def: AddonDefinition) => (def.repeatable ? 20 : 1);

/** Desliga na hora: os dias já pagos do adicional viram dias a mais do plano. */
export async function removeAddon({ subscription, addonId, correlationId }: AddonRequest): Promise<OrganizationSubscription> {
  const def = findAddon(addonId);
  return unitsOf(subscription, def) === 0 ? subscription : turnOffAddon(subscription.organizationId, subscription, def.id, correlationId);
}

/** Na demonstração, o adicional liga sem cobrança. */
export async function addDemoAddon({ subscription, addonId }: AddonRequest): Promise<OrganizationSubscription> {
  const def = findAddon(addonId);
  if (unitsOf(subscription, def) >= maxUnits(def)) return subscription;
  const change = changeAddonUnits(subscription, def.id, 1, def.monthlyPriceBrl);
  await adminDb
    .doc(`organizations/${subscription.organizationId}/subscriptions/current`)
    .update({ ...change, updatedAt: FieldValue.serverTimestamp() });
  invalidateOrganizationEntitlementCache(subscription.organizationId);
  return { ...subscription, ...change };
}

export interface AddonOrder {
  def: AddonDefinition;
  /** Só os dias que faltam do período já pago. */
  amountBrl: number;
  daysLeft: number;
}

/** Confere se o adicional cabe no plano e faz a conta dos dias que faltam. Nada é cobrado aqui. */
export function priceAddonOrder({ subscription, addonId }: AddonRequest): AddonOrder {
  const def = findAddon(addonId);
  if (!def.eligiblePlans.includes(subscription.effectivePlanId || subscription.planId)) {
    throw new PaymentError(409, 'ADDON_ALREADY_INCLUDED', 'O plano atual já inclui este módulo.');
  }
  if (unitsOf(subscription, def) >= maxUnits(def)) {
    throw new PaymentError(409, 'ADDON_LIMIT_REACHED', 'Este módulo já está no limite da assinatura.');
  }
  // Com a renovação em aberto, o cartão ainda pode ser cobrado pelo valor antigo e renovar o período com o adicional de graça.
  const isRenewalDeclined = hasActiveRecurrence(subscription) && Boolean(subscription.renewalDeclinedAt);
  if (isRenewalDeclined || getSubscriptionPeriodState(subscription) !== 'current') {
    throw new PaymentError(
      409,
      'ADDON_PLAN_UNPAID',
      'A renovação do plano ainda não foi paga. Pague o plano primeiro, em Meu Plano & Uso, e depois contrate o módulo.',
    );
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
  // Mês de 31 dias, contado por 30, passaria do preço do mês inteiro.
  const months = Math.min(daysLeft / 30, unusedWholeMonths(isoToday(), subscription.currentPeriodEnd) + 1);
  return { def, daysLeft, amountBrl: Math.max(1, Math.round(def.monthlyPriceBrl * months * 100) / 100) };
}

/** Gera o Pix do adicional, que só é liberado depois do pagamento. `writeProof` grava o aceite junto com a fatura. */
export async function chargeAddon(params: {
  order: AddonOrder;
  store: StoreTenant;
  subscription: OrganizationSubscription;
  payerEmail: string;
  correlationId: string;
  writeProof: (batch: FirebaseFirestore.WriteBatch, invoice: BillingInvoice) => void;
}): Promise<{ invoice: BillingInvoice; checkoutMode: CheckoutMode }> {
  const { order, subscription, correlationId } = params;
  const { def, amountBrl, daysLeft } = order;
  const { simulated } = assertBillingConfigured(params.store);
  const invoiceId = newInvoiceId();
  const description = `CampoPet · ${def.name} (proporcional a ${daysLeft} ${daysLeft === 1 ? 'dia' : 'dias'})`;
  const charge = simulated
    ? { mpPaymentId: `mp_sim_${invoiceId}`, qrCode: `DEMONSTRACAO-SEM-VALOR-${invoiceId}` }
    : await createPixCharge({ amountBrl, description, payerEmail: params.payerEmail, invoiceId, correlationId });
  const invoice: BillingInvoice = {
    id: invoiceId,
    organizationId: subscription.organizationId,
    kind: 'addon',
    planId: subscription.planId,
    billingCycle: subscription.billingCycle,
    description,
    amountBrl,
    addons: { [def.id]: 1 },
    addonsBrl: { [def.id]: def.monthlyPriceBrl },
    status: 'pending',
    paymentMethod: 'pix',
    contractId: subscription.contractId,
    addonFor: periodBought(subscription),
    hasAcceptance: true,
    reference: invoiceId,
    ...charge,
    issuedAt: isoToday(),
  };
  const batch = adminDb.batch();
  writeInvoice(batch, invoice);
  params.writeProof(batch, invoice);
  await batch.commit();
  return { invoice, checkoutMode: simulated ? 'sandbox_simulation' : 'mercadopago_live' };
}

/** Adicionais que o plano escolhido aceita: os pedidos agora ou, sem pedido, os que a loja já tem. */
export function addonsForPlan(planId: PlanSelection['planId'], requested: unknown, current: PlanSelection['addons']) {
  return sanitizeAddons(requested ?? current, planId);
}
