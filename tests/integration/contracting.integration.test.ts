/**
 * Contratação pelo site: termos, aceite, Checkout Pro, criação da loja, desistência, cancelamento e contestação.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test, { after, before, beforeEach, type TestContext } from 'node:test';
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
import { FEATURE_TERMS } from '../../server/contractTermText.ts';
import { computeEffectiveQuotas } from '../../src/lib/entitlements.ts';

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

const view = async (contractId: string, token = visitor) =>
  (await h.request('GET', `/api/contracts/${contractId}`, { token })).json?.view as { contract: Json; payment: Json; hasPendingInvite: boolean };

/** Contrata, paga e devolve os dados da loja criada. */
async function contractAndPay(selection: PlanSelection = ESSENTIAL) {
  const res = await contract(selection);
  assert.equal(res.status, 200, res.text);
  const contractId = String(res.json?.contractId);
  const saved = (await read(`contracts/${contractId}`)) as Json;
  const payment = mp.pay(String(saved.invoiceId));
  const answer = await notice('payment', payment.id);
  assert.equal(answer.status, 200, answer.text);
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
  const { contractId } = await contractAndPay();
  const get = (token: string) => h.request('GET', `/api/contracts/${contractId}/document`, { token });
  const pdf = await get(visitor);
  assert.equal(pdf.status, 200, pdf.text.slice(0, 200));
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal(pdf.buffer.subarray(0, 5).toString(), '%PDF-');
  assert.ok((pdf.buffer.toString('latin1').match(/\/Type \/Page\b/g) || []).length > 8, 'texto inteiro, anexo e comprovante');
  assert.equal((await get(SYNTHETIC_TOKENS.adminS1)).status, 404);
  assert.equal((await h.request('GET', `/api/contracts/${contractId}`, { token: SYNTHETIC_TOKENS.adminS1 })).status, 404);
});

test('CTR-10: loja que já existe aceita o termo do plano novo uma vez e renova sem aceitar de novo', async () => {
  await openContracting();
  const admin = SYNTHETIC_TOKENS.adminS1;
  const annual: PlanSelection = { ...ESSENTIAL, billingCycle: 'annual' };
  const ask = async (method = 'checkout_pro') =>
    (await h.request('GET', `/api/billing/terms?storeId=${SYNTHETIC_STORE_1}&plan=${encodeSelection(annual)}&method=${method}`, { token: admin })).json;
  const order = (extra: Json = {}) =>
    post('/api/billing/checkout', admin, { storeId: SYNTHETIC_STORE_1, targetPlanId: 'essential', billingCycle: 'annual', addons: {}, ...extra });

  assert.equal((await order()).json?.error, 'TERMS_CHANGED', 'sem ler o termo não paga');
  assert.equal((await post('/api/billing/checkout', SYNTHETIC_TOKENS.managerS1, { storeId: SYNTHETIC_STORE_1 })).status, 403);
  const terms = (await ask())?.terms as Terms;
  assert.equal(((await ask('cartao_recorrente'))?.terms as Terms).confirmations.length, terms.confirmations.length + 1, 'o cartão pede a autorização da cobrança');

  const first = await order(await acceptanceOf(terms));
  assert.equal(first.status, 200, first.text);
  const invoice = first.json?.invoice as { id: string; amountBrl: number };
  assert.equal(invoice.amountBrl, quotePlan(annual).chargeBrl);
  const sent = mp.preferences.at(-1)?.body as { back_urls: { success: string } };
  assert.equal(sent.back_urls.success, 'https://app.campopet.test/?contratacao=plano', 'quem já tem loja volta para Meu Plano');
  await notice('payment', mp.pay(invoice.id).id);
  const sub = await subscriptionOf(SYNTHETIC_ORG_1);
  assert.deepEqual([sub.planId, sub.billingCycle, sub.contractId], ['essential', 'annual', first.json?.contractId]);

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
  const { organizationId, storeId, invoiceId } = await contractAndPay();
  mp.hasBalance = false;
  const res = await post('/api/billing/withdraw', visitor, { storeId, invoiceId });
  assert.deepEqual([res.status, res.json?.isRefunded], [200, false], res.text);
  assert.ok(((await read(`organizations/${organizationId}/invoices/${invoiceId}`)) as Json).withdrawal, 'o pedido fica registrado');
  assert.deepEqual((await openIssues()).map((i) => i.kind), ['refund_due']);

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
  const card = await h.request('GET', `/api/billing/terms?storeId=${storeId}&plan=${encodeSelection(ESSENTIAL)}&method=cartao_recorrente`, { token: visitor });
  const order = await post('/api/billing/checkout', visitor, {
    storeId,
    targetPlanId: 'essential',
    billingCycle: 'monthly',
    paymentMethod: 'cartao_recorrente',
    ...(await acceptanceOf(card.json?.terms as Terms)),
  });
  assert.equal(order.status, 200, order.text);
  const invoice = order.json?.invoice as { id: string; amountBrl: number; mpPreapprovalId: string };
  const recurrence = mp.preapprovals.get(invoice.mpPreapprovalId)!;
  recurrence.status = 'authorized';
  await notice('subscription_preapproval', recurrence.id);
  await notice('payment', mp.pay(invoice.id, { transaction_amount: invoice.amountBrl, payment_type_id: 'credit_card' }).id);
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
  const pay = () => post('/api/billing/checkout', admin, { storeId: SYNTHETIC_STORE_1, targetPlanId: 'essential', billingCycle: 'monthly' });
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
