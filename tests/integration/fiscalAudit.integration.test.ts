/**
 * Auditoria fiscal: regime/UF, CST x CSOSN, numeração, certificado recusado, eventos da SEFAZ,
 * contingência, notas de entrada, devolução, virada de 2027 e falhas do banco no meio da emissão.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { after, before, beforeEach, type TestContext } from 'node:test';
import {
  buildSupplierNfeXml,
  makeValidAccessKey,
  startFiscalIntegrationHarness,
  SYNTHETIC_ADDRESS,
  SYNTHETIC_ORG_1,
  SYNTHETIC_PFX_PASSWORD,
  SYNTHETIC_STORE_1,
  SYNTHETIC_STORE_1_CNPJ,
  SYNTHETIC_TOKENS,
  type FiscalIntegrationHarness,
} from './harness.ts';
import {
  authorizationReply,
  connectionLost,
  readXmlBlock,
  readXmlItems,
  readXmlTag,
  soapReply,
  type GovService,
} from '../support/fakeGov.ts';
import forge from 'node-forge';
import QRCode from 'qrcode';
import { createTestPfx } from '../support/testCertificate.ts';
import { invalidateOrganizationEntitlementCache } from '../../server/entitlementGuard.ts';
import { encryptSecret } from '../../server/secretVault.ts';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { allocateByWeight } from '../../src/lib/fiscalAutomation.ts';
import { splitIbsRate } from '../../server/sefaz/nfeMapper.ts';
import { preparePrintableXml } from '../../server/sefaz/danfe.ts';
import { buildQrCodeUrl } from '../../server/sefaz/nfeXml.ts';
import { readA1Certificate } from '../../server/sefaz/certificate.ts';
import { isOrdinaryPurchase, readDistributedDocuments } from '../../server/sefaz/inboundXml.ts';
import { getSvcUrl } from '@brasil-fiscal/nfe';
import { normalizeEnvelope } from '../../server/sefaz/sefazGateway.ts';

type Json = Record<string, unknown>;

let h: FiscalIntegrationHarness;
const S = `stores/${SYNTHETIC_STORE_1}`;
const API = `/api/stores/${SYNTHETIC_STORE_1}/fiscal`;
const VALID_CPF = '52998224725';
const VALID_CNPJ = '45997418000153';
/** Alíquotas de teste de 2026, com a classificação de tributação integral. */
const TAXES = { ibsPercent: 0.1, cbsPercent: 0.9, ibsCbsClass: '000001' };
const UBERLANDIA = { ...SYNTHETIC_ADDRESS, codigoMunicipio: '3170206', cidade: 'Uberlândia', uf: 'MG', cep: '38400000' };

before(async () => {
  h = await startFiscalIntegrationHarness();
});
beforeEach(async () => {
  await h.resetAndSeed();
});
after(async () => {
  await h.close();
});

function item(overrides: Json = {}): Json {
  return { productId: 'prod_racao_01', variantId: 'var_racao_01', name: 'Ração Premium 15kg', ncm: '23091000', cfop: '5102', unit: 'UN', qty: 1, unitPrice: 150, ...overrides };
}
const admin = SYNTHETIC_TOKENS.adminS1;
const post = (path: string, body: Json, token: string = admin) => h.request('POST', `${API}${path}`, { token, body });
const nfce = (body: Json) => post('/nfce/emit', { paymentMethod: 'pix', items: [item()], ...body });
const nfe = (body: Json) => post('/nfe/emit', { paymentMethod: 'boleto', customerName: 'Cliente Teste', customerDocument: VALID_CPF, customerAddress: SYNTHETIC_ADDRESS, items: [item()], ...body });
const sentCount = () => h.gov.count('autorizacao');
/** Conteúdo de uma tag da última nota enviada. */
const sentTag = (name: string, block?: string) => readXmlTag(block ? readXmlBlock(h.gov.lastNote, block) : h.gov.lastNote, name);
const settings = async () => (await h.db.doc(`${S}/settings/fiscal`).get()).data() as Json;
const setFiscal = (patch: Json) => h.db.doc(`${S}/settings/fiscal`).update(patch);
const docOf = (res: { json: Json | null }) => res.json?.document as Json;

const read = (path: string) => h.db.dumpDoc(`${S}/${path}`) as Json;
const reject = (code: string, message: string) => h.gov.onAuthorization((call) => authorizationReply(code, `Rejeicao: ${message}`, call.accessKey));
/** Resposta de evento recusado pela SEFAZ. */
function refuseEvents(code: string, message: string) {
  h.gov.handler = (call, answer) =>
    call.service === 'evento'
      ? soapReply('NFeRecepcaoEvento4', `<retEnvEvento><cStat>128</cStat><xMotivo>Lote processado</xMotivo><retEvento><infEvento><cStat>${code}</cStat><xMotivo>Rejeicao: ${message}</xMotivo></infEvento></retEvento></retEnvEvento>`)
      : answer();
}
/** Derruba os serviços informados. `sent` diz se o pedido chegou a sair. */
function goOffline(services: GovService[], sent = false) {
  h.gov.handler = (call, answer) => {
    if (services.includes(call.service)) throw connectionLost(sent);
    return answer();
  };
}
const goOnline = () => {
  h.gov.handler = null;
};

/** Data em que valem as alíquotas de teste de IBS/CBS (0,1% e 0,9%). */
const ANO_TESTE = '2026-12-10T15:00:00Z';

/** Congela só a data; temporizadores e rede seguem normais. */
function at(t: TestContext, iso: string) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(iso) });
}

function skipTime(t: TestContext, minutes: number) {
  const now = Date.now() + minutes * 60_000;
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date'], now });
}

async function seedDoc(id: string, overrides: Json = {}) {
  await h.db.doc(`${S}/fiscalDocuments/${id}`).set({
    id, organizationId: SYNTHETIC_ORG_1, storeId: SYNTHETIC_STORE_1, orderOrSaleId: `sale_${id}`, model: '55', serie: '001', number: 40,
    accessKey: makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '55', number: 40 }), protocol: '135260000000040', status: 'authorized',
    environment: 'homologation', provider: 'sefaz', externalRef: `ref_${id}`, customerName: 'Cliente', customerDocument: '',
    totalBrl: 100, xmlContent: '', danfeSummary: '', issuedAt: '2026-10-10T12:00:00.000Z', ...overrides,
  });
}

// ----------------------------------------------------------------------------
// Regime tributário, UF e tributos
// ----------------------------------------------------------------------------

test('FIS-01: regime e UF da nota são os mesmos exibidos na configuração', async (t) => {
  at(t, ANO_TESTE);
  await setFiscal({ taxRegime: '', crt: '', uf: '', cityCode: '' });
  await h.db.doc(S).update({ taxRegime: 'regime_regular', cityUf: 'Uberlândia / MG' });
  await h.db.doc(`${S}/settings/main`).set({ cityUf: 'Uberlândia / MG' }, { merge: true });
  await h.db.doc(`${S}/products/prod_racao_01`).update({ csosn: '00', icmsPercent: 18 });

  const cfg = (await h.request('GET', `${API}/config`, { token: admin })).json?.config as Json;
  assert.deepEqual([cfg.taxRegime, cfg.uf, cfg.cityCode], ['regime_regular', 'MG', '3170206']);

  const res = await nfe({ clientTransactionId: 'fis01', customerUf: 'MG', customerAddress: UBERLANDIA, items: [item(TAXES)] });
  assert.equal(res.status, 201, res.text);
  assert.equal(readXmlTag(readXmlBlock(h.gov.lastNote, 'ICMS'), 'CST'), '00', 'regime regular usa CST');
  assert.equal(sentTag('CSOSN'), '');
  assert.equal(sentTag('CFOP'), '5102', 'operação dentro de MG é interna');
  assert.deepEqual([sentTag('UF', 'emit'), sentTag('CRT', 'emit'), sentTag('cUF')], ['MG', '3', '31']);
  assert.match(h.gov.calls[0].host, /fazenda\.mg\.gov\.br$/, 'a nota vai para a SEFAZ do estado da loja');
});

test('FIS-02: regime regular converte CSOSN do cadastro em CST e envia a alíquota de ICMS', async (t) => {
  at(t, ANO_TESTE);
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  await h.db.doc(`${S}/products/prod_racao_01`).update({ csosn: '500', icmsPercent: 18 });
  const icms = (name: string) => readXmlTag(readXmlBlock(h.gov.lastNote, 'ICMS'), name);
  const st = await nfce({ clientTransactionId: 'fis02a', items: [item(TAXES)] });
  assert.equal(st.status, 201, st.text);
  assert.equal(icms('CST'), '60', 'CSOSN 500 equivale a CST 60');

  await h.db.doc(`${S}/products/prod_racao_01`).update({ csosn: '102' });
  await nfce({ clientTransactionId: 'fis02b', items: [item(TAXES)] });
  assert.deepEqual([icms('CST'), icms('vBC'), icms('pICMS'), icms('vICMS')], ['00', '150.00', '18.0000', '27.00']);
});

test('FIS-03: Simples Nacional nunca envia CST do regime regular nem CRT 3', async () => {
  await h.db.doc(`${S}/products/prod_racao_01`).update({ csosn: '60' });
  await nfce({ clientTransactionId: 'fis03' });
  const icms = readXmlBlock(h.gov.lastNote, 'ICMS');
  assert.equal(readXmlTag(icms, 'CSOSN'), '500');
  assert.equal(readXmlTag(icms, 'CST'), '');
  assert.equal(sentTag('CRT'), '1');

  const res = await h.request('PUT', `${API}/config`, { token: admin, body: { taxRegime: 'simples_nacional', crt: '3' } });
  assert.equal((res.json?.config as Json).crt, '1');
});

test('FIS-04: classificação IBS/CBS inválida é barrada antes de numerar; código de 6 dígitos vai na nota', async (t) => {
  at(t, ANO_TESTE);
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  const emit = (id: string, ibsCbsClass: string) => nfce({ clientTransactionId: id, items: [item({ ...TAXES, icmsPercent: 18, ibsCbsClass })] });
  assert.equal((await emit('fis04a', 'racao_nutricao')).json?.error, 'FISCAL_CCLASSTRIB_REQUIRED');
  assert.deepEqual([(await settings()).nfceNextNumber, h.gov.calls.length], [1, 0]);
  const res = await emit('fis04b', '000001');
  assert.equal(res.status, 201, res.text);
  assert.deepEqual([sentTag('CST', 'IBSCBS'), sentTag('cClassTrib', 'IBSCBS')], ['000', '000001']);
});

// ----------------------------------------------------------------------------
// Numeração, certificado e idempotência
// ----------------------------------------------------------------------------

test('FIS-05: certificado recusado pelo servidor (403) não vira rejeição da SEFAZ e preserva o número', async () => {
  h.gov.onAuthorization(() => ({ statusCode: 403, body: Buffer.from('<html>Forbidden</html>') }));
  const bad = await nfce({ clientTransactionId: 'fis05' });
  assert.ok(bad.status >= 500, bad.text);
  assert.equal(bad.json?.error, 'FISCAL_CERTIFICATE_REFUSED');
  assert.match(String(bad.json?.message), /certificado/i);
  const docs = (await h.db.collection(`${S}/fiscalDocuments`).get()).docs.map((d) => d.data() as Json);
  assert.deepEqual(docs.map((d) => [d.status, d.number]), [['pending_contingency', 1]]);

  goOnline();
  const ok = await nfce({ clientTransactionId: 'fis05' });
  assert.equal(ok.status, 201, ok.text);
  assert.equal(docOf(ok).number, 1, 'mesma venda, mesmo número');
});

test('FIS-06: sem certificado, vencido ou de outra empresa, nada é enviado e nenhuma numeração é consumida', async () => {
  const cert = `${S}/private_secrets/fiscalCertificate`;
  const stored = h.db.dumpDoc(cert) as Json;
  const cases: Array<[string, Json | null]> = [
    ['FISCAL_CERTIFICATE_MISSING', null],
    ['FISCAL_CERTIFICATE_EXPIRED', { ...stored, validUntil: '2026-01-01T00:00:00.000Z' }],
    ['FISCAL_CERTIFICATE_CNPJ_MISMATCH', { ...stored, cnpj: VALID_CNPJ }],
  ];
  for (const [code, value] of cases) {
    if (value) await h.db.doc(cert).set(value);
    else await h.db.doc(cert).delete();
    for (let i = 0; i < 2; i += 1) {
      const res = await nfce({ clientTransactionId: 'fis06' });
      assert.equal(res.status, 400, res.text);
      assert.equal(res.json?.error, code);
    }
  }
  assert.equal((await settings()).nfceNextNumber, 1);
  assert.equal(h.gov.calls.length, 0);
});

test('FIS-07: reenvio corrigido usa outra chave de acesso e ignora a rejeição antiga', async () => {
  let calls = 0;
  h.gov.onAuthorization((call, answer) => {
    calls += 1;
    if (calls === 1) return authorizationReply('778', 'Rejeicao: Informado NCM inexistente', call.accessKey);
    if (calls === 2) throw connectionLost(true);
    return answer();
  });
  assert.equal(docOf(await nfce({ clientTransactionId: 'fis07' })).status, 'rejected');
  const fixed = { clientTransactionId: 'fis07', items: [item({ ncm: '23099090' })] };
  assert.equal((await nfce(fixed)).status, 503);
  const done = await nfce(fixed);
  assert.equal(done.status, 201, done.text);
  assert.deepEqual([docOf(done).status, docOf(done).number], ['authorized', 1], 'rejeição não deixa buraco na numeração');
  const keys = h.gov.calls.filter((c) => c.service === 'autorizacao').map((c) => c.accessKey);
  assert.equal(new Set(keys).size, 3);
  const asked = h.gov.calls.filter((c) => c.service === 'consulta').map((c) => c.accessKey);
  assert.deepEqual(asked, [keys[1]], 'antes de repetir, pergunta só pela nota que ficou sem resposta');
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

test('FIS-10: inutilização ignora documentos de outro ambiente e não pula números livres', async () => {
  await seedDoc('hml', { model: '65', number: 10, environment: 'homologation' });
  await setFiscal({ environment: 'producao', nfceNextNumber: 3, uf: 'MG', cityCode: '3106200' });
  const res = await post('/inutilize', { model: '65', serie: '1', startNumber: 10, endNumber: 12, reason: 'Falha no salto da numeração' });
  assert.equal(res.status, 200, res.text);
  assert.equal((await settings()).nfceNextNumber, 3, 'os números 3 a 9 continuam livres');
  const logs = (await h.db.collection(`${S}/auditLogs`).get()).docs.map((d) => (d.data() as Json).action);
  assert.ok(logs.includes('fiscal.inutilize'));

  // São Paulo desligou o serviço: a loja é avisada sem chamar a SEFAZ.
  await setFiscal({ uf: 'SP', cityCode: '3543402' });
  h.gov.calls = [];
  const ended = await post('/inutilize', { model: '65', serie: '1', startNumber: 20, endNumber: 21, reason: 'Falha no salto da numeração' });
  assert.deepEqual([ended.status, ended.json?.error, h.gov.calls.length], [422, 'FISCAL_INUTILIZATION_ENDED', 0]);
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
  assert.deepEqual([sentTag('vDesc', 'ICMSTot'), sentTag('vNF', 'ICMSTot')], ['15.00', '135.00']);
});

test('FIS-12: emissão a partir do pedido lê o itemsPayload gravado e o desconto do pedido', async () => {
  await h.db.doc(`${S}/orders/ord_fis12`).set({
    itemsPayload: JSON.stringify([{ productId: 'prod_racao_01', variantId: 'var_racao_01', productName: 'Ração Premium', label: '15kg', qty: 2, unitPrice: 150 }]),
    subtotalBrl: 300, discountBrl: 15, totalBrl: 285, status: 'em_preparo',
  });
  const res = await nfce({ orderOrSaleId: 'ord_fis12', clientTransactionId: 'ord_fis12', items: [] });
  assert.equal(res.status, 201, res.text);
  assert.deepEqual([sentTag('vNF', 'ICMSTot'), sentTag('vDesc', 'ICMSTot')], ['285.00', '15.00']);
});

test('FIS-13: NF-e de devolução exige a chave da nota original e sai sem pagamento', async () => {
  const semChave = await nfe({ clientTransactionId: 'fis13a', isReturn: true });
  assert.equal(semChave.status, 400);
  assert.equal(semChave.json?.error, 'FISCAL_REFERENCE_KEY_REQUIRED');
  const key = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 7 });
  const res = await nfe({ clientTransactionId: 'fis13b', isReturn: true, referenceAccessKey: key });
  assert.equal(res.status, 201, res.text);
  assert.equal(sentTag('finNFe'), '4');
  assert.equal(sentTag('refNFe', 'NFref'), key);
  assert.deepEqual([sentTag('tPag', 'pag'), sentTag('vPag', 'pag')], ['90', '0.00']);
});

// ----------------------------------------------------------------------------
// Eventos e situação na SEFAZ
// ----------------------------------------------------------------------------

test('FIS-14: carta de correção recusada não entra no histórico; aceita, entra com o texto e a sequência', async () => {
  const id = String(docOf(await nfe({ clientTransactionId: 'fis14' })).id);
  refuseEvents('594', 'Sequencia de evento invalida');
  const res = await post(`/nfe/${id}/cce`, { text: 'Corrige o endereço de entrega do cliente' });
  assert.equal(res.status, 422);
  assert.equal(res.json?.error, 'FISCAL_CCE_REJECTED');
  assert.deepEqual(read(`fiscalDocuments/${id}`).cceHistory || [], []);

  goOnline();
  for (const seq of [1, 2]) {
    const text = `Correção nº ${seq}: Rua "A" & B < 10`;
    const done = await post(`/nfe/${id}/cce`, { text });
    assert.equal(done.status, 200, done.text);
    const xml = h.gov.calls.at(-1)?.xml || '';
    assert.deepEqual([readXmlTag(xml, 'tpEvento'), readXmlTag(xml, 'nSeqEvento'), readXmlTag(xml, 'xCorrecao')], ['110110', String(seq), `Correção nº ${seq}: Rua "A" &amp; B &lt; 10`]);
  }
  assert.equal((read(`fiscalDocuments/${id}`).cceHistory as Json[]).length, 2);

  assert.equal((await post(`/nfe/${id}/cce`, { text: 'x'.repeat(1001) })).status, 400);
  await h.db.doc(`${S}/fiscalDocuments/${id}`).update({ cceHistory: Array.from({ length: 20 }, (_, i) => ({ seq: i + 1, text: 't', protocol: 'p', createdAt: '' })) });
  assert.equal((await post(`/nfe/${id}/cce`, { text: 'Vigésima primeira correção da nota' })).status, 409);
});

