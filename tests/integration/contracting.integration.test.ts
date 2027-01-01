/**
 * Contratação pelo site: termos, aceite, Checkout Pro, criação da loja, desistência, cancelamento e contestação.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { inflateSync } from 'node:zlib';
import test, { after, before, beforeEach, type TestContext } from 'node:test';
import { FieldValue } from 'firebase-admin/firestore';
import { FakeMercadoPago, signedNotice } from './fakeMercadoPago.ts';
import {
  startFiscalIntegrationHarness,
  SYNTHETIC_ORG_1,
  SYNTHETIC_STORE_1,
  SYNTHETIC_STORE_1_CNPJ,
  SYNTHETIC_TOKENS,
  type FiscalIntegrationHarness,
} from './harness.ts';
import { installProviderStub, type ProviderStub } from './providerStub.ts';
import { forgetContractingSettings } from '../../server/contractingSettings.ts';
import { invalidateOrganizationEntitlementCache } from '../../server/entitlementGuard.ts';
import { encodeSelection, quotePlan, type PlanSelection } from '../../src/lib/contracting.ts';
import { computeCnpjCheckDigits, formatCnpj } from '../../src/lib/fiscalIdentifiers.ts';
import { FEATURE_TERMS, TERMS_TEXT } from '../../server/contractTermText.ts';
import { computeEffectiveQuotas } from '../../src/lib/entitlements.ts';
import { describePlanNotice } from '../../src/lib/planNotice.ts';
import { ADDON_CATALOG } from '../../src/lib/plans.ts';
import type { ContractAcceptance, OrganizationSubscription, StoreTenant } from '../../src/types/domain.ts';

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
const ESSENTIAL: PlanSelection = { planId: 'essential', billingCycle: 'monthly', addons: {} };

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

interface Terms { hash: string; version: string; text: string; annex: string; confirmations: string[] }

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

const view = async (contractId: string, token = visitor) =>
  (await h.request('GET', `/api/contracts/${contractId}`, { token })).json?.view as { contract: Json; payment: Json; hasPendingInvite: boolean };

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
const billingClock = async () => (await import('../../server/serverClock.ts')).runBillingClock('corr_teste');

// ---------------------------------------------------------------------------- Abrir a contratação

test('CTR-01: fechada por padrão: sem termo, sem cobrança e sem dados da empresa na página pública', async () => {
  const status = await h.request('GET', '/api/public/contracting');
  assert.deepEqual([status.json?.isOpen, status.json?.provider], [false, null]);
  assert.equal((await h.request('GET', '/api/public/contract-terms?plan=essential.monthly')).json?.error, 'CONTRACTING_NOT_CONFIGURED');
  const res = await post('/api/contracts', visitor, { ...ESSENTIAL, company: COMPANY });
  assert.equal(res.status, 503, res.text);
  assert.equal(stub.calls.length, 0);
});

test('CTR-02: só o administrador geral abre, e só com tudo o que a lei e o Mercado Pago pedem', async () => {
  const send = (body: Json, token = superAdmin) => h.request('PUT', '/api/super-admin/contracting', { token, body });
  assert.equal((await send(SETTINGS, SYNTHETIC_TOKENS.adminS1)).status, 403);
  assert.equal((await h.request('GET', '/api/super-admin/contracting', { token: SYNTHETIC_TOKENS.adminS1 })).status, 403);

  for (const missing of [
    { provider: { ...PROVIDER, address: '' } },
    { provider: { ...PROVIDER, document: '11444777000100' } },
    { hasReadTerms: false },
    { hasDataAddendum: false },
    { isSameCompany: false },
  ]) {
    const res = await send({ ...SETTINGS, ...missing });
    assert.equal(res.status, 422, JSON.stringify(missing));
    assert.equal(res.json?.error, 'CONTRACTING_INCOMPLETE');
  }
  setEnv({ MERCADOPAGO_WEBHOOK_SECRET: undefined });
  assert.equal((await send(SETTINGS)).status, 422, 'sem a chave dos avisos');
  setEnv({ MERCADOPAGO_WEBHOOK_SECRET: SECRET, APP_URL: 'http://app.campopet.test' });
  assert.equal((await send(SETTINGS)).status, 422, 'sem https');
  setEnv(ENV);
  assert.equal((await h.request('GET', '/api/public/contracting')).json?.isOpen, false);

  const draft = await h.request('GET', '/api/super-admin/contracting', { token: superAdmin });
  assert.match(String((draft.json?.terms as Terms).text), /\[a preencher\]/, 'dá para ler o texto antes de preencher tudo');
  assert.equal(draft.json?.webhookUrl, 'https://app.campopet.test/api/webhooks/mercadopago');

  await openContracting();
  const status = await h.request('GET', '/api/public/contracting');
  assert.equal(status.json?.isOpen, true);
  assert.equal((status.json?.provider as Json).legalName, PROVIDER.legalName);
  setEnv({ MERCADOPAGO_SAAS_ACCESS_TOKEN: undefined });
  assert.equal((await h.request('GET', '/api/public/contracting')).json?.isOpen, false, 'fecha sozinha se a credencial sair');
});

// ---------------------------------------------------------------------------- Termos

test('CTR-03: o termo lista cada item, limite, adicional e valor do plano escolhido', async () => {
  await openContracting();
  const selections: PlanSelection[] = [
    { planId: 'starter', billingCycle: 'monthly', addons: {} },
    { planId: 'starter', billingCycle: 'annual', addons: { addon_fiscal: 1, addon_extra_register: 2 } },
    ESSENTIAL,
    { planId: 'essential', billingCycle: 'annual', addons: { addon_extra_register: 1 } },
    { planId: 'pro', billingCycle: 'monthly', addons: { addon_extra_store: 3 } },
    { planId: 'pro', billingCycle: 'annual', addons: {} },
  ];
  const hashes = new Set<string>();
  for (const selection of selections) {
    const terms = await publicTerms(selection);
    const { features } = computeEffectiveQuotas({ ...selection, status: 'active' });
    for (const [feature, text] of Object.entries(FEATURE_TERMS)) {
      assert.equal(terms.text.includes(text), features.has(feature as keyof typeof FEATURE_TERMS), `${encodeSelection(selection)}: ${feature}`);
    }
    const charge = quotePlan(selection).chargeBrl.toLocaleString('pt-BR', { minimumFractionDigits: 2 });
    assert.ok(terms.text.includes(`Total cobrado agora: R$ ${charge}`), charge);
    assert.ok(terms.confirmations[0].includes(`R$ ${charge}`));
    assert.doesNotMatch(terms.text + terms.annex + terms.confirmations.join(), /\{\{|undefined|NaN|null/);
    assert.ok(terms.text.includes(PROVIDER.legalName) && terms.text.includes('CNPJ 11.444.777/0001-61'));
    assert.ok(terms.annex.includes(PROVIDER.privacyContact));
    hashes.add(terms.hash);
  }
  assert.equal(hashes.size, selections.length, 'cada escolha tem o próprio texto');
  for (const plan of ['', 'gratis.monthly', 'essential.weekly', 'essential']) {
    assert.equal((await h.request('GET', `/api/public/contract-terms?plan=${plan}`)).status, 400, plan);
  }
});

test('CTR-04: sem o aceite completo do texto atual, nada é gravado nem cobrado', async () => {
  await openContracting();
  const good = await acceptanceOf(await publicTerms(ESSENTIAL));
  const send = (extra: Json, token = visitor) => post('/api/contracts', token, { ...ESSENTIAL, company: COMPANY, ...good, ...extra });
  const cases: Array<[Json, number, string]> = [
    [{ termHash: 'x'.repeat(64) }, 409, 'TERMS_CHANGED'],
    [{ planId: 'pro' }, 409, 'TERMS_CHANGED'],
    [{ planId: 'gratis' }, 400, 'INVALID_PLAN'],
    [{ confirmations: [true, true, false, true] }, 422, 'ACCEPTANCE_REQUIRED'],
    [{ confirmations: [true] }, 422, 'ACCEPTANCE_REQUIRED'],
    [{ confirmations: 'true' }, 422, 'ACCEPTANCE_REQUIRED'],
    [{ declaredName: 'Marina' }, 422, 'NAME_REQUIRED'],
    [{ jobTitle: '' }, 422, 'JOB_TITLE_REQUIRED'],
    [{ company: { ...COMPANY, cnpj: '55666777000100' } }, 422, 'INVALID_CNPJ'],
  ];
  for (const [extra, status, error] of cases) {
    const res = await send(extra);
    assert.deepEqual([res.status, res.json?.error], [status, error], JSON.stringify(extra));
  }
  const unverified = h.addAccount({ uid: 'uid_sem_email', email: 'sem@gmail.test', email_verified: false });
  assert.equal((await send({}, unverified)).status, 403);
  assert.equal((await h.request('POST', '/api/contracts', { body: { ...ESSENTIAL, ...good } })).status, 401);
  assert.equal(stub.calls.length, 0, 'nenhuma cobrança criada');
  assert.deepEqual([await readAll('contracts'), await readAll('contractAcceptances')], [[], []]);
});

// ---------------------------------------------------------------------------- Contratar e pagar

test('CTR-05: aceite gravado com prova, link do Checkout Pro e loja criada só depois do pagamento', async () => {
  await openContracting();
  const terms = await publicTerms(ESSENTIAL);
  const res = await contract();
  assert.equal(res.status, 200, res.text);
  assert.match(String(res.json?.checkoutUrl), /^https:\/\/www\.mercadopago\.com\.br\/checkout\//);
  const contractId = String(res.json?.contractId);

  const proof = (await read(`contractAcceptances/${contractId}`)) as Json;
  assert.deepEqual([proof.termText, proof.annexText, proof.termHash], [terms.text, terms.annex, terms.hash]);
  assert.deepEqual(proof.confirmations, terms.confirmations);
  assert.match(String(proof.ip), /^203\.0\.113\./);
  assert.deepEqual([proof.userAgent, proof.declaredName, proof.jobTitle, proof.uid], ['Navegador de teste', 'Marina Prado', 'Sócia', visitorUid]);
  assert.ok(Math.abs(Date.parse(String(proof.acceptedAt)) - Date.now()) < 60_000);

  const saved = (await read(`contracts/${contractId}`)) as Json;
  const { organizationId, storeId, invoiceId } = saved as { organizationId: string; storeId: string; invoiceId: string };
  assert.equal(saved.status, 'awaiting_payment');
  assert.equal(await read(`stores/${storeId}`), undefined, 'a loja não existe antes do pagamento');
  const sent = mp.preferences[0].body as { back_urls: { success: string }; auto_return: string; notification_url?: string };
  assert.equal(sent.back_urls.success, `https://app.campopet.test/?contratacao=${contractId}`);
  assert.equal(sent.notification_url, undefined, 'com a chave do painel, vale o endereço cadastrado lá');
  assert.equal((await view(contractId)).payment.status, 'pending');

  const payment = mp.pay(invoiceId);
  await Promise.all([notice('payment', payment.id), notice('payment', payment.id)]);
  assert.equal((await notice('payment', payment.id)).json?.duplicate, true);

  const store = (await read(`stores/${storeId}`)) as Json;
  assert.deepEqual([store.name, store.cnpj, store.status, store.plan], ['Pet Center Prado', formatCnpj(NEW_CNPJ), 'active', 'essential']);
  assert.deepEqual(await read(`stores/${storeId}/settings/fiscal`), { uf: 'SP', cityCode: '3543402' });
  assert.equal((await readAll(`stores/${storeId}/catalogCategories`)).length, 6, 'a loja já consegue cadastrar produto');
  assert.deepEqual([await readAll(`stores/${storeId}/products`), await readAll(`stores/${storeId}/customers`)], [[], []]);
  const user = (await read(`users/${visitorUid}`)) as Json;
  assert.deepEqual([user.role, user.storeId, user.active], ['admin', storeId, true]);
  const sub = await subscriptionOf(organizationId);
  assert.deepEqual([sub.planId, sub.status, sub.expirationEnforced, sub.contractId], ['essential', 'active', true, contractId]);
  assert.equal((await readAll('stores')).length, 3, 'o aviso repetido não cria outra loja');
  const days = (Date.parse(String(sub.currentPeriodEnd)) - Date.now()) / 86_400_000;
  assert.ok(days > 26 && days < 32, `um mês só, e não dois: ${days}`);

  const done = await view(contractId);
  assert.deepEqual([done.contract.status, done.payment.status, done.payment.checkoutUrl], ['active', 'paid', undefined]);
  const billing = await h.request('GET', `/api/org/billing?storeId=${storeId}`, { token: visitor });
  assert.equal(billing.status, 200, billing.text);
  assert.deepEqual((billing.json?.contracts as Json[]).map((c) => c.id), [contractId]);
  assert.ok((billing.json?.invoices as Json[])[0].withdrawUntil);
  assert.deepEqual(await openIssues(), []);
});

test('CTR-06: CNPJ que já tem loja é recusado sem dizer de quem é; se surgir durante o pagamento, o valor volta', async () => {
  await openContracting();
  const taken = await contract(ESSENTIAL, { company: { cnpj: SYNTHETIC_STORE_1_CNPJ } });
  assert.deepEqual([taken.status, taken.json?.error], [409, 'CNPJ_UNAVAILABLE']);
  assert.doesNotMatch(taken.text, /Alpha|store_alpha/);
  assert.equal(mp.preferences.length, 0);

  const res = await contract();
  const saved = (await read(`contracts/${String(res.json?.contractId)}`)) as Json;
  await h.db.doc('stores/outra').set({ name: 'Outra', cnpj: formatCnpj(NEW_CNPJ), status: 'active', organizationId: 'org_outra' });
  const payment = mp.pay(String(saved.invoiceId));
  const answer = await notice('payment', payment.id);
  assert.deepEqual([answer.status, answer.json?.reason], [200, 'refund_required'], answer.text);
  assert.equal(await read(`stores/${String(saved.storeId)}`), undefined);
  assert.equal(((await read(`contracts/${String(res.json?.contractId)}`)) as Json).closedReason, 'cnpj_in_use');

  const [issue] = await openIssues();
  assert.deepEqual([issue.kind, issue.amountBrl], ['refund_due', payment.transaction_amount]);
  const refund = await post(`/api/super-admin/billing-issues/${String(issue.id)}/refund`, superAdmin, {});
  assert.equal(refund.status, 200, refund.text);
  assert.deepEqual([refund.json?.issues, mp.refunds.map((r) => r.amountBrl)], [[], [payment.transaction_amount]]);
});

test('CTR-07: repetir o pedido devolve o mesmo link; outro plano encerra o link antigo', async () => {
  await openContracting();
  const first = await contract();
  const again = await contract();
  assert.deepEqual([again.json?.contractId, again.json?.checkoutUrl], [first.json?.contractId, first.json?.checkoutUrl]);
  assert.equal(mp.preferences.length, 1);

  const other = await contract({ ...ESSENTIAL, billingCycle: 'annual' });
  assert.notEqual(other.json?.contractId, first.json?.contractId);
  assert.equal(mp.preferences[0].isClosed, true, 'o link antigo não aceita mais pagamento');
  const old = (await read(`contracts/${String(first.json?.contractId)}`)) as Json;
  assert.deepEqual([old.status, old.closedReason], ['canceled', 'replaced']);

  const mine = await h.request('GET', '/api/contracts/mine', { token: visitor });
  assert.equal((mine.json?.view as { contract: Json }).contract.id, other.json?.contractId, 'quem fecha a aba volta para o pedido');

  // Pagou o link antigo mesmo assim: não ativa nada e o valor vai para devolução.
  const late = mp.pay(String(old.invoiceId));
  assert.equal((await notice('payment', late.id)).json?.reason, 'refund_required');
  assert.deepEqual((await openIssues()).map((i) => i.chargeId), [late.id]);
  assert.equal((await readAll('stores')).length, 2);
});

test('CTR-08: quem já trabalha em uma loja não perde o acesso dela ao contratar', async () => {
  await openContracting();
  for (const token of [SYNTHETIC_TOKENS.adminS1, SYNTHETIC_TOKENS.cashierS1, superAdmin]) {
    const res = await contract(ESSENTIAL, { token });
    assert.deepEqual([res.status, res.json?.error], [409, 'ACCOUNT_HAS_STORE']);
  }
  assert.equal(mp.preferences.length, 0);

  // A conta foi convidada para outra loja depois de abrir o pagamento.
  const res = await contract();
  const saved = (await read(`contracts/${String(res.json?.contractId)}`)) as Json;
  const job = { uid: visitorUid, role: 'cashier', storeId: SYNTHETIC_STORE_1, active: true };
  await h.db.doc(`users/${visitorUid}`).set(job);
  await notice('payment', mp.pay(String(saved.invoiceId)).id);
  assert.deepEqual(await read(`users/${visitorUid}`), job);
  const invite = (await read(`storeInvites/inv_${String(saved.storeId)}`)) as Json;
  assert.deepEqual([invite.role, invite.active, invite.storeId], ['admin', true, saved.storeId]);
  assert.equal((await view(String(res.json?.contractId))).hasPendingInvite, true);
  assert.deepEqual((await openIssues()).map((i) => i.kind), ['signup_review']);
});

test('CTR-09: a cópia do contrato sai em PDF só para quem aceitou ou administra a loja', async () => {
  await openContracting();
  const { contractId } = await contractAndPay(ESSENTIAL, { legalName: 'Łukasz e Nguyễn Ltda' });
  const get = (token: string) => h.request('GET', `/api/contracts/${contractId}/document`, { token });
  const pdf = await get(visitor);
  assert.equal(pdf.status, 200, pdf.text.slice(0, 200));
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal(pdf.buffer.subarray(0, 5).toString(), '%PDF-');
  assert.ok((pdf.buffer.toString('latin1').match(/\/Type \/Page\b/g) || []).length > 8, 'texto inteiro, anexo e comprovante');
  // A fonte leva dentro do PDF a letra de cada desenho: 0141 é "Ł" e 1ec5 é "ễ".
  const letters = [...pdf.buffer.toString('latin1').matchAll(/stream\n([\s\S]*?)\nendstream/g)]
    .map(([, data]) => Buffer.from(data, 'latin1'))
    .filter((data) => data[0] === 0x78)
    .map((data) => inflateSync(data).toString('latin1'))
    .filter((text) => text.includes('beginbfrange'))
    .join('');
  assert.deepEqual([/<0141>/.test(letters), /<1ec5>/i.test(letters)], [true, true], 'o nome sai como foi escrito');
  assert.equal((await get(SYNTHETIC_TOKENS.adminS1)).status, 404);
  assert.equal((await h.request('GET', `/api/contracts/${contractId}`, { token: SYNTHETIC_TOKENS.adminS1 })).status, 404);
});

test('CTR-10: loja que já existe aceita o termo do plano novo uma vez e renova sem aceitar de novo', async () => {
  await openContracting();
  const admin = SYNTHETIC_TOKENS.adminS1;
  const annual: PlanSelection = { ...ESSENTIAL, billingCycle: 'annual' };
  const ask = async (selection = annual) =>
    (await h.request('GET', `/api/billing/terms?storeId=${SYNTHETIC_STORE_1}&plan=${encodeSelection(selection)}`, { token: admin })).json;
  const order = (extra: Json = {}) =>
    post('/api/billing/checkout', admin, { storeId: SYNTHETIC_STORE_1, targetPlanId: 'essential', billingCycle: 'annual', addons: {}, ...extra });

  assert.equal((await order()).json?.error, 'TERMS_CHANGED', 'sem ler o termo não paga');
  assert.equal((await post('/api/billing/checkout', SYNTHETIC_TOKENS.managerS1, { storeId: SYNTHETIC_STORE_1 })).status, 403);
  const terms = (await ask())?.terms as Terms;
  assert.equal(terms.confirmations.length, ((await ask({ ...ESSENTIAL, planId: 'pro' }))?.terms as Terms).confirmations.length + 1, 'o anual pede a autorização da cobrança');

  const first = await order(await acceptanceOf(terms));
  assert.equal(first.status, 200, first.text);
  const invoice = first.json?.invoice as { id: string; amountBrl: number };
  assert.equal(invoice.amountBrl, quotePlan(annual).chargeBrl);
  assert.equal(mp.preapprovalOf(invoice.id).body?.back_url, 'https://app.campopet.test/?contratacao=plano', 'quem já tem loja volta para Meu Plano');
  await notice('payment', mp.pay(invoice.id).id);
  const sub = await subscriptionOf(SYNTHETIC_ORG_1);
  assert.deepEqual([sub.planId, sub.billingCycle, sub.contractId], ['essential', 'annual', first.json?.contractId]);

  // Com a cobrança automática ligada, não há o que renovar. Parada, o cliente renova sem aceitar de novo.
  assert.equal((await ask())?.error, 'RENEWS_BY_ITSELF');
  assert.equal((await order()).json?.error, 'RENEWS_BY_ITSELF', 'o servidor recusa também sem passar pelo termo');
  assert.equal((await post('/api/billing/cancel-recurrence', admin, { storeId: SYNTHETIC_STORE_1 })).status, 200);
  assert.equal((await ask())?.terms, null, 'o mesmo texto já foi aceito');
  const renewal = await order();
  assert.equal(renewal.status, 200, renewal.text);
  assert.equal((await readAll('contracts')).length, 1);
  await notice('payment', mp.pay((renewal.json?.invoice as { id: string }).id).id);
  const renewed = await subscriptionOf(SYNTHETIC_ORG_1);
  assert.equal(Number(String(renewed.currentPeriodEnd).slice(0, 4)) - Number(String(sub.currentPeriodEnd).slice(0, 4)), 1);
});

// ---------------------------------------------------------------------------- Desistir e cancelar

test('CTR-11: desistência em 7 dias devolve tudo, encerra o plano e não devolve duas vezes', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId, invoiceId, contractId, payment } = await contractAndPay();
  // 7 dias depois é segunda, 8 de fevereiro.
  at(t, '2027-02-08T23:00:00Z');
  const withdraw = () => post('/api/billing/withdraw', visitor, { storeId, invoiceId });
  const res = await withdraw();
  assert.deepEqual([res.status, res.json?.isRefunded], [200, true], res.text);
  assert.equal((await withdraw()).json?.isRefunded, true);
  assert.deepEqual(mp.refunds.map((r) => [r.paymentId, r.amountBrl]), [[payment.id, payment.transaction_amount]]);
  const ended = await subscriptionOf(organizationId);
  assert.deepEqual([ended.status, ended.endedReason], ['canceled', 'withdrawal']);
  const closed = (await read(`contracts/${contractId}`)) as Json;
  assert.deepEqual([closed.status, closed.closedReason], ['canceled', 'withdrawal']);
  assert.deepEqual(await openIssues(), [], 'a pendência de devolução fecha sozinha');
  assert.equal((await notice('payment', payment.id)).status, 200, 'o aviso da devolução não muda mais nada');
  assert.equal((await subscriptionOf(organizationId)).status, 'canceled');
  assert.ok(await read(`stores/${storeId}`), 'os dados da loja continuam');

  // Quem desistiu pode voltar, e o motivo antigo some.
  const terms = await h.request('GET', `/api/billing/terms?storeId=${storeId}&plan=${encodeSelection(ESSENTIAL)}`, { token: visitor });
  const again = await post('/api/billing/checkout', visitor, { storeId, targetPlanId: 'essential', billingCycle: 'monthly', ...(await acceptanceOf(terms.json?.terms as Terms)) });
  assert.equal(again.status, 200, again.text);
  await notice('payment', mp.pay((again.json?.invoice as { id: string }).id).id);
  const back = await subscriptionOf(organizationId);
  assert.deepEqual([back.status, back.endedReason], ['active', undefined]);
  await post('/api/billing/withdraw', visitor, { storeId, invoiceId: (again.json?.invoice as { id: string }).id });
  assert.equal((await subscriptionOf(organizationId)).status, 'canceled');
  assert.deepEqual((await readAll('contracts')).map((c) => c.status), ['canceled', 'canceled'], 'o contrato já encerrado não volta a valer');
});

test('CTR-12: passado o prazo, a desistência é recusada com a data; o fim de semana estende o prazo', async (t) => {
  await openContracting();
  // Sábado, 6 de fevereiro: 7 dias depois é sábado, 13, e o prazo vai até segunda, 15.
  at(t, '2027-02-06T15:00:00Z');
  const { storeId, invoiceId } = await contractAndPay();
  const withdraw = () => post('/api/billing/withdraw', visitor, { storeId, invoiceId });
  at(t, '2027-02-16T15:00:00Z');
  const late = await withdraw();
  assert.equal(late.status, 409, late.text);
  assert.match(String(late.json?.message), /15\/02\/2027/);
  at(t, '2027-02-15T15:00:00Z');
  assert.equal((await withdraw()).status, 200);
});

test('CTR-13: sem saldo no Mercado Pago, a desistência vale na hora e o servidor devolve depois', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId, invoiceId, contractId } = await contractAndPay();
  mp.hasBalance = false;
  const res = await post('/api/billing/withdraw', visitor, { storeId, invoiceId });
  assert.deepEqual([res.status, res.json?.isRefunded], [200, false], res.text);
  assert.ok(((await read(`organizations/${organizationId}/invoices/${invoiceId}`)) as Json).withdrawal, 'o pedido fica registrado');
  assert.deepEqual((await openIssues()).map((i) => i.kind), ['refund_due']);
  const ended = await subscriptionOf(organizationId);
  assert.deepEqual([ended.status, ended.endedReason], ['canceled', 'withdrawal'], 'o plano termina no pedido, e não na devolução');
  const closed = (await read(`contracts/${contractId}`)) as Json;
  assert.deepEqual([closed.status, closed.closedReason], ['canceled', 'withdrawal']);

  mp.hasBalance = true;
  await billingClock();
  assert.equal(mp.refunds.length, 0, 'ainda não passou uma hora');
  at(t, '2027-02-01T16:05:00Z');
  await billingClock();
  assert.equal(mp.refunds.length, 1);
  assert.equal((await subscriptionOf(organizationId)).status, 'canceled');
  assert.deepEqual(await openIssues(), []);
  at(t, '2027-02-01T20:05:00Z');
  await billingClock();
  assert.equal(mp.refunds.length, 1, 'depois de devolver, não tenta de novo');
});

test('CTR-14: desistir da troca de plano devolve a loja ao plano que ela já tinha pago', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId, contractId } = await contractAndPay();
  const before = await subscriptionOf(organizationId);
  at(t, '2027-02-11T15:00:00Z');
  const pro: PlanSelection = { planId: 'pro', billingCycle: 'monthly', addons: {} };
  const terms = (await h.request('GET', `/api/billing/terms?storeId=${storeId}&plan=${encodeSelection(pro)}`, { token: visitor })).json?.terms as Terms;
  const order = await post('/api/billing/checkout', visitor, { storeId, targetPlanId: 'pro', billingCycle: 'monthly', ...(await acceptanceOf(terms)) });
  const invoice = order.json?.invoice as { id: string };
  await notice('payment', mp.pay(invoice.id).id);
  const switched = await subscriptionOf(organizationId);
  assert.equal(switched.planId, 'pro');
  assert.ok(Number(switched.carriedDays) > 0, 'os dias pagos do plano anterior viram dias do novo');

  assert.equal((await post('/api/billing/withdraw', visitor, { storeId, invoiceId: invoice.id })).json?.isRefunded, true);
  const back = await subscriptionOf(organizationId);
  assert.deepEqual([back.planId, back.status, back.currentPeriodEnd, back.contractId], ['essential', 'active', before.currentPeriodEnd, contractId]);
  assert.equal(((await read(`contracts/${contractId}`)) as Json).status, 'active');
});

test('CTR-15: cartão com cobrança automática: cancelar para as próximas cobranças e mantém o período pago', async () => {
  await openContracting();
  const { organizationId, storeId } = await contractAndPay();
  const { recurrence } = await payByCard(storeId);
  const active = await subscriptionOf(organizationId);

  assert.equal((await post('/api/billing/cancel-recurrence', visitor, { storeId })).status, 200);
  assert.equal(recurrence.status, 'cancelled');
  const stopped = await subscriptionOf(organizationId);
  assert.deepEqual([stopped.recurrenceStatus, stopped.status, stopped.currentPeriodEnd], ['cancelled', 'active', active.currentPeriodEnd]);
  assert.equal((await post('/api/billing/cancel-recurrence', visitor, { storeId })).json?.error, 'NO_AUTOMATIC_CHARGE');
});

test('CTR-16: encerrar o plano anual no 5º mês gera a devolução de 7 meses, feita pela plataforma', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId, payment } = await contractAndPay({ ...ESSENTIAL, billingCycle: 'annual' });
  assert.equal((await subscriptionOf(organizationId)).currentPeriodEnd, '2028-02-01');
  at(t, '2027-06-20T15:00:00Z');
  const end = (extra: Json = {}) => post('/api/billing/end-annual', visitor, { storeId, ...extra });
  const amount = Math.round(((payment.transaction_amount * 7) / 12) * 100) / 100;
  const preview = await end({ preview: true });
  assert.deepEqual([(preview.json?.endRequest as Json).amountBrl, (preview.json?.endRequest as Json).accessUntil], [amount, '2027-07-01'], preview.text);
  assert.deepEqual([(await subscriptionOf(organizationId)).currentPeriodEnd, await openIssues()], ['2028-02-01', []], 'ver a conta não encerra nada');
  const res = await end();
  assert.equal(res.status, 200, res.text);
  assert.deepEqual([(res.json?.endRequest as Json).monthsToRefund, (res.json?.endRequest as Json).amountBrl], [7, amount]);
  assert.equal((await subscriptionOf(organizationId)).currentPeriodEnd, '2027-07-01', 'o acesso vai até o fim do mês em curso');
  await end();
  assert.equal((await subscriptionOf(organizationId)).currentPeriodEnd, '2027-07-01', 'pedir de novo não encurta outra vez');

  const [issue] = await openIssues();
  assert.deepEqual([issue.kind, issue.amountBrl], ['annual_end', amount]);
  const refund = await post(`/api/super-admin/billing-issues/${String(issue.id)}/refund`, superAdmin, {});
  assert.equal(refund.status, 200, refund.text);
  assert.deepEqual(mp.refunds.map((r) => r.amountBrl), [amount]);
  assert.deepEqual(await openIssues(), []);
  const sub = await subscriptionOf(organizationId);
  assert.deepEqual([sub.status, sub.currentPeriodEnd], ['active', '2027-07-01'], 'a devolução parcial não corta o acesso');
});

// ---------------------------------------------------------------------------- O que dá errado no pagamento

test('CTR-17: contestação no cartão: avisa a plataforma, mantém o acesso na disputa e corta se o banco devolver', async () => {
  await openContracting();
  const { organizationId, payment } = await contractAndPay();
  Object.assign(payment, { status: 'charged_back', status_detail: 'in_process' });
  const dispute = () => notice('topic_chargebacks_wh', '777', { payment_id: payment.id });
  assert.equal((await dispute()).status, 200);
  assert.equal((await subscriptionOf(organizationId)).status, 'active');
  const [issue] = await openIssues();
  assert.equal(issue.kind, 'dispute');
  assert.equal((await post(`/api/super-admin/billing-issues/${String(issue.id)}/refund`, superAdmin, {})).status, 409, 'não devolve durante a disputa');

  payment.status_detail = 'reimbursed';
  await dispute();
  assert.deepEqual([(await subscriptionOf(organizationId)).status, await openIssues()], ['active', []]);
  payment.status_detail = 'settled';
  await dispute();
  const cut = await subscriptionOf(organizationId);
  assert.deepEqual([cut.status, cut.endedReason], ['canceled', 'charged_back']);
  assert.equal((await readAll('contracts'))[0].closedReason, 'charged_back');
});

test('CTR-18: aviso perdido: o servidor acha o pagamento; pedido vencido fecha, e pagamento atrasado volta', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const res = await contract();
  const saved = (await read(`contracts/${String(res.json?.contractId)}`)) as Json;
  mp.pay(String(saved.invoiceId));
  at(t, '2027-02-01T15:11:00Z');
  await billingClock();
  assert.ok(await read(`stores/${String(saved.storeId)}`), 'ativou sem o aviso');

  const other = h.addAccount({ uid: `uid_b_${visitorUid}`, email: 'b@gmail.test', name: 'Bruno Lima' });
  const unpaid = await contract(ESSENTIAL, { token: other, company: { cnpj: OTHER_CNPJ } });
  assert.equal(unpaid.status, 200, unpaid.text);
  const second = (await read(`contracts/${String(unpaid.json?.contractId)}`)) as Json;
  at(t, '2027-02-13T15:00:00Z');
  await billingClock();
  const closed = (await read(`contracts/${String(unpaid.json?.contractId)}`)) as Json;
  assert.deepEqual([closed.status, closed.closedReason], ['canceled', 'expired']);
  await notice('payment', mp.pay(String(second.invoiceId)).id);
  assert.equal(await read(`stores/${String(second.storeId)}`), undefined);
  assert.deepEqual((await openIssues()).map((i) => i.kind), ['refund_due']);
});

test('CTR-19: pagamento dividido em dois meios só libera quando os dois são aprovados', async () => {
  await openContracting();
  const res = await contract();
  const saved = (await read(`contracts/${String(res.json?.contractId)}`)) as Json;
  const total = mp.preferences[0].amountBrl;
  const order = { id: 'ordem_1' };
  const first = mp.pay(String(saved.invoiceId), { transaction_amount: 50, order });
  assert.equal((await notice('payment', first.id)).json?.reason, 'amount_mismatch');
  assert.equal(await read(`stores/${String(saved.storeId)}`), undefined);
  const second = mp.pay(String(saved.invoiceId), { transaction_amount: Math.round((total - 50) * 100) / 100, order });
  assert.equal((await notice('payment', second.id)).status, 200);
  assert.ok(await read(`stores/${String(saved.storeId)}`));
  assert.deepEqual(await openIssues(), [], 'a pendência do valor menor fecha quando o resto chega');

  // A desistência devolve os dois.
  await post('/api/billing/withdraw', visitor, { storeId: saved.storeId, invoiceId: saved.invoiceId });
  assert.deepEqual(mp.refunds.map((r) => r.amountBrl).sort((a, b) => a - b), [50, Math.round((total - 50) * 100) / 100].sort((a, b) => a - b));
  assert.equal((await subscriptionOf(String(saved.organizationId))).status, 'canceled');
});

test('CTR-20: loja suspensa por falta de pagamento contrata de novo; com o plano em dia, só falando com a gente', async () => {
  const admin = SYNTHETIC_TOKENS.adminS1;
  const sub = `organizations/${SYNTHETIC_ORG_1}/subscriptions/current`;
  await h.db.doc(sub).update({ expirationEnforced: true });
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}`).update({ status: 'suspended' });
  await openContracting();
  const pay = async () => {
    const asked = await h.request('GET', `/api/billing/terms?storeId=${SYNTHETIC_STORE_1}&plan=${encodeSelection(ESSENTIAL)}`, { token: admin });
    const terms = asked.json?.terms as Terms;
    return post('/api/billing/checkout', admin, { storeId: SYNTHETIC_STORE_1, targetPlanId: 'essential', billingCycle: 'monthly', addons: {}, ...(await acceptanceOf(terms)) });
  };
  assert.equal((await pay()).json?.error, 'STORE_SUSPENDED');

  await h.db.doc(sub).update({ currentPeriodEnd: '2026-01-10' });
  invalidateOrganizationEntitlementCache();
  assert.equal((await h.request('GET', `/api/org/billing?storeId=${SYNTHETIC_STORE_1}`, { token: SYNTHETIC_TOKENS.cashierS1 })).status, 403);
  const billing = () => h.request('GET', `/api/org/billing?storeId=${SYNTHETIC_STORE_1}`, { token: admin });
  assert.equal((await billing()).json?.isStoreSuspended, true);
  const res = await pay();
  assert.equal(res.status, 200, res.text);
  await notice('payment', mp.pay((res.json?.invoice as { id: string }).id).id);
  assert.equal(((await read(`stores/${SYNTHETIC_STORE_1}`)) as Json).status, 'active');
  assert.equal((await billing()).json?.isStoreSuspended, false);
});

test('CTR-21: contratação simulada percorre o caminho inteiro sem chamar o Mercado Pago', async () => {
  setEnv({ MERCADOPAGO_SAAS_ACCESS_TOKEN: undefined, MERCADOPAGO_WEBHOOK_SECRET: undefined, APP_URL: undefined, BILLING_SANDBOX_ENABLED: 'true' });
  await openContracting();
  const res = await contract();
  assert.deepEqual([res.status, res.json?.checkoutMode], [200, 'sandbox_simulation'], res.text);
  const id = String(res.json?.contractId);
  assert.equal((await post(`/api/contracts/${id}/confirm-sandbox`, SYNTHETIC_TOKENS.adminS1, {})).status, 404);
  const done = await post(`/api/contracts/${id}/confirm-sandbox`, visitor, {});
  assert.equal((done.json?.view as { contract: Json }).contract.status, 'active', done.text);
  assert.equal(stub.calls.length, 0);

  const other = await contract(ESSENTIAL, { token: h.addAccount({ uid: `uid_c_${visitorUid}`, email: 'c@gmail.test' }), company: { cnpj: OTHER_CNPJ } });
  setEnv({ BILLING_SANDBOX_ENABLED: undefined });
  const blocked = await post(`/api/contracts/${String(other.json?.contractId)}/confirm-sandbox`, `token_uid_c_${visitorUid}`, {});
  assert.equal(blocked.status, 403, 'sem a liberação do ambiente, a simulação não ativa plano');
});

test('CTR-22: registro de acesso com conta, endereço e hora, guardado por 6 meses', async (t) => {
  at(t, '2027-02-01T15:00:00Z');
  const ask = (ip: string) => h.request('GET', '/api/contracts/mine', { token: visitor, headers: { 'x-forwarded-for': ip } });
  await ask('198.51.100.7');
  await ask('198.51.100.7');
  await ask('198.51.100.8');
  await h.request('GET', '/api/contracts/mine', { headers: { 'x-forwarded-for': '198.51.100.9' } });
  const logs = await readAll('accessLogs');
  assert.deepEqual(logs.map((l) => [l.uid, l.ip]).sort(), [[visitorUid, '198.51.100.7'], [visitorUid, '198.51.100.8']]);
  assert.equal(String(logs[0].at).slice(0, 13), '2027-02-01T15');
  at(t, '2027-07-31T15:00:00Z');
  await billingClock();
  assert.equal((await readAll('accessLogs')).length, 2, 'dentro dos 6 meses');
  at(t, '2027-08-10T15:00:00Z');
  await billingClock();
  assert.equal((await readAll('accessLogs')).length, 0);
});

test('CTR-39: o desligamento do servidor espera os registros de acesso que ainda estão sendo gravados, com prazo', async (t) => {
  const { flushAccessLogs } = await import('../../server/accessLog.ts');
  const original = h.db.doc.bind(h.db);
  t.after(() => (h.db.doc = original));
  let release = () => {};
  const slow = new Promise<void>((resolve) => (release = resolve));
  h.db.doc = ((path: string) => {
    const ref = original(path);
    if (!path.startsWith('accessLogs/')) return ref;
    const set = ref.set.bind(ref);
    return Object.assign(ref, { set: async (data: Json) => slow.then(() => set(data)) });
  }) as typeof original;
  await h.request('GET', '/api/contracts/mine', { token: visitor, headers: { 'x-forwarded-for': '198.51.100.40' } });
  const askedAt = performance.now();
  await flushAccessLogs(30);
  assert.ok(performance.now() - askedAt >= 25, 'espera até o prazo');
  assert.equal((await readAll('accessLogs')).length, 0, 'passado o prazo, o servidor desliga mesmo assim');
  let isFlushed = false;
  const flushed = flushAccessLogs(5_000).then(() => (isFlushed = true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(isFlushed, false, 'ainda espera a gravação');
  release();
  await flushed;
  assert.equal((await readAll('accessLogs')).length, 1);
});

test('CTR-23: "Já paguei, conferir" acha o pagamento sem esperar o aviso, e só para quem administra', async () => {
  await openContracting();
  const { organizationId, storeId } = await contractAndPay();
  const renewal = await post('/api/billing/checkout', visitor, { storeId, targetPlanId: 'essential', billingCycle: 'monthly' });
  assert.equal(renewal.status, 200, renewal.text);
  const { id } = renewal.json?.invoice as { id: string };
  mp.pay(id);
  const status = async () => ((await read(`organizations/${organizationId}/invoices/${id}`)) as Json).status;

  const cashier = h.addAccount({ uid: `uid_caixa_${visitorUid}`, email: 'caixa@gmail.test' });
  await h.db.doc(`users/uid_caixa_${visitorUid}`).set({ uid: `uid_caixa_${visitorUid}`, email: 'caixa@gmail.test', role: 'cashier', storeId, active: true });
  assert.equal((await h.request('GET', `/api/org/billing?storeId=${storeId}&check=1`, { token: cashier })).status, 200);
  await h.request('GET', `/api/org/billing?storeId=${storeId}`, { token: visitor });
  assert.equal(await status(), 'pending', 'abrir a tela não consulta o Mercado Pago');

  const checked = await h.request('GET', `/api/org/billing?storeId=${storeId}&check=1`, { token: visitor });
  assert.equal(checked.status, 200, checked.text);
  assert.equal(await status(), 'paid');
});

// ---------------------------------------------------------------------------- O que não pode sair duas vezes

const PRO: PlanSelection = { planId: 'pro', billingCycle: 'monthly', addons: {} };
const ANNUAL: PlanSelection = { ...ESSENTIAL, billingCycle: 'annual' };
const ANNUAL_PRO: PlanSelection = { ...PRO, billingCycle: 'annual' };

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

/** Loja com cobrança automática todo mês, de antes de o plano mensal ser pago só pelo cliente. O site não cria mais. */
async function payByCard(storeId: string, selection: PlanSelection = ESSENTIAL) {
  const invoice = await order(storeId, selection);
  const organizationId = String((await read(`stores/${storeId}`))?.organizationId);
  const recurrence = { id: `pre_${invoice.id}`, status: 'authorized', external_reference: invoice.id, auto_recurring: { transaction_amount: invoice.amountBrl } };
  mp.preapprovals.set(recurrence.id, recurrence);
  await h.db
    .doc(`organizations/${organizationId}/invoices/${invoice.id}`)
    .update({ paymentMethod: 'cartao_recorrente', mpPreapprovalId: recurrence.id });
  const payment = mp.pay(invoice.id, { transaction_amount: invoice.amountBrl, payment_type_id: 'credit_card' });
  assert.equal((await notice('payment', payment.id)).status, 200);
  return { invoice, recurrence, payment };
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
const endAnnual = (storeId: string, extra: Json = {}) => post('/api/billing/end-annual', visitor, { storeId, ...extra });
const cents = (value: unknown) => Math.round(Number(value) * 100) / 100;

test('CTR-24: o valor do cartão acompanha o adicional que entra e o que é devolvido, mesmo se o Mercado Pago falhar', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId } = await contractAndPay();
  const { recurrence } = await payByCard(storeId);
  const plan = recurrence.auto_recurring.transaction_amount;
  const { payment, ...addon } = await buyAddon(storeId, 'addon_extra_register');

  mp.broken = /^PUT \/preapproval/;
  assert.equal((await notice('payment', payment.id)).status, 500, 'pede o reenvio');
  assert.equal(((await subscriptionOf(organizationId)).addons as Json).addon_extra_register, 1, 'o módulo já está pago e liberado');
  assert.equal(recurrence.auto_recurring.transaction_amount, plan);
  mp.broken = null;
  assert.equal((await notice('payment', payment.id)).status, 200);
  assert.equal(recurrence.auto_recurring.transaction_amount, cents(plan + 49.9));
  assert.equal((await subscriptionOf(organizationId)).recurringAmountPending, undefined);

  // Desiste do adicional sem saldo na conta e com o Mercado Pago recusando a mudança: o relógio acerta o valor antes de devolver.
  mp.hasBalance = false;
  mp.broken = /^PUT \/preapproval/;
  assert.equal((await withdraw(storeId, addon.id)).json?.isRefunded, false);
  const without = await subscriptionOf(organizationId);
  assert.deepEqual([without.addons, without.monthlyRecurringBrl, without.status], [{}, plan, 'active'], 'o módulo sai no pedido');
  assert.equal(recurrence.auto_recurring.transaction_amount, cents(plan + 49.9));
  mp.broken = null;
  at(t, '2027-02-01T16:05:00Z');
  await billingClock();
  assert.equal(recurrence.auto_recurring.transaction_amount, plan, 'a próxima cobrança já vem sem o módulo');
  assert.equal(mp.refunds.length, 0);
  mp.hasBalance = true;
  at(t, '2027-02-01T17:10:00Z');
  await billingClock();
  assert.deepEqual(mp.refunds.map((r) => r.amountBrl), [addon.amountBrl]);
  const after = await subscriptionOf(organizationId);
  assert.deepEqual([after.addons, after.monthlyRecurringBrl, after.recurringAmountPending], [{}, plan, undefined]);
  assert.equal(recurrence.status, 'authorized', 'o cartão do plano continua');
});

