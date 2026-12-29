/**
 * Comunicação com os órgãos fiscais: conexão TLS com o certificado da loja, contra um servidor local de verdade,
 * e conferência de cada mensagem pelos esquemas oficiais da SEFAZ.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test, { after, before, beforeEach, type TestContext } from 'node:test';
import { readA1Certificate } from '../../server/sefaz/certificate.ts';
import { GovConnectionError, openGovConnection, overrideGovConnection, sefazTransport } from '../../server/sefaz/transport.ts';
import { findSchemaErrors } from '../../server/sefaz/xmlSchema.ts';
import { csrtHash, readTechnicalContact } from '../../server/sefaz/nfeXml.ts';
import { mapSefazRejection } from '../../server/sefaz/rejections.ts';
import type { FiscalError } from '../../server/fiscalErrors.ts';
import {
  makeValidAccessKey,
  startFiscalIntegrationHarness,
  SYNTHETIC_ADDRESS,
  SYNTHETIC_STORE_1,
  SYNTHETIC_STORE_1_CNPJ,
  SYNTHETIC_TOKENS,
  type FiscalIntegrationHarness,
} from './harness.ts';
import { authorizationReply, connectionLost, readXmlBlock, readXmlTag, type GovCall } from '../support/fakeGov.ts';
import { createTestPfx } from '../support/testCertificate.ts';
import { createServerIdentity, startAlertServer, startProxy, startTlsServer } from '../support/tlsServer.ts';

type Json = Record<string, unknown>;

let h: FiscalIntegrationHarness;
const S = `stores/${SYNTHETIC_STORE_1}`;
const API = `/api/${S}/fiscal`;
const VALID_CPF = '52998224725';
const identity = createServerIdentity();
const certificate = readA1Certificate(createTestPfx({ cnpj: SYNTHETIC_STORE_1_CNPJ, validFrom: new Date('2025-01-01'), validUntil: new Date('2040-01-01') }), 'senha-de-teste');
const connect = openGovConnection({ ca: [identity.ca] });

before(async () => {
  h = await startFiscalIntegrationHarness();
});
beforeEach(() => h.resetAndSeed());
after(() => h.close());

function setEnv(t: TestContext, values: Record<string, string>) {
  const previous = Object.keys(values).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, values);
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

const post = (url: string) => ({ method: 'POST' as const, url, headers: { 'Content-Type': 'application/soap+xml' }, body: '<nota>ação</nota>' });
async function failure(promise: Promise<unknown>): Promise<FiscalError & { sent?: boolean }> {
  try {
    await promise;
  } catch (err) {
    return err as FiscalError & { sent?: boolean };
  }
  return assert.fail('esperava uma falha de conexão');
}

// ----------------------------------------------------------------------------
// Conexão
// ----------------------------------------------------------------------------

test('CON-01: apresenta o certificado da loja e entrega o conteúdo inteiro', async (t) => {
  const server = await startTlsServer(identity, (_req, res) => res.end('<cStat>107</cStat>'));
  t.after(server.close);
  const res = await connect(post(server.url), certificate);
  assert.deepEqual([res.statusCode, res.body.toString()], [200, '<cStat>107</cStat>']);
  assert.deepEqual(server.received, [{ method: 'POST', body: '<nota>ação</nota>', clientName: `LOJA DE TESTE LTDA:${SYNTHETIC_STORE_1_CNPJ}` }]);
});

test('CON-07: servidor que só pede o certificado depois de receber o pedido, como o de São Paulo, também é atendido', async (t) => {
  const server = await startTlsServer(identity, (_req, res) => res.end('<cStat>107</cStat>'), { asksCertificateLater: true });
  t.after(server.close);
  const res = await connect(post(server.url), certificate);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(server.received, [{ method: 'POST', body: '<nota>ação</nota>', clientName: `LOJA DE TESTE LTDA:${SYNTHETIC_STORE_1_CNPJ}` }]);
});

test('CON-08: as autoridades públicas valem mesmo quando o Node roda com --use-openssl-ca', () => {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: '--use-openssl-ca' };
  delete env.NODE_EXTRA_CA_CERTS;
  const script = "import tls from 'node:tls'; import { trustedCas } from './server/sefaz/transport.ts'; const cas = new Set(trustedCas()); console.log(tls.rootCertificates.every((ca) => cas.has(ca)));";
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  assert.equal(out.trim(), 'true');
});

test('CON-02: servidor que não prova quem é não recebe nada', async (t) => {
  const impostor = createServerIdentity();
  const otherName = createServerIdentity('sefaz.exemplo');
  const expired = createServerIdentity('localhost', new Date('2025-02-01'));
  const cases: Array<[string, { ca: string; cert: string; key: string }, string]> = [
    ['autoridade desconhecida', impostor, identity.ca],
    ['nome diferente', otherName, otherName.ca],
    ['certificado vencido', expired, expired.ca],
  ];
  for (const [label, served, trusted] of cases) {
    const server = await startTlsServer(served, (_req, res) => res.end('ok'));
    t.after(server.close);
    const err = await failure(openGovConnection({ ca: [trusted] })(post(server.url), certificate));
    assert.deepEqual([err.code, err.sent, server.received.length], ['FISCAL_SEFAZ_UNTRUSTED', false, 0], label);
  }
  // Com as autoridades de fábrica, o servidor de teste também é recusado.
  const server = await startTlsServer(identity, (_req, res) => res.end('ok'));
  t.after(server.close);
  assert.equal((await failure(openGovConnection()(post(server.url), certificate))).code, 'FISCAL_SEFAZ_UNTRUSTED');
  assert.equal((await failure(connect(post('http://localhost/servico'), certificate))).code, 'FISCAL_SEFAZ_URL_INVALID');
});

test('CON-03: distingue o que não saiu do que pode ter chegado', async (t) => {
  setEnv(t, { FISCAL_HTTP_TIMEOUT_MS: '400' });
  const closed = await startTlsServer(identity, null);
  await closed.close();
  const refused = await failure(connect(post(closed.url), certificate));
  assert.deepEqual([refused.sent, refused.code, refused.recoverable], [false, 'FISCAL_SEFAZ_UNAVAILABLE', true]);

  const silent = await startTlsServer(identity, null);
  t.after(silent.close);
  const timeout = await failure(connect(post(silent.url), certificate));
  assert.deepEqual([timeout.sent, timeout.code, silent.received.length], [true, 'FISCAL_SEFAZ_NO_REPLY', 1]);
  // Consulta não muda nada no governo: pode ser repetida à vontade.
  assert.equal((await failure(connect({ method: 'GET', url: silent.url, headers: {} }, certificate))).sent, false);

  const dropped = await startTlsServer(identity, (req) => req.socket.destroy());
  t.after(dropped.close);
  assert.equal((await failure(connect(post(dropped.url), certificate))).sent, true);
});

test('CON-04: servidor que recusa o certificado da loja vira orientação sobre o certificado', async (t) => {
  // Alertas TLS: falha no aperto de mão, certificado inválido, revogado, vencido e autoridade desconhecida.
  for (const alertCode of [40, 42, 44, 45, 48]) {
    const server = await startAlertServer(alertCode);
    t.after(server.close);
    const err = await failure(connect(post(server.url), certificate));
    assert.equal(err.code, 'FISCAL_CERTIFICATE_REFUSED', `${alertCode}: ${err.message}`);
  }
});

test('CON-05: atrás de proxy, a nota sem resposta continua sendo tratada como possivelmente recebida', async (t) => {
  const [proxy, blocked] = [await startProxy(), await startProxy({ isBlocked: true })];
  const server = await startTlsServer(identity, (_req, res) => res.end('ok'));
  const silent = await startTlsServer(identity, null);
  t.after(() => Promise.all([proxy, blocked, server, silent].map((s) => s.close())));
  setEnv(t, { HTTPS_PROXY: proxy.url, https_proxy: proxy.url, NO_PROXY: '', no_proxy: '', FISCAL_HTTP_TIMEOUT_MS: '600' });

  assert.equal((await connect(post(server.url), certificate)).statusCode, 200);
  assert.equal(server.received[0].clientName, `LOJA DE TESTE LTDA:${SYNTHETIC_STORE_1_CNPJ}`, 'o proxy não quebra o certificado');
  assert.equal(proxy.tunnels.length, 1);
  assert.equal((await failure(connect(post(silent.url), certificate))).sent, true);
  assert.equal(silent.received.length, 1);

  // Um segundo setEnv desfaria na ordem errada e deixaria o proxy, já fechado, para os testes seguintes.
  Object.assign(process.env, { HTTPS_PROXY: blocked.url, https_proxy: blocked.url });
  assert.equal((await failure(connect(post(server.url), certificate))).sent, false);
});

test('CON-09: proxy que não responde ao pedido de conexão não prende a emissão', async (t) => {
  const proxy = await startProxy({ isSilent: true });
  t.after(proxy.close);
  setEnv(t, { HTTPS_PROXY: proxy.url, https_proxy: proxy.url, NO_PROXY: '', no_proxy: '', FISCAL_HTTP_TIMEOUT_MS: '400' });
  const startedAt = performance.now();
  const err = await failure(connect(post('https://localhost:1/servico'), certificate));
  assert.equal(err.sent, false, 'a nota não chegou a sair');
  assert.ok(performance.now() - startedAt < 3_000);
  assert.equal(proxy.tunnels.length, 1);
});

test('CON-06: página de erro do servidor não é confundida com resposta da SEFAZ', async (t) => {
  const pages: Array<[number, string, string | null]> = [
    [502, '<html>Bad Gateway</html>', 'FISCAL_SEFAZ_NO_REPLY'],
    [503, '<html>Service Unavailable</html>', 'FISCAL_SEFAZ_NO_REPLY'],
    [403, '<html>Forbidden</html>', 'FISCAL_CERTIFICATE_REFUSED'],
    [500, '<retEnviNFe><cStat>215</cStat></retEnviNFe>', null],
  ];
  t.after(() => overrideGovConnection(h.gov.connect));
  overrideGovConnection(connect);
  for (const [status, page, code] of pages) {
    const server = await startTlsServer(identity, (_req, res) => res.writeHead(status).end(page));
    t.after(server.close);
    const send = sefazTransport(certificate).send({ url: server.url, soapAction: 'x', xml: '<a/>', pfx: Buffer.alloc(0), password: '' });
    if (code === null) assert.match((await send).xml, /215/);
    else {
      const err = await failure(send);
      assert.equal(err.code, code, String(status));
      if (code === 'FISCAL_SEFAZ_NO_REPLY') assert.ok(err instanceof GovConnectionError && err.sent);
    }
  }
});

// ----------------------------------------------------------------------------
// Mensagens conferidas pelos esquemas oficiais
// ----------------------------------------------------------------------------

const call = (path: string, body: Json) => h.request('POST', `${API}${path}`, { token: SYNTHETIC_TOKENS.adminS1, body });
const setFiscal = (data: Json) => h.db.doc(`${S}/settings/fiscal`).set(data, { merge: true });
const product = { name: 'Ração Teste & Cia', ncm: '23091000', cfop: '', csosn: '102', unit: 'UN', qty: 1, unitPrice: 50 };
const emit = (model: 'nfce' | 'nfe', id: string, body: Json = {}) =>
  call(`/${model}/emit`, {
    clientTransactionId: id, paymentMethod: 'pix', customerName: 'Cliente', customerDocument: VALID_CPF, customerAddress: SYNTHETIC_ADDRESS, items: [product], ...body,
  });
const docOf = (res: { json: Json | null }) => res.json?.document as Json;

/** Esquema oficial de cada pedido. */
function schemaFor({ service, xml }: GovCall): string {
  if (service === 'evento') {
    const type = readXmlTag(xml, 'tpEvento');
    return type === '110111' ? 'envEventoCancNFe_v1.00.xsd' : type === '110110' ? 'envCCe_v1.00.xsd' : 'envConfRecebto_v1.00.xsd';
  }
  const names: Partial<Record<GovCall['service'], string>> = {
    autorizacao: 'enviNFe_v4.00.xsd', consulta: 'consSitNFe_v4.00.xsd', status: 'consStatServ_v4.00.xsd',
    inutilizacao: 'inutNFe_v4.00.xsd', distribuicao: 'distDFeInt_v1.01.xsd',
  };
  return names[service] || assert.fail(`sem esquema para ${service}`);
}

