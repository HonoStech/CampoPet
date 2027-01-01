import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProductBatch, ProductVariant } from '../../types/domain.ts';
import { refreshProblem } from '../afterSave.ts';
import { anonymizedCustomer, anonymizeWarning, eraseAll, MAX_BATCH_DELETES, withoutErased } from '../customerPrivacy.ts';
import { messageOrDenied } from '../errorHandling.ts';
import { bagOpeningProblem } from '../fefoEngine.ts';
import { expiredStockCostBrl, isCountable, nextPackagingCodes } from '../packaging.ts';
import { PUBLIC_DEMO_VARIANTS } from '../publicDemoFixtures.ts';
import { packageWeightKg } from '../purchaseItem.ts';
import { parseScaleBarcodeEan13, sampleScaleLabel } from '../scaleBarcode.ts';

const TODAY = '2026-12-31';
const variant = (id: string, data: Partial<ProductVariant> = {}) =>
  ({ id, productId: 'p1', productName: id, label: id, sku: id, barcode: '', isBulk: true, active: true, salePrice: 10, costPrice: 5, stockQty: 10, packWeightKg: 25, ...data }) as ProductVariant;
const lot = (id: string, quantity: number, expiresAt: string, data: Partial<ProductBatch> = {}) =>
  ({ id, variantId: 'saco', batchCode: id.toUpperCase(), quantity, expiresAt, costPrice: 10, status: 'ativo', ...data }) as ProductBatch;
const read = (code: string, variants: ProductVariant[]) => {
  const parsed = parseScaleBarcodeEan13(code, variants);
  return parsed && [parsed.matchedVariant?.id, parsed.weightKg, parsed.isAmbiguous];
};

test('etiqueta de balança: vale o produto do código, e não o primeiro da lista', () => {
  assert.deepEqual(read('2001050012507', [variant('RAC-10'), variant('RAC-105')]), ['RAC-105', 1.25, false]);
  assert.deepEqual(read('2001020012507', [variant('A', { barcode: '2001010000000' }), variant('B', { barcode: '2001020000000' })]), ['B', 1.25, false]);
  assert.deepEqual(read('2001050012507', [variant('RAC-10')]), [undefined, 1.25, false], 'código que a loja não cadastrou não vira outro produto');
  assert.deepEqual(read('2001000012507', [variant('RAC-10')]), ['RAC-10', 1.25, false], 'balança com código de 4 dígitos');
});

test('etiqueta de balança: só granel à venda, e na dúvida não escolhe', () => {
  assert.deepEqual(read('2001200012507', [variant('RACAO-12', { isBulk: false }), variant('GR-120', { active: false }), variant('X-120')]), ['X-120', 1.25, false]);
  assert.deepEqual(read('2001000012507', [variant('RAC-10'), variant('RAC-100')]), [undefined, 1.25, true]);
  // O código de barras do cadastro desfaz a dúvida.
  assert.deepEqual(read('2001000012507', [variant('RAC-10'), variant('RAC-100', { barcode: '2001000000000' })]), ['RAC-100', 1.25, false]);
  assert.deepEqual(read('2001050000000', [variant('RAC-105')]), ['RAC-105', 0, false], 'peso zero não vira 100 g');
});

test('código interno que começa com 2, de produto por unidade, não é etiqueta de balança', () => {
  assert.equal(read('2000010000015', [variant('GRANEL-1'), variant('BRINQ', { isBulk: false, barcode: '2000010000015' })]), null);
});

test('abrir saco: sem peso, vencido ou sem dizer o lote é recusado', () => {
  const problem = (stockQty: number, packWeightKg: number, lots: ProductBatch[], bags = 1, lotId = '') => bagOpeningProblem({ stockQty, packWeightKg, label: 'Saco' }, lots, lotId, bags, TODAY);
  assert.match(problem(10, 0, []), /peso/);
  assert.match(problem(1, 25, []  , 2), /insuficiente/);
  assert.match(problem(1, 25, [lot('velho', 1, '2026-12-30')]), /dentro da validade/);
  assert.match(problem(1, 25, [lot('velho', 1, '2026-12-30')], 1, 'velho'), /vencido/);
  assert.match(problem(5, 25, [lot('velho', 1, '2026-12-30'), lot('novo', 2, '2027-12-30')]), /Escolha o lote/);
  assert.match(problem(5, 25, [lot('novo', 2, '2027-12-30')], 3, 'novo'), /apenas 2/);
  assert.equal(problem(5, 25, [lot('novo', 2, '2027-12-30')], 2, 'novo'), '');
  assert.equal(problem(5, 25, [lot('velho', 1, '2026-12-30')], 4), '', 'o saldo fora de lote pode ser aberto');
  assert.match(problem(5, 25, [lot('velho', 1, '2026-12-30')], 5), /Só há 4/);
  assert.equal(problem(5, 25, []), '');
});

test('peso da embalagem que entra pela nota', () => {
  const item = (name: string, unit = 'SC') => ({ name, unit });
  assert.equal(packageWeightKg(item('Milho saco 22,5 kg'), 1), 22.5);
  assert.equal(packageWeightKg(item('Alpiste', 'KG'), 1 / 15), 15);
  assert.equal(packageWeightKg(item('Fardo racao 30KG', 'FD'), 6), 0, 'o peso pode ser do fardo');
  assert.equal(packageWeightKg(item('Antipulgas caes 10 a 20kg', 'UN'), 1), 0);
  assert.equal(packageWeightKg(item('Coleira caes ate 15 kg', 'UN'), 1), 0);
  assert.equal(packageWeightKg(item('Coleira', 'UN'), 1), 0);
});

