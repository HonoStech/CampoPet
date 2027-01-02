/**
 * Impostos por item: a loja confirma a tabela uma vez, e daí em diante cada produto recebe os seus sem ninguém digitar.
 * Nada vale antes da confirmação, e o ajuste que a loja fez em um produto nunca é desfeito pelo sistema.
 */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach, type TestContext } from 'node:test';
import type { FiscalAutomationTerm, FiscalJobView, Product, TaxChoiceScope, TaxSetup, TaxSetupPreview, TaxSetupStatus } from '../../src/types/domain.ts';
import { suggestTaxSetup } from '../../src/lib/itemTaxes.ts';
import { readXmlBlock, readXmlTag } from '../support/fakeGov.ts';
import { makeValidAccessKey, startFiscalIntegrationHarness, SYNTHETIC_ORG_1, SYNTHETIC_STORE_1, SYNTHETIC_STORE_1_CNPJ, SYNTHETIC_TOKENS, type FiscalIntegrationHarness } from './harness.ts';

type Json = Record<string, unknown>;
type Role = keyof typeof SYNTHETIC_TOKENS;

const S = `stores/${SYNTHETIC_STORE_1}`;
const REGISTER = 'reg_impostos';
const MINUTE = 60_000;
let h: FiscalIntegrationHarness;
let queue: typeof import('../../server/fiscalQueue.ts');
let capture: typeof import('../../server/inboundCapture.ts');
let seq = 0;

before(async () => {
  h = await startFiscalIntegrationHarness();
  queue = await import('../../server/fiscalQueue.ts');
  capture = await import('../../server/inboundCapture.ts');
});
after(() => h.close());
beforeEach(async () => {
  await h.resetAndSeed();
  for (const id of ['prod_racao_01', 'prod_entrada_cfop', 'prod_sem_ncm']) await h.db.doc(`${S}/products/${id}`).delete();
  await h.db.doc(`${S}/registerSessions/${REGISTER}`).set({
    id: REGISTER, organizationId: SYNTHETIC_ORG_1, storeId: SYNTHETIC_STORE_1, registerName: 'Caixa', operatorUid: 'uid_cashier_s1',
    operatorName: 'Caixa Alpha', status: 'open', openingFloatBrl: 50, expectedCashBrl: 50, totalSalesBrl: 0, salesCount: 0, movements: [], openedAt: new Date().toISOString(),
  });
});

const call = (method: string, path: string, body?: Json, role: Role = 'adminS1') => h.request(method, path, { token: SYNTHETIC_TOKENS[role], body });
const api = (method: string, path: string, body?: Json, role?: Role) => call(method, `/api/${S}/fiscal${path}`, body, role);
const read = (path: string) => h.db.dumpDoc(`${S}/${path}`) as Json;
const productOf = (id: string) => read(`products/${id}`) as unknown as Product;
const records = (collection: string) => h.db.listEntries(`${S}/${collection}`, false).map((e) => ({ id: e.path.split('/').pop()!, ...(e.data as Json) }) as Json);
const setFiscal = (data: Json) => h.db.doc(`${S}/settings/fiscal`).set(data, { merge: true });
const savedSetup = () => read('settings/fiscal').taxSetup as TaxSetup;

async function addProduct(id: string, data: Json = {}) {
  await h.db.doc(`${S}/products/${id}`).set({ name: `Produto ${id}`, ncm: '42010090', active: true, supplier: '', restrictionType: 'livre', ...data });
  await h.db.doc(`${S}/productVariants/v_${id}`).set({
    productId: id, productName: String(data.name ?? `Produto ${id}`), label: 'UN', sku: id, barcode: '', isBulk: false, costPrice: 10, salePrice: 100, marginPercent: 90,
    stockQty: 50, reservedQty: 0, active: true,
  });
}

const draftOf = (patch: Json = {}) => ({ ...suggestTaxSetup(), ...patch }) as Json;
const REGULAR = { profit: 'presumido', icmsPercent: 18 };
/** O que a tela de configurações grava para quem digita os códigos no regime regular. */
async function goRegular() {
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  await h.db.doc(`${S}/settings/main`).set({ ibsRatePercent: 0.1, cbsRatePercent: 0.9 }, { merge: true });
}
async function preview(patch: Json = {}, includeExisting = true) {
  const res = await api('POST', '/tax-setup/preview', { draft: draftOf(patch), includeExisting });
  assert.equal(res.status, 200, res.text);
  return res.json?.preview as TaxSetupPreview;
}
const confirm = (shown: TaxSetupPreview, body: Json = {}, role?: Role) =>
  api('PUT', '/tax-setup', { draft: draftOf(), includeExisting: true, termHash: shown.hash, confirmations: shown.confirmations.map(() => true), declaredName: 'Maria da Silva', ...body }, role);
