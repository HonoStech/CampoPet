/**
 * Compras no estoque: a nota que chega da SEFAZ, o botão do Hub e o arquivo do fornecedor passam pelo mesmo lançamento.
 * O que a nota não prova vira pergunta, e a resposta da loja vale para as notas seguintes.
 */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach, type TestContext } from 'node:test';
import type { FiscalAutomationTerm, InboundNotices, PurchaseAnswer, PurchasePreview, StoreNotification, TaxSetup } from '../../src/types/domain.ts';
import { suggestTaxSetup } from '../../src/lib/itemTaxes.ts';
import { makeValidAccessKey, startFiscalIntegrationHarness, SYNTHETIC_ORG_1, SYNTHETIC_STORE_1, SYNTHETIC_STORE_1_CNPJ, SYNTHETIC_STORE_2_CNPJ, SYNTHETIC_TOKENS, type FiscalIntegrationHarness } from './harness.ts';
import { installProviderStub, type ProviderStub } from './providerStub.ts';

type Json = Record<string, unknown>;
type Role = keyof typeof SYNTHETIC_TOKENS;

const S = `stores/${SYNTHETIC_STORE_1}`;
const SUPPLIER = '12345678000195';
const HOUR = 60 * 60_000;
let h: FiscalIntegrationHarness;
let stub: ProviderStub;
let capture: typeof import('../../server/inboundCapture.ts');

before(async () => {
  h = await startFiscalIntegrationHarness();
  stub = installProviderStub();
  capture = await import('../../server/inboundCapture.ts');
});
after(async () => {
  stub.restore();
  await h.close();
});
beforeEach(async () => {
  await h.resetAndSeed();
  stub.reset();
  await h.db.doc(`fiscalInboundSchedule/${SYNTHETIC_STORE_1}`).set({ storeId: SYNTHETIC_STORE_1, nextAtMs: Date.now() });
});

const call = (method: string, path: string, body?: Json, role: Role = 'adminS1') => h.request(method, `/api/${S}${path}`, { token: SYNTHETIC_TOKENS[role], body });
const read = (path: string) => h.db.dumpDoc(`${S}/${path}`) as Json;
const records = (collection: string) => h.db.listEntries(`${S}/${collection}`, false).map((e) => ({ id: e.path.split('/').pop()!, ...(e.data as Json) }) as Json);
const setFiscal = (data: Json) => h.db.doc(`${S}/settings/fiscal`).set(data, { merge: true });
const runClock = () => capture.runDueInboundCaptures('corr_teste');
const review = async () => ((await call('GET', '/fiscal/inbound/notices')).json?.notices as InboundNotices).review;
const entryOf = (accessKey: string) => records('fiscalInbound').find((n) => n.accessKey === accessKey) as Json;
const variantNamed = (name: string) => records('productVariants').find((v) => v.productName === name) as Json;

function skipTime(t: TestContext, ms: number) {
  const now = Date.now() + ms;
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date'], now });
}
const nextPass = async (t: TestContext, beforeSearch: () => unknown = () => undefined) => {
  skipTime(t, 61 * 60_000);
  beforeSearch();
  await runClock();
};

interface Line {
  code?: string;
  name: string;
  ncm?: string;
  cfop?: string;
  unit?: string;
  qty: number;
  price: number;
  gtin?: string;
  /** Unidade tributável: código de barras, sigla e quantidade. */
  retail?: { gtin?: string; unit: string; qty: number };
  icms?: string;
  extra?: string;
}
const ST_PAID = '<ICMSSN500><orig>0</orig><CSOSN>500</CSOSN></ICMSSN500>';
const NO_ST = '<ICMS00><orig>0</orig><CST>00</CST><pICMS>18.00</pICMS></ICMS00>';
const keyOf = (number: number) => makeValidAccessKey({ cnpj14: SUPPLIER, model: '55', number });
const today = () => `${new Date(Date.now() - 3 * HOUR).toISOString().slice(0, 19)}-03:00`;

function noteXml(number: number, lines: Line[], { dest = SYNTHETIC_STORE_1_CNPJ, isAuthorized = true, total, supplier = 'Atacado Pet' }: { dest?: string; isAuthorized?: boolean; total?: number; supplier?: string } = {}) {
  const items = lines.map((line, i) => {
    const retail = line.retail ?? { gtin: line.gtin, unit: line.unit ?? 'UN', qty: line.qty };
    return `<det nItem="${i + 1}"><prod><cProd>${line.code ?? `F${i}`}</cProd><cEAN>${line.gtin ?? 'SEM GTIN'}</cEAN><xProd>${line.name}</xProd><NCM>${line.ncm ?? '42010090'}</NCM><CFOP>${line.cfop ?? '5102'}</CFOP><uCom>${line.unit ?? 'UN'}</uCom><qCom>${line.qty}</qCom><vUnCom>${line.price}</vUnCom><vProd>${(line.qty * line.price).toFixed(2)}</vProd><cEANTrib>${retail.gtin ?? 'SEM GTIN'}</cEANTrib><uTrib>${retail.unit}</uTrib><qTrib>${retail.qty}</qTrib>${line.extra ?? ''}</prod><imposto><ICMS>${line.icms ?? NO_ST}</ICMS></imposto></det>`;
  });
  const sum = lines.reduce((acc, line) => acc + line.qty * line.price, 0);
  const protocol = isAuthorized ? `<protNFe versao="4.00"><infProt><chNFe>${keyOf(number)}</chNFe><cStat>100</cStat></infProt></protNFe>` : '';
  return `<?xml version="1.0"?><nfeProc versao="4.00"><NFe><infNFe Id="NFe${keyOf(number)}" versao="4.00"><ide><nNF>${number}</nNF><dhEmi>${today()}</dhEmi></ide><emit><CNPJ>${SUPPLIER}</CNPJ><xNome>${supplier}</xNome><enderEmit><UF>SP</UF></enderEmit></emit><dest><CNPJ>${dest}</CNPJ></dest>${items.join('')}<total><ICMSTot><vNF>${(total ?? sum).toFixed(2)}</vNF></ICMSTot></total></infNFe></NFe>${protocol}</nfeProc>`;
}
const arrive = (number: number, lines: Line[], options?: Parameters<typeof noteXml>[2]) => {
  h.gov.inbound.push({ schema: 'procNFe_v4.00', xml: noteXml(number, lines, options) });
  return keyOf(number);
};

