/**
 * Testes de integração da cobrança da assinatura CampoPet (Mercado Pago da plataforma).
 */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach, type TestContext } from 'node:test';
import {
  startFiscalIntegrationHarness,
  SYNTHETIC_ORG_1,
  SYNTHETIC_STORE_1,
  SYNTHETIC_TOKENS,
  type FiscalIntegrationHarness,
} from './harness.ts';
import { FieldValue } from 'firebase-admin/firestore';
import { signedNotice } from './fakeMercadoPago.ts';
import { installProviderStub, type ProviderStub } from './providerStub.ts';
import { forgetContractingSettings } from '../../server/contractingSettings.ts';
import { invalidateOrganizationEntitlementCache } from '../../server/entitlementGuard.ts';
import { encodeSelection, sanitizeAddons } from '../../src/lib/contracting.ts';
import { ADDON_CATALOG } from '../../src/lib/plans.ts';
import type { PlanId } from '../../src/types/domain.ts';

let h: FiscalIntegrationHarness;
let stub: ProviderStub;
const SECRET = 'segredo-saas';
const SUB = `organizations/${SYNTHETIC_ORG_1}/subscriptions/current`;
const ENV_KEYS = [
  'MERCADOPAGO_SAAS_ACCESS_TOKEN',
  'MERCADOPAGO_WEBHOOK_SECRET',
  'MERCADOPAGO_BASE_URL',
  'BILLING_SANDBOX_ENABLED',
  'BILLING_ENFORCE_ALL_PLANS',
  'APP_URL',
];
const originalEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

before(async () => {
  h = await startFiscalIntegrationHarness();
  stub = installProviderStub();
});

beforeEach(async () => {
  await h.resetAndSeed();
  stub.reset();
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.MERCADOPAGO_SAAS_ACCESS_TOKEN = 'APP_USR-saas-sintetico';
  process.env.MERCADOPAGO_WEBHOOK_SECRET = SECRET;
  process.env.APP_URL = 'https://app.campopet.test';
  // Sem os termos publicados não há cobrança: a loja aceita o contrato antes de pagar.
  forgetContractingSettings();
  await h.db.doc('platformSettings/contracting').set({
    provider: {
      legalName: 'CampoPet Sistemas Ltda',
      document: '11222333000181',
      address: 'Rua das Flores, 100, Centro, Ribeirão Preto/SP',
      contactEmail: 'contato@campopet.test',
      contactPhone: '(16) 3600-0000',
      privacyContact: 'privacidade@campopet.test',
      forum: 'Ribeirão Preto/SP',
    },
    isEnabled: true,
    hasReadTerms: true,
    hasDataAddendum: true,
    isSameCompany: true,
  });
  await h.db.doc(SUB).update({ planId: 'starter', effectivePlanId: 'starter', addons: {} });
});

after(async () => {
  for (const k of ENV_KEYS) {
    if (originalEnv[k] === undefined) delete process.env[k];
    else process.env[k] = originalEnv[k];
  }
  stub.restore();
  await h.close();
});

const admin = SYNTHETIC_TOKENS.adminS1;

const CHECKOUT_LINK = 'https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=pref_1';

/** O Mercado Pago cria o link do Checkout Pro e, para os adicionais, o Pix. */
function mpCreates(pixId = 9001) {
  stub.handler = (c) => {
    if (c.method === 'POST' && c.url.endsWith('/checkout/preferences')) return { status: 201, body: { id: 'pref_1', init_point: CHECKOUT_LINK } };
    if (c.method === 'POST' && c.url.endsWith('/v1/payments')) {
      return { status: 201, body: { id: pixId, point_of_interaction: { transaction_data: { qr_code: '000201PIXOFICIAL', qr_code_base64: 'QQ==' } } } };
    }
    return undefined;
  };
}

function mpPayment(body: Record<string, unknown>, status = 200) {
  stub.handler = (c) => (c.method === 'GET' && /\/v1\/payments\/\d+$/.test(c.url) ? { status, body } : undefined);
}

/** Lê o termo do plano pedido, aceita quando ele é novo e abre a cobrança. */
async function checkout(extra: Record<string, unknown> = {}) {
  const body = { storeId: SYNTHETIC_STORE_1, targetPlanId: 'pro', billingCycle: 'monthly', paymentMethod: 'checkout_pro', ...extra };
  const plan = encodeSelection({ planId: body.targetPlanId as PlanId, billingCycle: body.billingCycle as 'monthly' | 'annual', addons: sanitizeAddons(extra.addons, body.targetPlanId as PlanId) });
  const asked = await h.request('GET', `/api/billing/terms?storeId=${SYNTHETIC_STORE_1}&plan=${plan}&method=${body.paymentMethod}`, { token: admin });
  const terms = asked.json?.terms as { hash: string; confirmations: string[] } | null | undefined;
  const acceptance = terms ? { termHash: terms.hash, confirmations: terms.confirmations.map(() => true), declaredName: 'Dona da Loja', jobTitle: 'Sócia' } : {};
  return h.request('POST', '/api/billing/checkout', { token: admin, body: { addons: {}, ...body, ...acceptance } });
}