async function configure(patch: Json = {}, includeExisting = true) {
  const res = await confirm(await preview(patch, includeExisting), { draft: draftOf(patch), includeExisting });
  assert.equal(res.status, 200, res.text);
  return res.json as Json;
}
const status = async (role?: Role) => (await api('GET', '/tax-setup', undefined, role)).json?.status as TaxSetupStatus;
const adjust = (productId: string, scope: TaxChoiceScope, choice: Json = {}, role?: Role, ncm?: string) => api('PUT', `/products/${productId}/taxes`, { scope, choice, ncm }, role);

const nfce = (...products: string[]) =>
  api('POST', '/nfce/emit', {
    clientTransactionId: `imp-${++seq}`, paymentMethod: 'pix',
    items: products.map((id) => ({ productId: id, variantId: `v_${id}`, name: productOf(id).name, unit: 'UN', qty: 1, unitPrice: 100 })),
  });
/** Tag do item na última nota enviada. */
const sent = (tag: string, block = 'det') => readXmlTag(readXmlBlock(h.gov.lastNote, block), tag);
/** Os códigos do primeiro item da nota, ou o erro que a impediu de sair. */
async function sentTaxes(productId: string): Promise<string[]> {
  const res = await nfce(productId);
  if (res.status !== 201 && res.status !== 200) return [String(res.json?.error)];
  return [sent('CSOSN') || sent('CST', 'ICMS'), sent('CFOP'), sent('CEST'), sent('pICMS'), sent('CST', 'PIS'), sent('pPIS'), sent('pCOFINS'), sent('cClassTrib')].map((v) => v ?? '');
}

async function turnOn(kind: 'issue' | 'inbound') {
  const triggers = { counter: true, delivery: true, pickup: true };
  const term = (await api('POST', `/automation/${kind}/term`, { triggers })).json?.term as FiscalAutomationTerm;
  const res = await api('PUT', `/automation/${kind}`, { enabled: true, triggers, termHash: term.hash, confirmations: term.confirmations.map(() => true), declaredName: 'Maria da Silva' });
  assert.equal(res.status, 200, res.text);
}
const sell = (productId: string) =>
  call('POST', '/api/pdv/sync-sale', {
    storeId: SYNTHETIC_STORE_1, registerSessionId: REGISTER, clientTransactionId: `venda-imposto-${++seq}`, paymentMethod: 'dinheiro', items: [{ variantId: `v_${productId}`, qty: 1 }],
  }, 'cashierS1');
const orderOf = (res: { json: Json | null }) => read(`orders/${String((res.json?.order as Json).id)}`);
const jobs = async () => (await api('GET', '/jobs')).json?.jobs as FiscalJobView[];

function skipTime(t: TestContext, ms: number) {
  const now = Date.now() + ms;
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date'], now });
}

/** Ainda com PIS e COFINS na nota: a partir de 01/03/2027 a CBS toma o lugar deles. */
const inTestYear = (t: TestContext) => t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-20T15:00:00Z') });

test('IMP-01: sem a tabela confirmada a venda é feita e a nota espera dizendo o que falta; depois, sai sozinha', async () => {
  await turnOn('issue');
  await addProduct('coleira', { taxByTable: true });
  await addProduct('sem_ncm', { name: 'Brinquedo novo', ncm: '', taxByTable: true });
  const [first, second] = [await sell('coleira'), await sell('sem_ncm')];
  assert.deepEqual([first.status, second.status], [201, 201], first.text + second.text);
  const waiting = await jobs();
  assert.deepEqual(waiting.map((j) => j.status), ['needs_action', 'needs_action']);
  for (const job of waiting) assert.match(String(job.lastError), /ainda não confirmou a tabela de impostos.*Hub Fiscal > Impostos/);
  assert.equal(h.gov.count('autorizacao'), 0, 'imposto sugerido não vai para a SEFAZ');

  assert.equal((await configure()).resumedCount, 2);
  await queue.runDueFiscalJobs('corr_teste', { limit: 10 });
  assert.equal(orderOf(first).fiscalDocStatus, 'authorized');
  const [left] = await jobs();
  assert.match(String(left.lastError), /Brinquedo novo.*NCM de 8 dígitos/);

  // A gerente completa o NCM na própria tela de impostos, e a nota parada volta para a fila.
  assert.equal((await status('managerS1')).impact!.pending[0].text, 'Falta o NCM de 8 dígitos.');
  const fixed = await adjust('sem_ncm', 'produto', {}, 'managerS1', '9503.00.99');
  assert.equal(fixed.status, 200, fixed.text);
  assert.equal(productOf('sem_ncm').ncm, '95030099');
  await queue.runDueFiscalJobs('corr_teste', { limit: 10 });
  assert.deepEqual([orderOf(second).fiscalDocStatus, (await jobs()).length], ['authorized', 0]);
});

