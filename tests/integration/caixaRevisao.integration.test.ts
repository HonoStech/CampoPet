/** Revisão do caixa: preço que muda com o item no cupom, total igual ao da tela e baixa repetida. */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import { cartTotals } from '../../src/lib/pdvCart.ts';
import { todayIsoDate } from '../../src/lib/utils.ts';
import { startFiscalIntegrationHarness, SYNTHETIC_ORG_1, SYNTHETIC_STORE_1, SYNTHETIC_TOKENS, type FiscalIntegrationHarness } from './harness.ts';

let h: FiscalIntegrationHarness;
const STORE = `stores/${SYNTHETIC_STORE_1}`;
let seq = 0;

before(async () => {
  h = await startFiscalIntegrationHarness();
});
after(() => h.close());

beforeEach(async () => {
  await h.resetAndSeed();
  await h.db.doc(`${STORE}/registerSessions/reg_cx`).set({
    id: 'reg_cx', organizationId: SYNTHETIC_ORG_1, storeId: SYNTHETIC_STORE_1, registerName: 'Caixa', operatorUid: 'uid_cashier_s1', operatorName: 'Caixa',
    status: 'open', openingFloatBrl: 0, expectedCashBrl: 0, totalSalesBrl: 0, salesCount: 0, movements: [], openedAt: new Date().toISOString(),
  });
  for (const [id, salePrice, isBulk] of [['racao', 55, false], ['granel_a', 10.1, true], ['granel_b', 10.1, true]] as const) {
    await h.db.doc(`${STORE}/products/p_${id}`).set({ name: id, active: true, restrictionType: 'livre' });
    await h.db.doc(`${STORE}/productVariants/${id}`).set({ productId: `p_${id}`, productName: id, label: 'Padrão', salePrice, stockQty: 20, reservedQty: 0, isBulk, active: true });
  }
  await h.db.doc(`${STORE}/customers/cli_cx`).set({ name: 'Cliente', creditLimit: 0, creditBalance: 0, lastPurchaseAt: '' });
});

const sell = (body: Record<string, unknown>, token: string = SYNTHETIC_TOKENS.cashierS1) =>
  h.request('POST', '/api/pdv/sync-sale', {
    token,
    body: { storeId: SYNTHETIC_STORE_1, registerSessionId: 'reg_cx', clientTransactionId: `caixa-revisao-${++seq}`, paymentMethod: 'dinheiro', ...body },
  });
const read = async (path: string) => (await h.db.doc(`${STORE}/${path}`).get()).data() as Record<string, unknown>;
const settle = (id: string) =>
  h.request('POST', `/api/financial/entries/${id}/settle`, { token: SYNTHETIC_TOKENS.cashierS1, body: { storeId: SYNTHETIC_STORE_1, paymentMethod: 'dinheiro' } });

test('CXR-06: preço que mudou com o item no cupom não é gravado por outro valor', async () => {
  const items = [{ variantId: 'racao', qty: 1, unitPrice: 50 }];
  const refused = await sell({ items });
  assert.equal(refused.status, 409);
  assert.equal(refused.json?.error, 'PRICE_CHANGED');
  assert.deepEqual(refused.json?.prices, [{ variantId: 'racao', salePrice: 55 }]);
  assert.equal((await read('productVariants/racao')).stockQty, 20);
  assert.equal((await read('registerSessions/reg_cx')).expectedCashBrl, 0);

  assert.equal((await sell({ items: [{ ...items[0], unitPrice: 55 }] })).status, 201);
  assert.equal((await read('registerSessions/reg_cx')).expectedCashBrl, 55);
});

test('CXR-07: venda reenviada depois de um erro do sistema entra pelo preço pago', async () => {
  const id = 'caixa-reenvio-0001';
  const items = [{ variantId: 'racao', qty: 1, unitPrice: 50 }];
  const resent = await sell({ clientTransactionId: id, items, createdOfflineAt: new Date().toISOString() });
  assert.equal(resent.status, 201);
  assert.equal((resent.json?.order as { totalBrl: number }).totalBrl, 50);
  const again = await sell({ clientTransactionId: id, items });
  assert.equal(again.status, 200, 'a que já entrou é só confirmada, mesmo com o preço mudado');
  assert.equal(again.json?.idempotentReplay, true);
});

test('CXR-08: o servidor grava o mesmo total que o cupom mostra', async () => {
  const items = [{ variantId: 'granel_a', qty: 0.335, unitPrice: 10.1 }, { variantId: 'granel_b', qty: 0.335, unitPrice: 10.1 }];
  for (const discountPercent of [0, 2.5, 5]) {
    const order = (await sell({ items, discountPercent })).json?.order as Record<string, number>;
    const { subtotalBrl, discountBrl, totalBrl } = order;
    assert.deepEqual({ subtotalBrl, discountBrl, totalBrl }, cartTotals(items, discountPercent));
  }
});

