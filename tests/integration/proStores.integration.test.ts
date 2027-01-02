/** Filiais: a loja nova já consegue cadastrar, o produto vai junto com o saldo e a conferência usa as regras da nota. */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import type { ProductBatch, ProductVariant, TaxAudit, TaxSetup } from '../../src/types/domain.ts';
import { INITIAL_CATEGORIES } from '../../src/lib/initialCategories.ts';
import { suggestTaxSetup } from '../../src/lib/itemTaxes.ts';
import { stockCostBrl } from '../../src/lib/stockCost.ts';
import { invalidateOrganizationEntitlementCache } from '../../server/entitlementGuard.ts';
import { startFiscalIntegrationHarness, SYNTHETIC_ORG_1, SYNTHETIC_STORE_1, SYNTHETIC_STORE_1_CNPJ, SYNTHETIC_TOKENS, type FiscalIntegrationHarness } from './harness.ts';

type Json = Record<string, unknown>;
type Role = keyof typeof SYNTHETIC_TOKENS;

const SOURCE = `stores/${SYNTHETIC_STORE_1}`;
let h: FiscalIntegrationHarness;
let branch = '';

before(async () => {
  h = await startFiscalIntegrationHarness();
});
after(() => h.close());
beforeEach(async () => {
  await h.resetAndSeed();
  branch = await openBranch('3550308');
});

const read = (path: string) => h.db.dumpDoc(path) as Json | undefined;
const list = (path: string) => h.db.listEntries(path, false).map((e) => ({ id: e.path.split('/').pop()!, ...(e.data as Json) }) as Json);
const call = (method: string, path: string, body?: Json, role: Role = 'adminS1') => h.request(method, path, { token: SYNTHETIC_TOKENS[role], body });

async function openBranch(cityCode: string): Promise<string> {
  const res = await call('POST', '/api/pro/stores', { sourceStoreId: SYNTHETIC_STORE_1, name: 'Filial', cityCode });
  assert.equal(res.status, 201, res.text);
  return (res.json?.store as { id: string }).id;
}
async function addProduct(id: string, data: Json = {}, variant: Json = {}, store = SOURCE) {
  await h.db.doc(`${store}/products/prd_${id}`).set({ name: `Produto ${id}`, ncm: '42010090', active: true, supplier: '', categoryId: 'cat_acessorios', ...data });
  await h.db.doc(`${store}/productVariants/${id}`).set({
    productId: `prd_${id}`, productName: `Produto ${id}`, label: 'UN', sku: id, barcode: '', isBulk: false, costPrice: 10, salePrice: 20, marginPercent: 50, stockQty: 10, reservedQty: 0, active: true, ...variant,
  });
}
const transfer = (variantId: string, quantity: unknown, role?: Role) =>
  call('POST', '/api/pro/stock-transfer', { sourceStoreId: SYNTHETIC_STORE_1, targetStoreId: branch, variantId, quantity }, role);
const stockOf = (store: string, variantId: string) => read(`${store}/productVariants/${variantId}`)?.stockQty;

test('PRO-01: a filial nasce com as categorias da loja que a criou, ou com as iniciais', async () => {
  const idsOf = (store: string) => list(`stores/${store}/catalogCategories`).map((c) => c.id).sort();
  assert.deepEqual(idsOf(branch), INITIAL_CATEGORIES.map((c) => c.id).sort());
  await h.db.doc(`${SOURCE}/catalogCategories/cat_selaria`).set({ name: 'Selaria', slug: 'selaria', subdivisionLabel: 'Espécie', subdivisions: [], productTypes: [], sortOrder: 1, active: true });
  const second = await openBranch('3550308');
  assert.deepEqual(idsOf(second), ['cat_selaria']);
  assert.equal(read(`stores/${second}/catalogCategories/cat_selaria`)?.name, 'Selaria');
});

