import assert from 'node:assert/strict';
import test from 'node:test';
import type { Customer, FinancialEntry, ProductVariant, StoreOrder } from '../../types/domain.ts';
import { enqueueOfflineTransaction, listOfflineOutbox, updateOfflineOutboxRecord, clearSyncedOutbox, type OutboxTransactionRecord } from '../offlineDb.ts';
import { findArrivedOrders } from '../orderWindow.ts';
import { cartTotals, repriceCart } from '../pdvCart.ts';
import { findRepurchaseCandidates } from '../repurchase.ts';

test('CXR-01: o total do cupom arredonda cada item, como o servidor grava', () => {
  const lines = [{ qty: 0.335, unitPrice: 10.1 }, { qty: 0.335, unitPrice: 10.1 }];
  assert.deepEqual(cartTotals(lines, 0), { subtotalBrl: 6.76, discountBrl: 0, totalBrl: 6.76 });
  assert.deepEqual(cartTotals([{ qty: 1, unitPrice: 100 }], 50), { subtotalBrl: 100, discountBrl: 30, totalBrl: 70 }, 'desconto vai até 30%');
});

test('CXR-02: o preço novo entra só no item que mudou, e a quantidade fica', () => {
  const line = (id: string, qty: number) => ({ variant: { id, salePrice: 50 } as ProductVariant, qty, unitPrice: 50 });
  const cart = repriceCart([line('a', 2), line('b', 3)], [{ variantId: 'a', salePrice: 55 }]);
  assert.deepEqual(cart.map((l) => [l.qty, l.unitPrice, l.variant.salePrice]), [[2, 55, 55], [3, 50, 50]]);
});

test('CXR-03: só o pedido que chegou agora abre aviso; o antigo trazido por "Carregar mais" não', () => {
  const list = ['novo', 'c', 'b', 'antigo_1', 'antigo_2'].map((id) => ({ id }) as StoreOrder);
  assert.deepEqual(findArrivedOrders(list, new Set(['c', 'b'])).map((o) => o.id), ['novo']);
  assert.deepEqual(findArrivedOrders(list.slice(0, 1), new Set()).map((o) => o.id), ['novo'], 'primeiro pedido da loja');
});

test('CXR-04: quem nunca comprou não aparece com 30 dias inventados', () => {
  const customer = (id: string, lastPurchaseAt: string) => ({ id, name: id, whatsapp: '0', lastPurchaseAt }) as Customer;
  const entries = [{ customerId: 'deve', status: 'pendente', amountBrl: 40 } as FinancialEntry];
  const found = findRepurchaseCandidates([customer('nunca', ''), customer('deve', ''), customer('sumido', '2026-12-01'), customer('recente', '2026-12-30')], entries, '2026-12-31');
  assert.deepEqual(found.map((c) => [c.customer.id, c.daysSince, c.openDebt]), [['sumido', 30, 0], ['deve', null, 40]]);
});

/** Banco do navegador que abre e lê, mas não grava por falta de espaço: a gravação só é cancelada. */
function fullDisk() {
  const later = (target: Record<string, unknown>, event: string) => {
    setTimeout(() => (target[event] as (() => void) | undefined)?.());
    return target;
  };
  const db = {
    close() {},
    transaction(_store: string, mode: string) {
      const tx = later({ error: new Error('QuotaExceededError') }, mode === 'readwrite' ? 'onabort' : 'oncomplete');
      const store = {
        put() {},
        delete() {},
        get: () => later({ result: undefined }, 'onsuccess'),
        index: () => ({ getAll: () => later({ result: [] }, 'onsuccess') }),
      };
      return Object.assign(tx, { objectStore: () => store });
    },
  };
  return { open: () => later({ result: db }, 'onsuccess') };
}

test('CXR-05: sem espaço no aparelho, a venda não é dada como guardada, continua na lista e pode ser enviada', { timeout: 5000 }, async (t) => {
  const scope = globalThis as { indexedDB?: unknown };
  scope.indexedDB = fullDisk();
  t.after(() => delete scope.indexedDB);
  const id = 'pdv_sem_espaco';
  const record = { clientTransactionId: id, storeId: 'loja_cheia', status: 'pending', createdAtIso: '2026-12-31T12:00:00.000Z' } as OutboxTransactionRecord;

  assert.equal(await enqueueOfflineTransaction(record), false);
  assert.deepEqual((await listOfflineOutbox('loja_cheia')).map((r) => r.clientTransactionId), [id]);
  assert.equal(await updateOfflineOutboxRecord(id, { status: 'syncing' }), true, 'quem envia sabe que ela ainda está na lista');
  await updateOfflineOutboxRecord(id, { status: 'synced' });
  await clearSyncedOutbox('loja_cheia');
  assert.deepEqual(await listOfflineOutbox('loja_cheia'), []);
});
