/** Aviso de vencimento, dias úteis de tolerância e bloqueio do plano. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PlanNoticeBar } from '../../components/PlanNoticeBar.tsx';
import type { OrganizationSubscription } from '../../types/domain.ts';
import { addBusinessDays } from '../businessDays.ts';
import { checkEntitlement, getSubscriptionPeriodState } from '../entitlements.ts';
import { describePlanNotice } from '../planNotice.ts';
import { closePlanNotice, readClosedPlanNotice } from '../session.ts';

type Patch = Partial<OrganizationSubscription>;
const subscription = (patch: Patch) =>
  ({ planId: 'essential', status: 'active', billingCycle: 'monthly', addons: {}, currentPeriodEnd: '2027-03-31', expirationEnforced: true, ...patch }) as OrganizationSubscription;
/** Meio-dia em Brasília, quando o horário não importa. */
const ms = (iso: string) => Date.parse(iso.length === 10 ? `${iso}T15:00:00Z` : iso);
const noticeAt = (iso: string, patch: Patch = {}) => describePlanNotice(subscription(patch), ms(iso));
const stateAt = (iso: string, patch: Patch = {}) => getSubscriptionPeriodState(subscription(patch), ms(iso));

const ANNUAL: Patch = { billingCycle: 'annual', monthlyRecurringBrl: 110 };
const AUTOMATIC: Patch = { ...ANNUAL, mpPreapprovalId: 'pre_1' };

describe('Dias úteis', () => {
  it('pula fim de semana e feriado nacional, inclusive na virada do ano', () => {
    const cases: [string, number, string][] = [
      ['2027-03-31', 5, '2027-04-07'],
      ['2027-03-31', 15, '2027-04-22'], // Tiradentes, 21/04
      ['2027-02-13', 5, '2027-02-19'], // vence no sábado
      ['2027-03-24', 5, '2027-04-01'], // Sexta-feira Santa, 26/03
      ['2026-12-30', 5, '2027-01-07'], // 01/01 na sexta
      ['2026-12-31', 1, '2027-01-04'],
      ['2026-12-18', 15, '2027-01-12'], // Natal e Ano-Novo
    ];
    for (const [from, days, expected] of cases) assert.equal(addBusinessDays(from, days), expected, `${from} + ${days}`);
  });
});

describe('Tolerância depois do vencimento', () => {
  const lastMoment = (iso: string) => new Date(Date.parse(`${iso}T23:59:59-03:00`)).toISOString();
  const nextMoment = (iso: string) => new Date(Date.parse(`${iso}T23:59:59-03:00`) + 1_000).toISOString();

  it('mensal: 5 dias úteis; anual: 15; o último dia vale até o fim, em Brasília', () => {
    const cases: [Patch, string, string][] = [
      [{}, '2027-04-07', 'mensal'],
      [{ mpPreapprovalId: 'pre_1' }, '2027-04-07', 'mensal antigo no cartão'],
      [ANNUAL, '2027-04-22', 'anual pago de uma vez'],
      [AUTOMATIC, '2027-04-22', 'anual automático'],
      [{ ...AUTOMATIC, nextChargeOn: '2027-03-19' }, '2027-04-22', 'conta do vencimento, não da cobrança'],
      [{ currentPeriodEnd: '2026-12-30' }, '2027-01-07', 'virada do ano'],
      [{ status: 'past_due' }, '2027-04-07', 'pagamento atrasado'],
    ];
    for (const [patch, lastDay, label] of cases) {
      assert.deepEqual([stateAt(lastMoment(lastDay), patch), stateAt(nextMoment(lastDay), patch)], ['grace', 'expired'], label);
      const usage = { activeRegistersCount: 0, activeUsersCount: 0, activeStoresCount: 1, fiscalDocumentsCount: 0 } as never;
      const allowed = (iso: string) => checkEntitlement(subscription(patch), usage, { feature: 'pdv_offline' }, ms(iso));
      assert.equal(allowed(lastMoment(lastDay)).allowed, true, label);
      assert.equal(allowed(nextMoment(lastDay)).code, 'SUBSCRIPTION_INACTIVE', label);
    }
  });

  it('anual encerrado a pedido da loja continua com 5 dias corridos, e o teste grátis sem nenhum', () => {
    const ended = { ...ANNUAL, endRequest: { requestedAt: '2027-03-10', accessUntil: '2027-03-31', monthsToRefund: 3, amountBrl: 330 } };
    assert.deepEqual([stateAt(lastMoment('2027-04-05'), ended), stateAt(nextMoment('2027-04-05'), ended)], ['grace', 'expired']);
    assert.match(String(noticeAt('2027-04-02', ended)?.text), /funciona até 05\/04\/2027/);
    assert.equal(noticeAt('2027-03-20', ended)?.closeKey, undefined);
    assert.equal(noticeAt('2027-04-01', { status: 'trialing', trialEndsAt: '2027-03-31' })?.isBlocked, true);
  });

  it('vencimento ausente ou inválido não trava nem quebra a tela', () => {
    for (const currentPeriodEnd of ['', 'sem data', undefined as unknown as string]) {
      assert.equal(stateAt('2027-04-30', { currentPeriodEnd }), 'current');
      assert.equal(noticeAt('2027-04-30', { currentPeriodEnd }), null);
    }
  });
});

