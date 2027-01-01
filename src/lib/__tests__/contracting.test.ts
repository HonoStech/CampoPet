import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addMonthsIso, nextBusinessDay } from '../../../server/brDates.ts';
import type { OrganizationSubscription, UserProfile } from '../../types/domain.ts';
import {
  changeAddonUnits,
  contractedAddonPrices,
  decodeSelection,
  encodeSelection,
  isPlanPaymentReturn,
  quotePlan,
  readContractingLink,
  readPlanSelection,
  sumAddonPrices,
  worksInAStore,
  type PlanSelection,
  paymentMethodFor,
} from '../contracting.ts';
import { isTrialExpired } from '../entitlements.ts';
import { parseLegalText } from '../legalText.ts';
import { ADDON_CATALOG, PLAN_CATALOG } from '../plans.ts';
import { canPayAnotherWay, describePlanNotice } from '../planNotice.ts';

const subscription = (patch: Partial<OrganizationSubscription>) =>
  ({
    planId: 'essential',
    status: 'active',
    billingCycle: 'monthly',
    addons: {},
    currentPeriodEnd: '2027-03-31',
    expirationEnforced: true,
    ...patch,
  }) as OrganizationSubscription;
const noticeAt = (iso: string, patch: Partial<OrganizationSubscription> = {}) => describePlanNotice(subscription(patch), Date.parse(iso));

describe('Escolha do plano e valor cobrado', () => {
  it('o mensal é pago pelo cliente e o anual é cobrança automática', () => {
    assert.equal(paymentMethodFor('monthly'), 'checkout_pro');
    assert.equal(paymentMethodFor('annual'), 'cartao_recorrente');
  });

  it('a escolha sobrevive à URL e descarta o que não existe', () => {
    const choice: PlanSelection = { planId: 'essential', billingCycle: 'annual', addons: { addon_extra_register: 2 } };
    assert.deepEqual(decodeSelection(encodeSelection(choice)), choice);
    assert.equal(readPlanSelection({ planId: 'gratis', billingCycle: 'monthly' }), null, 'plano desconhecido não vira outro');
    assert.equal(readPlanSelection({ planId: 'constructor', billingCycle: 'monthly' }), null);
    assert.equal(readPlanSelection({ planId: 'pro', billingCycle: 'semanal' }), null);
    const cleaned = readPlanSelection({ planId: 'pro', billingCycle: 'monthly', addons: { addon_extra_register: 3, addon_x: 1, addon_extra_store: -2 } });
    assert.deepEqual(cleaned?.addons, {}, 'o Pro já inclui caixas; adicional inventado e quantidade negativa saem');
  });

  it('o total é a soma das linhas, por 1 ou 12 meses', () => {
    for (const planId of ['starter', 'essential', 'pro'] as const) {
      for (const billingCycle of ['monthly', 'annual'] as const) {
        const quote = quotePlan({ planId, billingCycle, addons: { addon_extra_store: 2 } });
        const sum = quote.lines.reduce((total, line) => total + line.amountBrl, 0);
        assert.equal(Math.round(sum * 100), Math.round(quote.chargeBrl * 100), `${planId} ${billingCycle}`);
        const plan = PLAN_CATALOG[planId];
        const monthly = (billingCycle === 'annual' ? plan.annualMonthlyPriceBrl : plan.monthlyPriceBrl) + 2 * ADDON_CATALOG.addon_extra_store.monthlyPriceBrl;
        assert.equal(Math.round(quote.chargeBrl * 100), Math.round(monthly * quote.months * 100));
      }
    }
  });

  it('assinatura antiga, sem o preço de cada adicional, fica com a tabela que explica o valor dela', () => {
    const plan = PLAN_CATALOG.starter.monthlyPriceBrl;
    const paying = (extraBrl: number) =>
      subscription({ planId: 'starter', addons: { addon_fiscal: 1, addon_extra_register: 1 }, monthlyRecurringBrl: plan + extraBrl });
    const old = paying(39.9 + 49.9);
    assert.deepEqual(contractedAddonPrices(old), { addon_fiscal: 39.9, addon_extra_register: 49.9 });
    const without = changeAddonUnits(old, 'addon_extra_register', -1, -49.9);
    assert.equal(without.monthlyRecurringBrl, Math.round((plan + 39.9) * 100) / 100, 'o que fica continua pelo preço combinado');

    const today = { addon_fiscal: ADDON_CATALOG.addon_fiscal.monthlyPriceBrl, addon_extra_register: ADDON_CATALOG.addon_extra_register.monthlyPriceBrl };
    assert.deepEqual(contractedAddonPrices(paying(today.addon_fiscal + today.addon_extra_register)), today);
    assert.equal(sumAddonPrices(contractedAddonPrices(paying(50))), 50, 'valor combinado à parte é repartido');
  });

  it('o endereço da página abre a contratação ou mostra o pedido pago', () => {
    assert.equal(readContractingLink('?tema=escuro'), null);
    assert.deepEqual(readContractingLink('?contratar=pro.annual')?.selection, { planId: 'pro', billingCycle: 'annual', addons: {} });
    assert.equal(readContractingLink('?contratar=')?.selection.planId, 'essential');
    assert.equal(readContractingLink('?contratacao=ctr_123&payment_id=9')?.contractId, 'ctr_123');
    assert.equal(readContractingLink('?contratacao=plano'), null, 'volta de quem já tem loja');
    assert.deepEqual([isPlanPaymentReturn('?contratacao=plano&status=approved'), isPlanPaymentReturn('?contratacao=ctr_1')], [true, false]);
  });

  it('só quem ainda não trabalha em uma loja pode criar outra', () => {
    const profile = (patch: Partial<UserProfile>) => worksInAStore({ role: 'customer', storeId: '', active: true, ...patch });
    assert.deepEqual(
      [
        worksInAStore(null),
        profile({}),
        profile({ storeId: 'demo_campopet' }),
        profile({ role: 'cashier', storeId: 'loja' }),
        profile({ role: 'admin', storeId: 'loja', active: false }),
        profile({ role: 'super_admin' }),
      ],
      [false, false, false, true, false, true],
    );
  });
});

