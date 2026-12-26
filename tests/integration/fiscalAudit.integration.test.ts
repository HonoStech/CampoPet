/**
 * Auditoria fiscal: regime/UF, CST x CSOSN, numeração, credencial recusada, eventos SEFAZ,
 * webhooks, notas de entrada, devolução e contrato oficial da Notaas (platform.notaas.com.br).
 */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach, type TestContext } from 'node:test';
import {
  buildSupplierNfeXml,
  makeValidAccessKey,
  startFiscalIntegrationHarness,
  SYNTHETIC_ORG_1,
  SYNTHETIC_STORE_1,
  SYNTHETIC_STORE_1_CNPJ,
  SYNTHETIC_TOKENS,
  type FiscalIntegrationHarness,
  type RecordedNotaasRequest,
} from './harness.ts';

import { splitIbsRate } from '../../server/notaasPlatformContract.ts';

type Json = Record<string, unknown>;

let h: FiscalIntegrationHarness;
const S = `stores/${SYNTHETIC_STORE_1}`;
const API = `/api/stores/${SYNTHETIC_STORE_1}/fiscal`;
const VALID_CPF = '52998224725';
const VALID_CNPJ = '45997418000153';

before(async () => {
  h = await startFiscalIntegrationHarness();
});
beforeEach(async () => {
  delete process.env.NOTAAS_API_CONTRACT;
  process.env.FISCAL_EMIT_POLL_INTERVAL_MS = '1';
  await h.resetAndSeed();
});
after(async () => {
  delete process.env.NOTAAS_API_CONTRACT;
  delete process.env.FISCAL_EMIT_POLL_INTERVAL_MS;
  await h.close();
});

function item(overrides: Json = {}): Json {
  return { productId: 'prod_racao_01', variantId: 'var_racao_01', name: 'Ração Premium 15kg', ncm: '23091000', cfop: '5102', unit: 'UN', qty: 1, unitPrice: 150, ...overrides };
}
const admin = SYNTHETIC_TOKENS.adminS1;
const post = (path: string, body: Json, token: string = admin) => h.request('POST', `${API}${path}`, { token, body });
const nfce = (body: Json) => post('/nfce/emit', { paymentMethod: 'pix', items: [item()], ...body });
const nfe = (body: Json) => post('/nfe/emit', { paymentMethod: 'boleto', customerName: 'Cliente Teste', customerDocument: VALID_CPF, items: [item()], ...body });
const sent = (pathname: string) => h.mockNotaas.requests.filter((r) => r.method === 'POST' && r.pathname === pathname);
const settings = async () => (await h.db.doc(`${S}/settings/fiscal`).get()).data() as Json;
const setFiscal = (patch: Json) => h.db.doc(`${S}/settings/fiscal`).update(patch);
const docOf = (res: { json: Json | null }) => res.json?.document as Json;

/** Responde JSON para as rotas informadas e deixa o restante com o mock padrão. */
function stub(routes: Record<string, (r: RecordedNotaasRequest) => { status?: number; body: unknown } | null>) {
  h.mockNotaas.setHandler((req, res, next) => {
    const out = routes[`${req.method} ${req.pathname}`]?.(req);
    if (!out) return next();
    res.writeHead(out.status ?? 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out.body));
  });
}

/** Data em que valem as alíquotas de teste de IBS/CBS (0,1% e 0,9%). */
const ANO_TESTE = '2026-12-10T15:00:00Z';

/** Congela só a data; temporizadores e rede seguem normais. */
function at(t: TestContext, iso: string) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(iso) });
}

async function seedDoc(id: string, overrides: Json = {}) {
  await h.db.doc(`${S}/fiscalDocuments/${id}`).set({
    id, organizationId: SYNTHETIC_ORG_1, storeId: SYNTHETIC_STORE_1, orderOrSaleId: `sale_${id}`, model: '55', serie: '001', number: 40,
    accessKey: makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '55', number: 40 }), protocol: '135260000000040', status: 'authorized',
    environment: 'homologation', provider: 'notaas', externalId: `ext_${id}`, externalRef: `ref_${id}`, customerName: 'Cliente', customerDocument: '',
    totalBrl: 100, xmlContent: '', danfeSummary: '', issuedAt: '2026-10-10T12:00:00.000Z', ...overrides,
  });
}

// ----------------------------------------------------------------------------
// Regime tributário, UF e tributos
// ----------------------------------------------------------------------------

test('FIS-01: regime e UF da nota são os mesmos exibidos na configuração', async (t) => {
  at(t, ANO_TESTE);
  await setFiscal({ taxRegime: '', crt: '', uf: '' });
  await h.db.doc(S).update({ taxRegime: 'regime_regular', cityUf: 'Uberlândia / MG' });
  await h.db.doc(`${S}/products/prod_racao_01`).update({ csosn: '00', icmsPercent: 18 });

  const cfg = (await h.request('GET', `${API}/config`, { token: admin })).json?.config as Json;
  assert.equal(cfg.taxRegime, 'regime_regular');
  assert.equal(cfg.uf, 'MG');

  const res = await nfe({ clientTransactionId: 'fis01', customerUf: 'MG', items: [item({ ibsPercent: 0.1, cbsPercent: 0.9 })] });
  assert.equal(res.status, 201, res.text);
  const line = (sent('/v1/nfe')[0].body?.itens as Json[])[0];
  assert.equal(line.cst, '00', 'regime regular usa CST');
  assert.equal(line.csosn, undefined);
  assert.equal(line.cfop, '5102', 'operação dentro de MG é interna');

  await post('/companies/sync', {});
  const company = sent('/v1/companies')[0].body as Json;
  assert.equal(company.uf, 'MG');
  assert.equal(company.taxRegime, 'regime_regular');
  assert.equal(company.crt, '3');
});

test('FIS-02: regime regular converte CSOSN do cadastro em CST e envia a alíquota de ICMS', async (t) => {
  at(t, ANO_TESTE);
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  await h.db.doc(`${S}/products/prod_racao_01`).update({ csosn: '500', icmsPercent: 18 });
  const st = await nfce({ clientTransactionId: 'fis02a', items: [item({ ibsPercent: 0.1, cbsPercent: 0.9 })] });
  assert.equal(st.status, 201, st.text);
  assert.equal((sent('/v1/nfce')[0].body?.itens as Json[])[0].cst, '60', 'CSOSN 500 equivale a CST 60');

  await h.db.doc(`${S}/products/prod_racao_01`).update({ csosn: '102' });
  await nfce({ clientTransactionId: 'fis02b', items: [item({ ibsPercent: 0.1, cbsPercent: 0.9 })] });
  const line = (sent('/v1/nfce')[1].body?.itens as Json[])[0];
  assert.equal(line.cst, '00');
  assert.equal(line.aliquotaIcms, 18);
});

test('FIS-03: Simples Nacional nunca envia CST do regime regular nem CRT 3', async () => {
  await h.db.doc(`${S}/products/prod_racao_01`).update({ csosn: '60' });
  await nfce({ clientTransactionId: 'fis03' });
  const line = (sent('/v1/nfce')[0].body?.itens as Json[])[0];
  assert.equal(line.csosn, '500');
  assert.equal(line.cst, undefined);

  const res = await h.request('PUT', `${API}/config`, { token: admin, body: { taxRegime: 'simples_nacional', crt: '3' } });
  assert.equal((res.json?.config as Json).crt, '1');
});

test('FIS-04: cClassTrib só vai na nota quando é um código válido de 6 dígitos', async (t) => {
  at(t, ANO_TESTE);
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  await nfce({ clientTransactionId: 'fis04a', items: [item({ ibsPercent: 0.1, cbsPercent: 0.9, ibsCbsClass: 'racao_nutricao' })] });
  await nfce({ clientTransactionId: 'fis04b', items: [item({ ibsPercent: 0.1, cbsPercent: 0.9, ibsCbsClass: '000001' })] });
  const group = (i: number) => ((sent('/v1/nfce')[i].body?.itens as Json[])[0].impostos as Json).ibsCbs as Json;
  assert.equal(group(0).cClassTrib, undefined);
  assert.equal(group(1).cClassTrib, '000001');
});

// ----------------------------------------------------------------------------
// Numeração, credenciais e idempotência
// ----------------------------------------------------------------------------