const payloadOf = (soap: string) => soap.match(/<(enviNFe|consSitNFe|consStatServ|envEvento|inutNFe|distDFeInt)\b.*<\/\1>/s)?.[0] || '';

test('MSG-01: tudo o que sai para a SEFAZ passa nos esquemas oficiais', async () => {
  await setFiscal({ cityCode: '3106200', uf: 'MG', stateRegistration: '0623079040081' });
  const ok = async (label: string, promise: ReturnType<typeof call>) => {
    const res = await promise;
    assert.ok(res.status < 300, `${label}: ${res.text}`);
    return res;
  };
  const nfce = docOf(await ok('NFC-e', emit('nfce', 'msg-65')));
  const nfe = docOf(await ok('NF-e', emit('nfe', 'msg-55')));
  await ok('NF-e de devolução', emit('nfe', 'msg-dev', { isReturn: true, referenceAccessKey: makeValidAccessKey({ cnpj14: '45997418000153', model: '55', number: 7 }) }));
  h.gov.handler = (request, answer) => {
    if (request.service === 'autorizacao') throw connectionLost(false);
    return answer();
  };
  await ok('NFC-e sem conexão', emit('nfce', 'msg-off'));
  h.gov.handler = null;
  await ok('NFC-e transmitida depois', emit('nfce', 'msg-off'));
  await ok('status', call('/test-connection', {}));
  await ok('carta de correção', call(`/nfe/${String(nfe.id)}/cce`, { text: 'Corrige o complemento: bloco "B" & sala 2' }));
  await ok('cancelamento', call(`/documents/${String(nfce.id)}/cancel`, { reason: 'Venda lançada em duplicidade <caixa 2>' }));
  await ok('inutilização', call('/inutilize', { model: '65', serie: '1', startNumber: 50, endNumber: 52, reason: 'Falha & salto na numeração' }));
  await ok('notas recebidas', h.request('GET', `${API}/inbound/search`, { token: SYNTHETIC_TOKENS.adminS1 }));
  for (const eventType of ['ciencia', 'confirmacao', 'desconhecimento', 'nao_realizada']) {
    const accessKey = makeValidAccessKey({ cnpj14: '45997418000153', model: '55', number: 90 });
    await ok(eventType, call(`/inbound/${accessKey}/manifest`, { eventType, justification: 'Mercadoria não chegou à loja' }));
  }

  const checked = new Set<string>();
  for (const request of h.gov.calls) {
    const schema = schemaFor(request);
    assert.deepEqual(await findSchemaErrors(payloadOf(request.xml), schema), [], `${schema}: ${payloadOf(request.xml).slice(0, 300)}`);
    checked.add(`${request.service}:${readXmlTag(request.xml, 'tpEvento')}`);
  }
  assert.equal(checked.size, 11, [...checked].join(' '));
});