describe('Prazos do contrato', () => {
  it('prazo que cai em fim de semana ou feriado nacional vai para o próximo dia útil', () => {
    assert.equal(nextBusinessDay('2027-02-15'), '2027-02-15');
    assert.equal(nextBusinessDay('2027-02-13'), '2027-02-15', 'sábado');
    assert.equal(nextBusinessDay('2026-12-25'), '2026-12-28', 'Natal na sexta');
    assert.equal(nextBusinessDay('2027-03-26'), '2027-03-29', 'Sexta-feira Santa');
    assert.equal(nextBusinessDay('2026-04-03'), '2026-04-06', 'Sexta-feira Santa');
    assert.equal(nextBusinessDay('2026-11-20'), '2026-11-23', 'Consciência Negra');
  });

  it('somar um mês não pula fevereiro', () => {
    assert.deepEqual([addMonthsIso('2027-01-31', 1), addMonthsIso('2028-01-31', 1), addMonthsIso('2027-12-15', 12)], ['2027-02-28', '2028-02-29', '2028-12-15']);
  });

  it('o teste grátis vale até o fim do último dia em Brasília', () => {
    const trial = subscription({ status: 'trialing', trialEndsAt: '2027-01-10' });
    assert.equal(isTrialExpired(trial, Date.parse('2027-01-11T02:59:00Z')), false);
    assert.equal(isTrialExpired(trial, Date.parse('2027-01-11T03:00:00Z')), true);
  });
});

