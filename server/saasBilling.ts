import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import {
  calculateRecurringMonthlyBrl,
  computeEffectiveQuotas,
  getDaysUntilPeriodEnd,
} from '../src/lib/entitlements.ts';
import { ADDON_CATALOG, PLAN_CATALOG } from '../src/lib/plans.ts';
import type {
  AddonId,
  BillingCycle,
  BillingInvoice,
  OrganizationSubscription,
  PlanId,
  StoreTenant,
} from '../src/types/domain.ts';
import {
  ensureOrganizationStateForStore,
  invalidateOrganizationEntitlementCache,
} from './entitlementGuard.ts';
import { adminDb } from './firebaseAdmin.ts';
import { logStructured } from './logger.ts';
import { PaymentError, verifyMercadoPagoSignature } from './paymentAdapters.ts';

function getMpSaasConfig() {
  return {
    accessToken: (process.env.MERCADOPAGO_SAAS_ACCESS_TOKEN || '').trim(),
    webhookSecret: (process.env.MERCADOPAGO_WEBHOOK_SECRET || '').trim(),
    baseUrl: (process.env.MERCADOPAGO_BASE_URL || 'https://api.mercadopago.com')
      .replace(/\/+$/, '')
      .replace(/\/v1$/, ''),
    appUrl: (process.env.APP_URL || '').replace(/\/+$/, ''),
    timeoutMs: Math.max(2000, Number(process.env.MERCADOPAGO_TIMEOUT_MS || 9000)),
  };
}

function isoToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + days)).toISOString().slice(0, 10);
}

/** Soma meses mantendo o dia; 31/01 + 1 mês vira o último dia de fevereiro. */
function addMonthsIso(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, lastDay))).toISOString().slice(0, 10);
}

export function verifySaasMercadoPagoWebhookSignature(options: {
  xSignature: string | undefined;
  xRequestId: string | undefined;
  dataId: string;
  secret?: string;
}): boolean {
  const secret = (options.secret || getMpSaasConfig().webhookSecret || '').trim();
  // Sem segredo configurado, a confirmação depende só da consulta à API oficial.
  if (!secret) return true;
  return verifyMercadoPagoSignature({ ...options, secret });
}

/** Simulação de cobrança: só na loja de demonstração ou com liberação explícita do ambiente. */
export function isBillingSimulationAllowed(store: { isDemo?: boolean } | null | undefined): boolean {
  return store?.isDemo === true || process.env.BILLING_SANDBOX_ENABLED === 'true';
}

function isSimulatedInvoice(invoice: Pick<BillingInvoice, 'mpPaymentId' | 'mpPreapprovalId'>): boolean {
  return (
    String(invoice.mpPaymentId || '').startsWith('mp_sim_') ||
    String(invoice.mpPreapprovalId || '').startsWith('pre_sim_')
  );
}

export function sanitizeAddons(raw: unknown): Partial<Record<AddonId, number>> {
  const out: Partial<Record<AddonId, number>> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const def of Object.values(ADDON_CATALOG)) {
    const qty = Math.floor(Number((raw as Record<string, unknown>)[def.id]));
    if (Number.isFinite(qty) && qty > 0) out[def.id] = def.repeatable ? Math.min(20, qty) : 1;
  }
  return out;
}

