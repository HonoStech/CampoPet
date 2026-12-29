import { FieldValue, type Transaction } from 'firebase-admin/firestore';
import {
  calculateRecurringMonthlyBrl,
  checkEntitlement,
  computeEffectiveQuotas,
  type EntitlementCheckRequest,
  type EntitlementResult,
} from '../src/lib/entitlements.ts';
import { TRIAL_DURATION_DAYS, TRIAL_UNLOCKED_PLAN } from '../src/lib/plans.ts';
import type {
  AddonId,
  Organization,
  OrganizationSubscription,
  PlanId,
  StoreTenant,
  UsageMeters,
} from '../src/types/domain.ts';
import { adminDb } from './firebaseAdmin.ts';

export class EntitlementError extends Error {
  readonly code: string;
  readonly statusCode = 403;
  readonly details: EntitlementResult;

  constructor(result: EntitlementResult) {
    super(result.reason || 'Recurso ou limite não permitido no plano atual.');
    this.name = 'EntitlementError';
    this.code = result.code || 'PLAN_LIMIT_EXCEEDED';
    this.details = result;
  }
}

function isoToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + days)).toISOString().slice(0, 10);
}

function currentMonthKey(): string {
  return isoToday().slice(0, 7);
}

/**
 * O plano passa a vencer a partir do primeiro pagamento confirmado por esta versão, que grava a marca na assinatura.
 * Cadastro antigo e cortesia têm data de vencimento que nunca foi mantida: só vencem com BILLING_ENFORCE_ALL_PLANS="true".
 */
export function isExpirationEnforced(organization: Organization, subscription: OrganizationSubscription): boolean {
  if (organization.isDemo) return false;
  return subscription.expirationEnforced === true || process.env.BILLING_ENFORCE_ALL_PLANS === 'true';
}

interface CachedOrgMeta {
  organization: Organization;
  subscription: OrganizationSubscription;
  expiresAt: number;
  version: number;
}

const ORG_META_BASE_TTL_MS = 15_000;
const ORG_META_JITTER_RATIO = 0.2;
const ORG_META_MAX_ENTRIES = 250;

const orgMetaCache = new Map<string, CachedOrgMeta>();
const orgMetaInFlight = new Map<string, Promise<{ organization: Organization; subscription: OrganizationSubscription }>>();
const orgMetaVersions = new Map<string, number>();

function getOrgMetaVersion(orgId: string): number {
  return orgMetaVersions.get(orgId) ?? 0;
}

function nextJitteredTtlMs(): number {
  const spread = ORG_META_BASE_TTL_MS * ORG_META_JITTER_RATIO;
  return Math.max(2_000, Math.round(ORG_META_BASE_TTL_MS + (Math.random() * 2 - 1) * spread));
}

export function invalidateOrganizationEntitlementCache(orgId?: string): void {
  if (!orgId) {
    orgMetaCache.clear();
    orgMetaInFlight.clear();
    for (const [k, v] of orgMetaVersions.entries()) {
      orgMetaVersions.set(k, v + 1);
    }
    return;
  }
  orgMetaCache.delete(orgId);
  orgMetaInFlight.delete(orgId);
  orgMetaVersions.set(orgId, getOrgMetaVersion(orgId) + 1);
}

function cacheOrgMeta(
  orgId: string,
  version: number,
  organization: Organization,
  subscription: OrganizationSubscription,
): void {
  if (getOrgMetaVersion(orgId) !== version) return;
  if (orgMetaCache.size >= ORG_META_MAX_ENTRIES && !orgMetaCache.has(orgId)) {
    const oldest = orgMetaCache.keys().next().value;
    if (oldest !== undefined) orgMetaCache.delete(oldest);
  }
  orgMetaCache.set(orgId, {
    organization,
    subscription,
    expiresAt: Date.now() + nextJitteredTtlMs(),
    version,
  });
}