describe('Aviso sobre o plano', () => {
  it('avisa antes de vencer, na tolerância e depois do bloqueio', () => {
    assert.equal(noticeAt('2027-03-10T12:00:00Z'), null);
    assert.match(String(noticeAt('2027-03-28T12:00:00Z')?.text), /vence em 31\/03\/2027 e não renova sozinho/);
    const grace = noticeAt('2027-04-02T12:00:00Z');
    assert.equal(grace?.isBlocked, false);
    assert.match(String(grace?.text), /funciona até 07\/04\/2027/);
    assert.equal(noticeAt('2027-04-08T02:59:00Z')?.isBlocked, false, 'o quinto dia útil ainda vale');
    assert.equal(noticeAt('2027-04-08T03:00:00Z')?.isBlocked, true);
  });

  it('no cartão, só o plano anual avisa, 30 dias antes e com o valor', () => {
    const card = { mpPreapprovalId: 'pre_1' };
    assert.equal(noticeAt('2027-03-28T12:00:00Z', card), null);
    // R$ 110,00 é o preço contratado: o aviso não usa o do catálogo, que pode ter mudado.
    const annual = { ...card, billingCycle: 'annual' as const, monthlyRecurringBrl: 110 };
    assert.equal(noticeAt('2027-02-20T12:00:00Z', annual), null);
    assert.match(String(noticeAt('2027-03-01T12:00:00Z', annual)?.text), /31\/03\/2027, o plano anual será renovado com uma cobrança automática de R\$\s1\.320,00/);
    assert.match(String(noticeAt('2027-03-28T12:00:00Z', { ...annual, recurrenceStatus: 'cancelled' })?.text), /não renova sozinho/);
  });

  it('o anual avisa pela data da cobrança, que pode ser antes do vencimento', () => {
    const annual = { mpPreapprovalId: 'pre_1', billingCycle: 'annual' as const, monthlyRecurringBrl: 110, nextChargeOn: '2027-03-19' };
    assert.equal(noticeAt('2027-02-16T12:00:00Z', annual), null);
    assert.match(String(noticeAt('2027-02-17T12:00:00Z', annual)?.text), /Em 19\/03\/2027, o plano anual será renovado/, '30 dias antes');
    assert.match(String(noticeAt('2027-03-21T12:00:00Z', annual)?.text), /marcada para 19\/03\/2027.*ainda não foi confirmada/);
  });

  it('renovação recusada: explica, diz até quando a loja funciona e oferece outro pagamento', () => {
    const declined = { mpPreapprovalId: 'pre_1', billingCycle: 'annual' as const, nextChargeOn: '2027-03-31', renewalDeclinedAt: '2027-03-31' };
    const text = (iso: string, patch: Partial<OrganizationSubscription> = declined) => noticeAt(iso, patch);
    for (const iso of ['2027-03-31T18:00:00Z', '2027-04-02T12:00:00Z', '2027-04-23T12:00:00Z']) {
      assert.match(String(text(iso)?.text), /não conseguiu cobrar a renovação.*Pagar com outro cartão/, iso);
    }
    assert.match(String(text('2027-04-02T12:00:00Z')?.text), /funciona até 22\/04\/2027/);
    assert.equal(text('2027-04-23T12:00:00Z')?.isBlocked, true);
    assert.match(String(text('2027-04-02T12:00:00Z', { ...declined, recurrenceStatus: 'cancelled' })?.text), /Renove antes disso/);

    const canPay = (iso: string, patch: Partial<OrganizationSubscription>) => canPayAnotherWay(subscription({ expirationEnforced: true, currentPeriodEnd: '2027-03-31', ...patch }), Date.parse(iso));
    const inTime = { mpPreapprovalId: 'pre_1', billingCycle: 'annual' as const };
    assert.deepEqual(
      [canPay('2027-03-31T18:00:00Z', declined), canPay('2027-04-02T12:00:00Z', inTime), canPay('2027-03-20T12:00:00Z', inTime), canPay('2027-04-02T12:00:00Z', { ...declined, recurrenceStatus: 'cancelled' })],
      [true, true, false, false],
    );
  });

  it('o bloqueio diz o motivo', () => {
    const reason = (endedReason: OrganizationSubscription['endedReason']) => String(noticeAt('2027-03-01T12:00:00Z', { status: 'canceled', endedReason })?.text);
    assert.match(reason('withdrawal'), /desfeita a pedido da loja/);
    assert.match(reason('charged_back'), /contestação no cartão/);
    assert.match(reason(undefined), /a assinatura foi encerrada/);
    assert.equal(noticeAt('2027-03-01T12:00:00Z', { status: 'trialing', trialEndsAt: '2027-02-10' })?.isBlocked, true);
  });

  it('plano sem cobrança registrada não vence', () => {
    assert.equal(noticeAt('2030-01-01T12:00:00Z', { expirationEnforced: false }), null);
  });
});

it('o texto do contrato vira títulos, itens e destaques iguais na tela e no PDF', () => {
  const lines = parseLegalText('# Contrato\n\n## 1. Partes\n1.1. Texto **forte** e fraco.\n- item\na) alínea');
  assert.deepEqual(lines.map((line) => line.kind), ['title', 'heading', 'paragraph', 'item', 'item']);
  assert.deepEqual(lines[2].spans, [{ text: '1.1. Texto ', strong: false }, { text: 'forte', strong: true }, { text: ' e fraco.', strong: false }]);
});