test('FIS-05: credencial recusada (401) não vira rejeição da SEFAZ e preserva o número', async () => {
  stub({ 'POST /v1/nfce': () => ({ status: 401, body: { error: 'invalid api key' } }) });
  const bad = await nfce({ clientTransactionId: 'fis05' });
  assert.equal(bad.status, 503);
  assert.equal(bad.json?.error, 'FISCAL_PROVIDER_AUTH');
  assert.match(String(bad.json?.message), /chave|credencial/i);
  assert.doesNotMatch(String(bad.json?.message), /SEFAZ \[/);
  const docs = (await h.db.collection(`${S}/fiscalDocuments`).get()).docs.map((d) => d.data() as Json);
  assert.deepEqual(docs.map((d) => [d.status, d.number]), [['pending_contingency', 1]]);

  h.mockNotaas.setHandler(null);
  const ok = await nfce({ clientTransactionId: 'fis05' });
  assert.equal(ok.status, 201, ok.text);
  assert.equal(docOf(ok).number, 1, 'mesma venda, mesmo número');
});

test('FIS-06: sem chave de API nenhuma numeração é consumida', async () => {
  await h.db.doc(`${S}/private_secrets/fiscal`).set({ apiKeyEncrypted: '' });
  for (let i = 0; i < 3; i += 1) {
    const res = await nfce({ clientTransactionId: 'fis06' });
    assert.equal(res.status, 400);
    assert.equal(res.json?.error, 'FISCAL_CREDENTIALS_MISSING');
  }
  assert.equal((await settings()).nfceNextNumber, 1);
  assert.equal(h.mockNotaas.requests.length, 0);
});

test('FIS-07: reenvio corrigido usa outra chave de idempotência e ignora a rejeição antiga', async () => {
  let calls = 0;
  stub({
    'POST /v1/nfce': (r) => {
      calls += 1;
      if (calls === 1) return { status: 422, body: { cStat: '778', xMotivo: 'NCM inexistente' } };
      if (calls === 2) return { status: 503, body: { message: 'indisponível' } };
      void r;
      return null;
    },
    // O provedor ainda devolve, para a mesma referência, a tentativa rejeitada nº 1.
    'GET /v1/documents/fis07': () => ({ body: { id: 'old', status: 'rejected', cStat: '778', xMotivo: 'NCM inexistente', numero: 1 } }),
  });
  assert.equal((await nfce({ clientTransactionId: 'fis07' })).status, 422);
  const fixed = { clientTransactionId: 'fis07', items: [item({ ncm: '23099090' })] };
  assert.equal((await nfce(fixed)).status, 503);
  const done = await nfce(fixed);
  assert.equal(done.status, 201, done.text);
  assert.equal(docOf(done).status, 'authorized');
  assert.equal(docOf(done).number, 2);
  const keys = sent('/v1/nfce').map((r) => String(r.headers['idempotency-key']));
  assert.notEqual(keys[0], keys[1], 'payload corrigido não pode reutilizar a chave da nota rejeitada');
  assert.equal(keys[1], keys[2], 'mesma tentativa mantém a chave');
});

test('FIS-08: salvar a configuração com número antigo não faz a numeração retroceder', async () => {
  for (const id of ['a', 'b', 'c']) await nfce({ clientTransactionId: `fis08_${id}` });
  assert.equal((await settings()).nfceNextNumber, 4);
  const res = await h.request('PUT', `${API}/config`, { token: admin, body: { razaoSocial: 'Loja Nova Ltda', nfceNextNumber: 1, nfeNextNumber: 1 } });
  assert.equal(res.status, 200, res.text);
  assert.equal((await settings()).nfceNextNumber, 4);
  const next = await nfce({ clientTransactionId: 'fis08_d' });
  assert.equal(docOf(next).number, 4);
  // Avançar e trocar de série continuam permitidos.
  await h.request('PUT', `${API}/config`, { token: admin, body: { nfceNextNumber: 90 } });
  assert.equal((await settings()).nfceNextNumber, 90);
  await h.request('PUT', `${API}/config`, { token: admin, body: { nfceSerie: '2', nfceNextNumber: 1 } });
  assert.equal((await settings()).nfceNextNumber, 1);
});

test('FIS-09: trocar de provedor não envia a chave do provedor anterior e a restaura na volta', async () => {
  const put = (body: Json) => h.request('PUT', `${API}/config`, { token: admin, body });
  const toNnotas = await put({ provider: 'nnotas' });
  assert.equal((toNnotas.json?.config as Json).hasApiKey, false);
  const back = await put({ provider: 'notaas' });
  assert.equal((back.json?.config as Json).hasApiKey, true);
});

test('FIS-10: inutilização ignora documentos de outro ambiente e não pula números livres', async () => {
  await seedDoc('hml', { model: '65', number: 10, environment: 'homologation' });
  await setFiscal({ environment: 'producao', nfceNextNumber: 3 });
  const res = await post('/inutilize', { model: '65', serie: '1', startNumber: 10, endNumber: 12, reason: 'Falha no salto da numeração' });
  assert.equal(res.status, 200, res.text);
  assert.equal((await settings()).nfceNextNumber, 3, 'os números 3 a 9 continuam livres');
  const logs = (await h.db.collection(`${S}/auditLogs`).get()).docs.map((d) => (d.data() as Json).action);
  assert.ok(logs.includes('fiscal.inutilize'));
});

// ----------------------------------------------------------------------------
// Itens, descontos e devolução
// ----------------------------------------------------------------------------

test('FIS-11: item fora da nota leva junto sua parte do desconto e do frete', async () => {
  const res = await nfce({
    clientTransactionId: 'fis11', discountBrl: 20, totalBrl: 180,
    items: [item(), item({ name: 'Avulso', unitPrice: 50, excludeFromFiscal: true })],
  });
  assert.equal(res.status, 201, res.text);
  const body = sent('/v1/nfce')[0].body as Json;
  assert.equal(body.valorDesconto, 15);
  assert.equal(body.valorTotal, 135);
});

test('FIS-12: emissão a partir do pedido lê o itemsPayload gravado e o desconto do pedido', async () => {
  await h.db.doc(`${S}/orders/ord_fis12`).set({
    itemsPayload: JSON.stringify([{ productId: 'prod_racao_01', variantId: 'var_racao_01', productName: 'Ração Premium', label: '15kg', qty: 2, unitPrice: 150 }]),
    subtotalBrl: 300, discountBrl: 15, totalBrl: 285, status: 'em_preparo',
  });
  const res = await nfce({ orderOrSaleId: 'ord_fis12', clientTransactionId: 'ord_fis12', items: [] });
  assert.equal(res.status, 201, res.text);
  const body = sent('/v1/nfce')[0].body as Json;
  assert.equal(body.valorTotal, 285);
  assert.equal(body.valorDesconto, 15);
});

test('FIS-13: NF-e de devolução exige a chave da nota original e sai sem pagamento', async () => {
  const semChave = await nfe({ clientTransactionId: 'fis13a', isReturn: true });
  assert.equal(semChave.status, 400);
  assert.equal(semChave.json?.error, 'FISCAL_REFERENCE_KEY_REQUIRED');
  const key = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 7 });
  const res = await nfe({ clientTransactionId: 'fis13b', isReturn: true, referenceAccessKey: key });
  assert.equal(res.status, 201, res.text);
  const body = sent('/v1/nfe')[0].body as Json;
  assert.equal(body.finalidade, 4);
  assert.equal(body.chaveReferenciada, key);
  const pay = (body.pagamentos as Json[])[0];
  assert.deepEqual([pay.forma, pay.valor], ['90', 0]);
});

// ----------------------------------------------------------------------------
// Eventos e situação na SEFAZ
// ----------------------------------------------------------------------------

test('FIS-14: carta de correção recusada em HTTP 200 não entra no histórico', async () => {
  await seedDoc('cce');
  stub({ 'POST /v1/nfe/ext_cce/cce': () => ({ body: { cStat: '594', xMotivo: 'Sequência de evento inválida' } }) });
  const res = await post('/nfe/cce/cce', { text: 'Corrige o endereço de entrega do cliente' });
  assert.equal(res.status, 422);
  assert.equal(res.json?.error, 'FISCAL_CCE_REJECTED');
  assert.equal(((await h.db.doc(`${S}/fiscalDocuments/cce`).get()).data() as Json).cceHistory, undefined);

  h.mockNotaas.setHandler(null);
  const longa = await post('/nfe/cce/cce', { text: 'x'.repeat(1001) });
  assert.equal(longa.status, 400);
  await h.db.doc(`${S}/fiscalDocuments/cce`).update({ cceHistory: Array.from({ length: 20 }, (_, i) => ({ seq: i + 1, text: 't', protocol: 'p', createdAt: '' })) });
  assert.equal((await post('/nfe/cce/cce', { text: 'Vigésima primeira correção da nota' })).status, 409);
});

test('FIS-15: manifestação recusada não altera a nota e "não realizada" exige justificativa', async () => {
  const chave = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 55 });
  await h.db.doc(`${S}/fiscalInbound/n55`).set({ id: 'n55', accessKey: chave, manifestStatus: 'pendente', issuedAt: '2026-10-01' });
  stub({ [`POST /v1/dfe/inbound/${chave}/manifest`]: () => ({ body: { cStat: '596', xMotivo: 'Evento fora do prazo' } }) });
  const res = await post(`/inbound/${chave}/manifest`, { eventType: 'confirmacao' });
  assert.equal(res.status, 422);
  assert.equal(((await h.db.doc(`${S}/fiscalInbound/n55`).get()).data() as Json).manifestStatus, 'pendente');
  const curta = await post(`/inbound/${chave}/manifest`, { eventType: 'nao_realizada', justification: 'curta' });
  assert.equal(curta.status, 400);
  const invalido = await post(`/inbound/${chave}/manifest`, { eventType: 'inventado' });
  assert.equal(invalido.status, 400, 'evento desconhecido não pode virar ciência');
});

test('FIS-16: situação é deduzida do cStat e denegação não fica "processando"', async () => {
  const cases: Array<[Json, string]> = [
    [{ cStat: '100' }, 'authorized'],
    [{ cStat: '150' }, 'authorized'],
    [{ cStat: '302', xMotivo: 'Denegado' }, 'rejected'],
    [{ status: 'issued' }, 'authorized'],
    [{ status: 'error', cStat: '778' }, 'rejected'],
    [{ status: 'queued' }, 'processing'],
  ];
  for (const [i, [remote, expected]] of cases.entries()) {
    await seedDoc(`s${i}`, { status: 'processing', externalId: `ext_s${i}` });
    h.mockNotaas.documentsByRef.set(`ext_s${i}`, { id: `ext_s${i}`, ...remote });
    const res = await h.request('GET', `${API}/documents/s${i}`, { token: admin });
    assert.equal(docOf(res).status, expected, JSON.stringify(remote));
  }
});