test('CTR-25: aviso que falhou no cartão é refeito pelo relógio, sem depender do reenvio', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId } = await contractAndPay();
  const { recurrence } = await payByCard(storeId);
  const plan = recurrence.auto_recurring.transaction_amount;
  const addon = await buyAddon(storeId, 'addon_extra_register');
  mp.broken = /^PUT \/preapproval/;
  await notice('payment', addon.payment.id);
  mp.broken = null;
  at(t, '2027-02-01T15:11:00Z');
  await billingClock();
  assert.equal(recurrence.auto_recurring.transaction_amount, cents(plan + 49.9));
  assert.equal((await subscriptionOf(organizationId)).recurringAmountPending, undefined);
});

test('CTR-26: devolvido o plano que a loja já trocou, saem os dias que ele levou para o plano novo, e ele não volta', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const first = await contractAndPay();
  at(t, '2027-02-03T15:00:00Z');
  const second = await orderAndPay(first.storeId, PRO);
  const switched = await subscriptionOf(first.organizationId);
  assert.deepEqual([switched.planId, switched.carriedDays], ['pro', 14], '26 dias de R$ 144,40 valem 14 de R$ 254,90');
  assert.equal(switched.currentPeriodEnd, '2027-03-17');

  assert.equal((await withdraw(first.storeId, first.invoiceId)).json?.isRefunded, true);
  const kept = await subscriptionOf(first.organizationId);
  assert.deepEqual([kept.planId, kept.status, kept.currentPeriodEnd, kept.carriedDays, kept.replaced], ['pro', 'active', '2027-03-03', undefined, undefined]);
  assert.equal(((await read(`contracts/${first.contractId}`)) as Json).closedReason, 'withdrawal');

  // Sem o plano antigo, desistir também do novo encerra a assinatura.
  assert.equal((await withdraw(first.storeId, second.id)).json?.isRefunded, true);
  assert.equal((await subscriptionOf(first.organizationId)).status, 'canceled');
  assert.deepEqual(mp.refunds.map((r) => r.amountBrl), [first.payment.transaction_amount, second.payment.transaction_amount]);
});

