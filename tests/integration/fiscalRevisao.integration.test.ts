/** Revisão da área fiscal de 31/12/2026: saldo de devolução, inutilização sem resposta, contingência recusada, pendência e pacote do mês. */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import {
  makeValidAccessKey,
  parseZipEntries,
  startFiscalIntegrationHarness,
  SYNTHETIC_ADDRESS,
  SYNTHETIC_ORG_1,
  SYNTHETIC_STORE_1,
  SYNTHETIC_STORE_1_CNPJ,
  SYNTHETIC_TOKENS,
  type FiscalIntegrationHarness,
} from './harness.ts';
import { authorizationReply, connectionLost, soapReply } from '../support/fakeGov.ts';

type Json = Record<string, unknown>;

let h: FiscalIntegrationHarness;
const S = `stores/${SYNTHETIC_STORE_1}`;
const API = `/api/stores/${SYNTHETIC_STORE_1}/fiscal`;
const token = SYNTHETIC_TOKENS.adminS1;

before(async () => {
  h = await startFiscalIntegrationHarness();
});
beforeEach(async () => {
  await h.resetAndSeed();
});
after(async () => {
  await h.close();
});

const get = (path: string) => h.request('GET', `${API}${path}`, { token });
const post = (path: string, body: Json) => h.request('POST', `${API}${path}`, { token, body });
const docOf = (res: { json: Json | null }) => res.json?.document as Json;
const read = (path: string) => h.db.dumpDoc(`${S}/${path}`) as Json;
const nfce = (id: string) =>
  post('/nfce/emit', {
    clientTransactionId: id, paymentMethod: 'pix',
    items: [{ productId: 'prod_racao_01', variantId: 'var_racao_01', name: 'Ração Premium 15kg', ncm: '23091000', cfop: '5102', unit: 'UN', qty: 1, unitPrice: 150 }],
  });
const seedDoc = (id: string, overrides: Json = {}) =>
  h.db.doc(`${S}/fiscalDocuments/${id}`).set({
    id, organizationId: SYNTHETIC_ORG_1, storeId: SYNTHETIC_STORE_1, orderOrSaleId: `sale_${id}`, model: '55', serie: '001', number: 40,
    accessKey: makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '55', number: 40 }), protocol: '135260000000040', status: 'authorized',
    environment: 'homologation', provider: 'sefaz', externalRef: `ref_${id}`, customerName: 'Cliente', customerDocument: '',
    totalBrl: 100, xmlContent: '', danfeSummary: '', issuedAt: '2026-10-10T12:00:00.000Z', ...overrides,
  });

/** Vende uma unidade e devolve a função que pede a devolução dela. */
async function sellOne(id: string) {
  const sale = docOf(await nfce(id));
  const source = async () => (await get(`/return-source/${String(sale.id)}`)).json?.source as Json;
  const [item] = (await source()).items as Json[];
  const giveBack = (clientTransactionId: string) =>
    post('/nfe/emit', {
      clientTransactionId, paymentMethod: 'boleto', customerName: 'Cliente Teste', customerDocument: '52998224725', customerAddress: SYNTHETIC_ADDRESS, customerUf: 'SP',
      isReturn: true, referenceAccessKey: sale.accessKey, items: [{ ...item, cfop: '', originalItemNumber: item.itemNumber }],
    });
  return { giveBack, left: async () => ((await source()).items as Json[])[0].availableQty };
}

test('FREV-01: duas devoluções ao mesmo tempo não devolvem a mesma unidade duas vezes', async () => {
  const { giveBack, left } = await sellOne('frev01');
  const sent = h.gov.count('autorizacao');
  const results = await Promise.all([giveBack('frev01-a'), giveBack('frev01-b')]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409], results.map((r) => r.text).join('\n'));
  assert.equal(results.find((r) => r.status === 409)?.json?.error, 'FISCAL_RETURN_EXCEEDS_BALANCE');
  assert.deepEqual([h.gov.count('autorizacao') - sent, await left()], [1, 0], 'só uma devolução chegou à SEFAZ');
});

test('FREV-02: a devolução em envio aparece no saldo; recusada ou interrompida, ela não prende o item', async (t) => {
  const { giveBack, left } = await sellOne('frev02');
  let leftDuringSend: unknown;
  h.gov.onAuthorization(async (call) => {
    leftDuringSend = await left();
    return authorizationReply('225', 'Rejeicao: Falha no Schema XML', call.accessKey);
  });
  assert.equal(docOf(await giveBack('frev02-a')).status, 'rejected');
  assert.deepEqual([leftDuringSend, await left()], [0, 1]);

  // O servidor caiu durante o envio: a reserva vence sozinha.
  const locks = h.db.listEntries(`${S}/fiscalEmissionLocks`, false);
  const lock = locks.find((e) => (e.data as Json).externalRef === 'frev02-a');
  assert.ok(lock);
  await h.db.doc(lock.path).update({ state: 'in_flight', startedAtMs: Date.now(), sentNotes: [] });
  assert.equal(await left(), 0);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61_000 });
  assert.equal(await left(), 1);
  t.mock.timers.reset();

  await h.db.doc(lock.path).update({ state: 'completed' });
  h.gov.handler = null;
  const ok = await giveBack('frev02-b');
  assert.deepEqual([ok.status, docOf(ok).status], [201, 'authorized'], ok.text);
});