const webhook = (id: number, headers: Record<string, string> = signedNotice(SECRET, String(id))) =>
  h.request('POST', '/api/webhooks/mercadopago', { headers, body: { type: 'payment', data: { id } } });

const subscription = async () => (await h.db.doc(SUB).get()).data() as Record<string, unknown>;

async function createLiveInvoice(extra: Record<string, unknown> = {}) {
  mpCreates();
  const res = await checkout(extra);
  assert.equal(res.status, 200, res.text);
  const invoice = res.json?.invoice as { id: string; amountBrl: number };
  const sent = stub.calls[0].body as { external_reference: string };
  return { invoice, reference: sent.external_reference };
}

test('SAAS-01: o plano é pago no Checkout Pro, com o link, o valor e a referência da fatura', async () => {
  mpCreates();
  const res = await checkout();
  assert.equal(res.status, 200, res.text);
  assert.equal(stub.calls[0].url, 'https://api.mercadopago.com/checkout/preferences');
  assert.equal(res.json?.checkoutMode, 'mercadopago_live');
  const invoice = res.json?.invoice as { id: string; amountBrl: number; checkoutUrl: string; status: string };
  assert.deepEqual([invoice.checkoutUrl, invoice.status], [CHECKOUT_LINK, 'pending']);
  const sent = stub.calls[0].body as { external_reference: string; items: Array<{ unit_price: number }>; expires: boolean };
  assert.equal(sent.external_reference, invoice.id);
  assert.match(sent.external_reference, /^[A-Za-z0-9_-]{1,64}$/, 'formato que o Mercado Pago aceita');
  assert.equal(sent.items.reduce((sum, i) => sum + i.unit_price, 0), invoice.amountBrl);
  assert.equal(sent.expires, true);
});

test('SAAS-02: falha do Mercado Pago devolve erro, sem QR Code falso nem fatura pendente', async () => {
  stub.handler = () => ({ status: 500, body: { message: 'internal' } });
  const res = await checkout();
  assert.equal(res.status, 502, res.text);
  assert.doesNotMatch(res.text, /000201|mp_sim_/);
  const invoices = await h.db.collection(`organizations/${SYNTHETIC_ORG_1}/invoices`).get();
  assert.equal(invoices.size, 0);
});

test('SAAS-03: loja real sem cobrança configurada não ativa plano de graça', async () => {
  delete process.env.MERCADOPAGO_SAAS_ACCESS_TOKEN;
  assert.equal((await checkout()).status, 503);
  assert.equal((await subscription()).planId, 'starter');
});

test('SAAS-04: fatura real pendente não pode ser confirmada como simulação', async () => {
  const { invoice } = await createLiveInvoice();
  delete process.env.MERCADOPAGO_SAAS_ACCESS_TOKEN;
  const res = await h.request('POST', '/api/billing/confirm-sandbox', {
    token: admin,
    body: { storeId: SYNTHETIC_STORE_1, invoiceId: invoice.id },
  });
  assert.equal(res.status, 403, res.text);
  assert.equal((await subscription()).planId, 'starter');
});

test('SAAS-05: rota de demonstração não muda o plano de loja real', async () => {
  const res = await h.request('POST', '/api/billing/simulate-demo-plan', {
    token: admin,
    body: { storeId: SYNTHETIC_STORE_1, planId: 'pro', addons: { addon_extra_store: 5 } },
  });
  assert.equal(res.status, 403, res.text);
  assert.equal((await subscription()).planId, 'starter');
});