test('IMP-02: só o proprietário confirma, com tudo marcado e nome completo, e exatamente a tabela que viu', async () => {
  const shown = await preview();
  for (const role of ['managerS1', 'cashierS1', 'stockistS1', 'customerS1', 'adminS2'] as const) {
    assert.equal((await confirm(shown, {}, role)).status, 403, role);
  }
  assert.deepEqual([(await api('GET', '/tax-setup', undefined, 'cashierS1')).status, (await api('GET', '/tax-setup', undefined, 'managerS1')).status], [403, 200]);
  await h.db.doc('users/uid_admin_s2').set({ role: 'super_admin' }, { merge: true });
  assert.equal((await confirm(shown, {}, 'adminS2')).status, 403, 'a equipe da plataforma não assina pela loja');

  const refused = async (body: Json) => (await confirm(shown, body)).json?.error;
  assert.equal(await refused({ confirmations: shown.confirmations.map((_, i) => i > 0) }), 'FISCAL_CONSENT_REQUIRED');
  assert.equal(await refused({ confirmations: [true] }), 'FISCAL_CONSENT_REQUIRED');
  assert.equal(await refused({ declaredName: 'Maria' }), 'FISCAL_CONSENT_NAME_REQUIRED');
  assert.equal(await refused({ draft: draftOf({ newProducts: { active: true, markupPercent: 50 } }) }), 'FISCAL_CONSENT_TERM_CHANGED');
  assert.equal(await refused({ includeExisting: false }), 'FISCAL_CONSENT_TERM_CHANGED');
  await setFiscal({ taxRegime: 'mei', crt: '4' });
  assert.equal(await refused({}), 'FISCAL_CONSENT_TERM_CHANGED', 'o regime mudou depois da prévia');
  await setFiscal({ taxRegime: 'simples_nacional', crt: '1' });
  assert.deepEqual([savedSetup(), records('taxSetupVersions').length], [undefined, 0]);

  const done = await confirm(shown);
  assert.equal(done.status, 200, done.text);
  const setup = savedSetup();
  assert.deepEqual([setup.version, setup.confirmedByName, setup.cnpj, setup.uf, setup.regime], [1, 'Maria da Silva', SYNTHETIC_STORE_1_CNPJ, 'SP', 'simples_nacional']);
  const version = read('taxSetupVersions/1');
  assert.deepEqual([version.uid, version.role, version.action, (version.signature as Json).confirmations], ['uid_admin_s1', 'admin', 'confirmed', shown.confirmations]);
  assert.deepEqual(version.setup, setup);
  assert.match(String(records('auditLogs').find((a) => a.action === 'fiscal.tax_setup.confirmed')?.summary), /versão 1, confirmada por Maria da Silva/);
  const config = (done.json?.config as Json).taxSetup as TaxSetup;
  assert.equal(config.version, 1);
  // Outra pessoa com a mesma prévia aberta não assina por cima.
  assert.equal(await refused({}), 'FISCAL_CONSENT_TERM_CHANGED');
});

test('IMP-03: o regime regular precisa dizer lucro e ICMS do estado; o que falta aparece antes de assinar', async () => {
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  const shown = await preview();
  assert.match(shown.problems.join(' '), /lucro presumido ou do lucro real.*alíquota interna de ICMS/);
  assert.equal((await confirm(shown)).json?.error, 'FISCAL_TAX_SETUP_INVALID');
  assert.equal(savedSetup(), undefined);
  const incomplete = await preview({ groups: {} });
  assert.match(incomplete.problems.join(' '), /Ração e petisco de cão e gato: falta responder/);
});

