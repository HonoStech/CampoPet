/**
 * Testes de integração do módulo de pagamentos da loja (vitrine e PDV).
 * Executa o Express real (`createApiApp`) com Firestore em memória e intercepta `fetch`
 * para simular as APIs das agências pagadoras. Nenhuma chamada sai da máquina.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test, { after, before, beforeEach } from 'node:test';
import {
  startFiscalIntegrationHarness,
  SYNTHETIC_STORE_1,
  SYNTHETIC_TOKENS,
  type FiscalIntegrationHarness,
} from './harness.ts';
import { installProviderStub, type ProviderHandler, type ProviderStub } from './providerStub.ts';

let h: FiscalIntegrationHarness;
let stub: ProviderStub;

before(async () => {
  h = await startFiscalIntegrationHarness();
  stub = installProviderStub();
});

beforeEach(async () => {
  await h.resetAndSeed();
  stub.reset();
});

after(async () => {
  stub.restore();
  await h.close();
});

const BASE = `/api/stores/${SYNTHETIC_STORE_1}/payments`;
const PUBLIC = `/api/public/stores/${SYNTHETIC_STORE_1}`;
const VALID_CPF = '52998224725';

async function configure(
  provider: string,
  environment: 'sandbox' | 'production',
  options: Record<string, unknown> = {},
) {
  const res = await h.request('PUT', `${BASE}/config`, {
    token: SYNTHETIC_TOKENS.adminS1,
    body: {
      activeProvider: provider,
      environment,
      enabledMethods: ['pix', 'credit_card', 'debit_card', 'boleto'],
      allowPayOnDelivery: true,
      ...options,
    },
  });
  assert.equal(res.status, 200, res.text);
  return res.json?.config as Record<string, unknown>;
}

async function seedOrder(id: string, overrides: Record<string, unknown> = {}) {
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/orders/${id}`).set({
    orderNumber: 'PED-2001',
    customerUid: 'uid_customer_s1',
    customerName: 'Cliente Sintético',
    customerPhone: '16999990000',
    fulfillmentType: 'retirada',
    deliveryAddress: '',
    paymentMethod: 'cartao',
    paymentStatus: 'pending',
    status: 'aguardando_pagamento',
    itemsSummary: '1x Ração',
    itemsPayload: '[]',
    itemCount: 1,
    subtotalBrl: 100,
    discountBrl: 0,
    totalBrl: 100,
    isRecurring: false,
    ...overrides,
  });
}

const getOrder = (id: string) => h.db.dumpDoc(`stores/${SYNTHETIC_STORE_1}/orders/${id}`) as Record<string, unknown>;

async function createIntent(orderId: string, body: Record<string, unknown>, token: string = SYNTHETIC_TOKENS.customerS1) {
  return h.request('POST', `${PUBLIC}/checkout/intents`, { token, body: { orderId, ...body } });
}

const mpPixOk: ProviderHandler = (call) =>
  call.method === 'POST' && call.url === 'https://api.mercadopago.com/v1/payments'
    ? {
        status: 201,
        body: {
          id: 777001,
          status: 'pending',
          point_of_interaction: { transaction_data: { qr_code: '000201MPQR', qr_code_base64: 'aGk=' } },
        },
      }
    : undefined;

async function mpWebhook(id: string | number, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return h.request('POST', `/api/webhooks/payments/mercadopago/${SYNTHETIC_STORE_1}?data.id=${id}&type=payment`, {
    headers,
    body: { type: 'payment', action: 'payment.updated', data: { id: String(id) }, ...extra },
  });
}

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------
test('PAG-01: webhook sem assinatura e sem segredo configurado não confirma pagamento', async () => {
  await configure('banco_inter', 'production', { pixKey: 'pix@loja-alpha.com.br' });
  await seedOrder('ord_forjado');
  const res = await h.request('POST', `/api/webhooks/payments/banco_inter/${SYNTHETIC_STORE_1}`, {
    body: { id: 'evt_forjado', status: 'paid', orderId: 'ord_forjado' },
  });
  assert.equal(res.status, 401, res.text);
  assert.equal(getOrder('ord_forjado').paymentStatus, 'pending');
  assert.equal(getOrder('ord_forjado').status, 'aguardando_pagamento');
});

test('PAG-02: webhook do Mercado Pago é confirmado consultando a API oficial (não confia no corpo recebido)', async () => {
  await configure('mercadopago', 'production', { credentials: { accessToken: 'APP_USR-synthetic', publicKey: 'APP_USR-pub' } });
  await seedOrder('ord_mp');
  stub.handler = mpPixOk;
  const created = await createIntent('ord_mp', { method: 'pix' });
  assert.equal(created.status, 201, created.text);
  const intent = created.json?.intent as Record<string, unknown>;
  const amount = Number(intent.amountBrl);

  // Corpo forjado diz "approved", mas a API informa pendente
  stub.handler = (c) =>
    c.url === 'https://api.mercadopago.com/v1/payments/777001'
      ? { body: { id: 777001, status: 'pending', transaction_amount: amount, external_reference: intent.intentId } }
      : undefined;
  const forged = await mpWebhook(777001, { status: 'approved', external_reference: 'ord_mp' });
  assert.equal(forged.status, 200, forged.text);
  assert.equal(getOrder('ord_mp').paymentStatus, 'pending');

  // Notificação real traz só data.id; a API confirma
  stub.handler = (c) =>
    c.url === 'https://api.mercadopago.com/v1/payments/777001'
      ? { body: { id: 777001, status: 'approved', transaction_amount: amount, external_reference: intent.intentId } }
      : undefined;
  const ok = await mpWebhook(777001);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(getOrder('ord_mp').paymentStatus, 'paid');
  assert.equal(getOrder('ord_mp').status, 'em_preparo');
  const paidAt = JSON.stringify(getOrder('ord_mp').paidAt);

  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/orders/ord_mp`).update({ status: 'saiu_entrega' });
  const dup = await mpWebhook(777001);
  assert.equal(dup.status, 200);
  assert.equal(dup.json?.duplicate, true);
  assert.equal(getOrder('ord_mp').status, 'saiu_entrega');
  assert.equal(JSON.stringify(getOrder('ord_mp').paidAt), paidAt);
});

test('PAG-03: valor pago menor que o cobrado não libera o pedido', async () => {
  await configure('mercadopago', 'production', { credentials: { accessToken: 'APP_USR-synthetic', publicKey: 'pub' } });
  await seedOrder('ord_parcial');
  stub.handler = mpPixOk;
  const created = await createIntent('ord_parcial', { method: 'pix' });
  const intent = created.json?.intent as Record<string, unknown>;
  stub.handler = () => ({
    body: { id: 777001, status: 'approved', transaction_amount: 1, external_reference: intent.intentId },
  });
  const res = await mpWebhook(777001);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json?.status, 'amount_mismatch');
  assert.equal(getOrder('ord_parcial').paymentStatus, 'pending');
  assert.equal(getOrder('ord_parcial').status, 'aguardando_pagamento');
});

test('PAG-04: estados "unpaid", "partially_paid", "underpaid" e "not_approved" não viram "pago"', async () => {
  await configure('banco_inter', 'production', {
    pixKey: 'pix@loja-alpha.com.br',
    credentials: { webhookSecret: 'segredo-webhook-sintetico' },
  });
  await seedOrder('ord_status');
  for (const status of ['unpaid', 'partially_paid', 'underpaid', 'not_approved', 'PAYMENT_NOT_RECEIVED']) {
    const res = await h.request('POST', `/api/webhooks/payments/banco_inter/${SYNTHETIC_STORE_1}`, {
      headers: { 'x-webhook-secret': 'segredo-webhook-sintetico' },
      body: { id: `evt_${status}`, status, orderId: 'ord_status' },
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(getOrder('ord_status').paymentStatus, 'pending', `status ${status} liberou o pedido`);
  }
});

test('PAG-05: falha temporária ao consultar o provedor não descarta o evento', async () => {
  await configure('mercadopago', 'production', { credentials: { accessToken: 'APP_USR-synthetic', publicKey: 'pub' } });
  await seedOrder('ord_retry');
  stub.handler = mpPixOk;
  const created = await createIntent('ord_retry', { method: 'pix' });
  const intent = created.json?.intent as Record<string, unknown>;

  stub.handler = () => ({ status: 500, body: { message: 'internal' } });
  const failed = await mpWebhook(777001);
  assert.ok(failed.status >= 500, `esperava 5xx para o provedor reenviar, recebeu ${failed.status}`);

  stub.handler = () => ({
    body: { id: 777001, status: 'approved', transaction_amount: intent.amountBrl, external_reference: intent.intentId },
  });
  const retry = await mpWebhook(777001);
  assert.equal(retry.status, 200, retry.text);
  assert.equal(getOrder('ord_retry').paymentStatus, 'paid');
});

test('PAG-06: assinatura x-signature inválida do Mercado Pago é recusada; válida é aceita', async () => {
  const secret = 'assinatura-secreta-mp';
  await configure('mercadopago', 'production', {
    credentials: { accessToken: 'APP_USR-synthetic', publicKey: 'pub', webhookSecret: secret },
  });
  await seedOrder('ord_sig');
  stub.handler = mpPixOk;
  const intent = (await createIntent('ord_sig', { method: 'pix' })).json?.intent as Record<string, unknown>;
  stub.handler = () => ({
    body: { id: 777001, status: 'approved', transaction_amount: intent.amountBrl, external_reference: intent.intentId },
  });
  const bad = await mpWebhook(777001, {}, { 'x-signature': 'ts=1,v1=deadbeef', 'x-request-id': 'req-1' });
  assert.equal(bad.status, 401);
  const semAssinatura = await mpWebhook(777001);
  assert.equal(semAssinatura.status, 401);

  const v1 = crypto.createHmac('sha256', secret).update('id:777001;request-id:req-2;ts:1700000000;').digest('hex');
  const good = await mpWebhook(777001, {}, { 'x-signature': `ts=1700000000,v1=${v1}`, 'x-request-id': 'req-2' });
  assert.equal(good.status, 200, good.text);
  assert.equal(getOrder('ord_sig').paymentStatus, 'paid');
});

test('PAG-07: estorno informado pelo provedor atualiza o pedido', async () => {
  await configure('mercadopago', 'production', { credentials: { accessToken: 'APP_USR-synthetic', publicKey: 'pub' } });
  await seedOrder('ord_refund');
  stub.handler = mpPixOk;
  const intent = (await createIntent('ord_refund', { method: 'pix' })).json?.intent as Record<string, unknown>;
  for (const status of ['approved', 'refunded']) {
    stub.handler = () => ({
      body: { id: 777001, status, transaction_amount: intent.amountBrl, external_reference: intent.intentId },
    });
    const res = await mpWebhook(777001);
    assert.equal(res.status, 200, res.text);
  }
  assert.equal(getOrder('ord_refund').paymentStatus, 'refunded');
});

test('PAG-08: pagamento que chega depois do cancelamento não reabre o pedido e fica sinalizado', async () => {
  await configure('mercadopago', 'production', { credentials: { accessToken: 'APP_USR-synthetic', publicKey: 'pub' } });
  await seedOrder('ord_cancel');
  stub.handler = mpPixOk;
  const intent = (await createIntent('ord_cancel', { method: 'pix' })).json?.intent as Record<string, unknown>;
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/orders/ord_cancel`).update({ status: 'cancelado' });
  stub.handler = () => ({
    body: { id: 777001, status: 'approved', transaction_amount: intent.amountBrl, external_reference: intent.intentId },
  });
  const res = await mpWebhook(777001);
  assert.equal(res.status, 200, res.text);
  assert.equal(getOrder('ord_cancel').status, 'cancelado');
  assert.equal(getOrder('ord_cancel').mpPaymentStatusDetail, 'paid_after_cancel');
});

// ---------------------------------------------------------------------------
// Criação de cobrança
// ---------------------------------------------------------------------------
test('PAG-09: produção sem credenciais recusa a cobrança e nunca usa chave Pix de terceiros', async () => {
  await configure('mercadopago', 'production');
  await seedOrder('ord_semcred');
  const res = await createIntent('ord_semcred', { method: 'pix' });
  assert.ok(res.status === 400 || res.status === 409, `esperava recusa, recebeu ${res.status}: ${res.text}`);
  assert.ok(!res.text.includes('campopet.com.br'));
  assert.equal(getOrder('ord_semcred').mpQrCode, undefined);

  // Loja que nunca configurou pagamentos também não pode gerar QR para chave que não é dela
  await h.resetAndSeed();
  await seedOrder('ord_padrao');
  const padrao = await createIntent('ord_padrao', { method: 'pix' });
  assert.ok(padrao.status === 400 || padrao.status === 409, `esperava recusa, recebeu ${padrao.status}: ${padrao.text}`);
  assert.ok(!padrao.text.includes('campopet.com.br'));
});

test('PAG-10: banco sem integração de boleto em produção não devolve linha digitável inventada', async () => {
  await configure('banco_inter', 'production', {
    pixKey: '11.222.333/0001-81',
    credentials: { clientId: 'cid', clientSecret: 'sec', certificatePem: 'cert', privateKeyPem: 'key' },
  });
  await seedOrder('ord_boleto');
  const boleto = await createIntent('ord_boleto', { method: 'boleto' });
  assert.ok(boleto.status === 400 || boleto.status === 409, `esperava recusa, recebeu ${boleto.status}: ${boleto.text}`);

  // Pix estático usa a chave da própria loja, normalizada no padrão do DICT
  const pix = await createIntent('ord_boleto', { method: 'pix' });
  assert.equal(pix.status, 201, pix.text);
  const qr = String(((pix.json?.intent as Record<string, unknown>).pix as Record<string, unknown>).qrCodeText);
  assert.ok(qr.includes('011411222333000181'), qr);
});

test('PAG-11: cobrança em cartão e boleto é gravada sem campos undefined', async () => {
  await configure('stone', 'sandbox');
  for (const method of ['credit_card', 'debit_card', 'boleto']) {
    await seedOrder(`ord_${method}`);
    const res = await createIntent(`ord_${method}`, { method });
    assert.equal(res.status, 201, `${method}: ${res.text}`);
    const intentId = String((res.json?.intent as Record<string, unknown>).intentId);
    assert.ok(h.db.dumpDoc(`stores/${SYNTHETIC_STORE_1}/paymentIntents/${intentId}`));
  }
});

test('PAG-12: pedido pago ou cancelado não gera nova cobrança', async () => {
  await configure('stone', 'sandbox', { pixKey: 'pix@loja-alpha.com.br' });
  await seedOrder('ord_pago', { paymentStatus: 'paid', status: 'em_preparo' });
  await seedOrder('ord_canc', { status: 'cancelado' });
  for (const id of ['ord_pago', 'ord_canc']) {
    const res = await createIntent(id, { method: 'pix' });
    assert.equal(res.status, 409, `${id}: ${res.text}`);
  }
  assert.equal(getOrder('ord_pago').paymentStatus, 'paid');
});

test('PAG-13: clique duplo reaproveita a cobrança pendente', async () => {
  await configure('mercadopago', 'production', { credentials: { accessToken: 'APP_USR-synthetic', publicKey: 'pub' } });
  await seedOrder('ord_duplo');
  stub.handler = mpPixOk;
  const a = await createIntent('ord_duplo', { method: 'pix' });
  const b = await createIntent('ord_duplo', { method: 'pix' });
  assert.equal(a.status, 201, a.text);
  assert.ok(b.status === 200 || b.status === 201, b.text);
  assert.equal(
    (a.json?.intent as Record<string, unknown>).intentId,
    (b.json?.intent as Record<string, unknown>).intentId,
  );
  assert.equal(stub.calls.filter((c) => c.method === 'POST').length, 1);
});

test('PAG-14: desconto Pix não é aplicado duas vezes e sai do valor quando o cliente troca para cartão', async () => {
  await configure('stone', 'sandbox', { pixKey: 'pix@loja-alpha.com.br', pixDiscountPercent: 10 });
  // Pedido criado como Pix já traz 5% de desconto (R$ 100 -> R$ 95)
  await seedOrder('ord_desc', { paymentMethod: 'pix', discountBrl: 5, totalBrl: 95 });
  const pix = await createIntent('ord_desc', { method: 'pix' });
  assert.equal(pix.status, 201, pix.text);
  assert.equal((pix.json?.intent as Record<string, unknown>).amountBrl, 90);
  assert.equal(getOrder('ord_desc').totalBrl, 90);

  const card = await createIntent('ord_desc', { method: 'credit_card', installments: 2 });
  assert.equal(card.status, 201, card.text);
  assert.equal((card.json?.intent as Record<string, unknown>).amountBrl, 100);
  assert.equal(getOrder('ord_desc').totalBrl, 100);
  assert.equal(getOrder('ord_desc').paymentMethod, 'cartao');
});

test('PAG-15: parcelas inválidas são normalizadas e débito é sempre à vista', async () => {
  await configure('stone', 'sandbox', { maxInstallments: 6 });
  await seedOrder('ord_parc');
  const nan = await createIntent('ord_parc', { method: 'credit_card', installments: 'abc' });
  assert.equal(nan.status, 201, nan.text);
  assert.equal(((nan.json?.intent as Record<string, unknown>).card as Record<string, unknown>).installments, 1);
  const frac = await createIntent('ord_parc', { method: 'credit_card', installments: 2.7 });
  assert.equal(((frac.json?.intent as Record<string, unknown>).card as Record<string, unknown>).installments, 2);
  const deb = await createIntent('ord_parc', { method: 'debit_card', installments: 6 });
  assert.equal(((deb.json?.intent as Record<string, unknown>).card as Record<string, unknown>).installments, 1);
});

// ---------------------------------------------------------------------------
// Autorização
// ---------------------------------------------------------------------------
test('PAG-16: cliente de loja real não consegue simular o próprio pagamento; equipe consegue em sandbox', async () => {
  await configure('stone', 'sandbox', { pixKey: 'pix@loja-alpha.com.br' });
  await seedOrder('ord_sim');
  await seedOrder('ord_outro');
  const created = await createIntent('ord_sim', { method: 'pix' });
  const intent = created.json?.intent as Record<string, unknown>;
  assert.equal(intent.canSimulateSandbox, false);
  const path = `${PUBLIC}/checkout/intents/${String(intent.intentId)}/simulate-paid`;

  const cust = await h.request('POST', path, { token: SYNTHETIC_TOKENS.customerS1, body: { orderId: 'ord_sim' } });
  assert.equal(cust.status, 403, cust.text);
  assert.equal(getOrder('ord_sim').paymentStatus, 'pending');

  const trocado = await h.request('POST', path, { token: SYNTHETIC_TOKENS.cashierS1, body: { orderId: 'ord_outro' } });
  assert.equal(trocado.status, 409, trocado.text);

  const staff = await h.request('POST', path, { token: SYNTHETIC_TOKENS.cashierS1, body: { orderId: 'ord_sim' } });
  assert.equal(staff.status, 200, staff.text);
  assert.equal(getOrder('ord_sim').paymentStatus, 'paid');
});

test('PAG-17: cliente não consulta a cobrança de outra pessoa', async () => {
  await configure('stone', 'sandbox', { pixKey: 'pix@loja-alpha.com.br' });
  await seedOrder('ord_alheio', { customerUid: 'uid_outra_pessoa' });
  const created = await createIntent('ord_alheio', { method: 'pix' }, SYNTHETIC_TOKENS.cashierS1);
  assert.equal(created.status, 201, created.text);
  const intentId = String((created.json?.intent as Record<string, unknown>).intentId);
  const res = await h.request('GET', `${PUBLIC}/checkout/intents/${intentId}/status`, { token: SYNTHETIC_TOKENS.customerS1 });
  assert.equal(res.status, 403, res.text);
  const staff = await h.request('GET', `${PUBLIC}/checkout/intents/${intentId}/status`, { token: SYNTHETIC_TOKENS.cashierS1 });
  assert.equal(staff.status, 200, staff.text);
});

test('PAG-18: trocar de agência não reaproveita segredo da anterior, e voltar restaura o original', async () => {
  await configure('asaas', 'production', { credentials: { apiKey: '$aact_chave_asaas_1111', webhookSecret: 'token-asaas-2222' } });
  const stone = await configure('stone', 'production');
  const secrets = stone.configuredSecrets as Record<string, { configured: boolean }>;
  assert.equal(secrets.apiKey.configured, false);
  assert.equal(secrets.webhookSecret.configured, false);
  assert.equal(stone.connected, false);

  const back = await configure('asaas', 'production');
  const restored = back.configuredSecrets as Record<string, { configured: boolean; masked: string }>;
  assert.equal(restored.apiKey.configured, true);
  assert.ok(restored.apiKey.masked.endsWith('1111'));
});

// ---------------------------------------------------------------------------
// Contratos por provedor
// ---------------------------------------------------------------------------
test('PAG-19: Asaas cria cliente, cobrança e busca o QR Code; sem CPF/CNPJ recusa antes de chamar a API', async () => {
  await configure('asaas', 'production', { credentials: { apiKey: '$aact_synthetic', webhookSecret: 'tok-asaas' } });
  await seedOrder('ord_asaas');
  const semDoc = await createIntent('ord_asaas', { method: 'pix' });
  assert.equal(semDoc.status, 422, semDoc.text);
  assert.equal(stub.calls.length, 0);

  stub.handler = (c) => {
    if (c.method === 'GET' && c.url.includes('/customers?')) return { body: { data: [] } };
    if (c.method === 'POST' && c.url.endsWith('/customers')) return { body: { id: 'cus_1' } };
    if (c.method === 'POST' && c.url.endsWith('/payments')) return { body: { id: 'pay_1', invoiceUrl: 'https://www.asaas.com/i/1' } };
    if (c.url.endsWith('/payments/pay_1/pixQrCode')) {
      return { body: { encodedImage: 'aGk=', payload: '000201ASAAS', expirationDate: '2030-01-01 23:59:59' } };
    }
    return undefined;
  };
  const ok = await createIntent('ord_asaas', { method: 'pix', payerDocument: VALID_CPF });
  assert.equal(ok.status, 201, ok.text);
  const intent = ok.json?.intent as Record<string, unknown>;
  assert.equal((intent.pix as Record<string, unknown>).qrCodeText, '000201ASAAS');
  const charge = stub.calls.find((c) => c.method === 'POST' && c.url.endsWith('/payments'));
  assert.equal(charge?.body?.customer, 'cus_1');

  // Webhook oficial: header asaas-access-token + consulta à API
  stub.handler = (c) =>
    c.url.endsWith('/payments/pay_1')
      ? { body: { id: 'pay_1', status: 'RECEIVED', value: intent.amountBrl, externalReference: intent.intentId } }
      : undefined;
  const hook = (token: string) =>
    h.request('POST', `/api/webhooks/payments/asaas/${SYNTHETIC_STORE_1}`, {
      headers: { 'asaas-access-token': token },
      body: { id: 'evt_1', event: 'PAYMENT_RECEIVED', payment: { id: 'pay_1', status: 'RECEIVED' } },
    });
  assert.equal((await hook('errado')).status, 401);
  assert.equal((await hook('tok-asaas')).status, 200);
  assert.equal(getOrder('ord_asaas').paymentStatus, 'paid');
});

test('PAG-20: boleto Asaas usa a linha digitável oficial', async () => {
  await configure('asaas', 'production', { credentials: { apiKey: '$aact_synthetic' } });
  await seedOrder('ord_asaas_bol');
  stub.handler = (c) => {
    if (c.url.includes('/customers?')) return { body: { data: [{ id: 'cus_9' }] } };
    if (c.method === 'POST' && c.url.endsWith('/payments')) return { body: { id: 'pay_9', nossoNumero: '123', bankSlipUrl: 'https://www.asaas.com/b/pdf/9' } };
    if (c.url.endsWith('/payments/pay_9/identificationField')) return { body: { identificationField: '46191110000000000000000000000000000000000000001', barCode: '4619' } };
    return undefined;
  };
  const res = await createIntent('ord_asaas_bol', { method: 'boleto', payerDocument: VALID_CPF });
  assert.equal(res.status, 201, res.text);
  const boleto = (res.json?.intent as Record<string, unknown>).boleto as Record<string, unknown>;
  assert.equal(boleto.digitableLine, '46191110000000000000000000000000000000000000001');
});

test('PAG-21: PagBank usa /checkouts no cartão e reconhece PAID dentro de charges[]', async () => {
  const token = 'pagbank-token-sintetico';
  await configure('pagbank', 'production', { credentials: { accessToken: token } });
  await seedOrder('ord_pb_card');
  stub.handler = (c) =>
    c.url === 'https://api.pagseguro.com/checkouts'
      ? { status: 201, body: { id: 'CHEC_1', links: [{ rel: 'SELF', href: 'https://api.pagseguro.com/x' }, { rel: 'PAY', href: 'https://pagamento.pagbank.com.br/pagamento?code=1' }] } }
      : undefined;
  const card = await createIntent('ord_pb_card', { method: 'credit_card' });
  assert.equal(card.status, 201, card.text);
  assert.equal((card.json?.intent as Record<string, unknown>).redirectUrl, 'https://pagamento.pagbank.com.br/pagamento?code=1');

  await seedOrder('ord_pb_pix');
  const semDoc = await createIntent('ord_pb_pix', { method: 'pix' });
  assert.equal(semDoc.status, 422, semDoc.text);
  stub.handler = (c) =>
    c.url === 'https://api.pagseguro.com/orders'
      ? { status: 201, body: { id: 'ORDE_1', qr_codes: [{ text: '000201PB', expiration_date: '2030-01-01T00:00:00-03:00' }] } }
      : undefined;
  const pix = await createIntent('ord_pb_pix', { method: 'pix', payerDocument: VALID_CPF });
  assert.equal(pix.status, 201, pix.text);
  const intent = pix.json?.intent as Record<string, unknown>;
  const cents = Math.round(Number(intent.amountBrl) * 100);

  stub.handler = (c) =>
    c.url === 'https://api.pagseguro.com/orders/ORDE_1'
      ? { body: { id: 'ORDE_1', reference_id: intent.intentId, charges: [{ id: 'CHAR_1', status: 'PAID', amount: { value: cents, summary: { paid: cents } } }] } }
      : undefined;
  const raw = JSON.stringify({ id: 'ORDE_1', reference_id: intent.intentId, charges: [{ id: 'CHAR_1', status: 'PAID' }] });
  const send = (sig: string) =>
    h.request('POST', `/api/webhooks/payments/pagbank/${SYNTHETIC_STORE_1}`, { rawBody: raw, headers: { 'x-authenticity-token': sig } });
  assert.equal((await send('0'.repeat(64))).status, 401);
  const good = await send(crypto.createHash('sha256').update(`${token}-${raw}`).digest('hex'));
  assert.equal(good.status, 200, good.text);
  assert.equal(getOrder('ord_pb_pix').paymentStatus, 'paid');
});

test('PAG-22: Pagar.me usa checkout hospedado no cartão, trata pedido "failed" e exige documento', async () => {
  await configure('stone', 'production', { credentials: { apiKey: 'sk_live_synthetic' } });
  await seedOrder('ord_pg');
  assert.equal((await createIntent('ord_pg', { method: 'credit_card' })).status, 422);
  stub.handler = () => ({
    body: { id: 'or_1', status: 'pending', amount: 10000, checkouts: [{ payment_url: 'https://pagar.me/checkout/1' }] },
  });
  const card = await createIntent('ord_pg', { method: 'credit_card', installments: 3, payerDocument: VALID_CPF });
  assert.equal(card.status, 201, card.text);
  assert.equal((card.json?.intent as Record<string, unknown>).redirectUrl, 'https://pagar.me/checkout/1');
  const sent = stub.calls[0].body as Record<string, unknown>;
  assert.equal((sent.payments as Array<Record<string, unknown>>)[0].payment_method, 'checkout');
  assert.equal((sent.customer as Record<string, unknown>).document, VALID_CPF);

  await seedOrder('ord_pg_fail');
  stub.handler = () => ({ body: { id: 'or_2', status: 'failed', charges: [{ last_transaction: { gateway_response: { errors: [{ message: 'Chave Pix não habilitada' }] } } }] } });
  const fail = await createIntent('ord_pg_fail', { method: 'pix', payerDocument: VALID_CPF });
  assert.ok(fail.status >= 400, fail.text);
  assert.match(fail.text, /Chave Pix não habilitada/);
});

test('PAG-23: InfinitePay usa o endpoint oficial e valida o pagamento em payment_check', async () => {
  await configure('infinitepay', 'production', { credentials: { handle: '$lojaalpha' } });
  await seedOrder('ord_inf');
  stub.handler = (c) =>
    c.url === 'https://api.checkout.infinitepay.io/links' ? { body: { url: 'https://checkout.infinitepay.com.br/lojaalpha?lenc=1' } } : undefined;
  const res = await createIntent('ord_inf', { method: 'credit_card' });
  assert.equal(res.status, 201, res.text);
  const intent = res.json?.intent as Record<string, unknown>;
  const sent = stub.calls[0].body as Record<string, unknown>;
  assert.equal(sent.handle, 'lojaalpha');

  const hookBody = { invoice_slug: 'abc', amount: 10000, paid_amount: 10000, transaction_nsu: 'nsu-1', order_nsu: sent.order_nsu, capture_method: 'credit_card' };
  const hook = () => h.request('POST', `/api/webhooks/payments/infinitepay/${SYNTHETIC_STORE_1}`, { body: hookBody });
  stub.handler = (c) => (c.url.endsWith('/payment_check') ? { body: { success: true, paid: false, amount: 10000, paid_amount: 0 } } : undefined);
  await hook();
  assert.equal(getOrder('ord_inf').paymentStatus, 'pending');
  stub.handler = (c) => (c.url.endsWith('/payment_check') ? { body: { success: true, paid: true, amount: 10000, paid_amount: 10000 } } : undefined);
  const ok = await hook();
  assert.equal(ok.status, 200, ok.text);
  assert.equal(getOrder('ord_inf').paymentStatus, 'paid');
  assert.ok(intent.redirectUrl);
});

test('PAG-24: Checkout Pro limita o meio de pagamento e as parcelas escolhidas', async () => {
  await configure('mercadopago', 'production', { credentials: { accessToken: 'APP_USR-synthetic', publicKey: 'pub' } });
  await seedOrder('ord_pref');
  stub.handler = () => ({ status: 201, body: { id: 'pref_1', init_point: 'https://www.mercadopago.com.br/checkout/1' } });
  const res = await createIntent('ord_pref', { method: 'credit_card', installments: 3 });
  assert.equal(res.status, 201, res.text);
  const pm = stub.calls[0].body?.payment_methods as Record<string, unknown>;
  assert.equal(pm.installments, 3);
  const excluded = (pm.excluded_payment_types as Array<{ id: string }>).map((e) => e.id);
  assert.ok(excluded.includes('ticket') && excluded.includes('bank_transfer') && !excluded.includes('credit_card'));
});

test('PAG-25: Pix do PDV aceita referência com barra, grava sem undefined e é confirmado por webhook', async () => {
  await configure('mercadopago', 'production', { credentials: { accessToken: 'APP_USR-synthetic', publicKey: 'pub' } });
  stub.handler = mpPixOk;
  const res = await h.request('POST', `${BASE}/pdv-pix`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: { amountBrl: 42.5, reference: 'PDV/12-3' },
  });
  assert.equal(res.status, 201, res.text);
  const intent = res.json?.intent as Record<string, unknown>;
  stub.handler = () => ({
    body: { id: 777001, status: 'approved', transaction_amount: 42.5, external_reference: intent.intentId },
  });
  assert.equal((await mpWebhook(777001)).status, 200);
  const status = await h.request('GET', `${PUBLIC}/checkout/intents/${String(intent.intentId)}/status`, { token: SYNTHETIC_TOKENS.cashierS1 });
  assert.equal(status.status, 200, status.text);
  assert.equal(status.json?.status, 'paid');
});

test('PAG-26: opções públicas só oferecem métodos que a loja consegue cobrar', async () => {
  const options = async () =>
    ((await h.request('GET', `${PUBLIC}/checkout-options`)).json?.options as Record<string, unknown>).enabledMethods;
  assert.deepEqual(await options(), ['pay_on_delivery']);
  await configure('banco_inter', 'production', { pixKey: 'pix@loja-alpha.com.br' });
  assert.deepEqual(await options(), ['pix', 'pay_on_delivery']);
  await configure('mercadopago', 'production');
  assert.deepEqual(await options(), ['pay_on_delivery']);
});

/** Pedido com duas cobranças em aberto: Pix de R$ 90 (10% de desconto) e, depois, cartão de R$ 100. */
async function seedTwoCharges(orderId: string) {
  await configure('mercadopago', 'production', {
    credentials: { accessToken: 'APP_USR-synthetic', publicKey: 'pub' },
    pixDiscountPercent: 10,
  });
  await seedOrder(orderId);
  stub.handler = (c) =>
    c.method === 'POST' && c.url.endsWith('/checkout/preferences')
      ? { status: 201, body: { id: 'pref_1', init_point: 'https://www.mercadopago.com.br/checkout/1' } }
      : mpPixOk(c);
  const read = async (method: string) => {
    const res = await createIntent(orderId, { method });
    assert.equal(res.status, 201, res.text);
    return res.json?.intent as { intentId: string; amountBrl: number };
  };
  const pix = await read('pix');
  const card = await read('credit_card');
  assert.deepEqual([pix.amountBrl, card.amountBrl], [90, 100]);
  let paymentId = 880000;
  const report = async (intent: { intentId: string; amountBrl: number }, status: string) => {
    paymentId += 1;
    stub.handler = () => ({
      body: { id: paymentId, status, transaction_amount: intent.amountBrl, external_reference: intent.intentId },
    });
    const res = await mpWebhook(paymentId);
    assert.equal(res.status, 200, res.text);
  };
  return { pix, card, report };
}

