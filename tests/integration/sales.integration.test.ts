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
import { invalidateOrganizationEntitlementCache } from '../../server/entitlementGuard.ts';
import { readXmlBlock, readXmlTag } from '../support/fakeGov.ts';
import { summarizeEntries } from '../../src/lib/financialSummary.ts';
import type { FinancialEntry } from '../../src/types/domain.ts';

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

test('VEN-21: o cliente vê os pedidos mais novos dele, sem o que é interno da loja', async () => {
  const newest = (await createOrder()).json?.order as { id: string };
  const sample = h.db.dumpDoc(`${STORE}/orders/${newest.id}`) as Record<string, unknown>;
  await h.db.doc(`${STORE}/orders/${newest.id}`).update({
    orderDate: '2030-01-01', reviewNote: 'cliente difícil', mpPaymentStatusDetail: 'refund_required', fiscalDocId: 'nota_1',
    itemsPayload: JSON.stringify([{ variantId: 'item_a', productId: 'prod_item_a', productName: 'Produto', label: 'un', qty: 1, unitPrice: 100, isBulk: false, lots: [{ batchId: 'lote_interno', qty: 1 }] }]),
  });
  for (let i = 0; i < 45; i += 1) {
    await h.db.doc(`${STORE}/orders/a_${i}`).set({ ...sample, orderNumber: `PED-${i}`, orderDate: '2029-01-01' });
  }
  await h.db.doc(`${STORE}/orders/a_pdv`).set({ ...sample, orderNumber: 'PDV-1', orderDate: '2031-01-01' });
  await h.db.doc(`${STORE}/orders/a_outro`).set({ ...sample, customerUid: 'uid_outro', orderNumber: 'PED-X', orderDate: '2031-01-01' });

  const res = await h.request('GET', `/api/stores/${SYNTHETIC_STORE_1}/my-orders`, { token: SYNTHETIC_TOKENS.customerS1 });
  assert.equal(res.status, 200, res.text);
  const orders = res.json?.orders as Array<Record<string, unknown>>;
  assert.equal(orders.length, 30);
  assert.equal(orders[0].id, newest.id);
  assert.equal(JSON.parse(String(orders[0].itemsPayload))[0].variantId, 'item_a', 'repetir o pedido continua funcionando');
  for (const secret of ['cliente difícil', 'refund_required', 'nota_1', 'lote_interno', 'PED-X', 'PDV-1']) assert.ok(!res.text.includes(secret), secret);
});

test('VEN-22: uma conta não segura o estoque da loja abrindo pedidos sem parar', async () => {
  const visitor = h.addAccount({ uid: `uid_insistente_${++seq}`, email: 'insistente@campopet.test' });
  await seedVariant('item_a', { salePrice: 100, stockQty: 100 });
  const statuses: number[] = [];
  for (let i = 0; i < 35; i += 1) {
    const res = await h.request('POST', '/api/orders', {
      token: visitor,
      body: { storeId: SYNTHETIC_STORE_1, items: [{ variantId: 'item_a', qty: 1 }], fulfillmentType: 'retirada', paymentMethod: 'cartao', idempotencyKey: nextKey() },
    });
    statuses.push(res.status);
  }
  assert.equal(statuses[0], 201);
  assert.equal(statuses.at(-1), 429);
  assert.equal(statuses.filter((status) => status === 201).length, 30);
  assert.equal((await createOrder()).status, 201, 'as outras contas continuam comprando');
});

test('VEN-23: repetir o envio do pedido não mostra ao cliente os dados internos da loja', async () => {
  const idempotencyKey = nextKey();
  const { id } = orderOf(await createOrder({ idempotencyKey }));
  await h.db.doc(`${STORE}/orders/${id}`).update({
    reviewNote: 'cliente difícil', mpPaymentStatusDetail: 'refund_required', fiscalDocId: 'nota_1',
    itemsPayload: JSON.stringify([{ variantId: 'item_a', productId: 'prod_item_a', productName: 'Produto', label: 'un', qty: 1, unitPrice: 100, isBulk: false, lots: [{ batchId: 'lote_interno', qty: 1 }] }]),
  });
  const again = await createOrder({ idempotencyKey });
  assert.deepEqual([again.status, again.json?.idempotentReplay, orderOf(again).id], [200, true, id], again.text);
  for (const secret of ['cliente difícil', 'refund_required', 'nota_1', 'lote_interno']) assert.ok(!again.text.includes(secret), secret);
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
      body: { storeId: SYNTHETIC_STORE_1, paymentMethod: 'pix' },
    });
  assert.equal((await settle()).status, 200);
  const order = (await h.db.doc(`${STORE}/orders/${orderOf(sale).id}`).get()).data() as Record<string, unknown>;
  assert.equal(order.paymentStatus, 'paid');
  await h.db.doc(`${STORE}/financialEntries/${entry.id}`).update({ paidAt: '2026-01-10' });
  assert.equal((await settle()).status, 200);
  assert.equal((await h.db.doc(`${STORE}/financialEntries/${entry.id}`).get()).data()?.paidAt, '2026-01-10');
});