test('SAAS-28: na demonstração, só quem apresenta troca o plano, e a troca termina sem erro', async () => {
  await h.db.doc('stores/demo_campopet').set({ name: 'CampoPet Demo', organizationId: 'org_demo_campopet', status: 'active', isDemo: true, ownerName: 'Demo', ownerEmail: 'demo@campopet.test' });
  const demoPlan = (token: string, planId: PlanId) =>
    h.request('POST', '/api/billing/simulate-demo-plan', { token, body: { storeId: 'demo_campopet', planId } });
  const visitor = h.addAccount({ uid: 'uid_visitante', email: 'visitante@campopet.test' });
  assert.equal((await demoPlan(visitor, 'pro')).status, 403);
  assert.equal(h.db.dumpDoc('stores/demo_campopet_filial2'), undefined);

  const presenter = h.addAccount({ uid: 'uid_geral', email: 'geral@campopet.test', super_admin: true });
  const activeStores = () => h.db.dumpDoc('organizations/org_demo_campopet/usageMeters/current')?.activeStoresCount;
  const pro = await demoPlan(presenter, 'pro');
  assert.equal(pro.status, 200, pro.text);
  assert.equal(activeStores(), 2);
  const starter = await demoPlan(presenter, 'starter');
  assert.equal(starter.status, 200, starter.text);
  assert.equal(activeStores(), 1);
});

test('SAAS-06: aviso "pendente" não impede a ativação quando o pagamento é aprovado depois', async () => {
  const { invoice, reference } = await createLiveInvoice();
  mpPayment({ status: 'pending', external_reference: reference, transaction_amount: invoice.amountBrl });
  assert.equal((await webhook(9001)).status, 200);
  assert.equal((await subscription()).planId, 'starter');
  mpPayment({ status: 'approved', external_reference: reference, transaction_amount: invoice.amountBrl });
  assert.equal((await webhook(9001)).status, 200);
  assert.equal((await subscription()).planId, 'pro');
  const replay = await webhook(9001);
  assert.equal(replay.json?.duplicate, true, replay.text);
});

test('SAAS-07: falha ao consultar o Mercado Pago pede reenvio em vez de perder o pagamento', async () => {
  const { invoice, reference } = await createLiveInvoice();
  mpPayment({}, 500);
  assert.ok((await webhook(9001)).status >= 500);
  mpPayment({ status: 'approved', external_reference: reference, transaction_amount: invoice.amountBrl });
  assert.equal((await webhook(9001)).status, 200);
  assert.equal((await subscription()).planId, 'pro');
});

test('SAAS-08: pagamento menor que a fatura não ativa o plano', async () => {
  const { reference } = await createLiveInvoice();
  mpPayment({ status: 'approved', external_reference: reference, transaction_amount: 1 });
  const res = await webhook(9001);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json?.reason, 'amount_mismatch');
  assert.equal((await subscription()).planId, 'starter');
});

test('SAAS-09: plano ativado vem da fatura gravada, não do texto da referência', async () => {
  const { invoice } = await createLiveInvoice({ targetPlanId: 'essential' });
  mpPayment({
    status: 'approved',
    external_reference: `${SYNTHETIC_ORG_1}::${invoice.id}::pro::annual`,
    transaction_amount: invoice.amountBrl,
  });
  assert.equal((await webhook(9001)).status, 200);
  const sub = await subscription();
  assert.equal(sub.planId, 'essential');
  assert.equal(sub.billingCycle, 'monthly');
});

test('SAAS-10: add-ons pagos na fatura são ativados e quantidades inválidas são descartadas', async () => {
  const { invoice, reference } = await createLiveInvoice({
    targetPlanId: 'starter',
    addons: { addon_fiscal: 1, addon_extra_register: -3, addon_extra_store: 'abc', inexistente: 2 },
  });
  assert.ok(Number.isFinite(invoice.amountBrl) && invoice.amountBrl > 0);
  mpPayment({ status: 'approved', external_reference: reference, transaction_amount: invoice.amountBrl });
  assert.equal((await webhook(9001)).status, 200);
  assert.deepEqual((await subscription()).addons, { addon_fiscal: 1 });
});

test('SAAS-11: com segredo configurado, webhook sem assinatura válida é recusado', async () => {
  const { invoice, reference } = await createLiveInvoice();
  mpPayment({ status: 'approved', external_reference: reference, transaction_amount: invoice.amountBrl });
  assert.equal((await webhook(9001, {})).status, 401);
  assert.equal((await webhook(9001, { 'x-signature': 'ts=1,v1=abc' })).status, 401);
  assert.equal((await subscription()).planId, 'starter');
});