test('FIS-17: teste de conexão sem confirmação da SEFAZ não informa "em operação"', async () => {
  stub({ 'GET /v1/sefaz/status': () => ({ body: {} }) });
  const res = await post('/test-connection', {});
  assert.equal(res.json?.ok, false);
  assert.notEqual(res.json?.cStat, '107');
});

test('FIS-18: certificado usa a validade informada pelo provedor e não inventa vencimento', async () => {
  stub({ 'POST /v1/companies/comp_store_alpha/certificate': () => ({ body: { validUntil: '2020-01-31', subject: 'CN=Loja' } }) });
  const vencido = await post('/certificate', { pfxBase64: 'AAAA', password: 'x', validUntil: '2030-01-01' });
  assert.equal((vencido.json?.certificate as Json).status, 'expired');
  stub({ 'POST /v1/companies/comp_store_alpha/certificate': () => ({ body: { ok: true } }) });
  const semData = await post('/certificate', { pfxBase64: 'AAAA', password: 'x' });
  assert.equal((semData.json?.certificate as Json).validUntil, '');
});

test('FIS-19: DANFE só existe para nota autorizada e falha do provedor não gera PDF falso', async () => {
  await seedDoc('rej', { status: 'rejected', accessKey: '' });
  assert.equal((await h.request('GET', `${API}/documents/rej/pdf`, { token: admin })).status, 404);
  await seedDoc('aut');
  stub({ 'GET /v1/documents/ext_aut/pdf': () => ({ status: 500, body: {} }) });
  const res = await h.request('GET', `${API}/documents/aut/pdf`, { token: admin });
  assert.equal(res.status, 502);
  assert.doesNotMatch(res.text, /%PDF/);
});

test('FIS-20: filtro por data usa o dia de São Paulo e o CPF não casa só pelos 2 últimos dígitos', async () => {
  // 01/11 00:30 UTC ainda é 31/10 em São Paulo.
  await seedDoc('virada', { issuedAt: '2026-11-01T00:30:00.000Z', customerDocument: '•••.•••.•••-25' });
  const list = async (qs: string) => ((await h.request('GET', `${API}/documents?${qs}`, { token: admin })).json?.items as Json[]).map((d) => d.id);
  assert.deepEqual(await list('startDate=2026-10-31&endDate=2026-10-31'), ['virada']);
  assert.deepEqual(await list('startDate=2026-11-01&endDate=2026-11-01'), []);
});

// ----------------------------------------------------------------------------
// Webhooks e notas de entrada
// ----------------------------------------------------------------------------

async function webhook(payload: Json, delivery: string, provider = 'notaas') {
  const rawBody = JSON.stringify(payload);
  return h.request('POST', `/api/webhooks/fiscal/${provider}`, { rawBody, headers: { 'x-notaas-signature': h.signWebhookBody(rawBody), 'x-notaas-delivery': delivery } });
}

test('FIS-21: aviso que chega antes da nota ser gravada é aplicado depois, sem se perder', async () => {
  stub({ 'POST /v1/nfce': () => ({ status: 202, body: { id: 'inv_21', status: 'processing' } }) });
  const early = await webhook({ event: 'nfe.issued', data: { invoiceId: 'inv_21', cStat: '100', nProt: '135260000000021', chaveAcesso: makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '65', number: 1 }) } }, 'd21');
  assert.equal(early.status, 202, early.text);
  const res = await nfce({ clientTransactionId: 'fis21' });
  assert.equal(res.status, 201, res.text);
  assert.equal(docOf(res).status, 'authorized');
  assert.equal(docOf(res).protocol, '135260000000021');
  const again = await webhook({ event: 'nfe.issued', data: { invoiceId: 'inv_21', cStat: '100' } }, 'd21');
  assert.equal(again.json?.duplicate, true);
});

test('FIS-22: aviso sem storeId localiza a loja e o cancelamento não apaga o protocolo de autorização', async () => {
  stub({ 'POST /v1/nfce': () => ({ status: 202, body: { id: 'inv_22', status: 'processing' } }) });
  const res = await nfce({ clientTransactionId: 'fis22' });
  const id = String(docOf(res).id);
  const read = async () => (await h.db.doc(`${S}/fiscalDocuments/${id}`).get()).data() as Json;
  await webhook({ event: 'nfe.issued', data: { invoiceId: 'inv_22', cStat: '100', nProt: 'AUT-1' } }, 'd22a');
  assert.equal((await read()).status, 'authorized');
  await webhook({ event: 'nfe.cancelled', data: { invoiceId: 'inv_22', cStat: '135', nProt: 'CAN-1' } }, 'd22b');
  const final = await read();
  assert.deepEqual([final.status, final.protocol, final.cancellationProtocol], ['canceled', 'AUT-1', 'CAN-1']);
});

test('FIS-23: nova consulta de notas de entrada não desfaz importação nem manifestação', async () => {
  const accessKey = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 4001 });
  const xml = buildSupplierNfeXml({ accessKey, supplierCnpj: VALID_CNPJ, destCnpj: SYNTHETIC_STORE_1_CNPJ, items: [{ code: 'R1', name: 'Ração', ncm: '23091000', cfop: '5102', qty: 1, unitPrice: 10 }] });
  stub({ 'GET /v1/dfe/inbound': () => ({ body: { lastNsu: '9', documents: [{ accessKey, nsu: '9', xml, totalBrl: 10, issuedAt: '2026-10-15' }] } }) });
  await h.request('GET', `${API}/inbound/search`, { token: admin });
  const id = `dfe_${accessKey.slice(-12)}`;
  await h.db.doc(`${S}/fiscalInbound/${id}`).update({ importedToStock: true, manifestStatus: 'confirmacao' });
  await h.request('GET', `${API}/inbound/search`, { token: admin });
  const saved = (await h.db.doc(`${S}/fiscalInbound/${id}`).get()).data() as Json;
  assert.deepEqual([saved.importedToStock, saved.manifestStatus], [true, 'confirmacao']);
});

// ----------------------------------------------------------------------------
// Contrato oficial da Notaas
// ----------------------------------------------------------------------------

const UUID = '3f2b8c1e-5a77-4c0a-9d1e-0b6f3a2c4d5e';
const ENDERECO = { logradouro: 'Rua A', numero: '10', bairro: 'Centro', codigoMunicipio: '3543402', cidade: 'Ribeirão Preto', uf: 'SP', cep: '14010-000' };

function platform(statusBodies: Json[]) {
  process.env.NOTAAS_API_CONTRACT = 'platform';
  let i = 0;
  stub({
    'POST /api/v1/nfe/emitir': () => ({ status: 202, body: { invoiceId: UUID, pollUrl: `/api/v1/nfe/invoices/${UUID}/status` } }),
    [`GET /api/v1/nfe/invoices/${UUID}/status`]: () => ({ body: statusBodies[Math.min(i++, statusBodies.length - 1)] }),
    'POST /api/v1/nfe/cancelar': () => ({ status: 202, body: { invoiceId: UUID, status: 'processing' } }),
    'POST /api/v1/nfe/inutilizar': () => ({ body: { cStat: '102', nProt: 'INUT-1', xMotivo: 'Inutilização homologada' } }),
    [`POST /api/v1/nfe/invoices/${UUID}/correcao`]: () => ({ body: { cStat: '135', nProt: 'CCE-1' } }),
    'GET /api/v1/webhooks/endpoints': () => ({ body: { endpoints: [] } }),
  });
}

test('FIS-24: contrato oficial — NFC-e com campos, cabeçalho e consulta de situação corretos', async () => {
  const chave = makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '65', number: 318 });
  platform([{ status: 'queued' }, { status: 'issued', chaveAcesso: chave, protocolo: '135000000000318', codigoStatus: 100, nNf: 318 }]);
  const res = await nfce({ clientTransactionId: 'fis24', discountBrl: 10 });
  assert.equal(res.status, 201, res.text);
  const doc = docOf(res);
  assert.deepEqual([doc.status, doc.accessKey, doc.protocol, doc.number, doc.externalId], ['authorized', chave, '135000000000318', 318, UUID]);
  const req = sent('/api/v1/nfe/emitir')[0];
  assert.ok(String(req.headers['x-api-key']).length > 0);
  assert.equal(req.headers.authorization, undefined);
  const body = req.body as Json;
  assert.equal(body.modelo, 65);
  assert.equal(body.finalidade, 1);
  assert.equal(body.dest, undefined, 'consumidor não identificado');
  const line = (body.items as Json[])[0];
  assert.deepEqual([line.quantidade, line.valorUnitario, line.valorTotal, line.desconto, line.csosn, line.cst], [1, 150, 150, 10, '102', undefined]);
  assert.deepEqual(body.pagamentos, [{ tipoPagamento: '17', valor: 140 }]);
  assert.equal((await settings()).nfceNextNumber, 319, 'contador acompanha o número devolvido');
});