test('CTR-27: do plano trocado com duas mensalidades, devolver uma tira só os dias dela', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const first = await contractAndPay();
  const renewal = await orderAndPay(first.storeId, ESSENTIAL);
  assert.equal((await subscriptionOf(first.organizationId)).currentPeriodEnd, '2027-04-01');
  at(t, '2027-02-03T15:00:00Z');
  const second = await orderAndPay(first.storeId, PRO);
  assert.equal((await subscriptionOf(first.organizationId)).carriedDays, 32, '57 dias viram 32');

  assert.equal((await withdraw(first.storeId, renewal.id)).json?.isRefunded, true);
  const kept = await subscriptionOf(first.organizationId);
  assert.deepEqual([kept.carriedDays, kept.currentPeriodEnd, (kept.replaced as Json).currentPeriodEnd], [14, '2027-03-17', '2027-03-01']);
  assert.notEqual(((await read(`contracts/${first.contractId}`)) as Json).status, 'canceled', 'a primeira mensalidade continua paga');
  assert.equal((await withdraw(first.storeId, second.id)).json?.isRefunded, true);
  const back = await subscriptionOf(first.organizationId);
  assert.deepEqual([back.planId, back.status, back.currentPeriodEnd], ['essential', 'active', '2027-03-01']);
});