async function turnOnAutomatic() {
  const term = (await call('POST', '/fiscal/automation/inbound/term', {})).json?.term as FiscalAutomationTerm;
  const res = await call('PUT', '/fiscal/automation/inbound', { enabled: true, termHash: term.hash, confirmations: term.confirmations.map(() => true), declaredName: 'Maria da Silva' });
  assert.equal(res.status, 200, res.text);
}
async function addVariant(id: string, data: Json = {}, product: Json = {}) {
  await h.db.doc(`${S}/products/prd_${id}`).set({ name: `Produto ${id}`, ncm: '42010090', active: true, supplier: '', ...product });
  await h.db.doc(`${S}/productVariants/${id}`).set({
    productId: `prd_${id}`, productName: `Produto ${id}`, label: 'UN', sku: id, barcode: '', isBulk: false, costPrice: 10, salePrice: 20, marginPercent: 50, stockQty: 5, reservedQty: 0, active: true, ...data,
  });
}
const saveSetup = (patch: Partial<TaxSetup> = {}) => {
  const base = { ...suggestTaxSetup(), version: 1, cnpj: SYNTHETIC_STORE_1_CNPJ, uf: 'SP', regime: 'simples_nacional', confirmedAt: '2026-12-01T00:00:00.000Z', confirmedByName: 'Maria da Silva', reviewBy: '2027-06-01', hash: 'h' };
  return setFiscal({ taxSetup: { ...base, ...patch } });
};
const preview = async (source: Json, role?: Role) => {
  const res = await call('POST', '/stock/purchases/preview', source, role);
  assert.equal(res.status, 200, res.text);
  return res.json?.purchase as PurchasePreview;
};
const enter = (source: Json, answers: PurchaseAnswer[] = [], confirmed = false, role?: Role) => call('POST', '/stock/purchases', { ...source, answers, confirmed }, role);

test('COM-01: código de barras conhecido soma no produto da loja, entre 2.000 variações, sem criar outro', async () => {
  await turnOnAutomatic();
  for (let i = 0; i < 2_000; i += 1) await addVariant(`v${i}`, { barcode: String(7_890_000_000_000 + i) });
  const count = records('productVariants').length;
  // A loja gravou sem o zero à esquerda; a nota traz 14 dígitos.
  const accessKey = arrive(1, [{ name: 'Nome que o fornecedor usa', gtin: '07890000001999', qty: 4, price: 12, extra: '<rastro><nLote>L1</nLote><qLote>4</qLote><dVal>2028-01-31</dVal></rastro>' }]);
  await runClock();
  const variant = read('productVariants/v1999');
  assert.deepEqual([variant.stockQty, variant.costPrice, variant.marginPercent, variant.salePrice], [9, 12, 40, 20]);
  assert.equal(records('productVariants').length, count);
  const [lot] = records('batches').filter((b) => b.nfeKey === accessKey);
  assert.deepEqual([lot.variantId, lot.batchCode, lot.expiresAt, lot.quantity, lot.costPrice, lot.status], ['v1999', 'L1', '2028-01-31', 4, 12, 'ativo']);
  const [movement] = records('stockMovements').filter((m) => m.nfeKey === accessKey);
  assert.deepEqual([movement.previousQty, movement.newQty, movement.movementType], [5, 9, 'entrada_xml']);
  const [item] = entryOf(accessKey).stockItems as Json[];
  assert.deepEqual([item.productName, item.isNew, item.units, item.unitCostBrl], ['Produto v1999', false, 4, 12]);
});

test('COM-02: caixa sem prova pergunta uma vez; com a resposta, a nota seguinte entra sozinha e convertida', async (t) => {
  await turnOnAutomatic();
  await addVariant('sache', { productName: 'Sachê Gato 85g', sku: 'SACHE', costPrice: 2.5, salePrice: 4 }, { supplier: 'Atacado Pet' });
  const line = { code: 'SACHE', name: 'SACHE GATO 85G DISPLAY', unit: 'CX', qty: 2, price: 30 };
  const first = arrive(10, [line, { code: 'TAP', name: 'Tapete', qty: 1, price: 50 }]);
  await runClock();
  assert.equal(entryOf(first).importedToStock, false);
  assert.equal(read('productVariants/sache').stockQty, 5, 'com uma dúvida, a nota inteira espera');
  const [waiting] = await review();
  assert.equal(waiting.accessKey, first);
  assert.match(waiting.stockQuestions!.join(), /1 CX de "SACHE GATO 85G DISPLAY" são quantas unidades/);

  const seen = await preview({ accessKey: first });
  assert.deepEqual([seen.items[0].variantId, seen.items[1].variantId, seen.items[1].question], ['sache', '', undefined]);
  assert.equal((await enter({ accessKey: first })).json?.error, 'PURCHASE_ANSWERS_MISSING');
  const done = await enter({ accessKey: first }, [{ itemIndex: 0, target: 'sache', unitsPerPackage: 12 }], false, 'stockistS1');
  assert.equal(done.status, 201, done.text);
  assert.deepEqual([read('productVariants/sache').stockQty, read('productVariants/sache').costPrice], [29, 2.5]);
  assert.deepEqual([entryOf(first).importedToStock, entryOf(first).stockReview, (await review()).length], [true, false, 0]);

  const second = arrive(11, [{ ...line, qty: 3, price: 36 }]);
  await nextPass(t);
  assert.equal(entryOf(second).importedToStock, true, JSON.stringify(entryOf(second).stockQuestions));
  assert.deepEqual([read('productVariants/sache').stockQty, read('productVariants/sache').costPrice], [65, 3]);

  // Em outra embalagem, a resposta antiga não serve.
  const other = arrive(12, [{ ...line, unit: 'FD', qty: 1, price: 144 }]);
  await nextPass(t);
  assert.equal(entryOf(other).importedToStock, false);
  assert.match(String(entryOf(other).stockQuestions), /1 FD de/);
  assert.equal((await enter({ accessKey: other }, [{ itemIndex: 0, target: 'sache', unitsPerPackage: 48 }])).status, 201);
  const again = arrive(13, [{ ...line, qty: 1, price: 36 }]);
  await nextPass(t);
  assert.equal(entryOf(again).importedToStock, true, 'a resposta da caixa continua valendo');
  assert.equal(read('productVariants/sache').stockQty, 125);
});

test('COM-03: caixa com o código de barras da unidade entra convertida, sem pergunta; quilo entra em quilo', async () => {
  await turnOnAutomatic();
  await addVariant('bif', { barcode: '7891234567895', costPrice: 5 });
  await addVariant('granel', { barcode: '7891234500004', isBulk: true, costPrice: 9 });
  const accessKey = arrive(20, [
    { name: 'BIFINHO', unit: 'CX', qty: 2, price: 60, gtin: '17891234567892', retail: { gtin: '7891234567895', unit: 'UN', qty: 24 } },
    { name: 'RACAO GRANEL', unit: 'SC', qty: 2, price: 150, gtin: '7891234500004', retail: { gtin: '7891234500004', unit: 'KG', qty: 30 } },
  ]);
  await runClock();
  assert.equal(entryOf(accessKey).importedToStock, true, JSON.stringify(entryOf(accessKey).stockQuestions));
  assert.deepEqual([read('productVariants/bif').stockQty, read('productVariants/bif').costPrice], [29, 5]);
  assert.deepEqual([read('productVariants/granel').stockQty, read('productVariants/granel').costPrice], [35, 10]);
});