async function requestMercadoPago<T>(
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  options: { body?: Record<string, unknown>; idempotencyKey?: string; correlationId: string },
): Promise<{ status: number; data: T }> {
  const cfg = getMpSaasConfig();
  let status = 0;
  try {
    const res = await fetch(`${cfg.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.accessToken}`,
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.idempotencyKey ? { 'X-Idempotency-Key': options.idempotencyKey } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    status = res.status;
    if (res.ok || res.status === 404) {
      return { status: res.status, data: (await res.json().catch(() => ({}))) as T };
    }
  } catch (err) {
    logStructured('warn', 'saas_billing.mp_unreachable', options.correlationId, {
      errorName: err instanceof Error ? err.name : 'unknown',
    });
  }
  logStructured('error', 'saas_billing.mp_error', options.correlationId, { status });
  throw new PaymentError(
    502,
    'BILLING_PROVIDER_ERROR',
    'O Mercado Pago não respondeu como esperado. Nenhuma cobrança foi gerada; tente de novo em alguns minutos.',
  );
}

/** Cancela no Mercado Pago as recorrências substituídas, para a loja não pagar por dois planos. */
export async function cancelSupersededPreapprovals(
  organizationId: string,
  preapprovalIds: string[],
  correlationId: string,
): Promise<void> {
  const subRef = adminDb.doc(`organizations/${organizationId}/subscriptions/current`);
  for (const id of preapprovalIds) {
    const { status, data } = await requestMercadoPago<{ status?: string }>(
      'PUT',
      `/preapproval/${encodeURIComponent(id)}`,
      { correlationId, body: { status: 'cancelled' } },
    );
    // 404: a recorrência não existe mais, então não há o que cancelar.
    if (status !== 404 && data.status !== 'cancelled') {
      logStructured('error', 'saas_billing.preapproval_not_cancelled', correlationId, {
        organizationId,
        preapprovalId: id,
        status: data.status,
      });
      throw new PaymentError(502, 'BILLING_PROVIDER_ERROR', 'O Mercado Pago não confirmou o cancelamento da recorrência anterior.');
    }
    await subRef.update({ preapprovalsToCancel: FieldValue.arrayRemove(id) });
    logStructured('info', 'saas_billing.preapproval_cancelled', correlationId, { organizationId, preapprovalId: id });
  }
}

/** Valor que o cartão recorrente deve cobrar por ciclo com o plano e os adicionais atuais. */
function recurringChargeBrl(subscription: Pick<OrganizationSubscription, 'billingCycle' | 'monthlyRecurringBrl'>): number {
  return subscription.billingCycle === 'annual'
    ? Math.round((subscription.monthlyRecurringBrl * 12 + Number.EPSILON) * 100) / 100
    : subscription.monthlyRecurringBrl;
}

function isLivePreapproval(id: string | undefined): id is string {
  return Boolean(id) && !String(id).startsWith('pre_sim_');
}

function hasActiveRecurrence(sub: OrganizationSubscription): boolean {
  return isLivePreapproval(sub.mpPreapprovalId) && !sub.recurrenceStatus;
}

async function syncRecurringAmount(subscription: OrganizationSubscription, correlationId: string): Promise<void> {
  if (!isLivePreapproval(subscription.mpPreapprovalId) || subscription.recurrenceStatus === 'cancelled') return;
  await requestMercadoPago('PUT', `/preapproval/${encodeURIComponent(subscription.mpPreapprovalId)}`, {
    correlationId,
    body: {
      auto_recurring: { transaction_amount: recurringChargeBrl(subscription), currency_id: 'BRL' },
    },
  });
}

async function createPixCharge(params: {
  amountBrl: number;
  description: string;
  externalReference: string;
  payerEmail: string;
  invoiceId: string;
  correlationId: string;
}): Promise<Pick<BillingInvoice, 'mpPaymentId' | 'qrCode' | 'qrCodeBase64'>> {
  const { appUrl } = getMpSaasConfig();
  const { data } = await requestMercadoPago<{
    id?: string | number;
    point_of_interaction?: { transaction_data?: { qr_code?: string; qr_code_base64?: string } };
  }>('POST', '/v1/payments', {
    correlationId: params.correlationId,
    idempotencyKey: params.invoiceId,
    body: {
      transaction_amount: params.amountBrl,
      description: params.description,
      payment_method_id: 'pix',
      external_reference: params.externalReference,
      ...(appUrl ? { notification_url: `${appUrl}/api/webhooks/mercadopago` } : {}),
      payer: { email: params.payerEmail },
    },
  });
  return {
    mpPaymentId: data.id ? String(data.id) : undefined,
    qrCode: data.point_of_interaction?.transaction_data?.qr_code,
    qrCodeBase64: data.point_of_interaction?.transaction_data?.qr_code_base64,
  };
}

async function saveInvoice(invoice: BillingInvoice): Promise<void> {
  await adminDb.doc(`organizations/${invoice.organizationId}/invoices/${invoice.id}`).set({
    ...Object.fromEntries(Object.entries(invoice).filter(([, v]) => v !== undefined)),
    createdAt: FieldValue.serverTimestamp(),
  });
}

function assertBillingConfigured(store: StoreTenant): { simulated: boolean } {
  const { accessToken } = getMpSaasConfig();
  const simulated = store.isDemo === true || (!accessToken && isBillingSimulationAllowed(store));
  if (!simulated && !accessToken) {
    throw new PaymentError(
      503,
      'BILLING_NOT_CONFIGURED',
      'A contratação on-line está indisponível no momento. Fale com o suporte CampoPet para ativar o plano.',
    );
  }
  return { simulated };
}

const newInvoiceId = () => `inv_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;

export async function createSaasCheckoutSession(params: {
  storeId: string;
  store: StoreTenant;
  targetPlanId: PlanId;
  billingCycle: BillingCycle;
  paymentMethod: 'pix' | 'cartao_recorrente';
  payerEmail: string;
  addons?: Partial<Record<AddonId, number>>;
  correlationId: string;
}): Promise<{
  invoice: BillingInvoice;
  subscription: OrganizationSubscription;
  checkoutMode: 'mercadopago_live' | 'sandbox_simulation';
}> {
  const { organization, subscription } = await ensureOrganizationStateForStore(params.storeId, params.store);
  const cfg = getMpSaasConfig();
  const { simulated } = assertBillingConfigured(params.store);

  // Adicional que o plano escolhido já inclui não é cobrado de novo.
  const mergedAddons = Object.fromEntries(
    Object.entries(sanitizeAddons(params.addons ?? subscription.addons)).filter(([id]) =>
      ADDON_CATALOG[id as AddonId].eligiblePlans.includes(params.targetPlanId),
    ),
  ) as Partial<Record<AddonId, number>>;
  const plan = PLAN_CATALOG[params.targetPlanId];
  const monthlyPrice = calculateRecurringMonthlyBrl(
    params.targetPlanId,
    params.billingCycle,
    mergedAddons,
  );
  const chargeAmount =
    params.billingCycle === 'annual'
      ? Math.round((monthlyPrice * 12 + Number.EPSILON) * 100) / 100
      : monthlyPrice;

  const invoiceId = newInvoiceId();
  const description = `CampoPet SaaS · Plano ${plan.name} (${params.billingCycle === 'annual' ? 'Anual' : 'Mensal'})`;

  let mpPaymentId: string | undefined;
  let mpPreapprovalId: string | undefined;
  let qrCode: string | undefined;
  let qrCodeBase64: string | undefined;
  let checkoutUrl: string | undefined;
  const externalReference = `${organization.id}::${invoiceId}::${params.targetPlanId}::${params.billingCycle}`;
  const payerEmail = params.payerEmail || organization.ownerEmail;

  if (simulated) {
    if (params.paymentMethod === 'pix') {
      mpPaymentId = `mp_sim_${invoiceId}`;
      qrCode = `DEMONSTRACAO-SEM-VALOR-${invoiceId}`;
    } else {
      mpPreapprovalId = `pre_sim_${invoiceId}`;
    }
  } else if (params.paymentMethod === 'pix') {
    ({ mpPaymentId, qrCode, qrCodeBase64 } = await createPixCharge({
      amountBrl: chargeAmount,
      description,
      externalReference,
      payerEmail,
      invoiceId,
      correlationId: params.correlationId,
    }));
  } else {
    const { data } = await requestMercadoPago<{ id?: string; init_point?: string }>('POST', '/preapproval', {
      correlationId: params.correlationId,
      idempotencyKey: invoiceId,
      body: {
        reason: description,
        external_reference: externalReference,
        payer_email: payerEmail,
        back_url: cfg.appUrl || 'https://campopet.com.br',
        auto_recurring: {
          frequency: params.billingCycle === 'annual' ? 12 : 1,
          frequency_type: 'months',
          transaction_amount: chargeAmount,
          currency_id: 'BRL',
        },
      },
    });
    mpPreapprovalId = data.id;
    checkoutUrl = data.init_point;
  }
  if (!simulated && !(mpPaymentId && qrCode) && !(mpPreapprovalId && checkoutUrl)) {
    throw new PaymentError(502, 'BILLING_PROVIDER_ERROR', 'O Mercado Pago respondeu sem os dados da cobrança. Tente de novo.');
  }

  const today = isoToday();
  const invoice: BillingInvoice = {
    id: invoiceId,
    organizationId: organization.id,
    planId: params.targetPlanId,
    billingCycle: params.billingCycle,
    description,
    amountBrl: chargeAmount,
    addons: mergedAddons,
    status: 'pending',
    paymentMethod: params.paymentMethod,
    mpPaymentId,
    mpPreapprovalId,
    qrCode,
    qrCodeBase64,
    checkoutUrl,
    issuedAt: today,
  };

  await saveInvoice(invoice);

  return { invoice, subscription, checkoutMode: simulated ? 'sandbox_simulation' : 'mercadopago_live' };
}

/** Ativa uma fatura simulada. Fatura real só é ativada pela confirmação do Mercado Pago. */
export async function confirmSimulatedInvoice(params: {
  storeId: string;
  store: StoreTenant;
  invoiceId: string;
}): Promise<OrganizationSubscription> {
  const { organization, subscription } = await ensureOrganizationStateForStore(params.storeId, params.store);
  const snap = await adminDb.doc(`organizations/${organization.id}/invoices/${params.invoiceId}`).get();
  if (!snap.exists) {
    throw new PaymentError(404, 'INVOICE_NOT_FOUND', 'Fatura não encontrada.');
  }
  const invoice = snap.data() as BillingInvoice;
  if (!isSimulatedInvoice(invoice) || !isBillingSimulationAllowed(params.store)) {
    throw new PaymentError(
      403,
      'LIVE_PAYMENT_REQUIRES_WEBHOOK',
      'Pagamentos reais são liberados somente pela confirmação do Mercado Pago.',
    );
  }
  if (invoice.status === 'paid') {
    await syncStoresWithSubscription(organization.id);
    return subscription;
  }
  if (invoice.kind === 'addon') return applyAddonInvoice(organization.id, params.invoiceId, `sim_${params.invoiceId}`);
  return activateOrganizationSubscription({
    organizationId: organization.id,
    targetPlanId: invoice.planId,
    billingCycle: invoice.billingCycle,
    addons: invoice.addons,
    invoiceId: params.invoiceId,
    mpPaymentId: invoice.mpPaymentId,
    mpPreapprovalId: invoice.mpPreapprovalId,
  });
}

interface MercadoPagoCharge {
  status?: string;
  external_reference?: string;
  transaction_amount?: number;
  auto_recurring?: { transaction_amount?: number };
  payment?: { id?: string | number; status?: string };
}

/**
 * Processa uma notificação do Mercado Pago sobre a assinatura.
 * O corpo recebido serve só como aviso: situação, valor e referência vêm da API oficial, e o plano vem da fatura.
 */
export async function processSaasWebhook(params: {
  eventType: string;
  resourceId: string;
  correlationId: string;
}): Promise<{ approved?: boolean; duplicate?: boolean; ignored?: boolean; reason?: string; organizationId?: string }> {
  if (!getMpSaasConfig().accessToken) return { ignored: true, reason: 'billing_not_configured' };

  const id = encodeURIComponent(params.resourceId);
  const isPreapproval = params.eventType.includes('preapproval');
  const path = params.eventType.includes('authorized_payment')
    ? `/authorized_payments/${id}`
    : isPreapproval
      ? `/preapproval/${id}`
      : `/v1/payments/${id}`;

  const eventDocId = `saas_${path}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  const eventRef = adminDb.doc(`billingWebhooks/${eventDocId}`);
  // Uma recorrência muda de situação com o mesmo identificador (autorizada, pausada, cancelada), então é sempre consultada.
  if (!isPreapproval && (await eventRef.get()).exists) return { duplicate: true };

  const { status, data } = await requestMercadoPago<MercadoPagoCharge>('GET', path, params);
  if (status === 404) return { ignored: true, reason: 'charge_not_found' };

  const chargeStatus = data.payment?.status || data.status;
  const [organizationId = '', invoiceId = ''] = String(data.external_reference || '').split('::');
  const validIds = [organizationId, invoiceId].every((v) => /^[a-zA-Z0-9_-]{1,128}$/.test(v));

  if (isPreapproval && validIds && (chargeStatus === 'cancelled' || chargeStatus === 'paused')) {
    return markRecurrenceStopped(organizationId, params.resourceId, chargeStatus);
  }
  // Só a aprovação encerra o evento: "pendente" e "aprovado" chegam com o mesmo identificador.
  if (chargeStatus !== 'approved' && !(isPreapproval && chargeStatus === 'authorized')) return { approved: false };

  const invoiceRef = adminDb.doc(`organizations/${organizationId || '_'}/invoices/${invoiceId || '_'}`);
  const snap = validIds ? await invoiceRef.get() : null;
  if (!snap?.exists) return { ignored: true, reason: 'invoice_not_found' };

  const invoice = snap.data() as BillingInvoice;
  const paid = Number(data.transaction_amount ?? data.auto_recurring?.transaction_amount);
  const subRef = adminDb.doc(`organizations/${organizationId}/subscriptions/current`);
  const before = (await subRef.get()).data() as OrganizationSubscription | undefined;
  // Retirar um adicional reduz o valor do cartão, então a renovação pode vir menor que a primeira fatura.
  const isRenewalCharge =
    invoice.status === 'paid' && Boolean(invoice.mpPreapprovalId) && before?.mpPreapprovalId === invoice.mpPreapprovalId;
  const expectedBrl =
    isRenewalCharge && before ? Math.min(invoice.amountBrl, recurringChargeBrl(before)) : invoice.amountBrl;
  if (!(paid + 0.009 >= expectedBrl)) {
    logStructured('warn', 'saas_webhook.amount_mismatch', params.correlationId, {
      organizationId,
      invoiceId,
      expectedBrl,
      paidBrl: paid,
    });
    return { approved: false, reason: 'amount_mismatch', organizationId };
  }

  // A mesma cobrança do cartão chega em dois avisos ("payment" e "authorized_payment"): vale o número do pagamento.
  const chargeId = isPreapproval ? undefined : String(data.payment?.id || params.resourceId);
  let reason: string | undefined;
  if (isPreapproval && before?.recurrenceStatus && before.mpPreapprovalId === params.resourceId) {
    await subRef.update({ recurrenceStatus: FieldValue.delete() });
    invalidateOrganizationEntitlementCache(organizationId);
  }
  if (invoice.kind === 'addon') {
    const updated = await applyAddonInvoice(organizationId, invoiceId, chargeId || params.resourceId);
    await syncRecurringAmount(updated, params.correlationId);
  } else {
    reason = await settlePlanCharge({ organizationId, invoice: { ...invoice, id: invoiceId }, chargeId, amountBrl: paid, resourceId: params.resourceId });
  }

  // Se o cancelamento falhar, o erro faz o Mercado Pago reenviar o aviso; a cobrança já contada não conta de novo.
  const current = (await subRef.get()).data() as OrganizationSubscription | undefined;
  if (reason) await syncStoresWithSubscription(organizationId);
  await cancelSupersededPreapprovals(organizationId, current?.preapprovalsToCancel || [], params.correlationId);

  await eventRef.set({
    eventId: eventDocId,
    eventType: params.eventType,
    resourceId: params.resourceId,
    approved: true,
    processedAt: FieldValue.serverTimestamp(),
    correlationId: params.correlationId,
  });
  return { approved: true, organizationId, ...(reason ? { reason } : {}) };
}