test('CTR-28: plano anual renovado adiantado: os 23 meses sem uso voltam das duas compras', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const first = await contractAndPay(ANNUAL);
  await payOnce(first.organizationId, first.invoiceId);
  const renewal = await orderAndPay(first.storeId, ANNUAL);
  assert.equal((await subscriptionOf(first.organizationId)).currentPeriodEnd, '2029-02-01');
  at(t, '2027-02-20T15:00:00Z');
  const res = await endAnnual(first.storeId);
  const end = res.json?.endRequest as Json;
  assert.deepEqual([end.monthsToRefund, end.amountBrl, end.accessUntil], [23, 2734.7, '2027-03-01'], res.text);
  const issues = (await openIssues()).map((i) => [i.invoiceId, i.amountBrl]).sort((a, b) => Number(b[1]) - Number(a[1]));
  assert.deepEqual(issues.map(([, amount]) => amount), [1426.8, 1307.9]);

  for (const issue of await openIssues()) {
    assert.equal((await post(`/api/super-admin/billing-issues/${String(issue.id)}/refund`, superAdmin, {})).status, 200);
  }
  assert.deepEqual(mp.refunds.map((r) => r.amountBrl).sort((a, b) => b - a), [1426.8, 1307.9]);
  assert.deepEqual(await openIssues(), []);
  const sub = await subscriptionOf(first.organizationId);
  assert.deepEqual([sub.status, sub.currentPeriodEnd], ['active', '2027-03-01'], 'a compra devolvida inteira não corta o mês em curso');
  const saved = await readAll(`organizations/${first.organizationId}/invoices`);
  assert.deepEqual(saved.map((i) => i.status).sort(), ['paid', 'refunded']);
  assert.ok([first.payment.id, renewal.payment.id].every((id) => mp.refunds.some((r) => r.paymentId === id)));
});

test('CTR-29: compra anual paga em dois meios: a devolução se reparte, e repetir não devolve de novo', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const res = await contract(ANNUAL);
  const saved = (await read(`contracts/${String(res.json?.contractId)}`)) as Json;
  const pair = { id: 'ordem_9' };
  const small = mp.pay(String(saved.invoiceId), { transaction_amount: 50, order: pair });
  await notice('payment', small.id);
  const large = mp.pay(String(saved.invoiceId), { transaction_amount: 1376.8, order: pair });
  await notice('payment', large.id);
  at(t, '2027-06-20T15:00:00Z');
  assert.equal(((await endAnnual(String(saved.storeId))).json?.endRequest as Json).amountBrl, 832.3);
  const [issue] = await openIssues();
  const refund = () => post(`/api/super-admin/billing-issues/${String(issue.id)}/refund`, superAdmin, {});

  // O primeiro volta, o segundo é recusado por falta de saldo e volta na tentativa seguinte.
  mp.onCall = (method, path) => {
    if (method === 'POST' && path.endsWith('/refunds')) mp.hasBalance = path.includes(small.id);
  };
  assert.equal((await refund()).status, 502);
  assert.deepEqual(mp.refunds.map((r) => [r.paymentId, r.amountBrl]), [[small.id, 50]]);
  mp.onCall = null;
  mp.hasBalance = true;
  assert.equal((await refund()).status, 200);
  assert.deepEqual(mp.refunds.map((r) => [r.paymentId, r.amountBrl]), [[small.id, 50], [large.id, 782.3]]);
  assert.deepEqual(await openIssues(), []);
  const sub = await subscriptionOf(String(saved.organizationId));
  assert.deepEqual([sub.status, sub.currentPeriodEnd], ['active', '2027-07-01']);
});

test('CTR-30: adicional no plano anual: o desligado não volta em dinheiro, e o comprado depois volta com o plano', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId } = await contractAndPay({ ...ANNUAL, addons: { addon_extra_register: 1 } });
  // O módulo desligado no primeiro dia vira meses a mais do plano.
  const off = await post('/api/billing/addons', visitor, { storeId, addonId: 'addon_extra_register', delta: -1 });
  assert.equal(off.status, 200, off.text);
  const longer = await subscriptionOf(organizationId);
  assert.equal(longer.currentPeriodEnd, '2028-07-03');
  at(t, '2027-02-10T15:00:00Z');
  const preview = (await endAnnual(storeId, { preview: true })).json?.endRequest as Json;
  assert.deepEqual([preview.monthsToRefund, preview.amountBrl], [11, 1307.9], 'só os 11 meses do plano, sem o que já virou dias');

  // O adicional comprado de novo, com cobrança própria, volta pelos meses que faltam.
  const addon = await buyAddon(storeId, 'addon_extra_register');
  await notice('payment', addon.payment.id);
  const both = (await endAnnual(storeId, { preview: true })).json?.endRequest as Json;
  assert.equal(both.amountBrl, cents(1307.9 + 11 * 49.9), `o módulo custou ${addon.amountBrl}`);
});

test('CTR-31: o plano mudou enquanto o fim do anual era pedido: nada é encurtado nem devolvido', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId } = await contractAndPay();
  await payByCard(storeId, ANNUAL);
  at(t, '2027-06-20T15:00:00Z');
  // O pagamento de outro plano é confirmado enquanto o cartão é cancelado no Mercado Pago.
  const pro = await order(storeId, PRO);
  mp.onCall = async (method, path) => {
    if (method !== 'PUT' || !path.startsWith('/preapproval/')) return;
    mp.onCall = null;
    assert.equal((await notice('payment', mp.pay(pro.id).id)).status, 200);
  };
  const res = await endAnnual(storeId);
  assert.deepEqual([res.status, res.json?.error], [409, 'PLAN_CHANGED'], res.text);
  const sub = await subscriptionOf(organizationId);
  assert.deepEqual([sub.planId, sub.endRequest], ['pro', undefined]);
  assert.ok(String(sub.currentPeriodEnd) > '2027-07-20');
  assert.deepEqual(await openIssues(), []);
});

test('CTR-32: renovação que não foi paga vence sem encerrar o contrato em vigor', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { storeId, contractId, organizationId } = await contractAndPay();
  const renewal = await order(storeId, ESSENTIAL);
  assert.equal(renewal.contractId, contractId, 'renova o mesmo contrato');
  at(t, '2027-02-13T15:00:00Z');
  await billingClock();
  assert.equal(((await read(`organizations/${organizationId}/invoices/${renewal.id}`)) as Json).status, 'canceled');
  const kept = (await read(`contracts/${contractId}`)) as Json;
  assert.deepEqual([kept.status, kept.closedReason], ['active', undefined]);

  // Renovação aberta, e a loja paga outro plano: o contrato antigo foi trocado, e não cancelado.
  await order(storeId, ESSENTIAL);
  await orderAndPay(storeId, PRO);
  const replaced = (await read(`contracts/${contractId}`)) as Json;
  assert.deepEqual([replaced.status, replaced.closedReason], ['replaced', undefined]);
});

test('CTR-33: cada pessoa que aceita tem a própria prova, mesmo no mesmo pedido', async () => {
  await openContracting();
  const { storeId } = await contractAndPay();
  const partner = h.addAccount({ uid: `uid_socio_${visitorUid}`, email: 'socio@gmail.test', name: 'Rui Prado' });
  await h.db.doc(`users/uid_socio_${visitorUid}`).set({ uid: `uid_socio_${visitorUid}`, email: 'socio@gmail.test', role: 'admin', storeId, active: true });
  const one = await order(storeId, PRO);
  assert.equal((await order(storeId, PRO)).id, one.id, 'a mesma pessoa volta para o mesmo pedido');
  const two = await order(storeId, PRO, { declaredName: 'Rui Prado', jobTitle: 'Sócio' }, partner);
  assert.notEqual(two.contractId, one.contractId);
  const proofs = (await readAll('contractAcceptances')).filter((a) => a.planId === 'pro');
  assert.deepEqual(proofs.map((a) => a.declaredName).sort(), ['Marina Prado', 'Rui Prado']);
  assert.equal(((await read(`contracts/${one.contractId}`)) as Json).closedReason, 'replaced');
});