describe('Aviso de vencimento', () => {
  it('mensal: aparece 10 dias antes, continua na tolerância e não fecha', () => {
    assert.equal(noticeAt('2027-03-20'), null);
    for (const iso of ['2027-03-21', '2027-03-26', '2027-03-31']) {
      assert.match(String(noticeAt(iso)?.text), /vence em 31\/03\/2027 e não renova sozinho/, iso);
      assert.equal(noticeAt(iso)?.closeKey, undefined, iso);
    }
    for (const iso of ['2027-04-01', '2027-04-07']) {
      const grace = noticeAt(iso);
      assert.match(String(grace?.text), /funciona até 07\/04\/2027/, iso);
      assert.deepEqual([grace?.isBlocked, grace?.closeKey], [false, undefined]);
    }
    assert.equal(noticeAt('2027-04-08')?.isBlocked, true);
  });

  it('mensal antigo no cartão se paga sozinho: sem aviso antes do vencimento', () => {
    for (const iso of ['2027-03-21', '2027-03-31']) assert.equal(noticeAt(iso, { mpPreapprovalId: 'pre_1' }), null, iso);
    assert.match(String(noticeAt('2027-04-01', { mpPreapprovalId: 'pre_1' })?.text), /funciona até 07\/04\/2027/);
  });

  for (const [label, patch, due] of [
    ['pago de uma vez', ANNUAL, '2027-03-31'],
    ['com cobrança automática', { ...AUTOMATIC, nextChargeOn: '2027-03-19' }, '2027-03-19'],
  ] as [string, Patch, string][]) {
    it(`anual ${label}: volta a aparecer a 30, 15, 10 e 5 dias e no dia`, () => {
      const daysBefore = (days: number) => new Date(Date.parse(`${due}T15:00:00Z`) - days * 86_400_000).toISOString();
      const key = (days: number) => noticeAt(daysBefore(days), patch)?.closeKey;
      assert.equal(noticeAt(daysBefore(31), patch), null);
      const stages = [[30, 16], [15, 11], [10, 6], [5, 1], [0, 0]];
      for (const [first, last] of stages) {
        assert.ok(key(first), `${first} dias`);
        assert.equal(key(first), key(last), `fechado a ${first} dias, não volta a ${last}`);
      }
      assert.equal(new Set(stages.map(([first]) => key(first))).size, 5, 'cada etapa mostra de novo');
      const nextYear = { ...patch, currentPeriodEnd: '2028-03-31', nextChargeOn: patch.nextChargeOn && '2028-03-19' };
      const sameStage = noticeAt(due.replace('2027', '2028'), nextYear);
      assert.notEqual(sameStage?.closeKey, key(0), 'o ano seguinte avisa de novo');
    });
  }

  it('anual: depois do vencimento, com cobrança atrasada ou recusada, o aviso não fecha', () => {
    const late = noticeAt('2027-04-01', ANNUAL);
    assert.match(String(late?.text), /funciona até 22\/04\/2027/);
    const declined = { ...AUTOMATIC, nextChargeOn: '2027-03-31', renewalDeclinedAt: '2027-03-31' };
    assert.match(String(noticeAt('2027-04-10', declined)?.text), /não conseguiu cobrar a renovação.*funciona até 22\/04\/2027/);
    const unconfirmed = noticeAt('2027-03-21', { ...AUTOMATIC, nextChargeOn: '2027-03-19' });
    assert.match(String(unconfirmed?.text), /ainda não foi confirmada/);
    const all = [late, unconfirmed, noticeAt('2027-03-31', declined), noticeAt('2027-04-10', declined), noticeAt('2027-04-23', ANNUAL)];
    for (const notice of all) assert.ok(notice && notice.closeKey === undefined, notice?.text);
    assert.equal(all.at(-1)?.isBlocked, true);
  });
});