test('FIS-15: manifestação recusada não altera a nota e "não realizada" exige justificativa', async () => {
  const chave = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 55 });
  await h.db.doc(`${S}/fiscalInbound/n55`).set({ id: 'n55', accessKey: chave, manifestStatus: 'pendente', issuedAt: '2026-10-01' });
  refuseEvents('596', 'Evento apresentado fora do prazo');
  const res = await post(`/inbound/${chave}/manifest`, { eventType: 'confirmacao' });
  assert.equal(res.status, 422);
  assert.equal(((await h.db.doc(`${S}/fiscalInbound/n55`).get()).data() as Json).manifestStatus, 'pendente');
  const curta = await post(`/inbound/${chave}/manifest`, { eventType: 'nao_realizada', justification: 'curta' });
  assert.equal(curta.status, 400);
  const invalido = await post(`/inbound/${chave}/manifest`, { eventType: 'inventado' });
  assert.equal(invalido.status, 400, 'evento desconhecido não pode virar ciência');
});

test('FIS-16: situação é deduzida do cStat e denegação não fica "processando"', async () => {
  const cases: Array<[string, string]> = [['100', 'authorized'], ['150', 'authorized'], ['302', 'rejected'], ['101', 'canceled'], ['217', 'processing']];
  for (const [code, expected] of cases) {
    await seedDoc(`s${code}`, { status: 'processing' });
    h.gov.handler = () => soapReply('NFeConsultaProtocolo4', `<retConsSitNFe versao="4.00"><cStat>${code}</cStat><xMotivo>Teste</xMotivo></retConsSitNFe>`);
    const res = await h.request('GET', `${API}/documents/s${code}?refresh=true`, { token: admin });
    assert.equal(docOf(res).status, expected, code);
  }
});

test('FIS-17: teste de conexão só informa "em operação" quando a SEFAZ confirma', async (t) => {
  // Cada caso começa depois de vencer o prazo em que a última resposta é reaproveitada.
  const check = async (clock: string) => {
    t.mock.timers.reset();
    at(t, clock);
    return (await post('/test-connection', {})).json as Json;
  };
  const online = await check('2026-12-20T10:00:00Z');
  assert.deepEqual([online.ok, online.cStat, online.sefazStatus], [true, '107', 'online']);
  assert.deepEqual((online.services as Json[]).map((s) => [s.label, s.ok]), [['NFC-e', true], ['NF-e', true]]);

  // Só a NF-e fora do ar: a tela diz qual das duas parou.
  h.gov.handler = (request, answer) => {
    if (request.service === 'status' && !/nfce/i.test(request.host)) throw connectionLost(false);
    return answer();
  };
  const partial = await check('2026-12-20T10:30:00Z');
  assert.deepEqual([partial.ok, partial.sefazStatus], [false, 'offline']);
  assert.deepEqual((partial.services as Json[]).map((s) => [s.label, s.ok]), [['NFC-e', true], ['NF-e', false]]);

  h.gov.handler = () => soapReply('NFeStatusServico4', '<retConsStatServ><cStat>108</cStat><xMotivo>Servico Paralisado Momentaneamente</xMotivo></retConsStatServ>');
  const paused = await check('2026-12-20T11:00:00Z');
  assert.deepEqual([paused.ok, paused.cStat, paused.sefazStatus], [false, '108', 'unstable']);

  goOffline(['status']);
  const down = await check('2026-12-20T12:00:00Z');
  assert.deepEqual([down.ok, down.cStat, down.sefazStatus], [false, '', 'offline']);
});

test('FIS-18: certificado mostra a validade do próprio arquivo e recusa senha errada, arquivo inválido e outra empresa', async () => {
  const upload = (pfx: Buffer, password = SYNTHETIC_PFX_PASSWORD) => post('/certificate', { pfxBase64: pfx.toString('base64'), password });
  const cnpj = SYNTHETIC_STORE_1_CNPJ;
  const before = read('private_secrets/fiscalCertificate');
  const refused: Array<[string, Buffer, string?]> = [
    ['FISCAL_CERTIFICATE_PASSWORD', createTestPfx({ cnpj }), 'senha errada'],
    ['FISCAL_CERTIFICATE_INVALID', Buffer.from('isto não é um certificado')],
    ['FISCAL_CERTIFICATE_CNPJ_MISMATCH', createTestPfx({ cnpj: VALID_CNPJ })],
    ['FISCAL_CERTIFICATE_EXPIRED', createTestPfx({ cnpj, validFrom: new Date('2024-01-01'), validUntil: new Date('2025-01-01') })],
  ];
  for (const [code, pfx, password] of refused) {
    const res = await upload(pfx, password);
    assert.deepEqual([res.status, res.json?.error], [400, code], res.text);
  }
  assert.deepEqual(read('private_secrets/fiscalCertificate'), before, 'o certificado em uso continua valendo');

  const validUntil = new Date(Date.now() + 10 * 86_400_000);
  const res = await upload(createTestPfx({ cnpj, validUntil, algorithm: 'aes256' }));
  assert.equal(res.status, 200, res.text);
  const saved = res.json?.certificate as Json;
  assert.equal(saved.status, 'expiring_soon');
  assert.equal(String(saved.validUntil).slice(0, 16), validUntil.toISOString().slice(0, 16));
});

test('FIS-19: DANFE só existe para nota autorizada com XML gravado; sem XML não gera PDF falso', async () => {
  const pdf = (id: string) => h.request('GET', `${API}/documents/${id}/pdf`, { token: admin });
  await seedDoc('rej', { status: 'rejected', accessKey: '' });
  assert.equal((await pdf('rej')).status, 404);
  await seedDoc('aut');
  const semXml = await pdf('aut');
  assert.equal(semXml.status, 404);
  assert.doesNotMatch(semXml.text, /%PDF/);

  for (const res of [await nfce({ clientTransactionId: 'fis19c' }), await nfe({ clientTransactionId: 'fis19e' })]) {
    const file = await pdf(String(docOf(res).id));
    assert.equal(file.status, 200, file.text.slice(0, 200));
    assert.equal(file.buffer.subarray(0, 5).toString(), '%PDF-');
  }
});

test('FIS-20: filtro por data usa o dia de São Paulo e o CPF não casa só pelos 2 últimos dígitos', async () => {
  // 01/11 00:30 UTC ainda é 31/10 em São Paulo.
  await seedDoc('virada', { issuedAt: '2026-11-01T00:30:00.000Z', customerDocument: '•••.•••.•••-25' });
  const list = async (qs: string) => ((await h.request('GET', `${API}/documents?${qs}`, { token: admin })).json?.items as Json[]).map((d) => d.id);
  assert.deepEqual(await list('startDate=2026-10-31&endDate=2026-10-31'), ['virada']);
  assert.deepEqual(await list('startDate=2026-11-01&endDate=2026-11-01'), []);
  assert.deepEqual(await list('recipientDoc=111.444.777-35'), []);
});

test('FIS-96: a nota guarda e mostra o CPF inteiro, e a busca acha também a nota antiga, gravada com o número coberto', async () => {
  const sent = docOf(await nfce({ clientTransactionId: 'fis96', customerDocument: '529.982.247-25' }));
  assert.equal(sent.customerDocument, VALID_CPF);
  await seedDoc('antiga', { customerDocument: '***.***.***-25', xmlContent: `<NFe><infNFe><emit><CNPJ>${VALID_CNPJ}</CNPJ></emit><dest><CPF>${VALID_CPF}</CPF></dest></infNFe></NFe>` });
  await seedDoc('outra', { customerDocument: '***.***.***-25', xmlContent: '' });
  const found = (await h.request('GET', `${API}/documents?recipientDoc=${VALID_CPF}`, { token: admin })).json?.items as Json[];
  assert.deepEqual(found.map((d) => d.id).sort(), ['antiga', String(sent.id)].sort());
});

// ----------------------------------------------------------------------------
// Notas de entrada
// ----------------------------------------------------------------------------

/** Nova consulta ao Ambiente Nacional sem esperar a hora que a SEFAZ exige entre buscas sem novidade. */
async function searchInbound(body: Json | null = null) {
  await setFiscal({ inboundNextAllowedAtMs: 0 });
  return body ? post('/inbound/auto-integrate', body) : h.request('GET', `${API}/inbound/search`, { token: admin });
}

test('FIS-23: nova consulta de notas de entrada não desfaz importação nem manifestação', async () => {
  const accessKey = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 4001 });
  const xml = buildSupplierNfeXml({ accessKey, supplierCnpj: VALID_CNPJ, destCnpj: SYNTHETIC_STORE_1_CNPJ, items: [{ code: 'R1', name: 'Ração', ncm: '23091000', cfop: '5102', qty: 1, unitPrice: 10 }] });
  h.gov.inbound = [{ schema: 'procNFe_v4.00', xml }];
  await searchInbound();
  const id = `dfe_${accessKey}`;
  await h.db.doc(`${S}/fiscalInbound/${id}`).update({ importedToStock: true, manifestStatus: 'confirmacao' });
  await setFiscal({ lastInboundNsu: '0' });
  await searchInbound();
  assert.equal(h.gov.count('distribuicao'), 2, 'a mesma nota veio de novo');
  const saved = (await h.db.doc(`${S}/fiscalInbound/${id}`).get()).data() as Json;
  assert.deepEqual([saved.importedToStock, saved.manifestStatus], [true, 'confirmacao']);

  // Antes de uma hora sem novidade a SEFAZ bloqueia quem pergunta de novo: o sistema nem pergunta.
  const early = await h.request('GET', `${API}/inbound/search`, { token: admin });
  assert.equal(early.status, 200);
  assert.ok(Date.parse(String(early.json?.nextSearchAt)) > Date.now() + 50 * 60_000);
  assert.equal(h.gov.count('distribuicao'), 2);
});

// ----------------------------------------------------------------------------
// NF-e, cancelamento e contingência
// ----------------------------------------------------------------------------

test('FIS-24: nota de consumidor sem CPF sai sem destinatário, com desconto no item e contador avançado', async () => {
  const res = await nfce({ clientTransactionId: 'fis24', discountBrl: 10 });
  assert.equal(res.status, 201, res.text);
  assert.equal(readXmlBlock(h.gov.lastNote, 'dest'), '', 'consumidor não identificado');
  const [line] = readXmlItems(h.gov.lastNote);
  assert.deepEqual([Number(readXmlTag(line, 'qCom')), Number(readXmlTag(line, 'vUnCom')), readXmlTag(line, 'vProd'), readXmlTag(line, 'vDesc'), readXmlTag(line, 'CSOSN')], [1, 150, '150.00', '10.00', '102']);
  assert.deepEqual([sentTag('tPag', 'pag'), sentTag('vPag', 'pag')], ['17', '140.00']);
  assert.equal((await settings()).nfceNextNumber, 2);

  await nfce({ clientTransactionId: 'fis24b', customerDocument: VALID_CPF });
  assert.equal(sentTag('CPF', 'dest'), VALID_CPF);
});

test('FIS-25: NF-e exige endereço, regime regular envia tributos completos e devolução referencia a nota', async (t) => {
  at(t, ANO_TESTE);
  const semEndereco = await nfe({ clientTransactionId: 'fis25a', customerAddress: undefined });
  assert.equal(semEndereco.status, 400);
  assert.equal(semEndereco.json?.error, 'FISCAL_RECIPIENT_ADDRESS_REQUIRED');
  assert.equal((await settings()).nfeNextNumber, 1, 'validação acontece antes de numerar');

  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  const semIcms = await nfe({ clientTransactionId: 'fis25b', items: [item(TAXES)] });
  assert.equal(semIcms.json?.error, 'FISCAL_ICMS_RATE_REQUIRED');
  await h.db.doc(`${S}/products/prod_racao_01`).update({ icmsPercent: 18, pisPercent: 1.65, cofinsPercent: 7.6 });
  const key = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 7 });
  const res = await nfe({ clientTransactionId: 'fis25c', isReturn: true, referenceAccessKey: key, items: [item(TAXES)] });
  assert.equal(res.status, 201, res.text);
  assert.equal(sentTag('finNFe'), '4');
  assert.deepEqual(['CPF', 'xLgr', 'cMun', 'CEP'].map((name) => sentTag(name, 'dest')), [VALID_CPF, SYNTHETIC_ADDRESS.logradouro, '3543402', '14090000']);
  assert.deepEqual([sentTag('CST', 'ICMS'), sentTag('pICMS', 'ICMS')], ['00', '18.0000']);
  assert.deepEqual([sentTag('CST', 'PIS'), sentTag('pPIS', 'PIS'), sentTag('pCOFINS', 'COFINS')].map((v) => Number(v)), [1, 1.65, 7.6]);
  assert.deepEqual([sentTag('CST', 'IBSCBS'), sentTag('cClassTrib', 'IBSCBS'), Number(sentTag('pCBS', 'IBSCBS'))], ['000', '000001', 0.9]);
  assert.equal(Number(sentTag('pIBSUF', 'IBSCBS')) + Number(sentTag('pIBSMun', 'IBSCBS')), 0.1);
  assert.deepEqual([splitIbsRate(0.1, '2026-12-10'), splitIbsRate(0.1, '2027-01-04')], [{ state: 0.1, city: 0 }, { state: 0.05, city: 0.05 }]);
  assert.equal(sentTag('tPag', 'pag'), '90');
});

test('FIS-26: cancelamento sem resposta não muda a nota, e repetir reconhece o que a SEFAZ já registrou', async () => {
  const id = String(docOf(await nfce({ clientTransactionId: 'fis26' })).id);
  const cancel = () => post(`/documents/${id}/cancel`, { reason: 'Cliente desistiu da ração & da coleira' });
  let lost = false;
  h.gov.handler = (call, answer) => {
    const reply = answer();
    if (call.service !== 'evento' || lost) return reply;
    lost = true;
    throw connectionLost(true);
  };
  const first = await cancel();
  assert.equal(first.status, 503, first.text);
  assert.equal(read(`fiscalDocuments/${id}`).status, 'authorized');
  const again = await cancel();
  assert.equal(again.status, 200, again.text);
  assert.equal(read(`fiscalDocuments/${id}`).status, 'canceled');
});

test('FIS-28: NF-e sem resposta não é repetida às cegas nem sai em contingência', async () => {
  goOffline(['autorizacao'], true);
  const timeout = await nfe({ clientTransactionId: 'fis28' });
  assert.equal(timeout.status, 503);
  assert.equal(h.gov.count('status'), 0, 'com dúvida sobre o envio, não abre contingência');
  // A SEFAZ continua fora: enquanto não dá para conferir, nada é reenviado.
  goOffline(['autorizacao', 'consulta'], true);
  assert.equal((await nfe({ clientTransactionId: 'fis28' })).status, 503);
  assert.equal(sentCount(), 1);
  goOnline();
  const done = await nfe({ clientTransactionId: 'fis28' });
  assert.deepEqual([done.status, docOf(done).status, docOf(done).number], [201, 'authorized', 1], done.text);
});

test('FIS-29: sem conexão a NFC-e sai em contingência e depois é transmitida exatamente a mesma nota', async () => {
  goOffline(['autorizacao', 'consulta', 'status']);
  const offline = await nfce({ clientTransactionId: 'fis29', customerDocument: VALID_CPF });
  assert.equal(offline.status, 201, offline.text);
  const doc = docOf(offline);
  assert.deepEqual([doc.status, doc.contingency, doc.number], ['pending_contingency', 9, 1]);
  assert.equal(String(doc.accessKey)[34], '9', 'a chave informa a emissão sem conexão');
  const printed = await h.request('GET', `${API}/documents/${String(doc.id)}/pdf`, { token: admin });
  assert.equal(printed.buffer.subarray(0, 5).toString(), '%PDF-', 'o cliente leva o cupom na hora');

  goOnline();
  const sentLater = await nfce({ clientTransactionId: 'fis29', customerDocument: VALID_CPF });
  assert.deepEqual([docOf(sentLater).status, docOf(sentLater).accessKey], ['authorized', doc.accessKey], sentLater.text);
  assert.equal(h.gov.lastNote.match(/<DigestValue>([^<]+)/)?.[1], String(doc.xmlContent).match(/<DigestValue>([^<]+)/)?.[1]);
  assert.match(h.gov.lastNote, /<tpEmis>9<.*<dhCont>.*<xJust>/s);
  assert.equal(readXmlTag(readXmlBlock(h.gov.lastNote, 'infNFeSupl'), 'qrCode').split('|').length, 8, 'QR Code assinado da contingência');
});

test('FIS-97: o QR Code do cupom sai nítido, com a nota autorizada e em contingência', async () => {
  const check = async (clientTransactionId: string, emissionType: string) => {
    const doc = docOf(await nfce({ clientTransactionId, customerDocument: VALID_CPF }));
    assert.equal(readXmlTag(String(doc.xmlContent), 'tpEmis'), emissionType);
    const file = await h.request('GET', `${API}/documents/${String(doc.id)}/pdf`, { token: admin });
    const width = Number(file.buffer.toString('latin1').match(/\/Subtype \/Image[^>]*?\/Width (\d+)/)?.[1]);
    // A norma pede correção de erro M; em volta, 4 quadradinhos em branco de cada lado.
    const modules = QRCode.create(readXmlTag(String(doc.xmlContent), 'qrCode'), { errorCorrectionLevel: 'M' }).modules.size + 8;
    assert.equal(width % modules, 0, `cada quadradinho tem um número inteiro de pontos (${width}/${modules})`);
    assert.ok(width / modules >= 4, `quadradinho grande o bastante para a câmera (${width}/${modules})`);
    const printed = [...file.buffer.toString('latin1').matchAll(/\/FlateDecode\n>>\nstream\n([^]*?)\nendstream/g)]
      .map(([, body]) => inflateSync(Buffer.from(body, 'latin1')).toString('latin1').match(/([\d.]+) 0 0 -[\d.]+ [\d.]+ [\d.]+ cm\s+\/I/)?.[1])
      .find(Boolean);
    assert.ok(Number(printed) >= 180, `largura impressa, em pontos de 1/72 de polegada: ${printed}`);
  };
  await check('fis97a', '1');
  goOffline(['autorizacao', 'consulta', 'status']);
  await check('fis97b', '9');
});