test('MSG-02: nota que não segue o esquema oficial é barrada aqui, sem enviar nem gastar número', async () => {
  const res = await emit('nfce', 'msg-ruim', { items: [{ ...product, ncm: '2309' }] });
  assert.ok(res.status === 400 || res.status === 422, res.text);
  assert.match(String(res.json?.message), /NCM/);
  assert.deepEqual([h.gov.calls.length, (h.db.dumpDoc(`${S}/settings/fiscal`) as Json).nfceNextNumber], [0, 1]);
});

test('MSG-07: aspas, emoji e pontuação de celular não invalidam a assinatura nem o esquema', async () => {
  const name = 'Coleira “Luxo” 1/2" d’água – 30cm 🐶 <P & M>';
  const res = await emit('nfe', 'msg-aspas', { customerName: 'Sítio "Boa Vista"', items: [{ ...product, name }] });
  // O simulador confere a assinatura como a SEFAZ: divergência seria a rejeição 297.
  assert.equal(docOf(res).status, 'authorized', res.text);
  assert.match(h.gov.lastNote, /<xProd>Coleira "Luxo" 1\/2" d'água - 30cm &lt;P &amp; M&gt;<\/xProd>/);
  const corrected = await call(`/nfe/${String(docOf(res).id)}/cce`, { text: 'Corrige o complemento – bloco “B” 😀' });
  assert.equal(corrected.status, 200, corrected.text);
  assert.match(h.gov.calls.at(-1)?.xml || '', /<xCorrecao>Corrige o complemento - bloco "B"</);
});

test('MSG-03: na virada do mês, a chave de acesso segue a data de São Paulo que está na nota', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-01T02:30:00Z') });
  const doc = docOf(await emit('nfce', 'msg-virada'));
  assert.equal(doc.status, 'authorized');
  assert.match(readXmlTag(h.gov.lastNote, 'dhEmi'), /^2026-12-31T23:30:00-03:00$/);
  assert.equal(String(doc.accessKey).slice(2, 6), '2612');
});