test('FIS-25: contrato oficial — NF-e exige endereço, regime regular envia tributos completos e devolução referencia o item', async (t) => {
  at(t, ANO_TESTE);
  platform([{ status: 'issued', codigoStatus: 100 }]);
  const semEndereco = await nfe({ clientTransactionId: 'fis25a' });
  assert.equal(semEndereco.status, 400);
  assert.equal(semEndereco.json?.error, 'FISCAL_RECIPIENT_ADDRESS_REQUIRED');
  assert.equal((await settings()).nfeNextNumber, 1, 'validação acontece antes de numerar');

  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  const regular = { ibsPercent: 0.1, cbsPercent: 0.9, ibsCbsClass: '000001' };
  const semIcms = await nfe({ clientTransactionId: 'fis25b', customerAddress: ENDERECO, items: [item(regular)] });
  assert.equal(semIcms.json?.error, 'FISCAL_ICMS_RATE_REQUIRED');
  await h.db.doc(`${S}/products/prod_racao_01`).update({ icmsPercent: 18, pisPercent: 1.65, cofinsPercent: 7.6 });
  const key = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 7 });
  const res = await nfe({ clientTransactionId: 'fis25c', customerAddress: ENDERECO, isReturn: true, referenceAccessKey: key, items: [item(regular)] });
  assert.equal(res.status, 201, res.text);
  const body = sent('/api/v1/nfe/emitir')[0].body as Json;
  assert.equal(body.finalidade, 4);
  assert.deepEqual((body.dest as Json).endereco, { ...ENDERECO, cep: '14010000' });
  assert.equal((body.dest as Json).cpf, VALID_CPF);
  const line = (body.items as Json[])[0];
  assert.deepEqual([line.cst, line.aliquotaIcms, line.cstPis, line.aliquotaPis, line.aliquotaCofins], ['00', 18, '01', 1.65, 7.6]);
  assert.deepEqual(line.nfeReferenciada, { chaveAcesso: key });
  const ibs = line.ibscbs as Json;
  assert.deepEqual([ibs.cst, ibs.cClassTrib, ibs.aliquotaCbs], ['000', '000001', 0.9]);
  assert.equal(Number(ibs.aliquotaIbsEstadual) + Number(ibs.aliquotaIbsMunicipal), 0.1);
  assert.deepEqual([splitIbsRate(0.1, 2026), splitIbsRate(0.1, 2027)], [{ state: 0.1, city: 0 }, { state: 0.05, city: 0.05 }]);
  assert.deepEqual(body.pagamentos, [{ tipoPagamento: '90', valor: 0 }]);
});

test('FIS-26: contrato oficial — cancelamento só conclui quando a SEFAZ confirma', async () => {
  platform([{ status: 'issued' }]);
  await seedDoc('p26', { externalId: UUID });
  const res = await post('/documents/p26/cancel', { reason: 'Cliente desistiu da compra na hora' });
  assert.equal(res.status, 202, res.text);
  const read = async () => (await h.db.doc(`${S}/fiscalDocuments/p26`).get()).data() as Json;
  assert.equal((await read()).status, 'authorized');
  assert.ok((await read()).cancellationRequestedAt);
  assert.deepEqual(sent('/api/v1/nfe/cancelar')[0].body, { invoiceId: UUID, motivo: 'Cliente desistiu da compra na hora' });
  await webhook({ event: 'nfe.cancelled', data: { invoiceId: UUID, storeId: SYNTHETIC_STORE_1, cStat: '135', nProt: 'CAN-26' } }, 'd26');
  assert.deepEqual([(await read()).status, (await read()).cancellationProtocol], ['canceled', 'CAN-26']);
});

test('FIS-27: contrato oficial — carta de correção, inutilização e teste da chave', async () => {
  platform([{ status: 'issued' }]);
  await seedDoc('p27', { externalId: UUID });
  assert.equal((await post('/nfe/p27/cce', { text: 'Corrige o transportador da nota' })).status, 200);
  assert.deepEqual(sent(`/api/v1/nfe/invoices/${UUID}/correcao`)[0].body, { correcao: 'Corrige o transportador da nota' });
  assert.equal((await post('/inutilize', { model: '65', serie: '001', startNumber: 5, endNumber: 6, reason: 'Quebra de sequência no caixa' })).status, 200);
  const inut = sent('/api/v1/nfe/inutilizar')[0].body as Json;
  assert.deepEqual([inut.modelo, inut.serie, inut.nNFIni, inut.nNFFin], [65, 1, 5, 6]);
  const conn = await post('/test-connection', {});
  assert.equal(conn.json?.ok, true);
  assert.notEqual(conn.json?.cStat, '107', 'a Notaas não informa a situação da SEFAZ neste teste');
  const sync = await post('/companies/sync', {});
  assert.equal(sync.status, 422);
  assert.equal(sync.json?.error, 'FISCAL_OPERATION_NOT_SUPPORTED');
});

test('FIS-28: contrato oficial — envio sem resposta não é repetido às cegas', async () => {
  platform([{ status: 'issued', codigoStatus: 100 }]);
  process.env.FISCAL_HTTP_TIMEOUT_MS = '250';
  h.mockNotaas.setHandler(() => undefined); // aceita a conexão e nunca responde
  const timeout = await nfce({ clientTransactionId: 'fis28' });
  assert.equal(timeout.status, 503);
  delete process.env.FISCAL_HTTP_TIMEOUT_MS;
  platform([{ status: 'issued', codigoStatus: 100 }]);
  const blind = await nfce({ clientTransactionId: 'fis28' });
  assert.equal(blind.status, 409);
  assert.equal(blind.json?.error, 'FISCAL_RESEND_CONFIRMATION_REQUIRED');
  const confirmed = await nfce({ clientTransactionId: 'fis28', confirmResend: true });
  assert.equal(confirmed.status, 201, confirmed.text);
  assert.equal(docOf(confirmed).number, 1);
});

test('FIS-29: contrato oficial — 502 deixa dúvida e exige confirmação; 503 permite reenviar direto', async () => {
  platform([{ status: 'issued', codigoStatus: 100 }]);
  const failOnce = (status: number) => stub({ 'POST /api/v1/nfe/emitir': () => ({ status, body: { message: 'fora do ar' } }) });
  failOnce(502);
  assert.equal((await nfce({ clientTransactionId: 'fis29a' })).status, 503);
  platform([{ status: 'issued', codigoStatus: 100 }]);
  const blind = await nfce({ clientTransactionId: 'fis29a' });
  assert.equal(blind.status, 409, blind.text);
  assert.equal(blind.json?.error, 'FISCAL_RESEND_CONFIRMATION_REQUIRED');

  failOnce(503);
  assert.equal((await nfce({ clientTransactionId: 'fis29b' })).status, 503);
  platform([{ status: 'issued', codigoStatus: 100 }]);
  assert.equal((await nfce({ clientTransactionId: 'fis29b' })).status, 201);
});

// ----------------------------------------------------------------------------
// Virada de 2027 e reemissão
// ----------------------------------------------------------------------------

test('FIS-30: em 2027 a nota do regime regular usa a CBS oficial e o total bate com o valor pago', async (t) => {
  at(t, '2027-01-04T15:00:00Z');
  platform([{ status: 'issued', codigoStatus: 100 }]);
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  // Cadastro ainda com as alíquotas de teste de 2026.
  await h.db.doc(`${S}/products/prod_racao_01`).update({ icmsPercent: 18, pisPercent: 1.65, cofinsPercent: 7.6, ibsPercent: 0.1, cbsPercent: 0.9, ibsCbsClass: '000001' });
  const res = await nfce({ clientTransactionId: 'fis30', items: [item({ qty: 2 })] });
  assert.equal(res.status, 201, res.text);
  const body = sent('/api/v1/nfe/emitir')[0].body as Json;
  const line = (body.items as Json[])[0];
  const ibs = line.ibscbs as Json;
  assert.deepEqual([ibs.aliquotaIbsEstadual, ibs.aliquotaIbsMunicipal, ibs.aliquotaCbs], [0.05, 0.05, 10.4]);
  assert.deepEqual([line.cstPis, line.cstCofins, line.aliquotaPis], ['08', '08', undefined]);
  const r2 = (n: number) => Math.round((n + 1e-9) * 100) / 100;
  const product = Number(line.valorTotal);
  const taxable = r2(product - r2(product * 0.18));
  const total = r2(product + 2 * r2(taxable * 0.0005) + r2(taxable * 0.104));
  assert.ok(total <= 300 && total >= 299.98, `total da nota ${total}`);
  assert.equal(line.baseCalculoIcms, product);
  assert.ok(Math.abs(Number(line.valorUnitario) * 2 - product) < 0.005);
  assert.deepEqual(body.pagamentos, [{ tipoPagamento: '17', valor: 300 }]);
  assert.equal(docOf(res).totalBrl, 300);
});

test('FIS-31: em 2027 classificação sem redução conferida é recusada antes de consumir número', async (t) => {
  at(t, '2027-01-04T15:00:00Z');
  platform([{ status: 'issued', codigoStatus: 100 }]);
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  const res = await nfce({ clientTransactionId: 'fis31', items: [item({ icmsPercent: 18, ibsPercent: 0.1, cbsPercent: 0.9, ibsCbsClass: '200999' })] });
  assert.equal(res.json?.error, 'FISCAL_CCLASSTRIB_NOT_SUPPORTED', res.text);
  assert.equal((await settings()).nfceNextNumber, 1);
});