test('SAAS-12: loja de demonstração continua simulando sem chamar o Mercado Pago', async () => {
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}`).update({ isDemo: true });
  const res = await checkout();
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json?.checkoutMode, 'sandbox_simulation');
  assert.equal(stub.calls.length, 0);
  const confirm = await h.request('POST', '/api/billing/confirm-sandbox', {
    token: admin,
    body: { storeId: SYNTHETIC_STORE_1, invoiceId: (res.json?.invoice as { id: string }).id },
  });
  assert.equal(confirm.status, 200, confirm.text);
  assert.equal((await subscription()).planId, 'pro');
});

test('SAAS-13: add-on com quantidade ou nome inválido é recusado sem corromper a assinatura', async () => {
  const send = (body: Record<string, unknown>) =>
    h.request('POST', '/api/billing/addons', { token: admin, body: { storeId: SYNTHETIC_STORE_1, ...body } });
  assert.equal((await send({ addonId: 'addon_extra_register', delta: 'abc' })).status, 400);
  assert.equal((await send({ addonId: 'nao_existe', delta: 1 })).status, 400);
  assert.deepEqual((await subscription()).addons, {});
});

// ----------------------------------------------------------------------------
// Vencimento, renovação, adicionais e troca de recorrência
// ----------------------------------------------------------------------------

const brDate = (offsetDays: number) =>
  new Date(Date.now() - 3 * 3_600_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);

const patchSubscription = async (data: Record<string, unknown>) => {
  await h.db.doc(SUB).update(data);
  invalidateOrganizationEntitlementCache();
};

/** Recurso do plano Pro: com o plano vencido, responde SUBSCRIPTION_INACTIVE. */
const usePaidFeature = () =>
  h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
    body: {
      clientTransactionId: `saas_${Math.random().toString(36).slice(2)}`,
      paymentMethod: 'dinheiro',
      items: [{ productId: 'prod_racao_01', variantId: 'var_racao_01', name: 'Ração', ncm: '23091000', cfop: '5102', unit: 'UN', qty: 1, unitPrice: 150 }],
    },
  });

/** Desliga na hora; para ligar, lê o resumo com o valor e confirma. */
const setAddon = async (addonId: string, delta: number) => {
  const send = (extra: Record<string, unknown> = {}) =>
    h.request('POST', '/api/billing/addons', { token: admin, body: { storeId: SYNTHETIC_STORE_1, addonId, delta, ...extra } });
  const asked = await send();
  const terms = asked.json?.terms as { hash: string } | undefined;
  return terms ? send({ termHash: terms.hash }) : asked;
};

const invoicesOf = async () =>
  (await h.db.collection(`organizations/${SYNTHETIC_ORG_1}/invoices`).get()).docs.map((d) => d.data() as Record<string, unknown>);

/** Simula o Mercado Pago: cria a recorrência `id`, responde às consultas e aceita alterações. */
function mpCard(id: string, answers: Record<string, Record<string, unknown>> = {}, putStatus = 200) {
  stub.handler = (c) => {
    if (c.method === 'POST' && c.url.endsWith('/preapproval')) {
      return { status: 201, body: { id, init_point: 'https://www.mercadopago.com.br/subscriptions/checkout?x=1' } };
    }
    if (c.method === 'PUT') return { status: putStatus, body: { ...c.body } };
    if (c.url.includes('/v1/payments/search')) return { status: 200, body: { results: [] } };
    const hit = Object.entries(answers).find(([path]) => c.url.endsWith(path));
    return hit ? { status: 200, body: hit[1] } : undefined;
  };
}

const event = (type: string, id: string | number) =>
  h.request('POST', '/api/webhooks/mercadopago', { headers: signedNotice(SECRET, String(id)), body: { type, data: { id } } });

/**
 * Cobrança automática de antes de o plano mensal ser pago só pelo cliente: a autorização já liberava o plano, e a fatura
 * ficava em aberto até a primeira cobrança. O site não cria mais, mas quem já tem continua.
 */
async function subscribeByCard(preapprovalId: string, planId = 'pro') {
  const { invoice, reference } = await createLiveInvoice({ targetPlanId: planId });
  const saved = h.db.doc(`organizations/${SYNTHETIC_ORG_1}/invoices/${invoice.id}`);
  await saved.update({ paymentMethod: 'cartao_recorrente', mpPreapprovalId: preapprovalId });
  const charge = { status: 'approved', external_reference: reference, transaction_amount: invoice.amountBrl };
  mpCard(preapprovalId, { '/v1/payments/1': charge });
  assert.equal((await webhook(1)).status, 200);
  const none = FieldValue.delete();
  await saved.update({ status: 'pending', paidAt: none, paidAtMs: none, mpPaymentId: none, paidBy: none, chargeIds: none });
  await h.db.doc('billingWebhooks/saas_v1_payments_1').delete();
  const authorized = { status: 'authorized', external_reference: reference, auto_recurring: { transaction_amount: invoice.amountBrl } };
  mpCard(preapprovalId, { [`/preapproval/${preapprovalId}`]: authorized });
  stub.calls = [];
  return { invoice, reference };
}

const payByPix = async (id: number, extra: Record<string, unknown> = {}) => {
  stub.calls = [];
  const { invoice, reference } = await createLiveInvoice(extra);
  mpCard('', { [`/v1/payments/${id}`]: { status: 'approved', external_reference: reference, transaction_amount: invoice.amountBrl } });
  assert.equal((await webhook(id)).status, 200);
  return invoice;
};

test('SAAS-14: plano pago vence, tem 5 dias úteis de tolerância e depois bloqueia até renovar', async () => {
  await payByPix(9101);
  assert.equal((await usePaidFeature()).status, 201);
  await patchSubscription({ currentPeriodEnd: brDate(-3) });
  assert.equal((await usePaidFeature()).status, 201, 'dentro da tolerância');
  await patchSubscription({ currentPeriodEnd: brDate(-15) });
  const blocked = await usePaidFeature();
  assert.equal(blocked.status, 403, blocked.text);
  assert.equal(blocked.json?.error, 'SUBSCRIPTION_INACTIVE');
  await payByPix(9102);
  assert.equal((await usePaidFeature()).status, 201, 'renovação libera na hora');
  assert.ok(String((await subscription()).currentPeriodEnd) > brDate(26));
});

/** Uso de um recurso do plano no último segundo da tolerância e no segundo seguinte, com o relógio do servidor em cada hora. */
async function useAroundLastDay(t: TestContext, lastDay: string) {
  const end = Date.parse(`${lastDay}T23:59:59-03:00`);
  const answers = [];
  for (const now of [end, end + 1_000]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now });
    invalidateOrganizationEntitlementCache();
    const res = await usePaidFeature();
    answers.push(res.status === 201 ? 'funciona' : res.json?.error);
  }
  t.mock.timers.reset();
  return answers;
}

test('SAAS-29: o servidor bloqueia o mensal depois de 5 dias úteis e o anual depois de 15', async (t) => {
  await payByPix(9127);
  const cases: [Record<string, unknown>, string][] = [
    [{ billingCycle: 'monthly', currentPeriodEnd: '2027-03-31' }, '2027-04-07'],
    [{ billingCycle: 'monthly', currentPeriodEnd: '2026-12-30' }, '2027-01-07'],
    [{ billingCycle: 'annual', currentPeriodEnd: '2027-03-31' }, '2027-04-22'],
    [{ billingCycle: 'annual', currentPeriodEnd: '2027-03-31', mpPreapprovalId: 'pre_anual', nextChargeOn: '2027-03-19' }, '2027-04-22'],
  ];
  for (const [data, lastDay] of cases) {
    await patchSubscription(data);
    assert.deepEqual(await useAroundLastDay(t, lastDay), ['funciona', 'SUBSCRIPTION_INACTIVE'], JSON.stringify(data));
  }
});

test('SAAS-15: plano antigo sem pagamento registrado não é bloqueado na atualização', async () => {
  await patchSubscription({ planId: 'pro', effectivePlanId: 'pro', status: 'active', currentPeriodEnd: '2026-01-10' });
  assert.equal((await usePaidFeature()).status, 201);
  process.env.BILLING_ENFORCE_ALL_PLANS = 'true';
  invalidateOrganizationEntitlementCache();
  assert.equal((await usePaidFeature()).json?.error, 'SUBSCRIPTION_INACTIVE');
});

test('SAAS-16: renovar antes do vencimento soma ao período em curso', async () => {
  await payByPix(9103);
  await patchSubscription({ currentPeriodEnd: brDate(10) });
  await payByPix(9104);
  const end = String((await subscription()).currentPeriodEnd);
  assert.ok(end >= brDate(37) && end <= brDate(42), end);
});

test('SAAS-17: adicional só é liberado depois do Pix proporcional aos dias que faltam', async () => {
  await payByPix(9105, { targetPlanId: 'starter' });
  await patchSubscription({ currentPeriodEnd: brDate(14) });
  const periodEnd = (await subscription()).currentPeriodEnd;
  stub.reset();
  mpCreates(9106);
  const res = await setAddon('addon_extra_register', 1);
  assert.equal(res.status, 200, res.text);
  const invoice = res.json?.invoice as { amountBrl: number };
  const monthly = ADDON_CATALOG.addon_extra_register.monthlyPriceBrl;
  assert.equal(invoice.amountBrl, Math.round(((monthly * 15) / 30) * 100) / 100);
  assert.deepEqual((await subscription()).addons, {});
  const reference = (stub.calls[0].body as { external_reference: string }).external_reference;
  mpPayment({ status: 'approved', external_reference: reference, transaction_amount: invoice.amountBrl });
  await webhook(9106);
  await webhook(9106);
  const sub = await subscription();
  assert.deepEqual([sub.addons, sub.planId, sub.currentPeriodEnd], [{ addon_extra_register: 1 }, 'starter', periodEnd]);
});

test('SAAS-27: adicional contratado no dia do plano custa um mês, mesmo quando o mês tem 31 dias', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-05T15:00:00Z') });
  await payByPix(9127, { targetPlanId: 'starter' });
  assert.equal((await subscription()).currentPeriodEnd, '2027-02-05');
  mpCreates(9128);
  const monthly = ADDON_CATALOG.addon_extra_register.monthlyPriceBrl;
  const priceNow = async () => ((await setAddon('addon_extra_register', 1)).json?.invoice as { amountBrl: number }).amountBrl;
  assert.equal(await priceNow(), monthly);
  // 46 dias até o vencimento: um mês e meio, sem arredondar para dois.
  await patchSubscription({ currentPeriodEnd: '2027-02-19' });
  assert.equal(await priceNow(), Math.round(((monthly * 46) / 30) * 100) / 100);
});

test('SAAS-18: com cartão, ligar e desligar adicional muda o valor cobrado por mês', async () => {
  const { invoice, reference } = await subscribeByCard('pre_card_18', 'starter');
  mpCard('pre_card_18');
  const send = stub.handler;
  stub.handler = (c) =>
    c.url.endsWith('/v1/payments') ? { status: 201, body: { id: 9118, point_of_interaction: { transaction_data: { qr_code: '0002' } } } } : send(c);
  stub.calls = [];
  const res = await setAddon('addon_extra_register', 1);
  const addonInvoice = res.json?.invoice as { amountBrl: number };
  const addonRef = (stub.calls[0].body as { external_reference: string }).external_reference;
  mpCard('pre_card_18', { '/v1/payments/9118': { status: 'approved', external_reference: addonRef, transaction_amount: addonInvoice.amountBrl } });
  stub.calls = [];
  assert.equal((await event('payment', 9118)).status, 200);
  const put = stub.calls.find((c) => c.method === 'PUT');
  assert.equal(put?.url, 'https://api.mercadopago.com/preapproval/pre_card_18');
  const monthly = ADDON_CATALOG.addon_extra_register.monthlyPriceBrl;
  assert.deepEqual(put?.body, { auto_recurring: { transaction_amount: Math.round((invoice.amountBrl + monthly) * 100) / 100, currency_id: 'BRL' } });

  mpCard('pre_card_18', {}, 500);
  assert.equal((await setAddon('addon_extra_register', -1)).status, 502);
  assert.deepEqual((await subscription()).addons, { addon_extra_register: 1 }, 'falha no Mercado Pago não retira o adicional');
  mpCard('pre_card_18');
  assert.equal((await setAddon('addon_extra_register', -1)).status, 200);
  assert.deepEqual((await subscription()).addons, {});
  assert.ok(reference);
});

test('SAAS-19: trocar de plano cancela a recorrência antiga e repete se o Mercado Pago falhar', async () => {
  await subscribeByCard('pre_old', 'starter');
  mpCard('pre_new');
  stub.calls = [];
  const res = await checkout({ targetPlanId: 'pro', billingCycle: 'annual' });
  const invoice = res.json?.invoice as { amountBrl: number };
  const reference = (stub.calls[0].body as { external_reference: string }).external_reference;
  const answers = {
    '/v1/payments/9119': { status: 'approved', external_reference: reference, transaction_amount: invoice.amountBrl },
  };
  mpCard('pre_new', answers, 500);
  assert.equal((await event('payment', 9119)).status, 500, 'pede reenvio');
  assert.deepEqual([(await subscription()).planId, (await subscription()).preapprovalsToCancel], ['pro', ['pre_old']]);
  mpCard('pre_new', answers);
  stub.calls = [];
  assert.equal((await event('payment', 9119)).status, 200);
  const puts = stub.calls.filter((c) => c.method === 'PUT');
  assert.deepEqual(puts.map((c) => [c.url, c.body]), [['https://api.mercadopago.com/preapproval/pre_old', { status: 'cancelled' }]]);
  const sub = await subscription();
  assert.deepEqual([sub.planId, sub.mpPreapprovalId, sub.preapprovalsToCancel], ['pro', 'pre_new', []]);
});

test('SAAS-20: cobrança mensal do cartão renova uma vez só, mesmo com dois avisos', async () => {
  const { invoice, reference } = await subscribeByCard('pre_20');
  const charge = (id: number) => ({
    [`/authorized_payments/77${id}`]: { status: 'processed', external_reference: reference, transaction_amount: invoice.amountBrl, payment: { id, status: 'approved' } },
    [`/v1/payments/${id}`]: { status: 'approved', external_reference: reference, transaction_amount: invoice.amountBrl },
  });
  const end = async () => String((await subscription()).currentPeriodEnd);
  const first = await end();
  mpCard('pre_20', charge(201));
  await event('subscription_authorized_payment', 77201);
  await event('payment', 201);
  assert.equal(await end(), first, 'a primeira cobrança é do período já liberado');
  await patchSubscription({ currentPeriodEnd: brDate(0) });
  mpCard('pre_20', charge(202));
  await event('subscription_authorized_payment', 77202);
  const renewed = await end();
  assert.ok(renewed > brDate(26), renewed);
  await event('payment', 202);
  assert.equal(await end(), renewed);
  assert.equal((await invoicesOf()).filter((i) => i.status === 'paid').length, 2);
});

test('SAAS-21: cobrança de recorrência já trocada não muda o plano e fica marcada para devolução', async () => {
  const old = await subscribeByCard('pre_21', 'starter');
  await payByPix(9121);
  assert.equal((await subscription()).planId, 'pro');
  assert.ok(stub.calls.some((c) => c.method === 'PUT' && c.url.endsWith('/preapproval/pre_21')), 'Pix encerra o cartão');
  await h.db.doc(`organizations/${SYNTHETIC_ORG_1}/invoices/${old.invoice.id}`).update({ chargeIds: ['300'] });
  mpCard('pre_21', { '/v1/payments/301': { status: 'approved', external_reference: old.reference, transaction_amount: old.invoice.amountBrl } });
  assert.equal((await event('payment', 301)).status, 200);
  assert.equal((await subscription()).planId, 'pro');
  assert.deepEqual((await invoicesOf()).filter((i) => i.status === 'refund_required').map((i) => i.mpPaymentId), ['301']);
});

test('SAAS-22: recorrência cancelada no Mercado Pago mantém o período pago e fica registrada', async () => {
  const { invoice, reference } = await subscribeByCard('pre_22');
  mpCard('pre_22', { '/v1/payments/2201': { status: 'approved', external_reference: reference, transaction_amount: invoice.amountBrl } });
  await event('payment', 2201);
  mpCard('pre_22', { '/preapproval/pre_22': { status: 'cancelled', external_reference: reference } });
  assert.equal((await event('subscription_preapproval', 'pre_22')).status, 200);
  const sub = await subscription();
  assert.deepEqual([sub.planId, sub.status, sub.recurrenceStatus], ['pro', 'active', 'cancelled']);
  mpCard('pre_22', { '/preapproval/pre_22': { status: 'authorized', external_reference: reference, auto_recurring: { transaction_amount: 9999 } } });
  await event('subscription_preapproval', 'pre_22');
  assert.equal((await subscription()).recurrenceStatus, undefined, 'recorrência reativada');
});

test('SAAS-26: cartão autorizado que nunca pagou devolve a loja ao plano anterior quando a recorrência é cancelada', async () => {
  const { invoice, reference } = await subscribeByCard('pre_26');
  assert.equal((await subscription()).planId, 'pro');
  mpCard('pre_26', { '/preapproval/pre_26': { status: 'cancelled', external_reference: reference } });
  assert.equal((await event('subscription_preapproval', 'pre_26')).status, 200);
  assert.deepEqual([(await subscription()).planId, (await subscription()).status], ['starter', 'active']);
  assert.equal((await invoicesOf()).find((i) => i.id === invoice.id)?.status, 'failed');
});

test('SAAS-23: se a cópia do plano para as lojas falhar, nada é ativado e o reenvio do aviso conclui uma vez só', async () => {
  const { invoice, reference } = await createLiveInvoice();
  mpPayment({ status: 'approved', external_reference: reference, transaction_amount: invoice.amountBrl });
  const storePlan = async () => ((await h.db.doc(`stores/${SYNTHETIC_STORE_1}`).get()).data() as Record<string, unknown>).plan;
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}`).update({ plan: 'starter' });
  const before = await subscription();

  h.db.failNextCommitPathSubstring = `stores/${SYNTHETIC_STORE_1}`;
  assert.equal((await webhook(9001)).status, 500, 'o erro faz o Mercado Pago reenviar');
  assert.equal(await storePlan(), 'starter');
  assert.deepEqual(await subscription(), before, 'assinatura e lojas mudam juntas');

  assert.equal((await webhook(9001)).status, 200);
  assert.deepEqual([await storePlan(), (await subscription()).planId], ['pro', 'pro']);
  const end = (await subscription()).currentPeriodEnd;
  await webhook(9001);
  assert.equal((await subscription()).currentPeriodEnd, end, 'o mesmo pagamento não soma outro mês');
});