test('FIS-98: o QR Code usa o endereço atual do RN, de RR e do RJ', () => {
  const address = (uf: string, environment: string) => buildQrCodeUrl(`<tpAmb>${environment}</tpAmb><tpEmis>1</tpEmis>`, 'chave', uf, '');
  assert.equal(address('RN', '1'), 'https://nfce.sefaz.rn.gov.br/consultarNFCe.aspx?p=chave|3|1');
  assert.equal(address('RN', '2'), 'https://hom.nfce.sefaz.rn.gov.br/consultarNFCe.aspx?p=chave|3|2');
  assert.equal(address('RR', '1'), 'https://www.sefaz.rr.gov.br/nfce/servlet/qrcode?p=chave|3|1');
  assert.equal(address('RJ', '2'), 'https://consultadfe.fazenda.rj.gov.br/consultaNFCe/QRCode?p=chave|3|2');
  assert.match(address('SP', '1'), /^https:\/\/www\.nfce\.fazenda\.sp\.gov\.br\/qrcode\?p=/);
});

test('FIS-33: NF-e usa a SEFAZ virtual de contingência só quando ela está ativa', async () => {
  const isBackup = (host: string) => /svc|sefazvirtual|nfe\.fazenda\.gov\.br/.test(host);
  let active = false;
  h.gov.handler = (call, answer) => {
    if (call.service === 'autorizacao' && !isBackup(call.host)) throw connectionLost(false);
    if (call.service === 'status' && !active) return soapReply('NFeStatusServico4', '<retConsStatServ><cStat>113</cStat><xMotivo>SVC em processo de desativacao</xMotivo></retConsStatServ>');
    return answer();
  };
  const closed = await nfe({ clientTransactionId: 'fis33' });
  assert.equal(closed.status, 503, closed.text);
  active = true;
  const open = await nfe({ clientTransactionId: 'fis33' });
  assert.equal(open.status, 201, open.text);
  const last = h.gov.calls.filter((c) => c.service === 'autorizacao').at(-1);
  assert.ok(isBackup(String(last?.host)), last?.host);
  assert.deepEqual([docOf(open).status, String(docOf(open).accessKey)[34], docOf(open).number], ['authorized', '6', 1]);
});

// ----------------------------------------------------------------------------
// Virada de 2027 e reemissão
// ----------------------------------------------------------------------------

test('FIS-30: em 2027 a nota do regime regular usa a CBS oficial; a partir da cobrança o tributo soma e o total bate com o pago', async (t) => {
  const r2 = (n: number) => Math.round((n + 1e-9) * 100) / 100;
  for (const [day, isCollected] of [['2027-01-04', false], ['2027-03-02', true]] as const) {
    await h.resetAndSeed();
    t.mock.timers.reset();
    at(t, `${day}T15:00:00Z`);
    await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
    // Cadastro ainda com as alíquotas de teste de 2026.
    await h.db.doc(`${S}/products/prod_racao_01`).update({ icmsPercent: 18, pisPercent: 1.65, cofinsPercent: 7.6, ...TAXES });
    const res = await nfce({ clientTransactionId: 'fis30', items: [item({ qty: 2 })] });
    assert.equal(res.status, 201, res.text);
    const [line] = readXmlItems(h.gov.lastNote);
    const num = (name: string, from = line) => Number(readXmlTag(from, name));
    assert.deepEqual([num('pIBSUF'), num('pIBSMun'), num('pCBS')], [0.05, 0.05, 10.4], day);
    const contributions = ['PIS', 'COFINS'].map((name) => readXmlTag(readXmlBlock(line, name), 'CST'));
    assert.deepEqual(contributions, isCollected ? ['08', '08'] : ['01', '01'], day);

    const product = num('vProd');
    const icmsBlock = readXmlBlock(line, 'ICMS');
    const icmsBase = num('vBC', icmsBlock);
    const icmsValue = num('vICMS', icmsBlock);
    const taxes = r2(num('vIBSUF') + num('vIBSMun') + num('vCBS'));
    if (isCollected) {
      assert.equal(product, 276.63);
      assert.equal(icmsBase, 300, 'a partir de 01/03/2027 IBS e CBS entram na base do ICMS por padrão');
      assert.equal(icmsValue, 54);
      const taxable = r2(product - icmsValue);
      assert.equal(taxable, 222.63);
      assert.equal(num('vBC', readXmlBlock(line, 'IBSCBS')), taxable);
      assert.equal(taxes, 23.37);
      assert.equal(taxes, r2(2 * r2(taxable * 0.0005) + r2(taxable * 0.104)));
    } else {
      assert.equal(product, 300, 'antes da cobrança o tributo só é informado');
      assert.equal(icmsBase, product);
    }
    const total = r2(product + (isCollected ? taxes : 0));
    assert.ok(total <= 300 && total >= 299.98, `total da nota ${total}`);
    assert.deepEqual([sentTag('tPag', 'pag'), Number(sentTag('vPag', 'pag')), docOf(res).totalBrl], ['17', 300, 300]);
  }
});

test('FIS-31: em 2027 classificação sem redução conferida é recusada antes de consumir número', async (t) => {
  at(t, '2027-01-04T15:00:00Z');
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  const res = await nfce({ clientTransactionId: 'fis31', items: [item({ icmsPercent: 18, ibsPercent: 0.1, cbsPercent: 0.9, ibsCbsClass: '200999' })] });
  assert.equal(res.json?.error, 'FISCAL_CCLASSTRIB_NOT_SUPPORTED', res.text);
  assert.equal((await settings()).nfceNextNumber, 1);
});

test('FIS-32: em 2027 devolução de nota de 2026 mantém os tributos da nota original', async (t) => {
  at(t, '2027-01-04T15:00:00Z');
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  await h.db.doc(`${S}/products/prod_racao_01`).update({ icmsPercent: 18, pisPercent: 1.65, cofinsPercent: 7.6 });
  const key = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 7 });
  assert.equal(key.slice(2, 4), '26');
  const res = await nfe({ clientTransactionId: 'fis32', isReturn: true, referenceAccessKey: key, items: [item({ ibsPercent: 0.1, cbsPercent: 0.9, ibsCbsClass: '000001' })] });
  assert.equal(res.status, 201, res.text);
  const [line] = readXmlItems(h.gov.lastNote);
  assert.deepEqual([readXmlTag(line, 'vProd'), readXmlTag(readXmlBlock(line, 'PIS'), 'CST'), Number(readXmlTag(line, 'pCBS')), Number(readXmlTag(line, 'pIBSUF'))], ['150.00', '01', 0.9, 0.1]);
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
  const third = docOf(await emit());
  assert.equal(third.externalRef, 'ped34-r3');
  assert.equal(sentCount(), 3);
  await h.db.doc(`${S}/orders/ped34`).update({ status: 'cancelado' });
  await h.db.doc(`${S}/fiscalDocuments/${String(third.id)}`).update({ status: 'canceled' });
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
  h.gov.inbound = [{ schema: 'procNFe_v4.00', xml }];
  await setFiscal({ inboundStartDate: '2026-10-01' });
  await searchInbound();
  const res = await post('/inbound/auto-integrate', {});
  assert.equal(res.status, 200, res.text);
  const lots = h.db.listEntries(`${S}/batches`, false).filter((b) => b.data.nfeKey === accessKey);
  const expiry = Object.fromEntries(lots.map((b) => [String(b.data.productName), b.data.expiresAt]));
  assert.deepEqual(expiry, { 'Coleira de Couro G': '9999-12-31', 'Vermífugo 10ml': '2028-03-31' });
});

// ----------------------------------------------------------------------------
// Notas recebidas e devolução
// ----------------------------------------------------------------------------

/** Nota de fornecedor contra a loja, como o Ambiente Nacional entrega: resumo ou XML completo. */
function receivedNote(number: number, dhEmi = '2026-12-20T09:00:00-03:00') {
  const accessKey = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number });
  const full = buildSupplierNfeXml({
    accessKey, supplierCnpj: VALID_CNPJ, supplierName: 'Fornecedor X', destCnpj: SYNTHETIC_STORE_1_CNPJ, number,
    items: [{ code: `C${number}`, name: `Produto ${number}`, ncm: '42010090', cfop: '5102', qty: 2, unitPrice: 50 }],
  }).replace(/<dhEmi>[^<]*/, `<dhEmi>${dhEmi}`);
  const summary = `<resNFe versao="1.01" xmlns="http://www.portalfiscal.inf.br/nfe"><chNFe>${accessKey}</chNFe><CNPJ>${VALID_CNPJ}</CNPJ><xNome>Fornecedor X</xNome><dhEmi>${dhEmi}</dhEmi><tpNF>1</tpNF><vNF>100.00</vNF><cSitNFe>1</cSitNFe></resNFe>`;
  return { accessKey, full: { schema: 'procNFe_v4.00' as const, xml: full }, summary: { schema: 'resNFe_v1.01' as const, xml: summary } };
}

test('FIS-36: notas recebidas — cursor, resumo, compra antiga fora do estoque, nota recusada e cancelada', async (t) => {
  at(t, '2026-12-19T15:00:00Z');
  await setFiscal({ inboundStartDate: '2026-12-19' });
  const antiga = receivedNote(9001, '2026-11-02T09:00:00-03:00');
  const nova = receivedNote(9002);
  const recusada = receivedNote(9003);
  const resumo = receivedNote(9004);
  const transporte = receivedNote(9005);
  const cancelada = receivedNote(9006);
  transporte.full.xml = transporte.full.xml.replace(`<dest><CNPJ>${SYNTHETIC_STORE_1_CNPJ}`, '<dest><CNPJ>11444777000161');
  h.gov.inbound = [
    antiga.full, nova.full, recusada.full, resumo.summary, transporte.full, cancelada.full,
    { schema: 'procEventoNFe_v1.00', xml: `<procEventoNFe><evento><infEvento><chNFe>${cancelada.accessKey}</chNFe><tpEvento>110111</tpEvento></infEvento></evento></procEventoNFe>` },
  ];
  const lots = () => h.db.listEntries(`${S}/batches`, false).map((b) => b.data.nfeKey).filter(Boolean);
  const cursors = () => h.gov.calls.filter((c) => c.service === 'distribuicao').map((c) => Number(readXmlTag(c.xml, 'ultNSU')));

  await searchInbound();
  const refusal = await post(`/inbound/${recusada.accessKey}/manifest`, { eventType: 'desconhecimento' });
  assert.equal(refusal.status, 200, refusal.text);
  const first = await searchInbound({});
  assert.equal(first.status, 200, first.text);
  assert.deepEqual([first.json?.integratedNotesCount, first.json?.waitingManualCount], [1, 1]);
  assert.deepEqual(lots(), [nova.accessKey], 'só a compra feita depois da ativação entra sozinha');
  const notes = first.json?.notes as Json[];
  assert.equal(notes.length, 5, 'nota em que a loja é transportadora não aparece');
  assert.equal(Number((await settings()).lastInboundNsu), 7);

  // Depois da ciência a SEFAZ libera o XML completo, com um NSU novo.
  h.gov.inbound.push(resumo.full);
  await searchInbound();
  const second = await searchInbound({});
  assert.equal(second.json?.integratedNotesCount, 1, 'resumo entra quando o XML é liberado');
  assert.ok(cursors().slice(1).every((c) => c >= 7), 'a consulta continua do cursor guardado');

  const manual = await h.request('POST', `/api/${S}/stock/purchases`, { token: admin, body: { accessKey: antiga.accessKey } });
  assert.equal(manual.status, 201, 'a compra antiga entra quando o lojista pede');
  assert.equal(lots().length, 3);
  assert.ok(!lots().includes(cancelada.accessKey), 'nota cancelada pelo fornecedor não dá entrada');
});

test('FIS-37: manifestação usa o código do evento, vai para o Ambiente Nacional e só muda a nota quando a SEFAZ responde', async () => {
  const chave = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 60 });
  await h.db.doc(`${S}/fiscalInbound/n60`).set({ id: 'n60', accessKey: chave, manifestStatus: 'ciencia', issuedAt: '2026-10-01' });
  const status = () => read('fiscalInbound/n60').manifestStatus;

  goOffline(['evento'], true);
  assert.equal((await post(`/inbound/${chave}/manifest`, { eventType: 'confirmacao' })).status, 503);
  assert.equal(status(), 'ciencia');
  refuseEvents('596', 'Evento apresentado fora do prazo');
  assert.equal((await post(`/inbound/${chave}/manifest`, { eventType: 'confirmacao' })).status, 422);
  assert.equal(status(), 'ciencia');

  goOnline();
  await h.db.doc(`${S}/fiscalInbound/n60`).update({ manifestStatus: 'pendente' });
  const codes = { ciencia: '210210', confirmacao: '210200', desconhecimento: '210220', nao_realizada: '210240' };
  for (const [eventType, code] of Object.entries(codes)) {
    const res = await post(`/inbound/${chave}/manifest`, { eventType, justification: 'Mercadoria recusada na entrega' });
    assert.equal(res.status, 200, res.text);
    assert.ok(res.json?.protocol);
    const call = h.gov.calls.at(-1);
    assert.deepEqual([readXmlTag(call?.xml || '', 'tpEvento'), readXmlTag(call?.xml || '', 'cOrgao'), status()], [code, '91', eventType]);
    assert.match(String(call?.host), /fazenda\.gov\.br$/);
    assert.equal(/<xJust>/.test(call?.xml || ''), ['210220', '210240'].includes(code), 'ciência e confirmação não levam justificativa');
  }
  assert.equal(readXmlTag(h.gov.calls.at(-1)?.xml || '', 'xJust'), 'Mercadoria recusada na entrega');
});

test('FIS-38: devolução do cliente — nota de entrada, item original e saldo respeitado', async () => {
  const venda = docOf(await nfce({ clientTransactionId: 'fis38', discountBrl: 30, items: [item({ name: 'Coleira', unitPrice: 50 }), item({ qty: 2, unitPrice: 125 })] }));
  const chave = String(venda.accessKey);
  const open = async () => (await h.request('GET', `${API}/return-source/${String(venda.id)}`, { token: admin })).json?.source as Json;
  const source = await open();
  assert.equal(source.kind, 'sale');
  const racao = (source.items as Json[])[1];
  assert.deepEqual([racao.itemNumber, racao.qty, racao.availableQty, racao.discountBrl], [2, 2, 2, 25]);

  const devolver = (id: string, qty: number, extra: Json = {}) =>
    nfe({ clientTransactionId: id, customerUf: 'SP', isReturn: true, referenceAccessKey: chave, items: [{ ...racao, cfop: '', qty, discountBrl: 12.5 * qty, originalItemNumber: 2, ...extra }] });
  assert.equal((await devolver('dev-x', 1, { originalItemNumber: undefined })).json?.error, 'FISCAL_RETURN_ITEM_REQUIRED');
  assert.equal((await devolver('dev-y', 3)).json?.error, 'FISCAL_RETURN_EXCEEDS_BALANCE');
  const ok = await devolver('dev-1', 1);
  assert.equal(ok.status, 201, ok.text);
  const [line] = readXmlItems(h.gov.lastNote);
  assert.deepEqual([sentTag('finNFe'), sentTag('tpNF'), readXmlTag(line, 'CFOP'), readXmlTag(line, 'vProd'), readXmlTag(line, 'vDesc')], ['4', '0', '1202', '125.00', '12.50']);
  assert.equal(sentTag('refNFe', 'NFref'), chave);
  assert.equal(sentTag('tPag', 'pag'), '90');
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

  const res = await nfe({ clientTransactionId: 'fis39', customerName: 'Fornecedor', customerDocument: VALID_CNPJ, customerAddress: source.partyAddress, customerUf: 'SP', customerStateRegistration: source.partyStateRegistration, isReturn: true, referenceAccessKey: chave, items: [{ ...original, cfop: '', qty: 4, originalItemNumber: 1 }] });
  assert.equal(res.status, 201, res.text);
  assert.deepEqual([sentTag('tpNF'), sentTag('CFOP'), sentTag('IE', 'dest')], ['1', '5202', '123456789'], 'saída para o fornecedor');
});

test('FIS-41: emissão avulsa no regime regular aceita os tributos digitados na tela, sem produto do cadastro', async (t) => {
  at(t, ANO_TESTE);
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  await h.db.doc(`${S}/settings/main`).set({ ibsRatePercent: 0.1, cbsRatePercent: 0.9 }, { merge: true });
  const avulso = { name: 'Coleira ajustável', ncm: '42010090', cfop: '', unit: 'UN', qty: 1, unitPrice: 40 };
  const emitir = (id: string, tributos: Json) => nfce({ clientTransactionId: id, items: [{ ...avulso, ...tributos }] });
  assert.equal((await emitir('fis41a', {})).json?.error, 'FISCAL_ICMS_RATE_REQUIRED');
  const tributada = await emitir('fis41b', { csosn: '00', icmsPercent: 18, ibsCbsClass: '000001' });
  assert.equal(tributada.status, 201, tributada.text);
  const comSt = await emitir('fis41c', { csosn: '60', ibsCbsClass: '000001' });
  assert.equal(comSt.status, 201, comSt.text);
  const lines = h.gov.sentNotes.map((xml) => ['CST', 'pICMS', 'CFOP', 'cClassTrib'].map((name) => readXmlTag(readXmlItems(xml)[0], name)));
  assert.deepEqual(lines, [
    ['00', '18.0000', '5102', '000001'],
    ['60', '', '5405', '000001'],
  ]);
});

test('FIS-42: nota em processamento recebe a autorização pela consulta, pela lista e pela repetição', async () => {
  for (const via of ['consulta', 'lista', 'repetição']) {
    await h.resetAndSeed();
    // A SEFAZ aceitou o lote, mas ainda não processou.
    h.gov.onAuthorization((_call, answer) => {
      answer();
      return authorizationReply('103', 'Lote recebido com sucesso');
    });
    const pending = docOf(await nfce({ clientTransactionId: `fis42_${via}` }));
    assert.deepEqual([pending.status, pending.number], ['processing', 1], via);
    goOnline();
    if (via === 'consulta') await h.request('GET', `${API}/documents/${String(pending.id)}?refresh=true`, { token: admin });
    else if (via === 'lista') await h.request('GET', `${API}/documents?refresh=true`, { token: admin });
    else await nfce({ clientTransactionId: `fis42_${via}` });
    const saved = read(`fiscalDocuments/${String(pending.id)}`);
    assert.deepEqual([saved.status, saved.accessKey, sentCount()], ['authorized', pending.accessKey, 1], via);
    assert.match(String(saved.xmlContent), /<protNFe /, `${via}: guarda o XML com o protocolo`);
  }
});