test('IMP-04: os produtos já cadastrados entram na tabela sem mudar o que a loja escreveu de propósito', async (t) => {
  inTestYear(t);
  await addProduct('racao', { ncm: '23091000', csosn: '102', cfop: '5102' });
  await addProduct('xampu', { ncm: '33051000', csosn: '500', cfop: '5405', cest: '2001700', monofasicoPisCofins: true });
  await addProduct('remedio', { ncm: '30049099', csosn: '102', cfop: '5102' });
  await addProduct('imune', { ncm: '49019900', csosn: '300', cfop: '5102' });
  await addProduct('credito', { ncm: '42010090', csosn: '201', cfop: '5405' });
  await addProduct('fabricado', { ncm: '23091000', csosn: '102', cfop: '5101' });
  await addProduct('compra', { ncm: '42010090', csosn: '102', cfop: '1102' });
  const sold = ['racao', 'imune', 'fabricado', 'compra'];
  const before = [];
  for (const id of sold) before.push(await sentTaxes(id));
  assert.equal((await sentTaxes('xampu'))[4], '04');

  const { impact } = await preview();
  assert.deepEqual([impact.byTableTotal, impact.typedTotal, impact.changedTotal], [5, 2, 2]);
  assert.match(impact.review.find((p) => p.id === 'xampu')!.text, /higiene de animal não é monofásica/);
  assert.deepEqual([impact.changes[0].names, impact.changes[0].before, impact.changes[0].after], [
    ['Produto remedio'], 'CSOSN 102 · CFOP 5102 · PIS/COFINS tributado', 'CSOSN 102 · CFOP 5102 · PIS/COFINS já pago na indústria (monofásico)',
  ]);
  assert.deepEqual(impact.outside.map((p) => [p.id, p.text]), [
    ['credito', 'Usa o CSOSN 201, que a tabela não produz.'],
    ['fabricado', 'Usa o CFOP 5101, que a tabela não produz.'],
  ]);
  assert.equal((await configure()).joinedCount, 5);
  assert.deepEqual([productOf('credito').taxByTable, productOf('fabricado').taxByTable], [undefined, undefined]);
  assert.deepEqual([productOf('xampu').stPaid, productOf('xampu').stPaidFrom, productOf('imune').taxChoice], [true, 'cadastro anterior', { ncm: '49019900', situation: '300' }]);
  const afterwards = [];
  for (const id of sold) afterwards.push(await sentTaxes(id));
  assert.deepEqual(afterwards, before, 'a nota destes produtos sai igual');
  assert.equal((await sentTaxes('remedio'))[4], '04', 'o medicamento passa a sair como monofásico');
  assert.equal((await sentTaxes('xampu'))[4], '49', 'o xampu de animal deixa de sair como monofásico');
});

test('IMP-05: sem incluir os cadastrados, eles ficam como estão; incluir depois continua de onde parou, mesmo com centenas', async () => {
  for (let i = 0; i < 450; i += 1) await h.db.doc(`${S}/products/p${i}`).set({ name: `Item ${i}`, ncm: '42010090', csosn: '102', cfop: '5102', active: true });
  assert.equal((await configure({}, false)).joinedCount, 0);
  assert.equal(records('products').filter((p) => p.taxByTable).length, 0);
  h.db.failNextCommitPathSubstring = 'products/p449';
  const shown = await preview();
  assert.equal((await confirm(shown)).status, 500, 'o banco caiu no meio');
  const joined = records('products').filter((p) => p.taxByTable).length;
  assert.ok(joined > 0 && joined < 450, `${joined} entraram antes da queda`);
  assert.equal((await configure()).joinedCount, 450 - joined);
  assert.equal(savedSetup().version, 3);
  assert.equal((await status()).impact!.typedTotal, 0);
});