test('MSG-04: resposta da SEFAZ define a situação da nota e o destino do número', async () => {
  const cases: Array<[string, string, string, number]> = [
    // código, situação da nota, situação depois de repetir com correção, número da correção
    ['150', 'authorized', 'authorized', 1],
    ['778', 'rejected', 'authorized', 1],
    ['302', 'rejected', 'authorized', 2],
    ['539', 'rejected', 'authorized', 2],
  ];
  for (const [code, first, second, number] of cases) {
    await h.resetAndSeed();
    h.gov.onAuthorization((request) => authorizationReply(code, `Resposta ${code}`, request.accessKey));
    const res = await emit('nfce', `msg-${code}`);
    assert.equal(docOf(res)?.status, first, `${code}: ${res.text}`);
    h.gov.handler = null;
    const again = docOf(await emit('nfce', `msg-${code}`, { items: [{ ...product, unitPrice: 51 }] }));
    assert.deepEqual([again.status, again.number], [second, number], code);
  }
});

test('MSG-05: SEFAZ parada, com erro interno ou resposta sem sentido não gasta número nem duplica', async () => {
  const replies: Array<[string, () => ReturnType<typeof authorizationReply>]> = [
    ['108', () => authorizationReply('108', 'Servico Paralisado Momentaneamente')],
    ['109', () => authorizationReply('109', 'Servico Paralisado sem Previsao')],
    ['999', () => authorizationReply('999', 'Rejeicao: Erro nao catalogado')],
    ['html', () => ({ statusCode: 200, body: Buffer.from('<html>manutenção</html>') })],
  ];
  for (const [label, reply] of replies) {
    await h.resetAndSeed();
    h.gov.onAuthorization(reply);
    const failed = await emit('nfe', `msg-${label}`);
    assert.deepEqual([failed.status, failed.json?.recoverable], [503, true], `${label}: ${failed.text}`);
    h.gov.handler = null;
    const done = docOf(await emit('nfe', `msg-${label}`));
    assert.deepEqual([done.status, done.number, h.gov.notes.size], ['authorized', 1, 1], label);
  }
});