const summary = (orderId: string) => {
  const o = getOrder(orderId);
  return [o.paymentStatus, o.paymentMethod, o.discountBrl, o.totalBrl, o.mpPaymentStatusDetail];
};

test('PAG-27: o pedido fica com o valor e o meio da cobrança que foi paga, não da última gerada', async () => {
  const { pix, report } = await seedTwoCharges('ord_antiga');
  assert.deepEqual(summary('ord_antiga').slice(0, 4), ['pending', 'cartao', 0, 100]);
  await report(pix, 'approved');
  assert.deepEqual(summary('ord_antiga').slice(0, 4), ['paid', 'pix', 10, 90]);
  assert.equal(getOrder('ord_antiga').paymentIntentId, pix.intentId);
});

test('PAG-28: devolver uma das duas cobranças pagas mantém o pedido pago pela outra', async () => {
  const extra = await seedTwoCharges('ord_dupla_a');
  await extra.report(extra.pix, 'approved');
  await extra.report(extra.card, 'approved');
  assert.equal(getOrder('ord_dupla_a').mpPaymentStatusDetail, 'duplicate_payment');
  await extra.report(extra.card, 'refunded');
  assert.deepEqual(summary('ord_dupla_a'), ['paid', 'pix', 10, 90, 'duplicate_refunded']);
  await extra.report(extra.pix, 'refunded');
  assert.equal(getOrder('ord_dupla_a').paymentStatus, 'refunded', 'sem outra cobrança paga, o pedido é estornado');

  const main = await seedTwoCharges('ord_dupla_b');
  await main.report(main.pix, 'approved');
  await main.report(main.card, 'approved');
  await main.report(main.pix, 'refunded');
  assert.deepEqual(summary('ord_dupla_b'), ['paid', 'cartao', 0, 100, 'duplicate_refunded']);
});