test('SAAS-24: renovação, adicional e aviso repetido não reativam loja suspensa; contratar um plano reativa', async () => {
  const store = async () => ((await h.db.doc(`stores/${SYNTHETIC_STORE_1}`).get()).data() as Record<string, unknown>).status;
  const { invoice, reference } = await subscribeByCard('pre_card_24', 'starter');
  const charge = { status: 'approved', external_reference: reference, transaction_amount: invoice.amountBrl };
  mpCard('pre_card_24', {
    '/preapproval/pre_card_24': { status: 'authorized', external_reference: reference, auto_recurring: { transaction_amount: invoice.amountBrl } },
    '/v1/payments/9124': charge,
    '/v1/payments/9128': charge,
  });
  const suspend = () => h.db.doc(`stores/${SYNTHETIC_STORE_1}`).update({ status: 'suspended' });

  await suspend();
  const replay = await event('subscription_preapproval', 'pre_card_24');
  assert.deepEqual([replay.status, replay.json?.reason], [200, 'card_authorized'], replay.text);
  assert.equal((await event('payment', 9124)).status, 200);
  assert.equal(await store(), 'suspended', 'o aviso repetido não muda a loja');

  const end = (await subscription()).currentPeriodEnd;
  assert.equal((await event('payment', 9128)).status, 200);
  assert.notEqual((await subscription()).currentPeriodEnd, end, 'a mensalidade do cartão renova o período');
  assert.equal(await store(), 'suspended');

  const addon = { id: 'inv_addon24', kind: 'addon', planId: 'starter', billingCycle: 'monthly', addons: { addon_extra_register: 1 }, amountBrl: 10, status: 'pending', issuedAt: '2026-01-01' };
  await h.db.doc(`organizations/${SYNTHETIC_ORG_1}/invoices/inv_addon24`).set({ ...addon, organizationId: SYNTHETIC_ORG_1, description: 'Adicional', paymentMethod: 'pix' });
  mpCard('pre_card_24', { '/v1/payments/9125': { status: 'approved', external_reference: `${SYNTHETIC_ORG_1}::inv_addon24`, transaction_amount: 10 } });
  assert.equal((await event('payment', 9125)).status, 200);
  assert.deepEqual((await subscription()).addons, { addon_extra_register: 1 });
  assert.equal(await store(), 'suspended');

  await h.db.doc(`stores/${SYNTHETIC_STORE_1}`).update({ status: 'active' });
  stub.reset();
  const pro = await createLiveInvoice();
  await suspend();
  mpPayment({ status: 'approved', external_reference: pro.reference, transaction_amount: pro.invoice.amountBrl });
  await webhook(9001);
  assert.equal(await store(), 'active');
});