async function markRecurrenceStopped(
  organizationId: string,
  preapprovalId: string,
  status: 'cancelled' | 'paused',
): Promise<{ approved: boolean; reason?: string; organizationId: string }> {
  const subRef = adminDb.doc(`organizations/${organizationId}/subscriptions/current`);
  const sub = (await subRef.get()).data() as OrganizationSubscription | undefined;
  if (sub?.mpPreapprovalId !== preapprovalId) return { approved: false, organizationId };
  await subRef.update({ recurrenceStatus: status, updatedAt: FieldValue.serverTimestamp() });
  invalidateOrganizationEntitlementCache(organizationId);
  return { approved: false, reason: `recurrence_${status}`, organizationId };
}

/**
 * Aplica a cobrança de um plano. A primeira cobrança ativa a fatura; as seguintes, no cartão, renovam o período.
 * Devolve o motivo quando a cobrança não mudou a assinatura.
 */
async function settlePlanCharge(params: {
  organizationId: string;
  invoice: BillingInvoice;
  chargeId?: string;
  amountBrl: number;
  resourceId: string;
}): Promise<string | undefined> {
  const { organizationId, invoice, chargeId } = params;
  const invoiceRef = adminDb.doc(`organizations/${organizationId}/invoices/${invoice.id}`);
  // Fatura paga antes desta versão não tem `chargeIds`: o pagamento dela é o `mpPaymentId`.
  const counted = invoice.chargeIds || (invoice.status === 'paid' && invoice.mpPaymentId ? [invoice.mpPaymentId] : []);
  if (chargeId && counted.includes(chargeId)) return 'charge_already_counted';

  if (invoice.status !== 'paid') {
    await activateOrganizationSubscription({
      organizationId,
      targetPlanId: invoice.planId,
      billingCycle: invoice.billingCycle,
      addons: invoice.addons,
      invoiceId: invoice.id,
      chargeId,
      ...(chargeId ? { mpPaymentId: chargeId } : {}),
      ...(invoice.mpPreapprovalId || !chargeId ? { mpPreapprovalId: invoice.mpPreapprovalId || params.resourceId } : {}),
    });
    return undefined;
  }
  if (!chargeId) return 'already_active';

  const isRecurring = Boolean(invoice.mpPreapprovalId);
  const isFirstPeriod = isoToday() <= addDaysIso(invoice.paidAt || invoice.issuedAt, 10);
  if (isRecurring && counted.length === 0 && isFirstPeriod) {
    // O aviso de autorização já ativou o plano; esta é a primeira cobrança do mesmo período.
    await invoiceRef.update({ chargeIds: FieldValue.arrayUnion(chargeId) });
    return 'first_charge_of_active_plan';
  }

  const subRef = adminDb.doc(`organizations/${organizationId}/subscriptions/current`);
  const sub = (await subRef.get()).data() as OrganizationSubscription | undefined;
  const isCurrentRecurrence = isRecurring && sub?.mpPreapprovalId === invoice.mpPreapprovalId;
  const today = isoToday();
  const chargeInvoice: BillingInvoice = {
    id: `${invoice.id}-${chargeId}`,
    organizationId,
    planId: isCurrentRecurrence && sub ? sub.planId : invoice.planId,
    billingCycle: invoice.billingCycle,
    description: `${invoice.description} · ${isCurrentRecurrence ? 'renovação' : 'cobrança repetida, devolver'}`,
    amountBrl: params.amountBrl,
    status: isCurrentRecurrence ? 'paid' : 'refund_required',
    paymentMethod: invoice.paymentMethod,
    mpPaymentId: chargeId,
    ...(invoice.mpPreapprovalId ? { mpPreapprovalId: invoice.mpPreapprovalId } : {}),
    issuedAt: today,
    paidAt: today,
  };
  if (isCurrentRecurrence && sub) {
    await activateOrganizationSubscription({
      organizationId,
      targetPlanId: sub.planId,
      billingCycle: sub.billingCycle,
      addons: sub.addons,
      invoiceId: invoice.id,
      chargeId,
      mpPaymentId: chargeId,
      mpPreapprovalId: invoice.mpPreapprovalId,
      automaticRenewal: true,
    });
  } else {
    await invoiceRef.update({ chargeIds: FieldValue.arrayUnion(chargeId) });
    if (isRecurring && invoice.mpPreapprovalId) {
      await subRef.update({ preapprovalsToCancel: FieldValue.arrayUnion(invoice.mpPreapprovalId) });
    }
  }
  await saveInvoice(chargeInvoice);
  return isCurrentRecurrence ? undefined : 'refund_required';
}