test('CTR-34: recorrência que o Mercado Pago já apagou ou cancelou também para', async () => {
  await openContracting();
  const { organizationId, storeId } = await contractAndPay();
  const { recurrence } = await payByCard(storeId);
  mp.preapprovals.delete(recurrence.id);
  assert.equal((await post('/api/billing/cancel-recurrence', visitor, { storeId })).status, 200);
  assert.equal((await subscriptionOf(organizationId)).recurrenceStatus, 'cancelled');

  const again = await payByCard(storeId, PRO);
  again.recurrence.status = 'cancelled';
  assert.equal((await post('/api/billing/cancel-recurrence', visitor, { storeId })).status, 200, 'a recusa de cancelar de novo não prende a loja');
  assert.equal((await subscriptionOf(organizationId)).recurrenceStatus, 'cancelled');
});

test('CTR-35: o Pix gerado no último minuto do link encerrado é cancelado; o que já foi pago vira devolução', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const first = await contract();
  const old = (await read(`contracts/${String(first.json?.contractId)}`)) as Json;
  await contract(ANNUAL);
  const lateId = String(old.invoiceId);
  const pix = mp.pay(lateId, { status: 'pending' });
  const paid = mp.pay(lateId);
  at(t, '2027-02-01T15:04:00Z');
  await billingClock();
  assert.equal(pix.status, 'cancelled');
  assert.deepEqual((await openIssues()).map((i) => [i.kind, i.chargeId]), [['refund_due', paid.id]]);
  assert.equal((await read(`billingCharges/${lateId}`))?.nextCheckAt, undefined, 'conferido uma vez');
});

test('CTR-36: dois avisos do mesmo problema, ao mesmo tempo, abrem uma pendência só', async () => {
  const { openIssue, closeIssue, issueRef } = await import('../../server/billingIssues.ts');
  const issue = { kind: 'unknown_payment' as const, chargeId: '900', detail: 'Teste.' };
  await openIssue(issue);
  const { id } = issueRef('unknown_payment', '900');
  // O segundo aviso leu antes de alguém resolver a pendência e grava depois.
  const late = openIssue(issue);
  await closeIssue(id);
  await late;
  assert.deepEqual(await openIssues(), []);
});

const PRICES = { addon_fiscal: ADDON_CATALOG.addon_fiscal.monthlyPriceBrl, addon_extra_register: ADDON_CATALOG.addon_extra_register.monthlyPriceBrl };

/** Muda o preço de um adicional no catálogo, como quem edita `plans.ts` e publica o site. */
function setAddonPrice(t: TestContext, id: keyof typeof PRICES, brl: number) {
  ADDON_CATALOG[id].monthlyPriceBrl = brl;
  t.after(() => {
    ADDON_CATALOG[id].monthlyPriceBrl = PRICES[id];
  });
}

test('CTR-37: o preço do adicional sobe: quem já contratou segue pelo preço combinado até renovar', async (t) => {
  await openContracting();
  setAddonPrice(t, 'addon_fiscal', 39.9);
  at(t, '2027-02-01T15:00:00Z');
  const starter: PlanSelection = { planId: 'starter', billingCycle: 'monthly', addons: { addon_fiscal: 1 } };
  const { organizationId, storeId } = await contractAndPay(starter);
  const { recurrence } = await payByCard(storeId, starter);
  assert.equal(recurrence.auto_recurring.transaction_amount, 116.3);

  setAddonPrice(t, 'addon_fiscal', 89.9);
  // Outro adicional entra: o cartão soma só o que foi comprado agora.
  const addon = await buyAddon(storeId, 'addon_extra_register');
  assert.equal((await notice('payment', addon.payment.id)).status, 200);
  assert.equal(recurrence.auto_recurring.transaction_amount, 166.2, 'R$ 116,30 combinados mais R$ 49,90');
  // A cobrança do mês seguinte chega pelo valor combinado e não muda o preço gravado.
  at(t, '2027-03-20T15:00:00Z');
  const second = mp.pay(recurrence.external_reference, { transaction_amount: 166.2, payment_type_id: 'credit_card' });
  assert.equal((await notice('payment', second.id)).status, 200);
  assert.equal((await subscriptionOf(organizationId)).monthlyRecurringBrl, 166.2);

  // Desligado, ele devolve em dias o que custou: 42 dias de R$ 39,90 num plano de R$ 126,30.
  const before = await subscriptionOf(organizationId);
  assert.equal(before.currentPeriodEnd, '2027-05-01');
  const off = await post('/api/billing/addons', visitor, { storeId, addonId: 'addon_fiscal', delta: -1 });
  assert.equal(off.status, 200, off.text);
  const after = await subscriptionOf(organizationId);
  assert.deepEqual([after.monthlyRecurringBrl, after.addonDays, after.currentPeriodEnd], [126.3, 13, '2027-05-14']);
  assert.equal(recurrence.auto_recurring.transaction_amount, 126.3);

  // Vencido o período, quem renova ou contrata de novo vê o preço de hoje e aceita outra vez.
  at(t, '2027-05-15T15:00:00Z');
  const terms = await h.request('GET', `/api/billing/terms?storeId=${storeId}&plan=${encodeSelection(starter)}`, { token: visitor });
  assert.match((terms.json?.terms as Terms).text, /89,90 por mês/);
  assert.equal((await order(storeId, starter)).amountBrl, 166.3);
});

test('CTR-38: preço que muda entre o pedido e o pagamento não entra na assinatura; adicional pago duas vezes é devolvido', async (t) => {
  await openContracting();
  setAddonPrice(t, 'addon_fiscal', 39.9);
  at(t, '2027-02-01T15:00:00Z');
  const starter: PlanSelection = { planId: 'starter', billingCycle: 'annual', addons: { addon_fiscal: 1 } };
  const res = await contract(starter);
  setAddonPrice(t, 'addon_fiscal', 89.9);
  const saved = (await read(`contracts/${String(res.json?.contractId)}`)) as Json;
  assert.equal((await notice('payment', mp.pay(String(saved.invoiceId)).id)).status, 200);
  const organizationId = String(saved.organizationId);
  const storeId = String(saved.storeId);
  const sub = await subscriptionOf(organizationId);
  assert.deepEqual([sub.monthlyRecurringBrl, sub.addonsBrl], [103.5, { addon_fiscal: 39.9 }], '63,60 do plano anual e 39,90 do adicional');

  // Encerrado antes, devolve pelo que foi pago: 7 de 12 meses de R$ 1.242,00.
  at(t, '2027-06-20T15:00:00Z');
  assert.equal(((await endAnnual(storeId, { preview: true })).json?.endRequest as Json).amountBrl, 724.5);

  // Assinatura gravada antes do preço por adicional: vale o que ela paga além do plano.
  await h.db.doc(`organizations/${organizationId}/subscriptions/current`).update({ addonsBrl: FieldValue.delete() });
  invalidateOrganizationEntitlementCache(organizationId);
  const off = await post('/api/billing/addons', visitor, { storeId, addonId: 'addon_fiscal', delta: -1 });
  assert.equal(off.status, 200, off.text);
  assert.equal((await subscriptionOf(organizationId)).monthlyRecurringBrl, 63.6);

  // Dois códigos Pix do mesmo adicional, os dois pagos.
  const one = await buyAddon(storeId, 'addon_fiscal');
  const two = await buyAddon(storeId, 'addon_fiscal');
  assert.notEqual(one.id, two.id);
  assert.equal((await notice('payment', one.payment.id)).status, 200);
  assert.equal((await notice('payment', two.payment.id)).status, 200);
  assert.deepEqual((await subscriptionOf(organizationId)).addons, { addon_fiscal: 1 });
  assert.deepEqual((await openIssues()).map((i) => [i.kind, i.chargeId]), [['refund_due', two.payment.id]]);
});

const switchAddon = async (storeId: string, delta: 1 | -1) => {
  if (delta > 0) return notice('payment', (await buyAddon(storeId, 'addon_extra_register')).payment.id);
  return post('/api/billing/addons', visitor, { storeId, addonId: 'addon_extra_register', delta });
};
const previewEnd = async (storeId: string) => {
  const res = await endAnnual(storeId, { preview: true });
  const { monthsToRefund, amountBrl } = (res.json?.endRequest || {}) as Json;
  return [monthsToRefund, amountBrl];
};

test('CTR-40: adicional desligado e comprado de novo por outro preço: só a unidade nova volta em dinheiro', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId } = await contractAndPay({ ...ANNUAL, addons: { addon_extra_register: 1 } });
  assert.equal((await switchAddon(storeId, -1)).status, 200);
  setAddonPrice(t, 'addon_extra_register', 89.9);
  assert.equal((await switchAddon(storeId, 1)).status, 200);
  at(t, '2027-02-10T15:00:00Z');
  assert.deepEqual(await previewEnd(storeId), [11, cents(11 * 118.9 + 11 * 89.9)], '11 meses do plano e do caixa novo');

  // Desligado também, o caixa novo sai pelo preço dele e não volta mais em dinheiro.
  const before = await subscriptionOf(organizationId);
  assert.equal((await switchAddon(storeId, -1)).status, 200);
  const sub = await subscriptionOf(organizationId);
  assert.deepEqual([sub.addons, sub.addonsBrl, sub.monthlyRecurringBrl], [{}, {}, 118.9]);
  const daysLeft = (Date.parse(String(before.currentPeriodEnd)) - Date.parse('2027-02-10')) / 86_400_000;
  assert.equal(Number(sub.addonDays) - Number(before.addonDays), Math.floor((daysLeft * 89.9) / 118.9));
  assert.deepEqual(await previewEnd(storeId), [11, 1307.9]);
});

test('CTR-41: adicional que passou para a renovação e foi desligado não volta de nenhuma das compras', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId, invoiceId } = await contractAndPay(ANNUAL);
  await payOnce(organizationId, invoiceId);
  await switchAddon(storeId, 1);
  at(t, '2027-02-01T18:00:00Z');
  await orderAndPay(storeId, { ...ANNUAL, addons: { addon_extra_register: 1 } });
  // Dois pedidos que leram a mesma assinatura desligam um caixa só.
  await switchAddon(storeId, 1);
  assert.deepEqual((await subscriptionOf(organizationId)).addons, { addon_extra_register: 2 });
  const { removeAddon } = await import('../../server/saasBilling.ts');
  const store = { ...(await read(`stores/${storeId}`)), id: storeId } as unknown as StoreTenant;
  const subscription = (await subscriptionOf(organizationId)) as unknown as OrganizationSubscription;
  const turnOff = () => removeAddon({ store, subscription, addonId: 'addon_extra_register', correlationId: 'corr' });
  await Promise.all([turnOff(), turnOff()]);
  assert.deepEqual((await subscriptionOf(organizationId)).addons, { addon_extra_register: 1 });
  await switchAddon(storeId, -1);
  assert.deepEqual((await subscriptionOf(organizationId)).addons, {});
  at(t, '2027-02-20T15:00:00Z');
  assert.deepEqual(await previewEnd(storeId), [23, 2734.7]);
});

test('CTR-42: contestada a compra de um caixa já desligado, o caixa comprado depois continua', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId } = await contractAndPay();
  const old = await buyAddon(storeId, 'addon_extra_register');
  await notice('payment', old.payment.id);
  await switchAddon(storeId, -1);
  assert.equal((await withdraw(storeId, old.id)).status, 409, 'já virou dias do plano');
  await switchAddon(storeId, 1);
  Object.assign(old.payment, { status: 'charged_back', status_detail: 'settled' });
  assert.equal((await notice('payment', old.payment.id)).status, 200);
  const sub = await subscriptionOf(organizationId);
  assert.deepEqual([sub.addons, sub.monthlyRecurringBrl], [{ addon_extra_register: 1 }, cents(144.4 + 49.9)]);
});

test('CTR-43: desistir da compra que o fim do anual já tirou não corta o mês que continua pago', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId, invoiceId } = await contractAndPay(ANNUAL);
  await payOnce(organizationId, invoiceId);
  at(t, '2027-02-01T18:00:00Z');
  const renewal = await orderAndPay(storeId, ANNUAL);
  at(t, '2027-02-02T15:00:00Z');
  assert.equal((await endAnnual(storeId)).status, 200);
  assert.equal(((await read(`organizations/${organizationId}/invoices/${renewal.id}`)) as Json).isUndone, true);
  assert.equal((await withdraw(storeId, renewal.id)).json?.isRefunded, true);
  const sub = await subscriptionOf(organizationId);
  assert.deepEqual([sub.status, sub.currentPeriodEnd], ['active', '2027-03-01']);
  assert.deepEqual(mp.refunds.map((r) => [r.paymentId, r.amountBrl]), [[renewal.payment.id, 1426.8]]);
});

test('CTR-44: com uma parte já devolvida antes, o resto do anual volta sem cortar o mês em curso', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId, payment } = await contractAndPay(ANNUAL);
  payment.transaction_amount_refunded = 800;
  assert.equal((await notice('payment', payment.id)).status, 200);
  at(t, '2027-02-10T15:00:00Z');
  assert.equal(((await endAnnual(storeId)).json?.endRequest as Json).amountBrl, 626.8);
  const [issue] = await openIssues();
  assert.equal((await post(`/api/super-admin/billing-issues/${String(issue.id)}/refund`, superAdmin, {})).status, 200);
  const sub = await subscriptionOf(organizationId);
  assert.deepEqual([sub.status, sub.currentPeriodEnd, payment.status], ['active', '2027-03-01', 'refunded']);
});

test('CTR-45: resposta cortada na devolução repete a mesma chave; Pix em análise conta como aceito', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { storeId } = await contractAndPay(ANNUAL);
  at(t, '2027-02-20T15:00:00Z');
  await endAnnual(storeId);
  const refund = async () => {
    const [issue] = await openIssues();
    return post(`/api/super-admin/billing-issues/${String(issue.id)}/refund`, superAdmin, {});
  };
  mp.isRefundAnswerCut = true;
  assert.equal((await refund()).status, 502);
  mp.isRefundAnswerCut = false;
  mp.isInContingency = true;
  assert.equal((await refund()).status, 200);
  assert.deepEqual(mp.refunds.map((r) => r.amountBrl), [1307.9], 'uma devolução só');
  assert.deepEqual(await openIssues(), []);
});

