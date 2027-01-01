/** Adicionais e renovação: ninguém usa sem pagar, e quem pagou não perde dias nem dinheiro. */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test, { after, before, beforeEach, type TestContext } from 'node:test';
import { FieldValue } from 'firebase-admin/firestore';
import { FakeMercadoPago, signedNotice } from './fakeMercadoPago.ts';
import {
  startFiscalIntegrationHarness,
  SYNTHETIC_ORG_1,
  SYNTHETIC_STORE_1,
  SYNTHETIC_TOKENS,
  type FiscalIntegrationHarness,
} from './harness.ts';
import { installProviderStub, type ProviderStub } from './providerStub.ts';
import { forgetContractingSettings } from '../../server/contractingSettings.ts';
import { invalidateOrganizationEntitlementCache } from '../../server/entitlementGuard.ts';
import { encodeSelection, type PlanSelection } from '../../src/lib/contracting.ts';
import { computeCnpjCheckDigits } from '../../src/lib/fiscalIdentifiers.ts';

type Json = Record<string, unknown>;

let h: FiscalIntegrationHarness;
let stub: ProviderStub;
let mp: FakeMercadoPago;
let superAdmin: string;
let visitor: string;
let visitorUid: string;

const SECRET = 'segredo-do-painel';
const cnpjOf = (base12: string) => base12 + computeCnpjCheckDigits(base12);
const NEW_CNPJ = cnpjOf('556667770001');
const OTHER_CNPJ = cnpjOf('778889990001');
const ENV: Record<string, string | undefined> = {
  MERCADOPAGO_SAAS_ACCESS_TOKEN: 'APP_USR-saas-sintetico',
  MERCADOPAGO_WEBHOOK_SECRET: SECRET,
  APP_URL: 'https://app.campopet.test',
  MERCADOPAGO_BASE_URL: undefined,
  BILLING_SANDBOX_ENABLED: undefined,
  BILLING_ENFORCE_ALL_PLANS: undefined,
};
const originalEnv = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
const setEnv = (values: Record<string, string | undefined>) => {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};

const PROVIDER = {
  legalName: 'Prestadora Sintética Ltda',
  document: '11.444.777/0001-61',
  address: 'Rua das Flores, 100, Centro, Ribeirão Preto/SP, CEP 14010-000',
  contactEmail: 'contato@campopet.test',
  contactPhone: '(16) 3600-0000',
  privacyContact: 'privacidade@campopet.test',
  forum: 'Ribeirão Preto/SP',
};
const SETTINGS = { provider: PROVIDER, isEnabled: true, hasReadTerms: true, hasDataAddendum: true, isSameCompany: true };
const ESSENTIAL: PlanSelection = { planId: 'starter', billingCycle: 'monthly', addons: {} };

before(async () => {
  h = await startFiscalIntegrationHarness();
  stub = installProviderStub();
  superAdmin = h.addAccount({ uid: 'uid_super', email: 'super@campopet.test' });
});

beforeEach(async () => {
  await h.resetAndSeed();
  setEnv(ENV);
  forgetContractingSettings();
  invalidateOrganizationEntitlementCache();
  mp = new FakeMercadoPago();
  stub.reset();
  stub.handler = mp.handle;
  await h.db.doc('users/uid_super').set({ uid: 'uid_super', role: 'super_admin', active: true, storeId: '' });
  // Uma conta por teste: o limite de pedidos por hora é por conta.
  visitorUid = `uid_novo_${crypto.randomBytes(4).toString('hex')}`;
  visitor = h.addAccount({ uid: visitorUid, email: `${visitorUid}@gmail.test`, name: 'Marina Prado' });
});

after(async () => {
  setEnv(originalEnv);
  stub.restore();
  await h.close();
});

const at = (t: TestContext, iso: string) => {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date'], now: new Date(iso) });
};

const openContracting = async (extra: Json = {}) => {
  const res = await h.request('PUT', '/api/super-admin/contracting', { token: superAdmin, body: { ...SETTINGS, ...extra } });
  assert.equal(res.status, 200, res.text);
};

const read = async (path: string) => (await h.db.doc(path).get()).data() as Json | undefined;
const readAll = async (path: string) => (await h.db.collection(path).get()).docs.map((d) => ({ id: d.id, ...(d.data() as Json) }) as Json);
const openIssues = async () => (await readAll('billingIssues')).filter((i) => i.isOpen);

