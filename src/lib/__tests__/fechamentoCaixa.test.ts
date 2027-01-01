import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CloseRegisterForm } from '../../components/CloseRegisterForm.tsx';
import type { RegisterSession } from '../../types/domain.ts';
import type { OutboxTransactionRecord } from '../offlineDb.ts';
import { closingNote, findUnsentSales } from '../registerClosing.ts';

const sale = (id: string, registerSessionId: string, status: OutboxTransactionRecord['status'], paymentMethod = 'dinheiro', totalBrl = 50) =>
  ({ clientTransactionId: id, storeId: 'loja', status, totalBrl, itemsCount: 1, contingencyFiscalModel: 'none', createdAtIso: '2027-01-01T12:00:00.000Z', payload: { registerSessionId, paymentMethod } }) as OutboxTransactionRecord;

const session = { id: 'reg_a', expectedCashBrl: 350, totalSalesBrl: 250, salesCount: 3 } as RegisterSession;
const form = (unsentSales: OutboxTransactionRecord[]) =>
  renderToStaticMarkup(createElement(CloseRegisterForm, { session, unsentSales, isBusy: false, onClose: () => {} }));

test('CXR-14: o valor contado começa vazio, para a falta de dinheiro não passar só com um clique', () => {
  const field = form([]).match(/<input[^>]*type="text"[^>]*>/)?.[0] ?? '';
  assert.match(field, /value=""/);
  assert.match(field, /required/);
});

test('CXR-15: a venda que ainda entraria neste caixa é encontrada, e a de outro caixa aberto não', () => {
  const sales = [sale('deste', 'reg_a', 'pending'), sale('recusada', 'reg_a', 'error'), sale('sem_caixa', 'offline_local_session', 'pending'), sale('outro', 'reg_b', 'pending'), sale('enviada', 'reg_a', 'synced')];
  assert.deepEqual(findUnsentSales(sales, 'reg_a', ['reg_a', 'reg_b']).map((s) => s.clientTransactionId), ['deste', 'recusada', 'sem_caixa']);
});

test('CXR-16: com venda sem enviar, a tela avisa e só fecha com a confirmação de quem está no caixa', () => {
  const html = form([sale('a', 'reg_a', 'error'), sale('b', 'reg_a', 'pending', 'pix', 30)]);
  assert.match(html, /2 vendas deste caixa ainda não foram enviadas/);
  assert.match(html, /R\$\s50,00 em dinheiro/);
  assert.match(html, /<input[^>]*type="checkbox"[^>]*required/);
  assert.doesNotMatch(form([]), /checkbox/);
});

test('CXR-17: o fechamento com venda sem enviar fica escrito no caixa, mesmo com nome comprido', () => {
  const note = closingNote('N'.repeat(200), [sale('a', 'reg_a', 'error'), sale('b', 'reg_a', 'pending', 'pix', 30)]);
  assert.match(note.slice(0, 160), /^Fechado com 2 vendas não enviadas \(R\$\s50,00 em dinheiro\)\. /);
  assert.equal(closingNote('Ana', []), 'Conferência de fechamento por Ana');
});