export async function ensureOrganizationStateForStore(
  storeId: string,
  store?: StoreTenant | null,
  options?: { skipUsageRead?: boolean },
): Promise<{
  organization: Organization;
  subscription: OrganizationSubscription;
  usage: UsageMeters;
}> {
  let storeData = store;
  if (!storeData) {
    const snap = await adminDb.doc(`stores/${storeId}`).get();
    if (snap.exists) {
      storeData = { id: snap.id, ...(snap.data() as Omit<StoreTenant, 'id'>) };
    }
  }

  const orgId =
    storeData?.organizationId ||
    (storeId === 'demo_campopet' ? 'org_demo_campopet' : `org_${storeId}`);

  const today = isoToday();
  const periodKey = currentMonthKey();
  const usageRef = adminDb.doc(`organizations/${orgId}/usageMeters/current`);

  const now = Date.now();
  const cachedMeta = orgMetaCache.get(orgId);
  let organization: Organization | null = null;
  let subscription: OrganizationSubscription | null = null;

  if (cachedMeta && cachedMeta.expiresAt > now) {
    orgMetaCache.delete(orgId);
    orgMetaCache.set(orgId, cachedMeta);
    organization = cachedMeta.organization;
    subscription = cachedMeta.subscription;
  } else if (cachedMeta) {
    orgMetaCache.delete(orgId);
  }

  // Only read usageMeters when caller needs quota accuracy or when org meta is missing
  const readUsagePromise =
    options?.skipUsageRead && organization && subscription
      ? null
      : usageRef.get();

  if (!organization || !subscription) {
    const existingFlight = orgMetaInFlight.get(orgId);
    if (existingFlight) {
      const resolved = await existingFlight;
      organization = resolved.organization;
      subscription = resolved.subscription;
    } else {
      const startVersion = getOrgMetaVersion(orgId);
      const flightRef: {
        current: Promise<{ organization: Organization; subscription: OrganizationSubscription }> | null;
      } = { current: null };
      const loadMetaPromise = (async () => {
        try {
          const orgRef = adminDb.doc(`organizations/${orgId}`);
          const subRef = adminDb.doc(`organizations/${orgId}/subscriptions/current`);
          const [orgSnap, subSnap] = await Promise.all([orgRef.get(), subRef.get()]);

          const planFromStore: PlanId =
            storeData?.plan === 'starter' ||
            storeData?.plan === 'pro' ||
            storeData?.plan === 'essential'
              ? storeData.plan
              : storeId === 'demo_campopet'
                ? 'pro'
                : 'essential';

          let loadedOrg: Organization;
          if (!orgSnap.exists) {
            loadedOrg = {
              id: orgId,
              name: storeData?.name || 'Organização CampoPet',
              slug: orgId.replace(/[^a-z0-9-]/gi, '-').toLowerCase(),
              ownerUid: storeData?.createdByUid || 'system',
              ownerName: storeData?.ownerName || 'Proprietário CampoPet',
              ownerEmail: storeData?.ownerEmail || 'admin@campopet.com.br',
              primaryCnpj: storeData?.cnpj || '00.000.000/0001-00',
              pricingMode: 'centralized',
              isDemo: Boolean(storeData?.isDemo),
            };
            await orgRef.set({
              ...loadedOrg,
              createdAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            });
            if (storeData && !storeData.organizationId) {
              await adminDb.doc(`stores/${storeId}`).update({
                organizationId: orgId,
                updatedAt: FieldValue.serverTimestamp(),
              });
            }
          } else {
            loadedOrg = {
              id: orgSnap.id,
              ...(orgSnap.data() as Omit<Organization, 'id'>),
            };
          }

          let loadedSub: OrganizationSubscription;
          if (!subSnap.exists) {
            const isTrial = storeData?.status === 'trial';
            const addons: Partial<Record<AddonId, number>> = {};
            loadedSub = {
              id: 'current',
              organizationId: orgId,
              planId: planFromStore,
              effectivePlanId: isTrial ? TRIAL_UNLOCKED_PLAN : planFromStore,
              billingCycle: 'monthly',
              status: isTrial ? 'trialing' : 'active',
              trialStartsAt: today,
              trialEndsAt: addDays(today, TRIAL_DURATION_DAYS),
              currentPeriodStart: today,
              currentPeriodEnd: addDays(today, 30),
              paymentProvider: 'mercadopago',
              addons,
              monthlyRecurringBrl: calculateRecurringMonthlyBrl(
                planFromStore,
                'monthly',
                addons,
              ),
            };
            await subRef.set({
              ...loadedSub,
              updatedAt: FieldValue.serverTimestamp(),
            });
          } else {
            loadedSub = {
              id: subSnap.id,
              ...(subSnap.data() as Omit<OrganizationSubscription, 'id'>),
            };
          }

          loadedSub.expirationEnforced = isExpirationEnforced(loadedOrg, loadedSub);
          cacheOrgMeta(orgId, startVersion, loadedOrg, loadedSub);
          return { organization: loadedOrg, subscription: loadedSub };
        } finally {
          if (flightRef.current && orgMetaInFlight.get(orgId) === flightRef.current) {
            orgMetaInFlight.delete(orgId);
          }
        }
      })();
      flightRef.current = loadMetaPromise;
      orgMetaInFlight.set(orgId, loadMetaPromise);
      const resolved = await loadMetaPromise;
      organization = resolved.organization;
      subscription = resolved.subscription;
    }
  }

  let usage: UsageMeters;
  if (!readUsagePromise) {
    usage = {
      id: 'current',
      organizationId: orgId,
      periodKey,
      fiscalDocumentsCount: 0,
      activeRegistersCount: 0,
      activeUsersCount: 1,
      activeStoresCount: 1,
      whatsappMessagesCount: 0,
    };
  } else {
    const usageSnap = await readUsagePromise;
    if (!usageSnap.exists) {
      const [openRegSnap, usersSnap, orgStoresSnap] = await Promise.all([
        adminDb
          .collection(`stores/${storeId}/registerSessions`)
          .where('status', '==', 'open')
          .get(),
        adminDb.collection('users').where('storeId', '==', storeId).where('active', '==', true).get(),
        adminDb.collection('stores').where('organizationId', '==', orgId).get(),
      ]);

      usage = {
        id: 'current',
        organizationId: orgId,
        periodKey,
        fiscalDocumentsCount: 0,
        activeRegistersCount: openRegSnap.size,
        activeUsersCount: Math.max(1, usersSnap.size),
        activeStoresCount: Math.max(1, orgStoresSnap.size),
        whatsappMessagesCount: 0,
      };
      await usageRef.set({
        ...usage,
        updatedAt: FieldValue.serverTimestamp(),
      });
    } else {
      usage = {
        id: usageSnap.id,
        ...(usageSnap.data() as Omit<UsageMeters, 'id'>),
      };
      if (usage.periodKey !== periodKey) {
        usage = {
          ...usage,
          periodKey,
          fiscalDocumentsCount: 0,
          whatsappMessagesCount: 0,
        };
        await usageRef.update({
          periodKey,
          fiscalDocumentsCount: 0,
          whatsappMessagesCount: 0,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
    }
  }

  return { organization, subscription, usage };
}

/** Confere o limite dentro da transação: antes dela, dois pedidos juntos leriam o mesmo número e os dois passariam. */
export async function assertQuotaInTx(tx: Transaction, organizationId: string, subscription: OrganizationSubscription, check: EntitlementCheckRequest): Promise<void> {
  const usage = await tx.get(adminDb.doc(`organizations/${organizationId}/usageMeters/current`));
  const result = checkEntitlement(subscription, usage.data() as UsageMeters, check);
  if (!result.allowed) throw new EntitlementError(result);
}

export async function assertEntitlementForStore(
  storeId: string,
  check: EntitlementCheckRequest,
  preloadedStore?: StoreTenant | null,
): Promise<{
  organization: Organization;
  subscription: OrganizationSubscription;
  usage: UsageMeters;
  result: EntitlementResult;
  quotas: ReturnType<typeof computeEffectiveQuotas>;
}> {
  const state = await ensureOrganizationStateForStore(storeId, preloadedStore, {
    skipUsageRead: !check.quota,
  });
  const result = checkEntitlement(state.subscription, state.usage, check);
  if (!result.allowed) {
    throw new EntitlementError(result);
  }
  return {
    ...state,
    result,
    quotas: computeEffectiveQuotas(state.subscription),
  };
}