test('PRO-02: a transferência leva o cadastro na primeira vez, e o saldo muda nas duas lojas', async () => {
  const taxes = { taxByTable: true, stPaid: true, stPaidFrom: 'NF-e 1', taxChoice: { ncm: '42010090', group: 'geral' } };
  await addProduct('guia', taxes);
  assert.equal((await transfer('guia', 4)).status, 201);
  const there = `stores/${branch}`;
  assert.deepEqual([stockOf(SOURCE, 'guia'), stockOf(there, 'guia')], [6, 4]);
  const { name, taxByTable, stPaid, taxChoice } = read(`${there}/products/prd_guia`) as Json;
  assert.deepEqual({ name, taxByTable, stPaid, taxChoice }, { name: 'Produto guia', taxByTable: true, stPaid: true, taxChoice: taxes.taxChoice }, 'no mesmo estado, o imposto é o mesmo');

  await h.db.doc(`${there}/products/prd_guia`).update({ name: 'Nome da filial' });
  assert.equal((await transfer('guia', 1)).status, 201);
  assert.deepEqual([stockOf(SOURCE, 'guia'), stockOf(there, 'guia'), read(`${there}/products/prd_guia`)?.name], [5, 5, 'Nome da filial']);
  const [moved] = list(`${there}/stockMovements`).filter((m) => m.previousQty === 4);
  assert.deepEqual([moved.movementType, moved.quantityDelta, moved.newQty], ['transferencia_entrada', 1, 5]);
});

test('PRO-03: em outro estado, o ajuste de imposto e o ICMS-ST já pago não vão com o produto', async () => {
  branch = await openBranch('4106902');
  await addProduct('guia', { taxByTable: true, stPaid: true, stPaidFrom: 'NF-e 1', taxChoice: { ncm: '42010090', group: 'geral' } });
  assert.equal((await transfer('guia', 1)).status, 201);
  const copy = read(`stores/${branch}/products/prd_guia`) as Json;
  assert.deepEqual([copy.taxByTable, 'stPaid' in copy, 'stPaidFrom' in copy, 'taxChoice' in copy], [true, false, false, false]);
});

test('PRO-04: produto que a filial já cadastrou com o mesmo código de barras recebe o saldo, sem duplicar', async () => {
  const there = `stores/${branch}`;
  await addProduct('racao', {}, { barcode: '7891234567895' });
  await addProduct('racao_filial', {}, { barcode: '7891234567895', stockQty: 3 }, there);
  assert.equal((await transfer('racao', 2)).status, 201);
  assert.deepEqual([stockOf(SOURCE, 'racao'), stockOf(there, 'racao_filial'), stockOf(there, 'racao')], [8, 5, undefined]);
  assert.equal(list(`${there}/products`).length, 1);
});

test('PRO-05: saldo insuficiente, fração de unidade, quantidade inválida e loja suspensa são recusados sem mexer no estoque', async () => {
  await addProduct('guia', {}, { reservedQty: 3 });
  await addProduct('granel', {}, { isBulk: true });
  const refusals: Array<[string, unknown, number, string]> = [
    ['guia', 8, 409, 'INSUFFICIENT_STOCK'],
    ['guia', 1.5, 400, 'INVALID_QUANTITY'],
    ['guia', 'abc', 400, 'INVALID_TRANSFER_INPUT'],
    ['guia', -1, 400, 'INVALID_TRANSFER_INPUT'],
    ['nao_existe', 1, 404, 'VARIANT_NOT_FOUND'],
  ];
  for (const [variantId, quantity, status, error] of refusals) {
    const res = await transfer(variantId, quantity);
    assert.deepEqual([res.status, res.json?.error], [status, error], `${variantId} ${String(quantity)}`);
  }
  assert.equal((await transfer('guia', 1, 'cashierS1')).status, 403);
  assert.equal((await transfer('granel', 1.5)).status, 201);
  await h.db.doc(`stores/${branch}`).update({ status: 'suspended' });
  assert.equal((await transfer('guia', 1)).json?.error, 'TARGET_STORE_SUSPENDED');
  assert.deepEqual([stockOf(SOURCE, 'guia'), stockOf(SOURCE, 'granel')], [10, 8.5]);
});

