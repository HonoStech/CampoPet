/** Loja virtual: sacola, código do envio e cópia do link. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { currentCheckoutKey, renewCheckoutKey } from '../checkoutKey.ts';
import { copyText } from '../copyText.ts';
import { latestOnly } from '../latestOnly.ts';
import { normalizeAndValidateOrderItems, onlineStock, orderTotals, reviewCart } from '../orderDomain.ts';
import type { Product, ProductVariant } from '../../types/domain.ts';

const product = (id: string) => ({ id, name: `Produto ${id}`, active: true, restrictionType: 'livre' }) as Product;
const variant = (id: string, fields: Partial<ProductVariant> = {}) =>
  ({ id, productId: id, productName: `Produto ${id}`, label: 'Granel', salePrice: 7.99, stockQty: 10, reservedQty: 0, isBulk: true, active: true, ...fields }) as ProductVariant;

test('LOJ-20: a sacola e o servidor chegam ao mesmo centavo no granel', () => {
  const variants = [variant('milho'), variant('alpiste')];
  const server = normalizeAndValidateOrderItems(
    variants.map((v) => ({ variantId: v.id, qty: 0.5 })),
    new Map(variants.map((v) => [v.id, v])),
    new Map(variants.map((v) => [v.id, product(v.id)])),
    { fulfillmentType: 'retirada', paymentMethod: 'pix', isRecurring: false, storePixDiscountPercent: 5 },
  );
  assert.equal(server.subtotalBrl, 8);
  const { subtotalBrl, discountBrl, totalBrl } = server;
  assert.deepEqual(orderTotals(variants.map((v) => ({ qty: 0.5, unitPrice: v.salePrice })), 5), { subtotalBrl, discountBrl, totalBrl });
});

test('LOJ-21: a sacola aberta passa a usar o preço de agora e conta o que mudou', () => {
  const items = ['milho', 'alpiste', 'areia'].map((id) => ({ product: product(id), variant: variant(id), qty: 2 }));
  const { cart, changes } = reviewCart(items, [product('milho'), product('alpiste')], [variant('milho', { salePrice: 9.5 }), variant('alpiste')]);
  assert.deepEqual(cart.map((i) => [i.variant.id, i.variant.salePrice, i.qty]), [['milho', 9.5, 2], ['alpiste', 7.99, 2]]);
  assert.equal(changes.length, 2);
  assert.match(changes[0], /milho.*7,99.*9,50/);
  assert.match(changes[1], /areia.*não está mais à venda/);
  assert.deepEqual(reviewCart(items, [], []), { cart: items, changes: [] }, 'catálogo ainda não carregado não esvazia a sacola');
});

test('LOJ-22: o vencido e o separado para outros pedidos ficam fora do que o site vende', () => {
  const lots = [
    { quantity: 4, expiresAt: '2026-01-01', status: 'ativo' as const },
    { quantity: 5, expiresAt: '2027-01-01', status: 'ativo' as const },
  ];
  assert.equal(onlineStock(variant('milho', { stockQty: 9 }), lots, '2026-06-01'), 5);
  assert.equal(onlineStock(variant('milho', { stockQty: 9, reservedQty: 6 }), lots, '2026-06-01'), 3);
  assert.equal(onlineStock(variant('milho', { stockQty: 2, reservedQty: 5 }), [], '2026-06-01'), 0);
});

test('LOJ-23: recarregar a página mantém o código do envio até o pedido ser confirmado', async (t) => {
  const saved = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v) },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const key = currentCheckoutKey('loja_a');
  assert.equal(currentCheckoutKey('loja_a'), key);
  assert.notEqual(currentCheckoutKey('loja_b'), key);
  const reloaded = (await import(`../checkoutKey.ts?recarregada=${Date.now()}`)) as typeof import('../checkoutKey.ts');
  assert.equal(reloaded.currentCheckoutKey('loja_a'), key);
  assert.notEqual(renewCheckoutKey('loja_a'), key);
  assert.notEqual(currentCheckoutKey('loja_a'), key);
});

test('LOJ-24: só diz que copiou quando copiou', async (t) => {
  const field = { style: {}, select() {}, remove() {} };
  const setup = (canWrite: boolean, canExec: boolean) => {
    t.mock.getter(globalThis, 'navigator', () => (canWrite ? { clipboard: { writeText: async () => undefined } } : {}));
    Object.assign(globalThis, { document: { createElement: () => field, body: { appendChild() {} }, execCommand: () => canExec } });
  };
  t.after(() => Reflect.deleteProperty(globalThis, 'document'));
  setup(true, false);
  assert.equal(await copyText('link'), true);
  t.mock.restoreAll();
  setup(false, true);
  assert.equal(await copyText('link'), true);
  t.mock.restoreAll();
  setup(false, false);
  assert.equal(await copyText('link'), false);
});

test('LOJ-30: a resposta atrasada não apaga os pedidos mais novos da tela', () => {
  const start = latestOnly();
  const isFirst = start();
  assert.equal(isFirst(), true);
  const isSecond = start();
  assert.deepEqual([isFirst(), isSecond()], [false, true]);
  assert.equal(latestOnly()()(), true, 'outra tela conta separado');
});
