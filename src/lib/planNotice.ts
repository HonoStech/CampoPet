/** Aviso sobre o plano que aparece no topo do sistema e em Meu Plano & Uso: vencimento, cobrança próxima e motivo de bloqueio. */
import type { PlanSituation } from '../types/domain.ts';
import { recurringChargeBrl } from './contracting.ts';
import { getDaysUntilPeriodEnd, getSubscriptionPeriodState, isTrialExpired, SUBSCRIPTION_GRACE_DAYS } from './entitlements.ts';
import { formatBRL, formatDateBR } from './utils.ts';

export interface PlanNotice {
  text: string;
  /** As funções do plano já estão bloqueadas. */
  isBlocked: boolean;
}

const ENDED_REASON: Record<NonNullable<PlanSituation['endedReason']>, string> = {
  withdrawal: 'a contratação foi desfeita a pedido da loja. O valor volta pelo mesmo meio de pagamento',
  refunded: 'o pagamento do plano foi devolvido',
  charged_back: 'o banco devolveu o pagamento do plano depois de uma contestação no cartão',
  expired: 'o pagamento do plano no cartão não foi confirmado',
};

const RENEW = 'Contrate um plano para voltar a vender e emitir notas. Seus dados continuam guardados.';
/** O contrato promete avisar a renovação automática do plano anual com pelo menos 30 dias. */
const ANNUAL_CHARGE_NOTICE_DAYS = 30;
const RENEWAL_NOTICE_DAYS = 7;

export const hasCardRecurrence = (sub: PlanSituation) => Boolean(sub.mpPreapprovalId) && !sub.recurrenceStatus;

function addDays(isoDate: string, days: number): string {
  const date = new Date(`${isoDate.slice(0, 10)}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function describePlanNotice(sub: PlanSituation, nowMs = Date.now()): PlanNotice | null {
  if (sub.status === 'canceled' || sub.status === 'expired') {
    const reason = sub.endedReason ? ENDED_REASON[sub.endedReason] : 'a assinatura foi encerrada';
    return { text: `As funções do plano estão bloqueadas: ${reason}. ${RENEW}`, isBlocked: true };
  }
  if (isTrialExpired(sub, nowMs)) {
    return { text: `O teste grátis terminou em ${formatDateBR(sub.trialEndsAt)} e as funções estão bloqueadas. ${RENEW}`, isBlocked: true };
  }
  const endsOn = formatDateBR(sub.currentPeriodEnd);
  const period = getSubscriptionPeriodState(sub, nowMs);
  if (period === 'expired') {
    return { text: `O plano venceu em ${endsOn} e as funções estão bloqueadas. ${RENEW}`, isBlocked: true };
  }
  if (period === 'grace') {
    const lastDay = formatDateBR(addDays(sub.currentPeriodEnd, SUBSCRIPTION_GRACE_DAYS));
    return { text: `O plano venceu em ${endsOn}. A loja funciona até ${lastDay}. Renove antes disso para não parar.`, isBlocked: false };
  }
  if (sub.status !== 'active' || !sub.expirationEnforced) return null;

  const daysLeft = getDaysUntilPeriodEnd(sub, nowMs);
  if (sub.endRequest) {
    return { text: `O plano anual foi encerrado a pedido da loja. O sistema funciona até ${endsOn}.`, isBlocked: false };
  }
  if (hasCardRecurrence(sub)) {
    if (sub.billingCycle !== 'annual' || daysLeft > ANNUAL_CHARGE_NOTICE_DAYS) return null;
    const { billingCycle, monthlyRecurringBrl } = sub;
    const amount = monthlyRecurringBrl === undefined ? '' : ` em ${formatBRL(recurringChargeBrl({ billingCycle, monthlyRecurringBrl }))}`;
    return {
      text: `Em ${endsOn}, o cartão será cobrado${amount} pela renovação do plano anual. Para não renovar, cancele a cobrança automática antes dessa data.`,
      isBlocked: false,
    };
  }
  if (daysLeft > RENEWAL_NOTICE_DAYS) return null;
  return { text: `O plano vence em ${endsOn} e não renova sozinho. Renove em Meu Plano & Uso; os dias que faltam são somados ao novo período.`, isBlocked: false };
}
