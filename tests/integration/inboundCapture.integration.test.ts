/**
 * Notas emitidas contra o CNPJ da loja: busca de hora em hora, ciência manual ou automática e aviso no aparelho.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import test, { after, before, beforeEach, type TestContext } from 'node:test';
import vm from 'node:vm';
import type { FiscalAutomationTerm, InboundNotices } from '../../src/types/domain.ts';
import {
  buildSupplierNfeXml,
  makeValidAccessKey,
  startFiscalIntegrationHarness,
  SYNTHETIC_ORG_1,
  SYNTHETIC_STORE_1,
  SYNTHETIC_STORE_1_CNPJ,
  SYNTHETIC_STORE_2,
  SYNTHETIC_TOKENS,
  type FiscalIntegrationHarness,
} from './harness.ts';
import { blockedInboundReply, connectionLost, readXmlTag, soapReply } from '../support/fakeGov.ts';
import { installProviderStub, type ProviderStub } from './providerStub.ts';

type Json = Record<string, unknown>;
type Role = keyof typeof SYNTHETIC_TOKENS;

const S = `stores/${SYNTHETIC_STORE_1}`;
const API = `/api/${S}`;
const SUPPLIER = '45997418000153';
const DAY = 24 * 60 * 60_000;
let h: FiscalIntegrationHarness;
let stub: ProviderStub;
let capture: typeof import('../../server/inboundCapture.ts');
let service: typeof import('../../server/fiscalProvider.ts').fiscalService;

before(async () => {
  h = await startFiscalIntegrationHarness();
  stub = installProviderStub();
  capture = await import('../../server/inboundCapture.ts');
  service = (await import('../../server/fiscalProvider.ts')).fiscalService;
});
after(async () => {
  stub.restore();
  await h.close();
});
beforeEach(async () => {
  await h.resetAndSeed();
  stub.reset();
  stub.handler = () => ({ status: 201 });
  await h.db.doc(`fiscalInboundSchedule/${SYNTHETIC_STORE_1}`).set({ storeId: SYNTHETIC_STORE_1, nextAtMs: Date.now() });
});

const call = (method: string, path: string, body?: Json, role: Role = 'adminS1') => h.request(method, `${API}${path}`, { token: SYNTHETIC_TOKENS[role], body });
const read = (path: string) => h.db.dumpDoc(`${S}/${path}`) as Json;
const setFiscal = (data: Json) => h.db.doc(`${S}/settings/fiscal`).set(data, { merge: true });
const records = (collection: string) => h.db.listEntries(`${S}/${collection}`, false).map((e) => e.data as Json);
const nextAtMs = () => Number(h.db.dumpDoc(`fiscalInboundSchedule/${SYNTHETIC_STORE_1}`)?.nextAtMs);
/** Passagem do relógio do servidor, com todas as telas fechadas. */
const runClock = async () => ({ captured: (await capture.runDueInboundCaptures('corr_teste')).captured });
const notices = async (role: Role = 'adminS1') => {
  const res = await call('GET', '/fiscal/inbound/notices', undefined, role);
  assert.equal(res.status, 200, res.text);
  return res.json?.notices as InboundNotices;
};
const manifestCodes = () => h.gov.calls.filter((c) => c.service === 'evento').map((c) => readXmlTag(c.xml, 'tpEvento'));
const refuseEvents = (code: string, message: string) => {
  h.gov.handler = (request, answer) =>
    request.service === 'evento'
      ? soapReply(
          'NFeRecepcaoEvento4',
          `<retEnvEvento versao="1.00" xmlns="http://www.portalfiscal.inf.br/nfe"><idLote>1</idLote><tpAmb>2</tpAmb><verAplic>T</verAplic><cOrgao>91</cOrgao><cStat>128</cStat><xMotivo>Lote processado</xMotivo><retEvento versao="1.00"><infEvento><tpAmb>2</tpAmb><verAplic>T</verAplic><cOrgao>91</cOrgao><cStat>${code}</cStat><xMotivo>Rejeicao: ${message}</xMotivo></infEvento></retEvento></retEnvEvento>`,
        )
      : answer();
};
/** Anda com o relógio do servidor. */
function skipTime(t: TestContext, ms: number) {
  const now = Date.now() + ms;
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date'], now });
}

const keyOf = (number: number) => makeValidAccessKey({ cnpj14: SUPPLIER, model: '55', number });
const isoBefore = (ms: number) => `${new Date(Date.now() - ms - 3 * 3600_000).toISOString().slice(0, 19)}-03:00`;
/** Resumo, o único documento que a SEFAZ entrega antes da ciência. */
const summary = (number: number, { ageMs = 0, status = '1', accessKey = keyOf(number), value = 20 } = {}) => ({
  schema: 'resNFe_v1.01' as const,
  xml: `<resNFe versao="1.01" xmlns="http://www.portalfiscal.inf.br/nfe"><chNFe>${accessKey}</chNFe><CNPJ>${SUPPLIER}</CNPJ><xNome>Rações &amp; Cia</xNome><IE>1</IE><dhEmi>${isoBefore(ageMs)}</dhEmi><tpNF>1</tpNF><vNF>${value.toFixed(2)}</vNF><digVal>A</digVal><dhRecbto>${isoBefore(ageMs)}</dhRecbto><nProt>1</nProt><cSitNFe>${status}</cSitNFe></resNFe>`,
});
const fullNote = (number: number, name: string, cfop = '5102') => ({
  schema: 'procNFe_v4.00' as const,
  xml: buildSupplierNfeXml({
    accessKey: keyOf(number), supplierCnpj: SUPPLIER, destCnpj: SYNTHETIC_STORE_1_CNPJ, number,
    items: [{ code: `C${number}`, name, ncm: '42010090', cfop, qty: 2, unitPrice: 10 }],
  }).replace('2026-10-15T14:20:00-03:00', isoBefore(0)),
});

async function turnOnAutomatic() {
  const term = (await call('POST', '/fiscal/automation/inbound/term', {})).json?.term as FiscalAutomationTerm;
  const res = await call('PUT', '/fiscal/automation/inbound', {
    enabled: true, termHash: term.hash, confirmations: term.confirmations.map(() => true), declaredName: 'Maria da Silva',
  });
  assert.equal(res.status, 200, res.text);
  return term;
}

