import assert from 'node:assert/strict';
import test from 'node:test';
import { AppOperationalError } from '../errorHandling.ts';
import {
  buildOutboxSyncPayload,
  discardRefusedSale,
  enqueueOfflineTransaction,
  listOfflineOutbox,
  mayHaveBeenRecorded,
  updateOfflineOutboxRecord,
  wasSaleRefused,
  type OutboxTransactionRecord,
} from '../offlineDb.ts';
import { lineTotalBrl, parseBrlInput, sortNewestOrders } from '../utils.ts';
import type { PdvSalePayload, StoreOrder } from '../../types/domain.ts';

test('o item a granel tem o mesmo valor no carrinho, na venda gravada e na nota', () => {
  // Meio centavo exato: a conta com vírgula flutuante dava 5,08 na venda e 5,09 na nota.
  assert.equal(lineTotalBrl(1.13, 4.5), 5.09);
  assert.equal(lineTotalBrl(0.69, 4.5), 3.11);
  assert.equal(lineTotalBrl(0.335, 10.1), 3.38);
  assert.equal(lineTotalBrl(3, 19.9), 59.7);
});

test('parseBrlInput entende o formato brasileiro e recusa texto inválido', () => {
  const cases: Array<[string, number | null]> = [
    ['1.250,00', 1250],
    ['R$ 1.250,5', 1250.5],
    ['12.50', 12.5],
    ['12,5', 12.5],
    ['1.250', 1250],
    ['0', 0],
    ['', null],
    ['abc', null],
    ['-10', null],
    ['1,2,3', null],
    ['10,075', 10.08],
    ['10.075', 10075],
    ['0,999', 1],
    ['0.500', 0.5],
    ['1,250.00', null],
    ['12.3,45', null],
    ['1.2.3', null],
    ['1250,', null],
  ];
  for (const [raw, expected] of cases) assert.equal(parseBrlInput(raw), expected, raw);
});

test('venda offline entra no caixa aberto e leva a nota escolhida pelo operador', () => {
  const payload: PdvSalePayload = {
    clientTransactionId: 'pdv_offline_01',
    storeId: 'loja_01',
    registerSessionId: 'offline_local_session',
    paymentMethod: 'dinheiro',
    issueFiscalDoc: 'none',
    items: [{ variantId: 'v1', qty: 1 }],
  };
  const record = { payload, contingencyFiscalModel: '65' as const, createdAtIso: '2026-12-20T13:00:00.000Z' };
  const sent = buildOutboxSyncPayload(record, ['reg_b'], 'reg_b');
  assert.equal(sent?.registerSessionId, 'reg_b');
  assert.equal(sent?.issueFiscalDoc, '65');
  assert.equal(sent?.createdOfflineAt, record.createdAtIso, 'conexão que caiu no meio do envio também é venda sem internet');
  assert.equal(sent?.clientTransactionId, payload.clientTransactionId);

  const sameShift = { ...record, payload: { ...payload, registerSessionId: 'reg_a' } };
  assert.equal(buildOutboxSyncPayload(sameShift, ['reg_a', 'reg_b'], 'reg_b')?.registerSessionId, 'reg_a');
  assert.equal(buildOutboxSyncPayload(record, [], undefined), null);
});

test('só a recusa do sistema prova que a venda não entrou; sem resposta, ela continua na fila', () => {
  const answer = (statusCode?: number, code?: string) => new AppOperationalError({ message: '', userMessage: '', category: 'unknown', correlationId: 'c', statusCode, code });
  for (const refused of [answer(400), answer(409, 'REGISTER_CLOSED'), answer(422), answer(403, 'FEATURE_NOT_INCLUDED'), answer(403, 'SUBSCRIPTION_INACTIVE')]) assert.equal(wasSaleRefused(refused), true, `${refused.statusCode}`);
  for (const uncertain of [answer(), answer(401), answer(403, 'FORBIDDEN'), answer(408), answer(429), answer(500), answer(503), new TypeError('Failed to fetch')]) assert.equal(wasSaleRefused(uncertain), false);
  assert.deepEqual([answer(), answer(500), answer(504), new TypeError('Failed to fetch'), answer(401), answer(422)].map(mayHaveBeenRecorded), [true, true, true, true, false, false]);
});

test('venda apagada da lista não é enviada, e venda sem resposta não pode ser apagada', async () => {
  const record: OutboxTransactionRecord = {
    clientTransactionId: 'pdv_fila_01', storeId: 'loja_fila', totalBrl: 10, itemsCount: 1, contingencyFiscalModel: 'none', status: 'syncing', createdAtIso: '2026-12-20T13:00:00.000Z',
    payload: { clientTransactionId: 'pdv_fila_01', storeId: 'loja_fila', registerSessionId: 'reg', paymentMethod: 'dinheiro', issueFiscalDoc: 'none', items: [{ variantId: 'v1', qty: 1 }] },
  };
  await enqueueOfflineTransaction(record);
  await discardRefusedSale(record.clientTransactionId);
  assert.equal((await listOfflineOutbox('loja_fila')).length, 1, 'em envio, ela fica');
  assert.equal(await updateOfflineOutboxRecord(record.clientTransactionId, { status: 'error' }), true);
  await discardRefusedSale(record.clientTransactionId);
  assert.deepEqual(await listOfflineOutbox('loja_fila'), []);
  assert.equal(await updateOfflineOutboxRecord(record.clientTransactionId, { status: 'syncing' }), false, 'quem envia fica sabendo que ela saiu da lista');
});

test('no mesmo dia, os pedidos aparecem pela hora em que entraram, e não pelo fim do número, que é sorteado', () => {
  const order = (orderNumber: string, orderDate: string, ms?: number) =>
    ({ orderNumber, orderDate, createdAt: ms === undefined ? undefined : { toMillis: () => ms } }) as unknown as StoreOrder;
  const mixed = [order('PDV-Z', '2026-12-29', 1), order('PDV-A', '2026-12-29', 3), order('PDV-M', '2026-12-29', 2), order('PDV-Y', '2026-12-28'), order('PDV-B', '2026-12-30', 0)];
  assert.deepEqual(sortNewestOrders(mixed).map((o) => o.orderNumber), ['PDV-B', 'PDV-A', 'PDV-M', 'PDV-Z', 'PDV-Y']);
});
