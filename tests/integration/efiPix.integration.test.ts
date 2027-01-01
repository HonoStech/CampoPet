/**
 * Pix dinâmico da Efí contra um servidor HTTPS local que exige certificado de cliente,
 * com as rotas e os corpos publicados em https://dev.efipay.com.br/en/docs/api-pix/.
 * O agente HTTPS do teste desvia o endereço da Efí para a máquina: nada sai para a internet.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import { cancelUnpaidOrders } from '../../server/orderExpiry.ts';
import { startFiscalIntegrationHarness, SYNTHETIC_STORE_1, SYNTHETIC_TOKENS, type FiscalIntegrationHarness } from './harness.ts';

type Json = Record<string, unknown>;
interface EfiCall { method: string; url: string; headers: Record<string, unknown>; body: Json; clientName: string }

const BASE = `/api/stores/${SYNTHETIC_STORE_1}/payments`;
const PUBLIC = `/api/public/stores/${SYNTHETIC_STORE_1}`;
const WEBHOOK = `/api/webhooks/payments/efi/${SYNTHETIC_STORE_1}`;
const HOST = 'pix.api.efipay.com.br';
const originalAgent = { ...https.globalAgent.options };

let h: FiscalIntegrationHarness;
let bank: https.Server;
let dir = '';
let pem: Record<'ca' | 'cert' | 'key', string>;
let calls: EfiCall[] = [];
let reply: (call: EfiCall) => { status?: number; body?: unknown } | undefined = () => undefined;
let clientId = 0;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'efi-'));
  const ssl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
  ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=CA de teste', '-keyout', 'ca.key', '-out', 'ca.pem');
  writeFileSync(join(dir, 'san'), `subjectAltName=DNS:${HOST}`);
  for (const [name, cn, ext] of [['server', HOST, ['-extfile', 'san']], ['client', 'loja-teste', []]] as const) {
    ssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${cn}`, '-keyout', `${name}.key`, '-out', `${name}.csr`);
    ssl('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', '-out', `${name}.pem`, ...ext);
  }
  const read = (file: string) => readFileSync(join(dir, file), 'utf8');
  pem = { ca: read('ca.pem'), cert: read('client.pem'), key: read('client.key') };
  bank = https.createServer({ cert: read('server.pem'), key: read('server.key'), ca: pem.ca, requestCert: true, rejectUnauthorized: true }, (req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const call: EfiCall = {
        method: req.method || '', url: req.url || '', headers: req.headers, body: raw ? (JSON.parse(raw) as Json) : {},
        clientName: String((req.socket as TLSSocket).getPeerCertificate().subject?.CN),
      };
      calls.push(call);
      const out = reply(call) ?? (call.url === '/oauth/token'
        ? { body: { access_token: `tok${calls.length}`, token_type: 'Bearer', expires_in: 3600, scope: 'cob.read cob.write' } }
        : { status: 500 });
      res.writeHead(out.status ?? 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out.body ?? {}));
    });
  });
  await new Promise<void>((resolve) => bank.listen(0, '127.0.0.1', resolve));
  Object.assign(https.globalAgent.options, {
    ca: pem.ca,
    port: (bank.address() as AddressInfo).port,
    lookup: (_host: string, options: { all?: boolean }, cb: (...args: unknown[]) => void) =>
      options.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4),
  });
  h = await startFiscalIntegrationHarness();
});

beforeEach(async () => {
  await h.resetAndSeed();
  calls = [];
  reply = () => undefined;
  clientId += 1;
});

after(async () => {
  https.globalAgent.options = originalAgent;
  https.globalAgent.destroy();
  await h.close();
  await new Promise((resolve) => bank.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

async function configure(credentials: Json = {}) {
  const res = await h.request('PUT', `${BASE}/config`, {
    token: SYNTHETIC_TOKENS.adminS1,
    body: {
      activeProvider: 'efi', environment: 'production', enabledMethods: ['pix', 'credit_card', 'boleto'], pixKey: 'loja@teste.com', pixDiscountPercent: 0,
      credentials: { clientId: `cid${clientId}`, clientSecret: 'segredo', certificatePem: pem.cert, privateKeyPem: pem.key, ...credentials },
    },
  });
  assert.equal(res.status, 200, res.text);
}

async function order(id: string, totalBrl = 100) {
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/orders/${id}`).set({
    orderNumber: 'PED-1', customerUid: 'uid_customer_s1', customerName: 'Cliente', paymentMethod: 'pix', paymentStatus: 'pending', status: 'aguardando_pagamento',
    itemsPayload: '[]', subtotalBrl: totalBrl, discountBrl: 0, totalBrl, createdAt: new Date(),
  });
  const res = await h.request('POST', `${PUBLIC}/checkout/intents`, { token: SYNTHETIC_TOKENS.customerS1, body: { orderId: id, method: 'pix', payerDocument: '52998224725' } });
  assert.equal(res.status, 201, res.text);
  return res.json?.intent as Json;
}

const readOrder = async (id: string) => (await h.db.doc(`stores/${SYNTHETIC_STORE_1}/orders/${id}`).get()).data() as Json;
const status = async (intentId: unknown) => (await h.request('GET', `${PUBLIC}/checkout/intents/${String(intentId)}/status`, { token: SYNTHETIC_TOKENS.customerS1 })).json as Json;
const cob = (extra: Json = {}) => ({ status: 'ATIVA', pixCopiaECola: '00020101021226830014BR.GOV.BCB.PIX', valor: { original: '100.00' }, ...extra });

test('EFI-01: cobrança dinâmica com certificado e baixa pela consulta da tela, sem depender do aviso', async () => {
  await configure();
  let paid = false;
  reply = (c) => (c.url.startsWith('/v2/cob/') ? { status: c.method === 'PUT' ? 201 : 200, body: cob(paid ? { status: 'CONCLUIDA', pix: [{ valor: '100.00' }] } : {}) } : undefined);
  const intent = await order('o1');
  assert.deepEqual([intent.mode, (intent.pix as Json).isManual, (intent.pix as Json).qrCodeText], ['transparent', undefined, '00020101021226830014BR.GOV.BCB.PIX']);
  const [auth, put] = calls;
  assert.equal(auth.clientName, 'loja-teste', 'o certificado da loja vai na conexão');
  assert.equal(auth.headers.authorization, `Basic ${Buffer.from(`cid${clientId}:segredo`).toString('base64')}`);
  assert.match(put.url, /^\/v2\/cob\/[a-zA-Z0-9]{26,35}$/);
  assert.deepEqual([put.method, put.headers.authorization], ['PUT', 'Bearer tok1']);
  assert.deepEqual([put.body.valor, put.body.chave, put.body.devedor], [{ original: '100.00' }, 'loja@teste.com', { cpf: '52998224725', nome: 'Cliente Alpha' }]);

  assert.equal((await status(intent.intentId)).status, 'pending');
  const before = calls.length;
  await status(intent.intentId);
  assert.equal(calls.length, before, 'a consulta à Efí tem intervalo mínimo');
  assert.equal(calls.filter((c) => c.url === '/oauth/token').length, 1, 'o token é reaproveitado');

  paid = true;
  const second = await order('o2');
  assert.deepEqual([(await status(second.intentId)).status, (await readOrder('o2')).status], ['paid', 'em_preparo']);
  assert.equal((await readOrder('o1')).paymentStatus, 'pending', 'só o pedido consultado muda');
});

test('EFI-02: aviso de pagamento só dá baixa com o que a Efí confirma', async () => {
  await configure();
  let official: Json = cob();
  reply = (c) => (c.url.startsWith('/v2/cob/') ? { status: c.method === 'PUT' ? 201 : 200, body: c.method === 'PUT' ? cob() : official } : undefined);
  const intent = await order('o3');
  const txid = String(intent.externalChargeId);
  const notify = (body: Json) => h.request('POST', `${WEBHOOK}?ignorar=/pix`, { body });
  const pix = { pix: [{ endToEndId: 'E1', txid, valor: '100.00' }] };

  assert.equal((await notify({ evento: 'teste_webhook' })).status, 200, 'o teste de cadastro responde 200');
  await notify(pix);
  assert.equal((await readOrder('o3')).paymentStatus, 'pending', 'aviso falso não libera pedido');
  official = cob({ status: 'CONCLUIDA', pix: [{ valor: '40.00' }] });
  await notify(pix);
  assert.equal((await readOrder('o3')).paymentStatus, 'pending', 'valor menor não quita');
  official = cob({ status: 'CONCLUIDA', pix: [{ valor: '100.00' }] });
  await notify(pix);
  assert.equal((await readOrder('o3')).paymentStatus, 'paid');
  assert.equal((await notify(pix)).json?.duplicate, true);
  official = cob({ status: 'CONCLUIDA', pix: [{ valor: '100.00', devolucoes: [{ valor: '30.00', status: 'DEVOLVIDO' }] }] });
  await notify(pix);
  assert.equal((await readOrder('o3')).paymentStatus, 'paid', 'devolução parcial mantém o pedido pago');
  official = cob({ status: 'CONCLUIDA', pix: [{ valor: '100.00', devolucoes: [{ valor: '30.00', status: 'DEVOLVIDO' }, { valor: '70.00', status: 'DEVOLVIDO' }] }] });
  await notify(pix);
  assert.equal((await readOrder('o3')).paymentStatus, 'refunded');
});

test('EFI-03: sem credencial, com certificado ilegível ou com a Efí fora, a venda sai no Pix da chave da loja', async () => {
  for (const [id, credentials, answer] of [
    ['o4', { clientSecret: '' }, undefined],
    ['o5', { certificatePem: 'não é um certificado' }, undefined],
    ['o6', {}, { status: 503 }],
  ] as const) {
    await h.resetAndSeed();
    clientId += 1;
    reply = () => answer;
    await configure(credentials);
    const intent = await order(id);
    assert.deepEqual([intent.mode, (intent.pix as Json).isManual], ['manual', true], id);
  }
});

test('EFI-04: token recusado é renovado uma vez e o teste de conexão aponta permissão que falta', async () => {
  await configure();
  reply = (c) => (c.url.startsWith('/v2/cob/') ? (c.headers.authorization === 'Bearer tok1' ? { status: 401 } : { status: 201, body: cob() }) : undefined);
  assert.equal((await order('o7')).mode, 'transparent');
  assert.equal(calls.filter((c) => c.url === '/oauth/token').length, 2);

  const probe = async () => (await h.request('POST', `${BASE}/test-connection`, { token: SYNTHETIC_TOKENS.adminS1 })).json as Json;
  assert.equal((await probe()).ok, true);
  reply = () => ({ body: { access_token: 'x', expires_in: 3600, scope: 'cob.read' } });
  const missing = await probe();
  assert.equal(missing.ok, false);
  assert.match(String(missing.message), /cob\.write/);
  reply = () => ({ status: 401 });
  assert.equal((await probe()).ok, false);
});

test('EFI-05: cadastro do aviso não troca o endereço de outro sistema sem confirmação', async () => {
  await configure();
  let current: string | null = 'https://outro-sistema.test/pix';
  reply = (c) => {
    if (!c.url.startsWith('/v2/webhook/')) return undefined;
    if (c.method === 'PUT') current = String(c.body.webhookUrl);
    return current ? { body: { webhookUrl: current } } : { status: 404, body: { nome: 'webhook_nao_encontrado' } };
  };
  const register = (replace: boolean, token: string = SYNTHETIC_TOKENS.adminS1) => h.request('POST', `${BASE}/webhook`, { token, body: { replace } });
  assert.equal((await register(false, SYNTHETIC_TOKENS.customerS1)).status, 403);
  const conflict = await register(false);
  assert.deepEqual([conflict.json?.status, conflict.json?.currentUrl], ['conflict', 'https://outro-sistema.test/pix']);
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 0);
  assert.equal((await register(true)).json?.status, 'registered');
  const put = calls.filter((c) => c.method === 'PUT').pop();
  assert.deepEqual([put?.url, put?.headers['x-skip-mtls-checking']], ['/v2/webhook/loja%40teste.com', 'true']);
  assert.ok(String(put?.body.webhookUrl).endsWith(`${WEBHOOK}?ignorar=`));
  await register(false);
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 1, 'endereço já cadastrado não é regravado');
});

test('EFI-06: consulta que cruza com um estorno mostra a cobrança estornada, não paga', async () => {
  await configure();
  reply = (c) => (c.url.startsWith('/v2/cob/') ? { status: 201, body: cob() } : undefined);
  const intentId = String((await order('o6')).intentId);
  reply = (c) => {
    if (!c.url.startsWith('/v2/cob/')) return undefined;
    // O estorno é gravado enquanto a consulta ainda traz a resposta antiga.
    h.db.writeDoc(`stores/${SYNTHETIC_STORE_1}/paymentIntents/${intentId}`, 'set', { status: 'refunded' }, true);
    h.db.writeDoc(`stores/${SYNTHETIC_STORE_1}/orders/o6`, 'set', { paymentStatus: 'refunded' }, true);
    return { body: cob({ status: 'CONCLUIDA', pix: [{ valor: '100.00' }] }) };
  };
  assert.equal((await status(intentId)).status, 'refunded');
  assert.equal((await readOrder('o6')).paymentStatus, 'refunded');
});

test('EFI-07: um Pix pago não quita outro pedido, mesmo com o aviso apontando para ele', async () => {
  await configure();
  reply = (c) => (c.url.startsWith('/v2/cob/') ? { status: 201, body: cob() } : undefined);
  const paid = await order('o7');
  const open = await order('o8');
  reply = (c) => (c.url === `/v2/cob/${String(paid.externalChargeId)}` ? { body: cob({ status: 'CONCLUIDA', pix: [{ valor: '100.00' }] }) } : { body: cob() });
  const forged = { txid: paid.externalChargeId, data: { intentId: open.intentId } };
  assert.equal((await h.request('POST', WEBHOOK, { body: forged })).status, 200);
  assert.equal((await readOrder('o8')).paymentStatus, 'pending', 'o endereço do aviso é público: quem envia não escolhe o pedido');
  assert.equal((await readOrder('o7')).paymentStatus, 'paid', 'vale o pedido da cobrança que a Efí confirmou');
});

test('EFI-08: antes de cancelar por falta de pagamento, o sistema pergunta ao banco', async () => {
  await configure();
  const HOUR = 3_600_000;
  const makeOld = (id: string, hours: number) => h.db.doc(`stores/${SYNTHETIC_STORE_1}/orders/${id}`).update({ createdAt: new Date(Date.now() - hours * HOUR) });
  const txidOf: Record<string, string> = {};
  let isBankDown = false;
  reply = (c) => {
    if (!c.url.startsWith('/v2/cob/')) return undefined;
    if (c.method === 'PUT') return { status: 201, body: cob() };
    if (isBankDown) return { status: 503 };
    return { body: cob(c.url.endsWith(txidOf.pago) ? { status: 'CONCLUIDA', pix: [{ valor: '100.00' }] } : {}) };
  };
  for (const id of ['pago', 'aberto', 'sem_resposta']) txidOf[id] = String((await order(id)).externalChargeId);

  await makeOld('pago', 49);
  await makeOld('aberto', 49);
  assert.deepEqual(await cancelUnpaidOrders('teste'), { canceled: 1 });
  const paid = await readOrder('pago');
  assert.deepEqual([paid.status, paid.paymentStatus], ['em_preparo', 'paid'], 'o aviso perdido não derruba o pedido pago');
  const open = await readOrder('aberto');
  assert.deepEqual([open.status, open.mpQrCode], ['cancelado', ''], 'o QR Code some do pedido cancelado');

  isBankDown = true;
  await makeOld('sem_resposta', 71);
  assert.deepEqual(await cancelUnpaidOrders('teste'), { canceled: 0 }, 'sem resposta do banco, espera');
  await makeOld('sem_resposta', 73);
  assert.deepEqual(await cancelUnpaidOrders('teste'), { canceled: 1 }, 'mas não espera para sempre');
});
