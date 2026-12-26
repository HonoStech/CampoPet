import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import {
  calculateRecurringMonthlyBrl,
  computeEffectiveQuotas,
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
  method: 'GET' | 'POST',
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
  const simulated =
    params.store.isDemo === true || (!cfg.accessToken && isBillingSimulationAllowed(params.store));
  if (!simulated && !cfg.accessToken) {
    throw new PaymentError(
      503,
      'BILLING_NOT_CONFIGURED',
      'A contratação on-line está indisponível no momento. Fale com o suporte CampoPet para ativar o plano.',
    );
  }

  const mergedAddons = sanitizeAddons(params.addons ?? subscription.addons);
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

  const invoiceId = `inv_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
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
    const { data } = await requestMercadoPago<{
      id?: string | number;
      point_of_interaction?: { transaction_data?: { qr_code?: string; qr_code_base64?: string } };
    }>('POST', '/v1/payments', {
      correlationId: params.correlationId,
      idempotencyKey: invoiceId,
      body: {
        transaction_amount: chargeAmount,
        description,
        payment_method_id: 'pix',
        external_reference: externalReference,
        ...(cfg.appUrl ? { notification_url: `${cfg.appUrl}/api/webhooks/mercadopago` } : {}),
        payer: { email: payerEmail },
      },
    });
    mpPaymentId = data.id ? String(data.id) : undefined;
    qrCode = data.point_of_interaction?.transaction_data?.qr_code;
    qrCodeBase64 = data.point_of_interaction?.transaction_data?.qr_code_base64;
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

  await adminDb.doc(`organizations/${organization.id}/invoices/${invoiceId}`).set({
    ...Object.fromEntries(Object.entries(invoice).filter(([, v]) => v !== undefined)),
    createdAt: FieldValue.serverTimestamp(),
  });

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
  if (invoice.status === 'paid') return subscription;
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
  payment?: { status?: string };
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
  if ((await eventRef.get()).exists) return { duplicate: true };

  const { status, data } = await requestMercadoPago<MercadoPagoCharge>('GET', path, params);
  if (status === 404) return { ignored: true, reason: 'charge_not_found' };

  const chargeStatus = data.payment?.status || data.status;
  // Só a aprovação encerra o evento: "pendente" e "aprovado" chegam com o mesmo identificador.
  if (chargeStatus !== 'approved' && !(isPreapproval && chargeStatus === 'authorized')) return { approved: false };

  const [organizationId = '', invoiceId = ''] = String(data.external_reference || '').split('::');
  const validIds = [organizationId, invoiceId].every((v) => /^[a-zA-Z0-9_-]{1,128}$/.test(v));
  const snap = validIds ? await adminDb.doc(`organizations/${organizationId}/invoices/${invoiceId}`).get() : null;
  if (!snap?.exists) return { ignored: true, reason: 'invoice_not_found' };

  const invoice = snap.data() as BillingInvoice;
  const paid = Number(data.transaction_amount ?? data.auto_recurring?.transaction_amount);
  if (!(paid + 0.009 >= invoice.amountBrl)) {
    logStructured('warn', 'saas_webhook.amount_mismatch', params.correlationId, {
      organizationId,
      invoiceId,
      expectedBrl: invoice.amountBrl,
      paidBrl: paid,
    });
    return { approved: false, reason: 'amount_mismatch', organizationId };
  }

  await activateOrganizationSubscription({
    organizationId,
    targetPlanId: invoice.planId,
    billingCycle: invoice.billingCycle,
    addons: invoice.addons,
    invoiceId,
    ...(isPreapproval ? { mpPreapprovalId: params.resourceId } : { mpPaymentId: params.resourceId }),
  });
  await eventRef.set({
    eventId: eventDocId,
    eventType: params.eventType,
    resourceId: params.resourceId,
    approved: true,
    processedAt: FieldValue.serverTimestamp(),
    correlationId: params.correlationId,
  });
  return { approved: true, organizationId };
}

export async function activateOrganizationSubscription(params: {
  organizationId: string;
  targetPlanId: PlanId;
  billingCycle: BillingCycle;
  addons?: Partial<Record<AddonId, number>>;
  invoiceId?: string;
  mpPaymentId?: string;
  mpPreapprovalId?: string;
}): Promise<OrganizationSubscription> {
  const today = isoToday();
  const periodDays = params.billingCycle === 'annual' ? 365 : 30;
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

    const nextSub: OrganizationSubscription = {
      id: 'current',
      organizationId: params.organizationId,
      planId: params.targetPlanId,
      effectivePlanId: params.targetPlanId,
      billingCycle: params.billingCycle,
      status: 'active',
      trialStartsAt: existing?.trialStartsAt || today,
      trialEndsAt: existing?.trialEndsAt || addDaysIso(today, 20),
      currentPeriodStart: today,
      currentPeriodEnd: addDaysIso(today, periodDays),
      paymentProvider: 'mercadopago',
      ...(params.mpPreapprovalId || existing?.mpPreapprovalId
        ? { mpPreapprovalId: params.mpPreapprovalId || existing?.mpPreapprovalId }
        : {}),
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
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    }

    return nextSub;
  });

  // Sincroniza o plano nas unidades pertencentes a organizacao
  const storesSnap = await adminDb
    .collection('stores')
    .where('organizationId', '==', params.organizationId)
    .get();
  const quotas = computeEffectiveQuotas(updated);
  if (!storesSnap.empty) {
    const batch = adminDb.batch();
    for (const s of storesSnap.docs) {
      batch.update(s.ref, {
        plan: params.targetPlanId,
        status: 'active',
        maxUsers: quotas.maxUsers === -1 ? 500 : quotas.maxUsers,
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    await batch.commit();
  }

  invalidateOrganizationEntitlementCache(params.organizationId);
  return updated;
}

export async function toggleSubscriptionAddon(params: {
  storeId: string;
  addonId: AddonId;
  delta: number; // +1 or -1
}): Promise<OrganizationSubscription> {
  const { organization, subscription } = await ensureOrganizationStateForStore(params.storeId);
  const def = Object.hasOwn(ADDON_CATALOG, params.addonId) ? ADDON_CATALOG[params.addonId] : undefined;
  if (!def || (params.delta !== 1 && params.delta !== -1)) {
    throw new PaymentError(400, 'INVALID_ADDON', 'Add-on ou quantidade inválida.');
  }
  const currentQty = Number(subscription.addons?.[params.addonId] || 0);
  const nextQty = def.repeatable
    ? Math.max(0, Math.min(20, currentQty + params.delta))
    : params.delta > 0
      ? 1
      : 0;

  const nextAddons: Partial<Record<AddonId, number>> = {
    ...(subscription.addons || {}),
    [params.addonId]: nextQty,
  };
  if (nextQty === 0) {
    delete nextAddons[params.addonId];
  }

  const monthlyRecurringBrl = calculateRecurringMonthlyBrl(
    subscription.planId,
    subscription.billingCycle,
    nextAddons,
  );

  const subRef = adminDb.doc(`organizations/${organization.id}/subscriptions/current`);
  await subRef.update({
    addons: nextAddons,
    monthlyRecurringBrl,
    updatedAt: FieldValue.serverTimestamp(),
  });

  invalidateOrganizationEntitlementCache(organization.id);
  return {
    ...subscription,
    addons: nextAddons,
    monthlyRecurringBrl,
  };
}