test('FIS-32: em 2027 devolução de nota de 2026 mantém os tributos da nota original', async (t) => {
  at(t, '2027-01-04T15:00:00Z');
  platform([{ status: 'issued', codigoStatus: 100 }]);
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  await h.db.doc(`${S}/products/prod_racao_01`).update({ icmsPercent: 18, pisPercent: 1.65, cofinsPercent: 7.6 });
  const key = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 7 });
  assert.equal(key.slice(2, 4), '26');
  const res = await nfe({ clientTransactionId: 'fis32', customerAddress: ENDERECO, isReturn: true, referenceAccessKey: key, items: [item({ ibsPercent: 0.1, cbsPercent: 0.9, ibsCbsClass: '000001' })] });
  assert.equal(res.status, 201, res.text);
  const line = ((sent('/api/v1/nfe/emitir')[0].body as Json).items as Json[])[0];
  assert.deepEqual([line.valorTotal, line.cstPis, (line.ibscbs as Json).aliquotaCbs, (line.ibscbs as Json).aliquotaIbsEstadual], [150, '01', 0.9, 0.1]);
});

test('FIS-33: provedor sem contrato confirmado não emite nota do regime regular em 2027; Simples continua', async (t) => {
  at(t, '2027-01-04T15:00:00Z');
  assert.equal((await nfce({ clientTransactionId: 'fis33a' })).status, 201, 'Simples Nacional');
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  const res = await nfce({ clientTransactionId: 'fis33b', items: [item({ icmsPercent: 18, ibsPercent: 0.1, cbsPercent: 0.9 })] });
  assert.equal(res.json?.error, 'FISCAL_REGULAR_2027_NOT_SUPPORTED', res.text);
});

test('FIS-34: nota cancelada pode ser reemitida para o mesmo pedido, com número novo e uma vez só', async () => {
  const items = [{ productId: 'prod_racao_01', variantId: 'var_racao_01', productName: 'Ração', label: '15kg', qty: 1, unitPrice: 150 }];
  await h.db.doc(`${S}/orders/ped34`).set({ orderNumber: 'PED-34', status: 'entregue', itemsPayload: JSON.stringify(items), subtotalBrl: 150, discountBrl: 0, totalBrl: 150 });
  const emit = () => post('/nfce/emit', { orderOrSaleId: 'ped34', paymentMethod: 'pix', items: [] });
  const first = docOf(await emit());
  assert.equal(docOf(await emit()).id, first.id, 'nota válida não é repetida');
  await h.db.doc(`${S}/fiscalDocuments/${String(first.id)}`).update({ status: 'canceled' });
  const again = await emit();
  assert.equal(again.status, 201, again.text);
  const second = docOf(again);
  assert.notEqual(second.id, first.id);
  assert.deepEqual([second.number, second.externalRef], [2, 'ped34-r2']);
  assert.equal(docOf(await emit()).id, second.id);
  await h.db.doc(`${S}/fiscalDocuments/${String(second.id)}`).update({ status: 'canceled' });
  assert.equal(docOf(await emit()).externalRef, 'ped34-r3');
  assert.equal(sent('/v1/nfce').length, 3);
  await h.db.doc(`${S}/orders/ped34`).update({ status: 'cancelado' });
  assert.equal((await emit()).json?.error, 'FISCAL_ORDER_CANCELED');
});

test('FIS-35: item do fornecedor sem validade entra no estoque sem data inventada', async () => {
  const accessKey = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 8001 });
  const xml = buildSupplierNfeXml({
    accessKey, supplierCnpj: VALID_CNPJ, destCnpj: SYNTHETIC_STORE_1_CNPJ, number: 8001,
    items: [
      { code: 'SUP-COL', name: 'Coleira de Couro G', ncm: '42010090', cfop: '5102', qty: 3, unitPrice: 20 },
      { code: 'SUP-VER', name: 'Vermífugo 10ml', ncm: '30049099', cfop: '5102', qty: 2, unitPrice: 15, rastros: [{ nLote: 'V1', qLote: 2, dVal: '2028-03-31' }] },
    ],
  });
  stub({ 'GET /v1/dfe/inbound': () => ({ body: { lastNsu: '9', documents: [{ id: 'n8001', accessKey, nsu: '9', issuerName: 'Fornecedor', issuerCnpj: VALID_CNPJ, destinationCnpj: SYNTHETIC_STORE_1_CNPJ, totalBrl: 90, issuedAt: '2026-10-15T14:20:00.000Z', manifestStatus: 'ciencia', xml }] } }) });
  const res = await post('/inbound/auto-integrate', {});
  assert.equal(res.status, 200, res.text);
  const lots = h.db.listEntries(`${S}/batches`, false).filter((b) => b.data.nfeKey === accessKey);
  const expiry = Object.fromEntries(lots.map((b) => [String(b.data.productName), b.data.expiresAt]));
  assert.deepEqual(expiry, { 'Coleira de Couro G': '9999-12-31', 'Vermífugo 10ml': '2028-03-31' });
});

// ----------------------------------------------------------------------------
// Notas recebidas e devolução pela API oficial
// ----------------------------------------------------------------------------

function receivedNote(number: number, overrides: Json = {}): Json {
  const chaveAcesso = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number });
  return {
    tipo: 'nfe', chaveAcesso, papelEmpresa: 'dest', emitente: { documento: VALID_CNPJ, nome: 'Fornecedor X' }, serie: '1', numero: String(number),
    dhEmissao: '2026-12-20T09:00:00-03:00', valorTotal: 100, nsu: String(number), nivelDetalhe: 'completo', eventos: [], ...overrides,
  };
}

test('FIS-36: notas recebidas pela Notaas — cursor, XML, compra antiga fora do estoque e nota recusada', async (t) => {
  at(t, '2026-12-19T15:00:00Z');
  process.env.NOTAAS_API_CONTRACT = 'platform';
  const antiga = receivedNote(9001, { dhEmissao: '2026-11-02T09:00:00-03:00' });
  const nova = receivedNote(9002);
  const recusada = receivedNote(9003, { eventos: [{ registered: true, tpEvento: '210210', autor: 'destinatario', dhRegEvento: '2026-12-20' }, { registered: true, tpEvento: '210220', autor: 'destinatario', dhRegEvento: '2026-12-21' }] });
  const resumo = receivedNote(9004, { nivelDetalhe: 'resumo' });
  const transporte = receivedNote(9005, { papelEmpresa: 'transporta' });
  const cursors: string[] = [];
  let resumoLiberado = false;
  h.mockNotaas.setHandler((req, res) => {
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.pathname === '/api/v1/recebidas') {
      const cursor = new URL(req.url, 'http://x').searchParams.get('cursor') || '';
      cursors.push(cursor);
      return json(200, cursor ? { items: [], nextCursor: null } : { items: [antiga, nova, recusada, resumo, transporte], nextCursor: 'MTIzNDU' });
    }
    const chave = /\/recebidas\/nfe\/(\d{44})\/xml$/.exec(req.pathname)?.[1];
    if (!chave || (chave === resumo.chaveAcesso && !resumoLiberado)) return json(409, { error: 'resumo' });
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(buildSupplierNfeXml({ accessKey: chave, supplierCnpj: VALID_CNPJ, destCnpj: SYNTHETIC_STORE_1_CNPJ, number: Number(chave.slice(25, 34)), items: [{ code: `C${chave.slice(28, 34)}`, name: `Produto ${chave.slice(28, 34)}`, ncm: '42010090', cfop: '5102', qty: 2, unitPrice: 50 }] }));
  });
  const lots = () => h.db.listEntries(`${S}/batches`, false).map((b) => b.data.nfeKey).filter(Boolean);

  const first = await post('/inbound/auto-integrate', {});
  assert.equal(first.status, 200, first.text);
  assert.deepEqual([first.json?.integratedNotesCount, first.json?.waitingManualCount], [1, 1]);
  assert.deepEqual(lots(), [nova.chaveAcesso], 'só a compra feita depois da ativação entra sozinha');
  const notes = first.json?.notes as Json[];
  assert.equal(notes.length, 4, 'nota em que a loja é transportadora não aparece');
  assert.equal(notes.find((n) => n.accessKey === recusada.chaveAcesso)?.manifestStatus, 'desconhecimento');
  assert.deepEqual([(await settings()).lastInboundNsu, (await settings()).inboundStartDate], ['cursor:MTIzNDU', '2026-12-19']);

  resumoLiberado = true;
  const second = await post('/inbound/auto-integrate', { lastNsu: '0' });
  assert.equal(second.json?.integratedNotesCount, 1, 'resumo entra quando o XML é liberado');
  assert.deepEqual(cursors, ['', 'MTIzNDU'], 'a consulta continua do cursor guardado');

  const manual = await post('/inbound/auto-integrate', { targetAccessKey: antiga.chaveAcesso });
  assert.equal(manual.json?.integratedNotesCount, 1, 'a compra antiga entra quando o lojista pede');
  assert.equal(lots().length, 3);
});

test('FIS-37: manifestação pela Notaas usa o código do evento e só muda a nota quando a SEFAZ responde', async () => {
  process.env.NOTAAS_API_CONTRACT = 'platform';
  const chave = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 60 });
  await h.db.doc(`${S}/fiscalInbound/n60`).set({ id: 'n60', accessKey: chave, manifestStatus: 'ciencia', issuedAt: '2026-10-01' });
  const path = `/api/v1/recebidas/nfe/${chave}/eventos`;
  const status = async () => ((await h.db.doc(`${S}/fiscalInbound/n60`).get()).data() as Json).manifestStatus;
  const reply = (body: unknown, code = 200) => stub({ [`POST ${path}`]: () => ({ status: code, body }) });

  reply({ status: 'processando' }, 202);
  const pendente = await post(`/inbound/${chave}/manifest`, { eventType: 'confirmacao' });
  assert.deepEqual([pendente.status, pendente.json?.status, await status()], [200, 'pendente', 'ciencia']);
  reply({ registered: false, cStat: '596', xMotivo: 'Fora do prazo' });
  assert.equal((await post(`/inbound/${chave}/manifest`, { eventType: 'confirmacao' })).status, 422);
  assert.equal(await status(), 'ciencia');
  reply({ registered: true, cStat: '135', nProt: 'P1' });
  const ok = await post(`/inbound/${chave}/manifest`, { eventType: 'nao_realizada', justification: 'Mercadoria recusada na entrega' });
  assert.deepEqual([ok.json?.protocol, await status()], ['P1', 'nao_realizada']);
  assert.deepEqual(sent(path).pop()?.body, { tpEvento: '210240', detEvento: { xJust: 'Mercadoria recusada na entrega' } });
});

