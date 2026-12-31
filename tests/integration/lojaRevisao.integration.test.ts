/** Loja virtual: pedido repetido, total conferido, validade e compra recorrente. */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import { FieldValue } from 'firebase-admin/firestore';
import type { ProductVariant, RecurringSubscription } from '../../src/types/domain.ts';
import { addDaysIsoDate, todayIsoDate } from '../../src/lib/utils.ts';
import { startFiscalIntegrationHarness, SYNTHETIC_STORE_1, SYNTHETIC_TOKENS, type FiscalIntegrationHarness } from './harness.ts';

let h: FiscalIntegrationHarness;
const STORE = `stores/${SYNTHETIC_STORE_1}`;
const now = () => ({ updatedAt: FieldValue.serverTimestamp() });
let seq = 0;
const nextKey = () => `chave-loja-${String(++seq).padStart(6, '0')}`;

before(async () => {
  h = await startFiscalIntegrationHarness();
});
beforeEach(() => h.resetAndSeed());
after(() => h.close());

async function seedItem(id: string, fields: Partial<ProductVariant> = {}) {
  await h.db.doc(`${STORE}/products/prod_${id}`).set({ name: `Produto ${id}`, active: true, restrictionType: 'livre', ...now() });
  await h.db.doc(`${STORE}/productVariants/${id}`).set({
    productId: `prod_${id}`, productName: `Produto ${id}`, label: 'Unidade', salePrice: 100, stockQty: 20, reservedQty: 0, isBulk: false, active: true, ...fields, ...now(),
  });
}

const seedLot = (id: string, variantId: string, quantity: number, daysLeft: number) =>
  h.db.doc(`${STORE}/batches/${id}`).set({ variantId, quantity, expiresAt: addDaysIsoDate(todayIsoDate(), daysLeft), status: 'ativo', ...now() });

const order = (body: Record<string, unknown>, token: string = SYNTHETIC_TOKENS.customerS1) =>
  h.request('POST', '/api/orders', {
    token,
    body: { storeId: SYNTHETIC_STORE_1, fulfillmentType: 'retirada', paymentMethod: 'cartao', idempotencyKey: nextKey(), ...body },
  });