test('PRO-07: a transferência leva o lote que vence antes, com validade e custo, e deixa o vencido para trás', async () => {
  const there = `stores/${branch}`;
  const barcode = '7891234567895';
  await addProduct('racao', {}, { barcode, costPrice: 100, stockQty: 20 });
  await addProduct('racao_filial', {}, { barcode, costPrice: 80, stockQty: 10 }, there);
  const lot = (id: string, quantity: number, expiresAt: string, costPrice: number) =>
    h.db.doc(`${SOURCE}/batches/${id}`).set({
      variantId: 'racao', productId: 'prd_racao', productName: 'Produto racao', variantLabel: 'UN', batchCode: id.toUpperCase(), expiresAt, quantity, initialQty: quantity, costPrice, supplierName: 'Atacado', nfeNumber: '7', status: 'ativo',
    });
  await lot('vencido', 4, '2020-01-31', 60);
  await lot('longe', 6, '2031-01-31', 110);
  await lot('perto', 5, '2030-01-31', 90);

  const res = await transfer('racao', 13);
  assert.equal(res.status, 201, res.text);
  assert.deepEqual([stockOf(SOURCE, 'racao'), stockOf(there, 'racao_filial'), read(`${there}/productVariants/racao_filial`)?.costPrice], [7, 23, 80]);
  assert.deepEqual(['vencido', 'longe', 'perto'].map((id) => [read(`${SOURCE}/batches/${id}`)?.quantity, read(`${SOURCE}/batches/${id}`)?.status]), [[4, 'ativo'], [0, 'esgotado'], [0, 'esgotado']]);
  assert.deepEqual(
    list(`${there}/batches`).map((b) => [b.batchCode, b.quantity, b.costPrice, b.expiresAt, b.supplierName, b.variantId]).sort(),
    [
      ['LONGE', 6, 110, '2031-01-31', 'Atacado', 'racao_filial'],
      ['PERTO', 5, 90, '2030-01-31', 'Atacado', 'racao_filial'],
      ['TRANSFERENCIA', 2, 100, '9999-12-31', '', 'racao_filial'],
    ],
  );
  const received = list(`${there}/stockMovements`).filter((m) => m.movementType === 'transferencia_entrada');
  assert.deepEqual(received.map((m) => [m.previousQty, m.newQty]).sort(), [[10, 15], [15, 21], [21, 23]]);

  const refused = await transfer('racao', 5);
  assert.deepEqual([refused.status, refused.json?.error], [409, 'EXPIRED_STOCK']);
  assert.match(String(refused.json?.message), /lote vencido.*transferir 3\./);
  assert.equal((await transfer('racao', 3)).status, 201);
});

test('PRO-06: a conferência passa por todo o catálogo com as listas da lei', async () => {
  for (const id of ['prod_racao_01', 'prod_entrada_cfop', 'prod_sem_ncm']) await h.db.doc(`${SOURCE}/products/${id}`).delete();
  for (let i = 0; i < 150; i += 1) await addProduct(`ok${i}`, { cfop: '5102', csosn: '102' });
  await addProduct('racao', { ncm: '23091000', csosn: '102', monofasicoPisCofins: true });
  await addProduct('remedio', { ncm: '30049099', csosn: '102' });
  await addProduct('xampu', { ncm: '33051000', csosn: '500', cest: '', monofasicoPisCofins: true });
  await addProduct('vacina', { ncm: '30024200', csosn: '102', monofasicoPisCofins: true });
  await addProduct('sem_ncm', { ncm: '' });
  await addProduct('tabela', { taxByTable: true });
  const audit = async (role?: Role) => {
    const res = await call('GET', `/api/pro/tax-audit?storeId=${SYNTHETIC_STORE_1}`, undefined, role);
    assert.equal(res.status, 200, res.text);
    return res.json as unknown as TaxAudit;
  };
  const found = await audit('managerS1');
  assert.deepEqual([found.auditedProductsCount, found.monofasicoCount], [156, 3]);
  assert.deepEqual(
    found.findings.map((f) => [f.productName, f.severity]),
    [['Produto racao', 'alerta'], ['Produto sem_ncm', 'alerta'], ['Produto vacina', 'alerta'], ['Produto xampu', 'alerta'], ['Produto xampu', 'alerta'], ['Produto remedio', 'info']],
  );
  assert.match(found.findings[0].finding, /não está na lista/);
  assert.match(found.findings[2].finding, /não está na lista/);
  assert.match(found.findings[3].finding, /CEST/);
  assert.match(found.findings[4].finding, /não vale para higiene de animal/);
  assert.match(found.problem, /tabela/i, 'há produto que depende da tabela, e a loja ainda não a confirmou');

  const setup: TaxSetup = { ...suggestTaxSetup(), version: 1, cnpj: SYNTHETIC_STORE_1_CNPJ, uf: 'SP', regime: 'simples_nacional', confirmedAt: '2026-12-01T00:00:00.000Z', confirmedByName: 'Maria', reviewBy: '2027-06-01', hash: 'h' };
  await h.db.doc(`${SOURCE}/settings/fiscal`).set({ taxSetup: setup }, { merge: true });
  assert.equal((await audit()).problem, '');
  assert.equal((await call('GET', `/api/pro/tax-audit?storeId=${SYNTHETIC_STORE_1}`, undefined, 'cashierS1')).status, 403);
});