test('MSG-06: responsável técnico do sistema entra na nota só quando está completo', async (t) => {
  assert.equal(readTechnicalContact('SP', {}), undefined);
  assert.equal(readTechnicalContact('SP', { FISCAL_TECH_CNPJ: SYNTHETIC_STORE_1_CNPJ }), undefined);
  setEnv(t, { FISCAL_TECH_CNPJ: SYNTHETIC_STORE_1_CNPJ, FISCAL_TECH_NAME: 'Equipe Técnica', FISCAL_TECH_EMAIL: 'suporte@exemplo.com.br', FISCAL_TECH_PHONE: '1633334444' });
  await emit('nfe', 'msg-tec');
  const block = readXmlBlock(h.gov.lastNote, 'infRespTec');
  assert.deepEqual([readXmlTag(block, 'CNPJ'), readXmlTag(block, 'fone')], [SYNTHETIC_STORE_1_CNPJ, '1633334444']);
});

test('MSG-08: o hash do CSRT usa a chave definitiva da nota, e o código do estado não sai em lugar nenhum', async (t) => {
  // Exemplo da Nota Técnica 2018.005.
  assert.equal(csrtHash('G8063VRTNDMO886SFNK5LDUDEI24XJ22YIPO', '41180678393592000146558900000006041028190697'), 'aWv6LeEM4X6u4+qBI2OYZ8grigw=');
  const secret = 'CSRTDETESTE0123456789ABCDEFGHIJKLMNO';
  setEnv(t, {
    FISCAL_TECH_CNPJ: SYNTHETIC_STORE_1_CNPJ, FISCAL_TECH_NAME: 'Equipe Técnica', FISCAL_TECH_EMAIL: 'suporte@exemplo.com.br', FISCAL_TECH_PHONE: '1633334444',
    FISCAL_TECH_CSRT_SP: `01:${secret}`, FISCAL_TECH_CSRT_PR: '02:OUTRO',
  });
  for (const model of ['nfe', 'nfce'] as const) {
    const sentBefore = h.gov.count('autorizacao');
    const answer = await emit(model, `msg-csrt-${model}`);
    // Sem isto, a nota conferida abaixo poderia ser a do modelo anterior.
    assert.deepEqual([answer.status, h.gov.count('autorizacao')], [201, sentBefore + 1], answer.text);
    const block = readXmlBlock(h.gov.lastNote, 'infRespTec');
    const accessKey = /Id="NFe(\d{44})"/.exec(h.gov.lastNote)?.[1] ?? '';
    assert.deepEqual([readXmlTag(block, 'idCSRT'), readXmlTag(block, 'hashCSRT')], ['01', csrtHash(secret, accessKey)], model);
    assert.equal([answer.text, h.gov.lastNote].join().includes(secret), false);
  }
  const refused = mapSefazRejection('975', 'Obrigatoria a informacao do identificador do CSRT e do Hash do CSRT');
  assert.match(refused, /Não é erro da loja: quem resolve é a empresa responsável pelo sistema/);
});