test('FIS-45: nota transmitida que não pôde ser gravada é encontrada pela repetição, sem emitir outra', async () => {
  h.db.failNextCommitPathSubstring = `${S}/fiscalDocuments/`;
  const failed = await nfce({ clientTransactionId: 'fis45' });
  assert.deepEqual([failed.status, failed.json?.error, failed.json?.recoverable], [503, 'FISCAL_SAVE_FAILED', true], failed.text);
  assert.equal((await h.db.collection(`${S}/fiscalDocuments`).get()).size, 0);
  const saved = docOf(await nfce({ clientTransactionId: 'fis45' }));
  assert.deepEqual([saved.status, saved.number, saved.accessKey], ['authorized', 1, h.gov.calls[0].accessKey]);
  assert.equal(sentCount(), 1, 'a nota já existe: não transmite de novo');
  assert.equal((await settings()).nfceNextNumber, 2);
  assert.equal(docOf(await nfce({ clientTransactionId: 'fis45' })).id, saved.id);

  // Nota rejeitada e corrigida: a repetição não pode voltar a mostrar a rejeição antiga.
  await h.resetAndSeed();
  reject('778', 'Informado NCM inexistente');
  const rejected = await nfce({ clientTransactionId: 'fis45r' });
  assert.equal(docOf(rejected).status, 'rejected', rejected.text);
  goOnline();
  const fixed = { clientTransactionId: 'fis45r', items: [item({ unitPrice: 151 })] };
  h.db.failNextCommitPathSubstring = `${S}/fiscalDocuments/`;
  assert.equal((await nfce(fixed)).status, 503);
  const corrected = docOf(await nfce(fixed));
  assert.deepEqual([corrected.id, corrected.status, corrected.totalBrl], [docOf(rejected).id, 'authorized', 151]);
  assert.equal(sentCount(), 2);

  // O banco gravou, mas respondeu com erro: a repetição não desfaz o que aconteceu com a nota depois disso.
  await h.resetAndSeed();
  failAfterSaving();
  assert.equal((await nfce({ clientTransactionId: 'fis45a' })).status, 201);
  const [written] = (await h.db.collection(`${S}/fiscalDocuments`).get()).docs;
  await written.ref.update({ status: 'canceled' });
  const kept = docOf(await nfce({ clientTransactionId: 'fis45a' }));
  assert.deepEqual([kept.id, kept.status, sentCount()], [written.id, 'canceled', 1]);
});

/** O banco grava a nota e responde com erro, como numa conexão que cai no fim da transação. */
function failAfterSaving() {
  const apply = h.db.applyAtomicOps.bind(h.db);
  h.db.applyAtomicOps = (ops) => {
    apply(ops);
    if (!ops.some((op) => op.path.startsWith(`${S}/fiscalDocuments/`))) return;
    h.db.applyAtomicOps = apply;
    throw new Error('DEADLINE_EXCEEDED');
  };
}

test('FIS-46: série e contador usados na nota são sempre do mesmo par', async () => {
  // A série da loja muda depois de a emissão ler a configuração e antes de reservar o número.
  const run = h.db.runTransaction.bind(h.db);
  h.db.runTransaction = (fn) => {
    h.db.runTransaction = run;
    h.db.writeDoc(`${S}/settings/fiscal`, 'set', { nfceSerie: '005', nfceNextNumber: 101 }, true);
    return run(fn);
  };
  const doc = docOf(await nfce({ clientTransactionId: 'fis46' }));
  assert.deepEqual([doc.serie, doc.number, sentTag('serie'), sentTag('nNF')], ['005', 101, '5', '101']);
  assert.equal((await settings()).nfceNextNumber, 102);

  // Reenvio de nota que ficou pendente: usa o número reservado na série em que ele foi reservado.
  goOffline(['autorizacao'], true);
  assert.equal((await nfce({ clientTransactionId: 'fis46b' })).status, 503);
  await setFiscal({ nfceSerie: '007', nfceNextNumber: 1 });
  goOnline();
  const resent = docOf(await nfce({ clientTransactionId: 'fis46b' }));
  assert.deepEqual([resent.serie, resent.number], ['005', 102]);
  const cfg = await settings();
  assert.deepEqual([cfg.nfceSerie, cfg.nfceNextNumber], ['007', 1]);
});

test('FIS-48: número já usado por um envio atrasado da mesma venda recupera aquela nota', async () => {
  // O primeiro envio fica preso na rede e só é processado depois de a consulta dizer que ele não consta.
  let release: () => unknown = () => undefined;
  h.gov.onAuthorization((_call, answer) => {
    release = answer;
    throw connectionLost(true);
  });
  assert.equal((await nfce({ clientTransactionId: 'fis48' })).status, 503);
  const firstKey = h.gov.calls[0].accessKey;
  h.gov.onAuthorization((_call, answer) => {
    release();
    return answer();
  });
  const res = await nfce({ clientTransactionId: 'fis48' });
  assert.deepEqual([docOf(res).status, docOf(res).accessKey], ['authorized', firstKey], res.text);
  assert.equal(h.gov.notes.size, 1, 'a venda tem uma nota só');
});

/** A SEFAZ autoriza o primeiro envio, a resposta se perde e a consulta demora a mostrar a nota. */
function authorizeInSilence(next: Parameters<typeof h.gov.onAuthorization>[0]) {
  let first = '';
  let isShown = false;
  h.gov.handler = async (request, answer) => {
    if (request.service === 'autorizacao') {
      if (first) return next(request, answer);
      first = request.accessKey;
      await answer();
      throw connectionLost(true);
    }
    const found = h.gov.notes.get(first);
    if (request.service !== 'consulta' || request.accessKey !== first || isShown || !found) return answer();
    h.gov.notes.delete(first);
    const missing = answer();
    h.gov.notes.set(first, found);
    return missing;
  };
  return { show: () => (isShown = true), key: () => first };
}

test('FIS-63: nota recuperada depois de o número ser recusado fica com o número dela, sem buraco na numeração', async (t) => {
  const usedByOther = (request: { accessKey: string }) =>
    authorizationReply('539', `Rejeicao: Duplicidade de NF-e com diferenca na Chave de Acesso [chNFe: ${'9'.repeat(44)}]`, request.accessKey);
  const sefaz = authorizeInSilence(usedByOther);
  const emit = () => nfce({ clientTransactionId: 'fis63' });
  assert.equal((await emit()).status, 503);
  assert.equal(docOf(await emit()).status, 'rejected');
  sefaz.show();
  const found = docOf(await emit());
  assert.deepEqual([found.status, found.number, found.accessKey], ['authorized', 1, sefaz.key()]);
  assert.match(String(found.danfeSummary), /#1 /);
  assert.deepEqual([(await settings()).nfceNextNumber, sentCount(), h.gov.notes.size], [2, 2, 1]);

  // A primeira não existe mesmo: passado o prazo, a outra sai com número novo.
  await h.resetAndSeed();
  goOffline(['autorizacao'], true);
  assert.equal((await emit()).status, 503);
  h.gov.onAuthorization(usedByOther);
  assert.equal(docOf(await emit()).status, 'rejected');
  goOnline();
  const sent = sentCount();
  const early = await emit();
  assert.deepEqual([early.status, early.json?.error, sentCount()], [503, 'FISCAL_NOTE_UNANSWERED', sent], early.text);
  assert.equal((await settings()).nfceNextNumber, 2);
  skipTime(t, 6);
  const renewed = docOf(await emit());
  assert.deepEqual([renewed.status, renewed.number, (await settings()).nfceNextNumber], ['authorized', 2, 3]);
});

test('FIS-64: a SEFAZ diz que o número já é da primeira nota desta venda: nenhuma outra sai até a consulta mostrá-la', async (t) => {
  const sefaz = authorizeInSilence((_request, answer) => answer());
  const emit = () => nfce({ clientTransactionId: 'fis64' });
  assert.equal((await emit()).status, 503);
  for (const minutes of [6, 12]) {
    skipTime(t, minutes);
    const res = await emit();
    assert.deepEqual([res.status, res.json?.error], [503, 'FISCAL_NOTE_UNANSWERED'], res.text);
  }
  const [stored] = (await h.db.collection(`${S}/fiscalDocuments`).get()).docs.map((d) => d.data() as Json);
  assert.deepEqual([stored.status, stored.accessKey], ['pending_contingency', sefaz.key()]);
  sefaz.show();
  const found = docOf(await emit());
  assert.deepEqual([found.status, found.accessKey, found.number], ['authorized', sefaz.key(), 1]);
  assert.deepEqual([h.gov.notes.size, (await settings()).nfceNextNumber], [1, 2]);
});

test('FIS-65: número devolvido por um envio que não saiu não volta para a mesma venda', async () => {
  const to = (uf: string, price = 151) =>
    nfe({ clientTransactionId: 'fis65', customerUf: uf, customerAddress: { ...UBERLANDIA, uf }, items: [item({ unitPrice: price })] });
  reject('778', 'Informado NCM inexistente');
  assert.equal(docOf(await to('MG', 150)).status, 'rejected');
  goOnline();
  await setFiscal({ nfeSerie: '002', nfeNextNumber: 1 });
  // Toma o número 1 da série nova, não passa na conferência do XML e devolve o número.
  const refused = await to('ZZ');
  assert.deepEqual([refused.json?.error, (await settings()).nfeNextNumber], ['FISCAL_XML_INVALID', 1], refused.text);
  const other = docOf(await nfe({ clientTransactionId: 'fis65b', customerUf: 'MG', customerAddress: UBERLANDIA }));
  const corrected = docOf(await to('MG'));
  assert.deepEqual([other.status, other.number, corrected.status, corrected.number], ['authorized', 1, 'authorized', 2]);
});

test('FIS-50: nota já transmitida é gravada na repetição mesmo sem cota, com pedido cancelado ou emissão pausada', async () => {
  const usage = `organizations/${SYNTHETIC_ORG_1}/usageMeters/current`;
  const obstacles: Array<[string, () => unknown]> = [
    ['cota do mês', () => h.db.doc(usage).set({ fiscalDocumentsCount: 1_000_000 }, { merge: true })],
    ['pedido cancelado', () => h.db.doc(`${S}/orders/ped50`).update({ status: 'cancelado' })],
    ['emissão pausada', () => setFiscal({ emissionPaused: true })],
  ];
  const refused: string[] = [];
  for (const [caso, block] of obstacles) {
    await h.resetAndSeed();
    await h.db.doc(`${S}/orders/ped50`).set({ orderNumber: 'PED-50', status: 'entregue', totalBrl: 150 });
    const body = { orderOrSaleId: 'ped50', items: [item({ ncm: undefined })] };
    h.db.failNextCommitPathSubstring = `${S}/fiscalDocuments/`;
    assert.equal((await nfce(body)).json?.error, 'FISCAL_SAVE_FAILED');
    await block();
    const res = await nfce(body);
    if (res.status !== 201) {
      refused.push(`${caso}: ${String(res.json?.error)}`);
      continue;
    }
    assert.deepEqual([docOf(res).status, docOf(res).number], ['authorized', 1], caso);
    assert.equal(read('orders/ped50').fiscalDocId, docOf(res).id, caso);
    assert.equal(sentCount(), 1, caso);

    // Venda nova continua barrada.
    if (caso !== 'pedido cancelado') assert.notEqual((await nfce({ clientTransactionId: 'fis50n' })).status, 201, caso);
  }
  assert.deepEqual(refused, []);
});

test('FIS-51: erro do banco depois de gravar não vira falha, com pedido ligado e cota contada', async () => {
  await setFiscal({ environment: 'producao' });
  await h.db.doc(`${S}/orders/ped51`).set({ orderNumber: 'PED-51', status: 'entregue', totalBrl: 150 });
  failAfterSaving();
  const res = await nfce({ orderOrSaleId: 'ped51' });
  assert.deepEqual([res.status, docOf(res)?.status], [201, 'authorized'], res.text);
  assert.deepEqual([read('orders/ped51').fiscalDocId, read('orders/ped51').fiscalDocStatus], [docOf(res).id, 'authorized']);
  assert.equal(h.db.dumpDoc(`organizations/${SYNTHETIC_ORG_1}/usageMeters/current`)?.fiscalDocumentsCount, 1);
});

test('FIS-52: tentativa atrasada não toma a venda de uma tentativa mais nova', async () => {
  const lockPath = async () => (await h.db.collection(`${S}/fiscalEmissionLocks`).get()).docs[0].ref.path;
  let path = '';
  h.gov.onAuthorization(async (call) => {
    // Enquanto a SEFAZ responde a primeira, outra tentativa assume a venda.
    path = await lockPath();
    h.db.writeDoc(path, 'set', { attemptCount: 2, state: 'in_flight', startedAtMs: Date.now() }, true);
    return authorizationReply('778', 'Rejeicao: Informado NCM inexistente', call.accessKey);
  });
  await nfce({ clientTransactionId: 'fis52' });
  const lock = h.db.dumpDoc(path) as Json;
  assert.deepEqual([lock.state, lock.attemptCount], ['in_flight', 2]);
  assert.equal((await h.db.collection(`${S}/fiscalDocuments`).get()).size, 0, 'a rejeição antiga não aparece no lugar da nova');
});

test('FIS-53: nota emitida pelo serviço antigo continua legível e não é reenviada às cegas', async () => {
  const accessKey = makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '65', number: 77 });
  await h.db.doc(`${S}/orders/ped53`).set({ orderNumber: 'PED-53', status: 'entregue', totalBrl: 150, fiscalDocId: 'old53' });
  const old = { model: '65', number: 77, provider: 'notaas', orderOrSaleId: 'ped53', externalId: 'ext_53', status: 'processing', totalBrl: 150 };

  await seedDoc('old53', { ...old, accessKey: '' });
  const listed = (await h.request('GET', `${API}/documents`, { token: admin })).json?.items as Json[];
  assert.deepEqual(listed.map((d) => [d.id, d.status]), [['old53', 'processing']]);
  const emit = (extra: Json = {}) => post('/nfce/emit', { orderOrSaleId: 'ped53', paymentMethod: 'pix', items: [item()], ...extra });
  assert.equal((await emit()).json?.error, 'FISCAL_RESEND_CONFIRMATION_REQUIRED');
  assert.equal(h.gov.calls.length, 0);

  // Com a chave gravada, a própria SEFAZ diz se a nota existe.
  await seedDoc('old53', { ...old, accessKey });
  h.gov.notes.set(accessKey, { accessKey, xml: '', protocol: '135260000000077', receivedAt: '2026-10-10T09:00:00-03:00', isCanceled: false, events: [] });
  const found = await emit();
  assert.deepEqual([found.status, docOf(found).id, docOf(found).status], [201, 'old53', 'authorized'], found.text);
  assert.equal(sentCount(), 0);

  // O lojista conferiu no painel antigo que a nota não existe: a venda ganha uma nota nova.
  await h.resetAndSeed();
  await h.db.doc(`${S}/orders/ped53`).set({ orderNumber: 'PED-53', status: 'entregue', totalBrl: 150, fiscalDocId: 'old53' });
  await seedDoc('old53', { ...old, accessKey: '' });
  const confirmed = await emit({ confirmResend: true });
  assert.deepEqual([confirmed.status, docOf(confirmed).status, docOf(confirmed).provider], [201, 'authorized', 'sefaz'], confirmed.text);
});

test('FIS-54: remover o certificado durante a conversão do antigo não o traz de volta', async () => {
  const pfx = createTestPfx({ cnpj: SYNTHETIC_STORE_1_CNPJ, validFrom: new Date('2025-01-01'), validUntil: new Date('2040-01-01') });
  const legacy = { pfxEncrypted: encryptSecret(pfx.toString('base64')), pfxPasswordEncrypted: encryptSecret(SYNTHETIC_PFX_PASSWORD) };
  const secret = (id: string) => `${S}/private_secrets/${id}`;
  const status = async () => ((await h.request('GET', `${API}/config`, { token: admin })).json?.config as { certificate: Json }).certificate.status;
  await h.db.doc(secret('fiscalCertificate')).delete();
  await h.db.doc(secret('fiscal')).set(legacy);
  const run = h.db.runTransaction.bind(h.db);
  h.db.runTransaction = (fn) => {
    // O proprietário remove o certificado depois de o antigo ter sido lido.
    h.db.runTransaction = run;
    h.db.writeDoc(secret('fiscal'), 'delete', {}, false);
    return run(fn);
  };
  assert.equal(await status(), 'missing');
  assert.equal(h.db.dumpDoc(secret('fiscalCertificate')), undefined);

  await h.db.doc(secret('fiscal')).set(legacy);
  assert.equal(await status(), 'valid', 'sem corrida, o antigo é convertido');
  assert.equal(h.db.dumpDoc(secret('fiscal'))?.pfxEncrypted, undefined);
  assert.equal((await h.request('DELETE', `${API}/certificate`, { token: admin })).status, 200);
  assert.equal(await status(), 'missing');
});

test('FIS-66: certificado enviado pela versão anterior depois da conversão é o que vale', async () => {
  const legacyOf = (serialNumber: string) => {
    const pfx = createTestPfx({ cnpj: SYNTHETIC_STORE_1_CNPJ, validFrom: new Date('2025-01-01'), validUntil: new Date('2040-01-01'), serialNumber });
    return { pfxEncrypted: encryptSecret(pfx.toString('base64')), pfxPasswordEncrypted: encryptSecret(SYNTHETIC_PFX_PASSWORD) };
  };
  const secret = (id: string) => `${S}/private_secrets/${id}`;
  const installed = async () => {
    const { status, thumbprint } = ((await h.request('GET', `${API}/config`, { token: admin })).json?.config as { certificate: Json }).certificate;
    assert.equal(status, 'valid');
    return thumbprint;
  };
  await h.db.doc(secret('fiscalCertificate')).delete();
  await h.db.doc(secret('fiscal')).set(legacyOf('0a01'));
  const first = await installed();

  // A versão anterior volta por um tempo, e a loja troca o certificado nela.
  await h.db.doc(secret('fiscal')).set(legacyOf('0a02'));
  const second = await installed();
  assert.notEqual(second, first);
  assert.deepEqual([h.db.dumpDoc(secret('fiscal'))?.pfxEncrypted, await installed()], [undefined, second]);

  // O que não abre não derruba o certificado que já funciona.
  await h.db.doc(secret('fiscal')).set({ ...legacyOf('0a03'), pfxEncrypted: 'ilegível' });
  assert.equal(await installed(), second);

  // O enviado agora prevalece sobre o que a versão anterior deixou.
  await h.db.doc(secret('fiscal')).set(legacyOf('0a04'));
  const pfx = createTestPfx({ cnpj: SYNTHETIC_STORE_1_CNPJ, validFrom: new Date('2025-01-01'), validUntil: new Date('2040-01-01'), serialNumber: '0a05' });
  const upload = await h.request('POST', `${API}/certificate`, {
    token: admin, body: { pfxBase64: pfx.toString('base64'), password: SYNTHETIC_PFX_PASSWORD },
  });
  assert.equal(upload.status, 200, upload.text);
  const current = await installed();
  assert.equal(h.db.dumpDoc(secret('fiscal'))?.pfxEncrypted, undefined);
  assert.equal(await installed(), current);
  assert.notEqual(current, second);
});