test('IMP-06: da nota do fornecedor até a venda, os impostos vão sozinhos, na primeira compra e nas seguintes', async (t) => {
  await configure({ newProducts: { active: true, markupPercent: 100 } });
  await turnOn('inbound');
  await turnOn('issue');
  const note = (number: number, icms: string) => {
    const key = makeValidAccessKey({ cnpj14: '12345678000195', model: '55', number });
    const issued = `${new Date(Date.now() - 180 * MINUTE).toISOString().slice(0, 19)}-03:00`;
    h.gov.inbound.push({
      schema: 'procNFe_v4.00',
      xml: `<?xml version="1.0"?><nfeProc versao="4.00"><NFe><infNFe Id="NFe${key}" versao="4.00"><ide><nNF>${number}</nNF><dhEmi>${issued}</dhEmi></ide><emit><CNPJ>12345678000195</CNPJ><xNome>Atacado Pet</xNome></emit><dest><CNPJ>${SYNTHETIC_STORE_1_CNPJ}</CNPJ></dest><det nItem="1"><prod><cProd>X1</cProd><cEAN>7891234567895</cEAN><xProd>Xampu Neutro 500ml</xProd><NCM>33051000</NCM><CEST>2001700</CEST><CFOP>5405</CFOP><uCom>UN</uCom><qCom>10</qCom><vUnCom>8</vUnCom><vProd>80.00</vProd><cEANTrib>7891234567895</cEANTrib><uTrib>UN</uTrib><qTrib>10</qTrib></prod><imposto><ICMS>${icms}</ICMS></imposto></det><total><ICMSTot><vNF>80.00</vNF></ICMSTot></total></infNFe></NFe><protNFe versao="4.00"><infProt><chNFe>${key}</chNFe><cStat>100</cStat></infProt></protNFe></nfeProc>`,
    });
  };
  const arrived = () => records('productVariants').find((v) => v.productName === 'Xampu Neutro 500ml') as Json;
  note(1, '<ICMSSN500><orig>0</orig><CSOSN>500</CSOSN></ICMSSN500>');
  await capture.runDueInboundCaptures('corr_teste');
  assert.deepEqual([arrived().stockQty, arrived().salePrice, arrived().active], [10, 16, true]);

  const buy = () => call('POST', '/api/pdv/sync-sale', {
    storeId: SYNTHETIC_STORE_1, registerSessionId: REGISTER, clientTransactionId: `venda-imposto-${++seq}`, paymentMethod: 'dinheiro', items: [{ variantId: arrived().id, qty: 1 }],
  }, 'cashierS1');
  const taxes = () => [sent('CSOSN'), sent('CFOP'), sent('CEST'), sent('NCM'), sent('CST', 'PIS')];
  assert.equal(orderOf(await buy()).fiscalDocStatus, 'authorized');
  assert.deepEqual(taxes(), ['500', '5405', '2001700', '33051000', '49']);

  skipTime(t, 61 * MINUTE);
  note(2, '<ICMSSN500><orig>0</orig><CSOSN>500</CSOSN></ICMSSN500>');
  await capture.runDueInboundCaptures('corr_teste');
  assert.deepEqual([arrived().stockQty, records('products').length], [19, 1], 'a segunda compra cai no mesmo produto');
  assert.equal(orderOf(await buy()).fiscalDocStatus, 'authorized');
  assert.deepEqual([...taxes(), (await jobs()).length], ['500', '5405', '2001700', '33051000', '49', 0]);
});

test('IMP-07: no regime regular a venda usa a alíquota do estado da loja, não os 12% da compra de outro estado', async (t) => {
  inTestYear(t);
  await goRegular();
  await addProduct('coleira', { csosn: '00', cfop: '5102', icmsPercent: 12, pisPercent: 0.65, cofinsPercent: 3, ibsCbsClass: '000001' });
  await addProduct('racao', { ncm: '23091000', csosn: '00', cfop: '5102', icmsPercent: 7.5 });
  await addProduct('isento', { ncm: '12099100', csosn: '40', cfop: '5102' });
  assert.deepEqual((await sentTaxes('coleira')).slice(0, 4), ['00', '5102', '', '12.0000']);
  const { impact } = await preview(REGULAR);
  assert.match(impact.changes[0].before + impact.changes[0].after, /ICMS 12% .*ICMS 18% /);
  assert.match(impact.review.find((p) => p.id === 'coleira')!.text, /tinha ICMS de 12%, comum em venda entre estados. A tabela usa 18%/);
  await configure(REGULAR);
  assert.deepEqual(await sentTaxes('coleira'), ['00', '5102', '', '18.0000', '01', '0.6500', '3.0000', '000001']);
  assert.equal((await sentTaxes('racao'))[3], '7.5000', 'uma alíquota que não é de venda entre estados fica como a loja escreveu');
  assert.deepEqual((await sentTaxes('isento')).slice(0, 5), ['40', '5102', '', '', '06']);

  // Trocar para o lucro real muda o PIS e a COFINS de todos de uma vez.
  await configure({ ...REGULAR, profit: 'real' });
  assert.deepEqual((await sentTaxes('coleira')).slice(3), ['18.0000', '01', '1.6500', '7.6000', '000001']);
});