test('PAG-29: aviso de pagamento atrasado não desfaz um estorno já registrado', async () => {
  const { pix, report } = await seedTwoCharges('ord_atrasado');
  await report(pix, 'approved');
  await report(pix, 'refunded');
  await report(pix, 'approved');
  assert.equal(getOrder('ord_atrasado').paymentStatus, 'refunded');
  const intent = h.db.dumpDoc(`stores/${SYNTHETIC_STORE_1}/paymentIntents/${pix.intentId}`) as Record<string, unknown>;
  assert.equal(intent.status, 'refunded');
});

test('PAG-30: pagamento da InfinitePay é confirmado mesmo depois de a loja trocar de agência', async () => {
  await configure('infinitepay', 'production', { credentials: { handle: '$lojaalpha' } });
  await seedOrder('ord_inf_troca');
  stub.handler = () => ({ body: { url: 'https://checkout.infinitepay.com.br/lojaalpha?lenc=1' } });
  assert.equal((await createIntent('ord_inf_troca', { method: 'credit_card' })).status, 201);
  const sent = stub.calls[0].body as Record<string, unknown>;

  await configure('stone', 'production');
  stub.handler = (c) => (c.url.endsWith('/payment_check') ? { body: { success: true, paid: true, amount: 10000, paid_amount: 10000 } } : undefined);
  const res = await h.request('POST', `/api/webhooks/payments/infinitepay/${SYNTHETIC_STORE_1}`, {
    body: { invoice_slug: 'abc', amount: 10000, paid_amount: 10000, transaction_nsu: 'nsu-9', order_nsu: sent.order_nsu, capture_method: 'credit_card' },
  });
  assert.equal(res.status, 200, res.text);
  const check = stub.calls.find((c) => c.url.endsWith('/payment_check'));
  assert.equal(check?.body?.handle, 'lojaalpha');
  assert.equal(getOrder('ord_inf_troca').paymentStatus, 'paid');
});

