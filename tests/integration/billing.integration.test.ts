/**
 * Testes de integração da cobrança da assinatura CampoPet (Mercado Pago da plataforma).
 */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import {
  startFiscalIntegrationHarness,
  SYNTHETIC_ORG_1,
  SYNTHETIC_STORE_1,
  SYNTHETIC_TOKENS,
  type FiscalIntegrationHarness,
} from './harness.ts';
import { installProviderStub, type ProviderStub } from './providerStub.ts';

let h: FiscalIntegrationHarness;
let stub: ProviderStub;
const SUB = `organizations/${SYNTHETIC_ORG_1}/subscriptions/current`;
const ENV_KEYS = [
  'MERCADOPAGO_SAAS_ACCESS_TOKEN',
  'MERCADOPAGO_WEBHOOK_SECRET',
  'MERCADOPAGO_BASE_URL',
  'BILLING_SANDBOX_ENABLED',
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

function mpCreatesPix(id = 9001) {
  stub.handler = (c) =>
    c.method === 'POST' && c.url.endsWith('/v1/payments')
      ? { status: 201, body: { id, point_of_interaction: { transaction_data: { qr_code: '000201PIXOFICIAL', qr_code_base64: 'QQ==' } } } }
      : undefined;
}

function mpPayment(body: Record<string, unknown>, status = 200) {
  stub.handler = (c) => (c.method === 'GET' && /\/v1\/payments\/\d+$/.test(c.url) ? { status, body } : undefined);
}

async function checkout(extra: Record<string, unknown> = {}) {
  return h.request('POST', '/api/billing/checkout', {
    token: admin,
    body: { storeId: SYNTHETIC_STORE_1, targetPlanId: 'pro', billingCycle: 'monthly', paymentMethod: 'pix', ...extra },
  });
}

const webhook = (id: number, headers: Record<string, string> = {}) =>
  h.request('POST', '/api/webhooks/mercadopago', { headers, body: { type: 'payment', data: { id } } });

const subscription = async () => (await h.db.doc(SUB).get()).data() as Record<string, unknown>;

async function createLiveInvoice(extra: Record<string, unknown> = {}) {
  mpCreatesPix();
  const res = await checkout(extra);
  assert.equal(res.status, 200, res.text);
  const invoice = res.json?.invoice as { id: string; amountBrl: number };
  const sent = stub.calls[0].body as { external_reference: string };
  return { invoice, reference: sent.external_reference };
}

test('SAAS-01: Pix da assinatura usa o endpoint /v1/payments e devolve o QR Code oficial', async () => {
  mpCreatesPix();
  const res = await checkout();
  assert.equal(res.status, 200, res.text);
  assert.equal(stub.calls[0].url, 'https://api.mercadopago.com/v1/payments');
  assert.equal(res.json?.checkoutMode, 'mercadopago_live');
  assert.equal((res.json?.invoice as { qrCode: string }).qrCode, '000201PIXOFICIAL');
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
  process.env.MERCADOPAGO_WEBHOOK_SECRET = 'segredo-saas';
  mpPayment({ status: 'approved', external_reference: reference, transaction_amount: invoice.amountBrl });
  assert.equal((await webhook(9001)).status, 401);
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