test('PDV-33: a baixa do fiado feita pelo caixa fica registrada com a pessoa, uma vez só', async () => {
  await sell({ paymentMethod: 'crediario', customerId: 'cli_01', customerName: 'Cliente Fiado' });
  const entry = (await h.db.collection(`${STORE}/financialEntries`).get()).docs[0];
  for (let i = 0; i < 2; i += 1) {
    const res = await h.request('POST', `/api/financial/entries/${entry.id}/settle`, {
      token: SYNTHETIC_TOKENS.cashierS1,
      body: { storeId: SYNTHETIC_STORE_1, paymentMethod: 'pix' },
    });
    assert.equal(res.status, 200, res.text);
  }
  const logs = (await h.db.collection(`${STORE}/auditLogs`).get()).docs.map((d) => d.data() as Record<string, unknown>).filter((log) => log.action === 'financial.settle');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].actorRole, 'cashier');
  assert.equal(logs[0].entityId, entry.id);
  assert.match(String(logs[0].summary), /R\$ 100,00 \(Pix\)/);
  assert.doesNotMatch(String(logs[0].summary), /Cliente Fiado/);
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
  assert.equal(h.gov.count('autorizacao'), 1);
  assert.equal(await stockOf('item_a'), 19);
});

test('PDV-06: produto sem NCM não recebe NCM inventado e o operador vê o motivo', async () => {
  await seedVariant('item_sem_ncm', { product: { ncm: '' } });
  const res = await sell({ items: [{ variantId: 'item_sem_ncm', qty: 1 }], issueFiscalDoc: '65' });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json?.fiscalDoc, null);
  assert.match(String(res.json?.fiscalWarning), /NCM/);
  assert.equal(h.gov.calls.length, 0);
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
  assert.equal(h.gov.count('autorizacao'), 1);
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
  const recipient = readXmlBlock(h.gov.lastNote, 'dest');
  assert.deepEqual(
    ['CNPJ', 'indIEDest', 'IE', 'xLgr', 'cMun', 'xMun'].map((name) => readXmlTag(recipient, name)),
    ['11222333000181', '1', '110042490114', 'Praça da Sé', '3550308', 'São Paulo'],
  );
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
  await h.request('POST', `/api/financial/entries/${entry.id}/settle`, { token: SYNTHETIC_TOKENS.adminS1, body: { storeId: SYNTHETIC_STORE_1, paymentMethod: 'pix' } });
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
  assert.match(String(res.json?.saleWarning), /limite/);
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

type Json = Record<string, unknown>;
const read = async (path: string) => (await h.db.doc(`${STORE}/${path}`).get()).data() as Json;
const rows = async (path: string) => (await h.db.collection(`${STORE}/${path}`).get()).docs.map((d): Json => ({ ...d.data(), id: d.id }));
const register = (id = REGISTER) => read(`registerSessions/${id}`);
const undo = (orderId: string, role: 'managerS1' | 'cashierS1' = 'managerS1', body: Json = {}) =>
  h.request('POST', `/api/orders/${orderId}/status`, { token: SYNTHETIC_TOKENS[role], body: { storeId: SYNTHETIC_STORE_1, nextStatus: 'cancelado', ...body } });
const settle = (id: string, body: Json) =>
  h.request('POST', `/api/financial/entries/${id}/settle`, { token: SYNTHETIC_TOKENS.adminS1, body: { storeId: SYNTHETIC_STORE_1, ...body } });
const addLot = (id: string, quantity: number, expiresAt: string) =>
  h.db.doc(`${STORE}/batches/${id}`).set({ variantId: 'item_a', batchCode: id.toUpperCase(), quantity, initialQty: quantity, expiresAt, costPrice: 40, status: 'ativo' });
const openRegister = async (id: string, registerName: string) =>
  h.db.doc(`${STORE}/registerSessions/${id}`).set({ ...(await register()), id, registerName, expectedCashBrl: 0, movements: [] });

test('PDV-24: lote vencido não é vendido no caixa, nem quando parte do saldo ainda vale', async () => {
  await addLot('vencido', 15, '2020-01-31');
  await addLot('bom', 3, '2031-01-31');
  // Dos 20, sobram 2 sem lote: 5 podem sair.
  const refused = await sell({ items: [{ variantId: 'item_a', qty: 6 }] });
  assert.deepEqual([refused.status, refused.json?.error], [409, 'EXPIRED_STOCK']);
  assert.match(String(refused.json?.message), /Só há 5 .*Estoque & Lotes/);
  assert.equal((await sell({ items: [{ variantId: 'item_a', qty: 5 }] })).status, 201);
  assert.deepEqual([(await read('batches/vencido')).quantity, (await read('batches/bom')).quantity, await stockOf('item_a')], [15, 0, 15]);
});

test('PDV-25: venda feita sem internet entra com a data e o preço do cupom, e o gerente é avisado', async () => {
  await h.db.doc(`${STORE}/productVariants/item_a`).update({ salePrice: 120, stockQty: 1 });
  const soldAt = new Date(Date.now() - 3 * 86_400_000);
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(soldAt);
  const res = await sell({ paymentMethod: 'crediario', customerId: 'cli_01', items: [{ variantId: 'item_a', qty: 2, unitPrice: 100 }], createdOfflineAt: soldAt.toISOString() });
  assert.equal(res.status, 201, res.text);
  assert.deepEqual([orderOf(res).totalBrl, orderOf(res).orderDate], [200, day]);
  assert.match(String(res.json?.saleWarning), /saíram 2 e o sistema só tinha 1\..*cobrado R\$\s100,00.*R\$\s120,00/);
  const [entry] = await rows('financialEntries');
  assert.equal(entry.dueDate, new Date(Date.parse(day) + 30 * 86_400_000).toISOString().slice(0, 10));
  const [move] = await rows('stockMovements');
  assert.deepEqual([move.previousQty, move.quantityDelta, move.newQty], [1, -1, 0]);
  assert.ok((await rows('auditLogs')).some((log) => log.action === 'OFFLINE_SALE_TO_REVIEW'));

  // Com internet, o preço da tela não vale: se for outro, a venda é recusada até o caixa conferir. Data no futuro ou antiga demais vira a de hoje.
  await h.db.doc(`${STORE}/productVariants/item_a`).update({ stockQty: 20 });
  const wrongPrice = await sell({ items: [{ variantId: 'item_a', qty: 1, unitPrice: 1 }] });
  assert.deepEqual([wrongPrice.status, wrongPrice.json?.error], [409, 'PRICE_CHANGED']);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
  for (const days of [-5, 40]) {
    const late = await sell({ items: [{ variantId: 'item_a', qty: 1, unitPrice: 120 }], createdOfflineAt: new Date(Date.now() - days * 86_400_000).toISOString() });
    assert.deepEqual([orderOf(late).orderDate, late.json?.saleWarning], [today, undefined]);
  }
});

test('PDV-26: o gerente desfaz a venda do balcão, e estoque, lote e dinheiro voltam', async () => {
  await addLot('bom', 3, '2031-01-31');
  const sale = await sell({ items: [{ variantId: 'item_a', qty: 4 }] });
  assert.equal(sale.status, 201, sale.text);
  assert.deepEqual([(await read('batches/bom')).status, (await register()).expectedCashBrl], ['esgotado', 450]);
  assert.equal((await undo(orderOf(sale).id, 'cashierS1')).status, 403);

  const res = await undo(orderOf(sale).id);
  assert.equal(res.status, 200, res.text);
  assert.match(String(res.json?.moneyMessage), /R\$\s400,00 saíram do Caixa Teste/);
  const lot = await read('batches/bom');
  assert.deepEqual([await stockOf('item_a'), lot.quantity, lot.status], [20, 3, 'ativo']);
  const { expectedCashBrl, totalSalesBrl, salesCount, movements } = await register();
  assert.deepEqual([expectedCashBrl, totalSalesBrl, salesCount], [50, 0, 0]);
  assert.deepEqual((movements as Json[]).map((m) => [m.type, m.amountBrl]), [['venda', 400], ['estorno', 400]]);
  const order = await read(`orders/${orderOf(sale).id}`);
  assert.deepEqual([order.status, order.paymentStatus], ['cancelado', 'refunded']);
  assert.equal((await undo(orderOf(sale).id)).status, 403, 'não se desfaz duas vezes');
});

test('PDV-27: desfazer fiado limpa a caderneta; no cartão, a loja é avisada de devolver', async () => {
  const onCredit = await sellOnCredit();
  assert.equal((await customer()).creditBalance, 100);
  assert.match(String((await undo(orderOf(onCredit).id)).json?.moneyMessage), /caderneta/);
  assert.deepEqual([(await customer()).creditBalance, (await rows('financialEntries')).length], [0, 0]);

  const card = await sell({ paymentMethod: 'credito' });
  assert.match(String((await undo(orderOf(card).id)).json?.moneyMessage), /Devolva R\$\s100,00/);
  assert.equal((await read(`orders/${orderOf(card).id}`)).mpPaymentStatusDetail, 'refund_required');
  assert.deepEqual([(await register()).expectedCashBrl, (await register()).totalSalesBrl], [50, 0]);
});

test('PDV-28: com o caixa da venda fechado, o dinheiro sai de outro que esteja aberto', async () => {
  const sale = orderOf(await sell()).id;
  await h.db.doc(`${STORE}/registerSessions/${REGISTER}`).update({ status: 'closed' });
  assert.equal((await undo(sale)).json?.error, 'REGISTER_NOT_OPEN');
  await openRegister('reg_b', 'Caixa B');
  await openRegister('reg_c', 'Caixa C');
  await h.db.doc(`${STORE}/registerSessions/reg_b`).update({ status: 'open' });
  await h.db.doc(`${STORE}/registerSessions/reg_c`).update({ status: 'open', expectedCashBrl: 130 });
  assert.equal((await undo(sale)).json?.error, 'REGISTER_CHOICE_REQUIRED');
  const short = await undo(sale, 'managerS1', { registerSessionId: 'reg_b' });
  assert.equal(short.json?.error, 'INSUFFICIENT_CASH');
  assert.equal(await stockOf('item_a'), 19, 'recusa não devolve o estoque');
  assert.equal((await undo(sale, 'managerS1', { registerSessionId: 'reg_c' })).status, 200);
  assert.deepEqual([(await register('reg_c')).expectedCashBrl, (await register()).expectedCashBrl], [30, 150]);
});

test('PDV-32: com o caixa da venda ainda aberto, o dinheiro sai de outro e a venda sai do total do primeiro', async () => {
  const sale = orderOf(await sell()).id;
  await openRegister('reg_b', 'Caixa B');
  await h.db.doc(`${STORE}/registerSessions/reg_b`).update({ expectedCashBrl: 130, totalSalesBrl: 300, salesCount: 3 });
  assert.equal((await undo(sale, 'managerS1', { registerSessionId: 'reg_b' })).status, 200);
  const totals = async (id?: string) => {
    const { expectedCashBrl, totalSalesBrl, salesCount } = await register(id);
    return [expectedCashBrl, totalSalesBrl, salesCount];
  };
  assert.deepEqual(await totals(), [150, 0, 0], 'o dinheiro do caixa da venda não muda');
  assert.deepEqual(await totals('reg_b'), [30, 300, 3], 'o outro caixa só entrega o dinheiro');
});

test('FIN-04: fiado já pago e depois desfeito fica no histórico e não conta como receita', async () => {
  for (const paymentMethod of ['dinheiro', 'pix']) {
    const sale = orderOf(await sellOnCredit()).id;
    const entryId = String((await rows('financialEntries')).find((e) => e.saleId === sale)?.id);
    assert.equal((await settle(entryId, { paymentMethod })).status, 200);
    assert.equal((await undo(sale)).status, 200);
    const entry = await read(`financialEntries/${entryId}`);
    assert.deepEqual([entry.status, entry.amountBrl, entry.paymentMethod], ['pago', 100, paymentMethod]);
    assert.match(String(entry.refundedAt), /^\d{4}-\d{2}-\d{2}$/);
  }
  assert.deepEqual([(await register()).expectedCashBrl, (await register()).totalSalesBrl, (await customer()).creditBalance], [50, 0, 0]);
  const summary = summarizeEntries((await rows('financialEntries')) as unknown as FinancialEntry[]);
  assert.deepEqual([summary.settledNet, summary.settledCrediario, summary.openCrediario], [0, 0, 0]);
});

test('FIN-02: fiado recebido em dinheiro entra no caixa; fora do caixa ou no Pix, não', async () => {
  for (let i = 0; i < 3; i += 1) assert.equal((await sellOnCredit()).status, 201);
  const [a, b, c] = (await rows('financialEntries')).map((e) => String(e.id));
  assert.equal((await settle(a, {})).status, 400);
  assert.equal((await settle(a, { paymentMethod: 'dinheiro' })).status, 200);
  assert.equal((await settle(a, { paymentMethod: 'dinheiro' })).status, 200);
  assert.equal((await settle(b, { paymentMethod: 'dinheiro', isOutsideRegister: true })).status, 200);
  assert.equal((await settle(c, { paymentMethod: 'pix' })).status, 200);
  assert.deepEqual([(await register()).expectedCashBrl, (await customer()).creditBalance], [150, 0], 'só um entrou na gaveta, e uma vez só');
  assert.deepEqual((await rows('financialEntries')).map((e) => e.paymentMethod), ['dinheiro', 'dinheiro', 'pix']);
  assert.equal(((await register()).movements as Json[]).filter((m) => m.type === 'recebimento').length, 1);
});

test('FIN-03: fiado lançado à mão soma na dívida e no limite do cliente', async () => {
  const post = (customerId: string) =>
    h.request('POST', '/api/financial/entries', { token: SYNTHETIC_TOKENS.adminS1, body: { storeId: SYNTHETIC_STORE_1, type: 'crediario', customerId, amountBrl: 80, counterpartyName: 'Cliente Fiado' } });
  assert.equal((await post('cli_01')).status, 201);
  assert.equal((await customer()).creditBalance, 80);
  assert.equal((await post('nao_existe')).json?.error, 'CUSTOMER_NOT_FOUND');
  await h.db.doc(`${STORE}/customers/cli_01`).update({ creditLimit: 150 });
  assert.equal((await sellOnCredit()).json?.error, 'CREDIT_LIMIT_EXCEEDED');
});

test('CX-03: o caixa cheio de vendas não perde as retiradas', async () => {
  const at = new Date().toISOString();
  const sales = Array.from({ length: 80 }, (_, i) => ({ id: `v${i}`, type: 'venda', amountBrl: 1, createdAtIso: at }));
  await h.db.doc(`${STORE}/registerSessions/${REGISTER}`).update({ movements: [{ id: 'a', type: 'abertura', amountBrl: 50 }, { id: 's', type: 'sangria', amountBrl: 5 }, ...sales] });
  assert.equal((await sell()).status, 201);
  const kept = (await register()).movements as Json[];
  assert.deepEqual([kept.length, kept[0].id, kept[1].id, kept[2].id, kept.at(-1)?.amountBrl], [62, 'a', 's', 'v21', 100]);
});

test('PDV-29: desfazer venda feita sem internet devolve só o que ela tirou do estoque', async () => {
  await addLot('bom', 1, '2031-01-31');
  await h.db.doc(`${STORE}/productVariants/item_a`).update({ stockQty: 1 });
  const sale = await sell({ items: [{ variantId: 'item_a', qty: 2, unitPrice: 100 }], createdOfflineAt: new Date(Date.now() - 60_000).toISOString() });
  assert.deepEqual([sale.status, await stockOf('item_a')], [201, 0], sale.text);
  assert.equal((await undo(orderOf(sale).id)).status, 200);
  assert.deepEqual([await stockOf('item_a'), (await read('batches/bom')).quantity], [1, 1]);
  const returned = (await rows('stockMovements')).find((move) => move.movementType === 'estorno_cancelamento');
  assert.deepEqual([returned?.previousQty, returned?.quantityDelta, returned?.newQty], [0, 1, 1]);
});

test('PDV-30: venda do balcão com a lista de itens cortada não devolve o dinheiro deixando o estoque baixado', async () => {
  const sale = orderOf(await sell()).id;
  await h.db.doc(`${STORE}/orders/${sale}`).update({ itemsPayload: '[{"variantId":"item_a","qty":1,"prod' });
  const refused = await undo(sale);
  assert.deepEqual([refused.status, refused.json?.error], [409, 'SALE_ITEMS_UNREADABLE'], refused.text);
  assert.deepEqual([(await register()).expectedCashBrl, (await read(`orders/${sale}`)).status], [150, 'entregue']);
});

test('PDV-31: a venda que já entrou é confirmada no reenvio mesmo que o plano tenha vencido depois', async () => {
  const body = { clientTransactionId: 'venda-ja-gravada-01', createdOfflineAt: new Date(Date.now() - 60_000).toISOString() };
  const first = await sell(body);
  assert.equal(first.status, 201, first.text);
  await h.db.doc(`organizations/${SYNTHETIC_ORG_1}/subscriptions/current`).update({ status: 'expired' });
  invalidateOrganizationEntitlementCache();
  assert.equal((await sell()).json?.error, 'SUBSCRIPTION_INACTIVE', 'venda nova é recusada');
  const again = await sell(body);
  assert.deepEqual([again.status, again.json?.idempotentReplay, orderOf(again).id], [200, true, orderOf(first).id], again.text);
});
