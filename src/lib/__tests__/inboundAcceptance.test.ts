import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInboundAcceptanceNotificationPayload } from '../fiscalAutomation.ts';

const KEY = '35261209876543000188550010000482191000482191';
const purchase = {
  storeId: 'store_abc',
  accessKey: KEY,
  nfeNumber: '48219',
  nfeSerie: '001',
  supplierName: 'Distribuidora AgroPet Brasil LTDA',
  totalBrl: 1250.75,
  itemsIntegratedCount: 3,
  batchesCreatedCount: 4,
  createdAtIso: '2026-12-24T12:00:00.000Z',
};

test('aviso do aceite automático: diz o que entrou e que a resposta à SEFAZ continua com a loja', () => {
  const notice = buildInboundAcceptanceNotificationPayload({ ...purchase, acceptanceMode: 'AUTO', newProductsCount: 2 });
  assert.equal(notice.type, 'inbound_nfe_auto_accepted');
  assert.deepEqual([notice.acceptanceMode, notice.read, notice.nfeAccessKey, notice.totalBrl], ['AUTO', false, KEY, 1250.75]);
  assert.equal(notice.title, 'Aceite automático e entrada no estoque: NF-e 48219');
  assert.equal(
    notice.message.replace(/\s/g, ' '),
    'NF-e 48219, série 001, de Distribuidora AgroPet Brasil LTDA, no valor de R$ 1.250,75, aceita automaticamente: entraram no estoque 3 itens, em 4 lotes. 2 produtos novos esperam o preço em Catálogo. Confirmar ou recusar a compra na SEFAZ continua com a loja.',
  );
});

test('aviso do aceite manual: diz quem lançou, inclusive quando a loja deixou os itens de fora', () => {
  const manual = { ...purchase, acceptanceMode: 'MANUAL' as const, acceptedByName: 'Ana Souza' };
  const one = buildInboundAcceptanceNotificationPayload({ ...manual, itemsIntegratedCount: 1, batchesCreatedCount: 1 });
  assert.equal(one.type, 'inbound_nfe_manual_accepted');
  assert.equal(one.title, 'Aceite manual e entrada no estoque: NF-e 48219');
  assert.match(one.message, /aceita por Ana Souza: entrou no estoque 1 item, em 1 lote\.$/);
  const none = buildInboundAcceptanceNotificationPayload({ ...manual, itemsIntegratedCount: 0, batchesCreatedCount: 0 });
  assert.match(none.message, /aceita por Ana Souza: a loja deixou todos os itens fora do estoque\.$/);
});

test('o mesmo aviso para a mesma nota, e outro para a nota de outro fornecedor com o mesmo fim de chave', () => {
  const idOf = (accessKey: string) => buildInboundAcceptanceNotificationPayload({ ...purchase, accessKey, acceptanceMode: 'AUTO' }).id;
  const sameEnding = `35261211222333000181${KEY.slice(20)}`;
  assert.equal(sameEnding.length, 44);
  assert.equal(idOf(KEY), idOf(KEY));
  assert.notEqual(idOf(KEY), idOf(sameEnding));
});

test('nomes e números enormes cabem nos limites do cadastro', () => {
  const notice = buildInboundAcceptanceNotificationPayload({
    ...purchase,
    nfeNumber: '9'.repeat(80),
    nfeSerie: '8'.repeat(40),
    supplierName: 'X'.repeat(300),
    acceptedByName: 'Y'.repeat(300),
    totalBrl: 999_999_999.99,
    itemsIntegratedCount: 990,
    batchesCreatedCount: 9_999,
    newProductsCount: 990,
    acceptanceMode: 'MANUAL',
  });
  assert.deepEqual([notice.nfeNumber.length, notice.nfeSerie.length, notice.supplierName.length], [30, 10, 120]);
  assert.ok(notice.title.length <= 160 && notice.message.length <= 500 && notice.id.length <= 128, `${notice.title.length} ${notice.message.length}`);
});