test('SAAS-25: adicional pago junto com a troca de plano não devolve a loja ao plano antigo', async () => {
  await payByPix(9126, { targetPlanId: 'starter' });
  const addon = { id: 'inv_addon25', organizationId: SYNTHETIC_ORG_1, kind: 'addon', planId: 'starter', billingCycle: 'monthly', addons: { addon_extra_register: 1 }, description: 'Adicional', amountBrl: 10, status: 'pending', paymentMethod: 'pix', issuedAt: '2026-01-01' };
  await h.db.doc(`organizations/${SYNTHETIC_ORG_1}/invoices/inv_addon25`).set(addon);
  mpPayment({ status: 'approved', external_reference: `${SYNTHETIC_ORG_1}::inv_addon25`, transaction_amount: 10 });
  // A troca para o Pro termina enquanto a cópia do adicional lê as lojas.
  const listEntries = h.db.listEntries.bind(h.db);
  h.db.listEntries = (path, isGroup) => {
    const found = listEntries(path, isGroup);
    if (path === 'stores') {
      h.db.listEntries = listEntries;
      h.db.writeDoc(SUB, 'set', { planId: 'pro', effectivePlanId: 'pro' }, true);
      h.db.writeDoc(`stores/${SYNTHETIC_STORE_1}`, 'set', { plan: 'pro' }, true);
    }
    return found;
  };
  assert.equal((await webhook(9127)).status, 200);
  assert.equal(((await h.db.doc(`stores/${SYNTHETIC_STORE_1}`).get()).data() as Record<string, unknown>).plan, 'pro');
  assert.deepEqual((await subscription()).addons, { addon_extra_register: 1 });
});
