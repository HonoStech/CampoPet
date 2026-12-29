import assert from 'node:assert/strict';
import test from 'node:test';
import { buildOutboxSyncPayload } from '../offlineDb.ts';
import { parseBrlInput } from '../utils.ts';
import type { PdvSalePayload } from '../../types/domain.ts';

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