/** Libera o adicional pago. Plano e vencimento não mudam. */
async function applyAddonInvoice(
  organizationId: string,
  invoiceId: string,
  chargeId: string,
): Promise<OrganizationSubscription> {
  const subRef = adminDb.doc(`organizations/${organizationId}/subscriptions/current`);
  const invoiceRef = adminDb.doc(`organizations/${organizationId}/invoices/${invoiceId}`);
  const updated = await adminDb.runTransaction(async (tx) => {
    const [subSnap, invoiceSnap] = await Promise.all([tx.get(subRef), tx.get(invoiceRef)]);
    const sub = subSnap.data() as OrganizationSubscription;
    const invoice = invoiceSnap.data() as BillingInvoice;
    if (invoice.status === 'paid') return sub;
    const addons = { ...(sub.addons || {}) };
    for (const [id, qty] of Object.entries(sanitizeAddons(invoice.addons)) as Array<[AddonId, number]>) {
      addons[id] = ADDON_CATALOG[id].repeatable ? Math.min(20, Number(addons[id] || 0) + qty) : 1;
    }
    const monthlyRecurringBrl = calculateRecurringMonthlyBrl(sub.planId, sub.billingCycle, addons);
    tx.update(subRef, { addons, monthlyRecurringBrl, updatedAt: FieldValue.serverTimestamp() });
    tx.update(invoiceRef, {
      status: 'paid',
      paidAt: isoToday(),
      chargeIds: FieldValue.arrayUnion(chargeId),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { ...sub, addons, monthlyRecurringBrl };
  });
  await syncStoresWithSubscription(organizationId);
  return updated;
}

export async function activateOrganizationSubscription(params: {
  organizationId: string;
  targetPlanId: PlanId;
  billingCycle: BillingCycle;
  addons?: Partial<Record<AddonId, number>>;
  invoiceId?: string;
  chargeId?: string;
  mpPaymentId?: string;
  mpPreapprovalId?: string;
  /** Cobrança mensal do cartão: renova o período, mas não tira a suspensão que o operador colocou. */
  automaticRenewal?: boolean;
}): Promise<OrganizationSubscription> {
  const today = isoToday();
  const subRef = adminDb.doc(`organizations/${params.organizationId}/subscriptions/current`);

  const updated = await adminDb.runTransaction(async (tx) => {
    const subSnap = await tx.get(subRef);
    const existing = subSnap.exists
      ? (subSnap.data() as OrganizationSubscription)
      : undefined;
    const addons = params.addons ?? existing?.addons ?? {};
    const monthlyRecurringBrl = calculateRecurringMonthlyBrl(
      params.targetPlanId,
      params.billingCycle,
      addons,
    );

    // Renovar antes do vencimento soma ao período em curso, sem perder os dias já pagos.
    const isRenewal =
      Boolean(existing?.mpLastPaymentId || existing?.mpPreapprovalId) &&
      existing?.status === 'active' &&
      existing.planId === params.targetPlanId &&
      existing.billingCycle === params.billingCycle &&
      existing.currentPeriodEnd > today;
    const periodBase = isRenewal && existing ? existing.currentPeriodEnd : today;
    const isRealCharge =
      Boolean(params.mpPaymentId || params.mpPreapprovalId) &&
      !isSimulatedInvoice({ mpPaymentId: params.mpPaymentId, mpPreapprovalId: params.mpPreapprovalId });
    // Pagamento por Pix encerra a recorrência no cartão; plano novo no cartão substitui a recorrência anterior.
    const previousPreapproval = existing?.mpPreapprovalId;
    const isSwitch = Boolean(params.invoiceId) && previousPreapproval !== params.mpPreapprovalId;
    const supersededPreapproval = isSwitch && isLivePreapproval(previousPreapproval) ? previousPreapproval : undefined;

    const nextSub: OrganizationSubscription = {
      id: 'current',
      organizationId: params.organizationId,
      planId: params.targetPlanId,
      effectivePlanId: params.targetPlanId,
      billingCycle: params.billingCycle,
      status: 'active',
      trialStartsAt: existing?.trialStartsAt || today,
      trialEndsAt: existing?.trialEndsAt || addDaysIso(today, 20),
      currentPeriodStart: isRenewal && existing ? existing.currentPeriodStart : today,
      currentPeriodEnd: addMonthsIso(periodBase, params.billingCycle === 'annual' ? 12 : 1),
      paymentProvider: 'mercadopago',
      ...(params.mpPreapprovalId ? { mpPreapprovalId: params.mpPreapprovalId } : {}),
      ...(params.mpPaymentId || existing?.mpLastPaymentId
        ? { mpLastPaymentId: params.mpPaymentId || existing?.mpLastPaymentId }
        : {}),
      addons,
      monthlyRecurringBrl,
    };

    tx.set(
      subRef,
      {
        ...nextSub,
        ...(params.mpPreapprovalId ? {} : { mpPreapprovalId: FieldValue.delete() }),
        recurrenceStatus: FieldValue.delete(),
        ...(params.automaticRenewal ? {} : { reactivateStoresPending: true }),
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
      tx.set(
        adminDb.doc(`organizations/${params.organizationId}/invoices/${params.invoiceId}`),
        {
          status: 'paid',
          paidAt: today,
          ...(params.chargeId ? { chargeIds: FieldValue.arrayUnion(params.chargeId) } : {}),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    }

    return nextSub;
  });

  await syncStoresWithSubscription(params.organizationId);
  return updated;
}

/**
 * Copia o plano para as lojas da organização. Roda de novo quando o aviso de uma fatura já paga se repete:
 * se a primeira vez parou depois de marcar a fatura, a repetição conclui.
 * Lê a assinatura na mesma transação, para uma cópia atrasada não gravar um plano que já foi trocado.
 */
async function syncStoresWithSubscription(organizationId: string): Promise<void> {
  invalidateOrganizationEntitlementCache(organizationId);
  const subRef = adminDb.doc(`organizations/${organizationId}/subscriptions/current`);
  await adminDb.runTransaction(async (tx) => {
    const subscription = (await tx.get(subRef)).data() as OrganizationSubscription | undefined;
    if (subscription?.status !== 'active') return;
    const storesSnap = await tx.get(adminDb.collection('stores').where('organizationId', '==', organizationId));
    const quotas = computeEffectiveQuotas(subscription);
    for (const s of storesSnap.docs) {
      // Só a contratação de um plano tira a suspensão; renovação, adicional e aviso repetido respeitam o operador.
      const keepSuspended = (s.data() as StoreTenant).status === 'suspended' && !subscription.reactivateStoresPending;
      tx.update(s.ref, {
        plan: subscription.planId,
        ...(keepSuspended ? {} : { status: 'active' }),
        maxUsers: quotas.maxUsers === -1 ? 500 : quotas.maxUsers,
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    if (subscription.reactivateStoresPending) tx.update(subRef, { reactivateStoresPending: FieldValue.delete() });
  });
}

/**
 * Liga ou desliga um adicional. Ligar gera uma cobrança Pix proporcional aos dias que faltam do período e só libera
 * depois do pagamento; sem plano pago, gera a contratação do plano com o adicional. Desligar vale na hora.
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
  checkoutMode?: 'mercadopago_live' | 'sandbox_simulation';
}> {
  const def = Object.hasOwn(ADDON_CATALOG, params.addonId) ? ADDON_CATALOG[params.addonId] : undefined;
  if (!def || (params.delta !== 1 && params.delta !== -1)) {
    throw new PaymentError(400, 'INVALID_ADDON', 'Add-on ou quantidade inválida.');
  }
  const { organization, subscription } = await ensureOrganizationStateForStore(params.storeId, params.store);
  const currentQty = Number(subscription.addons?.[params.addonId] || 0);

  if (params.delta < 0 || params.store.isDemo) {
    const nextQty = def.repeatable ? Math.max(0, Math.min(20, currentQty + params.delta)) : params.delta > 0 ? 1 : 0;
    const addons = { ...(subscription.addons || {}), [params.addonId]: nextQty };
    if (nextQty === 0) delete addons[params.addonId];
    const updated: OrganizationSubscription = {
      ...subscription,
      addons,
      monthlyRecurringBrl: calculateRecurringMonthlyBrl(subscription.planId, subscription.billingCycle, addons),
    };
    // O valor do cartão muda antes: se o Mercado Pago falhar, a loja não perde o adicional pagando o preço cheio.
    await syncRecurringAmount(updated, params.correlationId);
    await adminDb.doc(`organizations/${organization.id}/subscriptions/current`).update({
      addons,
      monthlyRecurringBrl: updated.monthlyRecurringBrl,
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

  // Com cartão ativo, o vencimento antigo pode estar parado: cobra um mês e o cartão segue com o novo valor.
  const recurring = hasActiveRecurrence(subscription);
  const daysToEnd = getDaysUntilPeriodEnd(subscription) + 1;
  const daysLeft = recurring && daysToEnd < 1 ? 30 : daysToEnd;
  const isPaidPlan = recurring || subscription.expirationEnforced === true;
  if (subscription.status !== 'active' || !isPaidPlan || daysLeft < 1) {
    return createSaasCheckoutSession({
      storeId: params.storeId,
      store: params.store,
      targetPlanId: subscription.planId,
      billingCycle: subscription.billingCycle,
      paymentMethod: 'pix',
      payerEmail: params.payerEmail,
      addons: { ...(subscription.addons || {}), [params.addonId]: currentQty + 1 },
      correlationId: params.correlationId,
    });
  }

  const { simulated } = assertBillingConfigured(params.store);
  const invoiceId = newInvoiceId();
  const amountBrl = Math.max(1, Math.round(((def.monthlyPriceBrl * daysLeft) / 30) * 100) / 100);
  const description = `CampoPet SaaS · ${def.name} (proporcional a ${daysLeft} dias)`;
  const charge = simulated
    ? { mpPaymentId: `mp_sim_${invoiceId}`, qrCode: `DEMONSTRACAO-SEM-VALOR-${invoiceId}` }
    : await createPixCharge({
        amountBrl,
        description,
        externalReference: `${organization.id}::${invoiceId}::addon`,
        payerEmail: params.payerEmail || organization.ownerEmail,
        invoiceId,
        correlationId: params.correlationId,
      });
  if (!charge.mpPaymentId || !charge.qrCode) {
    throw new PaymentError(502, 'BILLING_PROVIDER_ERROR', 'O Mercado Pago respondeu sem os dados da cobrança. Tente de novo.');
  }
  const invoice: BillingInvoice = {
    id: invoiceId,
    organizationId: organization.id,
    kind: 'addon',
    planId: subscription.planId,
    billingCycle: subscription.billingCycle,
    description,
    amountBrl,
    addons: { [params.addonId]: 1 },
    status: 'pending',
    paymentMethod: 'pix',
    ...charge,
    issuedAt: isoToday(),
  };
  await saveInvoice(invoice);
  return { subscription, invoice, checkoutMode: simulated ? 'sandbox_simulation' : 'mercadopago_live' };
}