test('FIS-55: nota recuperada guarda o que foi enviado, e não o cadastro de agora', async () => {
  const lose = async (id: string) => {
    h.gov.handler = (_call, answer) => {
      answer();
      throw connectionLost(true);
    };
    assert.equal((await nfce({ clientTransactionId: id })).status, 503);
    goOnline();
  };
  await lose('fis55');
  const recovered = docOf(await nfce({ clientTransactionId: 'fis55', items: [item({ name: 'Outro nome', unitPrice: 151 })] }));
  assert.deepEqual([recovered.status, recovered.totalBrl, (recovered.items as Json[])[0].name], ['authorized', 150, 'Ração Premium 15kg']);
  assert.match(String(read(`fiscalDocuments/${String(recovered.id)}`).xmlContent), /<vNF>150\.00<\/vNF>/);

  // O produto perdeu o NCM depois do envio: a nota já existe e é concluída assim mesmo.
  await lose('fis55b');
  const incomplete = { clientTransactionId: 'fis55b', items: [item({ ncm: '123' })] };
  const kept = await nfce(incomplete);
  assert.deepEqual([docOf(kept)?.status, docOf(kept)?.totalBrl, sentCount()], ['authorized', 150, 2], kept.text);

  // Se a SEFAZ não recebeu a nota, aí o cadastro de agora vale, e o motivo aparece.
  goOffline(['autorizacao'], true);
  assert.equal((await nfce({ clientTransactionId: 'fis55c' })).status, 503);
  goOnline();
  const refused = await nfce({ clientTransactionId: 'fis55c', items: [item({ ncm: '123' })] });
  assert.match(String(refused.json?.message), /NCM/, refused.text);
  assert.equal(sentCount(), 3);
});

test('FIS-56: consulta atrasada não mostra como autorizada a nota que acabou de ser cancelada', async () => {
  await h.db.doc(`${S}/orders/ped56`).set({ orderNumber: 'PED-56', status: 'entregue', totalBrl: 150 });
  const { id } = docOf(await nfce({ orderOrSaleId: 'ped56' }));
  let isFirst = true;
  h.gov.handler = async (call, answer) => {
    const late = answer();
    if (call.service === 'consulta' && isFirst) {
      isFirst = false;
      const canceled = await post(`/documents/${String(id)}/cancel`, { reason: 'Venda desfeita pelo cliente no balcão' });
      assert.equal(canceled.status, 200, canceled.text);
    }
    return late;
  };
  const seen = await h.request('GET', `${API}/documents/${String(id)}?refresh=true`, { token: admin });
  assert.deepEqual([(seen.json?.document as Json).status, read('orders/ped56').fiscalDocStatus], ['canceled', 'canceled'], seen.text);
});

test('FIS-57: correção sem resposta não cede a sequência para outra', async () => {
  const id = String(docOf(await nfe({ clientTransactionId: 'fis57' })).id);
  const correct = (text: string) => post(`/nfe/${id}/cce`, { text });
  const lastSeq = () => readXmlTag(h.gov.calls.at(-1)?.xml || '', 'nSeqEvento');
  const [first, second] = ['Corrige o endereço de entrega do cliente', 'Corrige o volume transportado na nota'];
  goOffline(['evento'], true);
  assert.equal((await correct(first)).status, 503);
  goOnline();
  assert.equal((await correct(second)).status, 200);
  assert.equal(lastSeq(), '2');
  assert.equal((await correct(first)).status, 200);
  assert.equal(lastSeq(), '1', 'a repetição usa a sequência que já era dela');
  const saved = read(`fiscalDocuments/${id}`);
  assert.deepEqual([(saved.cceHistory as Json[]).map((c) => c.seq).sort(), saved.pendingCorrections], [[1, 2], []]);
});

test('FIS-58: valor sem peso é dividido entre os itens, e ICMS acima de 100% é recusado', async () => {
  assert.deepEqual(allocateByWeight(10, [0, 0, 0]).reduce((sum, v) => sum + Math.round(v * 100), 0), 1000);
  assert.deepEqual(allocateByWeight(10, [1, 0]), [10, 0]);
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  const res = await nfce({ clientTransactionId: 'fis58', items: [item({ ...TAXES, icmsPercent: 1100 })] });
  assert.deepEqual([res.status, res.json?.error], [422, 'FISCAL_ICMS_RATE_INVALID'], res.text);
  assert.equal(h.gov.calls.length, 0);
});

test('FIS-59: nota que o serviço antigo não respondeu é encerrada pela chave ou liberada para nova emissão', async () => {
  const key = (overrides: { cnpj14?: string; model?: '55' | '65'; number?: number; yymm?: string } = {}) => makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '65', number: 88, ...overrides });
  const accessKey = key();
  await h.db.doc(`${S}/orders/ped59`).set({ orderNumber: 'PED-59', status: 'entregue', totalBrl: 150, fiscalDocId: 'old59' });
  await seedDoc('old59', { model: '65', number: 5, provider: 'notaas', orderOrSaleId: 'ped59', status: 'pending_contingency', totalBrl: 150, accessKey: '' });
  await seedDoc('used59', { model: '65', number: 91, accessKey: key({ number: 91 }) });
  const settle = (body: Json, token?: string) => post('/documents/old59/legacy', body, token);

  assert.equal((await settle({ notIssued: true }, SYNTHETIC_TOKENS.cashierS1)).status, 403);
  for (const [typed, code] of [
    ['123', 'FISCAL_ACCESS_KEY_INVALID'],
    [key({ cnpj14: VALID_CNPJ }), 'FISCAL_ACCESS_KEY_OTHER_COMPANY'],
    [key({ model: '55' }), 'FISCAL_ACCESS_KEY_OTHER_MODEL'],
    [key({ yymm: '2609' }), 'FISCAL_ACCESS_KEY_OTHER_SALE'],
    [key({ number: 91 }), 'FISCAL_ACCESS_KEY_IN_USE'],
    [accessKey, 'FISCAL_LEGACY_NOT_FOUND'],
  ]) {
    assert.equal((await settle({ accessKey: typed })).json?.error, code);
  }
  assert.deepEqual([read('fiscalDocuments/old59').status, read('fiscalDocuments/old59').accessKey], ['processing', '']);

  h.gov.notes.set(accessKey, { accessKey, xml: '', protocol: '135260000000088', receivedAt: '2026-10-10T09:00:00-03:00', isCanceled: true, events: [] });
  const found = await settle({ accessKey: accessKey.replace(/(.{4})/g, '$1 ') });
  assert.deepEqual([docOf(found)?.status, docOf(found)?.number, read('orders/ped59').fiscalDocStatus], ['canceled', 88, 'canceled'], found.text);
  assert.equal((await settle({ notIssued: true })).json?.error, 'FISCAL_LEGACY_SETTLED');
  assert.equal(sentCount(), 0);

  // O painel antigo não tem a nota: a venda ganha uma nova, sem pedir confirmação de novo.
  await seedDoc('old59', { model: '65', provider: 'notaas', orderOrSaleId: 'ped59', status: 'processing', totalBrl: 150, accessKey: '' });
  assert.equal(docOf(await settle({ notIssued: true })).status, 'rejected');
  assert.equal(read('orders/ped59').fiscalDocStatus, 'rejected');
  const again = await nfce({ orderOrSaleId: 'ped59' });
  assert.deepEqual([again.status, docOf(again)?.status, docOf(again)?.provider], [201, 'authorized', 'sefaz'], again.text);
});

test('FIS-60: a mesma chave não encerra duas notas do serviço antigo ao mesmo tempo', async () => {
  const accessKey = makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '65', number: 60 });
  h.gov.notes.set(accessKey, { accessKey, xml: '', protocol: '135260000000060', receivedAt: '2026-10-10T09:00:00-03:00', isCanceled: false, events: [] });
  const ids = ['old60a', 'old60b'];
  for (const id of ids) await seedDoc(id, { model: '65', provider: 'notaas', status: 'processing', accessKey: '' });
  // As duas consultas saem antes de qualquer resposta.
  let asked = 0;
  let release = () => {};
  const bothAsked = new Promise<void>((resolve) => (release = resolve));
  h.gov.handler = async (request, answer) => {
    if (request.service === 'consulta' && (asked += 1) === ids.length) release();
    await bothAsked;
    return answer();
  };
  const answers = await Promise.all(ids.map((id) => post(`/documents/${id}/legacy`, { accessKey })));
  assert.deepEqual(answers.map((r) => r.status).sort(), [200, 409], answers.map((r) => r.text).join());
  assert.equal(answers.find((r) => r.status === 409)?.json?.error, 'FISCAL_ACCESS_KEY_IN_USE');
  assert.deepEqual(ids.map((id) => read(`fiscalDocuments/${id}`).status).sort(), ['authorized', 'processing']);
});

test('FIS-61: depois de a loja informar que a nota antiga não existe, a venda sai sem outra pergunta e com o mesmo número', async () => {
  await setFiscal({ environment: 'producao' });
  await h.db.doc(`${S}/orders/ped61`).set({ orderNumber: 'PED-61', status: 'entregue', totalBrl: 150, fiscalDocId: 'old61' });
  await seedDoc('old61', { model: '65', number: 61, provider: 'notaas', orderOrSaleId: 'ped61', externalRef: 'ped61', status: 'processing', environment: 'production', accessKey: '' });
  const lockId = createHash('sha256').update(`${SYNTHETIC_STORE_1}::65::ped61`).digest('hex').slice(0, 32);
  await h.db.doc(`${S}/fiscalEmissionLocks/${lockId}`).set({
    state: 'failed_recoverable', externalRef: 'ped61', model: '65', serie: '001', allocatedNumber: 61, docId: 'old61', lastPayloadHash: 'antigo', attemptCount: 1, startedAtMs: 1,
  });
  const issue = () => nfce({ orderOrSaleId: 'ped61' });
  assert.equal((await issue()).json?.error, 'FISCAL_RESEND_CONFIRMATION_REQUIRED');
  assert.equal((await post('/documents/old61/legacy', { notIssued: true })).status, 200);
  const res = await issue();
  assert.deepEqual([res.status, docOf(res)?.status, docOf(res)?.number], [201, 'authorized', 61], res.text);
});

test('FIS-62: com o plano encerrado, a loja vê, baixa, cancela e conclui as notas dela, mas não emite outra', async () => {
  const issued = docOf(await nfce({ clientTransactionId: 'fis62' }));
  h.gov.handler = (call, answer) => {
    if (call.service === 'autorizacao' || call.service === 'consulta' || call.service === 'status') throw connectionLost(false);
    return answer();
  };
  const offline = docOf(await nfce({ clientTransactionId: 'fis62b' }));
  assert.equal(offline.status, 'pending_contingency', 'entregue ao cliente sem conexão');
  h.gov.handler = null;
  await h.db.doc(`organizations/${SYNTHETIC_ORG_1}/subscriptions/current`).update({ status: 'canceled' });
  invalidateOrganizationEntitlementCache();

  const get = (path: string) => h.request('GET', `${API}${path}`, { token: admin });
  const month = String(issued.issuedAt).slice(0, 7);
  for (const path of ['/documents', `/documents/${issued.id}`, `/documents/${issued.id}/xml`, `/documents/${issued.id}/pdf`]) {
    assert.equal((await get(path)).status, 200, path);
  }
  assert.equal((await get(`/documents/monthly-xml?month=${month}`)).json?.error, 'MONTHLY_XML_LOCKED', 'só o mês corrente segura o pacote, não o plano');
  assert.equal((await nfce({ clientTransactionId: 'fis62c' })).status, 403, 'nota nova continua bloqueada');
  assert.equal(docOf(await nfce({ clientTransactionId: 'fis62b' })).status, 'authorized', 'a que já saiu é transmitida');
  const canceled = await post(`/documents/${issued.id}/cancel`, { reason: 'Venda desfeita a pedido do cliente' });
  assert.equal(docOf(canceled)?.status ?? canceled.json?.status, 'canceled', canceled.text);
});

test('FIS-67: exclusão de IBS/CBS da base do ICMS em 2027 aplica processo no fisco e é espelhada na devolução da venda', async (t) => {
  at(t, '2027-03-02T15:00:00Z');
  const proc = '0000000-00.2026.8.26.0000';
  await setFiscal({
    taxRegime: 'regime_regular',
    crt: '3',
    taxSetup: {
      version: 1,
      cnpj: SYNTHETIC_STORE_1_CNPJ,
      uf: 'SP',
      regime: 'regime_regular',
      confirmedAt: '2027-03-01T12:00:00.000Z',
      confirmedByName: 'Dono',
      reviewBy: '2027-09-01',
      hash: 'test-hash',
      profit: 'presumido',
      icmsPercent: 18,
      groups: {},
      ncmRules: [],
      newProducts: { active: false },
      excludeIbsCbsFromIcmsBase: true,
      icmsBaseProcessNumber: proc,
    },
  });
  await h.db.doc(`${S}/products/prod_racao_01`).update({ icmsPercent: 18, pisPercent: 1.65, cofinsPercent: 7.6, ...TAXES });
  const sale = await nfce({ clientTransactionId: 'fis67-sale', items: [item({ qty: 2 })] });
  assert.equal(sale.status, 201, sale.text);
  const [saleLine] = readXmlItems(h.gov.lastNote);
  const num = (name: string, from = saleLine) => Number(readXmlTag(from, name));
  assert.equal(num('vProd'), 276.22);
  assert.equal(num('vBC', readXmlBlock(saleLine, 'ICMS')), 276.22);
  assert.equal(num('vICMS', readXmlBlock(saleLine, 'ICMS')), 49.72);
  assert.equal(num('vBC', readXmlBlock(saleLine, 'IBSCBS')), 226.5);
  assert.ok(sentTag('infAdFisco').includes(proc), `infAdFisco deveria citar ${proc}: ${sentTag('infAdFisco')}`);

  // Loja volta ao padrão (IBS/CBS na base), mas a devolução da venda anterior espelha a venda original.
  await h.db.doc(`${S}/settings/fiscal`).update({ 'taxSetup.excludeIbsCbsFromIcmsBase': false, 'taxSetup.icmsBaseProcessNumber': '' });
  const saleDoc = docOf(sale);
  const ret = await nfe({
    clientTransactionId: 'fis67-ret',
    isReturn: true,
    referenceAccessKey: String(saleDoc.accessKey),
    items: [item({ qty: 2, originalItemNumber: 1, icmsPercent: 18, ...TAXES })],
  });
  assert.equal(ret.status, 201, ret.text);
  const [retLine] = readXmlItems(h.gov.lastNote);
  assert.equal(num('vProd', retLine), 276.22);
  assert.equal(num('vBC', readXmlBlock(retLine, 'ICMS')), 276.22);
  assert.equal(num('vICMS', readXmlBlock(retLine, 'ICMS')), 49.72);
  assert.equal(num('vBC', readXmlBlock(retLine, 'IBSCBS')), 226.5);
});