interface Terms { hash: string; text: string; annex: string; confirmations: string[] }

async function acceptanceOf(terms: Terms): Promise<Json> {
  return { termHash: terms.hash, confirmations: terms.confirmations.map(() => true), declaredName: 'Marina Prado', jobTitle: 'Sócia' };
}

const COMPANY = { legalName: 'Pet Center Prado Ltda', storeName: 'Pet Center Prado', cnpj: NEW_CNPJ, cityCode: '3543402', contactPhone: '16999990000' };

async function publicTerms(selection: PlanSelection) {
  const res = await h.request('GET', `/api/public/contract-terms?plan=${encodeSelection(selection)}`);
  assert.equal(res.status, 200, res.text);
  return res.json?.terms as Terms;
}

async function contract(selection: PlanSelection = ESSENTIAL, extra: { company?: Json; token?: string } = {}) {
  const terms = await publicTerms(selection);
  return h.request('POST', '/api/contracts', {
    token: extra.token || visitor,
    headers: { 'user-agent': 'Navegador de teste', 'x-forwarded-for': `203.0.113.${crypto.randomInt(1, 250)}` },
    body: { ...selection, company: { ...COMPANY, ...extra.company }, ...(await acceptanceOf(terms)) },
  });
}

const notice = (type: string, id: string, data: Json = {}) =>
  h.request('POST', '/api/webhooks/mercadopago', { headers: signedNotice(SECRET, id), body: { type, data: { id, ...data } } });

/** O comprador paga: no plano anual, autoriza a cobrança automática antes, e o Mercado Pago cobra em seguida. */
async function payFirst(invoiceId: string) {
  const recurrence = [...mp.preapprovals.values()].find((p) => p.external_reference === invoiceId);
  if (recurrence) {
    recurrence.status = 'authorized';
    assert.equal((await notice('subscription_preapproval', recurrence.id)).status, 200);
  }
  const payment = mp.pay(invoiceId);
  const answer = await notice('payment', payment.id);
  assert.equal(answer.status, 200, answer.text);
  return payment;
}

/** Plano anual comprado antes da cobrança automática: 12 meses pagos de uma vez, que vão até o fim sem renovar sozinhos. */
async function payOnce(organizationId: string, invoiceId: string) {
  const none = FieldValue.delete();
  await h.db.doc(`organizations/${organizationId}/invoices/${invoiceId}`).update({ paymentMethod: 'checkout_pro', mpPreapprovalId: none, cardAuthorizedAt: none });
  await h.db.doc(`organizations/${organizationId}/subscriptions/current`).update({ mpPreapprovalId: none });
}

/** Contrata, paga e devolve os dados da loja criada. */
async function contractAndPay(selection: PlanSelection = ESSENTIAL, company: Json = {}) {
  const res = await contract(selection, { company });
  assert.equal(res.status, 200, res.text);
  const contractId = String(res.json?.contractId);
  const saved = (await read(`contracts/${contractId}`)) as Json;
  const payment = await payFirst(String(saved.invoiceId));
  const { organizationId, storeId, invoiceId } = saved as { organizationId: string; storeId: string; invoiceId: string };
  return { contractId, organizationId, storeId, invoiceId, payment };
}

const subscriptionOf = async (organizationId: string) => (await read(`organizations/${organizationId}/subscriptions/current`)) as Json;
const post = (path: string, token: string, body: Json) => h.request('POST', path, { token, body });
const PRO: PlanSelection = { planId: 'pro', billingCycle: 'monthly', addons: {} };
const ANNUAL: PlanSelection = { ...ESSENTIAL, billingCycle: 'annual' };

/** Abre um pedido na loja que já existe, com o aceite quando o termo é novo. */
async function order(storeId: string, selection: PlanSelection, extra: Json = {}, token = visitor) {
  const asked = await h.request('GET', `/api/billing/terms?storeId=${storeId}&plan=${encodeSelection(selection)}`, { token });
  const terms = asked.json?.terms as Terms | null;
  const res = await post('/api/billing/checkout', token, {
    storeId,
    targetPlanId: selection.planId,
    billingCycle: selection.billingCycle,
    addons: selection.addons,
    ...(terms ? await acceptanceOf(terms) : {}),
    ...extra,
  });
  assert.equal(res.status, 200, res.text);
  return { ...(res.json?.invoice as { id: string; amountBrl: number; mpPreapprovalId?: string }), contractId: res.json?.contractId as string | undefined };
}