test('PAG-31: cobrança criada no Asaas não se perde quando o QR Code ou a linha digitável falha', async () => {
  await configure('asaas', 'production', { credentials: { apiKey: '$aact_synthetic' } });
  for (const method of ['pix', 'boleto']) {
    stub.reset();
    await seedOrder(`ord_asaas_${method}`);
    stub.handler = (c) => {
      if (c.url.includes('/customers?')) return { body: { data: [{ id: 'cus_9' }] } };
      if (c.method === 'POST' && c.url.endsWith('/payments')) return { body: { id: `pay_${method}`, invoiceUrl: 'https://www.asaas.com/i/9' } };
      return { status: 500, body: {} };
    };
    const res = await createIntent(`ord_asaas_${method}`, { method, payerDocument: VALID_CPF });
    assert.equal(res.status, 201, res.text);
    const intent = res.json?.intent as Record<string, unknown>;
    assert.deepEqual([intent.redirectUrl, intent.externalChargeId], ['https://www.asaas.com/i/9', `pay_${method}`]);
    await createIntent(`ord_asaas_${method}`, { method, payerDocument: VALID_CPF });
    assert.equal(stub.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/payments')).length, 1, 'a nova tentativa usa a mesma cobrança');
  }
});

test('PAG-32: pedido cancelado com dinheiro a devolver mantém o aviso até o último estorno', async () => {
  const cancel = async (orderId: string) => {
    const res = await h.request('POST', `/api/orders/${orderId}/status`, {
      token: SYNTHETIC_TOKENS.adminS1,
      body: { storeId: SYNTHETIC_STORE_1, nextStatus: 'cancelado' },
    });
    assert.equal(res.status, 200, res.text);
  };
  const both = await seedTwoCharges('ord_cancel_a');
  await both.report(both.pix, 'approved');
  await both.report(both.card, 'approved');
  await cancel('ord_cancel_a');
  await both.report(both.card, 'refunded');
  assert.deepEqual(summary('ord_cancel_a'), ['paid', 'pix', 10, 90, 'refund_required'], 'o Pix ainda está com a loja');
  await both.report(both.pix, 'refunded');
  assert.equal(getOrder('ord_cancel_a').paymentStatus, 'refunded');

  const late = await seedTwoCharges('ord_cancel_b');
  await late.report(late.pix, 'approved');
  await cancel('ord_cancel_b');
  await late.report(late.card, 'approved');
  assert.equal(getOrder('ord_cancel_b').mpPaymentStatusDetail, 'refund_required', 'as duas cobranças precisam ser devolvidas');
});

test('PAG-33: o mesmo pagamento da InfinitePay não quita dois pedidos', async () => {
  await configure('infinitepay', 'production', { credentials: { handle: '$lojaalpha' } });
  await seedOrder('ord_inf_a');
  await seedOrder('ord_inf_b');
  stub.handler = () => ({ body: { url: 'https://checkout.infinitepay.com.br/lojaalpha?lenc=1' } });
  const references: unknown[] = [];
  for (const orderId of ['ord_inf_a', 'ord_inf_b']) {
    assert.equal((await createIntent(orderId, { method: 'credit_card' })).status, 201);
    references.push(stub.calls.at(-1)?.body?.order_nsu);
  }
  stub.handler = (c) => (c.url.endsWith('/payment_check') ? { body: { success: true, paid: true, amount: 10000, paid_amount: 10000 } } : undefined);
  const hook = (order_nsu: unknown) =>
    h.request('POST', `/api/webhooks/payments/infinitepay/${SYNTHETIC_STORE_1}`, { body: { invoice_slug: 'abc', transaction_nsu: 'nsu-1', order_nsu } });
  for (const reference of [...references, references[0]]) assert.equal((await hook(reference)).status, 200);
  assert.deepEqual([getOrder('ord_inf_a').paymentStatus, getOrder('ord_inf_b').paymentStatus], ['paid', 'pending']);
});

test('PAG-34: pedido encerrado enquanto a cobrança era criada não volta a ficar em aberto nem mostra o QR Code', async () => {
  await configure('mercadopago', 'production', { credentials: { accessToken: 'APP_USR-synthetic', publicKey: 'pub' } });
  for (const [id, closed, error] of [
    ['ord_corrida_cancelado', { status: 'cancelado' }, 'ORDER_NOT_PAYABLE'],
    ['ord_corrida_estornado', { paymentStatus: 'refunded' }, 'ORDER_ALREADY_PAID'],
    ['ord_corrida_pago', { paymentStatus: 'paid', status: 'em_preparo' }, 'ORDER_ALREADY_PAID'],
  ] as const) {
    await seedOrder(id);
    stub.handler = async (call) => {
      await h.db.doc(`stores/${SYNTHETIC_STORE_1}/orders/${id}`).update(closed);
      return mpPixOk(call);
    };
    const res = await createIntent(id, { method: 'pix' });
    assert.deepEqual([res.status, res.json?.error], [409, error], `${id}: ${res.text}`);
    assert.ok(!res.text.includes('000201MPQR'), 'o cliente não recebe o código para pagar');
    const order = getOrder(id);
    assert.deepEqual({ ...order, ...closed }, order, 'a situação gravada continua valendo');
    assert.equal(order.mpQrCode, undefined);
  }

  // A cobrança já existe na agência: se for paga assim mesmo, o aviso ainda precisa achar o pedido.
  const saved = (await h.db.collection(`stores/${SYNTHETIC_STORE_1}/paymentIntents`).get()).docs.map((d) => d.data());
  const canceled = saved.find((intent) => intent?.orderId === 'ord_corrida_cancelado');
  assert.ok(canceled, 'a cobrança fica guardada');
  stub.handler = () => ({ body: { id: 777001, status: 'approved', transaction_amount: canceled.amountBrl, external_reference: canceled.intentId } });
  assert.equal((await mpWebhook(777001)).status, 200);
  assert.equal(getOrder('ord_corrida_cancelado').mpPaymentStatusDetail, 'paid_after_cancel');
});