test('IMP-08: ajuste no produto é dele e resiste a tudo; ajuste por NCM vale para os outros e só o dono faz', async () => {
  for (const id of ['a', 'b', 'c']) await addProduct(id, { ncm: '33059000', csosn: '102', cfop: '5102' });
  await configure();
  assert.equal((await adjust('a', 'produto', { icms: 'st_paga', cest: '2002100' }, 'managerS1')).status, 200);
  for (const role of ['cashierS1', 'stockistS1', 'customerS1'] as const) assert.equal((await adjust('a', 'produto', {}, role)).status, 403, role);
  assert.equal((await adjust('b', 'ncm', { pisCofins: 'monofasico' }, 'managerS1')).json?.error, 'FISCAL_TAX_OWNER_ONLY');
  assert.equal((await adjust('b', 'ncm', { pisCofins: 'monofasico' })).status, 200);
  const setup = savedSetup();
  assert.deepEqual([setup.version, setup.ncmRules, setup.confirmedByName], [2, [{ ncm: '33059000', pisCofins: 'monofasico' }], 'Maria da Silva']);
  assert.deepEqual([read('taxSetupVersions/2').action, read('taxSetupVersions/2').uid], ['ncm_rule', 'uid_admin_s1']);
  assert.deepEqual([(await sentTaxes('b'))[4], (await sentTaxes('c'))[4]], ['04', '04']);
  assert.deepEqual((await sentTaxes('a')).slice(0, 3), ['500', '5405', '2002100']);

  // Nova tabela dizendo outra coisa para a categoria: o produto ajustado não muda.
  const groups = { ...suggestTaxSetup().groups, higiene_pet: { icms: 'normal' } };
  await configure({ groups, ncmRules: setup.ncmRules });
  assert.deepEqual((await sentTaxes('a')).slice(0, 3), ['500', '5405', '2002100']);

  // Tirar o ajuste devolve o produto à regra do NCM; tirar a regra devolve todos à tabela.
  assert.equal((await adjust('a', 'produto')).status, 200);
  assert.equal(productOf('a').taxChoice, undefined);
  assert.deepEqual([(await sentTaxes('a'))[0], (await sentTaxes('a'))[4]], ['102', '04']);
  assert.equal((await adjust('a', 'ncm')).status, 200);
  assert.deepEqual([savedSetup().ncmRules, (await sentTaxes('c'))[4]], [[], '49']);
  const wrong = await adjust('a', 'produto', { icms: 'reduzida' });
  assert.deepEqual([wrong.status, wrong.json?.error], [422, 'FISCAL_TAX_CHOICE_INVALID'], 'redução não existe no Simples');
  assert.equal((await adjust('sumiu', 'produto')).status, 404);
  assert.equal((await api('PUT', '/products/a/taxes', { scope: 'todos' })).status, 400);
});

test('IMP-09: mudou o regime, o estado ou o CNPJ: a tabela para de valer até o dono confirmar de novo', async (t) => {
  await addProduct('coleira', { taxByTable: true });
  await addProduct('digitado', { csosn: '102', cfop: '5102', icmsPercent: 18, ibsCbsClass: '000001' });
  await configure({}, false);
  assert.equal((await sentTaxes('coleira'))[0], '102');
  await goRegular();
  assert.deepEqual(await sentTaxes('coleira'), ['FISCAL_TAX_SETUP_REQUIRED']);
  assert.equal((await sentTaxes('digitado'))[0], '00', 'quem usa códigos digitados não depende da tabela');
  assert.match((await status()).problem, /regime tributário da loja mudou/);
  assert.equal((await adjust('coleira', 'produto', { purpose: 'pet' })).json?.error, 'FISCAL_TAX_SETUP_REQUIRED');
  await configure(REGULAR);
  assert.deepEqual((await sentTaxes('coleira')).slice(0, 4), ['00', '5102', '', '18.0000']);

  assert.equal((await status()).isReviewDue, false);
  skipTime(t, 200 * 24 * 60 * MINUTE);
  assert.equal((await status()).isReviewDue, true, 'seis meses depois, a loja é lembrada de conferir');
});