test('embalagem nova: SKU livre, e o código de barras do produto só vai na primeira', () => {
  const product = { sku: 'RAC', gtin: '7891234567895' };
  assert.deepEqual(nextPackagingCodes(product, []), { sku: 'RAC-V1', barcode: '7891234567895' });
  assert.deepEqual(nextPackagingCodes(product, [variant('RAC-V1'), variant('rac-v3')]), { sku: 'RAC-V4', barcode: '' });
});

test('contagem de estoque: grama no granel e número inteiro na unidade', () => {
  assert.deepEqual([isCountable(true, 12.345), isCountable(false, 12), isCountable(false, 0.5), isCountable(true, -1)], [true, true, false, false]);
});

test('perda por vencimento conta só o que ainda está na loja', () => {
  const lots = [lot('velho', 8, '2026-12-30'), lot('hoje', 1, TODAY), lot('solto', 5, '2026-01-01', { variantId: 'apagado' })];
  assert.equal(expiredStockCostBrl([variant('saco', { stockQty: 2 })], lots.slice(0, 1), TODAY), 20);
  assert.equal(expiredStockCostBrl([variant('saco', { stockQty: 9 })], lots, TODAY), 80);
});

test('anonimizar limpa todo dado que identifica a pessoa e avisa do fiado', () => {
  const cleared = anonymizedCustomer('cust_abcd') as Record<string, unknown>;
  for (const field of ['document', 'stateRegistration', 'email', 'cep', 'street', 'number', 'complement', 'neighborhood', 'city', 'state', 'ruralReference', 'consentDate']) assert.equal(cleared[field], '', field);
  assert.deepEqual([cleared.anonymized, cleared.marketingConsent, cleared.name], [true, false, 'Cliente Anonimizado abcd']);
  assert.equal('creditBalance' in cleared, false, 'a dívida fica');
  assert.match(anonymizeWarning({ name: 'Ana', creditBalance: 80 }), /fiado em aberto.*80,00/);
  assert.doesNotMatch(anonymizeWarning({ name: 'Ana', creditBalance: 0 }), /fiado/);
});

test('a lista que não atualiza depois de salvar não vira erro do salvamento', async () => {
  assert.equal(await refreshProblem(async () => undefined), '');
  assert.match(await refreshProblem(async () => Promise.reject(new Error('x'))), /^ A tela não atualizou:/);
});

test('o botão que testa a etiqueta na demonstração acha um produto a granel dela', () => {
  assert.deepEqual(read(sampleScaleLabel(PUBLIC_DEMO_VARIANTS) ?? '', PUBLIC_DEMO_VARIANTS), ['var_racao_granel', 2.5, false]);
  assert.equal(sampleScaleLabel([variant('SEM-CODIGO')]), null);
});

test('EST-04: a falha ao salvar a validade só fala em permissão quando é isso mesmo', () => {
  const denied = 'Só o dono da loja pode alterá-la.';
  assert.equal(messageOrDenied({ code: 'permission-denied' }, denied), denied);
  assert.match(messageOrDenied(new Error('Failed to fetch'), denied), /conexão/);
});

test('EST-05: apagar os dados de um cliente sai em partes e leva o que foi cadastrado no meio do caminho', async () => {
  const stored = Array.from({ length: 1001 }, (_, i) => ({ id: `a${i}` }));
  const sizes: number[] = [];
  await eraseAll(async () => stored.slice(0, MAX_BATCH_DELETES), async (part) => {
    sizes.push(part.length);
    stored.splice(0, part.length);
    if (sizes.length === 3) stored.push({ id: 'novo' });
  });
  assert.deepEqual([sizes, stored], [[400, 400, 201, 1], []]);
});

test('EST-07: o cadastro é anonimizado junto com a última parte, para uma falha não deixar o cliente só com o nome', async () => {
  const eraseWith = async (count: number, failAt = 0) => {
    const stored = Array.from({ length: count }, (_, i) => ({ id: `a${i}` }));
    const customer = { isAnonymized: false };
    let batches = 0;
    const run = eraseAll(async () => stored.slice(0, MAX_BATCH_DELETES), async (part, isLast) => {
      batches += 1;
      if (batches === failAt) throw new Error('sem conexão');
      stored.splice(0, part.length);
      if (isLast) customer.isAnonymized = true;
    });
    await (failAt ? assert.rejects(run) : run);
    return [stored.length, customer.isAnonymized, batches];
  };
  assert.deepEqual(await eraseWith(3, 1), [3, false, 1], 'falhou: nada saiu, nem o cadastro nem os animais');
  assert.deepEqual(await eraseWith(3), [0, true, 1], 'cadastro comum: tudo de uma vez');
  assert.deepEqual(await eraseWith(0), [0, true, 1], 'sem animais, o cadastro também é anonimizado');
  assert.deepEqual(await eraseWith(MAX_BATCH_DELETES), [0, true, 2]);
});

test('EST-06: se a exclusão parar no meio, a tela não mostra mais o que já foi apagado', async () => {
  const stored = Array.from({ length: 500 }, (_, i) => ({ id: `a${i}` }));
  let shown = [...stored];
  await assert.rejects(eraseAll(async () => stored.slice(0, MAX_BATCH_DELETES), async (part) => {
    if (part.length < MAX_BATCH_DELETES) throw new Error('sem conexão');
    stored.splice(0, part.length);
    shown = withoutErased(shown, part);
  }));
  assert.deepEqual(shown, stored);
  assert.equal(shown.length, 100);
});