test('FREV-03: inutilização que a SEFAZ já tem entra na lista, sem protocolo inventado', async () => {
  // São Paulo desligou a inutilização; Minas Gerais continua com ela.
  await h.db.doc(`${S}/settings/fiscal`).update({ uf: 'MG', cityCode: '3106200' });
  const range = { model: '65', serie: '001', startNumber: 500, endNumber: 503, reason: 'Quebra de sequencia por falha tecnica' };
  h.gov.handler = (call, answer) => {
    if (call.service === 'inutilizacao') throw connectionLost(true);
    return answer();
  };
  const lost = await post('/inutilize', range);
  assert.equal(lost.status, 503, lost.text);
  const refuse = (code: string, reason: string) => {
    h.gov.handler = (call, answer) =>
      call.service === 'inutilizacao'
        ? soapReply('NFeInutilizacao4', `<retInutNFe versao="4.00" xmlns="http://www.portalfiscal.inf.br/nfe"><infInut><tpAmb>2</tpAmb><cStat>${code}</cStat><xMotivo>Rejeicao: ${reason}</xMotivo><cUF>31</cUF></infInut></retInutNFe>`)
        : answer();
  };
  const ranges = () => ((read('settings/fiscal').inutilizedRanges as Json[]) || []).filter((r) => r.startNumber === 500);

  // 256: só um pedaço da faixa está inutilizado. Isso continua sendo recusa.
  refuse('256', 'Uma NF-e da faixa ja esta inutilizada na Base de dados da SEFAZ');
  const partial = await post('/inutilize', range);
  assert.equal(partial.status, 422, partial.text);
  assert.equal(ranges().length, 0);

  refuse('563', 'Ja existe pedido de inutilizacao com a mesma faixa de inutilizacao');
  const res = await post('/inutilize', range);
  assert.equal(res.status, 200, res.text);
  assert.match(String(res.json?.message), /protocolo não voltou/);
  assert.deepEqual(ranges().map((r) => [r.endNumber, r.protocol]), [[503, '']]);
  const doc = read(`fiscalDocuments/${String(res.json?.docId)}`);
  assert.deepEqual([doc.status, doc.protocol, doc.xmlContent, doc.sefazCode], ['inutilized', '', '', '563']);
  assert.match(String(doc.friendlyError), /protocolo não voltou/);
  assert.equal((await post('/inutilize', range)).status, 409, 'a faixa não é pedida de novo');
});

test('FREV-04: a NFC-e de contingência que a SEFAZ recusou não é mais impressa', async () => {
  h.gov.handler = (call, answer) => {
    if (call.service === 'autorizacao' || call.service === 'consulta') throw connectionLost(false);
    return answer();
  };
  const { id, contingency } = docOf(await nfce('frev04'));
  assert.equal(contingency, 9);
  assert.equal((await get(`/documents/${String(id)}/pdf`)).status, 200);
  await h.db.doc(`${S}/fiscalDocuments/${String(id)}`).update({ status: 'rejected' });
  const refused = await get(`/documents/${String(id)}/pdf`);
  assert.deepEqual([refused.status, refused.json?.error], [404, 'FISCAL_PDF_UNAVAILABLE']);
});

test('FREV-05: nota cancelada tira da lista o aviso para cancelar, por qualquer caminho', async () => {
  const warn = (fiscalDocId: string) =>
    h.db.doc(`fiscalJobs/${SYNTHETIC_STORE_1}__frev05__cancel`).set({
      storeId: SYNTHETIC_STORE_1, orderId: 'frev05', orderNumber: 'P5', kind: 'cancel_note', status: 'needs_action', fiscalDocId, createdAtMs: 1,
    });
  const waiting = () => h.db.listEntries('fiscalJobs', false).length;

  // O cancelamento feito fora do sistema aparece na consulta.
  const note = docOf(await nfce('frev05'));
  const noteId = String(note.id);
  await h.db.doc(`${S}/fiscalDocuments/${noteId}`).update({ orderOrSaleId: 'frev05' });
  await warn(noteId);
  const known = h.gov.notes.get(String(note.accessKey));
  assert.ok(known);
  known.isCanceled = true;
  assert.equal(docOf(await get(`/documents/${noteId}?refresh=true`)).status, 'canceled');
  assert.equal(waiting(), 0);

  // O servidor parou entre gravar o cancelamento e apagar o aviso.
  await warn(noteId);
  await get(`/documents/${noteId}?refresh=true`);
  assert.equal(waiting(), 0);
  await warn(noteId);
  assert.equal((await post(`/documents/${noteId}/cancel`, { reason: 'Cliente desistiu da compra na loja' })).json?.error, 'FISCAL_ALREADY_CANCELED');
  assert.equal(waiting(), 0);

  // O aviso sobre outra nota do mesmo pedido fica.
  await warn('outra-nota');
  await get(`/documents/${noteId}?refresh=true`);
  assert.equal(waiting(), 1);
});

test('FREV-06: a nota denegada vai no pacote do mês; a recusada comum, não', async () => {
  const key = makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '55', number: 61 });
  await seedDoc('denegada', { number: 61, accessKey: key, status: 'rejected', sefazCode: '302', environment: 'production', xmlContent: '<nfeProc><NFe/><protNFe/></nfeProc>' });
  await seedDoc('recusada', { number: 62, status: 'rejected', sefazCode: '225', environment: 'production', xmlContent: '<NFe/>' });
  const res = await get('/documents/monthly-xml?month=2026-10');
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(parseZipEntries(res.buffer).map((e) => e.filename).filter((name) => name.endsWith('.xml')), [`mod55_serie001_num61_${key}.xml`]);
});
