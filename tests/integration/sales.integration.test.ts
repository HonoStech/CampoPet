import http from 'node:http';
import type { AddressInfo } from 'node:net';
/**
 * Testes de integração de venda: pedidos da vitrine, PDV, caixa e financeiro.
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

let h: FiscalIntegrationHarness;
const STORE = `stores/${SYNTHETIC_STORE_1}`;
const REGISTER = 'reg_teste_01';
let seq = 0;

before(async () => {
  h = await startFiscalIntegrationHarness();
});

beforeEach(async () => {
  await h.resetAndSeed();
  await h.db.doc(`${STORE}/registerSessions/${REGISTER}`).set({
    id: REGISTER,
    organizationId: SYNTHETIC_ORG_1,
    storeId: SYNTHETIC_STORE_1,
    registerName: 'Caixa Teste',
    operatorUid: 'uid_cashier_s1',
    operatorName: 'Caixa Alpha',
    status: 'open',
    openingFloatBrl: 50,
    expectedCashBrl: 50,
    totalSalesBrl: 0,
    salesCount: 0,
    movements: [],
    openedAt: new Date().toISOString(),
  });
  await seedVariant('item_a', { salePrice: 100 });
  await h.db.doc(`${STORE}/customers/cli_01`).set({ name: 'Cliente Fiado', creditLimit: 0, creditBalance: 0 });
});

after(async () => {
  await h.close();
});

async function seedVariant(id: string, options: { salePrice?: number; stockQty?: number; product?: Record<string, unknown> } = {}) {
  await h.db.doc(`${STORE}/products/prod_${id}`).set({
    name: `Produto de teste ${id}`,
    ncm: '23091000',
    cfop: '5102',
    csosn: '102',
    active: true,
    restrictionType: 'livre',
    ...options.product,
  });
  await h.db.doc(`${STORE}/productVariants/${id}`).set({
    productId: `prod_${id}`,
    productName: `Produto de teste ${id}`,
    label: 'Unidade padrão',
    salePrice: options.salePrice ?? 10,
    stockQty: options.stockQty ?? 20,
    reservedQty: 0,
    isBulk: false,
    active: true,
  });
}

const nextKey = () => `chave-teste-${String(++seq).padStart(6, '0')}`;

const createOrder = (body: Record<string, unknown> = {}) =>
  h.request('POST', '/api/orders', {
    token: SYNTHETIC_TOKENS.customerS1,
    body: {
      storeId: SYNTHETIC_STORE_1,
      items: [{ variantId: 'item_a', qty: 1 }],
      fulfillmentType: 'retirada',
      paymentMethod: 'cartao',
      idempotencyKey: nextKey(),
      ...body,
    },
  });

const sell = (body: Record<string, unknown> = {}) =>
  h.request('POST', '/api/pdv/sync-sale', {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      storeId: SYNTHETIC_STORE_1,
      registerSessionId: REGISTER,
      clientTransactionId: nextKey(),
      paymentMethod: 'dinheiro',
      items: [{ variantId: 'item_a', qty: 1 }],
      ...body,
    },
  });

const orderOf = (res: { json: Record<string, unknown> | null }) => res.json?.order as Record<string, unknown> & { id: string };
const stockOf = async (id: string) => Number((await h.db.doc(`${STORE}/productVariants/${id}`).get()).data()?.stockQty);
const setStatus = (orderId: string, nextStatus: string) =>
  h.request('POST', `/api/orders/${orderId}/status`, {
    token: SYNTHETIC_TOKENS.adminS1,
    body: { storeId: SYNTHETIC_STORE_1, nextStatus },
  });

test('VEN-01: boleto e débito são gravados como escolhidos, sem desconto de Pix', async () => {
  for (const paymentMethod of ['boleto', 'debito']) {
    const res = await createOrder({ paymentMethod });
    assert.equal(res.status, 201, res.text);
    assert.equal(orderOf(res).paymentMethod, paymentMethod);
    assert.equal(orderOf(res).totalBrl, 100);
  }
});

test('VEN-02: forma de pagamento desconhecida é recusada', async () => {
  assert.equal((await createOrder({ paymentMethod: 'cheque' })).status, 400);
});

test('VEN-03: pedido grande guarda todos os itens e o cancelamento devolve todo o estoque', async () => {
  const ids = Array.from({ length: 30 }, (_, i) => `item_grande_${i}`);
  await Promise.all(ids.map((id) => seedVariant(id)));
  const res = await createOrder({ items: ids.map((variantId) => ({ variantId, qty: 2 })) });
  assert.equal(res.status, 201, res.text);
  assert.equal((JSON.parse(String(orderOf(res).itemsPayload)) as unknown[]).length, 30);
  assert.equal(await stockOf(ids[29]), 18);
  assert.equal((await setStatus(orderOf(res).id, 'cancelado')).status, 200);
  assert.deepEqual(await Promise.all(ids.map(stockOf)), ids.map(() => 20));
});

test('VEN-04: desconto Pix configurado pela loja vale já na criação do pedido', async () => {
  await h.db.doc(`${STORE}/settings/payments`).set({ pixDiscountPercent: 10 }, { merge: true });
  const res = await createOrder({ paymentMethod: 'pix' });
  assert.equal(res.status, 201, res.text);
  assert.equal(orderOf(res).discountBrl, 10);
  assert.equal(orderOf(res).totalBrl, 90);
});

test('VEN-05: cancelar pedido já pago sinaliza que falta devolver o dinheiro', async () => {
  const res = await createOrder();
  const id = orderOf(res).id;
  await h.db.doc(`${STORE}/orders/${id}`).update({ paymentStatus: 'paid', status: 'em_preparo' });
  assert.equal((await setStatus(id, 'cancelado')).status, 200);
  const order = (await h.db.doc(`${STORE}/orders/${id}`).get()).data() as Record<string, unknown>;
  assert.equal(order.mpPaymentStatusDetail, 'refund_required');
});

test('VEN-06: entregar o pedido não troca a data do pagamento nem desfaz um estorno', async () => {
  const deliver = async (patch: Record<string, unknown>) => {
    const id = orderOf(await createOrder()).id;
    await h.db.doc(`${STORE}/orders/${id}`).update({ status: 'pronto_retirada', ...patch });
    const res = await setStatus(id, 'entregue');
    assert.equal(res.status, 200, res.text);
    return (await h.db.doc(`${STORE}/orders/${id}`).get()).data() as Record<string, unknown>;
  };
  assert.equal((await deliver({ paymentStatus: 'paid', paidAt: 'data-original' })).paidAt, 'data-original');
  assert.equal((await deliver({ paymentStatus: 'refunded' })).paymentStatus, 'refunded');
  assert.equal((await deliver({ paymentStatus: 'pending' })).paymentStatus, 'paid');
});

test('PDV-01: forma de pagamento, desconto e quantidade inválidos são recusados sem baixar estoque', async () => {
  assert.equal((await sell({ paymentMethod: 'fiado' })).status, 400);
  assert.equal((await sell({ discountPercent: 'abc' })).status, 400);
  assert.equal((await sell({ items: [{ variantId: 'item_a', qty: 1.5 }] })).status, 400);
  assert.equal(await stockOf('item_a'), 20);
});

test('PDV-02: crediário exige cliente; com cliente, lança a conta a receber', async () => {
  const semCliente = await sell({ paymentMethod: 'crediario' });
  assert.equal(semCliente.status, 422, semCliente.text);
  assert.equal(await stockOf('item_a'), 20);
  const res = await sell({ paymentMethod: 'crediario', customerId: 'cli_01', customerName: 'Cliente Fiado' });
  assert.equal(res.status, 201, res.text);
  const entries = await h.db.collection(`${STORE}/financialEntries`).get();
  assert.equal(entries.size, 1);
  assert.equal(entries.docs[0].data()?.customerId, 'cli_01');
});

test('PDV-03: baixa do crediário quita a venda e repetir a baixa não muda a data', async () => {
  const sale = await sell({ paymentMethod: 'crediario', customerId: 'cli_01', customerName: 'Cliente Fiado' });
  const entry = (await h.db.collection(`${STORE}/financialEntries`).get()).docs[0];
  const settle = () =>
    h.request('POST', `/api/financial/entries/${entry.id}/settle`, {
      token: SYNTHETIC_TOKENS.adminS1,
      body: { storeId: SYNTHETIC_STORE_1 },
    });
  assert.equal((await settle()).status, 200);
  const order = (await h.db.doc(`${STORE}/orders/${orderOf(sale).id}`).get()).data() as Record<string, unknown>;
  assert.equal(order.paymentStatus, 'paid');
  await h.db.doc(`${STORE}/financialEntries/${entry.id}`).update({ paidAt: '2026-01-10' });
  assert.equal((await settle()).status, 200);
  assert.equal((await h.db.doc(`${STORE}/financialEntries/${entry.id}`).get()).data()?.paidAt, '2026-01-10');
});

test('PDV-04: caixa inexistente ou fechado devolve 409 com código próprio, não erro 500', async () => {
  const missing = await sell({ registerSessionId: 'offline_local_session' });
  assert.equal(missing.status, 409, missing.text);
  assert.equal(missing.json?.error, 'REGISTER_NOT_FOUND');
  await h.db.doc(`${STORE}/registerSessions/${REGISTER}`).update({ status: 'closed' });
  const closed = await sell();
  assert.equal(closed.status, 409, closed.text);
  assert.equal(closed.json?.error, 'REGISTER_CLOSED');
});

test('PDV-05: reenvio da mesma venda devolve a nota emitida e não emite outra', async () => {
  const clientTransactionId = nextKey();
  const first = await sell({ clientTransactionId, issueFiscalDoc: '65' });
  assert.equal(first.status, 201, first.text);
  const doc = first.json?.fiscalDoc as { id: string };
  assert.ok(doc?.id, first.text);
  const again = await sell({ clientTransactionId, issueFiscalDoc: '65' });
  assert.equal(again.status, 200, again.text);
  assert.equal((again.json?.fiscalDoc as { id: string })?.id, doc.id);
  assert.equal(h.mockNotaas.requests.filter((r) => r.method === 'POST' && /nfce/.test(r.pathname)).length, 1);
  assert.equal(await stockOf('item_a'), 19);
});

test('PDV-06: produto sem NCM não recebe NCM inventado e o operador vê o motivo', async () => {
  await seedVariant('item_sem_ncm', { product: { ncm: '' } });
  const res = await sell({ items: [{ variantId: 'item_sem_ncm', qty: 1 }], issueFiscalDoc: '65' });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json?.fiscalDoc, null);
  assert.match(String(res.json?.fiscalWarning), /NCM/);
  assert.equal(h.mockNotaas.requests.filter((r) => r.method === 'POST').length, 0);
});

test('CX-01: sangria maior que o dinheiro em caixa e valores inválidos são recusados', async () => {
  const move = (body: Record<string, unknown>) =>
    h.request('POST', `/api/registers/${REGISTER}/movement`, {
      token: SYNTHETIC_TOKENS.cashierS1,
      body: { storeId: SYNTHETIC_STORE_1, ...body },
    });
  const over = await move({ type: 'sangria', amountBrl: 80 });
  assert.equal(over.status, 409, over.text);
  assert.equal((await move({ type: 'sangria', amountBrl: 'abc' })).status, 400);
  assert.equal((await move({ type: 'retirada', amountBrl: 10 })).status, 400);
  assert.equal((await move({ type: 'sangria', amountBrl: 20 })).status, 200);
  assert.equal((await h.db.doc(`${STORE}/registerSessions/${REGISTER}`).get()).data()?.expectedCashBrl, 30);
});

test('CX-02: fechamento sem valor contado válido é recusado e o caixa segue aberto', async () => {
  const res = await h.request('POST', `/api/registers/${REGISTER}/close`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: { storeId: SYNTHETIC_STORE_1, closingCountedBrl: 'abc' },
  });
  assert.equal(res.status, 400, res.text);
  assert.equal((await h.db.doc(`${STORE}/registerSessions/${REGISTER}`).get()).data()?.status, 'open');
});

test('FIN-01: conta com valor ou vencimento inválido é recusada em vez de virar R$ 0,01', async () => {
  const create = (body: Record<string, unknown>) =>
    h.request('POST', '/api/financial/entries', {
      token: SYNTHETIC_TOKENS.adminS1,
      body: { storeId: SYNTHETIC_STORE_1, type: 'pagar', description: 'Conta de luz', dueDate: '2027-01-10', ...body },
    });
  for (const amountBrl of [0, -50, 'abc', undefined]) {
    assert.equal((await create({ amountBrl })).status, 400, String(amountBrl));
  }
  assert.equal((await create({ amountBrl: 10, dueDate: '10/01/2027' })).status, 400);
  assert.equal((await create({ amountBrl: 10, paymentMethod: 'cheque' })).status, 400);
  assert.equal((await create({ amountBrl: 120.5 })).status, 201);
});

test('PDV-07: venda com NFC-e do caixa não ganha segunda nota pela tela de Pedidos', async () => {
  const sale = await sell({ clientTransactionId: nextKey(), issueFiscalDoc: '65' });
  const doc = sale.json?.fiscalDoc as { id: string };
  assert.ok(doc?.id, sale.text);
  const orderId = String(orderOf(sale).id);
  const again = await h.request('POST', '/api/fiscal/issue', {
    token: SYNTHETIC_TOKENS.adminS1,
    body: { storeId: SYNTHETIC_STORE_1, model: '65', orderOrSaleId: orderId, clientTransactionId: orderId, paymentMethod: 'pix' },
  });
  assert.equal((again.json?.document as { id: string })?.id, doc.id, again.text);
  assert.equal(h.mockNotaas.requests.filter((r) => r.method === 'POST' && /nfce/.test(r.pathname)).length, 1);
});

test('PDV-08: nota emitida pela tela de Pedidos fica vinculada ao pedido', async () => {
  const orderId = String(orderOf(await sell()).id);
  const res = await h.request('POST', '/api/fiscal/issue', {
    token: SYNTHETIC_TOKENS.adminS1,
    body: { storeId: SYNTHETIC_STORE_1, model: '65', orderOrSaleId: orderId, clientTransactionId: orderId, paymentMethod: 'pix' },
  });
  assert.equal(res.status, 201, res.text);
  const order = (await h.db.doc(`${STORE}/orders/${orderId}`).get()).data();
  assert.equal(order?.fiscalDocId, (res.json?.document as { id: string }).id);
});

test('PDV-09: NF-e do caixa leva a inscrição estadual e o endereço do cadastro do cliente', async (t) => {
  const viaCep = http.createServer((_req, res) => res.end(JSON.stringify({ ibge: '3550308' })));
  await new Promise<void>((resolve) => viaCep.listen(0, '127.0.0.1', resolve));
  process.env.VIACEP_BASE_URL = `http://127.0.0.1:${(viaCep.address() as AddressInfo).port}`;
  t.after(() => {
    delete process.env.VIACEP_BASE_URL;
    viaCep.close();
  });
  await h.db.doc(`${STORE}/customers/cli_nfe`).set({
    name: 'Fazenda Modelo', document: '11.222.333/0001-81', stateRegistration: '110042490114', cep: '01001-000',
    street: 'Praça da Sé', number: '100', neighborhood: 'Sé', city: 'São Paulo', state: 'SP',
  });
  const res = await sell({
    issueFiscalDoc: '55', customerId: 'cli_nfe', customerName: 'Fazenda Modelo', customerDocument: '11.222.333/0001-81',
  });
  assert.ok((res.json?.fiscalDoc as { id: string })?.id, res.text);
  const sent = h.mockNotaas.requests.find((r) => r.method === 'POST' && /nfe/.test(r.pathname))?.body as {
    destinatario?: Record<string, unknown>;
  };
  assert.equal(sent.destinatario?.ie, '110042490114', JSON.stringify(sent));
  assert.equal((sent.destinatario?.endereco as Record<string, unknown>)?.codigoMunicipio, '3550308');
});

const customer = async () => (await h.db.doc(`${STORE}/customers/cli_01`).get()).data() as Record<string, unknown>;
const sellOnCredit = (body: Record<string, unknown> = {}) =>
  sell({ paymentMethod: 'crediario', customerId: 'cli_01', customerName: 'Cliente Fiado', ...body });

test('PDV-20: crediário respeita o limite somando o que o cliente já deve', async () => {
  await h.db.doc(`${STORE}/customers/cli_01`).update({ creditLimit: 250 });
  assert.equal((await sellOnCredit()).status, 201);
  assert.equal((await sellOnCredit()).status, 201);
  assert.equal((await customer()).creditBalance, 200);
  const over = await sellOnCredit();
  assert.equal(over.status, 422, over.text);
  assert.equal(over.json?.error, 'CREDIT_LIMIT_EXCEEDED');
  assert.match(String(over.json?.message), /50,00/);
  assert.equal(await stockOf('item_a'), 18, 'venda recusada não baixa estoque');
  assert.equal((await sell({ paymentMethod: 'dinheiro', customerId: 'cli_01' })).status, 201, 'à vista continua liberado');

  const entry = (await h.db.collection(`${STORE}/financialEntries`).get()).docs[0];
  await h.request('POST', `/api/financial/entries/${entry.id}/settle`, { token: SYNTHETIC_TOKENS.adminS1, body: { storeId: SYNTHETIC_STORE_1 } });
  assert.equal((await customer()).creditBalance, 100, 'a baixa libera o limite');
  assert.equal((await sellOnCredit()).status, 201);
});

test('PDV-21: sem limite definido o crediário continua livre; cliente fora do cadastro é recusado', async () => {
  for (let i = 0; i < 3; i += 1) assert.equal((await sellOnCredit()).status, 201);
  assert.equal((await customer()).creditBalance, 300);
  const unknown = await sellOnCredit({ customerId: 'cli_inexistente' });
  assert.equal(unknown.json?.error, 'CUSTOMER_NOT_FOUND', unknown.text);
});

test('PDV-22: venda feita sem internet acima do limite é gravada com aviso', async () => {
  await h.db.doc(`${STORE}/customers/cli_01`).update({ creditLimit: 50 });
  const res = await sellOnCredit({ createdOfflineAt: new Date().toISOString() });
  assert.equal(res.status, 201, res.text);
  assert.match(String(res.json?.creditWarning), /limite/);
});

test('PDV-23: item marcado como fora da nota fica registrado na auditoria', async () => {
  await seedVariant('item_b', { salePrice: 30 });
  await h.db.doc(`${STORE}/productVariants/item_b`).update({ excludeFromFiscal: true });
  const res = await sell({ issueFiscalDoc: '65', items: [{ variantId: 'item_a', qty: 1 }, { variantId: 'item_b', qty: 2 }] });
  assert.equal(res.status, 201, res.text);
  const logs = (await h.db.collection(`${STORE}/auditLogs`).get()).docs.map((d) => d.data() as Record<string, unknown>);
  const log = logs.find((l) => l.action === 'SALE_ITEMS_WITHOUT_INVOICE');
  assert.equal(log?.entityId, orderOf(res).id);
  assert.match(String(log?.summary), /60,00/);
});

test('VEN-20: a loja define o desconto do Pix e da recorrência, inclusive zero', async () => {
  const discountOf = async (body: Record<string, unknown>) => {
    const res = await createOrder({ paymentMethod: 'pix', items: [{ variantId: 'item_a', qty: 1 }], ...body });
    assert.equal(res.status, 201, res.text);
    return (orderOf(res) as unknown as { discountBrl: number }).discountBrl;
  };
  await h.db.doc(`${STORE}/settings/payments`).delete();
  assert.deepEqual([await discountOf({}), await discountOf({ paymentMethod: 'cartao', isRecurring: true })], [5, 5], 'padrão');
  await h.db.doc(`${STORE}/settings/payments`).set({ pixDiscountPercent: 0, recurringDiscountPercent: 3 });
  assert.deepEqual([await discountOf({}), await discountOf({ isRecurring: true })], [0, 3]);
  const subs = (await h.db.collection(`${STORE}/subscriptions`).get()).docs.map((d) => (d.data() as { discountPercent: number }).discountPercent);
  assert.deepEqual(subs.sort(), [3, 5]);
});
