/** Aviso sobre o plano que aparece no topo do sistema e em Meu Plano & Uso: vencimento, cobrança próxima e motivo de bloqueio. */
import type { PlanSituation } from '../types/domain.ts';
import { CARD_RETRY_DAYS, recurringChargeBrl } from './contracting.ts';
import { getDaysUntilPeriodEnd, getSubscriptionPeriodState, isTrialExpired, lastGraceDay } from './entitlements.ts';
import { formatBRL, formatDateBR } from './utils.ts';

export interface PlanNotice {
  text: string;
  /** As funções do plano já estão bloqueadas. */
  isBlocked: boolean;
  /** A pessoa pode fechar. O aviso volta quando esta chave muda, na etapa seguinte. */
  closeKey?: string;
}

const ENDED_REASON: Record<NonNullable<PlanSituation['endedReason']>, string> = {
  withdrawal: 'a contratação foi desfeita a pedido da loja. O valor volta pelo mesmo meio de pagamento',
  refunded: 'o pagamento do plano foi devolvido',
  charged_back: 'o banco devolveu o pagamento do plano depois de uma contestação no cartão',
  expired: 'o pagamento do plano no cartão não foi confirmado',
};

const RENEW = 'Contrate um plano para voltar a vender e emitir notas. Seus dados continuam guardados.';
const MONTHLY_NOTICE_DAYS = 10;
/** Dias antes do vencimento ou da cobrança em que o aviso do anual aparece de novo. O contrato promete pelo menos 30. */
const ANNUAL_NOTICE_STAGES = [0, 5, 10, 15, 30];

/** Chave do aviso do anual na etapa em que está; `undefined` quando ainda é cedo. O tipo entra para um aviso não esconder o outro. */
function annualCloseKey(kind: 'cobranca' | 'vencimento', date: string, daysLeft: number): string | undefined {
  const stage = ANNUAL_NOTICE_STAGES.find((days) => daysLeft <= days);
  return stage === undefined ? undefined : `${kind}:${date}:${stage}`;
}

export const hasCardRecurrence = (sub: PlanSituation) => Boolean(sub.mpPreapprovalId) && !sub.recurrenceStatus;

/** Dia da próxima cobrança automática. Pode ser antes do vencimento: o Mercado Pago conta da última cobrança. */
export const nextChargeDate = (sub: PlanSituation) => sub.nextChargeOn || sub.currentPeriodEnd;

/** A renovação automática falhou ou atrasou: a loja pode cancelar a cobrança antiga e pagar de outro jeito. */
export const canPayAnotherWay = (sub: PlanSituation, nowMs = Date.now()) =>
  sub.status === 'active' &&
  hasCardRecurrence(sub) &&
  (Boolean(sub.renewalDeclinedAt) || getSubscriptionPeriodState(sub, nowMs) !== 'current');

/** O plano mensal não tem mais cobrança automática nova: o pagamento novo é feito pelo cliente. */
export const payAnotherWayLabel = (sub: PlanSituation) => (sub.billingCycle === 'annual' ? 'Pagar com outro cartão' : 'Pagar agora');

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
  const graceEnd = period === 'grace' ? formatDateBR(lastGraceDay(sub)) : '';
  const chargeOn = formatDateBR(nextChargeDate(sub));
  const daysToCharge = getDaysUntilPeriodEnd({ ...sub, currentPeriodEnd: nextChargeDate(sub) }, nowMs);
  if (canPayAnotherWay(sub, nowMs)) {
    const hasGivenUp = Boolean(sub.renewalDeclinedAt) && daysToCharge < -CARD_RETRY_DAYS;
    const problem = sub.renewalDeclinedAt
      ? `O Mercado Pago não conseguiu cobrar a renovação do plano${hasGivenUp ? '.' : ` e ainda tenta de novo por até ${CARD_RETRY_DAYS} dias.`}`
      : `A cobrança automática do plano, marcada para ${chargeOn}, ainda não foi confirmada.`;
    const situation = {
      current: `O plano vale até ${endsOn}.`,
      grace: `O plano venceu em ${endsOn}, e a loja funciona até ${graceEnd}.`,
      expired: `O plano venceu em ${endsOn} e as funções estão bloqueadas. Seus dados continuam guardados.`,
    }[period];
    return {
      text: `${problem} ${situation} ${hasGivenUp ? 'Para continuar usando o sistema, pague de outro jeito:' : 'Para não esperar,'} escolha "${payAnotherWayLabel(sub)}" em Meu Plano & Uso.`,
      isBlocked: period === 'expired',
    };
  }
  if (period === 'expired') {
    return { text: `O plano venceu em ${endsOn} e as funções estão bloqueadas. ${RENEW}`, isBlocked: true };
  }
  if (period === 'grace') {
    return { text: `O plano venceu em ${endsOn}. A loja funciona até ${graceEnd}. Renove antes disso para não parar.`, isBlocked: false };
  }
  if (sub.status !== 'active' || !sub.expirationEnforced) return null;

  const daysLeft = getDaysUntilPeriodEnd(sub, nowMs);
  if (sub.endRequest) {
    return { text: `O plano anual foi encerrado a pedido da loja. O sistema funciona até ${endsOn}.`, isBlocked: false };
  }
  if (hasCardRecurrence(sub)) {
    const closeKey = annualCloseKey('cobranca', nextChargeDate(sub), daysToCharge);
    if (sub.billingCycle !== 'annual' || !closeKey) return null;
    if (daysToCharge < 0) {
      return { text: `A cobrança automática do plano anual, marcada para ${chargeOn}, ainda não foi confirmada. O plano vale até ${endsOn}.`, isBlocked: false };
    }
    const { billingCycle, monthlyRecurringBrl } = sub;
    const amount = monthlyRecurringBrl === undefined ? '' : ` de ${formatBRL(recurringChargeBrl({ billingCycle, monthlyRecurringBrl }))}`;
    return {
      text: `Em ${chargeOn}, o plano anual será renovado com uma cobrança automática${amount}. Para não renovar, cancele a cobrança automática antes dessa data.`,
      isBlocked: false,
      closeKey,
    };
  }
  const closeKey = sub.billingCycle === 'annual' ? annualCloseKey('vencimento', sub.currentPeriodEnd, daysLeft) : undefined;
  if (sub.billingCycle === 'annual' ? !closeKey : daysLeft > MONTHLY_NOTICE_DAYS) return null;
  return {
    text: `O plano vence em ${endsOn} e não renova sozinho. Renove em Meu Plano & Uso; os dias que faltam são somados ao novo período.`,
    isBlocked: false,
    closeKey,
  };
}