async function orderAndPay(storeId: string, selection: PlanSelection) {
  const invoice = await order(storeId, selection);
  return { ...invoice, payment: await payFirst(invoice.id) };
}

/** Compra um módulo por Pix. O pagamento já sai aprovado, mas o aviso dele fica para o teste mandar. */
async function buyAddon(storeId: string, addonId: string) {
  const asked = await post('/api/billing/addons', visitor, { storeId, addonId, delta: 1 });
  assert.equal(asked.status, 200, asked.text);
  const res = await post('/api/billing/addons', visitor, { storeId, addonId, delta: 1, termHash: (asked.json?.terms as { hash: string }).hash });
  assert.equal(res.status, 200, res.text);
  const { id, amountBrl } = res.json?.invoice as { id: string; amountBrl: number };
  const payment = [...mp.payments.values()].find((p) => p.external_reference === id)!;
  payment.status = 'approved';
  return { id, amountBrl, payment };
}

const withdraw = (storeId: string, invoiceId: string) => post('/api/billing/withdraw', visitor, { storeId, invoiceId });
const FISCAL: PlanSelection['addons'] = { addon_fiscal: 1 };

/** O que a loja tem: adicionais e até quando. */
async function planOf(organizationId: string) {
  const sub = await subscriptionOf(organizationId);
  return [sub.addons, sub.currentPeriodEnd];
}

test('PAG-01: renovar antes do vencimento com um adicional novo pede para contratar o adicional primeiro', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId, invoiceId } = await contractAndPay(ANNUAL);
  await payOnce(organizationId, invoiceId);
  at(t, '2027-02-10T15:00:00Z');
  const renewal = { ...ANNUAL, addons: FISCAL };
  const terms = await h.request('GET', `/api/billing/terms?storeId=${storeId}&plan=${encodeSelection(renewal)}`, { token: visitor });
  assert.deepEqual([terms.status, terms.json?.error], [409, 'ADDON_BEFORE_RENEWAL']);
  const direct = await post('/api/billing/checkout', visitor, { storeId, targetPlanId: 'starter', billingCycle: 'annual', addons: FISCAL });
  assert.equal(direct.json?.error, 'ADDON_BEFORE_RENEWAL', 'o servidor recusa também sem passar pelo termo');
  assert.deepEqual(await planOf(organizationId), [{}, '2028-02-01']);

  // Contratado antes, ele entra na renovação.
  const addon = await buyAddon(storeId, 'addon_fiscal');
  assert.equal((await notice('payment', addon.payment.id)).status, 200);
  await orderAndPay(storeId, renewal);
  assert.deepEqual(await planOf(organizationId), [FISCAL, '2029-02-01']);
});

test('PAG-02: renovar sem um adicional já pago devolve os dias dele no plano', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId, invoiceId } = await contractAndPay({ ...ANNUAL, addons: FISCAL });
  await payOnce(organizationId, invoiceId);
  at(t, '2027-02-10T15:00:00Z');
  await orderAndPay(storeId, ANNUAL);
  // 356 dias de R$ 89,90 num plano de R$ 63,60 por mês são 503 dias, mais o ano da renovação.
  assert.deepEqual(await planOf(organizationId), [{}, '2030-06-18']);
  assert.equal((await subscriptionOf(organizationId)).addonDays, 503);
  const first = (await read(`organizations/${organizationId}/invoices/${invoiceId}`)) as Json;
  assert.deepEqual(first.convertedAddons, FISCAL, 'a compra marca que o adicional já virou dias');
});

test('PAG-03: comprar um adicional cancela a renovação que ficou em aberto sem ele', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId, invoiceId } = await contractAndPay(ANNUAL);
  await payOnce(organizationId, invoiceId);
  const renewal = await order(storeId, ANNUAL);
  const addon = await buyAddon(storeId, 'addon_fiscal');
  assert.equal((await notice('payment', addon.payment.id)).status, 200);
  assert.equal((await read(`organizations/${organizationId}/invoices/${renewal.id}`))?.status, 'canceled');
  // Quem ainda conseguir pagar o link antigo recebe de volta e não perde o adicional.
  await notice('payment', mp.pay(renewal.id).id);
  assert.deepEqual(await planOf(organizationId), [FISCAL, '2028-02-01']);
  assert.deepEqual((await openIssues()).map((i) => i.amountBrl), [renewal.amountBrl]);
});

