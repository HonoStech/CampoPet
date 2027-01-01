import { addBusinessDays } from './businessDays.ts';
import { ADDON_CATALOG, PLAN_CATALOG, TRIAL_UNLOCKED_PLAN } from './plans.ts';
import { addDaysIsoDate, roundBrl } from './utils.ts';
import type {
  AddonId,
  FeatureKey,
  PlanSituation,
  PlanId,
  QuotaKey,
  UsageMeters,
} from '../types/domain.ts';

export interface EffectiveQuotas {
  effectivePlanId: PlanId;
  maxRegisters: number; // -1 = unlimited
  maxUsers: number; // -1 = unlimited
  maxStores: number; // -1 = unlimited
  fiscalMonthlyQuota: number;
  features: Set<FeatureKey>;
}

export interface EntitlementCheckRequest {
  feature?: FeatureKey;
  quota?: QuotaKey;
  incrementBy?: number;
}

export interface EntitlementResult {
  allowed: boolean;
  code?: 'PLAN_LIMIT_EXCEEDED' | 'FEATURE_NOT_INCLUDED' | 'SUBSCRIPTION_INACTIVE';
  reason?: string;
  upgradePlanId?: PlanId;
  addonId?: AddonId;
  current?: number;
  limit?: number;
  usagePercent?: number;
}

const DAY_MS = 86_400_000;

/** Fim do dia no horário de Brasília (UTC-3). */
const endOfDayMs = (isoDate: string) => new Date(`${isoDate.slice(0, 10)}T23:59:59-03:00`).getTime();

export function isTrialExpired(sub: PlanSituation, nowMs = Date.now()): boolean {
  return sub.status === 'trialing' && Boolean(sub.trialEndsAt) && nowMs > endOfDayMs(sub.trialEndsAt);
}

export function getTrialDaysRemaining(sub: PlanSituation, nowMs = Date.now()): number {
  if (sub.status !== 'trialing' || !sub.trialEndsAt) return 0;
  const endsMs = endOfDayMs(sub.trialEndsAt);
  if (!Number.isFinite(endsMs)) return 0;
  return Math.max(0, Math.ceil((endsMs - nowMs) / DAY_MS));
}

/** Dias úteis que a loja tem para pagar depois do vencimento, com o sistema funcionando. */
const GRACE_BUSINESS_DAYS = { monthly: 5, annual: 15 };
/** Plano anual encerrado a pedido da loja: dias corridos, porque não há pagamento a esperar. */
const ENDED_GRACE_DAYS = 5;

/** Último dia em que o plano vencido ainda funciona. Conta do vencimento, não da cobrança automática. */
export function lastGraceDay(sub: PlanSituation): string {
  const endsOn = sub.currentPeriodEnd.slice(0, 10);
  if (sub.endRequest) return addDaysIsoDate(endsOn, ENDED_GRACE_DAYS);
  return addBusinessDays(endsOn, GRACE_BUSINESS_DAYS[sub.billingCycle === 'annual' ? 'annual' : 'monthly']);
}

export type SubscriptionPeriodState = 'current' | 'grace' | 'expired';

const endOfPeriodMs = (sub: PlanSituation) => endOfDayMs(String(sub.currentPeriodEnd || ''));

/** Situação do período pago. Teste grátis, demonstração e plano sem cobrança registrada seguem como 'current'. */
export function getSubscriptionPeriodState(
  sub: PlanSituation,
  nowMs = Date.now(),
): SubscriptionPeriodState {
  if (!sub.expirationEnforced || (sub.status !== 'active' && sub.status !== 'past_due')) return 'current';
  const endsMs = endOfPeriodMs(sub);
  if (!Number.isFinite(endsMs) || nowMs <= endsMs) return 'current';
  return nowMs <= endOfDayMs(lastGraceDay(sub)) ? 'grace' : 'expired';
}

/** Dias inteiros até o vencimento; negativo quando já venceu. */
export function getDaysUntilPeriodEnd(sub: PlanSituation, nowMs = Date.now()): number {
  const endsMs = endOfPeriodMs(sub);
  return Number.isFinite(endsMs) ? Math.floor((endsMs - nowMs) / DAY_MS) : Number.POSITIVE_INFINITY;
}

type PlanOfSubscription = Pick<PlanSituation, 'planId' | 'status' | 'addons'>;

export function resolveEffectivePlanId(sub: PlanOfSubscription): PlanId {
  if (sub.status === 'trialing') {
    return TRIAL_UNLOCKED_PLAN;
  }
  return sub.planId;
}

export function computeEffectiveQuotas(sub: PlanOfSubscription): EffectiveQuotas {
  const effectivePlanId = resolveEffectivePlanId(sub);
  const basePlan = PLAN_CATALOG[effectivePlanId];

  const features = new Set<FeatureKey>(basePlan.features);
  let maxRegisters = basePlan.limits.maxRegisters;
  let maxUsers = basePlan.limits.maxUsers;
  let maxStores = basePlan.limits.maxStores;
  let fiscalMonthlyQuota = basePlan.limits.fiscalMonthlyQuota;

  const addons = sub.addons || {};
  (Object.keys(addons) as AddonId[]).forEach((addonId) => {
    const qty = Number(addons[addonId] || 0);
    if (qty <= 0) return;
    const def = ADDON_CATALOG[addonId];
    if (!def) return;

    def.unlocksFeatures?.forEach((f) => features.add(f));
    if (def.addsQuota?.activeRegisters && maxRegisters !== -1) {
      maxRegisters += def.addsQuota.activeRegisters * qty;
    }
    if (def.addsQuota?.activeUsers && maxUsers !== -1) {
      maxUsers += def.addsQuota.activeUsers * qty;
    }
    if (def.addsQuota?.activeStores && maxStores !== -1) {
      maxStores += def.addsQuota.activeStores * qty;
    }
    if (def.addsQuota?.fiscalDocuments) {
      fiscalMonthlyQuota += def.addsQuota.fiscalDocuments * qty;
    }
  });

  return {
    effectivePlanId,
    maxRegisters,
    maxUsers,
    maxStores,
    fiscalMonthlyQuota,
    features,
  };
}