const countIn = async (name: string) => (await h.db.collection(`${STORE}/${name}`).get()).docs.length;
const stockOf = async (id: string) => (await h.db.doc(`${STORE}/productVariants/${id}`).get()).data()?.stockQty;
const mySubs = (token: string = SYNTHETIC_TOKENS.customerS1) => h.request('GET', `/api/stores/${SYNTHETIC_STORE_1}/my-subscriptions`, { token });
const changeSub = (id: string, body: Record<string, unknown>, token: string = SYNTHETIC_TOKENS.customerS1) =>
  h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/my-subscriptions/${id}`, { token, body });
const subsOf = (res: { json: Record<string, unknown> | null }) => res.json?.subscriptions as RecurringSubscription[];

test('LOJ-10: repetir o envio com outros dados avisa que o pedido já existe, sem devolver o antigo como se fosse o novo', async () => {
  await seedItem('racao');
  await seedItem('areia');
  const items = [{ variantId: 'racao', qty: 1 }, { variantId: 'areia', qty: 2 }];
  const idempotencyKey = nextKey();
  const first = await order({ items, idempotencyKey });
  assert.equal(first.status, 201, first.text);
  const placed = first.json?.order as { id: string; orderNumber: string };

  const same = await order({ items: [...items].reverse(), idempotencyKey });
  assert.deepEqual([same.status, (same.json?.order as { id: string }).id], [200, placed.id], same.text);

  const changes: Record<string, unknown>[] = [
    { fulfillmentType: 'entrega', deliveryAddress: 'Rua das Flores, 100' },
    { paymentMethod: 'dinheiro' },
    { customerPhone: '(16) 90000-0000' },
    { isRecurring: true, frequencyDays: 30 },
    { items: [{ variantId: 'racao', qty: 2 }] },
  ];
  for (const change of changes) {
    const res = await order({ items, idempotencyKey, ...change });
    assert.deepEqual([res.status, res.json?.error], [409, 'ORDER_ALREADY_PLACED'], res.text);
    assert.ok(String(res.json?.message).includes(placed.orderNumber));
  }
  assert.equal(await stockOf('racao'), 19);
});

test('LOJ-11: a loja não grava o pedido por um total diferente do que o cliente viu', async () => {
  await seedItem('racao', { salePrice: 120 });
  const items = [{ variantId: 'racao', qty: 1 }];
  const idempotencyKey = nextKey();
  const res = await order({ items, idempotencyKey, expectedTotalBrl: 100 });
  assert.deepEqual([res.status, res.json?.error], [409, 'TOTAL_CHANGED'], res.text);
  assert.match(String(res.json?.message), /120,00/);
  assert.equal(await stockOf('racao'), 20);

  assert.equal((await order({ items, idempotencyKey, expectedTotalBrl: 120 })).status, 201);
  await h.db.doc(`${STORE}/productVariants/racao`).update({ salePrice: 130, ...now() });
  const again = await order({ items, idempotencyKey, expectedTotalBrl: 130 });
  assert.deepEqual([again.status, again.json?.idempotentReplay], [200, true], 'o pedido já feito vale pelo total de quando foi feito');
  assert.equal((await order({ items })).status, 201, 'a tela antiga, que não manda o total, continua comprando');
});

test('LOJ-12: o site não anuncia nem vende o que está vencido', async () => {
  await seedItem('racao', { stockQty: 8, reservedQty: 1 });
  await seedLot('lote_vencido', 'racao', 5, -1);
  await seedLot('lote_bom', 'racao', 3, 60);
  const announced = async () => {
    const res = await h.request('GET', `/api/public/stores/${SYNTHETIC_STORE_1}/catalog`);
    return (res.json?.variants as ProductVariant[]).find((v) => v.id === 'racao')?.stockQty;
  };
  assert.equal(await announced(), 3);
  const refused = await order({ items: [{ variantId: 'racao', qty: 4 }] });
  assert.deepEqual([refused.status, refused.json?.error], [409, 'INSUFFICIENT_STOCK'], refused.text);
  assert.equal((await order({ items: [{ variantId: 'racao', qty: 3 }] })).status, 201);

  await seedItem('sem_lote', { stockQty: 6 });
  assert.equal((await order({ items: [{ variantId: 'sem_lote', qty: 6 }] })).status, 201, 'o que não está em lote continua à venda');
});

test('LOJ-13: a compra recorrente guarda todos os itens da sacola, uma vez só', async () => {
  await seedItem('racao');
  await seedItem('areia', { salePrice: 30 });
  const body = { items: [{ variantId: 'racao', qty: 1 }, { variantId: 'areia', qty: 2 }], isRecurring: true, frequencyDays: 45, idempotencyKey: nextKey() };
  const first = await order(body);
  assert.equal(first.status, 201, first.text);
  const again = await order(body);
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json?.subscriptionId, first.json?.subscriptionId);
  assert.equal(await countIn('subscriptions'), 2);
  const mine = subsOf(await mySubs());
  assert.deepEqual(mine.map((s) => [s.variantId, s.quantity, s.unitPriceBrl, s.frequencyDays]).sort(), [['areia', 2, 30, 45], ['racao', 1, 100, 45]]);
});

test('LOJ-14: o cliente vê, pausa, retoma e cancela só as próprias compras recorrentes', async () => {
  await seedItem('racao');
  assert.equal((await order({ items: [{ variantId: 'racao', qty: 1 }], isRecurring: true, frequencyDays: 30 })).status, 201);
  const [sub] = subsOf(await mySubs());
  assert.equal(sub.status, 'ativa');

  const other = h.addAccount({ uid: 'uid_outro_cliente', email: 'outro@campopet.test' });
  assert.deepEqual(subsOf(await mySubs(other)), []);
  assert.equal((await changeSub(sub.id, { status: 'cancelada' }, other)).status, 404);
  assert.equal((await h.request('GET', `/api/stores/${SYNTHETIC_STORE_1}/my-subscriptions`)).status, 401);

  assert.equal((await changeSub(sub.id, { status: 'pausada' })).status, 200);
  assert.equal(subsOf(await mySubs())[0].status, 'pausada');
  const nextDeliveryDate = addDaysIsoDate(todayIsoDate(), 1);
  assert.equal((await changeSub(sub.id, { status: 'ativa', frequencyDays: 60, nextDeliveryDate })).status, 200);
  const changed = subsOf(await mySubs())[0];
  assert.deepEqual([changed.status, changed.frequencyDays, changed.nextDeliveryDate], ['ativa', 60, nextDeliveryDate]);

  for (const bad of [{ status: 'entregue' }, { frequencyDays: 1 }, { nextDeliveryDate: 'amanhã' }, { nextDeliveryDate: '2020-01-01' }, { nextDeliveryDate: '9999-12-31' }, { unitPriceBrl: 1 }]) {
    assert.equal((await changeSub(sub.id, bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await changeSub(sub.id, { status: 'cancelada' })).status, 200);
  assert.equal((await changeSub(sub.id, { status: 'ativa' })).status, 409, 'a cancelada não volta sozinha');
  assert.equal((await h.db.doc(`${STORE}/subscriptions/${sub.id}`).get()).data()?.unitPriceBrl, 100);
});