/** Aparelho de mentira: guarda a chave privada e abre a notificação como o navegador faz (RFC 8291). */
function makeDevice(host = 'fcm.googleapis.com') {
  const keys = crypto.createECDH('prime256v1');
  const publicKey = keys.generateKeys();
  const auth = crypto.randomBytes(16);
  const endpoint = `https://${host}/fcm/send/${crypto.randomUUID()}`;
  const hmac = (key: Buffer, ...parts: (Buffer | string)[]) => crypto.createHmac('sha256', key).update(Buffer.concat(parts.map((p) => Buffer.from(p as string)))).digest();
  return {
    endpoint,
    id: crypto.createHash('sha256').update(endpoint).digest('hex'),
    subscription: { endpoint, expirationTime: null, keys: { p256dh: publicKey.toString('base64url'), auth: auth.toString('base64url') } },
    open(bytes: Uint8Array): { title: string; body: string; tag: string; storeId: string } {
      const data = Buffer.from(bytes);
      const salt = data.subarray(0, 16);
      const serverKey = data.subarray(21, 21 + data[20]);
      const shared = hmac(hmac(auth, keys.computeSecret(serverKey)), 'WebPush: info\0', publicKey, serverKey, '\x01');
      const prk = hmac(salt, shared);
      const cipher = data.subarray(21 + data[20]);
      const decipher = crypto.createDecipheriv(
        'aes-128-gcm',
        hmac(prk, 'Content-Encoding: aes128gcm\0\x01').subarray(0, 16),
        hmac(prk, 'Content-Encoding: nonce\0\x01').subarray(0, 12),
      );
      decipher.setAuthTag(cipher.subarray(-16));
      const text = Buffer.concat([decipher.update(cipher.subarray(0, -16)), decipher.final()]).toString('utf8');
      return JSON.parse(text.slice(0, text.lastIndexOf('}') + 1)) as { title: string; body: string; tag: string; storeId: string };
    },
  };
}
type Device = ReturnType<typeof makeDevice>;
async function register(device: Device, role: Role = 'adminS1') {
  const res = await call('POST', '/push', { subscription: device.subscription }, role);
  assert.equal(res.status, 200, res.text);
}
async function received(device: Device, count: number) {
  const mine = () => stub.calls.filter((c) => c.url === device.endpoint);
  const deadline = performance.now() + 2_000;
  while (mine().length < count && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  // Um aviso a mais também seria erro.
  await new Promise((resolve) => setTimeout(resolve, 40));
  const messages = mine().map((c) => device.open(c.bytes!));
  assert.equal(messages.length, count, `notificações no aparelho: ${messages.map((m) => `${m.title} (${m.body})`).join(' | ')}`);
  return messages;
}

// ----------------------------------------------------------------------------
// Ciência manual
// ----------------------------------------------------------------------------

test('CAP-01: na manual, o relógio capta a nota e avisa o aparelho, e só o lojista dá a ciência', async (t) => {
  const phone = makeDevice();
  await register(phone);
  h.gov.inbound = [summary(101, { value: 1234.5 })];
  assert.deepEqual(await runClock(), { captured: 1 });
  assert.deepEqual(manifestCodes(), [], 'sem aceite, ninguém dá ciência pela loja');

  const [push] = await received(phone, 1);
  assert.equal(push.storeId, SYNTHETIC_STORE_1);
  assert.match(push.title, /^\[Teste\] Nova nota contra o seu CNPJ$/, 'a loja de teste está em homologação');
  assert.match(push.body, /^Rações & Cia, NF-e 101, R\$\s1\.234,50\. Toque para dar ciência ou recusar\.$/);

  // Antes de uma hora, a SEFAZ não é consultada de novo nem o aviso repetido.
  skipTime(t, 30 * 60_000);
  assert.deepEqual(await runClock(), { captured: 0 });
  assert.equal(h.gov.count('distribuicao'), 1);

  const { awaiting, acknowledged, isAutomatic, isTest } = await notices('stockistS1');
  assert.deepEqual([awaiting.length, acknowledged.length, isAutomatic, isTest], [1, 0, false, true]);
  assert.equal('xmlContent' in awaiting[0], false);
  const left = Date.parse(awaiting[0].acknowledgeBy!) - Date.now();
  assert.ok(left > 9.9 * DAY && left < 10 * DAY, 'prazo de 10 dias contado da autorização');

  const res = await call('POST', `/fiscal/inbound/${awaiting[0].accessKey}/manifest`, { eventType: 'ciencia' }, 'stockistS1');
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(manifestCodes(), ['210210']);
  const saved = read(`fiscalInbound/${awaiting[0].id}`);
  assert.deepEqual([saved.manifestStatus, saved.manifestedByUid, saved.noticePending], ['ciencia', 'uid_stockist_s1', false]);
  assert.deepEqual([(await notices()).awaiting.length, (await notices()).acknowledged.length], [0, 0]);
  await call('POST', `/fiscal/inbound/${awaiting[0].accessKey}/manifest`, { eventType: 'ciencia' });
  assert.equal(manifestCodes().length, 1, 'outra pessoa clicando depois não repete a ciência');

  // O XML completo chega na hora seguinte. Sem o aceite da automática, o estoque não muda sozinho.
  h.gov.inbound.push(fullNote(101, 'Coleira'));
  skipTime(t, 31 * 60_000);
  assert.deepEqual(await runClock(), { captured: 1 });
  assert.equal(read(`fiscalInbound/${awaiting[0].id}`).xmlAvailable, true);
  assert.equal(read(`fiscalInbound/${awaiting[0].id}`).importedToStock, false);
  await received(phone, 1);
});

test('CAP-02: várias notas viram um aviso só, e recusar tira a nota da lista', async () => {
  const phone = makeDevice();
  await register(phone);
  h.gov.inbound = [summary(110), summary(111), summary(112), summary(113, { status: '3' })];
  await runClock();
  const [push] = await received(phone, 1);
  assert.match(push.title, /Novas notas contra o seu CNPJ/);
  assert.match(push.body, /^3 notas, R\$\s60,00 no total\./, 'a cancelada pelo fornecedor não conta');
  await call('POST', `/fiscal/inbound/${keyOf(111)}/manifest`, { eventType: 'desconhecimento' });
  assert.deepEqual(manifestCodes(), ['210220']);
  assert.deepEqual((await notices()).awaiting.map((n) => n.number).sort(), ['110', '112']);
});

// ----------------------------------------------------------------------------
// Ciência automática
// ----------------------------------------------------------------------------

test('CAP-03: na automática, a ciência sai com as telas fechadas, o aviso chega e a leitura fica registrada', async (t) => {
  const phone = makeDevice();
  await register(phone);
  h.gov.inbound = [summary(120)];
  await runClock();
  await received(phone, 1);

  const term = await turnOnAutomatic();
  assert.match(term.text, /de hora em hora/);
  assert.match(term.text, /90 dias/);
  assert.deepEqual(await runClock(), { captured: 1 }, 'ligar a rotina já trata as notas que esperavam');
  assert.deepEqual(manifestCodes(), ['210210']);
  assert.equal(h.gov.count('distribuicao'), 1, 'sem furar a espera de uma hora');
  const [, push] = await received(phone, 2);
  assert.match(push.title, /Ciência registrada na SEFAZ/);
  assert.match(push.body, /NF-e 120.*conferir se a compra é sua/);

  const before = await notices();
  assert.deepEqual([before.isAutomatic, before.awaiting.length, before.acknowledged.map((n) => n.number)], [true, 0, ['120']]);
  const id = before.acknowledged[0].id;
  const confirm = await call('POST', '/fiscal/inbound/notices/confirm', { ids: [id, id, 'nao_existe'] }, 'managerS1');
  assert.equal(confirm.json?.confirmed, 1, confirm.text);
  const saved = read(`fiscalInbound/${id}`);
  assert.deepEqual([saved.noticePending, saved.noticeConfirmedByUid, saved.noticeConfirmedByName, saved.manifestedByUid], [false, 'uid_manager_s1', 'Gerente Alpha', 'system']);
  assert.ok(records('auditLogs').some((r) => r.action === 'fiscal.inbound.notice_read' && r.actorUid === 'uid_manager_s1'));
  assert.equal((await call('POST', '/fiscal/inbound/notices/confirm', { ids: [id] })).json?.confirmed, 0, 'a primeira leitura é a que vale');
  assert.equal((await notices()).acknowledged.length, 0);

  // Na hora seguinte, o XML completo entra no estoque sem ninguém abrir o sistema.
  h.gov.inbound.push(fullNote(120, 'Coleira Azul'));
  skipTime(t, 61 * 60_000);
  await runClock();
  assert.equal(read(`fiscalInbound/${id}`).importedToStock, true);
  assert.equal(records('productVariants').find((v) => v.productName === 'Coleira Azul')?.stockQty, 2);
  assert.equal(manifestCodes().length, 1);
});

test('CAP-04: sem o aceite em vigor, o sistema não dá ciência, nem se for chamado direto', async () => {
  h.gov.inbound = [summary(130)];
  await turnOnAutomatic();
  await call('PUT', '/fiscal/automation/inbound', { enabled: false });
  await runClock();
  const direct = service.manifestInboundDfe({ storeId: SYNTHETIC_STORE_1, chave: keyOf(130), eventType: 'ciencia', actorUid: 'system', correlationId: 'c' });
  await assert.rejects(direct, /desligada/);
  assert.deepEqual(manifestCodes(), []);
  assert.equal((await notices()).awaiting.length, 1, 'a nota espera o lojista');
});

test('CAP-05: mais de 50 notas de uma vez, todas recebem ciência', async (t) => {
  await turnOnAutomatic();
  h.gov.inbound = Array.from({ length: 70 }, (_, i) => summary(1000 + i, { ageMs: i * 3600_000 }));
  await runClock();
  assert.equal(records('fiscalInbound').length, 70);
  assert.equal(manifestCodes().length, 20);
  for (let pass = 0; pass < 3; pass += 1) {
    skipTime(t, 61_000);
    await runClock();
  }
  assert.equal(new Set(h.gov.calls.filter((c) => c.service === 'evento').map((c) => c.accessKey)).size, 70);
  assert.equal(manifestCodes().length, 70);
  assert.equal(h.gov.count('distribuicao'), 2, '50 e 20 na mesma busca; as outras passagens só dão ciência');
  assert.ok(nextAtMs() > Date.now() + 50 * 60_000, 'sem nada pendente, espera a próxima hora');
});

test('CAP-06: recusa definitiva da SEFAZ não é repetida, e queda de conexão é', async (t) => {
  const phone = makeDevice();
  await register(phone);
  await turnOnAutomatic();
  h.gov.inbound = [summary(140)];
  refuseEvents('596', 'Evento apresentado apos o prazo');
  await runClock();
  assert.equal(h.gov.count('evento'), 1);
  assert.match(String(records('fiscalInbound')[0].acknowledgeProblem), /10 dias/);
  skipTime(t, 61 * 60_000);
  await runClock();
  assert.equal(h.gov.count('evento'), 1);

  h.gov.inbound.push(summary(141), summary(142));
  h.gov.handler = (request, answer) => {
    if (request.service === 'evento') throw connectionLost(false);
    return answer();
  };
  skipTime(t, 61 * 60_000);
  await runClock();
  assert.equal(h.gov.count('evento'), 2, 'sem conexão, não insiste nas outras');
  h.gov.handler = null;
  skipTime(t, 61 * 60_000);
  await runClock();
  assert.deepEqual((await notices()).acknowledged.map((n) => n.number).sort(), ['141', '142']);
  await received(phone, 1);

  // Nota antiga: a ciência já venceu e nem é tentada.
  h.gov.inbound.push(summary(143, { ageMs: 11 * DAY }));
  skipTime(t, 61 * 60_000);
  await runClock();
  assert.equal(h.gov.count('evento'), 4);
  assert.equal((await notices()).awaiting.length, 0);
});

test('CAP-07: devolução, remessa e nota de entrada do fornecedor não entram sozinhas no estoque', async (t) => {
  await turnOnAutomatic();
  const refund = fullNote(152, 'Devolvido');
  const supplierEntry = fullNote(153, 'Entrada do Fornecedor');
  h.gov.inbound = [
    fullNote(150, 'Compra Comum', '6102'),
    fullNote(151, 'Em Comodato', '5908'),
    { ...refund, xml: refund.xml.replace('<dhEmi>', '<finNFe>4</finNFe><dhEmi>') },
    { ...supplierEntry, xml: supplierEntry.xml.replace('<dhEmi>', '<tpNF>0</tpNF><dhEmi>') },
  ];
  await runClock();
  const inStock = () => records('productVariants').map((v) => v.productName).filter((n) => /Compra|Comodato|Devolvido|Fornecedor/.test(String(n)));
  assert.deepEqual(inStock(), ['Compra Comum']);
  skipTime(t, 61 * 60_000);
  await runClock();
  assert.deepEqual(inStock(), ['Compra Comum']);
  const chosen = await call('POST', '/stock/purchases', { accessKey: keyOf(151), confirmed: true });
  assert.equal(chosen.status, 201, 'a pedido do lojista, entra');
  assert.deepEqual(inStock().sort(), ['Compra Comum', 'Em Comodato']);
});

// ----------------------------------------------------------------------------
// Captação sem perda
// ----------------------------------------------------------------------------

test('CAP-08: teste e produção têm filas separadas, mesmo com a troca no meio da busca', async () => {
  h.gov.inbound = [summary(160)];
  h.gov.handler = async (request, answer) => {
    // O proprietário passa a loja para produção enquanto a SEFAZ responde.
    if (request.service === 'distribuicao' && h.gov.count('distribuicao') === 1) await setFiscal({ environment: 'producao' });
    return answer();
  };
  await runClock();
  assert.equal((await notices()).awaiting.length, 0, 'a nota de teste não aparece na produção');
  assert.equal(records('fiscalInbound').length, 1);

  h.gov.inbound = [summary(161)];
  await h.db.doc(`fiscalInboundSchedule/${SYNTHETIC_STORE_1}`).update({ nextAtMs: 0 });
  await runClock();
  const last = h.gov.calls.filter((c) => c.service === 'distribuicao').at(-1);
  assert.deepEqual([Number(readXmlTag(last!.xml, 'ultNSU')), readXmlTag(last!.xml, 'tpAmb')], [0, '1'], 'a produção começa do início da própria fila');
  const now = await notices();
  assert.deepEqual([now.awaiting.map((n) => n.number), now.isTest], [['161'], false]);
  const old = await call('POST', `/fiscal/inbound/${keyOf(160)}/manifest`, { eventType: 'ciencia' });
  assert.equal(old.status, 409, old.text);
  const listed = (await call('GET', '/fiscal/inbound/search')).json?.documents as Json[];
  assert.deepEqual(listed.map((d) => d.number), ['161']);
});

test('CAP-09: duas notas com o mesmo fim de chave são guardadas, e a nota antiga não é duplicada', async () => {
  const [a, b] = [keyOf(170), makeValidAccessKey({ cnpj14: '11222333000181', model: '55', number: 170 })];
  const twin = `${b.slice(0, 32)}${a.slice(-12)}`;
  // Nota gravada pela primeira versão, com o endereço curto, já lançada no estoque.
  const legacy = keyOf(171);
  await h.db.doc(`${S}/fiscalInbound/dfe_${legacy.slice(-12)}`).set({ accessKey: legacy, importedToStock: true, manifestStatus: 'confirmacao', issuedAt: '2026-10-01', issuerName: 'X', totalBrl: 1 });
  h.gov.inbound = [summary(170, { accessKey: a }), summary(170, { accessKey: twin }), summary(171)];
  await runClock();
  assert.deepEqual(records('fiscalInbound').map((n) => n.accessKey).sort(), [a, twin, legacy].sort());
  const kept = records('fiscalInbound').find((n) => n.accessKey === legacy)!;
  assert.deepEqual([kept.importedToStock, kept.manifestStatus, kept.id], [true, 'confirmacao', `dfe_${legacy.slice(-12)}`]);
  assert.equal((await notices()).awaiting.length, 2);
});

test('CAP-10: SEFAZ fora do ar volta em 15 minutos, e duas buscas ao mesmo tempo viram uma', async (t) => {
  h.gov.inbound = [summary(180)];
  h.gov.handler = () => {
    throw connectionLost(false);
  };
  assert.deepEqual(await runClock(), { captured: 0 });
  const wait = nextAtMs() - Date.now();
  assert.ok(wait > 14 * 60_000 && wait <= 15 * 60_000, `${wait}`);
  h.gov.handler = null;
  h.gov.calls = [];
  skipTime(t, 16 * 60_000);
  await Promise.all([runClock(), runClock(), call('GET', '/fiscal/inbound/search'), notices()]);
  assert.equal(h.gov.count('distribuicao'), 1);
  assert.equal((await notices()).awaiting.length, 1);
});

test('CAP-11: loja com certificado e sem agenda entra na rotina; agendador externo também busca', async (t) => {
  await h.db.doc(`fiscalInboundSchedule/${SYNTHETIC_STORE_1}`).delete();
  h.gov.inbound = [summary(190)];
  await notices();
  const deadline = performance.now() + 2_000;
  while (records('fiscalInbound').length === 0 && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(records('fiscalInbound').length, 1);

  process.env.FISCAL_TICK_SECRET = 'senha-longa-do-agendador';
  t.after(() => delete process.env.FISCAL_TICK_SECRET);
  h.gov.inbound.push(summary(191));
  await h.db.doc(`fiscalInboundSchedule/${SYNTHETIC_STORE_1}`).update({ nextAtMs: 0 });
  await setFiscal({ inboundNextAllowedAtMs: 0 });
  const tick = await fetch(`${h.baseUrl}/api/internal/fiscal/tick`, { method: 'POST', headers: { authorization: 'Bearer senha-longa-do-agendador' } });
  assert.deepEqual([tick.status, ((await tick.json()) as Json).captured], [200, 1]);
  assert.equal(records('fiscalInbound').length, 2);
});

test('CAP-12: perto do fim dos 90 dias, a loja é avisada uma vez para confirmar ou recusar', async (t) => {
  const phone = makeDevice();
  await register(phone);
  h.gov.inbound = [summary(200, { ageMs: 80 * DAY })];
  await runClock();
  const [push] = await received(phone, 1);
  assert.match(push.title, /Falta responder uma compra/);
  assert.match(push.body, /o Fisco pode considerar a compra confirmada/);
  skipTime(t, 61 * 60_000);
  await runClock();
  await received(phone, 1);
  const now = await notices();
  assert.deepEqual([now.awaiting.length, now.unanswered.map((n) => n.number)], [0, ['200']]);
  const res = await call('POST', `/fiscal/inbound/${keyOf(200)}/manifest`, { eventType: 'confirmacao' });
  assert.equal(res.status, 200, res.text);
  assert.equal((await notices()).unanswered.length, 0);
});

test('CAP-29: nota sem ciência avisa uma vez, três dias antes do fim dos 10 dias', async (t) => {
  const phone = makeDevice();
  await register(phone);
  h.gov.inbound = [summary(205, { ageMs: 4 * DAY })];
  await runClock();
  assert.match((await received(phone, 1))[0].title, /Nova nota contra o seu CNPJ/);
  skipTime(t, 2 * DAY);
  await runClock();
  await received(phone, 1);
  skipTime(t, 1.5 * DAY);
  await runClock();
  const last = (await received(phone, 2)).at(-1)!;
  assert.match(last.title, /O prazo da ciência está acabando/);
  assert.match(last.body, /NF-e 205/);
  skipTime(t, 4 * DAY + 2 * 3600_000);
  await runClock();
  await received(phone, 2);
});

test('CAP-30: SEFAZ fora do ar por 6 horas avisa uma vez, e o aviso some quando ela volta', async (t) => {
  const phone = makeDevice();
  await register(phone);
  h.gov.handler = () => {
    throw connectionLost(false);
  };
  await runClock();
  assert.equal((await notices()).problem, '', 'queda recente não assusta ninguém');
  for (const hours of [7, 8]) {
    skipTime(t, hours * 3600_000);
    await runClock();
    assert.match((await notices()).problem, /A SEFAZ não responde desde/);
  }
  const [push] = await received(phone, 1);
  assert.match(push.body, /tenta de novo a cada 15 minutos/);
  h.gov.handler = null;
  skipTime(t, 9 * 3600_000);
  await runClock();
  assert.equal((await notices()).problem, '');
});

test('CAP-13: se a conexão cai no meio, o que já veio fica guardado e o resto vem depois', async (t) => {
  h.gov.inbound = Array.from({ length: 70 }, (_, i) => summary(2000 + i));
  h.gov.handler = (request, answer) => {
    if (request.service === 'distribuicao' && h.gov.count('distribuicao') === 2) throw connectionLost(true);
    return answer();
  };
  await runClock();
  assert.equal(records('fiscalInbound').length, 50);
  // A SEFAZ pode ter contado a consulta perdida: nem a tela pergunta de novo em seguida.
  await call('GET', '/fiscal/inbound/search');
  assert.equal(h.gov.count('distribuicao'), 2);
  skipTime(t, 16 * 60_000);
  await runClock();
  assert.equal(records('fiscalInbound').length, 70);
  assert.equal(Number(readXmlTag(h.gov.calls.at(-1)!.xml, 'ultNSU')), 50, 'continua de onde parou');
});

test('CAP-14: outro sistema consulta o mesmo CNPJ e a SEFAZ bloqueia: nenhuma nota se perde', async (t) => {
  h.gov.inbound = [summary(2100)];
  await runClock();
  const missed = Array.from({ length: 20 }, (_, i) => summary(2101 + i));
  h.gov.inbound.push(...missed);
  // O sistema do contador já leu até a posição 21, e a SEFAZ recusa quem pede de antes.
  h.gov.handler = (request, answer) =>
    request.service === 'distribuicao' && !request.xml.includes('<consNSU>') && Number(readXmlTag(request.xml, 'ultNSU')) < 21 ? blockedInboundReply(21) : answer();
  skipTime(t, 61 * 60_000);
  await runClock();
  assert.equal(records('fiscalInbound').length, 1);
  assert.equal(Number((read('settings/fiscal') as Json).lastInboundNsu), 1, 'a posição da loja não pula');

  for (let hour = 0; hour < 4; hour += 1) {
    skipTime(t, 61 * 60_000);
    await runClock();
  }
  assert.equal(records('fiscalInbound').length, 21, 'o trecho pulado veio nota a nota');
  assert.equal((read('settings/fiscal') as Json).inboundMissed, null);
  assert.equal(h.gov.calls.filter((c) => c.xml.includes('<consNSU>')).length, 20, 'cada posição é pedida uma vez');
});

test('CAP-15: a recusa feita durante a ciência automática é a que vale, e a compra não entra no estoque', async (t) => {
  await turnOnAutomatic();
  h.gov.inbound = [summary(2200)];
  h.gov.handler = async (request, answer) => {
    if (request.service === 'evento' && readXmlTag(request.xml, 'tpEvento') === '210210') {
      const refusal = await call('POST', `/fiscal/inbound/${keyOf(2200)}/manifest`, { eventType: 'desconhecimento' });
      assert.equal(refusal.status, 200, refusal.text);
    }
    return answer();
  };
  await runClock();
  const [note] = records('fiscalInbound');
  assert.deepEqual([note.manifestStatus, note.noticePending, note.acknowledgingUntilMs], ['desconhecimento', false, undefined]);
  h.gov.handler = null;
  h.gov.inbound.push(fullNote(2200, 'Recusada'));
  skipTime(t, 61 * 60_000);
  await runClock();
  assert.equal(records('fiscalInbound')[0].importedToStock, false);
  assert.equal(records('productVariants').some((v) => v.productName === 'Recusada'), false);
});

test('CAP-16: a recusa feita enquanto a entrada no estoque é preparada também vale', async (t) => {
  await turnOnAutomatic();
  h.gov.inbound = [fullNote(2300, 'Recusada na Hora')];
  const original = h.db.runTransaction.bind(h.db);
  t.after(() => (h.db.runTransaction = original));
  // A recusa entra logo antes da gravação do estoque, depois de a lista ter sido lida.
  h.db.runTransaction = (async (run: Parameters<typeof original>[0]) => {
    if (/integrationLockRef/.test(run.toString())) {
      const id = `dfe_${keyOf(2300)}`;
      await h.db.doc(`${S}/fiscalInbound/${id}`).update({ manifestStatus: 'desconhecimento' });
    }
    return original(run);
  }) as typeof original;
  await runClock();
  assert.equal(records('fiscalInbound')[0].importedToStock, false);
  assert.equal(records('productVariants').some((v) => v.productName === 'Recusada na Hora'), false);
});

test('CAP-17: nota fora das 50 mais recentes entra no estoque e continua no Hub enquanto pede resposta', async (t) => {
  h.gov.inbound = [summary(2400, { ageMs: 80 * DAY }), ...Array.from({ length: 55 }, (_, i) => summary(2401 + i))];
  await runClock();
  const listed = (await call('GET', '/fiscal/inbound/search')).json?.documents as Json[];
  assert.ok(listed.some((n) => n.number === '2400'), 'a que está no fim do prazo aparece');

  h.gov.inbound.push(summary(2500));
  skipTime(t, 61 * 60_000);
  await runClock();
  await call('POST', `/fiscal/inbound/${keyOf(2500)}/manifest`, { eventType: 'confirmacao' });
  await turnOnAutomatic();
  h.gov.inbound.push(fullNote(2500, 'Coleira Atrasada'), ...Array.from({ length: 55 }, (_, i) => ({ ...summary(2501 + i), xml: summary(2501 + i).xml.replace(/<dhEmi>[^<]*/, `<dhEmi>${isoBefore(-3 * 3600_000)}`) })));
  skipTime(t, 61 * 60_000);
  await runClock();
  assert.equal(records('fiscalInbound').find((n) => n.accessKey === keyOf(2500))?.importedToStock, true);
  assert.equal(records('productVariants').find((v) => v.productName === 'Coleira Atrasada')?.stockQty, 2);
});

test('CAP-18: Hub, janela e relógio juntos: uma ciência por nota e um aviso', async () => {
  const phone = makeDevice();
  await register(phone);
  h.gov.inbound = [summary(2600), summary(2601)];
  await runClock();
  await received(phone, 1);
  await turnOnAutomatic();
  h.gov.handler = async (request, answer) => {
    if (request.service === 'evento') await new Promise((resolve) => setTimeout(resolve, 40));
    return answer();
  };
  await Promise.all([runClock(), call('POST', '/fiscal/inbound/auto-integrate', {}), call('GET', '/fiscal/inbound/search'), call('GET', '/fiscal/inbound/search')]);
  assert.equal(manifestCodes().length, 2);
  const pushes = await received(phone, stub.calls.filter((c) => c.url === phone.endpoint).length);
  assert.ok(pushes.length <= 3 && pushes.slice(1).every((p) => /Ciência/.test(p.title)), 'cada nota é avisada uma vez');
  assert.equal((await notices()).acknowledged.length, 2);
});

test('CAP-19: trocar de ambiente e voltar não fura a espera de uma hora nem recomeça a fila', async (t) => {
  h.gov.inbound = [summary(2700)];
  const go = async (environment: string) => {
    await setFiscal({ environment });
    await h.db.doc(`fiscalInboundSchedule/${SYNTHETIC_STORE_1}`).update({ nextAtMs: 0 });
    await runClock();
  };
  await go('homologacao');
  await go('producao');
  await go('homologacao');
  assert.equal(h.gov.count('distribuicao'), 2, 'uma busca em cada ambiente');
  skipTime(t, 61 * 60_000);
  await go('homologacao');
  assert.equal(Number(readXmlTag(h.gov.calls.at(-1)!.xml, 'ultNSU')), 1);
});

test('CAP-20: a demora da SEFAZ nas notas de compra não segura as notas de venda', async (t) => {
  const phone = makeDevice();
  await register(phone);
  h.gov.inbound = [summary(2800)];
  let finish = () => {};
  const slow = new Promise<void>((resolve) => (finish = resolve));
  h.gov.handler = async (request, answer) => {
    if (request.service === 'distribuicao') await slow;
    return answer();
  };
  let salePasses = 0;
  const collection = h.db.collection.bind(h.db);
  h.db.collection = ((path: string) => {
    if (path === 'fiscalJobs') salePasses += 1;
    return collection(path);
  }) as typeof collection;
  const clocks = (await import('../../server/serverClock.ts')).startServerClock(20);
  const stopClocks = () => clocks.forEach((clock) => clearInterval(clock));
  t.after(() => {
    stopClocks();
    h.db.collection = collection;
  });
  const deadline = performance.now() + 2_000;
  while (h.gov.count('distribuicao') === 0 && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  const before = salePasses;
  await new Promise((resolve) => setTimeout(resolve, 200));
  const during = salePasses - before;
  finish();
  assert.ok(during >= 3, `a fila de vendas rodou ${during} vezes durante a espera`);
  // Quando a SEFAZ responde, a busca termina e avisa. Sem esperar, o aviso cairia no teste seguinte.
  stopClocks();
  const [push] = await received(phone, 1);
  assert.match(push.body, /NF-e 2800/);
});

test('CAP-21: compra com bonificação fica para a loja conferir, com aviso; resposta dada em outro sistema não gera lembrete', async (t) => {
  const phone = makeDevice();
  await register(phone);
  await turnOnAutomatic();
  const mixed = fullNote(2900, 'Ração Paga');
  h.gov.inbound = [{ ...mixed, xml: mixed.xml.replace('</infNFe>', '<det nItem="2"><prod><CFOP>5910</CFOP></prod></det></infNFe>') }];
  await runClock();
  assert.equal(records('fiscalInbound')[0].importedToStock, false);
  const pushes = await received(phone, 2);
  assert.ok(pushes.some((p) => /não entrou no estoque/.test(p.title) && /bonificação/.test(p.body)));
  const { review } = await notices();
  assert.deepEqual(review.map((n) => n.number), ['2900']);
  const seen = await call('POST', '/fiscal/inbound/notices/confirm', { kind: 'review', ids: [review[0].id] });
  assert.equal(seen.json?.confirmed, 1, seen.text);
  assert.equal((await notices()).review.length, 0);
  skipTime(t, 61 * 60_000);
  await runClock();
  await received(phone, 2);

  refuseEvents('655', 'Evento de Ciencia da Operacao informado apos a manifestacao conclusiva do destinatario');
  h.gov.inbound.push(summary(2901, { ageMs: DAY }));
  skipTime(t, 61 * 60_000);
  await runClock();
  assert.match(String(records('fiscalInbound').find((n) => n.accessKey === keyOf(2901))?.acknowledgeProblem), /já tem confirmação ou recusa/);
  skipTime(t, 80 * DAY);
  await runClock();
  assert.equal((await notices()).unanswered.some((n) => n.number === '2901'), false);
});

test('CAP-22: certificado vencido para a busca com aviso na janela e no aparelho, uma vez', async (t) => {
  const phone = makeDevice();
  await register(phone);
  h.gov.inbound = [summary(3000)];
  skipTime(t, 6 * 365 * DAY);
  await h.db.doc(`fiscalInboundSchedule/${SYNTHETIC_STORE_1}`).update({ nextAtMs: 0 });
  await runClock();
  assert.equal(h.gov.count('distribuicao'), 0);
  const [push] = await received(phone, 1);
  assert.match(push.title, /A busca de notas parou/);
  assert.match((await notices()).problem, /certificado/i);
  skipTime(t, 7 * 3600_000);
  await runClock();
  await received(phone, 1);
  t.mock.timers.reset();
  await h.db.doc(`fiscalInboundSchedule/${SYNTHETIC_STORE_1}`).update({ nextAtMs: 0 });
  await runClock();
  assert.equal((await notices()).problem, '', 'com o certificado válido, o aviso some');
});

// ----------------------------------------------------------------------------
// Aparelhos
// ----------------------------------------------------------------------------

test('PUSH-01: só a equipe de compras da loja liga e recebe avisos', async () => {
  for (const [method, path, body] of [
    ['GET', '/fiscal/inbound/notices', undefined],
    ['POST', '/fiscal/inbound/notices/confirm', { ids: [] }],
    ['GET', '/push', undefined],
    ['POST', '/push', { subscription: makeDevice().subscription }],
    ['DELETE', '/push', { endpoint: 'x' }],
    ['POST', '/push/test', {}],
  ] as const) {
    assert.equal((await call(method, path, body, 'cashierS1')).status, 403, `${method} ${path} caixa`);
    assert.equal((await call(method, path, body, 'adminS2')).status, 403, `${method} ${path} outra loja`);
    assert.equal((await h.request(method, `${API}${path}`, { body })).status, 401, `${method} ${path} sem sessão`);
  }

  const [owner, fired] = [makeDevice(), makeDevice('updates.push.services.mozilla.com')];
  await register(owner);
  await register(fired, 'stockistS1');
  const status = await call('GET', `/push?device=${owner.id}`);
  assert.deepEqual([status.json?.isActive, (await call('GET', `/push?device=${fired.id}`)).json?.isActive], [true, false]);
  assert.equal(Buffer.from(String(status.json?.publicKey), 'base64url').length, 65);
  assert.equal(JSON.stringify(h.db.dumpDoc('platformPrivate/webPush')).includes('privateKey":'), false, 'a chave privada fica cifrada');
  await call('DELETE', '/push', { endpoint: fired.endpoint });
  assert.equal((await call('GET', `/push?device=${fired.id}`, undefined, 'stockistS1')).json?.isActive, true, 'ninguém desliga o aparelho de outra pessoa');

  await h.db.doc('users/uid_stockist_s1').update({ active: false });
  h.gov.inbound = [summary(210)];
  await runClock();
  await received(owner, 1);
  await received(fired, 0);
  assert.equal(records('pushDevices').length, 1, 'quem saiu da loja perde o aparelho');
  assert.equal(h.db.listEntries(`stores/${SYNTHETIC_STORE_2}/pushDevices`, false).length, 0);

  await call('DELETE', '/push', { endpoint: owner.endpoint });
  assert.equal(records('pushDevices').length, 0);
});

test('PUSH-02: endereço fora dos serviços dos navegadores é recusado', async () => {
  const { subscription } = makeDevice();
  for (const endpoint of [
    'http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.com/x', 'https://evil.com/fcm.googleapis.com', 'https://127.0.0.1/x',
    'https://fcm.googleapis.com:8443/x', 'https://metadata.google.internal/', 'https://user@evil.com/', 'https://user:pw@fcm.googleapis.com/x', '', 'nada',
  ]) {
    assert.equal((await call('POST', '/push', { subscription: { ...subscription, endpoint } })).status, 400, endpoint);
  }
  assert.equal((await call('POST', '/push', { subscription: { ...subscription, keys: { p256dh: 'AA', auth: 'AA' } } })).status, 400);
  assert.equal((await call('POST', '/push', {})).status, 400);
  assert.equal(records('pushDevices').length, 0);
  assert.equal(stub.calls.length, 0);
});

test('PUSH-03: inscrição desfeita sai da lista, falha passageira não, e o teste vai só para quem pediu', async () => {
  const [mine, gone, other] = [makeDevice(), makeDevice(), makeDevice()];
  await register(mine);
  await register(gone);
  await register(other, 'managerS1');
  stub.handler = ({ url }) => ({ status: url === gone.endpoint ? 410 : 201 });
  const first = await call('POST', '/push/test', {});
  assert.deepEqual([first.json?.sent, first.json?.failed], [1, 1]);
  assert.match((await received(mine, 1))[0].title, /Avisos ligados/);
  await received(other, 0);
  assert.equal(records('pushDevices').length, 2);
  const { headers } = stub.calls.find((c) => c.url === mine.endpoint)!;
  assert.match(headers.authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
  assert.equal(headers['content-encoding'], 'aes128gcm');

  stub.handler = () => ({ status: 503 });
  assert.deepEqual([(await call('POST', '/push/test', {})).json?.sent, records('pushDevices').length], [0, 2]);
  stub.handler = () => {
    throw new Error('sem internet');
  };
  h.gov.inbound = [summary(220)];
  assert.deepEqual(await runClock(), { captured: 1 }, 'falha no aviso não atrapalha a captação');
  assert.equal((await notices()).awaiting.length, 1);
});

test('CAP-23: centenas de notas de outro ambiente não escondem as que esperam resposta', async () => {
  h.gov.inbound = [summary(2500)];
  await runClock();
  const [note] = records('fiscalInbound');
  for (let i = 0; i < 520; i += 1) {
    const id = `dfe_00${String(i).padStart(4, '0')}`;
    h.db.writeDoc(`${S}/fiscalInbound/${id}`, 'set', { ...note, id, captureScope: 'outra fila' }, false);
  }
  assert.deepEqual((await notices()).awaiting.map((n) => n.number), ['2500']);
});

test('CAP-24: a busca antiga, ao terminar, não solta a reserva da fila que começou depois da troca', async () => {
  const [{ loadFiscalContext }, { openInboundQueue, saveInboundQueue }, { adminDb }] = await Promise.all([
    import('../../server/fiscalContext.ts'), import('../../server/inboundQueue.ts'), import('../../server/firebaseAdmin.ts'),
  ]);
  const load = () => loadFiscalContext(adminDb, SYNTHETIC_STORE_1);
  const old = await load();
  assert.equal((await openInboundQueue(old)).canSearch, true);
  // A reserva antiga venceu, a loja foi para produção e a busca nova começou.
  await setFiscal({ environment: 'producao', inboundSearchingUntilMs: 0 });
  const current = await load();
  assert.equal((await openInboundQueue(current)).canSearch, true);
  await saveInboundQueue(old, { lastInboundNsu: '7' }, false);
  assert.equal((await openInboundQueue(current)).canSearch, false, 'duas buscas juntas contam como excesso para a SEFAZ');
  await saveInboundQueue(current, { lastInboundNsu: '3' }, false);
  assert.equal((await openInboundQueue(current)).canSearch, true);
  assert.equal(read('settings/fiscal').lastInboundNsu, '3');
});

test('CAP-25: nota com resposta a caminho da SEFAZ espera para entrar no estoque', async (t) => {
  await turnOnAutomatic();
  h.gov.inbound = [fullNote(2600, 'Em Resposta')];
  h.gov.handler = async (request, answer) => {
    const reply = answer();
    if (request.service === 'distribuicao') h.db.writeDoc(`${S}/fiscalInbound/dfe_${keyOf(2600)}`, 'set', { answeringUntilMs: Date.now() + 5 * 60_000 }, true);
    return reply;
  };
  await runClock();
  const asked = await call('POST', '/fiscal/inbound/auto-integrate', {});
  assert.deepEqual([asked.json?.beingAnsweredCount, asked.json?.skippedAlreadyIntegratedCount], [1, 0], asked.text);
  assert.equal(records('fiscalInbound')[0].importedToStock, false);
  h.gov.handler = null;
  skipTime(t, 61 * 60_000);
  await runClock();
  assert.equal(records('fiscalInbound')[0].importedToStock, true);
});

test('PUSH-04: sair da conta desliga o aparelho em todas as lojas da pessoa, mesmo sem acesso ao módulo', async () => {
  const [mine, spare] = [makeDevice(), makeDevice()];
  await register(mine);
  await register(spare);
  const branch = 'stores/store_alpha_filial';
  await h.db.doc(branch).set({ name: 'Filial', organizationId: SYNTHETIC_ORG_1 });
  const saved = h.db.dumpDoc(`${S}/pushDevices/${mine.id}`)!;
  await h.db.doc(`${branch}/pushDevices/${mine.id}`).set(saved);
  await h.db.doc('users/uid_admin_s1').update({ role: 'cashier' });
  const forget = (endpoint: string, token: string | undefined) => h.request('DELETE', '/api/push/device', { token, body: { endpoint } });
  assert.equal((await forget(mine.endpoint, undefined)).status, 401);
  assert.equal((await forget(mine.endpoint, SYNTHETIC_TOKENS.managerS1)).status, 200);
  assert.equal(records('pushDevices').length, 2, 'ninguém desliga o aparelho de outra pessoa');
  assert.equal((await forget(mine.endpoint, SYNTHETIC_TOKENS.adminS1)).status, 200);
  assert.deepEqual(h.db.listEntries(`${S}/pushDevices`, false).map((e) => e.path.split('/').pop()), [spare.id]);
  assert.equal(h.db.dumpDoc(`${branch}/pushDevices/${mine.id}`), undefined);

  // Outra pessoa ativa as notificações no mesmo aparelho bem na hora em que a primeira sai.
  const path = `${S}/pushDevices/${spare.id}`;
  const getRaw = h.db.getRaw.bind(h.db);
  h.db.getRaw = (asked) => {
    const found = getRaw(asked);
    if (asked === path) {
      h.db.getRaw = getRaw;
      h.db.writeDoc(path, 'update', { uid: 'uid_manager_s1' }, false);
    }
    return found;
  };
  assert.equal((await forget(spare.endpoint, SYNTHETIC_TOKENS.adminS1)).status, 200);
  assert.equal(h.db.dumpDoc(path)?.uid, 'uid_manager_s1');
});

test('PUSH-08: ao passar do limite de aparelhos, o mais antigo só sai se ainda for da mesma pessoa', async () => {
  const seed = (device: Device, order: number) =>
    h.db.writeDoc(`${S}/pushDevices/${device.id}`, 'set', { uid: 'uid_admin_s1', endpoint: device.endpoint, ...device.subscription.keys, createdAtMs: order }, false);
  const mine = Array.from({ length: 10 }, () => makeDevice());
  mine.forEach(seed);
  const owners = () => mine.map((d) => h.db.dumpDoc(`${S}/pushDevices/${d.id}`)?.uid);
  await register(makeDevice());
  assert.deepEqual(owners(), [undefined, ...Array(9).fill('uid_admin_s1')]);

  // O gerente ativa os avisos no aparelho mais antigo no mesmo instante: a inscrição dele fica.
  const run = h.db.runTransaction.bind(h.db);
  h.db.runTransaction = ((fn: Parameters<typeof run>[0]) => {
    h.db.runTransaction = run;
    h.db.writeDoc(`${S}/pushDevices/${mine[1].id}`, 'update', { uid: 'uid_manager_s1' }, true);
    return run(fn);
  }) as typeof run;
  await register(makeDevice());
  assert.deepEqual(owners().slice(0, 3), [undefined, 'uid_manager_s1', 'uid_admin_s1']);
});

test('PUSH-05: loja com mais de cem aparelhos avisa todos', async () => {
  const devices = Array.from({ length: 130 }, () => makeDevice()).sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const { id, endpoint, subscription } of devices) {
    h.db.writeDoc(`${S}/pushDevices/${id}`, 'set', { uid: 'uid_admin_s1', endpoint, ...subscription.keys, createdAtMs: 1 }, false);
  }
  // O último da primeira página some antes de a segunda ser lida.
  const gone = devices[99];
  stub.handler = ({ url }) => ({ status: url === gone.endpoint ? 410 : 201 });
  const res = await call('POST', '/push/test', {});
  assert.deepEqual([res.json?.sent, res.json?.failed], [129, 1]);
  assert.equal(new Set(stub.calls.map((c) => c.url)).size, 130);
  assert.equal(records('pushDevices').length, 129);
});

test('PUSH-06: aviso que chega depois de a conta sair não mostra nada da loja e desliga o aparelho', async () => {
  const listeners: Record<string, (event: Json) => void> = {};
  const shown: Array<{ title: string; body: string }> = [];
  let isSignedOut = false;
  let unsubscribed = 0;
  let whileShowing = () => {};
  const self = {
    addEventListener: (type: string, listener: (event: Json) => void) => (listeners[type] = listener),
    registration: {
      showNotification: async (title: string, options: { body: string }) => {
        shown.push({ title, body: options.body });
        whileShowing();
      },
      pushManager: { getSubscription: async () => ({ unsubscribe: async () => (unsubscribed += 1) }) },
    },
    clients: { matchAll: async () => [] },
  };
  const caches = { match: async () => (isSignedOut ? new Response('1') : undefined) };
  vm.runInNewContext(readFileSync(new URL('../../public/push-sw.js', import.meta.url), 'utf8'), { self, caches, URL });
  const push = async () => {
    let work: Promise<unknown> = Promise.resolve();
    const data = { json: () => ({ title: 'Nova nota contra o seu CNPJ', body: 'Rações & Cia, R$ 20,00', tag: 'inbound', storeId: 's' }) };
    listeners.push({ data, waitUntil: (promise: Promise<unknown>) => (work = promise) });
    await work;
    return shown.at(-1)!;
  };
  assert.match((await push()).body, /Rações & Cia/);
  isSignedOut = true;
  assert.deepEqual([(await push()).title, unsubscribed], ['CampoPet', 1]);
  assert.doesNotMatch(shown.at(-1)!.body, /Rações|R\$/);

  // Outra pessoa entra e ativa as notificações enquanto o aviso aparece: a inscrição dela fica.
  whileShowing = () => (isSignedOut = false);
  assert.deepEqual([(await push()).title, unsubscribed], ['CampoPet', 1]);
});

test('CAP-26: loja suspensa não busca nota, não dá ciência nem recebe aviso; reativada, volta sozinha', async (t) => {
  const phone = makeDevice();
  await register(phone);
  await turnOnAutomatic();
  h.gov.inbound = [summary(2600)];
  await h.db.doc(S).update({ status: 'suspended' });
  assert.deepEqual(await runClock(), { captured: 0 });
  assert.equal(h.gov.calls.length, 0);
  const { sendStorePush } = await import('../../server/pushNotifications.ts');
  assert.deepEqual(await sendStorePush(SYNTHETIC_STORE_1, { title: 'x', body: 'y', tag: 'z' }, 'corr_teste'), { sent: 0, failed: 0 });
  assert.equal(stub.calls.length, 0);
  await h.db.doc(S).update({ status: 'active' });
  skipTime(t, 61 * 60_000);
  assert.deepEqual(await runClock(), { captured: 1 });
  assert.deepEqual(manifestCodes(), ['210210']);
  await received(phone, 1);
});

test('CAP-27: loja suspensa no meio da busca: a nota fica guardada e nenhuma ciência sai', async (t) => {
  await turnOnAutomatic();
  h.gov.inbound = [summary(2700)];
  h.gov.handler = async (request, answer) => {
    const reply = answer();
    if (request.service === 'distribuicao') await h.db.doc(S).update({ status: 'suspended' });
    return reply;
  };
  assert.deepEqual(await runClock(), { captured: 1 });
  h.gov.handler = null;
  assert.deepEqual([manifestCodes(), records('fiscalInbound').map((n) => n.manifestStatus)], [[], ['pendente']]);
  assert.equal(h.db.dumpDoc(`fiscalInboundSchedule/${SYNTHETIC_STORE_1}`)?.problem || '', '', 'a busca terminou bem: não há problema para avisar');
  await h.db.doc(S).update({ status: 'active' });
  skipTime(t, 61 * 60_000);
  await runClock();
  assert.deepEqual(manifestCodes(), ['210210']);
});

test('PUSH-07: aparelho que se inscreve de novo enquanto o serviço responde "inscrição desfeita" continua ligado', async () => {
  const phone = makeDevice();
  await register(phone);
  const path = `${S}/pushDevices/${phone.id}`;
  stub.handler = async () => {
    await h.db.doc(path).update({ createdAtMs: Date.now() + 1_000 });
    return { status: 410 };
  };
  assert.equal((await call('POST', '/push/test', {})).json?.failed, 1);
  assert.ok(h.db.dumpDoc(path), 'a inscrição nova fica');
  stub.handler = () => ({ status: 410 });
  await call('POST', '/push/test', {});
  assert.equal(h.db.dumpDoc(path), undefined, 'a que não mudou sai');
});

test('CAP-28: procNFe de 01/03/2027 em diante usa vNFTot no total; antes disso usa vNF', async () => {
  const { readDistributedDocuments } = await import('../../server/sefaz/inboundXml.ts');
  const note2027 = fullNote(3100, 'Ração 2027');
  const note2026 = fullNote(3101, 'Ração 2026');
  const withTotals = (xml: string, date: string) =>
    xml
      .replace(/<dhEmi>[^<]+<\/dhEmi>/, `<dhEmi>${date}T10:00:00-03:00</dhEmi>`)
      .replace(/<vNF>[^<]+<\/vNF>/, '<vNF>1000.00</vNF>')
      .replace('</ICMSTot></total>', '</ICMSTot><vNFTot>1105.00</vNFTot></total>');
  const { documents } = readDistributedDocuments(
    [
      { nsu: '000000000000001', schema: note2027.schema, xml: withTotals(note2027.xml, '2027-03-10') },
      { nsu: '000000000000002', schema: note2026.schema, xml: withTotals(note2026.xml, '2026-12-10') },
    ],
    SYNTHETIC_STORE_1_CNPJ,
  );
  const byNumber = new Map(documents.map((d) => [d.number, d.totalBrl]));
  assert.equal(byNumber.get('3100'), 1105);
  assert.equal(byNumber.get('3101'), 1000);
});

test('CAP-30: a nota de compra traz o CNPJ inteiro de quem vendeu, no resumo e na nota completa', async () => {
  h.gov.inbound = [summary(3001), fullNote(3002, 'Guia')];
  await runClock();
  const saved = records('fiscalInbound').map((note) => [note.number, note.issuerDocument]).sort();
  assert.deepEqual(saved, [['3001', SUPPLIER], ['3002', SUPPLIER]]);
});