test('PAG-04: Pix do adicional pago depois da renovação ou da troca de plano volta para a loja', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  for (const [next, cnpj, end] of [[ESSENTIAL, NEW_CNPJ, '2027-04-01'], [PRO, OTHER_CNPJ, '']] as const) {
    at(t, '2027-02-01T15:00:00Z');
    if (cnpj === OTHER_CNPJ) {
      visitorUid = `uid_novo_${crypto.randomBytes(4).toString('hex')}`;
      visitor = h.addAccount({ uid: visitorUid, email: `${visitorUid}@gmail.test`, name: 'Marina Prado' });
    }
    const { organizationId, storeId } = await contractAndPay(ESSENTIAL, { cnpj });
    at(t, '2027-02-20T15:00:00Z');
    const addon = await buyAddon(storeId, 'addon_fiscal');
    await orderAndPay(storeId, next);
    assert.equal((await notice('payment', addon.payment.id)).status, 200);
    const sub = await subscriptionOf(organizationId);
    assert.deepEqual(sub.addons, {}, 'o Pix de poucos dias não libera o período novo');
    if (end) assert.equal(sub.currentPeriodEnd, end);
    assert.ok((await openIssues()).some((i) => i.invoiceId === addon.id && i.amountBrl === addon.amountBrl), 'a devolução fica em aberto');
  }
});

test('PAG-05: desistir do adicional não tira o que a renovação já pagou por ele', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId, invoiceId } = await contractAndPay(ANNUAL);
  await payOnce(organizationId, invoiceId);
  const addon = await buyAddon(storeId, 'addon_fiscal');
  await notice('payment', addon.payment.id);
  at(t, '2027-02-02T15:00:00Z');
  await orderAndPay(storeId, { ...ANNUAL, addons: FISCAL });
  assert.equal((await withdraw(storeId, addon.id)).status, 200);
  // Os 366 dias que a renovação pagou, a R$ 89,90, viram 517 dias do plano de R$ 63,60.
  assert.deepEqual(await planOf(organizationId), [{}, '2030-07-03']);
  assert.deepEqual(mp.refunds.map((r) => r.amountBrl), [addon.amountBrl]);
});

test('PAG-06: desistir da renovação feita no fim do mês volta ao vencimento certo', async (t) => {
  await openContracting();
  at(t, '2026-12-31T15:00:00Z');
  const { organizationId, storeId } = await contractAndPay();
  assert.equal((await subscriptionOf(organizationId)).currentPeriodEnd, '2027-01-31');
  const renewal = await orderAndPay(storeId, ESSENTIAL);
  assert.equal((await subscriptionOf(organizationId)).currentPeriodEnd, '2027-02-28');
  assert.equal((await withdraw(storeId, renewal.id)).status, 200);
  assert.equal((await subscriptionOf(organizationId)).currentPeriodEnd, '2027-01-31', 'antes voltava para 28/01');
});

test('PAG-07: na virada do mês, a nota contada por outro pedido não é apagada', async () => {
  const ref = h.db.doc(`organizations/${SYNTHETIC_ORG_1}/usageMeters/current`);
  await ref.update({ periodKey: '2020-01', fiscalDocumentsCount: 90 });
  const open = () => h.request('GET', `/api/org/billing?storeId=${SYNTHETIC_STORE_1}`, { token: SYNTHETIC_TOKENS.adminS1 });
  const { runTransaction } = h.db;
  // Entre a leitura e a gravação deste pedido, outro vira o mês e conta uma nota.
  const month = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }).slice(0, 7);
  let hasRaced = false;
  h.db.runTransaction = (async (...args: Parameters<typeof runTransaction>) => {
    if (!hasRaced) {
      hasRaced = true;
      await ref.update({ periodKey: month, fiscalDocumentsCount: 1 });
    }
    return runTransaction.apply(h.db, args);
  }) as typeof runTransaction;
  try {
    assert.equal((await open()).status, 200);
  } finally {
    h.db.runTransaction = runTransaction;
  }
  assert.equal(hasRaced, true);
  assert.equal((await ref.get()).data()?.fiscalDocumentsCount, 1);
});