test('CTR-46: desistência pedida enquanto o servidor confere o pagamento não perde a devolução', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId } = await contractAndPay();
  const renewal = await order(storeId, ESSENTIAL);
  // Os avisos se perderam. O relógio acha a tentativa recusada e a aprovada; entre as duas, o cliente desiste.
  const refused = mp.pay(renewal.id, { status: 'rejected' });
  const paid = mp.pay(renewal.id);
  mp.onCall = async (_method, path) => {
    if (!path.endsWith(refused.id)) return;
    mp.onCall = null;
    mp.hasBalance = false;
    assert.equal((await withdraw(storeId, renewal.id)).json?.isRefunded, false, 'sem saldo na conta');
  };
  at(t, '2027-02-01T15:11:00Z');
  await billingClock();
  assert.equal((await read(`billingCharges/${renewal.id}`))?.hasRefundPending, true);
  mp.hasBalance = true;
  at(t, '2027-02-01T16:15:00Z');
  await billingClock();
  assert.deepEqual(mp.refunds.map((r) => r.paymentId), [paid.id]);
  assert.equal(((await read(`organizations/${organizationId}/invoices/${renewal.id}`)) as Json).status, 'refunded');
  assert.equal((await read(`billingCharges/${renewal.id}`))?.nextCheckAt, undefined);
});

// ---------------------------------------------------------------------------- Adicional, plano menor e contratação fechada

test('CTR-47: o adicional mostra o valor antes de cobrar, guarda a confirmação e dá a cópia só ao proprietário', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { contractId, organizationId, storeId } = await contractAndPay();
  const ask = (extra: Json = {}, token = visitor) => post('/api/billing/addons', token, { storeId, addonId: 'addon_extra_register', delta: 1, ...extra });
  const chargesBefore = mp.payments.size;
  const asked = await ask();
  const terms = asked.json?.terms as Terms & { confirmation: string; amountBrl: number };
  assert.equal(asked.json?.invoice, undefined);
  assert.match(terms.text, /Caixa/);
  assert.ok(terms.text.includes(contractId), 'cita o contrato do plano');
  assert.match(terms.confirmation, /R\$ 48,24 agora e R\$ 49,90 por mês/);
  assert.deepEqual([(await ask({ termHash: 'x'.repeat(64) })).json?.error, (await ask({ termHash: terms.hash }, SYNTHETIC_TOKENS.adminS1)).status], ['TERMS_CHANGED', 403]);
  assert.equal(mp.payments.size, chargesBefore, 'nada foi cobrado sem a confirmação');

  const paid = await ask({ termHash: terms.hash });
  assert.equal(paid.status, 200, paid.text);
  const invoice = paid.json?.invoice as { id: string; amountBrl: number; hasAcceptance: boolean };
  assert.deepEqual([invoice.amountBrl, invoice.hasAcceptance], [terms.amountBrl, true]);
  const saved = (await read(`contractAcceptances/${invoice.id}`)) as Json;
  assert.deepEqual(
    [saved.kind, saved.termHash, saved.termText, saved.uid, saved.organizationId, saved.previousContractId, saved.chargeBrl],
    ['addon', terms.hash, terms.text, visitorUid, organizationId, contractId, terms.amountBrl],
  );
  const copy = (token: string, id = invoice.id) => h.request('GET', `/api/billing/addon-orders/${id}/document?storeId=${storeId}`, { token });
  const pdf = await copy(visitor);
  assert.deepEqual([pdf.status, pdf.text.slice(0, 5)], [200, '%PDF-']);
  assert.equal((await copy(SYNTHETIC_TOKENS.adminS1)).status, 403);
  assert.equal((await copy(visitor, contractId)).status, 404, 'o contrato do plano tem o próprio endereço');

  // O aceite de outra empresa não sai nem para quem é dono de uma loja.
  await h.db.doc('contractAcceptances/inv_alheio').set({ ...saved, contractId: 'inv_alheio', organizationId: SYNTHETIC_ORG_1 });
  assert.equal((await copy(visitor, 'inv_alheio')).status, 404);
});

test('CTR-48: com a contratação fechada, a loja que já usa o sistema também não é cobrada sem aceitar os termos', async () => {
  const query = `storeId=${SYNTHETIC_STORE_1}&plan=${encodeSelection(ESSENTIAL)}`;
  const asked = await h.request('GET', `/api/billing/terms?${query}`, { token: SYNTHETIC_TOKENS.adminS1 });
  assert.deepEqual([asked.status, asked.json?.error], [503, 'CONTRACTING_NOT_CONFIGURED']);
  const res = await post('/api/billing/checkout', SYNTHETIC_TOKENS.adminS1, {
    storeId: SYNTHETIC_STORE_1, targetPlanId: 'essential', billingCycle: 'monthly', addons: {},
  });
  assert.deepEqual([res.status, res.json?.error], [503, 'CONTRACTING_NOT_CONFIGURED']);
  assert.equal(stub.calls.length, 0);
});

test('CTR-49: plano menor que o uso da empresa é recusado antes do termo, dizendo o que ajustar', async () => {
  await openContracting();
  const admin = SYNTHETIC_TOKENS.adminS1;
  const terms = (selection: PlanSelection) =>
    h.request('GET', `/api/billing/terms?storeId=${SYNTHETIC_STORE_1}&plan=${encodeSelection(selection)}`, { token: admin });
  const starter: PlanSelection = { planId: 'starter', billingCycle: 'monthly', addons: {} };
  await h.db.doc('stores/filial_ctr').set({ ...((await read(`stores/${SYNTHETIC_STORE_1}`)) as Json), name: 'Filial' });
  const refused = await terms(starter);
  assert.deepEqual([refused.status, refused.json?.error], [409, 'PLAN_TOO_SMALL']);
  assert.match(String(refused.json?.message), /até 2 pessoas, e a empresa tem 4.*1 loja, e a empresa tem 2/);
  const order = await post('/api/billing/checkout', admin, { storeId: SYNTHETIC_STORE_1, targetPlanId: 'starter', billingCycle: 'monthly', addons: {} });
  assert.equal(order.json?.error, 'PLAN_TOO_SMALL', 'o pedido direto também');

  // Duas pessoas a menos e a filial fechada: cabe.
  for (const uid of ['uid_cashier_s1', 'uid_stockist_s1']) await h.db.doc(`users/${uid}`).update({ active: false });
  await h.db.doc('stores/filial_ctr').update({ status: 'suspended' });
  assert.equal((await terms(starter)).status, 200);
  assert.equal(stub.calls.length, 0);
});

test('CTR-50: pagamento recusado não cria a loja; o cliente vê a recusa e paga de novo no mesmo pedido', async () => {
  await openContracting();
  const contractId = String((await contract()).json?.contractId);
  const { invoiceId, storeId } = (await read(`contracts/${contractId}`)) as { invoiceId: string; storeId: string };
  await notice('payment', mp.pay(invoiceId, { status: 'rejected' }).id);
  const refused = await view(contractId);
  assert.deepEqual([refused.contract.status, (refused.payment.lastAttempt as Json).status], ['awaiting_payment', 'rejected']);
  assert.ok(refused.payment.checkoutUrl, 'o link continua valendo');
  assert.equal(await read(`stores/${storeId}`), undefined);

  await notice('payment', mp.pay(invoiceId).id);
  assert.equal((await view(contractId)).contract.status, 'active');
  assert.ok(await read(`stores/${storeId}`));
});

test('CTR-51: dois cliques ao mesmo tempo abrem um só pedido, na loja nova e na renovação', async () => {
  await openContracting();
  const both = await Promise.all([contract(), contract()]);
  assert.deepEqual(both.map((r) => r.status), [200, 200]);
  assert.equal((await readAll('contracts')).length, 1);
  assert.equal(mp.preferences.filter((p) => !p.isClosed).length, 1);

  const [first, second] = await Promise.all([order(SYNTHETIC_STORE_1, ANNUAL_PRO, {}, SYNTHETIC_TOKENS.adminS1), order(SYNTHETIC_STORE_1, ANNUAL_PRO, {}, SYNTHETIC_TOKENS.adminS1)]);
  assert.equal(first.id, second.id);
  assert.equal([...mp.preapprovals.values()].filter((p) => p.status === 'pending').length, 1);
  assert.equal((await readAll(`organizations/${SYNTHETIC_ORG_1}/invoices`)).filter((i) => i.status === 'pending').length, 1);
});

test('CTR-52: na cópia em PDF, o destaque de uma cláusula continua depois da troca de página', async () => {
  const { renderContractPdf } = await import('../../server/contractPdf.ts');
  await openContracting();
  const { contractId } = await contractAndPay();
  const saved = (await read(`contractAcceptances/${contractId}`)) as unknown as ContractAcceptance;
  const pdf = await renderContractPdf({ ...saved, termText: `**${'Este trecho limita direitos. '.repeat(300)}**`, annexText: '' });
  const pages = [...pdf.toString('latin1').matchAll(/FlateDecode\s*>>\s*stream\n([\s\S]*?)\nendstream/g)]
    .map(([, data]) => {
      try {
        return inflateSync(Buffer.from(data, 'latin1')).toString('latin1');
      } catch {
        return '';
      }
    })
    .filter((content) => / Tf\b/.test(content));
  const fontsOf = (content: string) => [...new Set([...content.matchAll(/\/(F\d+) 12 Tf/g)].map((m) => m[1]))];
  assert.equal(fontsOf(pages[0]).length, 1);
  assert.deepEqual(fontsOf(pages[1]), fontsOf(pages[0]));
});

test('CTR-53: com a contratação fechada, a loja não compra módulo; desligar o que já tem continua valendo', async () => {
  await openContracting();
  const { organizationId, storeId } = await contractAndPay({ ...ESSENTIAL, addons: { addon_extra_register: 1 } });
  const change = (delta: number, extra: Json = {}) => post('/api/billing/addons', visitor, { storeId, addonId: 'addon_extra_register', delta, ...extra });
  const asked = await change(1);
  assert.equal(asked.status, 200, asked.text);
  const before = (await readAll(`organizations/${organizationId}/invoices`)).length;

  await openContracting({ isEnabled: false });
  const { hash } = asked.json?.terms as { hash: string };
  for (const res of [await change(1), await change(1, { termHash: hash })]) {
    assert.deepEqual([res.status, res.json?.error], [503, 'CONTRACTING_NOT_CONFIGURED'], res.text);
  }
  assert.equal((await readAll(`organizations/${organizationId}/invoices`)).length, before, 'nenhuma cobrança nova');
  assert.equal((await change(-1)).status, 200);
});

test('CTR-54: o termo manda a loja pedir ao contador que verifique a comunicação com a SEFAZ', async () => {
  const clause = TERMS_TEXT.split('\n').find((line) => line.startsWith('13.12.')) || '';
  assert.match(clause, /deve pedir ao contador que verifique a comunicação com a SEFAZ/);
  assert.match(clause, /Testar conexão com a SEFAZ/, 'aponta o botão que existe no Hub Fiscal');
  assert.match(clause, /QR Code/);
  assert.match(clause, /não tira a nossa obrigação de corrigir/, 'a loja não assume falha do sistema');
});

// ---------------------------------------------------------------------------- Mensal pago pelo cliente, anual com cobrança automática

const savedContract = async (res: { json?: Json | null }) =>
  (await read(`contracts/${String(res.json?.contractId)}`)) as Json & { invoiceId: string; organizationId: string; storeId: string };
const invoiceOf = async (organizationId: string, id: string) => (await read(`organizations/${organizationId}/invoices/${id}`)) as Json;
/** O cliente autorizou a cobrança automática na página do Mercado Pago. */
async function authorize(invoiceId: string) {
  const recurrence = mp.preapprovalOf(invoiceId);
  recurrence.status = 'authorized';
  return { recurrence, answer: await notice('subscription_preapproval', recurrence.id) };
}
const isGone = (status: string) => status === 'cancelled' || status === 'canceled';

test('CTR-55: o servidor escolhe a forma pelo período: mensal no Checkout Pro, anual na cobrança automática', async () => {
  await openContracting();
  const admin = SYNTHETIC_TOKENS.adminS1;
  // A tela não escolhe: a forma que ela mandar é ignorada.
  const monthly = await order(SYNTHETIC_STORE_1, PRO, { paymentMethod: 'cartao_recorrente' }, admin);
  assert.deepEqual([mp.preapprovals.size, mp.preferences.length], [0, 1]);
  assert.equal((await invoiceOf(SYNTHETIC_ORG_1, monthly.id)).paymentMethod, 'checkout_pro');
  const annual = await order(SYNTHETIC_STORE_1, ANNUAL_PRO, { paymentMethod: 'checkout_pro' }, admin);
  assert.deepEqual([mp.preapprovals.size, mp.preferences.length], [1, 1]);
  assert.equal((await invoiceOf(SYNTHETIC_ORG_1, annual.id)).paymentMethod, 'cartao_recorrente');

  const res = await contract(ANNUAL);
  assert.equal(res.status, 200, res.text);
  assert.match(String(res.json?.checkoutUrl), /subscriptions\/checkout/);
  const { body } = mp.preapprovalOf((await savedContract(res)).invoiceId);
  assert.equal(body?.status, 'pending', 'sem plano cadastrado, o comprador escolhe o meio na página do Mercado Pago');
  assert.deepEqual(body?.auto_recurring, {
    ...(body?.auto_recurring as Json),
    frequency: 12,
    frequency_type: 'months',
    transaction_amount: quotePlan(ANNUAL).chargeBrl,
    currency_id: 'BRL',
  });
  assert.match(String(body?.back_url), /^https:\/\/app\.campopet\.test\/\?contratacao=/);
  assert.equal(mp.preferences.length, 1, 'o anual não cria link de pagamento único');
});