test('MSG-09: o CSRT também vai na contingência; sem código do estado ou com formato errado, a nota sai sem ele', async (t) => {
  setEnv(t, {
    FISCAL_TECH_CNPJ: SYNTHETIC_STORE_1_CNPJ, FISCAL_TECH_NAME: 'Equipe Técnica', FISCAL_TECH_EMAIL: 'suporte@exemplo.com.br', FISCAL_TECH_PHONE: '1633334444',
    FISCAL_TECH_CSRT_SP: '01:SEGREDO123',
  });
  h.gov.handler = (request, answer) => {
    if (['autorizacao', 'consulta', 'status'].includes(request.service)) throw connectionLost(false);
    return answer();
  };
  const offline = docOf(await emit('nfce', 'msg-csrt-offline'));
  const block = readXmlBlock(String(offline.xmlContent), 'infRespTec');
  assert.deepEqual([offline.contingency, readXmlTag(block, 'hashCSRT')], [9, csrtHash('SEGREDO123', String(offline.accessKey))]);

  h.gov.handler = null;
  for (const [index, value] of ['', 'SEGREDO123'].entries()) {
    process.env.FISCAL_TECH_CSRT_SP = value;
    const res = await emit('nfce', `msg-csrt-sem-${index}`);
    assert.equal(docOf(res)?.status, 'authorized', res.text);
    const plain = readXmlBlock(h.gov.lastNote, 'infRespTec');
    assert.deepEqual([readXmlTag(plain, 'CNPJ'), /CSRT/.test(plain)], [SYNTHETIC_STORE_1_CNPJ, false]);
  }
});