test('FIS-38: devolução do cliente — nota de entrada, item original e saldo respeitado', async () => {
  const chave = makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '65', number: 401 });
  platform([{ status: 'issued', chaveAcesso: chave, codigoStatus: 100, nNf: 401 }, { status: 'issued', codigoStatus: 100 }]);
  const venda = docOf(await nfce({ clientTransactionId: 'fis38', discountBrl: 30, items: [item({ name: 'Coleira', unitPrice: 50 }), item({ qty: 2, unitPrice: 125 })] }));
  const open = async () => (await h.request('GET', `${API}/return-source/${String(venda.id)}`, { token: admin })).json?.source as Json;
  const source = await open();
  assert.equal(source.kind, 'sale');
  const racao = (source.items as Json[])[1];
  assert.deepEqual([racao.itemNumber, racao.qty, racao.availableQty, racao.discountBrl], [2, 2, 2, 25]);

  const devolver = (id: string, qty: number, extra: Json = {}) =>
    nfe({ clientTransactionId: id, customerAddress: ENDERECO, customerUf: 'SP', isReturn: true, referenceAccessKey: chave, items: [{ ...racao, cfop: '', qty, discountBrl: 12.5 * qty, originalItemNumber: 2, ...extra }] });
  assert.equal((await devolver('dev-x', 1, { originalItemNumber: undefined })).json?.error, 'FISCAL_RETURN_ITEM_REQUIRED');
  assert.equal((await devolver('dev-y', 3)).json?.error, 'FISCAL_RETURN_EXCEEDS_BALANCE');
  const ok = await devolver('dev-1', 1);
  assert.equal(ok.status, 201, ok.text);
  const body = sent('/api/v1/nfe/emitir').pop()?.body as Json;
  const line = (body.items as Json[])[0];
  assert.deepEqual([body.finalidade, body.tipoOperacao, line.cfop, line.valorTotal, line.desconto], [4, 0, '1202', 125, 12.5]);
  assert.deepEqual(line.nfeReferenciada, { chaveAcesso: chave, nItem: 2 });
  assert.deepEqual(body.pagamentos, [{ tipoPagamento: '90', valor: 0 }]);
  assert.equal(((await open()).items as Json[])[1].availableQty, 1);
  assert.equal(docOf(await devolver('dev-1', 1)).id, docOf(ok).id, 'repetir o envio devolve a mesma nota');
  assert.equal((await devolver('dev-2', 2)).json?.error, 'FISCAL_RETURN_EXCEEDS_BALANCE');
  assert.equal((await h.request('GET', `${API}/return-source/${String(docOf(ok).id)}`, { token: admin })).status, 409, 'devolução não é devolvida');
});

test('FIS-39: devolução ao fornecedor traz endereço, tributos e itens do XML da compra', async () => {
  const chave = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 7100 });
  const xml = buildSupplierNfeXml({ accessKey: chave, supplierCnpj: VALID_CNPJ, destCnpj: SYNTHETIC_STORE_1_CNPJ, number: 7100, items: [{ code: 'A', name: 'Ração Lote Ruim', ncm: '23091000', cfop: '5102', qty: 10, unitPrice: 12.345, icmsPct: 12 }] })
    .replace('<enderEmit><UF>SP</UF></enderEmit>', '<enderEmit><xLgr>Rua B</xLgr><nro>5</nro><xBairro>Industrial</xBairro><cMun>3550308</cMun><xMun>São Paulo</xMun><UF>SP</UF><CEP>01001000</CEP></enderEmit><IE>123456789</IE>');
  await h.db.doc(`${S}/fiscalInbound/n7100`).set({ id: 'n7100', accessKey: chave, issuedAt: '2026-10-15', xmlContent: xml, manifestStatus: 'confirmacao' });
  const source = (await h.request('GET', `${API}/return-source/${chave}`, { token: admin })).json?.source as Json;
  assert.deepEqual([source.kind, source.partyDocument, source.partyStateRegistration, (source.partyAddress as Json).codigoMunicipio], ['purchase', VALID_CNPJ, '123456789', '3550308']);
  const original = (source.items as Json[])[0];
  assert.deepEqual([original.availableQty, original.icmsPercent], [10, 12]);

  platform([{ status: 'issued', codigoStatus: 100 }]);
  const res = await nfe({ clientTransactionId: 'fis39', customerName: 'Fornecedor', customerDocument: VALID_CNPJ, customerAddress: source.partyAddress, customerUf: 'SP', isReturn: true, referenceAccessKey: chave, items: [{ ...original, cfop: '', qty: 4, originalItemNumber: 1 }] });
  assert.equal(res.status, 201, res.text);
  const body = sent('/api/v1/nfe/emitir')[0].body as Json;
  assert.deepEqual([body.tipoOperacao, (body.items as Json[])[0].cfop], [undefined, '5202'], 'saída para o fornecedor');
});

const chaveSerie3 = (number: number) => makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '65', serie: '003', number });

test('FIS-40: série e número da nota vêm da chave, e a loja passa a usar a série do provedor', async () => {
  await setFiscal({ nfceSerie: '001', nfceNextNumber: 50 });
  platform([{ status: 'issued', chaveAcesso: chaveSerie3(12), codigoStatus: 100, nNf: 12 }]);
  const doc = docOf(await nfce({ clientTransactionId: 'fis40' }));
  assert.deepEqual([doc.serie, doc.number], ['003', 12]);
  const after = await settings();
  assert.deepEqual([after.nfceSerie, after.nfceNextNumber], ['003', 13]);
});

test('FIS-41: emissão avulsa no regime regular aceita os tributos digitados na tela, sem produto do cadastro', async (t) => {
  at(t, ANO_TESTE);
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  await h.db.doc(`${S}/settings/main`).set({ ibsRatePercent: 0.1, cbsRatePercent: 0.9 }, { merge: true });
  platform([{ status: 'issued', codigoStatus: 100 }]);
  const avulso = { name: 'Coleira ajustável', ncm: '42010090', cfop: '', unit: 'UN', qty: 1, unitPrice: 40 };
  const emitir = (id: string, tributos: Json) => nfce({ clientTransactionId: id, items: [{ ...avulso, ...tributos }] });
  assert.equal((await emitir('fis41a', {})).json?.error, 'FISCAL_ICMS_RATE_REQUIRED');
  const tributada = await emitir('fis41b', { csosn: '00', icmsPercent: 18, ibsCbsClass: '000001' });
  assert.equal(tributada.status, 201, tributada.text);
  const comSt = await emitir('fis41c', { csosn: '60', ibsCbsClass: '000001' });
  assert.equal(comSt.status, 201, comSt.text);
  const lines = sent('/api/v1/nfe/emitir').map((r) => ((r.body as Json).items as Json[])[0]);
  assert.deepEqual(lines.map((l) => [l.cst, l.aliquotaIcms, l.cfop, (l.ibscbs as Json).cClassTrib]), [
    ['00', 18, '5102', '000001'],
    ['60', undefined, '5405', '000001'],
  ]);
});

test('FIS-42: nota em processamento recebe a numeração definitiva pelo aviso ou pela consulta', async () => {
  for (const via of ['aviso', 'consulta']) {
    await h.resetAndSeed();
    platform([{ status: 'queued' }]);
    const pending = docOf(await nfce({ clientTransactionId: `fis42_${via}` }));
    assert.deepEqual([pending.status, pending.serie, pending.number], ['processing', '001', 1]);
    if (via === 'aviso') {
      await webhook({ event: 'nfe.issued', data: { invoiceId: UUID, storeId: SYNTHETIC_STORE_1, cStat: '100', nProt: 'AUT-42', chaveAcesso: chaveSerie3(77) } }, 'd42');
    } else {
      platform([{ status: 'issued', chaveAcesso: chaveSerie3(77), codigoStatus: 100 }]);
      await h.request('GET', `${API}/documents/${String(pending.id)}?refresh=true`, { token: admin });
    }
    const saved = (await h.db.doc(`${S}/fiscalDocuments/${String(pending.id)}`).get()).data() as Json;
    assert.deepEqual([saved.status, saved.serie, saved.number], ['authorized', '003', 77], via);
    const cfg = await settings();
    assert.deepEqual([cfg.nfceSerie, cfg.nfceNextNumber], ['003', 78], via);
  }
});