test('CTR-56: no anual, autorizar não cria a loja; a primeira cobrança aprovada cria, uma vez só', async () => {
  await openContracting();
  const res = await contract(ANNUAL);
  const { invoiceId, organizationId, storeId } = await savedContract(res);
  const contractId = String(res.json?.contractId);
  const { recurrence, answer } = await authorize(invoiceId);
  assert.deepEqual([answer.status, answer.json?.reason], [200, 'card_authorized'], answer.text);
  assert.equal(await read(`stores/${storeId}`), undefined, 'nada foi pago ainda');
  const waiting = (await view(contractId)).payment;
  assert.deepEqual([waiting.status, waiting.checkoutUrl], ['pending', undefined], 'o link usado some');
  assert.ok(waiting.cardAuthorizedAt);

  const payment = mp.pay(invoiceId, { payment_type_id: 'credit_card' });
  await Promise.all([notice('payment', payment.id), notice('payment', payment.id)]);
  await notice('subscription_preapproval', recurrence.id);
  assert.equal(((await read(`stores/${storeId}`)) as Json).status, 'active');
  assert.equal((await readAll('stores')).length, 3);
  const sub = await subscriptionOf(organizationId);
  assert.deepEqual([sub.status, sub.billingCycle, sub.mpPreapprovalId, sub.contractId], ['active', 'annual', recurrence.id, contractId]);
  const days = (Date.parse(String(sub.currentPeriodEnd)) - Date.now()) / 86_400_000;
  assert.ok(days > 362 && days < 367, `12 meses, e não 24: ${days}`);
  assert.equal(recurrence.status, 'authorized');
  assert.deepEqual(await openIssues(), []);
});

test('CTR-57: primeira cobrança recusada não libera nada e fecha depois das tentativas, cancelando a cobrança automática', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const res = await contract(ANNUAL);
  const contractId = String(res.json?.contractId);
  const { invoiceId, storeId } = await savedContract(res);
  const { recurrence } = await authorize(invoiceId);
  await notice('payment', mp.pay(invoiceId, { status: 'rejected', payment_type_id: 'credit_card' }).id);
  assert.equal(((await view(contractId)).payment.lastAttempt as Json).status, 'rejected');
  assert.equal(await read(`stores/${storeId}`), undefined);

  at(t, '2027-02-08T15:00:00Z');
  await billingClock();
  assert.equal((await savedContract(res)).status, 'awaiting_payment', 'o Mercado Pago ainda pode tentar de novo');
  assert.equal(recurrence.status, 'authorized');
  at(t, '2027-02-13T15:00:00Z');
  await billingClock();
  const closed = await savedContract(res);
  assert.deepEqual([closed.status, closed.closedReason], ['canceled', 'expired']);
  assert.ok(isGone(recurrence.status), 'sem cancelar, o cartão seria cobrado por um pedido encerrado');
});

test('CTR-58: link do anual abandonado fecha em 3 dias, e autorização atrasada é cancelada', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const res = await contract(ANNUAL);
  const { invoiceId, storeId } = await savedContract(res);
  const recurrence = mp.preapprovalOf(invoiceId);
  at(t, '2027-02-04T16:00:00Z');
  await billingClock();
  assert.deepEqual([(await savedContract(res)).status, (await savedContract(res)).closedReason], ['canceled', 'expired']);
  assert.ok(isGone(recurrence.status));

  // O cancelamento não chegou a tempo: a autorização de um pedido encerrado não pode seguir cobrando.
  const late = await authorize(invoiceId);
  assert.equal(late.answer.json?.reason, 'invoice_canceled');
  assert.ok(isGone(recurrence.status));
  assert.equal(await read(`stores/${storeId}`), undefined);
});

test('CTR-59: o Mercado Pago escreve "cancelled" ou "canceled", e o pedido anual sem pagamento termina nos dois', async () => {
  await openContracting();
  for (const status of ['cancelled', 'canceled']) {
    visitorUid = `uid_novo_${crypto.randomBytes(4).toString('hex')}`;
    visitor = h.addAccount({ uid: visitorUid, email: `${visitorUid}@gmail.test`, name: 'Marina Prado' });
    const res = await contract(ANNUAL);
    const { invoiceId } = await savedContract(res);
    const { recurrence } = await authorize(invoiceId);
    recurrence.status = status;
    assert.equal((await notice('subscription_preapproval', recurrence.id)).status, 200);
    const closed = await savedContract(res);
    assert.deepEqual([closed.status, closed.closedReason], ['canceled', 'recurrence_canceled'], status);
  }
});

test('CTR-60: quem paga o anual e cancela a cobrança logo depois fica com os 12 meses, mesmo sem o aviso do pagamento', async () => {
  await openContracting();
  const res = await contract(ANNUAL);
  const { invoiceId, organizationId, storeId } = await savedContract(res);
  const { recurrence } = await authorize(invoiceId);
  mp.pay(invoiceId, { payment_type_id: 'credit_card' });
  recurrence.status = 'canceled';
  assert.equal((await notice('subscription_preapproval', recurrence.id)).status, 200);
  assert.ok(await read(`stores/${storeId}`));
  const sub = await subscriptionOf(organizationId);
  assert.deepEqual([sub.status, sub.recurrenceStatus], ['active', 'cancelled']);
});

test('CTR-61: CNPJ que ganhou outra loja durante o pagamento do anual: devolve e para a cobrança automática', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const res = await contract(ANNUAL);
  const { invoiceId, storeId } = await savedContract(res);
  const { recurrence } = await authorize(invoiceId);
  await h.db.doc('stores/outra').set({ name: 'Outra', cnpj: formatCnpj(NEW_CNPJ), status: 'active', organizationId: 'org_outra' });
  const payment = mp.pay(invoiceId);
  assert.equal((await notice('payment', payment.id)).json?.reason, 'refund_required');
  assert.equal(await read(`stores/${storeId}`), undefined);
  assert.deepEqual((await openIssues()).map((i) => [i.kind, i.amountBrl]), [['refund_due', payment.transaction_amount]]);
  at(t, '2027-02-01T15:11:00Z');
  await billingClock();
  assert.ok(isGone(recurrence.status));
});

test('CTR-62: e-mail da conta do Mercado Pago: sugere o do login, aceita outro no anual e confere no servidor', async () => {
  await openContracting();
  const terms = await publicTerms(ANNUAL);
  const send = async (selection: PlanSelection, payerEmail?: unknown) =>
    post('/api/contracts', visitor, {
      ...selection,
      company: COMPANY,
      ...(await acceptanceOf(selection === ANNUAL ? terms : await publicTerms(selection))),
      payerEmail,
    });
  for (const bad of ['sem-arroba', 'a@b', 'a b@c.com', 12, `${'a'.repeat(250)}@c.com`]) {
    const res = await send(ANNUAL, bad);
    assert.deepEqual([res.status, res.json?.error], [422, 'INVALID_PAYER_EMAIL'], String(bad));
  }
  assert.equal(mp.preapprovals.size, 0);
  const own = await send(ANNUAL);
  assert.equal(mp.preapprovalOf((await savedContract(own)).invoiceId).body?.payer_email, `${visitorUid}@gmail.test`);
  const other = await send(ANNUAL, ' Loja.MP@example.test ');
  assert.equal(other.status, 200, other.text);
  assert.equal(String(mp.preapprovalOf((await savedContract(other)).invoiceId).body?.payer_email).toLowerCase(), 'loja.mp@example.test');
  assert.ok(isGone(mp.preapprovalOf((await readAll('contracts')).find((c) => c.id === own.json?.contractId)?.invoiceId as string).status), 'trocar o e-mail encerra o link antigo');
  assert.equal((await send(ESSENTIAL, 'sem-arroba')).status, 200, 'no mensal o campo não existe');
});

test('CTR-63: desistir do anual em 7 dias devolve tudo e cancela a cobrança automática', async () => {
  await openContracting();
  const { organizationId, storeId, invoiceId, payment } = await contractAndPay(ANNUAL);
  const res = await withdraw(storeId, invoiceId);
  assert.deepEqual([res.status, res.json?.isRefunded], [200, true], res.text);
  assert.deepEqual(mp.refunds.map((r) => [r.paymentId, r.amountBrl]), [[payment.id, payment.transaction_amount]]);
  assert.ok(isGone(mp.preapprovalOf(invoiceId).status));
  assert.equal((await subscriptionOf(organizationId)).status, 'canceled');
});

test('CTR-64: encerrar o anual no meio cancela a cobrança automática e devolve os meses sem uso', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { storeId, invoiceId } = await contractAndPay(ANNUAL);
  at(t, '2027-06-10T15:00:00Z');
  const res = await endAnnual(storeId);
  assert.equal((res.json?.endRequest as Json).monthsToRefund, 7, res.text);
  assert.ok(isGone(mp.preapprovalOf(invoiceId).status));
});

test('CTR-65: adicional no anual entra na próxima cobrança automática pelo preço de 12 meses', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { storeId, invoiceId } = await contractAndPay(ANNUAL);
  const recurrence = mp.preapprovalOf(invoiceId);
  const plan = recurrence.auto_recurring.transaction_amount;
  const addon = await buyAddon(storeId, 'addon_extra_register');
  assert.equal((await notice('payment', addon.payment.id)).status, 200);
  assert.equal(recurrence.auto_recurring.transaction_amount, cents(plan + 49.9 * 12));
  await switchAddon(storeId, -1);
  assert.equal(recurrence.auto_recurring.transaction_amount, plan);
});

test('CTR-66: renovação anual sem aviso: o servidor procura a cobrança no dia seguinte e repete até achar', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, invoiceId } = await contractAndPay(ANNUAL);
  const end = async () => (await subscriptionOf(organizationId)).currentPeriodEnd;
  at(t, '2028-02-02T13:00:00Z');
  await billingClock();
  assert.equal(await end(), '2028-02-01', 'a cobrança ainda não saiu');
  mp.pay(invoiceId, { payment_type_id: 'credit_card' });
  at(t, '2028-02-03T14:00:00Z');
  await billingClock();
  assert.equal(await end(), '2029-02-03', 'vencido, o período novo começa no dia em que o pagamento foi achado');
  at(t, '2028-02-05T14:00:00Z');
  await billingClock();
  assert.equal(await end(), '2029-02-03', 'a mesma cobrança não renova duas vezes');
  // No ano seguinte a conferência volta sozinha.
  mp.pay(invoiceId, { payment_type_id: 'credit_card' });
  at(t, '2029-02-04T14:00:00Z');
  await billingClock();
  assert.equal(await end(), '2030-02-04');
});

test('CTR-67: cobrança automática cancelada no Mercado Pago sem aviso aparece na conferência da renovação', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, invoiceId } = await contractAndPay(ANNUAL);
  mp.preapprovalOf(invoiceId).status = 'canceled';
  at(t, '2028-02-02T13:00:00Z');
  await billingClock();
  const sub = await subscriptionOf(organizationId);
  assert.deepEqual([sub.recurrenceStatus, sub.currentPeriodEnd], ['cancelled', '2028-02-01']);
  assert.equal((await read(`billingCharges/${invoiceId}`))?.nextCheckAt, undefined, 'não há mais o que esperar');
});

test('CTR-68: quem já tem a cobrança automática mensal segue com ela; só muda quando paga outro contrato', async () => {
  await openContracting();
  const { organizationId, storeId } = await contractAndPay();
  const { recurrence, invoice } = await payByCard(storeId);
  const before = await subscriptionOf(organizationId);
  await notice('payment', mp.pay(invoice.id, { transaction_amount: invoice.amountBrl }).id);
  const renewed = await subscriptionOf(organizationId);
  assert.ok(String(renewed.currentPeriodEnd) > String(before.currentPeriodEnd), 'a mensalidade automática continua valendo');

  const annual = await order(storeId, ANNUAL);
  assert.equal(recurrence.status, 'authorized', 'abrir o pedido não cancela o que o cliente autorizou');
  await authorize(annual.id);
  assert.equal(recurrence.status, 'authorized', 'autorizar também não');
  await notice('payment', mp.pay(annual.id).id);
  assert.ok(isGone(recurrence.status), 'pago o anual, o mensal para: sem isso seriam duas cobranças');
  const sub = await subscriptionOf(organizationId);
  assert.deepEqual([sub.billingCycle, sub.mpPreapprovalId], ['annual', mp.preapprovalOf(annual.id).id]);
});

test('CTR-69: anual pago de uma vez vai até o fim sem cobrança; a renovação passa a ser automática', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId, invoiceId } = await contractAndPay(ANNUAL);
  await payOnce(organizationId, invoiceId);
  at(t, '2028-01-20T15:00:00Z');
  const renewal = await orderAndPay(storeId, ANNUAL);
  const sub = await subscriptionOf(organizationId);
  assert.deepEqual([sub.currentPeriodEnd, sub.mpPreapprovalId], ['2029-02-01', mp.preapprovalOf(renewal.id).id]);
});

test('CTR-70: sem https no endereço do sistema, o anual não abre a cobrança e diz o motivo', async () => {
  const { createPlanCharge } = await import('../../server/saasBilling.ts');
  const open = (returnUrl: string) =>
    createPlanCharge({ organizationId: SYNTHETIC_ORG_1, selection: ANNUAL, payerEmail: 'loja@example.test', returnUrl, simulated: false, correlationId: 'corr' });
  await assert.rejects(open('http://app.campopet.test/'), { code: 'BILLING_RETURN_URL_NOT_HTTPS' });
  assert.equal(mp.preapprovals.size, 0);
  assert.equal((await open('https://app.campopet.test/')).status, 'pending');
});

test('CTR-71: devolução recusada depois de 180 dias fica aberta e diz ao administrador para devolver por fora', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { storeId } = await contractAndPay(ANNUAL);
  at(t, '2027-09-10T15:00:00Z');
  assert.equal((await endAnnual(storeId)).status, 200);
  const [issue] = await openIssues();
  assert.match(String(issue.detail), /180 dias/);
  mp.hasBalance = false;
  const res = await post(`/api/super-admin/billing-issues/${String(issue.id)}/refund`, superAdmin, {});
  assert.deepEqual([res.status, res.json?.error], [409, 'REFUND_TOO_OLD'], res.text);
  assert.match(res.text, /Pix ou transferência/);
  assert.equal((await openIssues()).length, 1, 'a pendência não some');
});

test('CTR-72: o termo diz a verdade sobre as duas formas, e o anual pede a autorização da cobrança', async () => {
  await openContracting();
  const [monthly, annual] = [await publicTerms(ESSENTIAL), await publicTerms(ANNUAL)];
  assert.match(annual.text, /só autorizar a cobrança também não libera/);
  assert.match(annual.text, /ou de outro meio que o Mercado Pago oferecer/);
  assert.match(annual.confirmations.at(-1)!, /a cada 12 meses.*até eu cancelar/);
  assert.equal(annual.confirmations.length, monthly.confirmations.length + 1);
  assert.doesNotMatch(monthly.confirmations.join(), /cobrança automática/);
});