test('FIS-68: devolução ao fornecedor em 2027 não remove IBS/CBS duas vezes e espelha a base do ICMS do XML da compra', async (t) => {
  at(t, '2027-03-05T15:00:00Z');
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  const build2027PurchaseXml = (params: {
    accessKey: string;
    number: number;
    vProd: string;
    vBC: string;
    vICMS: string;
    vIbsBc: string;
    vIBS: string;
    vCBS: string;
    vNFTot: string;
  }) =>
    `<?xml version="1.0" encoding="UTF-8"?><nfeProc versao="4.00"><NFe><infNFe Id="NFe${params.accessKey}" versao="4.00">` +
    `<ide><cUF>35</cUF><mod>55</mod><serie>1</serie><nNF>${params.number}</nNF><dhEmi>2027-03-02T10:00:00-03:00</dhEmi></ide>` +
    `<emit><CNPJ>${VALID_CNPJ}</CNPJ><xNome>Fornecedor 2027 Ltda</xNome>` +
    `<enderEmit><xLgr>Rua B</xLgr><nro>5</nro><xBairro>Industrial</xBairro><cMun>3550308</cMun><xMun>São Paulo</xMun><UF>SP</UF><CEP>01001000</CEP></enderEmit><IE>123456789</IE></emit>` +
    `<dest><CNPJ>${SYNTHETIC_STORE_1_CNPJ}</CNPJ><xNome>CampoPet Loja Alpha</xNome></dest>` +
    `<det nItem="1"><prod><cProd>R1</cProd><xProd>Ração 2027</xProd><NCM>23091000</NCM><CFOP>5102</CFOP><uCom>UN</uCom><qCom>1</qCom><vUnCom>${params.vProd}</vUnCom><vProd>${params.vProd}</vProd></prod>` +
    `<imposto><ICMS><ICMS00><orig>0</orig><CST>00</CST><vBC>${params.vBC}</vBC><pICMS>12.0000</pICMS><vICMS>${params.vICMS}</vICMS></ICMS00></ICMS>` +
    `<PIS><PISNT><CST>08</CST></PISNT></PIS><COFINS><COFINSNT><CST>08</CST></COFINSNT></COFINS>` +
    `<IBSCBS><CST>000</CST><cClassTrib>000001</cClassTrib><gIBSCBS><vBC>${params.vIbsBc}</vBC>` +
    `<gIBSUF><pIBSUF>0.0500</pIBSUF><vIBSUF>0.05</vIBSUF></gIBSUF>` +
    `<gIBSMun><pIBSMun>0.0500</pIBSMun><vIBSMun>0.05</vIBSMun></gIBSMun><vIBS>${params.vIBS}</vIBS>` +
    `<gCBS><pCBS>10.4000</pCBS><vCBS>${params.vCBS}</vCBS></gCBS></gIBSCBS></IBSCBS></imposto></det>` +
    `<total><ICMSTot><vNF>${params.vProd}</vNF></ICMSTot><vNFTot>${params.vNFTot}</vNFTot></total>` +
    `</infNFe></NFe></nfeProc>`;

  // Caso A: fornecedor incluiu IBS/CBS na base do ICMS (referência SEFA-PR/Caneva).
  const keyIn = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 7201, yymm: '2703' });
  const xmlIn = build2027PurchaseXml({
    accessKey: keyIn,
    number: 7201,
    vProd: '115.07',
    vBC: '125.57',
    vICMS: '15.07',
    vIbsBc: '100.00',
    vIBS: '0.10',
    vCBS: '10.40',
    vNFTot: '125.57',
  });
  await h.db.doc(`${S}/fiscalInbound/n7201`).set({ id: 'n7201', accessKey: keyIn, issuedAt: '2027-03-02', xmlContent: xmlIn, manifestStatus: 'confirmacao' });
  const srcIn = (await h.request('GET', `${API}/return-source/${keyIn}`, { token: admin })).json?.source as Json;
  const origIn = (srcIn.items as Json[])[0];
  assert.deepEqual([origIn.unitPrice, origIn.icmsPercent, origIn.ibsCbsClass], [115.07, 12, '000001']);
  const retIn = await nfe({
    clientTransactionId: 'fis68-in',
    customerName: 'Fornecedor 2027 Ltda',
    customerDocument: VALID_CNPJ,
    customerAddress: srcIn.partyAddress,
    customerUf: 'SP',
    customerStateRegistration: srcIn.partyStateRegistration,
    isReturn: true,
    referenceAccessKey: keyIn,
    items: [{ ...origIn, cfop: '', qty: 1, originalItemNumber: 1 }],
  });
  assert.equal(retIn.status, 201, retIn.text);
  const [lineIn] = readXmlItems(h.gov.lastNote);
  const num = (name: string, from: string) => Number(readXmlTag(from, name));
  assert.equal(num('vProd', lineIn), 115.07);
  assert.equal(num('vBC', readXmlBlock(lineIn, 'ICMS')), 125.57);
  assert.equal(num('vICMS', readXmlBlock(lineIn, 'ICMS')), 15.07);
  assert.equal(num('vBC', readXmlBlock(lineIn, 'IBSCBS')), 100);
  assert.equal(num('vItem', lineIn), 125.57);

  // Caso B: fornecedor excluiu IBS/CBS da base do ICMS.
  const keyOut = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 7202, yymm: '2703' });
  const xmlOut = build2027PurchaseXml({
    accessKey: keyOut,
    number: 7202,
    vProd: '114.95',
    vBC: '114.95',
    vICMS: '13.79',
    vIbsBc: '101.16',
    vIBS: '0.10',
    vCBS: '10.52',
    vNFTot: '125.57',
  });
  await h.db.doc(`${S}/fiscalInbound/n7202`).set({ id: 'n7202', accessKey: keyOut, issuedAt: '2027-03-02', xmlContent: xmlOut, manifestStatus: 'confirmacao' });
  const srcOut = (await h.request('GET', `${API}/return-source/${keyOut}`, { token: admin })).json?.source as Json;
  const origOut = (srcOut.items as Json[])[0];
  const retOut = await nfe({
    clientTransactionId: 'fis68-out',
    customerName: 'Fornecedor 2027 Ltda',
    customerDocument: VALID_CNPJ,
    customerAddress: srcOut.partyAddress,
    customerUf: 'SP',
    customerStateRegistration: srcOut.partyStateRegistration,
    isReturn: true,
    referenceAccessKey: keyOut,
    items: [{ ...origOut, cfop: '', qty: 1, originalItemNumber: 1 }],
  });
  assert.equal(retOut.status, 201, retOut.text);
  const [lineOut] = readXmlItems(h.gov.lastNote);
  assert.equal(num('vProd', lineOut), 114.95);
  assert.equal(num('vBC', readXmlBlock(lineOut, 'ICMS')), 114.95);
  assert.equal(num('vICMS', readXmlBlock(lineOut, 'ICMS')), 13.79);
  assert.equal(num('vBC', readXmlBlock(lineOut, 'IBSCBS')), 101.16);
  assert.equal(num('vItem', lineOut), 125.57);

  // Mesmo com processo judicial próprio da loja configurado, a devolução ao fornecedor não pode levar o número dele (LC 214/2025).
  const keyOutProc = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 7203, yymm: '2703' });
  const xmlOutProc = build2027PurchaseXml({
    accessKey: keyOutProc,
    number: 7203,
    vProd: '114.95',
    vBC: '114.95',
    vICMS: '13.79',
    vIbsBc: '101.16',
    vIBS: '0.10',
    vCBS: '10.52',
    vNFTot: '125.57',
  });
  await h.db.doc(`${S}/fiscalInbound/n7203`).set({ id: 'n7203', accessKey: keyOutProc, issuedAt: '2027-03-02', xmlContent: xmlOutProc, manifestStatus: 'confirmacao' });
  const srcOutProc = (await h.request('GET', `${API}/return-source/${keyOutProc}`, { token: admin })).json?.source as Json;
  const origOutProc = (srcOutProc.items as Json[])[0];
  const storeProc = '0009999-11.2027.8.26.0100';
  await h.db.doc(`${S}/settings/fiscal`).set(
    {
      taxSetup: {
        version: 1,
        cnpj: SYNTHETIC_STORE_1_CNPJ,
        uf: 'SP',
        regime: 'regime_regular',
        confirmedAt: '2027-03-01T12:00:00.000Z',
        confirmedByName: 'Dono',
        reviewBy: '2027-09-01',
        hash: 'test-hash-proc',
        profit: 'presumido',
        icmsPercent: 18,
        groups: {},
        ncmRules: [],
        newProducts: { active: false },
        excludeIbsCbsFromIcmsBase: true,
        icmsBaseProcessNumber: storeProc,
      },
    },
    { merge: true },
  );
  const retOutWithStoreProc = await nfe({
    clientTransactionId: 'fis68-out-no-proc',
    customerName: 'Fornecedor 2027 Ltda',
    customerDocument: VALID_CNPJ,
    customerAddress: srcOutProc.partyAddress,
    customerUf: 'SP',
    customerStateRegistration: srcOutProc.partyStateRegistration,
    isReturn: true,
    referenceAccessKey: keyOutProc,
    items: [{ ...origOutProc, cfop: '', qty: 1, originalItemNumber: 1 }],
  });
  assert.equal(retOutWithStoreProc.status, 201, retOutWithStoreProc.text);
  assert.ok(!sentTag('infAdFisco').includes(storeProc), `infAdFisco não deve vazar processo da loja: ${sentTag('infAdFisco')}`);
});

// ----------------------------------------------------------------------------
// Conferência do fiscal tributário
// ----------------------------------------------------------------------------

const REGULAR = { taxRegime: 'regime_regular', crt: '3' };
const OTHER_STATE = { customerUf: 'MG', customerAddress: UBERLANDIA };

test('FIS-69: a devolução do cliente repete a nota original mesmo se a tabela de impostos mudou depois', async (t) => {
  at(t, ANO_TESTE);
  await setFiscal(REGULAR);
  const xampu = { productId: 'prod_racao_01', name: 'Xampu', ncm: '33079000', unit: 'UN', qty: 1, unitPrice: 100 };
  const sold = docOf(await nfce({ clientTransactionId: 'fis69', items: [{ ...xampu, csosn: '00', icmsPercent: 18, ...TAXES }] }));
  const { suggestTaxSetup } = await import('../../src/lib/itemTaxes.ts');
  await setFiscal({ taxSetup: { ...suggestTaxSetup(), profit: 'real', icmsPercent: 20, fcpPercent: 2, version: 1, cnpj: SYNTHETIC_STORE_1_CNPJ, uf: 'SP', regime: 'regime_regular', confirmedAt: '2026-12-10T00:00:00Z', confirmedByName: 'M', reviewBy: '2027-06-01', hash: 'h' } });
  await h.db.doc(`${S}/products/prod_racao_01`).update({ taxByTable: true, ncm: '33079000' });
  // A tela não decide o imposto: mesmo enviado errado, vale o que a nota original guardou.
  const res = await nfe({ clientTransactionId: 'fis69d', customerUf: 'SP', isReturn: true, referenceAccessKey: sold.accessKey, items: [{ ...xampu, csosn: '00', icmsPercent: 7, pisCofins: 'aliquota_zero', originalItemNumber: 1 }] });
  assert.equal(res.status, 201, res.text);
  assert.deepEqual(['CST', 'pICMS', 'pFCP'].map((tag) => sentTag(tag, 'ICMS')), ['00', '18.0000', '']);
  assert.deepEqual([sentTag('CST', 'PIS'), Number(sentTag('pPIS', 'PIS')), Number(sentTag('pCOFINS', 'COFINS'))], ['01', 0.65, 3]);
});

test('FIS-70: venda feita no Simples não é devolvida com imposto depois da troca de regime', async (t) => {
  at(t, ANO_TESTE);
  const sold = docOf(await nfce({ clientTransactionId: 'fis70' }));
  await setFiscal(REGULAR);
  const res = await nfe({ clientTransactionId: 'fis70d', customerUf: 'SP', isReturn: true, referenceAccessKey: sold.accessKey, items: [item({ icmsPercent: 18, ...TAXES, originalItemNumber: 1 })] });
  assert.deepEqual([res.status, res.json?.error], [422, 'FISCAL_RETURN_REGIME_CHANGED'], res.text);
  assert.equal(sentCount(), 1);
});

/** Compra que chegou, com o XML mudado por `change`, e a devolução dela ao fornecedor. */
async function returnPurchase(number: number, change: (xml: string) => string = (xml) => xml) {
  const key = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number });
  const xml = buildSupplierNfeXml({ accessKey: key, supplierCnpj: VALID_CNPJ, destCnpj: SYNTHETIC_STORE_1_CNPJ, number, items: [{ code: 'A', name: 'Ração Lote Ruim', ncm: '23091000', cfop: '5102', qty: 2, unitPrice: 50, icmsPct: 18 }] });
  await h.db.doc(`${S}/fiscalInbound/n${number}`).set({ id: `n${number}`, accessKey: key, issuedAt: '2026-10-15', xmlContent: change(xml), manifestStatus: 'confirmacao' });
  const [original] = ((await h.request('GET', `${API}/return-source/${key}`, { token: admin })).json?.source as { items: Json[] }).items;
  const res = await nfe({ clientTransactionId: `ret_${number}`, customerName: 'Fornecedor', customerDocument: VALID_CNPJ, customerUf: 'SP', customerStateRegistration: '123456789', isReturn: true, referenceAccessKey: key, items: [{ ...original, cfop: '', qty: 1, originalItemNumber: 1 }] });
  return { original, res };
}

test('FIS-71: devolução de compra: no Simples o ICMS volta destacado com CSOSN 900; com ST ou IPI o sistema recusa', async () => {
  const { res } = await returnPurchase(7201);
  assert.equal(res.status, 201, res.text);
  assert.deepEqual(['CSOSN', 'vBC', 'pICMS', 'vICMS'].map((tag) => sentTag(tag, 'ICMS')), ['900', '50.00', '18.0000', '9.00']);
  assert.deepEqual([sentTag('CFOP'), sentTag('vBC', 'ICMSTot'), sentTag('vICMS', 'ICMSTot')], ['5202', '50.00', '9.00']);

  const withSt = await returnPurchase(7202, (xml) => xml.replace('<ICMS00><CST>00</CST><pICMS>18.00</pICMS></ICMS00>', '<ICMS10><orig>2</orig><CST>10</CST><pICMS>18.00</pICMS><vICMSST>7.20</vICMSST></ICMS10>'));
  assert.match(String(withSt.original.blockedReason), /ICMS-ST/);
  assert.deepEqual([withSt.res.status, withSt.res.json?.error], [422, 'FISCAL_RETURN_TAX_NOT_SUPPORTED']);
  const withIpi = await returnPurchase(7203, (xml) => xml.replace('<PIS>', '<IPI><cEnq>999</cEnq><IPITrib><CST>50</CST><vIPI>10.00</vIPI></IPITrib></IPI><PIS>'));
  assert.match(String(withIpi.res.json?.message), /IPI/);
  assert.equal(sentCount(), 1);

  // Regime regular devolvendo a fornecedor do Simples, que não destaca o ICMS: nenhuma alíquota é inventada.
  await setFiscal(REGULAR);
  await h.db.doc(`${S}/products/prod_racao_01`).update({ icmsPercent: 18 });
  const fromSimples = await returnPurchase(7204, (xml) => xml.replace('<ICMS00><CST>00</CST><pICMS>18.00</pICMS></ICMS00>', '<ICMSSN102><orig>0</orig><CSOSN>102</CSOSN></ICMSSN102>'));
  assert.match(String(fromSimples.res.json?.message), /não inventa a alíquota/);
});

test('FIS-72: no regime regular, ICMS-ST pago aqui não cobre venda para outro estado', async (t) => {
  at(t, ANO_TESTE);
  await setFiscal(REGULAR);
  const items = [item({ csosn: '60', cest: '2200100', ...TAXES })];
  for (const [id, customerStateRegistration] of [['fis72a', ''], ['fis72b', '0623079040081']]) {
    const res = await nfe({ clientTransactionId: id, ...OTHER_STATE, customerStateRegistration, items });
    assert.deepEqual([res.status, res.json?.error], [422, 'FISCAL_ST_OTHER_STATE'], res.text);
  }
  assert.equal((await nfe({ clientTransactionId: 'fis72c', customerUf: 'SP', items })).status, 201);
});

test('FIS-73: CSOSN que só vale no Simples não vira venda sem ICMS no regime regular', async (t) => {
  at(t, ANO_TESTE);
  await setFiscal(REGULAR);
  for (const csosn of ['103', '400']) {
    const res = await nfce({ clientTransactionId: `fis73_${csosn}`, items: [item({ csosn, ...TAXES })] });
    assert.deepEqual([res.status, res.json?.error], [422, 'FISCAL_CSOSN_OF_SIMPLES'], res.text);
  }
  assert.equal(sentCount(), 0);
});

test('FIS-74: a partir da cobrança, insumo agropecuário para quem tem inscrição estadual não sai com IBS e CBS a mais', async (t) => {
  await setFiscal(REGULAR);
  await h.db.doc(`${S}/settings/main`).set({ ibsRatePercent: 0.1, cbsRatePercent: 10.4 }, { merge: true });
  const items = [item({ csosn: '00', icmsPercent: 18, ibsCbsClass: '200038', ncm: '31052000' })];
  const sell = (id: string, customerStateRegistration = '') => nfe({ clientTransactionId: id, customerUf: 'SP', customerStateRegistration, items });
  at(t, '2027-02-10T15:00:00Z');
  const before = await sell('fis74a', '110042490114');
  assert.equal(before.status, 201, before.text);
  t.mock.timers.setTime(Date.parse('2027-03-02T15:00:00Z'));
  const blocked = await sell('fis74b', '110042490114');
  assert.deepEqual([blocked.status, blocked.json?.error], [422, 'FISCAL_DEFERRAL_NOT_SUPPORTED'], blocked.text);
  const consumer = await sell('fis74c');
  assert.equal(consumer.status, 201, consumer.text);
});

test('FIS-75: em 2027 vPag acompanha vNFTot (evita rejeição 866) e DANFE usa vNFTot sem troco falso e sem deslocar fuso horário', async (t) => {
  at(t, '2027-03-05T01:30:00Z'); // 2027-03-04 22:30:00-03:00 em Brasília
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  await h.db.doc(`${S}/products/prod_racao_01`).update({ csosn: '00', icmsPercent: 18, ...TAXES });
  // R$ 13,47 (ICMS 18%, IBS 0.1%, CBS 10.4%) arredonda vNFTot para R$ 13,45 — vPag deve bater com vNFTot.
  const res = await nfce({
    clientTransactionId: 'fis75-1347',
    paymentMethod: 'pix',
    items: [item({ unitPrice: 13.47 })],
  });
  assert.equal(res.status, 201, res.text);
  const xml = h.gov.lastNote;
  const vNFTot = Number(readXmlTag(xml, 'vNFTot'));
  const vPag = Number(readXmlTag(xml, 'vPag'));
  assert.equal(vNFTot, 13.45);
  assert.equal(vPag, vNFTot, 'vPag não pode ultrapassar vNFTot sem vTroco (rejeição 866)');

  // Cópia de impressão do DANFE mantém hora local de Brasília e alinha vNF a vNFTot (sem mudar XML salvo).
  const printable = preparePrintableXml(xml, false);
  assert.equal(readXmlTag(readXmlBlock(printable, 'ICMSTot'), 'vNF'), '13.45');
  assert.match(readXmlTag(printable, 'dhEmi'), /^2027-03-04T22:30:00$/);
  assert.match(readXmlTag(xml, 'dhEmi'), /^2027-03-04T22:30:00-03:00$/);
});

test('FIS-76: Simples Nacional em 2027 informa a parte de IBS e a de CBS do DAS, sem os totais do regime regular (1118)', async (t) => {
  at(t, '2027-03-05T15:00:00Z');
  await setFiscal({ taxRegime: 'simples_nacional', crt: '1', simplesRates: { ibs: 0.0129, cbs: 1.1612 } });
  const sell = async (clientTransactionId: string, ibsCbsClass: string) => {
    const res = await nfce({ clientTransactionId, items: [item({ unitPrice: 1000, csosn: '102', ibsCbsClass })] });
    assert.equal(res.status, 201, res.text);
    return h.gov.lastNote;
  };
  const xml = await sell('fis76-sn2027', '000001');
  const [line] = readXmlItems(xml);
  const itemIbsCbs = readXmlBlock(line, 'IBSCBS');
  const totIbsCbs = readXmlBlock(xml, 'IBSCBSTot');

  assert.deepEqual([readXmlTag(itemIbsCbs, 'CST'), readXmlTag(itemIbsCbs, 'cClassTrib')], ['000', '000001']);
  // O Anexo XVIII da LC 214/2025 já reparte IBS no DAS de 2027 e 2028: a nota não pode omitir.
  assert.deepEqual([readXmlTag(itemIbsCbs, 'pIBSSN'), readXmlTag(itemIbsCbs, 'vIBSSN')], ['0.0129', '0.13']);
  assert.deepEqual([readXmlTag(itemIbsCbs, 'pCBSSN'), readXmlTag(itemIbsCbs, 'vCBSSN')], ['1.1612', '11.61']);
  assert.equal(itemIbsCbs.includes('<gIBSCBS>'), false);
  assert.equal(totIbsCbs.includes('<gIBS>'), false, 'IBSCBSTot não pode carregar gIBS zerado do regime regular (rejeição 1118)');
  assert.equal(totIbsCbs.includes('<gCBS>'), false, 'IBSCBSTot não pode carregar gCBS zerado do regime regular (rejeição 1118)');
  assert.deepEqual([readXmlTag(totIbsCbs, 'vIBSSN'), readXmlTag(totIbsCbs, 'vCBSSN')], ['0.13', '11.61']);

  // Na cópia de impressão, gTribSN não gera tabela RTC zerada.
  const printable = preparePrintableXml(xml, false);
  assert.equal(printable.includes('<IBSCBSTot>'), false);

  // O item com redução leva o código da própria tabela, igual ao de qualquer emitente.
  const reduced = readXmlBlock(readXmlItems(await sell('fis76-red', '200038'))[0], 'IBSCBS');
  assert.deepEqual([readXmlTag(reduced, 'CST'), readXmlTag(reduced, 'cClassTrib')], ['200', '200038']);
});