test('FIS-43: nota atrasada não mexe na numeração de outro ambiente nem desfaz a série trocada pelo operador', async () => {
  const issued = { event: 'nfe.issued', data: { invoiceId: UUID, storeId: SYNTHETIC_STORE_1, cStat: '100', nProt: 'AUT-43', chaveAcesso: chaveSerie3(77) } };
  for (const [caso, troca, esperado] of [
    ['outro ambiente', { environment: 'producao', nfceSerie: '001', nfceNextNumber: 900 }, ['001', 900]],
    ['outro ambiente, mesma série', { environment: 'producao', nfceSerie: '003', nfceNextNumber: 5 }, ['003', 5]],
    ['série trocada', { nfceSerie: '005', nfceNextNumber: 101 }, ['005', 101]],
  ] as Array<[string, Json, unknown[]]>) {
    await h.resetAndSeed();
    platform([{ status: 'queued' }]);
    const pending = docOf(await nfce({ clientTransactionId: 'fis43' }));
    await setFiscal(troca);
    await webhook(issued, 'd43');
    const saved = (await h.db.doc(`${S}/fiscalDocuments/${String(pending.id)}`).get()).data() as Json;
    assert.deepEqual([saved.status, saved.serie, saved.number], ['authorized', '003', 77], caso);
    const cfg = await settings();
    assert.deepEqual([cfg.nfceSerie, cfg.nfceNextNumber], esperado, caso);
  }
});

test('FIS-44: se a numeração da loja não puder ser gravada, a nota também não muda e a repetição conclui as duas', async () => {
  for (const via of ['aviso', 'consulta', 'lista']) {
    await h.resetAndSeed();
    platform([{ status: 'queued' }]);
    const pending = docOf(await nfce({ clientTransactionId: `fis44_${via}` }));
    platform([{ status: 'issued', chaveAcesso: chaveSerie3(77), codigoStatus: 100 }]);
    const repeat = () =>
      via === 'aviso'
        ? webhook({ event: 'nfe.issued', data: { invoiceId: UUID, storeId: SYNTHETIC_STORE_1, cStat: '100', nProt: 'AUT-44', chaveAcesso: chaveSerie3(77) } }, 'd44')
        : h.request('GET', `${API}/documents${via === 'lista' ? '' : `/${String(pending.id)}`}?refresh=true`, { token: admin });
    h.db.failNextCommitPathSubstring = `${S}/settings/fiscal`;
    await repeat();
    await repeat();
    const saved = (await h.db.doc(`${S}/fiscalDocuments/${String(pending.id)}`).get()).data() as Json;
    assert.deepEqual([saved.status, saved.serie, saved.number], ['authorized', '003', 77], via);
    const cfg = await settings();
    assert.deepEqual([cfg.nfceSerie, cfg.nfceNextNumber], ['003', 78], via);
  }
});

test('FIS-45: nota transmitida que não pôde ser gravada é guardada, e a repetição grava a mesma sem emitir outra', async () => {
  const emissions = () => sent('/api/v1/nfe/emitir').length;
  const numbering = async () => [(await settings()).nfceSerie, (await settings()).nfceNextNumber];
  for (const blocked of ['fiscalDocuments/', 'settings/fiscal']) {
    await h.resetAndSeed();
    h.mockNotaas.requests.length = 0;
    platform([{ status: 'issued', chaveAcesso: chaveSerie3(12), codigoStatus: 100 }]);
    if (blocked === 'fiscalDocuments/') h.db.failNextCommitPathSubstring = `${S}/${blocked}`;
    else {
      // A primeira gravação da configuração reserva o número; a que falha é a do fim da emissão.
      const apply = h.db.applyAtomicOps.bind(h.db);
      h.db.applyAtomicOps = (ops) => {
        const isFinal = ops.some((op) => op.path === `${S}/${blocked}` && op.data?.nfceSerie === '003');
        if (!isFinal) return apply(ops);
        h.db.applyAtomicOps = apply;
        throw new Error('SIMULATED_TX_COMMIT_FAILURE');
      };
    }
    const failed = await nfce({ clientTransactionId: 'fis45' });
    assert.deepEqual([failed.status, failed.json?.recoverable], [503, true], failed.text);
    assert.equal((await h.db.collection(`${S}/fiscalDocuments`).get()).size, 0);
    const saved = docOf(await nfce({ clientTransactionId: 'fis45' }));
    assert.deepEqual([saved.status, saved.serie, saved.number], ['authorized', '003', 12], blocked);
    assert.equal(emissions(), 1, 'a nota já existe: não transmite de novo');
    assert.deepEqual(await numbering(), ['003', 13]);
    assert.equal(docOf(await nfce({ clientTransactionId: 'fis45' })).id, saved.id);
  }

  // Nota rejeitada e corrigida: a repetição não pode voltar a mostrar a rejeição antiga.
  await h.resetAndSeed();
  h.mockNotaas.requests.length = 0;
  platform([{ status: 'rejected', codigoStatus: 778, mensagem: 'NCM inexistente' }]);
  const rejected = await nfce({ clientTransactionId: 'fis45r' });
  assert.equal(docOf(rejected).status, 'rejected', rejected.text);
  platform([{ status: 'issued', chaveAcesso: chaveSerie3(13), codigoStatus: 100 }]);
  const fixed = { clientTransactionId: 'fis45r', items: [item({ unitPrice: 151 })] };
  h.db.failNextCommitPathSubstring = `${S}/fiscalDocuments/`;
  assert.equal((await nfce(fixed)).status, 503);
  const saved = docOf(await nfce(fixed));
  assert.deepEqual([saved.id, saved.status, (saved.attemptsHistory as Json[]).length], [docOf(rejected).id, 'authorized', 2]);
  assert.equal(emissions(), 2);

  // O banco gravou, mas respondeu com erro: a repetição não desfaz o que aconteceu com a nota depois disso.
  await h.resetAndSeed();
  h.mockNotaas.requests.length = 0;
  platform([{ status: 'issued', chaveAcesso: chaveSerie3(14), codigoStatus: 100 }]);
  const apply = h.db.applyAtomicOps.bind(h.db);
  h.db.applyAtomicOps = (ops) => {
    apply(ops);
    if (!ops.some((op) => op.path.startsWith(`${S}/fiscalDocuments/`))) return;
    h.db.applyAtomicOps = apply;
    throw new Error('DEADLINE_EXCEEDED');
  };
  assert.equal((await nfce({ clientTransactionId: 'fis45a' })).status, 201);
  const [written] = (await h.db.collection(`${S}/fiscalDocuments`).get()).docs;
  await written.ref.update({ status: 'canceled' });
  const kept = docOf(await nfce({ clientTransactionId: 'fis45a' }));
  assert.deepEqual([kept.id, kept.status, emissions()], [written.id, 'canceled', 1]);
});

test('FIS-46: série e contador usados na nota são sempre do mesmo par', async () => {
  // A série da loja muda depois de a emissão ler a configuração e antes de reservar o número.
  const run = h.db.runTransaction.bind(h.db);
  h.db.runTransaction = (fn) => {
    h.db.runTransaction = run;
    h.db.writeDoc(`${S}/settings/fiscal`, 'set', { nfceSerie: '005', nfceNextNumber: 101 }, true);
    return run(fn);
  };
  const doc = docOf(await nfce({ clientTransactionId: 'fis46' }));
  assert.deepEqual([doc.serie, doc.number], ['005', 101]);
  assert.equal((await settings()).nfceNextNumber, 102);

  // Reenvio de nota que ficou pendente: usa o número reservado na série em que ele foi reservado.
  stub({ 'POST /v1/nfce': () => ({ status: 503, body: {} }) });
  assert.equal((await nfce({ clientTransactionId: 'fis46b' })).status, 503);
  await setFiscal({ nfceSerie: '007', nfceNextNumber: 1 });
  h.mockNotaas.setHandler(null);
  const resent = docOf(await nfce({ clientTransactionId: 'fis46b' }));
  assert.deepEqual([resent.serie, resent.number], ['005', 102]);
  const cfg = await settings();
  assert.deepEqual([cfg.nfceSerie, cfg.nfceNextNumber], ['007', 1]);
});

test('FIS-47: ao adotar uma série já usada pela loja, o contador passa do maior número dela', async () => {
  for (const via of ['emissão', 'aviso', 'consulta']) {
    await h.resetAndSeed();
    // Notas antigas: só a da mesma série e do mesmo ambiente conta.
    const old = { model: '65', status: 'authorized', environment: 'homologation', storeId: SYNTHETIC_STORE_1 };
    await h.db.doc(`${S}/fiscalDocuments/old_1`).set({ ...old, serie: '3', number: 80 });
    await h.db.doc(`${S}/fiscalDocuments/old_2`).set({ ...old, serie: '003', number: 900, environment: 'production' });
    await h.db.doc(`${S}/fiscalDocuments/old_3`).set({ ...old, serie: '001', number: 700 });
    const issued = [{ status: 'issued', chaveAcesso: chaveSerie3(77), codigoStatus: 100 }];
    platform(via === 'emissão' ? issued : [{ status: 'queued' }]);
    const doc = docOf(await nfce({ clientTransactionId: 'fis47' }));
    assert.equal(doc.environment, old.environment);
    if (via === 'aviso') {
      await webhook({ event: 'nfe.issued', data: { invoiceId: UUID, storeId: SYNTHETIC_STORE_1, cStat: '100', nProt: 'AUT-47', chaveAcesso: chaveSerie3(77) } }, 'd47');
    } else if (via === 'consulta') {
      platform(issued);
      await h.request('GET', `${API}/documents/${String(doc.id)}?refresh=true`, { token: admin });
    }
    const cfg = await settings();
    assert.deepEqual([cfg.nfceSerie, cfg.nfceNextNumber], ['003', 81], via);
  }
});

