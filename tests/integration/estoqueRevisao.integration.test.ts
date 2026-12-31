/** Estoque: peso do saco que entra pela nota e transferência entre lojas sem repetir nem trocar de embalagem. */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import { makeValidAccessKey, startFiscalIntegrationHarness, SYNTHETIC_STORE_1, SYNTHETIC_STORE_1_CNPJ, SYNTHETIC_TOKENS, type FiscalIntegrationHarness } from './harness.ts';

type Json = Record<string, unknown>;

const SOURCE = `stores/${SYNTHETIC_STORE_1}`;
const BARCODE = '7891234567895';
let h: FiscalIntegrationHarness;
let branch = '';

before(async () => {
  h = await startFiscalIntegrationHarness();
});
after(() => h.close());
beforeEach(async () => {
  await h.resetAndSeed();
  const res = await call('/api/pro/stores', { sourceStoreId: SYNTHETIC_STORE_1, name: 'Filial', cityCode: '3550308' });
  assert.equal(res.status, 201, res.text);
  branch = `stores/${(res.json?.store as Json).id}`;
});

const call = (path: string, body: Json) => h.request('POST', path, { token: SYNTHETIC_TOKENS.adminS1, body });
const stockOf = (store: string, id: string) => (h.db.dumpDoc(`${store}/productVariants/${id}`) as Json | undefined)?.stockQty;
const list = (path: string) => h.db.listEntries(path, false).map((e) => e.data as Json);
async function addVariant(id: string, data: Json = {}, store = SOURCE) {
  await h.db.doc(`${store}/products/prd_${id}`).set({ name: `Produto ${id}`, ncm: '42010090', active: true, supplier: '', categoryId: 'cat_acessorios' });
  await h.db.doc(`${store}/productVariants/${id}`).set({
    productId: `prd_${id}`, productName: `Produto ${id}`, label: 'UN', sku: id, barcode: '', isBulk: false, costPrice: 10, salePrice: 20, marginPercent: 50, stockQty: 50, reservedQty: 0, active: true, ...data,
  });
}
const transfer = (quantity: number, extra: Json = {}) =>
  call('/api/pro/stock-transfer', { sourceStoreId: SYNTHETIC_STORE_1, targetStoreId: branch.split('/')[1], variantId: 'racao', quantity, ...extra });

test('EST-01: o produto criado pela nota guarda o peso do saco escrito no nome', async () => {
  const key = makeValidAccessKey({ cnpj14: '12345678000195', model: '55', number: 7 });
  const lines = [['RACAO CAES ADULTOS 25KG', 'SC'], ['COLEIRA AZUL', 'UN']]
    .map(([name, unit], i) => `<det nItem="${i + 1}"><prod><cProd>F${i}</cProd><cEAN>SEM GTIN</cEAN><xProd>${name}</xProd><NCM>42010090</NCM><CFOP>5102</CFOP><uCom>${unit}</uCom><qCom>10</qCom><vUnCom>100</vUnCom><vProd>1000.00</vProd><cEANTrib>SEM GTIN</cEANTrib><uTrib>${unit}</uTrib><qTrib>10</qTrib></prod><imposto><ICMS><ICMS00><orig>0</orig><CST>00</CST><pICMS>18.00</pICMS></ICMS00></ICMS></imposto></det>`)
    .join('');
  const xml = `<?xml version="1.0"?><nfeProc versao="4.00"><NFe><infNFe Id="NFe${key}" versao="4.00"><ide><nNF>7</nNF><dhEmi>${new Date().toISOString().slice(0, 19)}-03:00</dhEmi></ide><emit><CNPJ>12345678000195</CNPJ><xNome>Atacado Pet</xNome><enderEmit><UF>SP</UF></enderEmit></emit><dest><CNPJ>${SYNTHETIC_STORE_1_CNPJ}</CNPJ></dest>${lines}<total><ICMSTot><vNF>2000.00</vNF></ICMSTot></total></infNFe></NFe><protNFe versao="4.00"><infProt><chNFe>${key}</chNFe><cStat>100</cStat></infProt></protNFe></nfeProc>`;
  const answers = [0, 1].map((itemIndex) => ({ itemIndex, target: 'new', unitsPerPackage: 1 }));
  const res = await call(`/api/${SOURCE}/stock/purchases`, { xml, answers, confirmed: true });
  assert.equal(res.status, 201, res.text);
  const weightOf = (name: string) => list(`${SOURCE}/productVariants`).find((v) => v.productName === name)?.packWeightKg;
  assert.deepEqual([weightOf('RACAO CAES ADULTOS 25KG'), weightOf('COLEIRA AZUL')], [25, 0]);
});

test('EST-02: a mesma tentativa de transferência, repetida ou em dobro, move o estoque uma vez só', async () => {
  await addVariant('racao');
  const attempt = { transferKey: 'tentativa-0001' };
  const [first, twin] = await Promise.all([transfer(10, attempt), transfer(10, attempt)]);
  const again = await transfer(10, attempt);
  assert.deepEqual([first.status, twin.status, again.status], [201, 201, 201], again.text);
  assert.equal(again.json?.transferId, first.json?.transferId);
  assert.deepEqual([stockOf(SOURCE, 'racao'), stockOf(branch, 'racao')], [40, 10]);
  assert.equal(list(`${branch}/stockMovements`).length, 1);

  const reused = await transfer(5, attempt);
  assert.deepEqual([reused.status, reused.json?.error], [409, 'TRANSFER_KEY_REUSED']);
  assert.equal((await transfer(5, { transferKey: 'a/b' })).status, 400);
  assert.equal((await transfer(10, { transferKey: 'tentativa-0002' })).status, 201);
  assert.equal((await transfer(10)).status, 201, 'a tela antiga, sem chave, continua funcionando');
  assert.deepEqual([stockOf(SOURCE, 'racao'), stockOf(branch, 'racao')], [20, 30]);
});

test('EST-03: saco e granel com o mesmo código de barras não se misturam na outra loja', async () => {
  await addVariant('racao', { barcode: BARCODE });
  await addVariant('granel_filial', { barcode: BARCODE, isBulk: true, stockQty: 3 }, branch);
  await addVariant('saco_filial', { barcode: BARCODE, stockQty: 1 }, branch);
  assert.equal((await transfer(5)).status, 201);
  assert.deepEqual([stockOf(branch, 'granel_filial'), stockOf(branch, 'saco_filial')], [3, 6]);

  await addVariant('saco_repetido', { barcode: BARCODE, stockQty: 1 }, branch);
  const refused = await transfer(5);
  assert.deepEqual([refused.status, refused.json?.error], [409, 'TARGET_BARCODE_REPEATED']);
  assert.equal(stockOf(SOURCE, 'racao'), 45);
  // O repetido que está fora da venda não atrapalha.
  await h.db.doc(`${branch}/productVariants/saco_repetido`).update({ active: false });
  assert.equal((await transfer(5)).status, 201);
  assert.equal(stockOf(branch, 'saco_filial'), 11);
});