test('FIS-77: bloqueia CST/CSOSN proibidos na NFC-e/MEI/não contribuinte (782/383/600/382), impede cBenef em CST 00 (931) e rejeita UF divergente (773/774)', async () => {
  // MEI na NFC-e não aceita CSOSN 400 ou 900 (rejeição 782).
  await setFiscal({ taxRegime: 'mei', crt: '4' });
  const mei900 = await nfce({ clientTransactionId: 'fis77-mei', items: [item({ csosn: '900' })] });
  assert.deepEqual([mei900.status, mei900.json?.error], [422, 'FISCAL_SITUATION_NOT_ALLOWED']);

  // Simples Nacional com CSOSN 101 na NFC-e (rejeição 383) ou NF-e para não contribuinte (rejeição 600).
  await setFiscal({ taxRegime: 'simples_nacional', crt: '1' });
  const sn101Nfce = await nfce({ clientTransactionId: 'fis77-101a', items: [item({ csosn: '101' })] });
  assert.deepEqual([sn101Nfce.status, sn101Nfce.json?.error], [422, 'FISCAL_SITUATION_NOT_ALLOWED']);
  const sn101Nfe = await nfe({
    clientTransactionId: 'fis77-101b',
    customerUf: 'SP',
    customerAddress: SYNTHETIC_ADDRESS,
    items: [item({ csosn: '101' })],
  });
  assert.deepEqual([sn101Nfe.status, sn101Nfe.json?.error], [422, 'FISCAL_SITUATION_NOT_ALLOWED']);

  // Regime Regular: CST 50/51 proibidos na NFC-e (rejeição 382) e cBenef não sai em CST 00 (rejeição 931).
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  await h.db.doc(`${S}/products/prod_racao_01`).update({ icmsPercent: 18, ...TAXES });
  const reg51 = await nfce({ clientTransactionId: 'fis77-51', items: [item({ csosn: '51', icmsPercent: 18, ...TAXES })] });
  assert.deepEqual([reg51.status, reg51.json?.error], [422, 'FISCAL_SITUATION_NOT_ALLOWED']);

  const reg00 = await nfce({
    clientTransactionId: 'fis77-cbenef00',
    items: [item({ csosn: '00', icmsPercent: 18, cBenef: 'SP020410', ...TAXES })],
  });
  assert.equal(reg00.status, 201, reg00.text);
  assert.equal(h.gov.lastNote.includes('<cBenef>'), false, 'cBenef não deve sair em CST 00 (rejeição 931)');

  // NF-e de entrega com UF informada divergente da UF do endereço é recusada (rejeições 773/774).
  const mismatch = await nfe({
    clientTransactionId: 'fis77-uf',
    isDelivery: true,
    customerUf: 'MG',
    customerAddress: SYNTHETIC_ADDRESS, // SP
    items: [item({ csosn: '00', icmsPercent: 18, ...TAXES })],
  });
  assert.deepEqual([mismatch.status, mismatch.json?.error], [400, 'FISCAL_RECIPIENT_UF_MISMATCH']);
});

test('FIS-78: SVC-AN usa o endereço unificado sefazvirtual.fazenda.gov.br, SOAP sem prefixo é aceito e inboundXml ignora retTransp e decodifica entidades numéricas', () => {
  // O governo desligou svc.fazenda.gov.br (homologação em 16/07/2024, produção em 11/02/2025) e unificou o SVC-AN no endereço do SVAN.
  assert.equal(new URL(getSvcUrl('SP', 'producao', 'NFeAutorizacao', 'SVC-AN')).host, 'www.sefazvirtual.fazenda.gov.br');
  assert.equal(new URL(getSvcUrl('SP', 'homologacao', 'NFeAutorizacao', 'SVC-AN')).host, 'hom.sefazvirtual.fazenda.gov.br');
  // Envelope SOAP 1.2 sem prefixo de namespace é normalizado.
  assert.match(normalizeEnvelope('<Envelope xmlns="http://www.w3.org/2003/05/soap-envelope"><Body><ok/></Body></Envelope>'), /<soap:Body><ok\/><\/soap:Body>/);

  // isOrdinaryPurchase exige CFOP dentro de <prod> e ignora <retTransp><CFOP>5353</CFOP></retTransp>.
  assert.equal(isOrdinaryPurchase('<NFe><ide><tpNF>1</tpNF><finNFe>1</finNFe></ide></NFe>'), false, 'sem CFOP não é compra comum');
  assert.equal(
    isOrdinaryPurchase(
      '<NFe><ide><tpNF>1</tpNF><finNFe>1</finNFe></ide><det nItem="1"><prod><CFOP>5102</CFOP></prod></det><transp><retTransp><CFOP>5353</CFOP></retTransp></transp></NFe>',
    ),
    true,
  );
  // Entidades numéricas em xNome são decodificadas corretamente.
  const key = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 7801 });
  const { documents } = readDistributedDocuments(
    [{ nsu: '000000000000001', schema: 'resNFe_v1.01', xml: `<resNFe><chNFe>${key}</chNFe><CNPJ>${VALID_CNPJ}</CNPJ><xNome>D&#39;Avila &amp; Cia &#x27;Pet&#x27;</xNome><dhEmi>2026-12-20T10:00:00-03:00</dhEmi><vNF>100.00</vNF></resNFe>` }],
    SYNTHETIC_STORE_1_CNPJ,
  );
  assert.equal(documents[0]?.issuerName, "D'Avila & Cia 'Pet'");
});

test('FIS-79: certificado A1 OpenSSL 3 (PBES2) com senha acentuada funciona, Uso Denegado preserva nfeProc e cancelamento 155 gera procEventoNFe', async () => {
  // 1. PFX gerado no OpenSSL 3 (PBES2) com senha acentuada (UTF-8) e senha errada classificada como FISCAL_CERTIFICATE_PASSWORD.
  const dir = mkdtempSync(join(tmpdir(), 'campopet-pfx-'));
  try {
    const base = readA1Certificate(createTestPfx({ cnpj: SYNTHETIC_STORE_1_CNPJ, password: SYNTHETIC_PFX_PASSWORD }), SYNTHETIC_PFX_PASSWORD);
    const keyPath = join(dir, 'key.pem');
    const certPath = join(dir, 'cert.pem');
    const pfxPath = join(dir, 'modern.pfx');
    writeFileSync(keyPath, base.privateKeyPem);
    writeFileSync(certPath, base.certPem);
    execFileSync('openssl', ['pkcs12', '-export', '-inkey', keyPath, '-in', certPath, '-out', pfxPath, '-passout', 'env:PASS'], {
      env: { PATH: process.env.PATH || '/usr/bin:/bin', PASS: 'Ação123!' },
    });
    const pfx = readFileSync(pfxPath);
    const opened = readA1Certificate(pfx, 'Ação123!');
    assert.equal(opened.cnpj, SYNTHETIC_STORE_1_CNPJ);
    assert.throws(() => readA1Certificate(pfx, 'SenhaErrada!'), (err: { code?: string }) => err.code === 'FISCAL_CERTIFICATE_PASSWORD');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 2. Uso Denegado (cStat 302) guarda o nfeProc protocolado para guarda legal.
  reject('302', 'Uso Denegado: Irregularidade fiscal do destinatário');
  const denied = await nfe({ clientTransactionId: 'fis79-denegada', customerUf: 'SP', customerAddress: SYNTHETIC_ADDRESS });
  const deniedDoc = docOf(denied);
  assert.deepEqual([deniedDoc.status, deniedDoc.sefazCode], ['rejected', '302']);
  const storedDenied = (await h.db.doc(`${S}/fiscalDocuments/${deniedDoc.id}`).get()).data() as Json;
  assert.match(String(storedDenied.xmlContent || ''), /<nfeProc\b.*<protNFe\b/s, 'Uso Denegado precisa preservar nfeProc');

  // 3. Cancelamento aceito fora do prazo (cStat 155) monta <procEventoNFe> completo.
  goOnline();
  const okNote = docOf(await nfe({ clientTransactionId: 'fis79-cancel155', customerUf: 'SP', customerAddress: SYNTHETIC_ADDRESS }));
  assert.equal(okNote.status, 'authorized');
  h.gov.handler = (request, answer) => {
    const reply = answer();
    if (request.service !== 'evento') return reply;
    const updated = reply.body
      .toString('utf8')
      .replace(/<cStat>135<\/cStat>/g, '<cStat>155</cStat>')
      .replace(/Evento registrado e vinculado a NF-e/g, 'Cancelamento homologado fora de prazo');
    return { ...reply, body: Buffer.from(updated, 'utf8') };
  };
  const canceled = await post(`/documents/${okNote.id}/cancel`, { reason: 'Cancelamento fora de prazo autorizado pela SEFAZ' });
  assert.equal(canceled.status, 200, canceled.text);
  const storedCanceled = (await h.db.doc(`${S}/fiscalDocuments/${okNote.id}`).get()).data() as Json;
  assert.match(String(storedCanceled.cancellationXml || ''), /<procEventoNFe\b.*<evento\b.*<retEvento\b/s);
});

test('FIS-80: NF-e no balcão para consumidor que mora em outro estado continua sendo operação interna', async () => {
  const customerAddress = { ...SYNTHETIC_ADDRESS, uf: 'MG', cidade: 'Belo Horizonte', codigoMunicipio: '3106200', cep: '30110000' };
  // A emissão automática e a fila não informam a UF da operação quando o cliente não tem inscrição estadual.
  const inStore = await nfe({ clientTransactionId: 'fis80-balcao', customerAddress });
  assert.equal(inStore.status, 201, inStore.text);
  assert.deepEqual([sentTag('idDest'), sentTag('indPres'), sentTag('CFOP')], ['1', '1', '5102']);

  const delivered = await nfe({ clientTransactionId: 'fis80-entrega', isDelivery: true, customerUf: 'MG', customerAddress });
  assert.equal(delivered.status, 201, delivered.text);
  assert.deepEqual([sentTag('idDest'), sentTag('indPres'), sentTag('CFOP')], ['2', '9', '6108']);
});

test('FIS-81: contingência offline preserva XML após retentativa falha, pedido gravado impede adulteração e CC-e 573 não duplica histórico', async () => {
  // 1. NFC-e offline (tpEmis=9) preserva contingency e signedXml mesmo se a retentativa falhar sem rede (DANFE segue imprimível).
  goOffline(['autorizacao', 'consulta'], false);
  const offlineRes = await nfce({ clientTransactionId: 'fis81-off' });
  assert.equal(offlineRes.status, 201, offlineRes.text);
  const offDoc = docOf(offlineRes);
  assert.deepEqual([offDoc.status, offDoc.contingency], ['pending_contingency', 9]);
  const offXml = String((read(`fiscalDocuments/${offDoc.id}`) as Json).xmlContent || '');
  assert.match(offXml, /<tpEmis>9<\/tpEmis>/);

  // Retentativa ainda sem rede falha com 503, mas NÃO apaga contingency=9 nem xmlContent.
  const retryFail = await nfce({ clientTransactionId: 'fis81-off' });
  assert.equal(retryFail.status, 503, retryFail.text);
  const afterRetry = read(`fiscalDocuments/${offDoc.id}`) as Json;
  assert.equal(afterRetry.contingency, 9);
  assert.equal(afterRetry.accessKey, offDoc.accessKey);
  assert.equal(afterRetry.xmlContent, offXml);
  const pdf = await h.request('GET', `${API}/documents/${offDoc.id}/pdf`, { token: admin });
  assert.equal(pdf.status, 200, 'DANFE da NFC-e offline continua imprimível após falha na retentativa');

  // 2. Pedido já salvo com itens: o servidor ignora itens e desconto adulterados enviados no corpo HTTP.
  goOnline();
  await h.db.doc(`${S}/orders/ped81`).set({
    orderNumber: 'PED-81',
    status: 'entregue',
    itemsPayload: JSON.stringify([
      { productId: 'prod_racao_01', variantId: 'var_racao_01', productName: 'Ração Premium', label: '15kg', qty: 1, unitPrice: 150 },
    ]),
    subtotalBrl: 150,
    discountBrl: 0,
    totalBrl: 150,
  });
  const tampered = await post('/nfce/emit', {
    orderOrSaleId: 'ped81',
    paymentMethod: 'pix',
    discountBrl: 149,
    items: [item({ unitPrice: 0.01 })],
  });
  assert.equal(tampered.status, 201, tampered.text);
  assert.deepEqual([sentTag('vProd', 'ICMSTot'), sentTag('vDesc', 'ICMSTot'), sentTag('vNF', 'ICMSTot')], ['150.00', '0.00', '150.00']);

  // 3. CC-e repetida após 573 não cria entrada duplicada no histórico quando a sequência já foi gravada.
  const okNfe = docOf(await nfe({ clientTransactionId: 'fis81-cce', customerUf: 'SP', customerAddress: SYNTHETIC_ADDRESS }));
  const cceText = 'Correcao de endereco de entrega sem alteracao de valor';
  await h.db.doc(`${S}/fiscalDocuments/${okNfe.id}`).update({
    cceHistory: [{ seq: 1, text: cceText, protocol: '135260000000001', createdAt: '2026-12-20T10:00:00Z' }],
    pendingCorrections: [{ seq: 1, text: cceText }],
  });
  refuseEvents('573', 'Duplicidade de Evento');
  const retryCce = await post(`/nfe/${okNfe.id}/cce`, { text: cceText });
  assert.equal(retryCce.status, 200, retryCce.text);
  assert.equal(retryCce.json?.protocol, '135260000000001');
  const storedNfe = read(`fiscalDocuments/${okNfe.id}`) as Json;
  assert.equal((storedNfe.cceHistory as Json[]).length, 1, 'histórico de CC-e não duplica a mesma sequência');
});

test('FIS-82: gerente não rebaixa produção para teste, downloadXml serve denegada/inutilizada, justificativas sanitizadas e idempotência de eventos', async () => {
  // 1. Apenas proprietário (admin) pode sair de produção; número acima de 999.999.999 é recusado.
  await setFiscal({ environment: 'producao' });
  const mgrDowngrade = await h.request('PUT', `${API}/config`, { token: SYNTHETIC_TOKENS.managerS1, body: { environment: 'homologacao' } });
  assert.deepEqual([mgrDowngrade.status, mgrDowngrade.json?.error], [403, 'FORBIDDEN']);
  const tooHigh = await h.request('PUT', `${API}/config`, { token: admin, body: { nfceNextNumber: 1_000_000_000 } });
  assert.deepEqual([tooHigh.status, tooHigh.json?.error], [400, 'FISCAL_NUMBER_INVALID']);
  const ownerDowngrade = await h.request('PUT', `${API}/config`, { token: admin, body: { environment: 'homologacao' } });
  assert.equal(ownerDowngrade.status, 200, ownerDowngrade.text);

  // 2. downloadXml libera XML de Uso Denegado (nfeProc) e de inutilização (status inutilized).
  reject('302', 'Uso Denegado');
  const denied = docOf(await nfe({ clientTransactionId: 'fis82-denegada', customerUf: 'SP', customerAddress: SYNTHETIC_ADDRESS }));
  const deniedXmlRes = await h.request('GET', `${API}/documents/${denied.id}/xml`, { token: admin });
  assert.equal(deniedXmlRes.status, 200, deniedXmlRes.text);
  assert.match(deniedXmlRes.text, /<nfeProc\b/);

  goOnline();
  await setFiscal({ uf: 'MG', cityCode: '3106200' });
  const inut = await post('/inutilize', { model: '55', serie: '001', startNumber: 50, endNumber: 52, reason: 'Quebra de sequencia por falha tecnica' });
  assert.equal(inut.status, 200, inut.text);
  const inutXmlRes = await h.request('GET', `${API}/documents/${String(inut.json?.docId)}/xml`, { token: admin });
  assert.equal(inutXmlRes.status, 200, inutXmlRes.text);
  assert.match(inutXmlRes.text, /InutNFe|retInutNFe/);
  await setFiscal({ uf: 'SP', cityCode: '3550308' });

  // 3. Justificativas validadas após officialText() (emojis removidos) + desconhecimento curto + chave DV inválida + manifestação repetida no-op.
  const okNote = docOf(await nfe({ clientTransactionId: 'fis82-ok', customerUf: 'SP', customerAddress: SYNTHETIC_ADDRESS }));
  const shortEmojiCancel = await post(`/documents/${okNote.id}/cancel`, { reason: '12345678901234🎉🎉🎉' });
  assert.deepEqual([shortEmojiCancel.status, shortEmojiCancel.json?.error], [400, 'FISCAL_CANCEL_REASON_TOO_SHORT']);
  const shortEmojiCce = await post(`/nfe/${okNote.id}/cce`, { text: '12345678901234🎉🎉🎉' });
  assert.deepEqual([shortEmojiCce.status, shortEmojiCce.json?.error], [400, 'FISCAL_CCE_TOO_SHORT']);

  const badKey = `${makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 8201 }).slice(0, 43)}9`;
  const validKey = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 8202 });
  const badKeyRes = await post(`/inbound/${badKey === validKey ? `${validKey.slice(0, 43)}0` : badKey}/manifest`, { eventType: 'ciencia' });
  assert.equal(badKeyRes.status, 400);

  await h.db.doc(`${S}/fiscalInbound/n82`).set({ id: 'n82', accessKey: validKey, manifestStatus: 'pendente', issuedAt: '2026-12-20' });
  const shortDesc = await post(`/inbound/${validKey}/manifest`, { eventType: 'desconhecimento', justification: 'curta' });
  assert.deepEqual([shortDesc.status, shortDesc.json?.error], [400, 'FISCAL_MANIFEST_JUSTIFICATION_INVALID']);
  const firstConfirm = await post(`/inbound/${validKey}/manifest`, { eventType: 'confirmacao' });
  assert.equal(firstConfirm.status, 200, firstConfirm.text);
  const callsBefore = h.gov.calls.length;
  const repeatConfirm = await post(`/inbound/${validKey}/manifest`, { eventType: 'confirmacao' });
  assert.equal(repeatConfirm.status, 200, repeatConfirm.text);
  assert.equal(h.gov.calls.length, callsBefore, 'repetição do mesmo evento não chama a SEFAZ de novo');
  assert.equal(repeatConfirm.json?.protocol, firstConfirm.json?.protocol);
});