export function calculateRecurringMonthlyBrl(
  planId: PlanId,
  billingCycle: 'monthly' | 'annual',
  addons: Partial<Record<AddonId, number>> = {},
): number {
  const plan = PLAN_CATALOG[planId];
  const base =
    billingCycle === 'annual' ? plan.annualMonthlyPriceBrl : plan.monthlyPriceBrl;
  let addonsTotal = 0;
  (Object.keys(addons) as AddonId[]).forEach((addonId) => {
    const qty = Number(addons[addonId] || 0);
    if (qty > 0 && ADDON_CATALOG[addonId]) {
      addonsTotal += ADDON_CATALOG[addonId].monthlyPriceBrl * qty;
    }
  });
  return roundBrl(base + addonsTotal);
}

function findRecommendedUpgrade(feature: FeatureKey): PlanId {
  if (PLAN_CATALOG.essential.features.includes(feature)) return 'essential';
  return 'pro';
}

function findAddonForFeature(feature: FeatureKey, currentPlanId: PlanId): AddonId | undefined {
  for (const def of Object.values(ADDON_CATALOG)) {
    if (
      def.eligiblePlans.includes(currentPlanId) &&
      def.unlocksFeatures?.includes(feature)
    ) {
      return def.id;
    }
  }
  return undefined;
}

export function checkEntitlement(
  subscription: PlanSituation,
  usage: UsageMeters,
  request: EntitlementCheckRequest,
  nowMs = Date.now(),
): EntitlementResult {
  if (
    subscription.status === 'canceled' ||
    subscription.status === 'expired' ||
    isTrialExpired(subscription, nowMs) ||
    getSubscriptionPeriodState(subscription, nowMs) === 'expired'
  ) {
    return {
      allowed: false,
      code: 'SUBSCRIPTION_INACTIVE',
      reason:
        'Sua assinatura ou período de teste expirou. Regularize em "Meu Plano & Uso" para continuar.',
      upgradePlanId: subscription.planId,
    };
  }

  const quotas = computeEffectiveQuotas(subscription);

  if (request.feature && !quotas.features.has(request.feature)) {
    const upgradePlanId = findRecommendedUpgrade(request.feature);
    const addonId = findAddonForFeature(request.feature, quotas.effectivePlanId);
    return {
      allowed: false,
      code: 'FEATURE_NOT_INCLUDED',
      reason: `Recurso disponível a partir do plano ${PLAN_CATALOG[upgradePlanId].name}${addonId ? ` ou com o adicional ${ADDON_CATALOG[addonId].name}` : ''}.`,
      upgradePlanId,
      addonId,
    };
  }

  if (request.quota) {
    const increment = request.incrementBy ?? 1;
    let current = 0;
    let limit = -1;
    let addonId: AddonId | undefined;
    let upgradePlanId: PlanId = quotas.effectivePlanId === 'starter' ? 'essential' : 'pro';
    let label = '';

    if (request.quota === 'activeRegisters') {
      current = usage.activeRegistersCount;
      limit = quotas.maxRegisters;
      addonId = quotas.effectivePlanId !== 'pro' ? 'addon_extra_register' : undefined;
      label = 'caixas PDV simultâneos';
    } else if (request.quota === 'activeUsers') {
      current = usage.activeUsersCount;
      limit = quotas.maxUsers;
      label = 'pessoas com acesso, contando os convites em aberto';
    } else if (request.quota === 'activeStores') {
      current = usage.activeStoresCount;
      limit = quotas.maxStores;
      addonId = 'addon_extra_store';
      upgradePlanId = 'pro';
      label = 'lojas / CNPJs';
    } else if (request.quota === 'fiscalDocuments') {
      current = usage.fiscalDocumentsCount;
      limit = quotas.fiscalMonthlyQuota;
      addonId = quotas.effectivePlanId === 'starter' ? 'addon_fiscal' : undefined;
      upgradePlanId = quotas.effectivePlanId === 'starter' ? 'essential' : 'pro';
      label = 'emissões fiscais no mês';
    }

    if (limit !== -1 && current + increment > limit) {
      return {
        allowed: false,
        code: 'PLAN_LIMIT_EXCEEDED',
        reason: `Limite do plano ${PLAN_CATALOG[quotas.effectivePlanId].name} atingido (${current}/${limit} ${label}).`,
        upgradePlanId,
        addonId,
        current,
        limit,
        usagePercent: limit > 0 ? Math.min(100, Math.round((current / limit) * 100)) : 100,
      };
    }

    const usagePercent =
      limit > 0 ? Math.min(100, Math.round(((current + increment) / limit) * 100)) : 0;

    return {
      allowed: true,
      current,
      limit,
      usagePercent,
    };
  }

  return { allowed: true };
}