test('PRO-08: dois pedidos juntos não passam do limite de lojas nem de caixas do plano', async () => {
  const company = `organizations/${SYNTHETIC_ORG_1}`;
  await h.db.doc(`${company}/usageMeters/current`).update({ activeStoresCount: 9 });
  invalidateOrganizationEntitlementCache();
  const openStore = () => call('POST', '/api/pro/stores', { sourceStoreId: SYNTHETIC_STORE_1, name: 'Filial', cityCode: '3550308' });
  assert.deepEqual((await Promise.all([openStore(), openStore()])).map((r) => r.status).sort(), [201, 403]);

  await h.db.doc(`${company}/subscriptions/current`).update({ planId: 'starter', effectivePlanId: 'starter' });
  await h.db.doc(`${company}/usageMeters/current`).update({ activeRegistersCount: 0 });
  invalidateOrganizationEntitlementCache();
  const openRegister = () => call('POST', '/api/registers/open', { storeId: SYNTHETIC_STORE_1, registerName: 'Caixa', openingFloatBrl: 0 });
  assert.deepEqual((await Promise.all([openRegister(), openRegister()])).map((r) => r.status).sort(), [201, 403]);
});

test('PRO-09: o cadastro da filial não guarda campo que as regras do banco recusam', async () => {
  assert.equal('id' in (read(`stores/${branch}`) as Json), false);
});

test('PRO-10: corpo quebrado ou grande demais volta com aviso que a tela consegue ler', async () => {
  const send = (body: string) => fetch(`${h.baseUrl}/api/orders`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  const broken = await send('{"a":');
  assert.deepEqual([broken.status, ((await broken.json()) as Json).error], [400, 'INVALID_BODY']);
  const large = await send(JSON.stringify({ a: 'x'.repeat(4_500_000) }));
  assert.deepEqual([large.status, ((await large.json()) as Json).error], [413, 'BODY_TOO_LARGE']);
});

test('PRO-11: a filial abre o próprio caixa e vende o que recebeu, sem tocar no saldo da matriz', async () => {
  await addProduct('guia');
  assert.equal((await transfer('guia', 4)).status, 201);
  const opened = await call('POST', '/api/registers/open', { storeId: branch, registerName: 'Caixa da filial', openingFloatBrl: 50 });
  assert.equal(opened.status, 201, opened.text);
  const sale = { storeId: branch, clientTransactionId: 'venda-na-filial-0001', paymentMethod: 'dinheiro', items: [{ variantId: 'guia', qty: 1 }] };
  const sold = await call('POST', '/api/pdv/sync-sale', { ...sale, registerSessionId: (opened.json?.session as Json)?.id });
  assert.equal(sold.status, 201, sold.text);
  assert.deepEqual([stockOf(SOURCE, 'guia'), stockOf(`stores/${branch}`, 'guia')], [6, 3]);
  assert.deepEqual([list(`stores/${branch}/orders`).length, list(`${SOURCE}/orders`).length], [1, 0]);
});

test('PRO-12: com pedidos do catálogo fora dos lotes, a transferência acerta os lotes e não muda quanto vale o estoque da empresa', async () => {
  const there = `stores/${branch}`;
  const lot = (id: string, quantity: number, expiresAt: string, costPrice: number) =>
    h.db.doc(`${SOURCE}/batches/${id}`).set({
      variantId: 'racao', productId: 'prd_racao', productName: 'Produto racao', variantLabel: 'UN', batchCode: id.toUpperCase(), expiresAt, quantity, initialQty: 10, costPrice, supplierName: 'Atacado', nfeNumber: '7', status: 'ativo',
    });
  const worth = (store: string) =>
    list(`${store}/productVariants`)
      .filter((v) => v.id === 'racao')
      .reduce((sum, v) => sum + stockCostBrl(v as unknown as ProductVariant, list(`${store}/batches`).filter((b) => b.variantId === v.id) as unknown as ProductBatch[]), 0);
  const company = () => worth(SOURCE) + worth(there);
  // Os lotes somam 20 e a loja tem 12: 8 saíram por pedido do catálogo.
  await addProduct('racao', {}, { costPrice: 200, stockQty: 12 });
  await lot('perto', 10, '2030-01-31', 100);
  await lot('longe', 10, '2031-01-31', 200);
  const before = company();
  assert.equal(before, 1800);
  assert.equal((await transfer('racao', 5)).status, 201);
  assert.equal(company(), before);
  assert.deepEqual(['perto', 'longe'].map((id) => read(`${SOURCE}/batches/${id}`)?.quantity), [0, 7], 'os lotes voltam a somar o saldo');
  assert.equal((await transfer('racao', 7)).status, 201);
  assert.deepEqual([company(), stockOf(SOURCE, 'racao'), stockOf(there, 'racao')], [before, 0, 12]);
});