test('FIS-83: inutilização valida série/limite/sentNotes, devolução isola ambiente e preserva cBenef/pisCofins, e jobs/run lê jobId direto', async () => {
  // 1. Inutilização recusa série inválida e número > 999.999.999; bloqueia número presente em lock.sentNotes.
  const badSerie = await post('/inutilize', { model: '65', serie: 'abc', startNumber: 10, endNumber: 12, reason: 'Quebra de sequencia por falha tecnica' });
  assert.deepEqual([badSerie.status, badSerie.json?.error], [400, 'FISCAL_SERIE_INVALID']);
  const badEnd = await post('/inutilize', { model: '65', serie: '001', startNumber: 10, endNumber: 1_000_000_000, reason: 'Quebra de sequencia por falha tecnica' });
  assert.equal(badEnd.status, 400);

  const sentKey = makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '65', serie: '001', number: 77 });
  await h.db.doc(`${S}/fiscalEmissionLocks/lock_fis83`).set({
    model: '65',
    environment: 'homologacao',
    serie: '001',
    allocatedNumber: 78,
    state: 'failed_recoverable',
    sentNotes: [{ accessKey: sentKey, signedXml: '<NFe/>', issuedAt: new Date().toISOString() }],
  });
  const blockedSent = await post('/inutilize', { model: '65', serie: '001', startNumber: 75, endNumber: 77, reason: 'Quebra de sequencia por falha tecnica' });
  assert.deepEqual([blockedSent.status, blockedSent.json?.error], [409, 'FISCAL_NUMBER_RANGE_OVERLAP']);

  // 2. getReturnSource isola ambiente e parsePurchaseForReturn preserva cBenef e pisCofins (04 -> monofasico).
  const sold = docOf(await nfe({ clientTransactionId: 'fis83-sale', customerUf: 'SP', customerAddress: SYNTHETIC_ADDRESS }));
  // Simula uma devolução gravada no outro ambiente (production) com a mesma chave: não pode abater saldo em homologacao.
  await h.db.doc(`${S}/fiscalDocuments/ret_prod_other`).set({
    id: 'ret_prod_other',
    isReturn: true,
    status: 'authorized',
    environment: 'production',
    referenceAccessKey: sold.accessKey,
    items: [{ itemNumber: 1, originalItemNumber: 1, qty: 1 }],
  });
  const srcHomolog = await h.request('GET', `${API}/return-source/${sold.id}`, { token: admin });
  assert.equal(srcHomolog.status, 200, srcHomolog.text);
  assert.equal(((srcHomolog.json?.source as Json).items as Json[])[0].availableQty, 1);

  await setFiscal({ environment: 'producao' });
  const crossEnv = await h.request('GET', `${API}/return-source/${sold.id}`, { token: admin });
  assert.deepEqual([crossEnv.status, crossEnv.json?.error], [409, 'FISCAL_ENVIRONMENT_MISMATCH']);
  await setFiscal({ environment: 'homologacao' });

  // Compra com PIS/COFINS CST 04 (monofásico) e cBenef no XML do fornecedor.
  const purchaseKey = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 8301 });
  const baseXml = buildSupplierNfeXml({
    accessKey: purchaseKey,
    supplierCnpj: VALID_CNPJ,
    supplierName: 'Distribuidora Pet',
    destCnpj: SYNTHETIC_STORE_1_CNPJ,
    items: [{ code: 'P1', name: 'Vacina Monofasica', ncm: '30023090', cfop: '5102', unit: 'UN', qty: 2, unitPrice: 50 }],
  });
  const purchaseXml = baseXml
    .replace('<cProd>P1</cProd>', '<cProd>P1</cProd><cBenef>SP000001</cBenef>')
    .replace(/<PIS>[\s\S]*?<\/PIS>/, '<PIS><PISNT><CST>04</CST></PISNT></PIS>')
    .replace(/<COFINS>[\s\S]*?<\/COFINS>/, '<COFINS><COFINSNT><CST>04</CST></COFINSNT></COFINS>');
  await h.db.doc(`${S}/fiscalInbound/inb83`).set({
    id: 'inb83',
    accessKey: purchaseKey,
    xmlContent: purchaseXml,
    manifestStatus: 'ciencia',
    issuedAt: '2026-12-20',
  });
  const purchaseSrc = await h.request('GET', `${API}/return-source/${purchaseKey}`, { token: admin });
  assert.equal(purchaseSrc.status, 200, purchaseSrc.text);
  const [purchaseItem] = ((purchaseSrc.json?.source as Json).items as Json[]);
  assert.deepEqual([purchaseItem.cBenef, purchaseItem.pisCofins], ['SP000001', 'monofasico']);

  // 3. POST /fiscal/jobs/run bloqueia jobId de outra loja (404) e jobId com barra (404).
  await h.db.doc('fiscalJobs/other_store__ord1').set({ storeId: 'store_other', orderId: 'ord1', status: 'waiting' });
  const crossJob = await post('/jobs/run', { jobId: 'other_store__ord1' });
  assert.deepEqual([crossJob.status, crossJob.json?.error], [404, 'FISCAL_JOB_NOT_FOUND']);
  const slashJob = await post('/jobs/run', { jobId: 'a/b' });
  assert.deepEqual([slashJob.status, slashJob.json?.error], [404, 'FISCAL_JOB_NOT_FOUND']);
});

test('FIS-84: devolução de compra leva o cBenef do fornecedor do mesmo estado, e não o de outro estado (rejeição 946)', async (t) => {
  at(t, ANO_TESTE);
  await setFiscal(REGULAR);
  const giveBack = async (number: number, ufCode: string, uf: string, cBenef: string) => {
    const key = makeValidAccessKey({ ufCode, cnpj14: VALID_CNPJ, model: '55', number });
    const xml = buildSupplierNfeXml({ accessKey: key, supplierCnpj: VALID_CNPJ, destCnpj: SYNTHETIC_STORE_1_CNPJ, number, items: [{ code: 'A', name: 'Ração Reduzida', ncm: '23099010', cfop: uf === 'SP' ? '5102' : '6102', qty: 2, unitPrice: 50, icmsPct: 12 }] })
      .replace('<ICMS00><CST>00</CST><pICMS>12.00</pICMS></ICMS00>', '<ICMS20><orig>0</orig><CST>20</CST><pRedBC>60.00</pRedBC><pICMS>12.00</pICMS></ICMS20>')
      .replace('</imposto>', '<IBSCBS><CST>000</CST><cClassTrib>000001</cClassTrib><gIBSCBS><gIBSUF><pIBSUF>0.1000</pIBSUF></gIBSUF><gIBSMun><pIBSMun>0.0000</pIBSMun></gIBSMun><gCBS><pCBS>0.9000</pCBS></gCBS></gIBSCBS></IBSCBS></imposto>')
      .replace('<cProd>A</cProd>', `<cProd>A</cProd><cBenef>${cBenef}</cBenef>`);
    await h.db.doc(`${S}/fiscalInbound/n${number}`).set({ id: `n${number}`, accessKey: key, issuedAt: '2026-10-15', xmlContent: xml, manifestStatus: 'confirmacao' });
    const [original] = ((await h.request('GET', `${API}/return-source/${key}`, { token: admin })).json?.source as { items: Json[] }).items;
    const address = uf === 'SP' ? SYNTHETIC_ADDRESS : { ...SYNTHETIC_ADDRESS, codigoMunicipio: '4106902', cidade: 'Curitiba', uf, cep: '80010000' };
    const res = await nfe({ clientTransactionId: `fis84_${number}`, customerName: 'Fornecedor', customerDocument: VALID_CNPJ, customerUf: uf, customerAddress: address, customerStateRegistration: '123456789', isReturn: true, referenceAccessKey: key, items: [{ ...original, cfop: '', qty: 1, originalItemNumber: 1 }] });
    assert.equal(res.status, 201, res.text);
    return [sentTag('CST', 'ICMS'), sentTag('cBenef')];
  };
  assert.deepEqual(await giveBack(8401, '35', 'SP', 'SP802001'), ['20', 'SP802001']);
  assert.deepEqual(await giveBack(8402, '41', 'PR', 'PR820001'), ['20', '']);
});

const ICMS_18 = '<ICMS00><CST>00</CST><pICMS>18.00</pICMS></ICMS00>';
const TEST_YEAR_IBS_CBS = '<IBSCBS><CST>000</CST><cClassTrib>000001</cClassTrib><gIBSCBS><gIBSUF><pIBSUF>0.1000</pIBSUF></gIBSUF><gIBSMun><pIBSMun>0.0000</pIBSMun></gIBSMun><gCBS><pCBS>0.9000</pCBS></gCBS></gIBSCBS></IBSCBS>';
const withPisCofins = (cst: string) => (xml: string) =>
  xml
    .replace('</imposto>', `${TEST_YEAR_IBS_CBS}</imposto>`)
    .replace(/<PIS>[\s\S]*?<\/PIS>/, `<PIS><PISNT><CST>${cst}</CST></PISNT></PIS>`)
    .replace(/<COFINS>[\s\S]*?<\/COFINS>/, `<COFINS><COFINSNT><CST>${cst}</CST></COFINSNT></COFINS>`);

test('FIS-85: a devolução de compra com CST 90 repete a base reduzida do fornecedor', async (t) => {
  at(t, ANO_TESTE);
  await setFiscal(REGULAR);
  const { res } = await returnPurchase(8501, (xml) =>
    xml.replace('</imposto>', `${TEST_YEAR_IBS_CBS}</imposto>`).replace(ICMS_18, '<ICMS90><orig>0</orig><CST>90</CST><pRedBC>50.00</pRedBC><pICMS>18.00</pICMS></ICMS90>'));
  assert.equal(res.status, 201, res.text);
  assert.deepEqual(['CST', 'pRedBC', 'vBC', 'vICMS'].map((tag) => sentTag(tag, 'ICMS')), ['90', '50.0000', '25.00', '4.50']);
});

test('FIS-86: compra sem PIS e COFINS não volta com esses impostos; por quantidade, a devolução é recusada', async (t) => {
  at(t, ANO_TESTE);
  await setFiscal(REGULAR);
  for (const [number, cst] of [[8601, '08'], [8602, '07']] as const) {
    const { res } = await returnPurchase(number, withPisCofins(cst));
    assert.equal(res.status, 201, res.text);
    assert.deepEqual([sentTag('CST', 'PIS'), sentTag('CST', 'COFINS'), sentTag('vPIS', 'ICMSTot'), sentTag('vCOFINS', 'ICMSTot')], ['49', '49', '0.00', '0.00'], cst);
  }
  const { original, res } = await returnPurchase(8603, withPisCofins('03'));
  assert.match(String(original.blockedReason), /PIS e COFINS por quantidade/);
  assert.deepEqual([res.status, res.json?.error], [422, 'FISCAL_RETURN_TAX_NOT_SUPPORTED']);
});

test('FIS-87: a devolução de venda do Simples repete o IBS e a CBS da nota original, mesmo depois de a loja mudar as alíquotas', async (t) => {
  at(t, '2027-03-05T15:00:00Z');
  await setFiscal({ taxRegime: 'simples_nacional', crt: '1', simplesRates: { ibs: 0.0129, cbs: 1.1612 } });
  const sale = await nfce({ clientTransactionId: 'fis87-com', items: [item({ unitPrice: 1000 })] });
  const { simplesRates: _rates, ...withoutRates } = await settings();
  await h.db.doc(`${S}/settings/fiscal`).set(withoutRates);
  const bare = await nfce({ clientTransactionId: 'fis87-sem', items: [item({ unitPrice: 1000 })] });
  await setFiscal({ simplesRates: { ibs: 0.02, cbs: 2 } });
  const giveBack = async (id: string, original: Json) => {
    const res = await nfe({ clientTransactionId: id, isReturn: true, referenceAccessKey: String(original.accessKey), items: [item({ unitPrice: 1000, originalItemNumber: 1 })] });
    assert.equal(res.status, 201, res.text);
    return readXmlBlock(readXmlItems(h.gov.lastNote)[0], 'IBSCBS');
  };
  const group = await giveBack('fis87-ret1', docOf(sale));
  assert.deepEqual([readXmlTag(group, 'pIBSSN'), readXmlTag(group, 'pCBSSN')], ['0.0129', '1.1612']);
  assert.equal(await giveBack('fis87-ret2', docOf(bare)), '', 'a venda saiu sem o grupo: a devolução também');
});

test('FIS-88: a exclusão do IBS e da CBS da base do ICMS assinada para outro estado não vale para o produto digitado', async (t) => {
  at(t, '2027-03-02T15:00:00Z');
  const signedElsewhere = {
    version: 1, cnpj: SYNTHETIC_STORE_1_CNPJ, uf: 'MG', regime: 'regime_regular', confirmedAt: '2027-03-01T12:00:00.000Z', confirmedByName: 'Dono', reviewBy: '2027-09-01', hash: 'x',
    profit: 'presumido', icmsPercent: 18, groups: {}, ncmRules: [], newProducts: { active: false }, excludeIbsCbsFromIcmsBase: true, icmsBaseProcessNumber: '0000000-00.2026.8.13.0000',
  };
  await setFiscal({ taxRegime: 'regime_regular', crt: '3', taxSetup: signedElsewhere });
  await h.db.doc(`${S}/products/prod_racao_01`).update({ icmsPercent: 18, ...TAXES });
  const sale = await nfce({ clientTransactionId: 'fis88', items: [item({ qty: 2 })] });
  assert.equal(sale.status, 201, sale.text);
  assert.deepEqual([sentTag('vBC', 'ICMS'), sentTag('infAdFisco')], ['300.00', '']);
});

test('FIS-89: a loja pausa, suspende ou troca CNPJ, ambiente, regime ou município entre a conferência e a reserva do número: nada é enviado', async () => {
  const changes: Array<[string, () => Promise<unknown>, number, string]> = [
    ['pausa', () => setFiscal({ emissionPaused: true }), 409, 'FISCAL_EMISSION_PAUSED'],
    ['suspensa', () => h.db.doc(S).update({ status: 'suspended' }), 403, 'FISCAL_STORE_SUSPENDED'],
    ['ambiente', () => setFiscal({ environment: 'producao' }), 409, 'FISCAL_STORE_CHANGED'],
    ['cnpj', () => h.db.doc(S).update({ cnpj: VALID_CNPJ }), 409, 'FISCAL_STORE_CHANGED'],
    ['regime', () => setFiscal({ taxRegime: 'regime_regular', crt: '3' }), 409, 'FISCAL_STORE_CHANGED'],
    ['municipio', () => setFiscal({ uf: 'MG', cityCode: '3106200' }), 409, 'FISCAL_STORE_CHANGED'],
  ];
  for (const [label, change, status, error] of changes) {
    await h.resetAndSeed();
    const { nfceNextNumber } = await settings();
    const runTransaction = h.db.runTransaction;
    h.db.runTransaction = async function interrupted(...args: Parameters<typeof runTransaction>) {
      h.db.runTransaction = runTransaction;
      await change();
      return runTransaction.apply(h.db, args);
    } as typeof runTransaction;
    const res = await nfce({ clientTransactionId: `fis89-${label}` });
    h.db.runTransaction = runTransaction;
    assert.deepEqual([res.status, res.json?.error, sentCount(), (await settings()).nfceNextNumber], [status, error, 0, nfceNextNumber], label);
  }
});

test('FIS-90: texto já escapado no nome do fornecedor é lido uma vez só', () => {
  const key = makeValidAccessKey({ cnpj14: VALID_CNPJ, model: '55', number: 9001 });
  const { documents } = readDistributedDocuments(
    [{ nsu: '000000000000001', schema: 'resNFe_v1.01', xml: `<resNFe><chNFe>${key}</chNFe><CNPJ>${VALID_CNPJ}</CNPJ><xNome>Pet &#38;lt;Sul&#38;gt; &#x26;amp; Cia</xNome><dhEmi>2026-12-20T10:00:00-03:00</dhEmi><vNF>100.00</vNF></resNFe>` }],
    SYNTHETIC_STORE_1_CNPJ,
  );
  assert.equal(documents[0]?.issuerName, 'Pet &lt;Sul&gt; &amp; Cia');
});

test('FIS-91: certificado A1 correto com senha acentuada abre em qualquer formato, e só a senha errada é chamada de senha errada', (t) => {
  const password = 'Ação123!';
  const dir = mkdtempSync(join(tmpdir(), 'campopet-pfx-'));
  try {
    const base = readA1Certificate(createTestPfx({ cnpj: SYNTHETIC_STORE_1_CNPJ, password: SYNTHETIC_PFX_PASSWORD }), SYNTHETIC_PFX_PASSWORD);
    writeFileSync(join(dir, 'key.pem'), base.privateKeyPem);
    writeFileSync(join(dir, 'cert.pem'), base.certPem);
    const exportPfx = (...extra: string[]) =>
      execFileSync('openssl', ['pkcs12', '-export', '-inkey', join(dir, 'key.pem'), '-in', join(dir, 'cert.pem'), '-passout', 'env:PASS', ...extra], {
        env: { PATH: process.env.PATH || '/usr/bin:/bin', PASS: password },
      });

    // Só a chave cifrada: a biblioteca não abre, e a loja lia que a senha estava errada.
    assert.equal(readA1Certificate(exportPfx('-certpbe', 'NONE'), password).cnpj, SYNTHETIC_STORE_1_CNPJ);

    const pfx = exportPfx();
    assert.throws(() => readA1Certificate(pfx, 'SenhaErrada!'), { code: 'FISCAL_CERTIFICATE_PASSWORD' });
    assert.throws(() => readA1Certificate(Buffer.from('isto não é um certificado'), password), { code: 'FISCAL_CERTIFICATE_INVALID' });

    // Em 1 a cada 256 arquivos a biblioteca "decifra" lixo, e o erro dela não fala em senha nem em cifra.
    for (const message of ['Unparsed DER bytes remain after ASN.1 parsing.', 'Too few bytes to parse DER.', 'Only 8, 16, 24, or 32 bits supported: 248']) {
      const failing = t.mock.method(forge.pkcs12, 'pkcs12FromAsn1', () => {
        throw new Error(message);
      });
      assert.equal(readA1Certificate(pfx, password).cnpj, SYNTHETIC_STORE_1_CNPJ, message);
      failing.mock.restore();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