test('COM-04: a mesma nota entra uma vez só: arquivo e SEFAZ, SEFAZ e arquivo, e dois pedidos juntos', async (t) => {
  await turnOnAutomatic();
  await addVariant('col', { barcode: '7891234567895' });
  const line = { name: 'Coleira', gtin: '7891234567895', qty: 1, price: 10 };
  const stock = () => Number(read('productVariants/col').stockQty);

  const byFile = await enter({ xml: noteXml(30, [line]) });
  assert.equal(byFile.status, 201, byFile.text);
  arrive(30, [line]);
  await runClock();
  assert.deepEqual([stock(), entryOf(keyOf(30)).importedToStock], [6, true], 'a nota que já entrou pelo arquivo chega marcada');

  arrive(31, [line]);
  await nextPass(t);
  assert.equal(stock(), 7);
  const repeated = await enter({ xml: noteXml(31, [line]) });
  assert.deepEqual([repeated.status, repeated.json?.error], [409, 'PURCHASE_ALREADY_IN_STOCK']);
  assert.equal((await preview({ xml: noteXml(31, [line]) })).alreadyInStock, true);

  const both = await Promise.all([enter({ xml: noteXml(32, [line]) }), enter({ xml: noteXml(32, [line]) })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
  assert.equal(stock(), 8);

  // A tela antiga do Estoque só deixou a chave no movimento.
  await h.db.doc(`${S}/stockMovements/antigo`).set({ variantId: 'col', nfeKey: keyOf(33), movementType: 'entrada_xml' });
  arrive(33, [line]);
  await nextPass(t);
  assert.deepEqual([stock(), entryOf(keyOf(33)).importedToStock], [8, true]);
});

test('COM-05: arquivo de outra empresa é recusado; sem autorização, fora do comum ou com total diferente, a loja confirma', async () => {
  const line = { name: 'Coleira', qty: 2, price: 10 };
  const other = await enter({ xml: noteXml(40, [line], { dest: SYNTHETIC_STORE_2_CNPJ }) }, [], true);
  assert.deepEqual([other.status, other.json?.error], [422, 'PURCHASE_OTHER_COMPANY']);
  const cases: [Json, RegExp][] = [
    [{ xml: noteXml(41, [line], { isAuthorized: false }) }, /autorização da SEFAZ/],
    [{ xml: noteXml(42, [{ ...line, cfop: '5910' }]) }, /não é compra comum/],
    [{ xml: noteXml(43, [{ ...line, cfop: '5152' }]) }, /transferência/],
    [{ xml: noteXml(44, [line], { total: 999 }) }, /não fecha com o total/],
    [{ xml: noteXml(45, [{ ...line, extra: '<indTot>0</indTot>' }], { total: 0 }) }, /não soma no total/],
    [{ xml: noteXml(46, [line]).replace(/<dest>.*<\/dest>/, '<dest><CPF>12345678909</CPF></dest>') }, /não foi emitida para o CNPJ/],
  ];
  for (const [source, reason] of cases) {
    assert.match((await preview(source)).warnings.join(' '), reason);
    const refused = await enter(source);
    assert.deepEqual([refused.status, refused.json?.error], [422, 'PURCHASE_CONFIRMATION_REQUIRED'], refused.text);
    assert.match(String(refused.json?.message), reason);
    assert.equal((await enter(source, [], true)).status, 201);
  }
  const lost = await enter({ accessKey: keyOf(99) });
  assert.deepEqual([lost.status, lost.json?.error], [404, 'PURCHASE_NOT_FOUND']);
  assert.equal((await enter({})).status, 400);
  assert.match(String((await enter({ xml: '<nfe>' })).json?.message), /infNFe|NF-e/);
});

test('COM-06: produto novo chega fora do caixa e da loja virtual, com os impostos pela tabela da loja', async () => {
  await saveSetup();
  const done = await enter({
    xml: noteXml(50, [
      { code: 'X1', name: 'Shampoo Neutro 500ml', ncm: '33051000', gtin: '7891234567895', qty: 3, price: 8, icms: ST_PAID, extra: '<CEST>2002600</CEST>' },
      { code: 'X2', name: 'Vacina V10', ncm: '30024200', qty: 1, price: 40 },
    ]),
  });
  assert.equal(done.status, 201, done.text);
  assert.deepEqual(done.json?.toCheck, ['Shampoo Neutro 500ml', 'Vacina V10']);
  const variant = variantNamed('Shampoo Neutro 500ml');
  const product = read(`products/${String(variant.productId)}`);
  assert.deepEqual([variant.active, product.active, variant.salePrice, variant.stockQty, variant.costPrice, variant.barcode], [false, false, 0, 3, 8, '7891234567895']);
  assert.deepEqual(
    [product.taxByTable, product.stPaid, product.stPaidFrom, product.ncm, product.cfop, product.csosn, product.subdivision],
    [true, true, 'NF-e 50 de Atacado Pet', '33051000', '', '', 'Xampu, higiene e tapete higiênico'],
  );
  assert.equal('taxChoice' in product, false, 'o ajuste do produto é sempre da loja');
});

test('COM-18: o produto novo entra na categoria do ramo dele, e a loja virtual não mostra quem é o fornecedor', async () => {
  const lines = [{ code: 'X1', name: 'Vacina V10', ncm: '30024200', qty: 1, price: 40 }, { code: 'X2', name: 'Ração Filhote', ncm: '23091000', qty: 1, price: 90 }, { code: 'X3', name: 'Molinete', ncm: '95073000', qty: 1, price: 70 }];
  const categoryOf = (name: string) => read(`products/${String(variantNamed(name).productId)}`).categoryId;
  assert.equal((await enter({ xml: noteXml(180, lines) })).status, 201);
  assert.deepEqual(lines.map((line) => categoryOf(line.name)), ['cat_medicamentos', 'cat_racoes', 'cat_pesca']);
  const product = read(`products/${String(variantNamed('Vacina V10').productId)}`);
  assert.deepEqual([product.brand, product.description, product.supplier], ['', '', 'Atacado Pet']);

  // A loja apagou as categorias iniciais: vale a primeira da lista dela.
  await h.db.doc(`${S}/catalogCategories/cat_a`).set({ name: 'Segunda', sortOrder: 2 });
  await h.db.doc(`${S}/catalogCategories/cat_b`).set({ name: 'Primeira', sortOrder: 1 });
  assert.equal((await enter({ xml: noteXml(181, [{ code: 'X9', name: 'Guia', qty: 1, price: 9 }]) })).status, 201);
  assert.equal(categoryOf('Guia'), 'cat_b');
});

test('COM-07: com a loja autorizando, o produto novo já entra à venda com a margem dela; sem dado para a nota, espera', async (t) => {
  await turnOnAutomatic();
  await saveSetup({ newProducts: { active: true, markupPercent: 60 } });
  arrive(60, [
    { code: 'A', name: 'Bola Pet', qty: 2, price: 10 },
    { code: 'B', name: 'Sem NCM', ncm: '00', qty: 1, price: 10 },
    { code: 'C', name: 'Antibiótico', ncm: '30042099', qty: 1, price: 10 },
  ]);
  await runClock();
  const shown = ['Bola Pet', 'Sem NCM', 'Antibiótico'].map((name) => [variantNamed(name).active, variantNamed(name).salePrice]);
  assert.deepEqual(shown, [[true, 16], [false, 0], [false, 0]]);
  assert.match(String(entryOf(keyOf(60)).stockItems && (entryOf(keyOf(60)).stockItems as Json[])[1].notices), /NCM de 8 dígitos/);

  // A segunda nota do mesmo fornecedor cai nos mesmos produtos, mesmo sem código de barras.
  arrive(61, [{ code: 'A', name: 'BOLA PET NOVA EMB', qty: 5, price: 11 }]);
  await nextPass(t);
  assert.deepEqual([variantNamed('Bola Pet').stockQty, variantNamed('Bola Pet').costPrice, variantNamed('BOLA PET NOVA EMB')], [7, 11, undefined]);
});

test('COM-08: produto corrigido pela loja continua igual depois de três compras; só a prova de ICMS-ST é aprendida', async (t) => {
  await turnOnAutomatic();
  await saveSetup();
  const corrected = { ncm: '33051000', cest: '2002600', origin: '0', taxByTable: true, taxChoice: { ncm: '33051000', pisCofins: 'tributado' }, cfop: '', csosn: '' };
  await addVariant('sh', { barcode: '7891234567895', salePrice: 25 }, corrected);
  await addVariant('digitado', { barcode: '7891234500004' }, { ncm: '23091000', cfop: '5405', csosn: '500', cest: '2200100' });
  for (const [i, number] of [70, 71, 72].entries()) {
    arrive(number, [
      { name: 'SHAMPOO', ncm: '38089199', gtin: '7891234567895', qty: 1, price: 10, icms: i === 0 ? ST_PAID : NO_ST },
      { name: 'RACAO', ncm: '23099090', gtin: '7891234500004', qty: 1, price: 10 },
    ]);
    if (i === 0) await runClock();
    else await nextPass(t);
  }
  const product = read('products/prd_sh');
  for (const [field, value] of Object.entries(corrected)) assert.deepEqual(product[field], value, field);
  assert.deepEqual([product.stPaid, product.stPaidFrom], [false, 'NF-e 71 de Atacado Pet']);
  assert.deepEqual([read('products/prd_digitado').cfop, read('products/prd_digitado').csosn, read('products/prd_digitado').ncm], ['5405', '500', '23091000']);
  assert.equal(read('productVariants/sh').salePrice, 25);
  const notices = [70, 71].map((number) => String((entryOf(keyOf(number)).stockItems as Json[])[0].notices));
  assert.match(notices[0], /NCM 38089199 e o cadastro tem 33051000/);
  assert.match(notices[1], /anterior veio com ICMS-ST pago, e esta veio sem/);
});

test('COM-09: na dúvida sobre qual é o produto, a loja escolhe, cria outro ou deixa o item de fora', async () => {
  await addVariant('a1', { productName: 'Ração Gato', label: '1 kg', sku: 'RG1' });
  await addVariant('a2', { productName: 'Ração Gato', label: '10 kg', sku: 'RG10' });
  await addVariant('b1', { productName: 'Osso', sku: 'OSSO-9' });
  const source = { xml: noteXml(80, [
    { code: 'Z1', name: 'RAÇÃO GATO', qty: 1, price: 10 },
    { code: 'OSSO-9', name: 'Petisco Dental', qty: 2, price: 10 },
    { code: 'Z3', name: 'Brinde', qty: 1, price: 10 },
  ]) };
  await addVariant('nome', { productName: 'RAÇÃO GATO', sku: 'N1' });
  await addVariant('nome2', { productName: 'RAÇÃO GATO', sku: 'N2' });
  const seen = await preview(source);
  assert.match(String(seen.items[0].question), /Qual variação/);
  assert.match(String(seen.items[1].question), /igual ao de "Osso"/);
  const answers = [
    { itemIndex: 0, target: 'nome2', unitsPerPackage: 1 },
    { itemIndex: 1, target: 'new', unitsPerPackage: 1 },
    { itemIndex: 2, target: 'skip', unitsPerPackage: 1 },
  ];
  assert.equal((await enter(source, [{ ...answers[0], target: 'sumiu' }, ...answers.slice(1)])).json?.error, 'PURCHASE_PRODUCT_GONE');
  for (const wrong of [[{ ...answers[0], unitsPerPackage: 0 }], [{ ...answers[0], itemIndex: 7 }], [answers[0], answers[0]]]) {
    assert.equal((await enter(source, wrong)).json?.error, 'PURCHASE_ANSWERS_INVALID');
  }
  const done = await enter(source, answers);
  assert.equal(done.status, 201, done.text);
  assert.deepEqual([read('productVariants/nome2').stockQty, read('productVariants/nome').stockQty, read('productVariants/b1').stockQty], [6, 5, 5]);
  assert.equal(variantNamed('Brinde'), undefined);
  assert.notEqual(variantNamed('Petisco Dental').sku, 'OSSO-9', 'o SKU de outro produto não se repete');
});

test('COM-10: custo que dobra pede conferência da embalagem, e a resposta fica valendo', async (t) => {
  await turnOnAutomatic();
  await addVariant('col', { barcode: '7891234567895', costPrice: 10 });
  arrive(90, [{ name: 'Coleira', gtin: '7891234567895', qty: 1, price: 120 }]);
  await runClock();
  assert.match(String((await review())[0].stockQuestions), /passou de R\$\s10,00 para R\$\s120,00/);
  assert.equal((await enter({ accessKey: keyOf(90) }, [{ itemIndex: 0, target: 'col', unitsPerPackage: 12 }])).status, 201);
  assert.deepEqual([read('productVariants/col').stockQty, read('productVariants/col').costPrice], [17, 10]);
  arrive(91, [{ name: 'Coleira', gtin: '7891234567895', qty: 1, price: 132 }]);
  await nextPass(t);
  assert.deepEqual([read('productVariants/col').stockQty, read('productVariants/col').costPrice], [29, 11]);
});

test('COM-26: o custo mudou mesmo: depois que a loja confere, a compra entra', async () => {
  await addVariant('caro', { barcode: '7891234567895', costPrice: 10 });
  const source = { xml: noteXml(92, [{ name: 'Coleira', gtin: '7891234567895', qty: 1, price: 25 }]) };
  assert.match(String((await preview(source)).items[0].question), /passou de R\$\s10,00 para R\$\s25,00/);
  const res = await enter(source, [{ itemIndex: 0, target: 'caro', unitsPerPackage: 1 }]);
  assert.equal(res.status, 201, res.text);
  assert.deepEqual([read('productVariants/caro').stockQty, read('productVariants/caro').costPrice], [6, 25]);
});

test('COM-27: lote contado em unidades dentro da caixa entra inteiro, e o custo miúdo não perde valor', async () => {
  const lots = (...sizes: number[]) => sizes.map((qty, i) => `<rastro><nLote>L${i}</nLote><qLote>${qty}</qLote><dVal>2028-01-31</dVal></rastro>`).join('');
  const boxes = (code: string, gtin: string, qty: number, units: number, price: number, extra: string): Line => ({
    code, name: `ITEM ${code}`, unit: 'CX', qty, price, gtin: '17891234567892', retail: { gtin, unit: 'UN', qty: qty * units }, extra,
  });
  await addVariant('a', { barcode: '7891234500011', costPrice: 0, stockQty: 0 });
  await addVariant('b', { barcode: '7891234500028', costPrice: 0, stockQty: 0 });
  await addVariant('c', { barcode: '7891234500035', costPrice: 0, stockQty: 0 });
  const accessKey = keyOf(93);
  const res = await enter({
    xml: noteXml(93, [
      boxes('A', '7891234500011', 1, 24, 48, lots(8, 8, 8)),
      boxes('B', '7891234500028', 5, 24, 100, lots(40, 40, 40)),
      boxes('C', '7891234500035', 10, 100, 12.34, lots(10)),
    ]),
  });
  assert.equal(res.status, 201, res.text);
  const lotsOf = (variantId: string) => records('batches').filter((b) => b.nfeKey === accessKey && b.variantId === variantId);
  assert.deepEqual([lotsOf('a').map((b) => b.quantity), read('productVariants/a').stockQty, read('productVariants/a').costPrice], [[8, 8, 8], 24, 2]);
  assert.deepEqual([lotsOf('b').map((b) => b.quantity), read('productVariants/b').stockQty, read('productVariants/b').costPrice], [[40, 40, 40], 120, 4.1667]);
  assert.deepEqual([lotsOf('c')[0].quantity, lotsOf('c')[0].costPrice, read('productVariants/c').costPrice], [1000, 0.1234, 0.1234]);
});

test('COM-28: cobrado por quilo e vendido em saco: a loja responde uma vez, e as notas seguintes entram certas', async (t) => {
  await turnOnAutomatic();
  await addVariant('saco', { sku: 'RAC15', packWeightKg: 15, costPrice: 140, stockQty: 0 }, { supplier: 'Atacado Pet' });
  const line = { code: 'RAC15', name: 'RACAO CAES', unit: 'KG', qty: 150, price: 10 };
  const seen = await preview({ xml: noteXml(94, [line]) });
  assert.match(String(seen.items[0].question), /cobrado por quilo/);
  assert.equal(Math.round(seen.items[0].unitsPerPackage * 150 * 1000) / 1000, 10);
  const first = await enter({ xml: noteXml(94, [line]) }, [{ itemIndex: 0, target: 'saco', unitsPerPackage: 10 / 150 }]);
  assert.equal(first.status, 201, first.text);
  assert.deepEqual([read('productVariants/saco').stockQty, read('productVariants/saco').costPrice], [10, 150]);
  // A nota chega depois do salto no relógio: perto da meia-noite ela ficaria com a data de ontem, antes da primeira busca.
  await nextPass(t, () => arrive(95, [{ ...line, qty: 300 }]));
  assert.deepEqual([read('productVariants/saco').stockQty, read('productVariants/saco').costPrice], [30, 150]);
});

test('COM-29: produto novo cobrado por quilo nasce vendido por quilo', async () => {
  const res = await enter({ xml: noteXml(96, [{ code: 'MILHO', name: 'MILHO MOIDO', unit: 'KG', qty: 40.5, price: 3 }]) });
  assert.equal(res.status, 201, res.text);
  const milho = variantNamed('MILHO MOIDO');
  assert.deepEqual([milho.isBulk, milho.packWeightKg, milho.stockQty, milho.costPrice, milho.label], [true, 1, 40.5, 3, 'KG']);
});

test('COM-11: loja suspensa ou rotina desligada no meio da busca: nada entra no estoque', async (t) => {
  await turnOnAutomatic();
  arrive(100, [{ name: 'Coleira', qty: 1, price: 10 }]);
  const during = (change: () => Promise<unknown>) => {
    h.gov.handler = async (request, answer) => {
      const reply = answer();
      if (request.service === 'distribuicao') await change();
      return reply;
    };
  };
  during(() => h.db.doc(S).update({ status: 'suspended' }));
  await runClock();
  assert.equal(variantNamed('Coleira'), undefined);
  await h.db.doc(S).update({ status: 'active' });
  during(() => call('PUT', '/fiscal/automation/inbound', { enabled: false }));
  await nextPass(t);
  assert.equal(variantNamed('Coleira'), undefined);
  h.gov.handler = null;
  await turnOnAutomatic();
  await nextPass(t);
  assert.equal(variantNamed('Coleira')?.stockQty, 1);
});

test('COM-12: nota cancelada pelo fornecedor depois de entrar no estoque vira aviso; antes de entrar, não entra', async (t) => {
  await turnOnAutomatic();
  const cancel = (accessKey: string) =>
    h.gov.inbound.push({ schema: 'procEventoNFe_v1.00', xml: `<procEventoNFe><evento><infEvento><chNFe>${accessKey}</chNFe><tpEvento>110111</tpEvento></infEvento></evento></procEventoNFe>` });
  const inStock = arrive(110, [{ name: 'Coleira', qty: 1, price: 10 }]);
  const waiting = arrive(111, [{ name: 'Guia C/12', qty: 1, price: 10 }]);
  await runClock();
  assert.deepEqual([entryOf(inStock).importedToStock, entryOf(waiting).stockReview], [true, true]);
  cancel(inStock);
  cancel(waiting);
  await nextPass(t);
  const left = await review();
  assert.deepEqual(left.map((n) => n.accessKey), [inStock]);
  assert.match(left[0].stockQuestions!.join(), /cancelou esta nota depois de ela entrar/);
  assert.equal(variantNamed('Coleira').stockQty, 1, 'o saldo é a loja que ajusta');
  const refused = await enter({ accessKey: waiting });
  assert.deepEqual([refused.status, refused.json?.error], [409, 'PURCHASE_CANCELED']);
  // O mesmo cancelamento de novo não reabre o aviso já lido.
  assert.equal((await call('POST', '/fiscal/inbound/notices/confirm', { kind: 'review', ids: [left[0].id] })).json?.confirmed, 1);
  cancel(inStock);
  await nextPass(t);
  assert.equal((await review()).length, 0);
});

test('COM-13: plano sem o módulo fiscal para a busca com o motivo; importar o arquivo continua funcionando', async () => {
  await turnOnAutomatic();
  await h.db.doc(`organizations/${SYNTHETIC_ORG_1}/subscriptions/current`).update({ planId: 'starter', effectivePlanId: 'starter', addons: {} });
  const { invalidateOrganizationEntitlementCache } = await import('../../server/entitlementGuard.ts');
  invalidateOrganizationEntitlementCache();
  await runClock();
  assert.equal(h.gov.count('distribuicao'), 0);
  assert.match(String(h.db.dumpDoc(`fiscalInboundSchedule/${SYNTHETIC_STORE_1}`)?.problem), /plano/i);
  assert.equal((await enter({ accessKey: keyOf(1) })).status, 403);
  assert.equal((await enter({ xml: noteXml(120, [{ name: 'Coleira', qty: 1, price: 10 }]) })).status, 201);
});

test('COM-14: caixa, cliente e outra empresa não lançam compras', async () => {
  const source = { xml: noteXml(130, [{ name: 'Coleira', qty: 1, price: 10 }]) };
  for (const role of ['cashierS1', 'customerS1', 'adminS2'] as const) {
    assert.equal((await call('POST', '/stock/purchases/preview', source, role)).status, 403, role);
    assert.equal((await enter(source, [], false, role)).status, 403, role);
  }
  assert.equal((await h.request('POST', `/api/${S}/stock/purchases`, { body: source })).status, 401);
  assert.equal(records('batches').length, 0);
});

test('COM-15: uma nota com defeito não segura as outras, e a loja fica sabendo', async () => {
  await turnOnAutomatic();
  const broken = noteXml(140, [{ name: 'Lote Errado', qty: 5, price: 10, extra: '<rastro><nLote>A</nLote><qLote>1</qLote></rastro><rastro><nLote>B</nLote><qLote>9</qLote></rastro>' }]);
  h.gov.inbound.push({ schema: 'procNFe_v4.00', xml: broken });
  arrive(141, [{ name: 'Coleira', qty: 1, price: 10 }]);
  await runClock();
  assert.equal(variantNamed('Coleira')?.stockQty, 1);
  const [left] = await review();
  assert.equal(left.number, '140');
  assert.match(left.stockQuestions!.join(), /soma das quantidades dos lotes/);
});

test('COM-16: falha ao gravar não deixa a compra pela metade', async (t) => {
  await turnOnAutomatic();
  await addVariant('col', { barcode: '7891234567895' });
  arrive(150, [{ name: 'Coleira', gtin: '7891234567895', qty: 1, price: 10 }, { name: 'Nova', qty: 1, price: 10 }]);
  h.db.failNextCommitPathSubstring = 'batches/';
  await runClock();
  assert.deepEqual([read('productVariants/col').stockQty, records('batches').length, variantNamed('Nova')], [5, 0, undefined]);
  await nextPass(t);
  assert.deepEqual([read('productVariants/col').stockQty, records('batches').length, variantNamed('Nova')?.stockQty], [6, 2, 1]);
});

test('COM-17: a tela mostra a última busca e a próxima', async () => {
  await runClock();
  const { lastSearchAt, nextSearchAt } = (await call('GET', '/fiscal/inbound/notices')).json?.notices as InboundNotices;
  assert.ok(Math.abs(Date.parse(lastSearchAt) - Date.now()) < 60_000);
  assert.ok(Date.parse(nextSearchAt) - Date.now() > 50 * 60_000);
});

// ----------------------------------------------------------------------------
// Avisos do painel e modo de aceite
// ----------------------------------------------------------------------------

interface Arrivals {
  notifications: StoreNotification[];
  unreadCount: number;
  automation: { enabled: boolean; acceptedByName: string };
}
const arrivals = async (role?: Role, query = '') => {
  const res = await call('GET', `/notifications${query}`, undefined, role);
  assert.equal(res.status, 200, res.text);
  return res.json as unknown as Arrivals;
};

test('COM-19: toda loja começa no aceite manual, e cada compra que entra no estoque gera um aviso com quem lançou', async () => {
  await addVariant('col', { barcode: '7891234567895' });
  const accessKey = arrive(200, [{ name: 'Coleira', gtin: '7891234567895', qty: 2, price: 10 }, { name: 'Guia Nova', qty: 1, price: 15 }]);
  await runClock();
  const before = await arrivals();
  assert.deepEqual([before.automation.enabled, before.notifications, before.unreadCount], [false, [], 0]);
  assert.equal(entryOf(accessKey).importedToStock, false, 'na manual, nada entra sozinho');

  assert.equal((await enter({ accessKey }, [], false, 'stockistS1')).status, 201);
  const { notifications, unreadCount } = await arrivals('stockistS1');
  assert.equal(unreadCount, 1);
  const [notice] = notifications;
  assert.deepEqual(
    [notice.type, notice.acceptanceMode, notice.nfeAccessKey, notice.nfeNumber, notice.supplierName, notice.totalBrl, notice.itemsIntegratedCount, notice.batchesCreatedCount, notice.read],
    ['inbound_nfe_manual_accepted', 'MANUAL', accessKey, '200', 'Atacado Pet', 35, 2, records('batches').filter((b) => b.nfeKey === accessKey).length, false],
  );
  const name = String((h.db.dumpDoc('users/uid_stockist_s1') as Json).displayName);
  assert.ok(notice.message.includes(`aceita por ${name}`), notice.message);
  assert.match(notice.message, /1 produto novo espera o preço em Catálogo/);
});

test('COM-20: com a ciência do proprietário, a compra entra sozinha e o aviso diz que a resposta à SEFAZ continua com a loja', async (t) => {
  await turnOnAutomatic();
  const [first, second] = [arrive(210, [{ code: 'COL', name: 'Coleira', qty: 2, price: 10 }]), arrive(211, [{ code: 'GUI', name: 'Guia', qty: 1, price: 5 }])];
  await runClock();
  const { notifications, unreadCount, automation } = await arrivals();
  assert.deepEqual([automation.enabled, automation.acceptedByName, unreadCount], [true, 'Maria da Silva', 2]);
  assert.deepEqual(notifications.map((n) => [n.acceptanceMode, n.type]), [['AUTO', 'inbound_nfe_auto_accepted'], ['AUTO', 'inbound_nfe_auto_accepted']]);
  assert.deepEqual(notifications.map((n) => n.nfeAccessKey).sort(), [first, second].sort());
  assert.match(notifications[0].message, /Confirmar ou recusar a compra na SEFAZ continua com a loja/);
  assert.equal(h.gov.calls.some((c) => c.service === 'evento' && /<tpEvento>210200</.test(c.xml)), false, 'o sistema não confirma a compra pela loja');

  // A passagem seguinte não repete o aviso nem desfaz a entrada.
  await call('POST', `/notifications/${notifications[0].id}/read`, {});
  await nextPass(t);
  const again = await arrivals();
  assert.deepEqual([again.notifications.length, again.unreadCount, again.notifications[0].read], [2, 1, true]);
  assert.deepEqual([entryOf(first).importedToStock, entryOf(second).importedToStock], [true, true]);
});

test('COM-21: se a gravação da compra falha, não fica aviso de uma entrada que não houve', async (t) => {
  await turnOnAutomatic();
  arrive(220, [{ name: 'Coleira', qty: 1, price: 10 }]);
  h.db.failNextCommitPathSubstring = 'notifications/';
  await runClock();
  assert.deepEqual([variantNamed('Coleira'), records('batches').length, (await arrivals()).notifications.length], [undefined, 0, 0]);
  await nextPass(t);
  assert.deepEqual([variantNamed('Coleira').stockQty, (await arrivals()).notifications.length], [1, 1]);
});

test('COM-22: só a equipe de compras lê os avisos; quem leu primeiro fica registrado', async (t) => {
  for (const number of [230, 231, 232]) {
    const res = await enter({ xml: noteXml(number, [{ name: `Item ${number}`, qty: 1, price: 10 }]) });
    assert.equal(res.status, 201, res.text);
    skipTime(t, 1_000);
  }
  const { notifications } = await arrivals('managerS1', '?limit=2');
  assert.deepEqual(notifications.map((n) => n.nfeNumber), ['232', '231'], 'as mais recentes primeiro');
  const [{ id }] = notifications;

  for (const role of ['cashierS1', 'customerS1', 'adminS2'] as const) {
    for (const [method, path] of [['GET', ''], ['POST', `/${id}/read`], ['POST', '/read-all']]) {
      assert.equal((await call(method, `/notifications${path}`, method === 'POST' ? {} : undefined, role)).status, 403, `${role} ${method} ${path}`);
    }
  }
  assert.equal((await arrivals()).unreadCount, 3);

  assert.equal((await call('POST', `/notifications/${id}/read`, {}, 'stockistS1')).status, 200);
  assert.equal((await call('POST', `/notifications/${id}/read`, {}, 'adminS1')).status, 200);
  const all = await call('POST', '/notifications/read-all', {}, 'managerS1');
  assert.equal(all.json?.updatedCount, 2);
  assert.equal((await arrivals()).unreadCount, 0);
  const readers = records('notifications').map((n) => [n.nfeNumber, n.readByUid]).sort();
  assert.deepEqual(readers, [['230', 'uid_manager_s1'], ['231', 'uid_manager_s1'], ['232', 'uid_stockist_s1']]);
  assert.ok(records('notifications').every((n) => n.read === true && n.readAt));

  const wrong = await call('POST', '/notifications/n%C3%A3o%20existe/read', {});
  assert.deepEqual([wrong.status, wrong.json?.error], [400, 'INVALID_NOTIFICATION'], wrong.text);
  const gone = await call('POST', '/notifications/notif_nfe_0/read', {});
  assert.deepEqual([gone.status, gone.json?.error], [404, 'NOTIFICATION_NOT_FOUND'], gone.text);
});

test('COM-35: dois leem o mesmo aviso juntos: vale quem gravou primeiro', async (t) => {
  for (const number of [233, 234]) {
    const res = await enter({ xml: noteXml(number, [{ name: `Item ${number}`, qty: 1, price: 10 }]) });
    assert.equal(res.status, 201, res.text);
  }
  const { markAllStoreNotificationsRead, markStoreNotificationRead } = await import('../../server/storeNotifications.ts');
  const [one, other] = records('notifications').map((n) => `${S}/notifications/${n.id}`);
  /** Outra pessoa grava a leitura entre a consulta e a gravação de quem veio depois. */
  const readInBetween = (method: 'getRaw' | 'listEntries', path: string) => {
    const original = h.db[method].bind(h.db) as (...args: unknown[]) => unknown;
    let isFirst = true;
    t.mock.method(h.db, method, (...args: unknown[]) => {
      const found = original(...args);
      if (isFirst && path.startsWith(String(args[0]))) {
        isFirst = false;
        queueMicrotask(() => void h.db.doc(path).update({ read: true, readByUid: 'uid_primeiro' }));
      }
      return found;
    });
  };
  readInBetween('getRaw', one);
  await markStoreNotificationRead(SYNTHETIC_STORE_1, one.split('/').at(-1)!, 'uid_segundo');
  t.mock.restoreAll();
  readInBetween('listEntries', other);
  assert.equal(await markAllStoreNotificationsRead(SYNTHETIC_STORE_1, 'uid_segundo'), 0);
  t.mock.restoreAll();
  assert.deepEqual(records('notifications').map((n) => n.readByUid), ['uid_primeiro', 'uid_primeiro']);
});

test('COM-23: sem certificado, o termo do aceite automático nem abre: a loja sabe antes de ler', async () => {
  await h.db.doc(`${S}/private_secrets/fiscalCertificate`).delete();
  const res = await call('POST', '/fiscal/automation/inbound/term', {});
  assert.deepEqual([res.status, res.json?.error], [400, 'FISCAL_CERTIFICATE_MISSING'], res.text);
});

test('COM-24: o painel avisa que o aceite automático parou quando o CNPJ da loja muda, e nada mais entra', async (t) => {
  await turnOnAutomatic();
  await h.db.doc(S).update({ cnpj: SYNTHETIC_STORE_2_CNPJ });
  await setFiscal({ cnpj: SYNTHETIC_STORE_2_CNPJ });
  arrive(240, [{ name: 'Coleira', qty: 1, price: 10 }]);
  await nextPass(t);
  const { automation, notifications } = (await arrivals()) as Arrivals & { automation: { suspendedReason: string } };
  assert.equal(automation.enabled, false);
  assert.ok(automation.suspendedReason, 'o motivo aparece no painel');
  assert.deepEqual([notifications.length, variantNamed('Coleira')], [0, undefined]);
});

test('COM-25: a SEFAZ entrega a mesma nota outra vez: a entrada, a resposta da loja e o aviso já lido continuam', async (t) => {
  await turnOnAutomatic();
  const lines = [{ name: 'Coleira', qty: 3, price: 10 }];
  const accessKey = arrive(250, lines);
  await runClock();
  const confirmed = await call('POST', `/fiscal/inbound/${accessKey}/manifest`, { eventType: 'confirmacao' });
  assert.equal(confirmed.status, 200, confirmed.text);
  await call('POST', '/notifications/read-all', {});
  const stored = entryOf(accessKey);

  // O resumo e o XML chegam de novo, com número de sequência novo.
  h.gov.inbound.push({
    schema: 'resNFe_v1.01',
    xml: `<resNFe versao="1.01"><chNFe>${accessKey}</chNFe><CNPJ>${SUPPLIER}</CNPJ><xNome>Atacado Pet</xNome><dhEmi>${today()}</dhEmi><tpNF>1</tpNF><vNF>30.00</vNF><dhRecbto>${today()}</dhRecbto><cSitNFe>1</cSitNFe></resNFe>`,
  });
  arrive(250, lines);
  await nextPass(t);
  const after = entryOf(accessKey);
  assert.deepEqual([after.manifestStatus, after.importedToStock, after.integratedItemsCount], ['confirmacao', true, 1]);
  assert.deepEqual(after.stockItems, stored.stockItems);
  assert.equal(variantNamed('Coleira').stockQty, 3, 'o saldo não dobra');
  const { notifications, unreadCount } = await arrivals();
  assert.deepEqual([notifications.length, unreadCount, records('fiscalInbound').length], [1, 0, 1]);
});

test('COM-31: nota de compra a partir de 01/03/2027 usa vNFTot no total; em 2026 continua usando vNF', async () => {
  const xml2027 = noteXml(260, [{ name: 'Ração 2027', qty: 10, price: 100 }])
    .replace(/<dhEmi>[^<]+<\/dhEmi>/, '<dhEmi>2027-03-10T10:00:00-03:00</dhEmi>')
    .replace('</ICMSTot></total>', '</ICMSTot><vNFTot>1105.00</vNFTot></total>');
  const res2027 = await enter({ xml: xml2027 });
  assert.equal(res2027.status, 201, res2027.text);

  const xml2026 = noteXml(261, [{ name: 'Ração 2026', qty: 10, price: 100 }])
    .replace(/<dhEmi>[^<]+<\/dhEmi>/, '<dhEmi>2026-12-10T10:00:00-03:00</dhEmi>')
    .replace('</ICMSTot></total>', '</ICMSTot><vNFTot>1105.00</vNFTot></total>');
  const res2026 = await enter({ xml: xml2026 });
  assert.equal(res2026.status, 201, res2026.text);

  const byNumber = new Map((await arrivals()).notifications.map((n) => [n.nfeNumber, n.totalBrl]));
  assert.equal(byNumber.get('260'), 1105);
  assert.equal(byNumber.get('261'), 1000);
});

test('COM-30: o aviso da compra diz o que a venda vai fazer: seguir a nota ou continuar como a loja definiu', async () => {
  const table = suggestTaxSetup();
  table.groups.racao_pet.icms = 'st_paga';
  await saveSetup({ groups: table.groups });
  const facts = { ncm: '23091000', origin: '0', taxByTable: true, stPaid: true, stPaidFrom: 'cadastro anterior' };
  await addVariant('segue', { barcode: '7891000315507' }, facts);
  await addVariant('fixo', { barcode: '7891000100103' }, { ...facts, taxChoice: { ncm: '23091000', icms: 'st_paga' } });
  const lines: Line[] = [
    { code: 'A', name: 'Ração A', ncm: '23091000', gtin: '7891000315507', qty: 1, price: 10 },
    { code: 'B', name: 'Ração B', ncm: '23091000', gtin: '7891000100103', qty: 1, price: 10, icms: NO_ST.replace('<orig>0', '<orig>2') },
  ];
  const { items } = await preview({ xml: noteXml(300, lines) });
  const [follows, fixed] = items.map((item) => item.notices.join(' '));
  assert.match(follows, /A venda passa a seguir esta nota/);
  assert.match(fixed, /A venda continua como ICMS já pago, como a loja definiu/);
  assert.match(fixed, /traz a origem 2/);
  assert.equal((await enter({ xml: noteXml(300, lines) }, [], true)).status, 201);
  assert.equal(read('products/prd_segue').stPaid, false);
  assert.match(String(read('products/prd_segue').stPaidFrom), /NF-e 300/);
});

test('COM-32: o mesmo código em duas embalagens na mesma nota: as duas respostas ficam guardadas', async (t) => {
  await turnOnAutomatic();
  await addVariant('sache', { productName: 'Sachê Gato 85g', costPrice: 3, stockQty: 0 });
  const box = { code: 'SACHE', name: 'SACHE GATO', unit: 'CX', qty: 1, price: 36 };
  const bale = { ...box, unit: 'FD', price: 144 };
  const answers = [12, 48].map((unitsPerPackage, itemIndex) => ({ itemIndex, target: 'sache', unitsPerPackage }));
  assert.equal((await enter({ xml: noteXml(120, [box, bale]) }, answers)).status, 201);
  await nextPass(t, () => arrive(121, [box, bale]));
  const next = keyOf(121);
  assert.equal(entryOf(next).importedToStock, true, JSON.stringify(entryOf(next).stockQuestions));
  assert.equal(read('productVariants/sache').stockQty, 120);
});

test('COM-33: a compra que entrou responde com sucesso mesmo que o registro de auditoria falhe', async () => {
  await addVariant('tapete');
  h.db.failNextCommitPathSubstring = 'auditLogs';
  const done = await enter({ xml: noteXml(122, [{ name: 'Tapete', qty: 3, price: 10 }]) }, [{ itemIndex: 0, target: 'tapete', unitsPerPackage: 1 }]);
  assert.equal(done.status, 201, done.text);
  assert.equal(read('productVariants/tapete').stockQty, 8);
});

test('COM-34: saco fechado de 1 kg cobrado por quilo entra por unidade, e a nota seguinte segue a escolha', async (t) => {
  await turnOnAutomatic();
  const line = { code: 'ALP1', name: 'ALPISTE 1KG', unit: 'KG', qty: 10, price: 8 };
  assert.equal((await enter({ xml: noteXml(123, [line]) }, [{ itemIndex: 0, target: 'new', unitsPerPackage: 1, isSealed: true }])).status, 201);
  const sealed = variantNamed('ALPISTE 1KG');
  assert.deepEqual([sealed.isBulk, sealed.packWeightKg, sealed.label, sealed.stockQty, sealed.costPrice], [false, 1, 'UN', 10, 8]);
  await nextPass(t, () => arrive(124, [line]));
  const next = keyOf(124);
  assert.equal(entryOf(next).importedToStock, true, JSON.stringify(entryOf(next).stockQuestions));
  assert.equal(variantNamed('ALPISTE 1KG').stockQty, 20);
});