test('IMP-10: voltar aos códigos digitados não muda a nota, e a loja passa a editá-los', async (t) => {
  inTestYear(t);
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  await addProduct('xampu', { ncm: '33051000', taxByTable: true, stPaid: true, cest: '2001700' });
  await addProduct('semente', { ncm: '12099100', taxByTable: true });
  await configure({ ...REGULAR, profit: 'real' });
  const before = [await sentTaxes('xampu'), await sentTaxes('semente')];
  assert.deepEqual([before[0][0], before[1][4]], ['60', '06']);
  for (const id of ['xampu', 'semente']) assert.equal((await adjust(id, 'digitado', {}, 'managerS1')).status, 200);
  assert.deepEqual([productOf('xampu').taxByTable, productOf('xampu').csosn, productOf('xampu').cfop], [false, '60', '5405']);
  assert.deepEqual([await sentTaxes('xampu'), await sentTaxes('semente')], before);
  // De volta à tabela, também sem mudar nada.
  for (const id of ['xampu', 'semente']) assert.equal((await adjust(id, 'produto')).status, 200);
  assert.deepEqual([await sentTaxes('xampu'), await sentTaxes('semente')], before);
});

test('IMP-11: o MEI não configura nada: a venda já sai com os códigos dele', async () => {
  await setFiscal({ taxRegime: 'mei', crt: '4' });
  await addProduct('coleira', { taxByTable: true });
  await addProduct('xampu', { ncm: '33051000', csosn: '500', cfop: '5405', cest: '2001700' });
  assert.deepEqual((await sentTaxes('coleira')).slice(0, 2), ['102', '5102']);
  const now = await status();
  assert.deepEqual([now.problem, now.setup?.version, now.impact?.pendingTotal], ['', 0, 0]);
  assert.equal((await adjust('coleira', 'ncm', { group: 'geral' })).json?.error, 'FISCAL_TAX_SETUP_REQUIRED');
  const shown = await preview();
  assert.ok(!shown.confirmations.some((text) => text.includes('sublimite')));
  await configure();
  assert.deepEqual((await sentTaxes('xampu')).slice(0, 2), ['102', '5102']);
});

test('IMP-12: ao entrar na tabela pela tela do produto, vale o ajuste enviado; só a prova do ICMS-ST vem do cadastro', async () => {
  await configure({}, false);
  for (const id of ['isento', 'comum']) await addProduct(id, { csosn: '103', cfop: '5102' });
  await addProduct('xampu', { ncm: '33051000', csosn: '500', cfop: '5405', cest: '2001700' });
  assert.equal((await sentTaxes('comum'))[0], '103', 'antes, a nota usa o código digitado');
  assert.equal((await adjust('isento', 'produto', { situation: '103' })).status, 200);
  assert.equal((await adjust('comum', 'produto', {})).status, 200);
  assert.equal((await adjust('xampu', 'produto', {})).status, 200);
  assert.deepEqual([(await sentTaxes('isento'))[0], (await sentTaxes('comum'))[0]], ['103', '102']);
  assert.deepEqual((await sentTaxes('xampu')).slice(0, 3), ['500', '5405', '2001700']);
  assert.deepEqual([productOf('comum').taxChoice, productOf('xampu').stPaid], [undefined, true]);
});