describe('Revisão da tolerância', () => {
  it('renovação recusada: só fala em nova tentativa enquanto o Mercado Pago ainda tenta, contando da cobrança', () => {
    const declined = { ...AUTOMATIC, nextChargeOn: '2027-03-25', renewalDeclinedAt: '2027-03-28' };
    const text = (iso: string) => String(noticeAt(iso, declined)?.text);
    assert.match(text('2027-04-04'), /tenta de novo por até 10 dias.*Para não esperar/, 'décimo dia');
    for (const iso of ['2027-04-05', '2027-04-22', '2027-04-23']) {
      assert.match(text(iso), /não conseguiu cobrar a renovação.*pague de outro jeito.*Pagar com outro cartão/, iso);
      assert.doesNotMatch(text(iso), /tenta de novo|10 dias|esperar/, iso);
    }
  });

  it('fechar o aviso da cobrança não esconde o de que o plano deixou de renovar', () => {
    const charge = noticeAt('2027-03-20', AUTOMATIC);
    const stopped = noticeAt('2027-03-20', { ...AUTOMATIC, recurrenceStatus: 'cancelled' });
    assert.match(String(charge?.text), /será renovado/);
    assert.match(String(stopped?.text), /não renova sozinho/);
    assert.ok(charge?.closeKey && stopped?.closeKey);
    assert.notEqual(charge.closeKey, stopped.closeKey);
  });
});

describe('Fechar o aviso do anual', () => {
  const bar = (notice: { text: string; isBlocked: boolean; closeKey?: string }) =>
    renderToStaticMarkup(createElement(PlanNoticeBar, { notice, organizationId: 'org_a', onOpenBilling: () => undefined }));

  it('fica fechado neste navegador até a próxima etapa, só para aquela empresa', (t) => {
    const saved = new Map<string, string>();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v), removeItem: (k: string) => void saved.delete(k) },
    });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    });
    const at30 = { text: 'Faltam 30', isBlocked: false, closeKey: '2027-03-31:30' };
    assert.match(bar(at30), /Faltam 30.*Fechar aviso/);
    closePlanNotice('org_a', at30.closeKey);
    assert.equal(bar(at30), '');
    assert.equal(readClosedPlanNotice('org_b'), null);
    assert.match(bar({ ...at30, closeKey: '2027-03-31:15' }), /Fechar aviso/);
  });

  it('sem a chave, o aviso não tem botão de fechar', () => {
    const html = bar({ text: 'O plano venceu', isBlocked: false });
    assert.match(html, /O plano venceu.*Abrir Meu Plano/);
    assert.doesNotMatch(html, /Fechar aviso/);
  });
});