test('CXR-09: a venda no caixa marca a última compra do cliente', async () => {
  await sell({ customerId: 'cli_cx', items: [{ variantId: 'racao', qty: 1 }] });
  const today = todayIsoDate();
  assert.equal((await read('customers/cli_cx')).lastPurchaseAt, today);
  const yesterday = new Date(Date.now() - 86_400_000).toISOString();
  await sell({ customerId: 'cli_cx', paymentMethod: 'crediario', createdOfflineAt: yesterday, items: [{ variantId: 'racao', qty: 1, unitPrice: 55 }] });
  const customer = await read('customers/cli_cx');
  assert.equal(customer.lastPurchaseAt, today, 'venda antiga enviada depois não volta a data');
  assert.equal(customer.creditBalance, 55);
});

test('CXR-10: a segunda baixa avisa que a conta já estava paga e não mexe no caixa', async () => {
  await sell({ customerId: 'cli_cx', paymentMethod: 'crediario', items: [{ variantId: 'racao', qty: 1 }] });
  const { id } = (await h.db.collection(`${STORE}/financialEntries`).where('customerId', '==', 'cli_cx').get()).docs[0];
  assert.equal((await settle(id)).json?.alreadyPaid, false);
  assert.equal((await settle(id)).json?.alreadyPaid, true);
  assert.equal((await read('registerSessions/reg_cx')).expectedCashBrl, 55);
});

test('CXR-11: conta apagada no meio da baixa responde que não existe, sem erro interno', async (t) => {
  await sell({ customerId: 'cli_cx', paymentMethod: 'crediario', items: [{ variantId: 'racao', qty: 1 }] });
  const { id, ref } = (await h.db.collection(`${STORE}/financialEntries`).where('customerId', '==', 'cli_cx').get()).docs[0];
  const run = h.db.runTransaction.bind(h.db);
  t.after(() => Object.assign(h.db, { runTransaction: run }));
  Object.assign(h.db, {
    runTransaction: async (work: never) => {
      await ref.delete();
      return run(work);
    },
  });
  const res = await settle(id);
  assert.equal(res.status, 404);
  assert.equal(res.json?.error, 'ENTRY_NOT_FOUND');
});

test('CXR-12: o caixa dá até 5% de desconto; o gerente, até 30%', async () => {
  const sale = { items: [{ variantId: 'racao', qty: 1, unitPrice: 55 }], discountPercent: 5.5 };
  const refused = await sell(sale);
  assert.deepEqual([refused.status, refused.json?.error], [422, 'DISCOUNT_ABOVE_LIMIT'], refused.text);
  assert.equal((await read('productVariants/racao')).stockQty, 20, 'a venda recusada não mexe no estoque');
  const allowed = await sell({ ...sale, discountPercent: 5 });
  assert.deepEqual([allowed.status, (allowed.json?.order as { totalBrl: number }).totalBrl], [201, 52.25]);
  const byManager = await sell({ ...sale, discountPercent: 30 }, SYNTHETIC_TOKENS.managerS1);
  assert.deepEqual([byManager.status, (byManager.json?.order as { totalBrl: number }).totalBrl], [201, 38.5]);
});

test('CXR-13: dizer que a venda foi sem internet não libera desconto acima do limite; o gerente envia a venda guardada', async () => {
  const sale = { clientTransactionId: 'caixa-sem-internet-13', items: [{ variantId: 'racao', qty: 1, unitPrice: 55 }], discountPercent: 20, createdOfflineAt: new Date().toISOString() };
  const refused = await sell(sale);
  assert.deepEqual([refused.status, refused.json?.error], [422, 'DISCOUNT_ABOVE_LIMIT'], refused.text);
  assert.match(String(refused.json?.message), /o gerente precisa entrar neste aparelho/);
  assert.equal((await read('productVariants/racao')).stockQty, 20, 'a venda recusada não mexe no estoque');

  const sent = await sell(sale, SYNTHETIC_TOKENS.managerS1);
  assert.deepEqual([sent.status, (sent.json?.order as { totalBrl: number }).totalBrl], [201, 44], sent.text);
  assert.equal((await sell(sale)).json?.idempotentReplay, true, 'depois de gravada, o reenvio do caixa é só confirmado');
  assert.equal((await sell({ ...sale, clientTransactionId: 'caixa-sem-internet-14', discountPercent: 5 })).status, 201);
});
