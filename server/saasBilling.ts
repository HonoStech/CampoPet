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
} from '../src/types/domain.ts';
import {
  ensureOrganizationStateForStore,
  invalidateOrganizationEntitlementCache,
} from './entitlementGuard.ts';
import { adminDb } from './firebaseAdmin.ts';
import { logStructured } from './logger.ts';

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
  if (!secret) return true; // Se nao configurado secret em dev/sandbox, aceita mas revalida na API se live
  if (!options.xSignature || !options.dataId) return false;

  const parts = options.xSignature.split(',').map((p) => p.trim());
  let ts = '';
  let v1 = '';
  for (const part of parts) {
    const [k, v] = part.split('=', 2);
    if (k === 'ts') ts = v || '';
    else if (k === 'v1') v1 = v || '';
  }
  if (!ts || !v1) return false;

  const manifest = `id:${options.dataId};request-id:${options.xRequestId || ''};ts:${ts};`;
  const expected = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
  const bufExpected = Buffer.from(expected.toLowerCase(), 'utf8');
  const bufReceived = Buffer.from(v1.toLowerCase(), 'utf8');
  if (bufExpected.length !== bufReceived.length) return false;
  return crypto.timingSafeEqual(bufExpected, bufReceived);
}

export async function createSaasCheckoutSession(params: {
  storeId: string;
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
  const { organization, subscription } = await ensureOrganizationStateForStore(params.storeId);
  const cfg = getMpSaasConfig();

  const mergedAddons = params.addons ?? subscription.addons ?? {};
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
  let checkoutMode: 'mercadopago_live' | 'sandbox_simulation' = 'sandbox_simulation';

  if (cfg.accessToken) {
    try {
      if (params.paymentMethod === 'pix') {
        const res = await fetch(`${cfg.baseUrl}/payments`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfg.accessToken}`,
            'Content-Type': 'application/json',
            'X-Idempotency-Key': invoiceId,
          },
          body: JSON.stringify({
            transaction_amount: chargeAmount,
            description,
            payment_method_id: 'pix',
            external_reference: `${organization.id}::${invoiceId}::${params.targetPlanId}::${params.billingCycle}`,
            notification_url: cfg.appUrl ? `${cfg.appUrl}/api/webhooks/mercadopago` : undefined,
            payer: { email: params.payerEmail || organization.ownerEmail },
          }),
          signal: AbortSignal.timeout(cfg.timeoutMs),
        });
        if (res.ok) {
          const mp = (await res.json()) as {
            id?: string | number;
            point_of_interaction?: {
              transaction_data?: { qr_code?: string; qr_code_base64?: string };
            };
          };
          mpPaymentId = mp.id ? String(mp.id) : undefined;
          qrCode = mp.point_of_interaction?.transaction_data?.qr_code;
          qrCodeBase64 = mp.point_of_interaction?.transaction_data?.qr_code_base64;
          checkoutMode = 'mercadopago_live';
        }
      } else {
        const preapprovalBase = cfg.baseUrl.replace(/\/v1$/, '');
        const res = await fetch(`${preapprovalBase}/preapproval`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfg.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            reason: description,
            external_reference: `${organization.id}::${invoiceId}::${params.targetPlanId}::${params.billingCycle}`,
            payer_email: params.payerEmail || organization.ownerEmail,
            back_url: cfg.appUrl || 'https://campopet.com.br',
            auto_recurring: {
              frequency: params.billingCycle === 'annual' ? 12 : 1,
              frequency_type: 'months',
              transaction_amount: chargeAmount,
              currency_id: 'BRL',
            },
          }),
          signal: AbortSignal.timeout(cfg.timeoutMs),
        });
        if (res.ok) {
          const mp = (await res.json()) as { id?: string; init_point?: string };
          mpPreapprovalId = mp.id;
          checkoutUrl = mp.init_point;
          checkoutMode = 'mercadopago_live';
        }
      }
    } catch (err) {
      logStructured('warn', 'saas_billing.mp_fallback', params.correlationId, {
        errorName: err instanceof Error ? err.name : 'unknown',
      });
    }
  }

  if (checkoutMode === 'sandbox_simulation') {
    if (params.paymentMethod === 'pix') {
      mpPaymentId = `mp_sim_${invoiceId}`;
      qrCode = `00020126580014BR.GOV.BCB.PIX0136campopet-saas-${invoiceId}5204000053039865406${chargeAmount.toFixed(2)}5802BR5913CAMPOPET SAAS6009SAO PAULO62070503***6304ABCD`;
    } else {
      mpPreapprovalId = `pre_sim_${invoiceId}`;
    }
  }

  const today = isoToday();
  const invoice: BillingInvoice = {
    id: invoiceId,
    organizationId: organization.id,
    planId: params.targetPlanId,
    billingCycle: params.billingCycle,
    description,
    amountBrl: chargeAmount,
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
    ...invoice,
    createdAt: FieldValue.serverTimestamp(),
  });

  return { invoice, subscription, checkoutMode };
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
  const def = ADDON_CATALOG[params.addonId];
  if (!def) {
    throw new Error('Add-on desconhecido.');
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