test('FIS-48: nota que estava processando recebe a autorização recuperada na repetição', async () => {
  const chave = makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '65', number: 1 });
  const remote = (status: string, extra: Json = {}) => {
    const { externalRef } = h.mockNotaas.requests.find((r) => r.pathname === '/v1/nfce')?.body as Json;
    h.mockNotaas.documentsByRef.set(String(externalRef), { id: 'ext48', externalRef: String(externalRef), status, numero: 1, serie: '001', ...extra });
  };
  stub({ 'POST /v1/nfce': () => ({ status: 503, body: {} }) });
  const failed = await nfce({ clientTransactionId: 'fis48' });
  assert.equal(failed.status, 503);
  const id = String(docOf(failed).id);
  remote('processing');
  await h.request('GET', `${API}/documents/${id}?refresh=true`, { token: admin });
  const stored = async () => (await h.db.doc(`${S}/fiscalDocuments/${id}`).get()).data() as Json;
  assert.equal((await stored()).status, 'processing');

  remote('authorized', { accessKey: chave, protocol: 'AUT-48', cStat: '100' });
  const recovered = docOf(await nfce({ clientTransactionId: 'fis48' }));
  assert.deepEqual([recovered.id, recovered.status, recovered.accessKey], [id, 'authorized', chave]);
  assert.deepEqual([(await stored()).status, (await stored()).accessKey], ['authorized', chave]);
  assert.equal(sent('/v1/nfce').length, 1, 'não transmite de novo');
});

test('FIS-49: aviso de um provedor não altera nota emitida por outro', async () => {
  platform([{ status: 'queued' }]);
  const pending = docOf(await nfce({ clientTransactionId: 'fis49' }));
  const event = { event: 'nfe.issued', data: { invoiceId: UUID, storeId: SYNTHETIC_STORE_1, cStat: '100', nProt: 'AUT-49', chaveAcesso: chaveSerie3(77) } };
  const before = await settings();
  const other = await webhook(event, 'd49a', 'nnotas');
  assert.equal(other.json?.unmatched, true, other.text);
  const stored = async () => (await h.db.doc(`${S}/fiscalDocuments/${String(pending.id)}`).get()).data() as Json;
  assert.equal((await stored()).status, 'processing');
  assert.deepEqual(await settings(), before);

  await webhook(event, 'd49b');
  assert.equal((await stored()).status, 'authorized');
});

/** Emite uma nota que o provedor aceitou, mas que falhou ao ser gravada: fica guardada na trava. */
async function emitWithoutSaving(body: Json) {
  h.db.failNextCommitPathSubstring = `${S}/fiscalDocuments/`;
  const failed = await nfce(body);
  assert.deepEqual([failed.status, failed.json?.error], [503, 'FISCAL_SAVE_FAILED'], failed.text);
}
const lockRef = async () => (await h.db.collection(`${S}/fiscalEmissionLocks`).get()).docs[0].ref;

test('FIS-50: nota já transmitida é gravada na repetição mesmo sem cota, com pedido cancelado ou provedor desligado', async () => {
  const usage = `organizations/${SYNTHETIC_ORG_1}/usageMeters/current`;
  const obstacles: Array<[string, () => unknown]> = [
    ['cota do mês', () => h.db.doc(usage).set({ fiscalDocumentsCount: 1_000_000 }, { merge: true })],
    ['pedido cancelado', () => h.db.doc(`${S}/orders/ped50`).update({ status: 'cancelado' })],
    ['provedor sem chave', () => h.db.doc(`${S}/private_secrets/fiscal`).set({ apiKeyEncrypted: '' })],
    ['produto sem NCM', () => h.db.doc(`${S}/products/prod_racao_01`).update({ ncm: '' })],
  ];
  const refused: string[] = [];
  for (const [caso, block] of obstacles) {
    await h.resetAndSeed();
    h.mockNotaas.requests.length = 0;
    await h.db.doc(`${S}/orders/ped50`).set({ orderNumber: 'PED-50', status: 'entregue', totalBrl: 150 });
    platform([{ status: 'issued', chaveAcesso: chaveSerie3(12), codigoStatus: 100 }]);
    const body = { orderOrSaleId: 'ped50', items: [item({ ncm: undefined })] };
    await emitWithoutSaving(body);
    await block();
    const res = await nfce(body);
    if (res.status !== 201) {
      refused.push(`${caso}: ${String(res.json?.error)}`);
      continue;
    }
    assert.deepEqual([docOf(res).status, docOf(res).number], ['authorized', 12], caso);
    assert.equal(((await h.db.doc(`${S}/orders/ped50`).get()).data() as Json).fiscalDocId, docOf(res).id, caso);
    assert.equal(sent('/api/v1/nfe/emitir').length, 1, caso);
  }
  assert.deepEqual(refused, []);
});

test('FIS-51: a repetição não apaga a chave que chegou depois do envio, e erro após gravar não vira falha', async () => {
  platform([{ status: 'queued' }]);
  await emitWithoutSaving({ clientTransactionId: 'fis51' });
  const lock = (await (await lockRef()).get()).data() as Json;
  const id = String(lock.docId);
  // A gravação tinha valido e um aviso já trouxe a chave e o número definitivos.
  await h.db.doc(`${S}/fiscalDocuments/${id}`).set({ ...(lock.transmitted as Json), serie: '003', number: 77, accessKey: chaveSerie3(77) });
  const doc = docOf(await nfce({ clientTransactionId: 'fis51' }));
  assert.deepEqual([doc.status, doc.serie, doc.number, doc.accessKey], ['processing', '003', 77, chaveSerie3(77)]);

  // O banco gravou, mas respondeu com erro: a venda segue como gravada, com pedido ligado e cota contada.
  await h.resetAndSeed();
  await h.db.doc(`${S}/orders/ped51`).set({ orderNumber: 'PED-51', status: 'entregue', totalBrl: 150 });
  platform([{ status: 'issued', chaveAcesso: chaveSerie3(14), codigoStatus: 100 }]);
  const apply = h.db.applyAtomicOps.bind(h.db);
  h.db.applyAtomicOps = (ops) => {
    apply(ops);
    if (!ops.some((op) => op.path.startsWith(`${S}/fiscalDocuments/`))) return;
    h.db.applyAtomicOps = apply;
    throw new Error('DEADLINE_EXCEEDED');
  };
  const res = await nfce({ orderOrSaleId: 'ped51' });
  assert.deepEqual([res.status, docOf(res)?.status], [201, 'authorized'], res.text);
  assert.equal(((await h.db.doc(`${S}/orders/ped51`).get()).data() as Json).fiscalDocId, docOf(res).id);
  assert.equal(h.db.dumpDoc(`organizations/${SYNTHETIC_ORG_1}/usageMeters/current`)?.fiscalDocumentsCount, 1);
});

test('FIS-52: repetição atrasada não toma a venda de uma tentativa mais nova', async () => {
  for (const saveFails of [false, true]) {
    await h.resetAndSeed();
    platform([{ status: 'rejected', codigoStatus: 778, mensagem: 'NCM inexistente' }]);
    await emitWithoutSaving({ clientTransactionId: 'fis52' });
    const ref = await lockRef();
    const lock = (await ref.get()).data() as Json;
    const docPath = `${S}/fiscalDocuments/${String(lock.docId)}`;
    // Depois que a repetição leu a nota guardada, a outra terminou e a correção já foi enviada.
    const { transmitted, ...rest } = lock;
    const corrected = { ...rest, state: 'in_flight', attemptCount: 2, unconfirmed: false, startedAtMs: Date.now() };
    const run = h.db.runTransaction.bind(h.db);
    h.db.runTransaction = (fn) => {
      h.db.runTransaction = run;
      h.db.writeDoc(ref.path, 'set', corrected, false);
      h.db.writeDoc(docPath, 'set', { ...(transmitted as Json), status: 'processing', number: 2 }, false);
      if (saveFails) h.db.failNextCommitPathSubstring = `${S}/`;
      return run(fn);
    };
    await nfce({ clientTransactionId: 'fis52' });
    const after = (await ref.get()).data() as Json;
    assert.deepEqual([after.state, after.attemptCount, after.transmitted], ['in_flight', 2, undefined], `falha ao gravar: ${saveFails}`);
    assert.deepEqual([h.db.dumpDoc(docPath)?.status, h.db.dumpDoc(docPath)?.number], ['processing', 2]);
  }
});

test('FIS-53: depois de trocar de provedor, consultar uma nota antiga não a mistura com nota do novo', async () => {
  platform([{ status: 'queued' }]);
  const pending = docOf(await nfce({ clientTransactionId: 'fis53' }));
  const path = `${S}/fiscalDocuments/${String(pending.id)}`;
  await h.db.doc(path).update({ provider: 'nnotas' });
  const before = [h.db.dumpDoc(path)?.status, h.db.dumpDoc(path)?.number, await settings()];
  platform([{ status: 'issued', chaveAcesso: chaveSerie3(77), codigoStatus: 100 }]);
  const detail = await h.request('GET', `${API}/documents/${String(pending.id)}?refresh=true`, { token: admin });
  assert.deepEqual([detail.status, docOf(detail).status], [200, 'processing'], detail.text);
  await h.request('GET', `${API}/documents?refresh=true`, { token: admin });
  assert.deepEqual([h.db.dumpDoc(path)?.status, h.db.dumpDoc(path)?.number, await settings()], before);

  await h.db.doc(path).update({ provider: 'notaas' });
  await h.request('GET', `${API}/documents/${String(pending.id)}?refresh=true`, { token: admin });
  assert.equal(h.db.dumpDoc(path)?.status, 'authorized');
});