test('IMP-13: em 2027 o regime regular inclui IBS/CBS na base do ICMS por padrão e exige confirmação assinada para excluir', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-03-05T15:00:00Z') });
  await goRegular();
  await addProduct('coleira', { taxByTable: true });

  // Padrão: sem opt-out, não aparece o termo de exclusão e a nota inclui IBS/CBS na base do ICMS.
  const defaultPreview = await preview(REGULAR);
  assert.ok(!defaultPreview.confirmations.some((c) => c.includes('excluir IBS e CBS da base de cálculo do ICMS')));
  await configure(REGULAR);
  const resDefault = await nfce('coleira');
  assert.equal(resDefault.status, 201, resDefault.text);
  assert.equal(Number(sent('vBC', 'ICMS')), 100, 'base do ICMS inclui IBS/CBS por padrão');
  assert.equal(readXmlTag(h.gov.lastNote, 'infAdFisco'), '');

  // Opt-out assinado com número de processo: exige confirmação explícita e exclui IBS/CBS da base do ICMS.
  const proc = '0000000-00.2026.8.26.0000';
  const optOutPatch = { ...REGULAR, excludeIbsCbsFromIcmsBase: true, icmsBaseProcessNumber: proc };
  const optOutPreview = await preview(optOutPatch);
  assert.ok(
    optOutPreview.confirmations.some((c) => c.includes('excluir IBS e CBS da base de cálculo do ICMS') && c.includes(proc)),
    `confirmação ausente: ${optOutPreview.confirmations.join(' | ')}`,
  );
  await configure(optOutPatch);
  const saved = savedSetup();
  assert.deepEqual([saved.excludeIbsCbsFromIcmsBase, saved.icmsBaseProcessNumber], [true, proc]);
  const version = read(`taxSetupVersions/${saved.version}`);
  assert.ok(((version.signature as Json).confirmations as string[]).some((c) => c.includes(proc)));

  const resOptOut = await nfce('coleira');
  assert.equal(resOptOut.status, 201, resOptOut.text);
  const vProd = Number(sent('vProd'));
  assert.equal(Number(sent('vBC', 'ICMS')), vProd, 'com opt-out, base do ICMS não inclui IBS/CBS');
  assert.ok(readXmlTag(h.gov.lastNote, 'infAdFisco').includes(proc));
});

test('IMP-14: produto com base reduzida (CST 20) não pode voltar aos códigos digitados sem perder a redução', async () => {
  await goRegular();
  await addProduct('insumo', { ncm: '23099090', taxByTable: true });
  const groups = { ...suggestTaxSetup().groups, racao_producao: { icms: 'reduzida', icmsReductionPercent: 60 } };
  await configure({ ...REGULAR, groups });
  const res = await adjust('insumo', 'digitado', {}, 'managerS1');
  assert.deepEqual([res.status, res.json?.error], [422, 'FISCAL_TAX_CHOICE_INVALID'], res.text);
  assert.equal(productOf('insumo').taxByTable, true);
});

test('IMP-15: produto com FCP ou código de benefício não volta aos códigos digitados, que não guardam os dois', async () => {
  await goRegular();
  await addProduct('coleira', { taxByTable: true });
  await addProduct('isento', { ncm: '23091000', taxByTable: true });
  const { groups } = suggestTaxSetup();
  await configure({ ...REGULAR, fcpPercent: 2, groups: { ...groups, racao_pet: { icms: 'isento', cBenef: 'SP070001' } } });
  for (const [id, reason] of [['coleira', /FCP/], ['isento', /benefício/]] as const) {
    const res = await adjust(id, 'digitado', {}, 'managerS1');
    assert.deepEqual([res.status, res.json?.error], [422, 'FISCAL_TAX_CHOICE_INVALID'], res.text);
    assert.match(String(res.json?.message), reason);
    assert.equal(productOf(id).taxByTable, true);
  }
});

test('IMP-16: ao voltar para a tabela, o ajuste antigo não derruba o código novo, e a prova do ICMS-ST continua a mesma', async () => {
  await configure({}, false);
  await addProduct('comum', { taxByTable: false, csosn: '102', cfop: '5102', taxChoice: { ncm: '42010090', situation: '400' } });
  await addProduct('xampu', { ncm: '33051000', taxByTable: false, csosn: '500', cfop: '5405', cest: '2001700', stPaid: true, stPaidFrom: 'NF-e 77 de Distribuidora' });
  await configure();
  assert.deepEqual([productOf('comum').taxByTable, productOf('comum').taxChoice, (await sentTaxes('comum'))[0]], [true, undefined, '102']);
  assert.deepEqual([productOf('xampu').stPaid, productOf('xampu').stPaidFrom], [true, 'NF-e 77 de Distribuidora']);
});

test('IMP-17: a loja completa os impostos, e volta para a fila toda nota que esperava por eles, sem limite de 200', async () => {
  const job = (n: number, code: string) =>
    h.db.doc(`fiscalJobs/${SYNTHETIC_STORE_1}__p${String(n).padStart(3, '0')}`).set({ storeId: SYNTHETIC_STORE_1, orderId: `p${n}`, kind: 'issue', status: 'needs_action', attempts: 1, lastErrorCode: code, nextAttemptAtMs: null, createdAtMs: n });
  for (let n = 0; n < 230; n += 1) await job(n, n < 210 ? '539' : 'FISCAL_ITEM_TAX_PENDING');
  assert.equal(await queue.resumeTaxJobs(SYNTHETIC_STORE_1), 20);
});