test('CTR-81: o termo diz quando o aviso aparece e quantos dias úteis a loja tem para pagar', async () => {
  await openContracting();
  const { text, confirmations, version } = await publicTerms(ESSENTIAL);
  assert.equal(version, '2027-01-v7', 'mudou o texto, muda a versão');
  const clause = (number: string) => text.split('\n').find((line) => line.startsWith(`${number}. `)) || '';
  assert.match(clause('5.3'), /10 dias antes.*30 dias antes.*15, 10 e 5 dias/);
  assert.match(clause('5.4'), /5 dias úteis no plano mensal e de 15 dias úteis no plano anual.*bloqueadas/);
  assert.match(clause('6.4'), /sem tolerância/);
  assert.match(text, /- \*\*Se o plano vencer, você tem 5 dias úteis de tolerância no mensal e 15 dias úteis no anual/);
  assert.match(confirmations.join(), /bloqueio depois de 5 dias úteis de atraso no mensal e de 15 no anual/);
  assert.doesNotMatch(text + confirmations.join(), /5 dias de (tolerância|atraso)/);
});

// ---------------------------------------------------------------------------- Renovação automática: data e recusa

/** Loja no plano anual desde 01/02/2027, com a cobrança automática ativa. */
async function annualStore(t: TestContext) {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const store = await contractAndPay(ANNUAL);
  return { ...store, recurrence: mp.preapprovalOf(store.invoiceId) };
}
const declineRenewal = (invoiceId: string) =>
  notice('payment', mp.pay(invoiceId, { status: 'rejected', payment_type_id: 'credit_card' }).id);
const stopRecurrenceOf = (storeId: string) => post('/api/billing/cancel-recurrence', visitor, { storeId });
const noticeNow = async (organizationId: string) =>
  String(describePlanNotice((await subscriptionOf(organizationId)) as unknown as OrganizationSubscription)?.text);

test('CTR-73: o aviso de 30 dias conta da cobrança do Mercado Pago, e não do vencimento da loja', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId, invoiceId } = await contractAndPay(ANNUAL);
  assert.equal((await subscriptionOf(organizationId)).nextChargeOn, '2028-02-01');
  await payOnce(organizationId, invoiceId);
  at(t, '2028-01-20T15:00:00Z');
  const renewal = await orderAndPay(storeId, ANNUAL);
  const sub = await subscriptionOf(organizationId);
  assert.deepEqual([sub.nextChargeOn, sub.currentPeriodEnd], ['2029-01-20', '2029-02-01']);
  at(t, '2028-12-21T15:00:00Z');
  assert.match(await noticeNow(organizationId), /Em 20\/01\/2029, o plano anual será renovado/);

  // Cobrada com atraso, a seguinte continua contando do dia marcado.
  at(t, '2029-01-26T15:00:00Z');
  await notice('payment', mp.pay(renewal.id, { payment_type_id: 'credit_card' }).id);
  assert.equal((await subscriptionOf(organizationId)).nextChargeOn, '2030-01-20');

  // O plano mensal é pago pelo cliente: não sobra data de cobrança automática.
  await orderAndPay(storeId, PRO);
  assert.equal((await subscriptionOf(organizationId)).nextChargeOn, undefined);
});

test('CTR-74: do mensal para o anual no meio do mês, os dias trazidos não adiam a data da cobrança', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId } = await contractAndPay();
  at(t, '2027-02-10T15:00:00Z');
  await orderAndPay(storeId, ANNUAL);
  const sub = await subscriptionOf(organizationId);
  assert.equal(sub.nextChargeOn, '2028-02-10');
  assert.ok(String(sub.currentPeriodEnd) > '2028-02-20', 'a loja vale mais dias');
});

test('CTR-75: renovação anual recusada aparece na tela e some quando a nova tentativa dá certo', async (t) => {
  const { organizationId, invoiceId } = await annualStore(t);
  // Recusa atrasada, da primeira cobrança: não é da renovação.
  await declineRenewal(invoiceId);
  assert.equal((await subscriptionOf(organizationId)).renewalDeclinedAt, undefined);
  at(t, '2028-02-01T18:00:00Z');
  const first = mp.pay(invoiceId, { status: 'rejected', date_created: '2027-02-01T14:00:00.000-04:00' });
  await notice('payment', first.id);
  assert.equal((await subscriptionOf(organizationId)).renewalDeclinedAt, undefined, 'achada agora, mas é do ano passado');

  await declineRenewal(invoiceId);
  const declined = await subscriptionOf(organizationId);
  assert.deepEqual([declined.renewalDeclinedAt, declined.currentPeriodEnd], ['2028-02-01', '2028-02-01']);
  assert.match(await noticeNow(organizationId), /não conseguiu cobrar a renovação.*Pagar com outro cartão/);
  assert.equal((await invoiceOf(organizationId, invoiceId)).status, 'paid', 'a compra do ano passado continua paga');

  at(t, '2028-02-04T18:00:00Z');
  await notice('payment', mp.pay(invoiceId, { payment_type_id: 'credit_card' }).id);
  const renewed = await subscriptionOf(organizationId);
  assert.deepEqual([renewed.renewalDeclinedAt, renewed.nextChargeOn], [undefined, '2029-02-01']);
  await declineRenewal(invoiceId);
  assert.equal((await subscriptionOf(organizationId)).renewalDeclinedAt, undefined, 'aviso atrasado da recusa não volta');
});

test('CTR-76: outro cartão só depois de o Mercado Pago confirmar o cancelamento do antigo', async (t) => {
  const { organizationId, storeId, invoiceId, recurrence } = await annualStore(t);
  const ask = () => h.request('GET', `/api/billing/terms?storeId=${storeId}&plan=${encodeSelection(ANNUAL)}`, { token: visitor });
  at(t, '2028-02-01T18:00:00Z');
  await declineRenewal(invoiceId);
  for (const day of ['2028-02-01T19:00:00Z', '2028-02-03T18:00:00Z', '2028-02-09T18:00:00Z']) {
    at(t, day);
    assert.deepEqual([(await ask()).json?.error, mp.preapprovals.size], ['OLD_RECURRENCE_ACTIVE', 1], day);
    const direct = await post('/api/billing/checkout', visitor, { storeId, targetPlanId: 'essential', billingCycle: 'annual', addons: {} });
    assert.equal(direct.json?.error, 'OLD_RECURRENCE_ACTIVE', day);
  }

  mp.broken = /^PUT \/preapproval/;
  assert.notEqual((await stopRecurrenceOf(storeId)).status, 200);
  assert.equal((await ask()).json?.error, 'OLD_RECURRENCE_ACTIVE', 'sem a confirmação, continua fechado');
  mp.broken = null;
  const stopped = await stopRecurrenceOf(storeId);
  assert.deepEqual([stopped.status, stopped.json?.renewedUntil, isGone(recurrence.status)], [200, undefined, true]);

  const renewal = await orderAndPay(storeId, ANNUAL);
  const sub = await subscriptionOf(organizationId);
  assert.deepEqual(
    [sub.mpPreapprovalId, sub.currentPeriodEnd, sub.renewalDeclinedAt, sub.nextChargeOn],
    [mp.preapprovalOf(renewal.id).id, '2029-02-09', undefined, '2029-02-09'],
  );
});

test('CTR-77: o cartão antigo já tinha sido cobrado: cancelar conta o pagamento e diz que o plano renovou', async (t) => {
  const { organizationId, storeId, invoiceId } = await annualStore(t);
  at(t, '2028-02-01T18:00:00Z');
  await declineRenewal(invoiceId);
  mp.pay(invoiceId, { payment_type_id: 'credit_card' });
  const res = await stopRecurrenceOf(storeId);
  assert.equal(res.json?.renewedUntil, '2029-02-01', res.text);
  assert.equal((await subscriptionOf(organizationId)).recurrenceStatus, 'cancelled');
  at(t, '2029-01-10T18:00:00Z');
  const text = await noticeNow(organizationId);
  assert.match(text, /vence em 01\/02\/2029 e não renova sozinho/);
  assert.doesNotMatch(text, /cobrança automática/, 'cancelada, não anuncia cobrança');
});

test('CTR-84: tela desatualizada: "pagar de outro jeito" não cancela nem cobra de novo o plano que já renovou', async (t) => {
  const { organizationId, storeId, invoiceId } = await annualStore(t);
  at(t, '2028-02-01T18:00:00Z');
  await declineRenewal(invoiceId);
  const seenPeriodEnd = (await subscriptionOf(organizationId)).currentPeriodEnd;
  await notice('payment', mp.pay(invoiceId, { payment_type_id: 'credit_card' }).id);

  const res = await post('/api/billing/cancel-recurrence', visitor, { storeId, seenPeriodEnd });
  assert.deepEqual([res.json?.renewedUntil, res.json?.isRecurrenceKept], ['2029-02-01', true], res.text);
  assert.equal((await subscriptionOf(organizationId)).recurrenceStatus, undefined);
});

test('CTR-85: vencimento adiado sem pagar a renovação (adicional removido) não impede "pagar de outro jeito"', async (t) => {
  const { organizationId, storeId, invoiceId } = await annualStore(t);
  at(t, '2028-02-01T18:00:00Z');
  await declineRenewal(invoiceId);
  // A tela mostrava um vencimento anterior ao gravado, e a recusa continua: não houve renovação paga.
  const res = await post('/api/billing/cancel-recurrence', visitor, { storeId, seenPeriodEnd: '2028-01-31' });
  assert.equal(res.json?.isRecurrenceKept, undefined, res.text);
  assert.equal((await subscriptionOf(organizationId)).recurrenceStatus, 'cancelled');
});

test('CTR-78: a nova tentativa no cartão antigo deu certo: o pedido em aberto fecha, e só um é cobrado', async (t) => {
  const { organizationId, storeId, invoiceId } = await annualStore(t);
  at(t, '2028-02-03T18:00:00Z');
  await declineRenewal(invoiceId);
  const pro = await order(storeId, ANNUAL_PRO);
  const { recurrence: newCard } = await authorize(pro.id);
  await notice('payment', mp.pay(invoiceId, { payment_type_id: 'credit_card' }).id);

  const sub = await subscriptionOf(organizationId);
  assert.deepEqual([sub.planId, sub.nextChargeOn], ['essential', '2029-02-01']);
  assert.equal((await invoiceOf(organizationId, pro.id)).status, 'canceled');
  assert.ok(isGone(newCard.status), 'o cartão novo não é cobrado');
  assert.equal((await read(`contracts/${pro.contractId}`))?.status, 'canceled');
  assert.deepEqual(await openIssues(), []);
});

test('CTR-79: pagamento atrasado do cartão já cancelado renova, fecha o pedido igual e não religa a cobrança', async (t) => {
  const { organizationId, storeId, invoiceId } = await annualStore(t);
  at(t, '2028-02-03T18:00:00Z');
  await declineRenewal(invoiceId);
  await stopRecurrenceOf(storeId);
  const again = await order(storeId, ANNUAL);
  await notice('payment', mp.pay(invoiceId, { payment_type_id: 'credit_card' }).id);
  const sub = await subscriptionOf(organizationId);
  assert.deepEqual([sub.currentPeriodEnd, sub.recurrenceStatus, sub.nextChargeOn], ['2029-02-03', 'cancelled', undefined]);
  assert.equal((await invoiceOf(organizationId, again.id)).status, 'canceled');
  assert.ok(isGone(mp.preapprovalOf(again.id).status));
});

test('CTR-80: a mensalidade automática antiga não fecha o pedido de troca para o anual', async () => {
  await openContracting();
  const { organizationId, storeId } = await contractAndPay();
  const { invoice } = await payByCard(storeId);
  const annual = await order(storeId, ANNUAL);
  await notice('payment', mp.pay(invoice.id, { transaction_amount: invoice.amountBrl }).id);
  assert.equal((await invoiceOf(organizationId, annual.id)).status, 'pending');
});

test('CTR-82: com o plano vencido ou a renovação recusada, o adicional espera o pagamento do plano', async (t) => {
  const { organizationId, storeId, invoiceId, recurrence } = await annualStore(t);
  const ask = () => post('/api/billing/addons', visitor, { storeId, addonId: 'addon_extra_register', delta: 1 });
  at(t, '2028-02-01T15:00:00Z');
  assert.equal((await ask()).status, 200, 'no dia do vencimento, ainda em dia');
  const late = await buyAddon(storeId, 'addon_extra_register');

  await declineRenewal(invoiceId);
  for (const day of ['2028-02-01T18:00:00Z', '2028-02-03T18:00:00Z', '2028-03-20T18:00:00Z']) {
    at(t, day);
    const refused = await ask();
    assert.deepEqual([refused.status, refused.json?.error], [409, 'ADDON_PLAN_UNPAID'], `${day} ${refused.text}`);
    assert.match(refused.text, /Pague o plano primeiro/);
  }

  // O Pix pedido antes do vencimento e pago depois também não entra: o cartão pode renovar pelo valor antigo.
  at(t, '2028-02-03T18:00:00Z');
  const amount = recurrence.auto_recurring.transaction_amount;
  assert.equal((await notice('payment', late.payment.id)).status, 200);
  assert.deepEqual([(await subscriptionOf(organizationId)).addons, recurrence.auto_recurring.transaction_amount], [{}, amount]);
  assert.deepEqual((await openIssues()).map((i) => [i.kind, i.chargeId]), [['refund_due', late.payment.id]]);

  await notice('payment', mp.pay(invoiceId, { payment_type_id: 'credit_card' }).id);
  assert.equal((await ask()).status, 200, 'pago o plano, volta a contratar');
});

test('CTR-83: assinatura antiga no cartão, com a data parada e sem vencimento exigido, ainda contrata adicional por um mês', async (t) => {
  await openContracting();
  at(t, '2027-02-01T15:00:00Z');
  const { organizationId, storeId } = await contractAndPay();
  await payByCard(storeId);
  await h.db.doc(`organizations/${organizationId}/subscriptions/current`).update({ currentPeriodEnd: '2027-01-10', expirationEnforced: false });
  const res = await post('/api/billing/addons', visitor, { storeId, addonId: 'addon_extra_register', delta: 1 });
  assert.equal(res.status, 200, res.text);
  assert.equal((res.json?.terms as { amountBrl: number }).amountBrl, 49.9);
});
