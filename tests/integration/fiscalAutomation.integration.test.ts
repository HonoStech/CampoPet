/**
 * Emissão automática com ciência do proprietário, fila de notas, município da loja e nota de serviço (NFS-e).
 */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach, type TestContext } from 'node:test';
import type { FiscalAutomationTerm, FiscalJobView, ServiceInvoice } from '../../src/types/domain.ts';
import {
  buildSupplierNfeXml,
  makeValidAccessKey,
  startFiscalIntegrationHarness,
  SYNTHETIC_ADDRESS,
  SYNTHETIC_ORG_1,
  SYNTHETIC_STORE_1,
  SYNTHETIC_STORE_1_CNPJ,
  SYNTHETIC_TOKENS,
  type FiscalIntegrationHarness,
} from './harness.ts';
import { authorizationReply, connectionLost, readXmlBlock, readXmlTag, type GovService } from '../support/fakeGov.ts';

type Json = Record<string, unknown>;
type Role = keyof typeof SYNTHETIC_TOKENS;

let h: FiscalIntegrationHarness;
let fiscalQueue: typeof import('../../server/fiscalQueue.ts');
let startServerClock: typeof import('../../server/serverClock.ts').startServerClock;
const S = `stores/${SYNTHETIC_STORE_1}`;
const API = `/api/${S}/fiscal`;
const REGISTER = 'reg_auto_01';
const VALID_CPF = '52998224725';
const BELO_HORIZONTE = { ...SYNTHETIC_ADDRESS, codigoMunicipio: '3106200', cidade: 'Belo Horizonte', uf: 'MG', cep: '30110000' };
let seq = 0;

before(async () => {
  h = await startFiscalIntegrationHarness();
  fiscalQueue = await import('../../server/fiscalQueue.ts');
  ({ startServerClock } = await import('../../server/serverClock.ts'));
});
after(() => h.close());

async function seedStore() {
  await h.resetAndSeed();
  await h.db.doc(`${S}/registerSessions/${REGISTER}`).set({
    id: REGISTER, organizationId: SYNTHETIC_ORG_1, storeId: SYNTHETIC_STORE_1, registerName: 'Caixa', operatorUid: 'uid_cashier_s1',
    operatorName: 'Caixa Alpha', status: 'open', openingFloatBrl: 50, expectedCashBrl: 50, totalSalesBrl: 0, salesCount: 0, movements: [],
    openedAt: new Date().toISOString(),
  });
  await h.db.doc(`${S}/products/prod_a`).set({ name: 'Ração Teste', ncm: '23091000', cfop: '5102', csosn: '102', active: true, restrictionType: 'livre' });
  await h.db.doc(`${S}/productVariants/item_a`).set({
    productId: 'prod_a', productName: 'Ração Teste', label: '15kg', salePrice: 100, stockQty: 50, reservedQty: 0, isBulk: false, active: true,
  });
}
beforeEach(seedStore);

const call = (method: string, path: string, body?: Json, role: Role = 'adminS1') => h.request(method, path, { token: SYNTHETIC_TOKENS[role], body });
const read = (path: string) => h.db.dumpDoc(`${S}/${path}`) as Json;
const setFiscal = (data: Json) => h.db.doc(`${S}/settings/fiscal`).set(data, { merge: true });
const listJobs = async () => (await call('GET', `${API}/jobs`)).json?.jobs as FiscalJobView[];
const records = (collection: string) => h.db.listEntries(`${S}/${collection}`, false).map((e) => e.data as Json);
/** Passagem do relógio do servidor pela fila. */
const runQueue = () => fiscalQueue.runDueFiscalJobs('corr_teste', { limit: 10 });
const goOnline = () => {
  h.gov.handler = null;
};
function goOffline(services: GovService[], sent = false) {
  h.gov.handler = (request, answer) => {
    if (services.includes(request.service)) throw connectionLost(sent);
    return answer();
  };
}
/** Avança o relógio do servidor; a fila espera entre uma tentativa e outra. */
function skipTime(t: TestContext, minutes: number) {
  const now = Date.now() + minutes * 60_000;
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date'], now });
}

async function waitFor(isDone: () => boolean) {
  const deadline = performance.now() + 5_000;
  while (!isDone()) {
    assert.ok(performance.now() < deadline, 'não aconteceu em 5 segundos');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const ALL_TRIGGERS = { counter: true, delivery: true, pickup: true };
async function readTerm(kind: 'issue' | 'inbound', triggers: Json = ALL_TRIGGERS) {
  const res = await call('POST', `${API}/automation/${kind}/term`, { triggers });
  assert.equal(res.status, 200, res.text);
  return res.json?.term as FiscalAutomationTerm;
}
const accept = (term: FiscalAutomationTerm, body: Json = {}, role: Role = 'adminS1') =>
  call('PUT', `${API}/automation/${term.kind}`, {
    enabled: true, triggers: ALL_TRIGGERS, termHash: term.hash, confirmations: term.confirmations.map(() => true), declaredName: 'Maria da Silva', ...body,
  }, role);
async function turnOn(kind: 'issue' | 'inbound', triggers: Json = ALL_TRIGGERS) {
  const res = await accept(await readTerm(kind, triggers), { triggers });
  assert.equal(res.status, 200, res.text);
}

const sell = (body: Json = {}) =>
  call('POST', '/api/pdv/sync-sale', {
    storeId: SYNTHETIC_STORE_1, registerSessionId: REGISTER, clientTransactionId: `chave-auto-${String(++seq).padStart(6, '0')}`,
    paymentMethod: 'dinheiro', items: [{ variantId: 'item_a', qty: 1 }], ...body,
  }, 'cashierS1');
const orderId = (res: { json: Json | null }) => String((res.json?.order as Json).id);
async function createOrder(body: Json = {}) {
  const res = await call('POST', '/api/orders', {
    storeId: SYNTHETIC_STORE_1, items: [{ variantId: 'item_a', qty: 1 }], fulfillmentType: 'retirada', paymentMethod: 'cartao',
    idempotencyKey: `chave-auto-${String(++seq).padStart(6, '0')}`, ...body,
  }, 'customerS1');
  assert.equal(res.status, 201, res.text);
  return orderId(res);
}
const setStatus = async (id: string, nextStatus: string) => {
  const res = await call('POST', `/api/orders/${id}/status`, { storeId: SYNTHETIC_STORE_1, nextStatus });
  assert.equal(res.status, 200, res.text);
  return res.json as Json;
};

// ----------------------------------------------------------------------------
// Ciência do proprietário
// ----------------------------------------------------------------------------

test('AUT-01: toda loja começa no manual, e a venda sem pedido de nota não emite nada', async () => {
  const config = (await call('GET', `${API}/config`)).json?.config as { automation: { issue: Json; inbound: Json } };
  assert.deepEqual([config.automation.issue.enabled, config.automation.inbound.enabled], [false, false]);
  const sale = await sell();
  assert.equal(sale.status, 201, sale.text);
  assert.equal(sale.json?.fiscalDoc, null);
  assert.deepEqual([h.gov.calls.length, (await listJobs()).length], [0, 0]);
});

test('AUT-02: ligar exige o proprietário, o texto lido, todas as confirmações e o nome completo', async () => {
  const term = await readTerm('issue');
  assert.match(term.text, /11\.222\.333\/0001-81/);
  assert.match(term.text, /Ribeirão Preto/);
  assert.match(term.text, /HOMOLOGAÇÃO/);

  const refused: Array<[string, number, Json, Role?]> = [
    ['FISCAL_CONSENT_OWNER_ONLY', 403, {}, 'managerS1'],
    ['FISCAL_CONSENT_TERM_CHANGED', 409, { termHash: 'outro' }],
    ['FISCAL_CONSENT_TERM_CHANGED', 409, { triggers: { ...ALL_TRIGGERS, delivery: false } }],
    ['FISCAL_CONSENT_NO_TRIGGER', 422, { triggers: { counter: false, delivery: false, pickup: false } }],
    ['FISCAL_CONSENT_REQUIRED', 422, { confirmations: [true, false] }],
    ['FISCAL_CONSENT_REQUIRED', 422, { confirmations: undefined }],
    ['FISCAL_CONSENT_NAME_REQUIRED', 422, { declaredName: 'Maria' }],
  ];
  for (const [code, status, body, role] of refused) {
    const res = await accept(term, body, role);
    assert.deepEqual([res.status, res.json?.error], [status, code], res.text);
  }
  assert.equal((await accept(term, {}, 'cashierS1')).status, 403);
  assert.equal((await accept(term, {}, 'adminS2')).status, 403, 'proprietário de outra loja');
  assert.equal(records('fiscalAutomationConsents').length, 0);
  assert.equal((read('settings/fiscal').automation as Json | undefined)?.issue, undefined);

  // Sem certificado a rotina não liga: toda nota falharia.
  await h.db.doc(`${S}/private_secrets/fiscalCertificate`).delete();
  assert.equal((await accept(term)).json?.error, 'FISCAL_CERTIFICATE_MISSING');
});

test('AUT-03: o aceite guarda quem, quando, de onde e o texto exato; desligar cria outro registro', async () => {
  const term = await readTerm('issue');
  assert.equal((await accept(term)).status, 200);
  const [granted] = records('fiscalAutomationConsents');
  assert.deepEqual(
    [granted.action, granted.uid, granted.role, granted.declaredName, granted.termText, granted.termHash, granted.cnpj, granted.cityCode, granted.environment],
    ['granted', 'uid_admin_s1', 'admin', 'Maria da Silva', term.text, term.hash, SYNTHETIC_STORE_1_CNPJ, '3543402', 'homologacao'],
  );
  assert.ok(granted.ip && granted.acceptedAt && granted.email);

  const off = await call('PUT', `${API}/automation/issue`, { enabled: false }, 'managerS1');
  assert.equal(off.status, 200, off.text);
  const actions = records('fiscalAutomationConsents').map((r) => r.action);
  assert.deepEqual(actions.sort(), ['granted', 'revoked']);
  assert.ok(records('auditLogs').some((a) => a.action === 'fiscal.automation.issue.off'));
  await sell();
  assert.equal(h.gov.calls.length, 0);
});

test('AUT-04: trocar CNPJ, município ou ambiente suspende o automático até um novo aceite', async () => {
  const before = h.db.dumpDoc(`${S}/settings/fiscal`) as Json;
  const changes: Array<[string, () => unknown]> = [
    ['município', () => setFiscal({ cityCode: '3550308' })],
    ['ambiente', () => setFiscal({ environment: 'producao' })],
    ['CNPJ', () => h.db.doc(S).update({ cnpj: '45997418000153' })],
  ];
  for (const [label, change] of changes) {
    await h.db.doc(`${S}/settings/fiscal`).set(before);
    await turnOn('issue');
    await change();
    const config = (await call('GET', `${API}/config`)).json?.config as { automation: { issue: Json } };
    assert.equal(config.automation.issue.enabled, false, label);
    assert.match(String(config.automation.issue.suspendedReason), /aceite de novo/);
    await sell();
    assert.equal(h.gov.calls.length, 0, label);
  }
});

// ----------------------------------------------------------------------------
// Emissão automática
// ----------------------------------------------------------------------------

test('AUT-05: venda no caixa emite sozinha, com o CPF digitado, e liga a nota ao pedido', async () => {
  await turnOn('issue');
  const sale = await sell({ customerDocument: VALID_CPF });
  assert.equal(sale.status, 201, sale.text);
  const doc = sale.json?.fiscalDoc as Json;
  assert.deepEqual([doc.status, doc.model], ['authorized', '65'], sale.text);
  assert.equal(readXmlTag(readXmlBlock(h.gov.lastNote, 'dest'), 'CPF'), VALID_CPF);
  const order = read(`orders/${orderId(sale)}`);
  assert.deepEqual([order.fiscalDocId, order.fiscalDocStatus], [doc.id, 'authorized']);
  assert.equal((await listJobs()).length, 0);
});

test('AUT-06: pedido para entrega emite ao sair, e não no pagamento; retirada emite ao ser entregue', async () => {
  await turnOn('issue');
  const delivery = await createOrder({
    fulfillmentType: 'entrega', deliveryAddress: 'Rua das Acácias, 45', customerDocument: VALID_CPF, deliveryFiscalAddress: SYNTHETIC_ADDRESS,
  });
  await h.db.doc(`${S}/orders/${delivery}`).update({ status: 'em_preparo', paymentStatus: 'paid' });
  assert.equal(h.gov.count('autorizacao'), 0);
  const left = await setStatus(delivery, 'saiu_entrega');
  assert.match(String(left.fiscalMessage), /NFC-e nº 1 autorizada/);
  assert.deepEqual([readXmlTag(h.gov.lastNote, 'indPres'), readXmlTag(h.gov.lastNote, 'modFrete')], ['4', '3'], 'NFC-e com entrega em domicílio');
  assert.equal(readXmlTag(readXmlBlock(h.gov.lastNote, 'dest'), 'xLgr'), 'Rua das Acacias', 'a NFC-e vai sem acentos');
  await setStatus(delivery, 'entregue');
  assert.equal(h.gov.count('autorizacao'), 1, 'a entrega não repete a nota');

  const pickup = await createOrder();
  await h.db.doc(`${S}/orders/${pickup}`).update({ status: 'pronto_retirada' });
  await setStatus(pickup, 'entregue');
  assert.equal(h.gov.count('autorizacao'), 2);
  assert.equal(read(`orders/${pickup}`).fiscalDocStatus, 'authorized');
});

test('AUT-07: entrega em outro estado sai em NF-e, com alíquota interestadual e CFOP 6', async () => {
  await turnOn('issue');
  const id = await createOrder({
    fulfillmentType: 'entrega', deliveryAddress: 'Rua Minas, 10', customerDocument: VALID_CPF,
    deliveryFiscalAddress: BELO_HORIZONTE,
  });
  await h.db.doc(`${S}/orders/${id}`).update({ status: 'em_preparo' });
  await setStatus(id, 'saiu_entrega');
  const cfop = readXmlTag(h.gov.lastNote, 'CFOP');
  assert.deepEqual([readXmlTag(h.gov.lastNote, 'mod'), readXmlTag(h.gov.lastNote, 'idDest'), cfop[0]], ['55', '2', '6']);

  // No regime regular a mesma venda deve o DIFAL, que o sistema não calcula: a nota não sai errada, vira pendência.
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  await h.db.doc(`${S}/products/prod_a`).update({ icmsPercent: 18, ibsPercent: 0.1, cbsPercent: 0.9, ibsCbsClass: '000001' });
  const other = await createOrder({
    fulfillmentType: 'entrega', deliveryAddress: 'Rua Minas, 10', customerDocument: VALID_CPF, deliveryFiscalAddress: BELO_HORIZONTE,
  });
  await h.db.doc(`${S}/orders/${other}`).update({ status: 'em_preparo' });
  assert.match(String((await setStatus(other, 'saiu_entrega')).fiscalMessage), /DIFAL/);
  assert.equal((await listJobs())[0].lastErrorCode, 'FISCAL_DIFAL_NOT_SUPPORTED');
});

test('AUT-09: quem decide é a configuração da loja, não o que o navegador mandou', async () => {
  await turnOn('issue');
  const sale = await sell({ issueFiscalDoc: 'none' });
  assert.equal((sale.json?.fiscalDoc as Json | null)?.status, 'authorized', sale.text);
});

test('AUT-10: SEFAZ lenta não prende o caixa: a venda responde e a nota chega depois', async (t) => {
  await turnOn('issue');
  let arrived = () => {};
  const sent = new Promise<void>((resolve) => (arrived = resolve));
  let release = () => {};
  const slow = new Promise<void>((resolve) => (release = resolve));
  h.gov.onAuthorization(async (_request, answer) => {
    arrived();
    await slow;
    return answer();
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const selling = sell();
  await sent;
  t.mock.timers.tick(12_000);
  const sale = await selling;
  t.mock.timers.reset();
  assert.deepEqual([sale.status, sale.json?.fiscalPending], [201, true], sale.text);

  release();
  for (let i = 0; i < 50 && read(`orders/${orderId(sale)}`).fiscalDocStatus !== 'authorized'; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(read(`orders/${orderId(sale)}`).fiscalDocStatus, 'authorized');
  assert.deepEqual([h.gov.count('autorizacao'), (await listJobs()).length], [1, 0]);
});

test('AUT-11: a equipe da plataforma não pode aceitar o termo no lugar do proprietário', async () => {
  await h.db.doc('users/uid_admin_s2').set({ role: 'super_admin' }, { merge: true });
  const term = await readTerm('issue');
  assert.equal((await accept(term, {}, 'adminS2')).status, 403);
  assert.equal(records('fiscalAutomationConsents').length, 0);
});

test('PED-01: pedido antigo sem CPF e endereço é emitido com o que o operador completou', async () => {
  const id = await createOrder();
  await h.db.doc(`${S}/orders/${id}`).update({ fulfillmentType: 'entrega', deliveryAddress: 'Rua das Acácias, 45' });
  const issue = (recipient: Json = {}) =>
    call('POST', '/api/fiscal/issue', { storeId: SYNTHETIC_STORE_1, model: '65', orderOrSaleId: id, customerName: 'Ana', paymentMethod: 'cartao', ...recipient });
  assert.equal((await issue()).status, 422);
  assert.equal(h.gov.calls.length, 0);
  const res = await issue({ customerDocument: VALID_CPF, customerAddress: SYNTHETIC_ADDRESS });
  assert.equal((res.json?.document as Json).status, 'authorized', res.text);
  const recipient = readXmlBlock(h.gov.lastNote, 'dest');
  assert.deepEqual([readXmlTag(recipient, 'CPF'), readXmlTag(recipient, 'cMun'), readXmlTag(h.gov.lastNote, 'indPres')], [VALID_CPF, '3543402', '4']);
});

test('AUT-08: só os momentos escolhidos pelo proprietário emitem', async () => {
  const triggers = { counter: false, delivery: false, pickup: true };
  await turnOn('issue', triggers);
  const sale = await sell();
  assert.equal(sale.json?.fiscalDoc, null, sale.text);
  assert.equal(h.gov.calls.length, 0);
  const pickup = await createOrder();
  await h.db.doc(`${S}/orders/${pickup}`).update({ status: 'pronto_retirada' });
  await setStatus(pickup, 'entregue');
  assert.equal(h.gov.count('autorizacao'), 1);
});

// ----------------------------------------------------------------------------
// Fila de pendências
// ----------------------------------------------------------------------------

test('FIL-01: SEFAZ sem responder não perde a venda; a nota sai na nova tentativa, uma só', async (t) => {
  await turnOn('issue');
  goOffline(['autorizacao', 'consulta'], true);
  const sale = await sell();
  assert.equal(sale.status, 201, sale.text);
  assert.equal(sale.json?.fiscalPending, true, sale.text);
  const [job] = await listJobs();
  assert.deepEqual([job.orderId, job.status, job.trigger], [orderId(sale), 'waiting', 'counter']);

  goOnline();
  await runQueue();
  assert.equal(h.gov.count('autorizacao'), 1, 'antes da hora, a fila não insiste');
  skipTime(t, 2);
  assert.deepEqual(await runQueue(), { processed: 1, authorized: 1 });
  assert.equal((await listJobs()).length, 0);
  assert.equal(read(`orders/${orderId(sale)}`).fiscalDocStatus, 'authorized');
  assert.equal(h.gov.notes.size, 1);
});

test('FIL-02: nota rejeitada espera correção; corrigido o cadastro, a loja reenvia da lista', async (t) => {
  await turnOn('issue');
  h.gov.onAuthorization((request) => authorizationReply('778', 'Rejeicao: Informado NCM inexistente', request.accessKey));
  const sale = await sell();
  assert.equal((sale.json?.fiscalDoc as Json).status, 'rejected', sale.text);
  const [job] = await listJobs();
  assert.deepEqual([job.status, job.nextAttemptAt, job.lastErrorCode], ['needs_action', '', '778']);
  skipTime(t, 600);
  await call('POST', `${API}/jobs/run`, {});
  assert.equal(h.gov.count('autorizacao'), 1, 'rejeição não é repetida sozinha');

  goOnline();
  await h.db.doc(`${S}/products/prod_a`).update({ ncm: '23099090' });
  const resent = await call('POST', `${API}/jobs/run`, { jobId: job.id });
  const result = resent.json?.result as { document: Json };
  assert.deepEqual([result.document.status, result.document.number], ['authorized', 1], resent.text);
  assert.match(h.gov.lastNote, /<NCM>23099090</, 'usa o cadastro corrigido');
  assert.equal((await listJobs()).length, 0);
});

test('FIL-03: produto sem NCM vira pendência com o motivo, e a venda continua valendo', async () => {
  await turnOn('issue');
  await h.db.doc(`${S}/products/prod_a`).update({ ncm: '' });
  const sale = await sell();
  assert.equal(sale.status, 201, sale.text);
  const [job] = await listJobs();
  assert.equal(job.status, 'needs_action');
  assert.match(job.lastError, /NCM/);
  assert.equal(h.gov.calls.length, 0);
});

test('FIL-04: servidor que cai entre a venda e a nota: outro processo termina, sem duplicar', async (t) => {
  await turnOn('issue');
  h.gov.onAuthorization((_request, answer) => {
    answer();
    throw new Error('processo encerrado');
  });
  const sale = await sell();
  assert.equal(sale.status, 201, sale.text);
  const path = `fiscalJobs/${(await listJobs())[0].id}`;
  // Como ficaria no banco: a tarefa marcada em andamento por quem não existe mais.
  await h.db.doc(path).set({ status: 'running', nextAttemptAtMs: Date.now() + 3 * 60_000 }, { merge: true });
  goOnline();
  await call('POST', `${API}/jobs/run`, {});
  assert.equal((await listJobs()).length, 1, 'enquanto o prazo do outro não vence, ninguém mexe');
  skipTime(t, 10);
  const run = await call('POST', `${API}/jobs/run`, {});
  assert.equal(run.json?.authorized, 1, run.text);
  assert.deepEqual([h.gov.count('autorizacao'), h.gov.notes.size], [1, 1]);
});

test('FIL-05: duas telas processando a fila juntas emitem uma nota só', async (t) => {
  await turnOn('issue');
  goOffline(['autorizacao', 'consulta', 'status']);
  await setFiscal({ emissionPaused: true });
  await sell();
  await setFiscal({ emissionPaused: false });
  goOnline();
  skipTime(t, 5);
  await Promise.all(Array.from({ length: 5 }, () => call('POST', `${API}/jobs/run`, {})));
  assert.deepEqual([h.gov.count('autorizacao'), h.gov.notes.size, (await listJobs()).length], [1, 1, 0]);
});

test('FIL-06: cancelar o pedido dispensa a nota que não saiu e avisa quando a nota já vale', async () => {
  await turnOn('issue');
  await h.db.doc(`${S}/products/prod_a`).update({ ncm: '' });
  const pending = await createOrder();
  await h.db.doc(`${S}/orders/${pending}`).update({ status: 'pronto_retirada' });
  await setStatus(pending, 'entregue');
  assert.equal((await listJobs()).length, 1);
  await h.db.doc(`${S}/orders/${pending}`).update({ status: 'em_preparo' });
  await setStatus(pending, 'cancelado');
  assert.equal((await listJobs()).length, 0);

  await h.db.doc(`${S}/products/prod_a`).update({ ncm: '23091000' });
  const sold = await createOrder({ fulfillmentType: 'entrega', deliveryAddress: 'Rua A, 1', customerDocument: VALID_CPF, deliveryFiscalAddress: SYNTHETIC_ADDRESS });
  await h.db.doc(`${S}/orders/${sold}`).update({ status: 'em_preparo' });
  await setStatus(sold, 'saiu_entrega');
  await h.db.doc(`${S}/orders/${sold}`).update({ status: 'em_preparo' });
  const canceled = await setStatus(sold, 'cancelado');
  assert.match(String(canceled.fiscalMessage), /continua valendo/);
  const [warning] = await listJobs();
  assert.deepEqual([warning.kind, warning.status], ['cancel_note', 'needs_action']);

  // Cancelada a nota na SEFAZ, o aviso some.
  const res = await call('POST', `${API}/documents/${warning.fiscalDocId}/cancel`, { reason: 'Pedido cancelado pelo cliente' });
  assert.equal(res.status, 200, res.text);
  assert.equal((await listJobs()).length, 0);
  assert.equal(read(`orders/${sold}`).fiscalDocStatus, 'canceled');
});

test('FIL-07: desligar o automático para a fila; a nota pendente só sai se a loja pedir', async (t) => {
  await turnOn('issue');
  await setFiscal({ emissionPaused: true });
  await sell();
  await setFiscal({ emissionPaused: false });
  await call('PUT', `${API}/automation/issue`, { enabled: false });
  skipTime(t, 5);
  await runQueue();
  assert.equal(h.gov.calls.length, 0);
  const [job] = await listJobs();
  assert.deepEqual([job.status, job.lastErrorCode], ['needs_action', 'FISCAL_AUTOMATION_OFF']);
  await call('POST', `${API}/jobs/run`, {});
  assert.equal(h.gov.count('autorizacao'), 1, 'a loja pediu na tela');
});

test('FIL-10: o servidor reenvia as pendentes sozinho, sem ninguém com o sistema aberto', async (t) => {
  await turnOn('issue');
  goOffline(['autorizacao', 'consulta'], true);
  const sale = await sell();
  goOnline();
  skipTime(t, 2);
  const clocks = startServerClock(20);
  t.after(() => clocks.forEach((clock) => clearInterval(clock)));
  await waitFor(() => read(`orders/${orderId(sale)}`).fiscalDocStatus === 'authorized');
  assert.deepEqual([h.gov.notes.size, (await listJobs()).length], [1, 0]);
});

test('FIL-11: "Enviar as pendentes" envia todas, inclusive as que pararam pela cota do plano', async () => {
  await turnOn('issue');
  const usage = h.db.doc(`organizations/${SYNTHETIC_ORG_1}/usageMeters/current`);
  await usage.set({ fiscalDocumentsCount: 1_000_000 }, { merge: true });
  for (let i = 0; i < 5; i += 1) await sell();
  assert.ok((await listJobs()).every((j) => j.status === 'needs_action'));
  await usage.set({ fiscalDocumentsCount: 0 }, { merge: true });
  const run = await call('POST', `${API}/jobs/run`, {}, 'cashierS1');
  assert.deepEqual([run.json?.processed, run.json?.authorized, run.json?.remaining], [5, 5, 0], run.text);
  assert.deepEqual([h.gov.notes.size, (await listJobs()).length], [5, 0]);
});

test('FIL-12: o aviso do sistema conta as notas paradas e diz quando o automático foi suspenso', async () => {
  const alerts = async (role: Role = 'cashierS1') => (await call('GET', `${API}/alerts`, undefined, role)).json?.alerts;
  assert.deepEqual(await alerts(), { needsAction: 0, waiting: 0, automationSuspended: '', emissionPaused: false });
  await turnOn('issue');
  await h.db.doc(`${S}/products/prod_a`).update({ ncm: '' });
  await sell();
  assert.deepEqual(await alerts(), { needsAction: 1, waiting: 0, automationSuspended: '', emissionPaused: false });
  const saved = await call('PUT', `${API}/config`, { cityCode: '3170206' });
  assert.equal(saved.status, 200, saved.text);
  assert.match(String((await alerts() as Json).automationSuspended), /município .* mudou/);
  assert.equal((await call('GET', `${API}/alerts`, undefined, 'adminS2')).status, 403);
});

for (const mode of ['automática', 'manual']) {
  test(`AMB-01: venda feita em teste não vira nota de produção sozinha (loja ${mode})`, async (t) => {
    if (mode === 'automática') await turnOn('issue');
    // Uma venda sem resposta da SEFAZ e outra que nem saiu.
    goOffline(['autorizacao', 'consulta'], true);
    const [first] = [await sell({ issueFiscalDoc: '65' }), await setFiscal({ emissionPaused: true }), await sell({ issueFiscalDoc: '65' })];
    await setFiscal({ emissionPaused: false });
    goOnline();
    const saved = await call('PUT', `${API}/config`, { environment: 'producao' });
    assert.equal(saved.status, 200, saved.text);
    skipTime(t, 5);
    const production = () => h.gov.calls.filter((c) => c.service === 'autorizacao' && readXmlTag(c.xml, 'tpAmb') === '1').length;
    await runQueue();
    await call('GET', `${API}/alerts`);
    const run = await call('POST', `${API}/jobs/run`, {}, 'cashierS1');
    assert.deepEqual([production(), run.json?.processed], [0, 0], 'nem o relógio nem o botão de todas emitem');
    const jobs = await listJobs();
    assert.deepEqual(jobs.map((j) => [j.status, j.lastErrorCode]), [['needs_action', 'FISCAL_JOB_SCOPE_CHANGED'], ['needs_action', 'FISCAL_JOB_SCOPE_CHANGED']]);
    assert.match(jobs[0].lastError, /tire da lista.*valor fiscal/);

    // Escolhida uma a uma, a nota sai: pode ter sido uma venda de verdade.
    const job = jobs.find((j) => j.orderId === orderId(first));
    await call('POST', `${API}/jobs/run`, { jobId: job?.id });
    assert.equal(production(), 0, 'sem confirmar o destino, o pedido só repete o aviso');
    await call('POST', `${API}/jobs/run`, { jobId: job?.id, confirmedScope: job?.askedScope });
    assert.deepEqual([production(), read(`orders/${orderId(first)}`).fiscalDocStatus], [1, 'authorized']);
  });
}

test('AMB-02: nota pendente não troca de estado junto com a loja', async (t) => {
  goOffline(['autorizacao', 'consulta'], true);
  await sell({ issueFiscalDoc: '65' });
  goOnline();
  const sent = h.gov.count('autorizacao');
  await call('PUT', `${API}/config`, { cityCode: '3170206' });
  skipTime(t, 5);
  // Mesmo pedida na tela, a primeira tentativa só explica o que mudou.
  await call('POST', `${API}/jobs/run`, { jobId: (await listJobs())[0].id });
  assert.deepEqual([h.gov.count('autorizacao'), (await listJobs())[0].lastErrorCode], [sent, 'FISCAL_JOB_SCOPE_CHANGED']);
  // Quem leu o aviso de homologação não aceitou emitir em produção.
  const asked = (await listJobs())[0];
  await call('PUT', `${API}/config`, { environment: 'producao' });
  await call('POST', `${API}/jobs/run`, { jobId: asked.id, confirmedScope: asked.askedScope });
  assert.equal(h.gov.count('autorizacao'), sent);
  const inProduction = (await listJobs())[0];
  assert.match(inProduction.lastError, /em produção, com valor fiscal, por Uberlândia/);
  // Outro município no mesmo ambiente também pede nova confirmação.
  await call('PUT', `${API}/config`, { cityCode: '3106200' });
  await call('POST', `${API}/jobs/run`, { jobId: asked.id, confirmedScope: inProduction.askedScope });
  assert.equal(h.gov.count('autorizacao'), sent);
  assert.match((await listJobs())[0].lastError, /por Belo Horizonte/);
  await call('PUT', `${API}/config`, { environment: 'homologacao' });
  // De volta ao município da venda, a pendência volta a andar.
  await call('PUT', `${API}/config`, { cityCode: '3543402' });
  assert.equal((await call('POST', `${API}/jobs/run`, {})).json?.authorized, 1);
});

test('DUP-04: envio perdido seguido de recusa segura a troca de modelo só enquanto há risco de nota dupla', async (t) => {
  const order = await createOrder({ fulfillmentType: 'entrega', deliveryAddress: 'Rua A, 1', customerDocument: VALID_CPF, deliveryFiscalAddress: SYNTHETIC_ADDRESS });
  await h.db.doc(`${S}/orders/${order}`).update({ status: 'em_preparo' });
  const issue = (model: string) => call('POST', '/api/fiscal/issue', { storeId: SYNTHETIC_STORE_1, orderOrSaleId: order, model, paymentMethod: 'cartao' });
  goOffline(['autorizacao', 'consulta'], true);
  await issue('65');
  h.gov.onAuthorization((request) => authorizationReply('778', 'Rejeicao: Informado NCM inexistente', request.accessKey));
  await issue('65');
  assert.equal(read(`orders/${order}`).fiscalDocStatus, 'rejected');
  goOnline();
  const early = await issue('55');
  assert.deepEqual([early.status, early.json?.error], [409, 'FISCAL_EMISSION_IN_PROGRESS'], early.text);
  assert.match(String(early.json?.message), /NFC-e desta venda foi enviada há pouco.*em dobro/);
  skipTime(t, 6);
  const later = await issue('55');
  assert.deepEqual([(later.json?.document as Json)?.model, (later.json?.document as Json)?.status], ['55', 'authorized'], later.text);
  assert.equal(h.gov.notes.size, 1);
});

test('DUP-05: se o envio perdido virou nota, a troca de modelo devolve essa nota', async (t) => {
  const order = await createOrder({ fulfillmentType: 'entrega', deliveryAddress: 'Rua A, 1', customerDocument: VALID_CPF, deliveryFiscalAddress: SYNTHETIC_ADDRESS });
  await h.db.doc(`${S}/orders/${order}`).update({ status: 'em_preparo' });
  const issue = (model: string) => call('POST', '/api/fiscal/issue', { storeId: SYNTHETIC_STORE_1, orderOrSaleId: order, model, paymentMethod: 'cartao' });
  // A primeira foi autorizada sem resposta; na segunda tentativa a consulta ainda não a mostra e outra é recusada.
  h.gov.handler = (request, answer) => {
    if (request.service === 'autorizacao') answer();
    throw connectionLost(true);
  };
  await issue('65');
  const hidden = new Map(h.gov.notes);
  h.gov.notes.clear();
  h.gov.onAuthorization((request) => authorizationReply('778', 'Rejeicao: Informado NCM inexistente', request.accessKey));
  await issue('65');
  for (const [key, note] of hidden) h.gov.notes.set(key, note);
  goOnline();
  skipTime(t, 6);
  const res = await issue('55');
  assert.deepEqual([(res.json?.document as Json)?.model, (res.json?.document as Json)?.status], ['65', 'authorized'], res.text);
  assert.equal(h.gov.notes.size, 1);
});

test('PED-05: pedido com nota de teste recebe a nota de verdade quando a loja já está em produção', async () => {
  await turnOn('issue');
  const order = await createOrder({ fulfillmentType: 'entrega', deliveryAddress: 'Rua A, 1', customerDocument: VALID_CPF, deliveryFiscalAddress: SYNTHETIC_ADDRESS });
  await h.db.doc(`${S}/orders/${order}`).update({ status: 'em_preparo' });
  await call('POST', '/api/fiscal/issue', { storeId: SYNTHETIC_STORE_1, orderOrSaleId: order, paymentMethod: 'cartao' });
  assert.equal(read(`orders/${order}`).fiscalDocStatus, 'authorized');
  await call('PUT', `${API}/config`, { environment: 'producao' });
  await turnOn('issue');
  await setStatus(order, 'saiu_entrega');
  const docs = () => records('fiscalDocuments').map((d) => `${String(d.environment)}:${String(d.status)}`).sort();
  await waitFor(() => docs().length === 2);
  assert.deepEqual(docs(), ['homologation:authorized', 'production:authorized']);
});

test('PED-06: nota gravada e não ligada ao pedido, por queda do servidor, é ligada na retomada', async () => {
  const sale = await sell({ issueFiscalDoc: '65' });
  const order = orderId(sale);
  const noteId = read(`orders/${order}`).fiscalDocId;
  await h.db.doc(`${S}/orders/${order}`).update({ fiscalDocId: '', fiscalDocStatus: '' });
  const res = await call('POST', '/api/fiscal/issue', { storeId: SYNTHETIC_STORE_1, orderOrSaleId: order, paymentMethod: 'dinheiro' });
  assert.equal(res.json?.ok, true, res.text);
  const saved = read(`orders/${order}`);
  assert.deepEqual([saved.fiscalDocId, saved.fiscalDocStatus, saved.fiscalDocModel, h.gov.notes.size], [noteId, 'authorized', '65', 1]);
});

test('CAN-03: pedido cancelado durante um envio recusado não deixa pendência', async () => {
  await turnOn('issue');
  const order = await createOrder();
  await h.db.doc(`${S}/orders/${order}`).update({ status: 'pronto_retirada' });
  h.gov.onAuthorization(async (request) => {
    await h.db.doc(`${S}/orders/${order}`).update({ status: 'cancelado' });
    return authorizationReply('778', 'Rejeicao: Informado NCM inexistente', request.accessKey);
  });
  await setStatus(order, 'entregue');
  await waitFor(() => read(`orders/${order}`).fiscalDocStatus === 'rejected');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await listJobs()).length, 0);
});

test('DUP-01: NF-e sem resposta e NFC-e pedida depois: a venda continua com uma nota só', async () => {
  const issue = (order: string, model?: string) => call('POST', '/api/fiscal/issue', { storeId: SYNTHETIC_STORE_1, orderOrSaleId: order, model, paymentMethod: 'cartao' });
  const order = await createOrder({ customerDocument: VALID_CPF, deliveryFiscalAddress: SYNTHETIC_ADDRESS, fulfillmentType: 'entrega', deliveryAddress: 'Rua A, 1' });
  await h.db.doc(`${S}/orders/${order}`).update({ status: 'em_preparo' });
  // A SEFAZ autoriza, mas a resposta se perde.
  h.gov.handler = (request, answer) => {
    if (request.service === 'autorizacao') answer();
    throw connectionLost(true);
  };
  assert.notEqual((await issue(order, '55')).status, 200);
  assert.equal(h.gov.notes.size, 1);
  goOnline();
  const res = await issue(order, '65');
  assert.equal((res.json?.document as Json)?.model, '55', res.text);
  assert.deepEqual([h.gov.notes.size, h.gov.count('autorizacao'), read(`orders/${order}`).fiscalDocStatus], [1, 1, 'authorized']);
  assert.equal(((await issue(order, '65')).json?.document as Json)?.model, '55', 'com a nota autorizada, devolve a mesma');
  assert.equal(h.gov.notes.size, 1);
});

test('DUP-02: os dois modelos pedidos ao mesmo tempo emitem uma nota só', async () => {
  const order = await createOrder({ customerDocument: VALID_CPF, deliveryFiscalAddress: SYNTHETIC_ADDRESS, fulfillmentType: 'entrega', deliveryAddress: 'Rua A, 1' });
  await h.db.doc(`${S}/orders/${order}`).update({ status: 'em_preparo' });
  h.gov.onAuthorization(async (_request, answer) => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    return answer();
  });
  const issue = (model: string) => call('POST', '/api/fiscal/issue', { storeId: SYNTHETIC_STORE_1, orderOrSaleId: order, model, paymentMethod: 'cartao' });
  await Promise.all([issue('55'), issue('65'), issue('55'), issue('65')]);
  assert.deepEqual([h.gov.notes.size, h.gov.count('autorizacao')], [1, 1]);
});

test('DUP-03: NFC-e rejeitada não impede refazer a venda em NF-e', async () => {
  const order = await createOrder({ customerDocument: VALID_CPF, deliveryFiscalAddress: SYNTHETIC_ADDRESS, fulfillmentType: 'entrega', deliveryAddress: 'Rua A, 1' });
  await h.db.doc(`${S}/orders/${order}`).update({ status: 'em_preparo' });
  const issue = (model: string) => call('POST', '/api/fiscal/issue', { storeId: SYNTHETIC_STORE_1, orderOrSaleId: order, model, paymentMethod: 'cartao' });
  h.gov.onAuthorization((request) => authorizationReply('778', 'Rejeicao: Informado NCM inexistente', request.accessKey));
  await issue('65');
  goOnline();
  const res = await issue('55');
  assert.deepEqual([(res.json?.document as Json)?.model, (res.json?.document as Json)?.status], ['55', 'authorized'], res.text);
  assert.equal(h.gov.notes.size, 1);
});

test('CAN-01: pedido cancelado enquanto a nota estava a caminho gera o aviso para cancelar a nota', async () => {
  await turnOn('issue');
  const order = await createOrder();
  await h.db.doc(`${S}/orders/${order}`).update({ status: 'pronto_retirada' });
  h.gov.onAuthorization(async (_request, answer) => {
    // Equivale ao cancelamento feito em outra tela durante o envio.
    await h.db.doc(`${S}/orders/${order}`).update({ status: 'cancelado' });
    return answer();
  });
  await setStatus(order, 'entregue');
  await waitFor(() => read(`orders/${order}`).fiscalDocStatus === 'authorized');
  const jobs = await listJobs();
  assert.deepEqual(jobs.map((j) => [j.kind, j.status]), [['cancel_note', 'needs_action']]);
});

test('CAN-02: cancelar o pedido não apaga a tarefa que já está enviando a nota', async () => {
  await turnOn('issue');
  await setFiscal({ emissionPaused: true });
  const order = await createOrder();
  await h.db.doc(`${S}/orders/${order}`).update({ status: 'pronto_retirada' });
  await setStatus(order, 'entregue');
  const [job] = await listJobs();
  await h.db.doc(`${S}/orders/${order}`).update({ status: 'em_preparo' });
  await h.db.doc(`fiscalJobs/${job.id}`).set({ status: 'running', nextAttemptAtMs: Date.now() + 60_000 }, { merge: true });
  await setStatus(order, 'cancelado');
  assert.equal((await listJobs()).length, 1);
  // Vencido o prazo sem nada enviado, a tarefa some e a nota não sai.
  await h.db.doc(`fiscalJobs/${job.id}`).set({ nextAttemptAtMs: 0 }, { merge: true });
  await setFiscal({ emissionPaused: false });
  await runQueue();
  assert.deepEqual([(await listJobs()).length, h.gov.count('autorizacao')], [0, 0]);
});

test('PED-02: pedido com nota rejeitada ou cancelada volta a emitir quando o status avança', async () => {
  await turnOn('issue');
  const order = await createOrder({ fulfillmentType: 'entrega', deliveryAddress: 'Rua A, 1', customerDocument: VALID_CPF, deliveryFiscalAddress: SYNTHETIC_ADDRESS });
  await h.db.doc(`${S}/orders/${order}`).update({ status: 'em_preparo' });
  h.gov.onAuthorization((request) => authorizationReply('778', 'Rejeicao: Informado NCM inexistente', request.accessKey));
  await call('POST', '/api/fiscal/issue', { storeId: SYNTHETIC_STORE_1, orderOrSaleId: order, paymentMethod: 'cartao' });
  assert.equal(read(`orders/${order}`).fiscalDocStatus, 'rejected');
  goOnline();
  await setStatus(order, 'saiu_entrega');
  await waitFor(() => read(`orders/${order}`).fiscalDocStatus === 'authorized');
  assert.equal(h.gov.notes.size, 1);
});

test('PED-03: entrega que saiu antes de ligar o automático emite ao ser entregue, uma vez só', async () => {
  const delivery = { fulfillmentType: 'entrega', deliveryAddress: 'Rua A, 1', customerDocument: VALID_CPF, deliveryFiscalAddress: SYNTHETIC_ADDRESS };
  const early = await createOrder(delivery);
  await h.db.doc(`${S}/orders/${early}`).update({ status: 'em_preparo' });
  await setStatus(early, 'saiu_entrega');
  assert.equal(h.gov.count('autorizacao'), 0);
  await turnOn('issue');
  await setStatus(early, 'entregue');
  await waitFor(() => read(`orders/${early}`).fiscalDocStatus === 'authorized');

  // Nota dispensada pela loja não volta sozinha.
  await h.db.doc(`${S}/products/prod_a`).update({ ncm: '' });
  const dismissed = await createOrder(delivery);
  await h.db.doc(`${S}/orders/${dismissed}`).update({ status: 'em_preparo' });
  await setStatus(dismissed, 'saiu_entrega');
  const [job] = await listJobs();
  await call('DELETE', `${API}/jobs/${job.id}`);
  await setStatus(dismissed, 'entregue');
  assert.deepEqual([(await listJobs()).length, h.gov.notes.size], [0, 1]);
});

test('PED-04: o que o operador completou fica no pedido e vale na nova tentativa', async () => {
  const order = await createOrder({ fulfillmentType: 'entrega', deliveryAddress: 'Rua A, 1' });
  await h.db.doc(`${S}/orders/${order}`).update({ status: 'em_preparo' });
  h.gov.onAuthorization((request) => authorizationReply('778', 'Rejeicao: Informado NCM inexistente', request.accessKey));
  const issue = (body: Json) => call('POST', '/api/fiscal/issue', { storeId: SYNTHETIC_STORE_1, orderOrSaleId: order, paymentMethod: 'cartao', ...body });
  await issue({ customerDocument: VALID_CPF, customerAddress: SYNTHETIC_ADDRESS });
  const saved = read(`orders/${order}`);
  assert.deepEqual([saved.customerDocument, (saved.deliveryFiscalAddress as Json).cidade], [VALID_CPF, SYNTHETIC_ADDRESS.cidade]);
  goOnline();
  await h.db.doc(`${S}/products/prod_a`).update({ ncm: '23099090' });
  const res = await issue({});
  assert.equal((res.json?.document as Json)?.status, 'authorized', res.text);
  assert.match(h.gov.lastNote, new RegExp(`<CPF>${VALID_CPF}</CPF>`));
});

test('FIL-08: o agendador externo exige a senha própria e atende todas as lojas', async (t) => {
  await turnOn('issue');
  goOffline(['autorizacao', 'consulta'], true);
  await sell();
  goOnline();
  skipTime(t, 5);
  const tick = (authorization?: string) => fetch(`${h.baseUrl}/api/internal/fiscal/tick`, { method: 'POST', headers: authorization ? { authorization } : {} });
  t.after(() => delete process.env.FISCAL_TICK_SECRET);
  delete process.env.FISCAL_TICK_SECRET;
  assert.equal((await tick('Bearer ')).status, 401, 'sem senha configurada, ninguém entra');
  process.env.FISCAL_TICK_SECRET = 'curta';
  assert.equal((await tick('Bearer curta')).status, 401);
  process.env.FISCAL_TICK_SECRET = 'senha-longa-do-agendador';
  assert.equal((await tick('Bearer errada')).status, 401);
  const ok = await tick('Bearer senha-longa-do-agendador');
  assert.deepEqual([ok.status, ((await ok.json()) as Json).authorized], [200, 1]);
});

test('FIL-09: quem não é da loja não vê nem mexe na fila; dispensar fica registrado', async () => {
  await turnOn('issue');
  await h.db.doc(`${S}/products/prod_a`).update({ ncm: '' });
  await sell();
  const [job] = await listJobs();
  for (const [method, path] of [['GET', `${API}/jobs`], ['POST', `${API}/jobs/run`], ['DELETE', `${API}/jobs/${job.id}`]]) {
    assert.equal((await call(method, path, method === 'POST' ? {} : undefined, 'adminS2')).status, 403);
  }
  assert.equal((await call('DELETE', `${API}/jobs/${job.id}`, undefined, 'cashierS1')).status, 403);
  assert.equal((await call('DELETE', `${API}/jobs/${job.id}`)).status, 200);
  assert.equal((await listJobs()).length, 0);
  assert.ok(records('auditLogs').some((a) => a.action === 'fiscal.job.dismiss' && /NCM/.test(String(a.summary))));
});

// ----------------------------------------------------------------------------
// Notas de entrada
// ----------------------------------------------------------------------------

test('ENT-01: ciência automática e estoque só depois do aceite, e o desligamento vale na hora', async () => {
  const accessKey = makeValidAccessKey({ cnpj14: '45997418000153', model: '55', number: 31 });
  const xml = buildSupplierNfeXml({
    accessKey, supplierCnpj: '45997418000153', destCnpj: SYNTHETIC_STORE_1_CNPJ, number: 31,
    items: [{ code: 'C1', name: 'Coleira', ncm: '42010090', cfop: '5102', qty: 2, unitPrice: 10 }],
  });
  const summary = `<resNFe versao="1.01" xmlns="http://www.portalfiscal.inf.br/nfe"><chNFe>${accessKey}</chNFe><CNPJ>45997418000153</CNPJ><xNome>Fornecedor</xNome><dhEmi>${new Date().toISOString().slice(0, 19)}-03:00</dhEmi><tpNF>1</tpNF><vNF>20.00</vNF><cSitNFe>1</cSitNFe></resNFe>`;
  h.gov.inbound = [{ schema: 'resNFe_v1.01', xml: summary }];
  const search = async () => {
    await setFiscal({ inboundNextAllowedAtMs: 0 });
    const res = await call('GET', `${API}/inbound/search`);
    assert.equal(res.status, 200, res.text);
  };
  await search();
  assert.equal(h.gov.count('evento'), 0, 'sem aceite, ninguém manifesta pela loja');

  await turnOn('inbound');
  await setFiscal({ inboundStartDate: '2020-01-01' });
  await setFiscal({ inboundNextAllowedAtMs: 0 });
  await call('POST', `${API}/inbound/auto-integrate`, {});
  assert.equal(h.gov.count('evento'), 1);
  assert.match(h.gov.calls.filter((c) => c.service === 'evento')[0].xml, /<tpEvento>210210</);
  h.gov.inbound.push({ schema: 'procNFe_v4.00', xml });
  await setFiscal({ inboundNextAllowedAtMs: 0 });
  const second = await call('POST', `${API}/inbound/auto-integrate`, {});
  assert.equal(second.json?.integratedNotesCount, 1, second.text);
  assert.equal(h.gov.count('evento'), 1, 'a ciência não é repetida');
  assert.ok(records('fiscalAutomationConsents').some((r) => r.scope === 'inbound' && r.action === 'granted'));
});

// ----------------------------------------------------------------------------
// Município
// ----------------------------------------------------------------------------

test('MUN-01: a loja escolhe o município na lista do estado, e o cadastro segue a escolha', async () => {
  const cities = async (uf: string) => (await call('GET', `/api/fiscal/municipios?uf=${uf}`)).json?.cities as { code: string; name: string }[];
  assert.equal((await cities('SP')).length, 645);
  assert.equal((await cities('MG')).length, 853);
  assert.deepEqual(await cities('DF'), [{ code: '5300108', name: 'Brasília' }]);
  assert.equal(await cities('XX'), undefined);

  const save = (body: Json, role: Role = 'adminS1') => call('PUT', `${API}/config`, body, role);
  const res = await save({ cityCode: '3170206' });
  assert.equal(res.status, 200, res.text);
  const config = res.json?.config as Json;
  assert.deepEqual([config.cityCode, config.uf], ['3170206', 'MG']);
  assert.match(String(read('settings/main')?.cityUf || (h.db.dumpDoc(S) as Json).cityUf), /Uberlândia/);
  assert.equal((await save({ cityCode: '9999999' })).status, 422);
  assert.equal((await save({ cityCode: '3550308' }, 'cashierS1')).status, 403);
});

test('MUN-02: cada estado usa o próprio servidor da SEFAZ e a própria alíquota', async () => {
  const emit = async (cityCode: string) => {
    await h.resetAndSeed();
    await setFiscal({ cityCode });
    const res = await call('POST', `${API}/nfce/emit`, {
      clientTransactionId: `mun-${cityCode}`, paymentMethod: 'pix',
      items: [{ name: 'Ração', ncm: '23091000', cfop: '5102', csosn: '102', unit: 'UN', qty: 1, unitPrice: 10 }],
    });
    assert.equal(res.status, 201, res.text);
    return [h.gov.calls[0].host, readXmlTag(h.gov.lastNote, 'cUF'), readXmlTag(h.gov.lastNote, 'cMunFG')];
  };
  assert.deepEqual((await emit('3543402')).slice(1), ['35', '3543402']);
  const hosts = new Map<string, string>();
  for (const [uf, code] of Object.entries({ SP: '3550308', MG: '3106200', PR: '4106902', RS: '4314902', GO: '5208707', RJ: '3304557' })) {
    const [host, cUF, cMun] = await emit(code);
    assert.deepEqual([cUF, cMun], [code.slice(0, 2), code], uf);
    hosts.set(uf, host);
  }
  assert.match(hosts.get('SP') || '', /\.sp\.gov\.br$/);
  assert.match(hosts.get('MG') || '', /\.mg\.gov\.br$/);
  assert.match(hosts.get('PR') || '', /\.pr\.gov\.br$/);
  assert.match(hosts.get('GO') || '', /\.go\.gov\.br$/);
  assert.match(hosts.get('RJ') || '', /svrs\.rs\.gov\.br$/, 'o Rio usa a SEFAZ virtual do Rio Grande do Sul');
});

test('MUN-03: sem município a nota é recusada com a orientação, sem gastar número', async () => {
  await setFiscal({ cityCode: '', uf: '' });
  await h.db.doc(S).update({ cityUf: '' });
  await h.db.doc(`${S}/settings/main`).set({ cityUf: '' }, { merge: true });
  const res = await call('POST', `${API}/nfce/emit`, { clientTransactionId: 'mun3', paymentMethod: 'pix', items: [{ name: 'Ração', ncm: '23091000', cfop: '5102', csosn: '102', unit: 'UN', qty: 1, unitPrice: 10 }] });
  assert.ok(res.status === 400 || res.status === 422, res.text);
  assert.match(String(res.json?.message), /município/i);
  assert.deepEqual([read('settings/fiscal').nfceNextNumber, h.gov.calls.length], [1, 0]);
});

test('MUN-06: cadastro antigo com duas cidades diferentes espera o lojista escolher', async () => {
  await setFiscal({ cityCode: '', uf: '' });
  await h.db.doc(S).update({ cityUf: 'Uberlândia / MG' });
  await h.db.doc(`${S}/settings/main`).set({ cityUf: 'Belo Horizonte / MG' }, { merge: true });
  const city = async () => ((await call('GET', `${API}/config`)).json?.config as Json).cityCode;
  assert.equal(await city(), '');
  for (const sameCity of ['Uberlândia / MG', 'Uberlândia', 'uberlandia-mg']) {
    await h.db.doc(`${S}/settings/main`).set({ cityUf: sameCity }, { merge: true });
    assert.equal(await city(), '3170206', sameCity);
  }
});

test('MUN-07: trocar só o estado é recusado; trocar o município leva junto a cidade do Pix', async () => {
  const partial = await call('PUT', `${API}/config`, { uf: 'MG', cityCode: '' });
  assert.deepEqual([partial.status, partial.json?.error], [422, 'INVALID_CITY'], partial.text);
  await h.db.doc(`${S}/settings/payments`).set({ pixCity: 'Ribeirão Preto' }, { merge: true });
  await call('PUT', `${API}/config`, { cityCode: '3170206' });
  assert.equal(read('settings/payments').pixCity, 'Uberlândia');
  // Nome cortado em 15 letras termina em espaço.
  await call('PUT', `${API}/config`, { cityCode: '2708600' });
  assert.equal(read('settings/payments').pixCity, 'São Miguel dos');
  await h.db.doc(`${S}/settings/payments`).set({ pixCity: 'São Miguel dos ' }, { merge: true });
  await call('PUT', `${API}/config`, { cityCode: '3170206' });
  assert.equal(read('settings/payments').pixCity, 'Uberlândia');
  await h.db.doc(`${S}/settings/payments`).set({ pixCity: 'Escrita à mão' }, { merge: true });
  await call('PUT', `${API}/config`, { cityCode: '3106200' });
  assert.equal(read('settings/payments').pixCity, 'Escrita à mão');
});

test('MUN-05: filial nova nasce com município válido', async () => {
  const create = (cityCode?: string) => call('POST', '/api/pro/stores', { sourceStoreId: SYNTHETIC_STORE_1, name: 'Filial Norte', cityCode });
  const missing = await create();
  assert.deepEqual([missing.status, missing.json?.error], [422, 'INVALID_CITY'], missing.text);
  const created = await create('3170206');
  assert.equal(created.status, 201, created.text);
  const store = created.json?.store as Json;
  assert.equal(store.cityUf, 'Uberlândia / MG');
  assert.deepEqual(h.db.dumpDoc(`stores/${String(store.id)}/settings/fiscal`), { uf: 'MG', cityCode: '3170206' });
});

test('MUN-04: só o proprietário leva a loja para produção', async () => {
  const save = (role: Role) => call('PUT', `${API}/config`, { environment: 'producao' }, role);
  assert.equal((await save('managerS1')).status, 403);
  assert.equal(read('settings/fiscal').environment, 'homologacao');
  assert.equal((await save('adminS1')).status, 200);
  assert.equal(read('settings/fiscal').environment, 'producao');
});

// ----------------------------------------------------------------------------
// Nota de serviço
// ----------------------------------------------------------------------------

const issueService = (requestId: string, body: Json = {}) =>
  call('POST', `${API}/services`, {
    requestId, serviceKey: 'banho_tosa', description: 'Banho & tosa do cão "Rex" <porte médio>', totalBrl: 80, customerName: 'Ana & Filhos', customerDocument: VALID_CPF, ...body,
  });
const invoiceOf = (res: { json: Json | null }) => res.json?.invoice as ServiceInvoice;
/** A nota de serviço do Simples muda de formato em 01/03/2027: estes testes valem para antes disso. */
const beforeMarch2027 = (t: TestContext) => t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-20T15:00:00Z') });

test('SER-01: emite, repete sem duplicar, baixa XML e PDF e cancela', async (t) => {
  beforeMarch2027(t);
  const res = await issueService('servico-teste-1');
  assert.equal(res.status, 200, res.text);
  const invoice = invoiceOf(res);
  assert.deepEqual([invoice.status, invoice.number, invoice.serviceCode, invoice.cityCode], ['authorized', 1, '050801', '3543402'], res.text);
  const dps = h.gov.calls.find((c) => c.service === 'nfse-emitir')?.xml || '';
  assert.match(dps, /Banho &amp; tosa/);
  assert.deepEqual([readXmlTag(dps, 'cLocPrestacao'), readXmlTag(dps, 'cTribNac'), readXmlTag(dps, 'vServ'), readXmlTag(dps, 'opSimpNac')], ['3543402', '050801', '80.00', '3']);

  assert.equal(invoiceOf(await issueService('servico-teste-1')).accessKey, invoice.accessKey);
  assert.equal(h.gov.count('nfse-emitir'), 1);
  const path = `${API}/services/${invoice.id}`;
  assert.match((await call('GET', `${path}/xml`)).text, /<NFSe/);
  assert.equal((await call('GET', `${path}/pdf`)).buffer.subarray(0, 5).toString(), '%PDF-');

  assert.equal((await call('POST', `${path}/cancel`, { reasonCode: 1, reason: 'curto' })).status, 422);
  // A resposta do primeiro cancelamento se perde; o segundo reconhece que ele já valeu.
  let isFirst = true;
  h.gov.handler = (request, answer) => {
    const reply = answer();
    if (request.service !== 'nfse-evento' || !isFirst) return reply;
    isFirst = false;
    throw connectionLost(true);
  };
  const cancel = () => call('POST', `${path}/cancel`, { reasonCode: 1, reason: 'Serviço lançado com valor errado' });
  assert.ok((await cancel()).status >= 500);
  const canceled = await cancel();
  assert.equal(canceled.status, 200, canceled.text);
  assert.equal(invoiceOf(canceled).status, 'canceled');
});

test('SER-02: envio sem resposta é conferido pela identificação, sem emitir de novo', async (t) => {
  beforeMarch2027(t);
  let isFirst = true;
  h.gov.handler = (request, answer) => {
    const reply = answer();
    if (request.service !== 'nfse-emitir' || !isFirst) return reply;
    isFirst = false;
    throw connectionLost(true);
  };
  const lost = invoiceOf(await issueService('servico-teste-2'));
  assert.equal(lost.status, 'processing');
  const checked = await call('POST', `${API}/services/${lost.id}/check`, {});
  assert.deepEqual([invoiceOf(checked).status, h.gov.count('nfse-emitir')], ['authorized', 1], checked.text);
});

test('SER-03: envio que não chegou libera nova emissão; número não se repete', async (t) => {
  beforeMarch2027(t);
  goOffline(['nfse-emitir'], true);
  const lost = invoiceOf(await issueService('servico-teste-3'));
  assert.equal(lost.status, 'processing');
  goOnline();
  assert.equal(invoiceOf(await call('POST', `${API}/services/${lost.id}/check`, {})).status, 'processing', 'pode ainda estar a caminho');
  skipTime(t, 5);
  assert.equal(invoiceOf(await call('POST', `${API}/services/${lost.id}/check`, {})).status, 'rejected');
  const again = invoiceOf(await issueService('servico-teste-3b'));
  assert.deepEqual([again.status, again.number], ['authorized', 2]);
});

test('SER-04: município que não usa o emissor nacional barra só o regime regular', async (t) => {
  beforeMarch2027(t);
  h.gov.cityAcceptsNational = false;
  await setFiscal({ cityCode: '3509502' });
  assert.equal((await issueService('servico-teste-4')).status, 200, 'o Simples emite sempre pelo nacional');
  await setFiscal({ taxRegime: 'regime_regular', crt: '3' });
  const blocked = await issueService('servico-teste-4b');
  assert.deepEqual([blocked.status, blocked.json?.error], [409, 'FISCAL_NFSE_CITY_LOCAL'], blocked.text);
  assert.match(String(blocked.json?.message), /Campinas.*prefeitura/s);
  assert.equal(h.gov.count('nfse-emitir'), 1);
});

test('SER-05: regra do município traz o ISS de cada serviço e respeita a permissão da tela', async () => {
  h.gov.issRate = 3;
  await setFiscal({ cityCode: '3518800' });
  const res = await call('GET', `${API}/services/city`, undefined, 'managerS1');
  const rules = res.json?.rules as { cityUf: string; blockedReason: string; services: { issRate: number }[] };
  assert.match(rules.cityUf, /Guarulhos/);
  assert.deepEqual([rules.blockedReason, rules.services.every((s) => s.issRate === 3)], ['', true], res.text);
  assert.equal((await call('GET', `${API}/services`, undefined, 'adminS2')).status, 403);
  for (const role of ['cashierS1', 'stockistS1'] as const) assert.equal((await call('GET', `${API}/services`, undefined, role)).status, 403);
});

test('SER-07: a identificação de um envio não serve para outro serviço', async (t) => {
  beforeMarch2027(t);
  await issueService('servico-teste-7');
  const other = await issueService('servico-teste-7', { totalBrl: 95 });
  assert.deepEqual([other.status, other.json?.error], [409, 'FISCAL_NFSE_REQUEST_REUSED'], other.text);
  assert.equal((await issueService('servico-teste-7')).status, 200, 'os mesmos dados devolvem a mesma nota');
  assert.equal(h.gov.count('nfse-emitir'), 1);
});

test('SER-08: nota de serviço sem resposta só é consultada no ambiente em que foi enviada', async (t) => {
  beforeMarch2027(t);
  const invoice = invoiceOf(await issueService('servico-teste-8'));
  await h.db.doc(`${S}/serviceInvoices/${invoice.id}`).update({ status: 'processing', environment: 'production' });
  const calls = h.gov.calls.length;
  const res = await call('POST', `${API}/services/${invoice.id}/check`, {});
  assert.deepEqual([res.status, res.json?.error], [409, 'FISCAL_ENVIRONMENT_MISMATCH'], res.text);
  assert.equal(h.gov.calls.length, calls, 'nada é perguntado ao ambiente errado');
});

test('SER-06: a partir de 01/03/2027 a nota do Simples é recusada com a explicação, sem enviar nada', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-03-01T12:00:00Z') });
  const res = await issueService('servico-teste-6');
  assert.deepEqual([res.status, res.json?.error], [409, 'FISCAL_NFSE_LAYOUT_PENDING'], res.text);
  assert.equal(h.gov.count('nfse-emitir'), 0);
});

test('SER-13: o MEI continua emitindo a nota de serviço depois de 01/03/2027', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-03-01T12:00:00Z') });
  await setFiscal({ taxRegime: 'mei' });
  const res = await issueService('servico-teste-13');
  assert.equal(invoiceOf(res)?.status, 'authorized', res.text);
  const meiDps = h.gov.calls.find((c) => c.service === 'nfse-emitir')?.xml || '';
  assert.equal(readXmlTag(meiDps, 'opSimpNac'), '2');
  assert.equal(readXmlTag(meiDps, 'indTotTrib'), '0', 'MEI mantém indTotTrib=0');
});

test('SER-14: DPS usa pTotTribSN no Simples (evita E0712), pTotTrib no regime regular (evita E0711), valida e-mail e não trava authorized sem XML', async (t) => {
  beforeMarch2027(t);
  // 1. Simples Nacional envia pTotTribSN e nunca indTotTrib (rejeição E0712).
  const sn = await issueService('servico-teste-14-sn');
  assert.equal(sn.status, 200, sn.text);
  const snDps = h.gov.calls.find((c) => c.service === 'nfse-emitir')?.xml || '';
  assert.equal(snDps.includes('<indTotTrib>'), false, 'ME/EPP nunca envia indTotTrib');
  assert.equal(readXmlTag(snDps, 'pTotTribSN'), '6.00');

  // 2. Regime Regular envia pTotTrib com alíquota municipal real e nunca indTotTrib (rejeição E0711).
  h.gov.issRate = 4;
  await setFiscal({ taxRegime: 'regime_regular', crt: '3', cityCode: '3543402' });
  const reg = await issueService('servico-teste-14-reg', { customerEmail: 'cliente@exemplo.com.br' });
  assert.equal(reg.status, 200, reg.text);
  const regDps = h.gov.calls.filter((c) => c.service === 'nfse-emitir').pop()?.xml || '';
  assert.equal(regDps.includes('<indTotTrib>'), false);
  assert.equal(readXmlTag(regDps, 'pTotTribMun'), '4.00');
  assert.equal(readXmlTag(regDps, 'email'), 'cliente@exemplo.com.br');

  // 3. E-mail inválido é recusado antes de alocar DPS (evita E1235).
  const badEmail = await issueService('servico-teste-14-email', { customerEmail: 'email invalido sem arroba' });
  assert.deepEqual([badEmail.status, badEmail.json?.error], [422, 'FISCAL_SERVICE_EMAIL']);

  // 4. Se consultarPorDps acha a chave mas consultar ainda retorna 404 (consistência eventual), mantém processing até o XML existir.
  let emitOnce = true;
  let hideXmlOnce = true;
  h.gov.handler = (request, answer) => {
    const reply = answer();
    if (request.service === 'nfse-emitir' && emitOnce) {
      emitOnce = false;
      throw connectionLost(true);
    }
    if (request.service === 'nfse-consulta' && hideXmlOnce) {
      hideXmlOnce = false;
      return { statusCode: 404, body: Buffer.from(JSON.stringify({ erros: [{ codigo: 'E2220', descricao: 'Ainda indisponível' }] })) };
    }
    return reply;
  };
  const pending = invoiceOf(await issueService('servico-teste-14-eventual'));
  assert.equal(pending.status, 'processing');
  const firstCheck = invoiceOf(await call('POST', `${API}/services/${pending.id}/check`, {}));
  assert.equal(firstCheck.status, 'processing', 'não pode travar como authorized sem XML');
  assert.ok(firstCheck.accessKey, 'guarda a chave encontrada para a próxima tentativa');
  const secondCheck = invoiceOf(await call('POST', `${API}/services/${pending.id}/check`, {}));
  assert.equal(secondCheck.status, 'authorized');
  assert.match((await call('GET', `${API}/services/${pending.id}/xml`)).text, /<NFSe/);
});

// ----------------------------------------------------------------------------
// Corridas entre telas, fila e SEFAZ
// ----------------------------------------------------------------------------

test('AMB-03: repetir a venda no caixa depois de a loja mudar não libera a nota pendente', async () => {
  const sale = { clientTransactionId: 'chave-amb-03-repetida', issueFiscalDoc: '65' };
  await setFiscal({ emissionPaused: true });
  await sell(sale);
  await setFiscal({ emissionPaused: false });
  await call('PUT', `${API}/config`, { environment: 'producao' });
  assert.equal((await sell(sale)).status, 200, 'a venda é a mesma');
  assert.equal((await sell(sale)).status, 200, 'nem depois de o aviso já ter aparecido');
  assert.equal(h.gov.count('autorizacao'), 0);
  assert.match((await listJobs())[0].lastError, /em produção, com valor fiscal/);
});

test('AMB-04: se a loja muda entre a conferência e o envio, nada sai', async () => {
  const { fiscalService } = await import('../../server/fiscalProvider.ts');
  const emit = fiscalService.emitDocument({
    storeId: SYNTHETIC_STORE_1, organizationId: SYNTHETIC_ORG_1, model: '65', orderOrSaleId: 'venda_amb04', customerName: '', paymentMethod: 'pix',
    items: [{ name: 'Ração', ncm: '23091000', cfop: '5102', unit: 'UN', qty: 1, unitPrice: 10 }], actorUid: 'uid_admin_s1', correlationId: 'corr_teste', expectedScope: 'outro destino',
  });
  await assert.rejects(emit, { code: 'FISCAL_STORE_CHANGED', recoverable: true });
  assert.equal(h.gov.calls.length, 0);
});

test('AMB-11: a loja muda enquanto a fila reserva o número: com o mesmo destino a nota sai na tentativa seguinte; com outro, espera confirmação', async (t) => {
  const changes: Array<[string, Json, string, string]> = [
    ['regime', { taxRegime: 'regime_regular', crt: '3' }, 'waiting', 'FISCAL_STORE_CHANGED'],
    ['ambiente', { environment: 'producao' }, 'needs_action', 'FISCAL_JOB_SCOPE_CHANGED'],
  ];
  for (const [label, change, status, code] of changes) {
    t.mock.timers.reset();
    await seedStore();
    await turnOn('issue');
    await setFiscal({ emissionPaused: true });
    assert.equal((await sell()).status, 201, label);
    await setFiscal({ emissionPaused: false });
    skipTime(t, 60);

    // A primeira gravação é a da vez na fila; a segunda reserva o número.
    const runTransaction = h.db.runTransaction;
    let writes = 0;
    h.db.runTransaction = async function interrupted(...args: Parameters<typeof runTransaction>) {
      writes += 1;
      if (writes === 2) {
        h.db.runTransaction = runTransaction;
        await setFiscal(change);
      }
      return runTransaction.apply(h.db, args);
    } as typeof runTransaction;
    await runQueue();
    h.db.runTransaction = runTransaction;
    const [job] = await listJobs();
    assert.deepEqual([h.gov.count('autorizacao'), job?.status, job?.lastErrorCode], [0, status, code], label);
    if (label === 'ambiente') {
      assert.match(job.lastError, /em produção, com valor fiscal/, 'o aviso mostra o destino novo');
      continue;
    }
    await setFiscal({ taxRegime: 'simples_nacional', crt: '1' });
    skipTime(t, 60);
    assert.deepEqual(await runQueue(), { processed: 1, authorized: 1 });
    assert.equal((await listJobs()).length, 0);
  }
});

test('FIL-13: nota que está saindo, ou que pode ter saído, não é tirada da lista', async () => {
  const dismiss = (id: string) => call('DELETE', `${API}/jobs/${id}`);
  await turnOn('issue');
  goOffline(['autorizacao', 'consulta'], true);
  await sell();
  const [job] = await listJobs();
  const unanswered = await dismiss(job.id);
  assert.equal(unanswered.status, 409, unanswered.text);

  await h.resetAndSeed();
  await setFiscal({ emissionPaused: true });
  const order = 'ped_fil13';
  await h.db.doc(`fiscalJobs/${SYNTHETIC_STORE_1}__${order}`).set({ storeId: SYNTHETIC_STORE_1, orderId: order, kind: 'issue', status: 'running', attempts: 1, nextAttemptAtMs: Date.now() + 60_000 });
  const [running] = await listJobs();
  assert.equal((await dismiss(running.id)).status, 409);
  assert.equal((await listJobs()).length, 1);
});

test('CAN-04: nota autorizada, não gravada e de pedido cancelado é concluída e vira aviso de cancelamento', async (t) => {
  await turnOn('issue');
  const order = await createOrder();
  await h.db.doc(`${S}/orders/${order}`).update({ status: 'pronto_retirada' });
  h.gov.onAuthorization(async (_request, answer) => {
    await h.db.doc(`${S}/orders/${order}`).update({ status: 'cancelado' });
    h.db.failNextCommitPathSubstring = `${S}/fiscalDocuments/`;
    return answer();
  });
  await setStatus(order, 'entregue');
  await waitFor(() => h.db.listEntries('fiscalJobs', false).some((e) => (e.data as Json).lastErrorCode === 'FISCAL_SAVE_FAILED'));
  assert.equal(records('fiscalDocuments').length, 0);
  goOnline();
  skipTime(t, 10);
  await runQueue();
  assert.deepEqual([records('fiscalDocuments')[0]?.status, h.gov.count('autorizacao')], ['authorized', 1]);
  assert.deepEqual((await listJobs()).map((j) => [j.kind, j.status]), [['cancel_note', 'needs_action']]);
});

test('PDV-01: CPF de outra pessoa na nota não leva o nome nem o cadastro do cliente da venda', async () => {
  await h.db.doc(`${S}/customers/cli_1`).set({ name: 'Maria Cliente', document: '111.444.777-35', state: 'SP' });
  const buy = (customerDocument: string) => sell({ customerId: 'cli_1', customerName: 'Maria Cliente', customerDocument, issueFiscalDoc: '65' });
  const noteOf = (res: { json: Json | null }) => read(`fiscalDocuments/${String((res.json?.fiscalDoc as Json).id)}`);

  const other = await buy('529.982.247-25');
  assert.equal(readXmlTag(h.gov.lastNote, 'CPF'), VALID_CPF, other.text);
  assert.equal(noteOf(other).customerName, 'Consumidor Final');
  const order = read(`orders/${orderId(other)}`);
  assert.deepEqual([order.customerName, order.noteRecipientName, order.customerDocument], ['Maria Cliente', 'Consumidor Final', VALID_CPF]);

  const own = await buy('11144477735');
  assert.deepEqual([noteOf(own).customerName, read(`orders/${orderId(own)}`).noteRecipientName], ['Maria Cliente', undefined]);
});

test('MUN-08: salvar um campo não desfaz o que outra pessoa mudou no cadastro', async () => {
  await call('PUT', `${API}/config`, { cityCode: '3170206', nfceSerie: '009' });
  assert.equal((await call('PUT', `${API}/config`, { phone: '1633334444' })).status, 200);
  const saved = read('settings/fiscal');
  assert.deepEqual([saved.cityCode, saved.nfceSerie, saved.phone], ['3170206', '009', '1633334444']);

  // A outra gravação entra entre a leitura e a gravação desta.
  const run = h.db.runTransaction.bind(h.db);
  h.db.runTransaction = (fn) => {
    h.db.runTransaction = run;
    h.db.writeDoc(`${S}/settings/fiscal`, 'set', { cityCode: '3106200' }, true);
    return run(fn);
  };
  const late = await call('PUT', `${API}/config`, { phone: '1600000000' });
  assert.deepEqual([late.status, late.json?.error], [409, 'FISCAL_CONFIG_CHANGED'], late.text);
  assert.deepEqual([read('settings/fiscal').cityCode, read('settings/fiscal').phone], ['3106200', '1633334444']);
});

test('SER-09: consulta atrasada não desfaz o cancelamento da nota de serviço', async (t) => {
  beforeMarch2027(t);
  h.gov.handler = (request, answer) => {
    const reply = answer();
    if (request.service === 'nfse-emitir') throw connectionLost(true);
    return reply;
  };
  const lost = invoiceOf(await issueService('servico-teste-9'));
  const path = `${API}/services/${lost.id}`;
  let isFirst = true;
  h.gov.handler = async (request, answer) => {
    const late = answer();
    if (isFirst) {
      isFirst = false;
      assert.equal(invoiceOf(await call('POST', `${path}/check`, {})).status, 'authorized');
      const canceled = await call('POST', `${path}/cancel`, { reasonCode: 1, reason: 'Serviço lançado com valor errado' });
      assert.equal(invoiceOf(canceled).status, 'canceled', canceled.text);
    }
    return late;
  };
  const checked = await call('POST', `${path}/check`, {});
  assert.deepEqual([invoiceOf(checked).status, read(`serviceInvoices/${lost.id}`).status], ['canceled', 'canceled'], checked.text);
});

test('SER-10: dois serviços diferentes com a mesma identificação, ao mesmo tempo, não viram o mesmo resultado', async (t) => {
  beforeMarch2027(t);
  // Os dois passam pela primeira conferência antes de qualquer um gravar.
  const run = h.db.runTransaction.bind(h.db);
  t.after(() => (h.db.runTransaction = run));
  h.db.runTransaction = async (fn) => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return run(fn);
  };
  const results = await Promise.all([issueService('servico-teste-10'), issueService('servico-teste-10', { totalBrl: 95 })]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409], results.map((r) => r.text).join());
  assert.equal(h.gov.count('nfse-emitir'), 1);
});

test('SER-11: o PDF da nota de serviço sai mesmo depois de o certificado ser removido', async (t) => {
  beforeMarch2027(t);
  const invoice = invoiceOf(await issueService('servico-teste-11'));
  await h.db.doc(`${S}/private_secrets/fiscalCertificate`).delete();
  const pdf = await call('GET', `${API}/services/${invoice.id}/pdf`);
  assert.deepEqual([pdf.status, pdf.buffer.subarray(0, 5).toString()], [200, '%PDF-'], pdf.text.slice(0, 200));
});

test('SER-12: a cota do plano barra serviço novo, mas não a repetição de um envio sem resposta', async (t) => {
  beforeMarch2027(t);
  h.gov.handler = (request, answer) => {
    answer();
    throw connectionLost(true);
  };
  assert.equal(invoiceOf(await issueService('servico-teste-12')).status, 'processing');
  goOnline();
  await h.db.doc(`organizations/${SYNTHETIC_ORG_1}/usageMeters/current`).set({ fiscalDocumentsCount: 1_000_000 }, { merge: true });
  const again = await issueService('servico-teste-12');
  assert.deepEqual([again.status, invoiceOf(again)?.status, h.gov.count('nfse-emitir')], [200, 'authorized', 1], again.text);
  assert.equal((await issueService('servico-teste-12b')).status, 403);
});

test('AMB-05: emitir pela tela uma venda que ficou pendente antes de a loja mudar também pede confirmação do destino', async () => {
  await setFiscal({ emissionPaused: true });
  const order = orderId(await sell({ issueFiscalDoc: '65', customerDocument: VALID_CPF }));
  await setFiscal({ emissionPaused: false });
  const issue = () => call('POST', '/api/fiscal/issue', { storeId: SYNTHETIC_STORE_1, orderOrSaleId: order, paymentMethod: 'dinheiro' });
  await call('PUT', `${API}/config`, { environment: 'producao' });
  const refused = await issue();
  assert.deepEqual([refused.status, refused.json?.error], [409, 'FISCAL_JOB_SCOPE_CHANGED'], refused.text);
  assert.match(String(refused.json?.message), /Pendências/);
  assert.deepEqual([h.gov.calls.length, (await listJobs()).length], [0, 1]);
  // De volta ao ambiente da venda, a tela emite normalmente.
  await call('PUT', `${API}/config`, { environment: 'homologacao' });
  assert.equal(((await issue()).json?.document as Json)?.status, 'authorized');
});

test('FIL-14: nota de produção sem resposta não sai da lista nem quando espera uma decisão', async (t) => {
  const dismiss = (id: string) => call('DELETE', `${API}/jobs/${id}`);
  const stop = async () => {
    const [job] = await listJobs();
    await h.db.doc(`fiscalJobs/${job.id}`).update({ status: 'needs_action' });
    return job.id;
  };
  // A de teste pode sair: ela não vale nada.
  goOffline(['autorizacao', 'consulta'], true);
  await sell({ issueFiscalDoc: '65' });
  assert.equal((await dismiss(await stop())).status, 200);

  await setFiscal({ environment: 'producao' });
  await sell({ issueFiscalDoc: '65' });
  const id = await stop();
  const refused = await dismiss(id);
  assert.deepEqual([refused.status, refused.json?.error], [409, 'FISCAL_JOB_IN_PROGRESS'], refused.text);

  // A SEFAZ não conhece o primeiro envio e recusa o novo: não há mais dúvida, e a loja pode desistir.
  goOnline();
  skipTime(t, 6);
  h.gov.onAuthorization((request) => authorizationReply('778', 'Rejeicao: Informado NCM inexistente', request.accessKey));
  await call('POST', `${API}/jobs/run`, { jobId: id });
  assert.equal((await listJobs())[0].lastErrorCode, '778');
  assert.equal((await dismiss(id)).status, 200);
});

test('CAN-05: nota de pedido cancelado que a SEFAZ não recebeu não é enviada de novo', async (t) => {
  await turnOn('issue');
  const order = await createOrder();
  await h.db.doc(`${S}/orders/${order}`).update({ status: 'pronto_retirada' });
  goOffline(['autorizacao', 'consulta'], true);
  await setStatus(order, 'entregue');
  await waitFor(() => records('fiscalDocuments')[0]?.status === 'pending_contingency');
  await h.db.doc(`${S}/orders/${order}`).update({ status: 'cancelado' });
  goOnline();
  const sent = h.gov.count('autorizacao');

  // Ela ainda pode aparecer na SEFAZ: a pendência espera e segue perguntando.
  const [job] = await listJobs();
  for (const minutes of [1, 12]) {
    skipTime(t, minutes);
    await call('POST', `${API}/jobs/run`, { jobId: job.id });
    assert.match((await listJobs())[0].lastError, /pedido foi cancelado.*ainda não reconhece/);
    assert.equal(records('fiscalDocuments')[0].status, 'pending_contingency');
  }

  skipTime(t, 25 * 60);
  await call('POST', `${API}/jobs/run`, { jobId: job.id });
  assert.deepEqual([h.gov.count('autorizacao'), h.gov.notes.size, (await listJobs()).length], [sent, 0, 0]);
  const note = records('fiscalDocuments')[0];
  assert.deepEqual([note.status, read(`orders/${order}`).fiscalDocStatus], ['rejected', 'rejected']);
  assert.match(String(note.friendlyError), /não recebeu/);
});

/** A SEFAZ autoriza, a resposta se perde e a consulta demora a mostrar a nota. */
function authorizeInSilence() {
  let isShown = false;
  h.gov.handler = async (request, answer) => {
    if (request.service === 'autorizacao') {
      await answer();
      throw connectionLost(true);
    }
    const found = h.gov.notes.get(request.accessKey);
    if (request.service !== 'consulta' || isShown || !found) return answer();
    h.gov.notes.delete(request.accessKey);
    const missing = answer();
    h.gov.notes.set(request.accessKey, found);
    return missing;
  };
  return { show: () => (isShown = true) };
}

test('CAN-06: nota de pedido cancelado que aparece tarde na SEFAZ é concluída e vira aviso para cancelar', async (t) => {
  await turnOn('issue');
  const cancelUnanswered = async () => {
    const order = await createOrder();
    await h.db.doc(`${S}/orders/${order}`).update({ status: 'pronto_retirada' });
    const sefaz = authorizeInSilence();
    await setStatus(order, 'entregue');
    await h.db.doc(`${S}/orders/${order}`).update({ status: 'cancelado' });
    return { order, ...sefaz };
  };
  const pending = async () => (await listJobs()).map((j) => [j.orderId, j.kind]);

  // Aparece doze minutos depois: a fila ainda está perguntando.
  const first = await cancelUnanswered();
  skipTime(t, 12);
  await runQueue();
  assert.deepEqual(await pending(), [[first.order, 'issue']]);
  first.show();
  skipTime(t, 12);
  await runQueue();
  assert.equal(read(`orders/${first.order}`).fiscalDocStatus, 'authorized');
  assert.deepEqual(await pending(), [[first.order, 'cancel_note']]);

  // Aparece depois de a loja ter lido que ela não valia: a consulta corrige.
  const second = await cancelUnanswered();
  skipTime(t, 25 * 60);
  await runQueue();
  const { fiscalDocId, fiscalDocStatus } = read(`orders/${second.order}`);
  assert.deepEqual([fiscalDocStatus, (await pending()).length], ['rejected', 1]);
  second.show();
  const res = await call('GET', `${API}/documents/${fiscalDocId}?refresh=true`);
  assert.equal((res.json?.document as Json).status, 'authorized', res.text);
  assert.match(String(read(`fiscalDocuments/${fiscalDocId}`).xmlContent), /<Signature.*<protNFe/s);
  assert.ok((await pending()).some(([order, kind]) => order === second.order && kind === 'cancel_note'));
});

test('AMB-06: nota de produção sem resposta é concluída em produção, mesmo com a loja de volta ao teste', async (t) => {
  await setFiscal({ environment: 'producao' });
  // A SEFAZ autoriza e a resposta se perde.
  h.gov.onAuthorization(async (_request, answer) => {
    await answer();
    throw connectionLost(true);
  });
  const sale = orderId(await sell({ issueFiscalDoc: '65' }));
  await call('PUT', `${API}/config`, { environment: 'homologacao' });
  goOnline();
  skipTime(t, 2);
  assert.deepEqual(await runQueue(), { processed: 1, authorized: 1 });
  const note = records('fiscalDocuments')[0];
  assert.deepEqual([note.status, note.environment, h.gov.count('autorizacao')], ['authorized', 'production', 1]);
  assert.deepEqual([read(`orders/${sale}`).fiscalDocStatus, (await listJobs()).length], ['authorized', 0]);
});

test('AMB-07: nota de produção que a SEFAZ não recebeu não é refeita sem a loja confirmar o destino', async (t) => {
  await setFiscal({ environment: 'producao' });
  goOffline(['autorizacao', 'consulta'], true);
  const sale = orderId(await sell({ issueFiscalDoc: '65' }));
  await call('PUT', `${API}/config`, { environment: 'homologacao' });
  goOnline();
  const sent = h.gov.count('autorizacao');
  skipTime(t, 2);
  await runQueue();
  assert.match((await listJobs())[0].lastError, /loja mudou.*ainda não reconhece/, 'logo depois do envio, ela ainda pode aparecer');
  skipTime(t, 25 * 60);
  await runQueue();
  const [job] = await listJobs();
  assert.deepEqual([h.gov.count('autorizacao'), job.status, job.lastErrorCode], [sent, 'needs_action', 'FISCAL_JOB_SCOPE_CHANGED']);
  assert.match(job.lastError, /em homologação, sem valor fiscal/);
  assert.equal(read(`orders/${sale}`).fiscalDocStatus, 'rejected');
  // Uma nota de teste não toma o lugar da de verdade: ela sai quando a loja volta à produção.
  await call('POST', `${API}/jobs/run`, { jobId: job.id, confirmedScope: job.askedScope });
  assert.deepEqual([h.gov.count('autorizacao'), (await listJobs()).length], [sent, 1]);
  await call('PUT', `${API}/config`, { environment: 'producao' });
  const [back] = await listJobs();
  await call('POST', `${API}/jobs/run`, { jobId: back.id, confirmedScope: back.askedScope });
  assert.deepEqual([h.gov.count('autorizacao'), (await listJobs()).length], [sent, 1], 'produção também precisa ser confirmada');
  await call('POST', `${API}/jobs/run`, { jobId: back.id, confirmedScope: (await listJobs())[0].askedScope });
  assert.deepEqual([readXmlTag(h.gov.lastNote, 'tpAmb'), read(`orders/${sale}`).fiscalDocStatus, (await listJobs()).length], ['1', 'authorized', 0]);
});

test('AMB-10: a loja que mudou decide o destino em minutos, e a nota enviada segue sendo conferida até outra sair', async (t) => {
  await setFiscal({ environment: 'producao' });
  goOffline(['autorizacao', 'consulta'], true);
  const sale = orderId(await sell({ issueFiscalDoc: '65' }));
  await call('PUT', `${API}/config`, { environment: 'homologacao' });
  goOnline();
  const sent = h.gov.count('autorizacao');
  skipTime(t, 12);
  await runQueue();
  const [job] = await listJobs();
  assert.deepEqual([job.status, job.lastErrorCode], ['needs_action', 'FISCAL_JOB_SCOPE_CHANGED']);
  assert.equal(read(`orders/${sale}`).fiscalDocStatus, 'pending_contingency');
  const asked = h.gov.count('consulta');
  await call('POST', `${API}/jobs/run`, { jobId: job.id, confirmedScope: job.askedScope });
  assert.deepEqual([h.gov.count('autorizacao'), h.gov.count('consulta'), (await listJobs()).length], [sent, asked + 1, 1]);

  // De volta ao destino em que a venda foi feita, a nota sai.
  await call('PUT', `${API}/config`, { environment: 'producao' });
  await call('POST', `${API}/jobs/run`, { jobId: job.id });
  assert.deepEqual([readXmlTag(h.gov.lastNote, 'tpAmb'), read(`orders/${sale}`).fiscalDocStatus, (await listJobs()).length], ['1', 'authorized', 0]);
});

test('FIL-15: nota enviada e não gravada é concluída mesmo com o automático desligado depois', async (t) => {
  await turnOn('issue');
  h.gov.onAuthorization((_request, answer) => {
    h.db.failNextCommitPathSubstring = `${S}/fiscalDocuments/`;
    return answer();
  });
  await sell();
  assert.deepEqual((await listJobs()).map((j) => [j.fiscalDocId, j.lastErrorCode]), [['', 'FISCAL_SAVE_FAILED']]);
  goOnline();
  await call('PUT', `${API}/automation/issue`, { enabled: false });
  skipTime(t, 5);
  assert.deepEqual(await runQueue(), { processed: 1, authorized: 1 });
  assert.deepEqual([h.gov.count('autorizacao'), records('fiscalDocuments')[0].status, (await listJobs()).length], [1, 'authorized', 0]);
});

test('FIL-16: processo atrasado não mexe na pendência que outro já resolveu', async (t) => {
  await turnOn('issue');
  await setFiscal({ emissionPaused: true });
  await sell();
  await setFiscal({ emissionPaused: false });
  skipTime(t, 2);
  const original = h.db.runTransaction.bind(h.db);
  t.after(() => (h.db.runTransaction = original));
  let release = () => {};
  const stuck = new Promise<void>((resolve) => (release = resolve));
  let isFirst = true;
  h.db.runTransaction = (async (run: Parameters<typeof original>[0]) => {
    if (isFirst && /otherLockRef/.test(run.toString())) {
      isFirst = false;
      await stuck;
      throw new Error('o banco caiu');
    }
    return original(run);
  }) as typeof original;
  const late = runQueue();
  await waitFor(() => !isFirst);
  skipTime(t, 4);
  assert.deepEqual(await runQueue(), { processed: 1, authorized: 1 });
  release();
  await late;
  assert.deepEqual([h.db.listEntries('fiscalJobs', false).length, h.gov.notes.size], [0, 1]);
});

test('FIL-17: a pendência guarda o destinatário e o modelo que foram mesmo enviados', async () => {
  await turnOn('issue');
  const id = await createOrder({ fulfillmentType: 'entrega', deliveryAddress: 'Rua Minas, 10', customerDocument: VALID_CPF, deliveryFiscalAddress: BELO_HORIZONTE });
  await h.db.doc(`${S}/orders/${id}`).update({ status: 'em_preparo' });
  goOffline(['autorizacao', 'consulta'], true);
  await setStatus(id, 'saiu_entrega');
  const stored = () => h.db.listEntries('fiscalJobs', false)[0].data as Json;
  await waitFor(() => stored().status === 'waiting' && Boolean(stored().fiscalDocId));
  const jobId = (await listJobs())[0].id;
  // A venda foi pedida em NFC-e e sem endereço, mas a NF-e já tinha saído pela tela de Pedidos.
  const { customerDocument: _document, customerAddress: _address, ...asked } = stored().request as Json;
  await h.db.doc(`fiscalJobs/${jobId}`).update({ request: { ...asked, model: '65' } });
  goOnline();
  h.gov.onAuthorization((request) => authorizationReply('778', 'Rejeicao: Informado NCM inexistente', request.accessKey));
  await call('POST', `${API}/jobs/run`, { jobId });
  assert.equal(stored().lastErrorCode, '778');
  const { model, customerDocument, customerAddress } = stored().request as Json;
  assert.deepEqual([model, customerDocument, (customerAddress as Json)?.uf], ['55', VALID_CPF, 'MG']);
});

test('SUS-01: loja suspensa não emite nota nova, mas a que já saiu é concluída', async (t) => {
  await turnOn('issue');
  h.gov.onAuthorization(async (_request, answer) => {
    await answer();
    throw connectionLost(true);
  });
  await sell();
  await setFiscal({ emissionPaused: true });
  await sell();
  await setFiscal({ emissionPaused: false });
  goOnline();
  await h.db.doc(S).update({ status: 'suspended' });
  skipTime(t, 5);
  assert.deepEqual(await runQueue(), { processed: 2, authorized: 1 });
  assert.equal(h.gov.count('autorizacao'), 1);
  await h.db.doc(S).update({ status: 'active' });
  assert.deepEqual((await listJobs()).map((j) => [j.status, j.lastErrorCode]), [['needs_action', 'FISCAL_STORE_SUSPENDED']]);
  assert.equal((await call('POST', `${API}/jobs/run`, {})).json?.authorized, 1);
});

test('FIL-18: a pausa também segura a nota que substituiria um envio perdido', async (t) => {
  await turnOn('issue');
  goOffline(['autorizacao', 'consulta'], true);
  await sell();
  goOnline();
  const sent = h.gov.count('autorizacao');
  await setFiscal({ emissionPaused: true });
  skipTime(t, 2);
  await runQueue();
  assert.match((await listJobs())[0].lastError, /está pausada, e a SEFAZ ainda não reconhece/);
  const waiting = async () => [h.gov.count('autorizacao'), (await listJobs()).map((j) => [j.status, j.lastErrorCode])];
  skipTime(t, 10);
  await runQueue();
  assert.deepEqual(await waiting(), [sent, [['waiting', 'FISCAL_NOTE_UNANSWERED']]]);
  skipTime(t, 25 * 60);
  await runQueue();
  assert.deepEqual(await waiting(), [sent, [['waiting', 'FISCAL_EMISSION_PAUSED']]]);
  assert.match(String(records('fiscalDocuments')[0].friendlyError), /não recebeu/);

  await setFiscal({ emissionPaused: false });
  skipTime(t, 60);
  await runQueue();
  assert.deepEqual([h.gov.count('autorizacao'), records('fiscalDocuments')[0].status, (await listJobs()).length], [sent + 1, 'authorized', 0]);
});

test('FIL-19: com o plano encerrado, o envio perdido é conferido, e outra nota espera o plano', async (t) => {
  await turnOn('issue');
  goOffline(['autorizacao', 'consulta'], true);
  await sell();
  goOnline();
  const sent = h.gov.count('autorizacao');
  const subscription = h.db.doc(`organizations/${SYNTHETIC_ORG_1}/subscriptions/current`);
  const before = (await subscription.get()).data() as Json;
  await subscription.update({ status: 'canceled', currentPeriodEnd: '2020-01-01', expirationEnforced: true });
  const { invalidateOrganizationEntitlementCache } = await import('../../server/entitlementGuard.ts');
  invalidateOrganizationEntitlementCache();
  skipTime(t, 2);
  await runQueue();
  assert.match((await listJobs())[0].lastError, /plano da loja não permite outra nota agora, e a SEFAZ ainda não reconhece/);
  skipTime(t, 25 * 60);
  await runQueue();
  const [job] = await listJobs();
  assert.deepEqual([h.gov.count('autorizacao'), job.status], [sent, 'needs_action']);
  await subscription.set(before);
  invalidateOrganizationEntitlementCache();
  await call('POST', `${API}/jobs/run`, {});
  assert.deepEqual([h.gov.count('autorizacao'), (await listJobs()).length], [sent + 1, 0]);
});

test('AMB-08: envio de produção sem resposta, seguido de recusa, é conferido em produção mesmo com a loja de volta ao teste', async (t) => {
  await setFiscal({ environment: 'producao' });
  // A SEFAZ autoriza a primeira, a resposta se perde e a nota demora a aparecer na consulta.
  h.gov.onAuthorization(async (_request, answer) => {
    await answer();
    throw connectionLost(true);
  });
  const sale = orderId(await sell({ issueFiscalDoc: '65' }));
  const [first] = [...h.gov.notes.keys()];
  const [job] = await listJobs();
  h.gov.handler = (request, answer) => {
    if (request.service === 'autorizacao') return authorizationReply('778', 'Rejeicao: Informado NCM inexistente', request.accessKey);
    if (request.service !== 'consulta') return answer();
    const note = h.gov.notes.get(first)!;
    h.gov.notes.delete(first);
    const missing = answer();
    h.gov.notes.set(first, note);
    return missing;
  };
  await call('POST', `${API}/jobs/run`, { jobId: job.id });
  assert.equal((await listJobs())[0].lastErrorCode, '778');

  await call('PUT', `${API}/config`, { environment: 'homologacao' });
  goOnline();
  skipTime(t, 6);
  const sent = h.gov.count('autorizacao');
  await call('POST', `${API}/jobs/run`, { jobId: job.id });
  const note = records('fiscalDocuments')[0];
  assert.deepEqual([note.status, note.environment, note.accessKey, h.gov.count('autorizacao')], ['authorized', 'production', first, sent]);
  assert.deepEqual([read(`orders/${sale}`).fiscalDocStatus, (await listJobs()).length], ['authorized', 0]);
});

test('AMB-09: nota de teste que chega atrasada não apaga a pendência nem o lugar da nota de produção', async (t) => {
  await turnOn('issue');
  await setFiscal({ emissionPaused: true });
  const sale = orderId(await sell());
  await setFiscal({ emissionPaused: false });
  const jobId = (await listJobs())[0].id;
  const setEnvironment = (environment: string) => call('PUT', `${API}/config`, { environment });
  // A loja viu o destino em produção, voltou ao teste e mandou a nota, que demora na SEFAZ.
  await setEnvironment('producao');
  await call('POST', `${API}/jobs/run`, { jobId });
  const { askedScope } = (await listJobs())[0];
  await setEnvironment('homologacao');
  let release = () => {};
  const stuck = new Promise<void>((resolve) => (release = resolve));
  h.gov.onAuthorization(async (request, answer) => {
    if (readXmlTag(request.xml, 'tpAmb') === '2') await stuck;
    const reply = answer();
    if (readXmlTag(request.xml, 'tpAmb') === '1') throw connectionLost(true);
    return reply;
  });
  const late = call('POST', `${API}/jobs/run`, { jobId });
  await waitFor(() => h.gov.count('autorizacao') === 1);

  // Enquanto isso, a loja confirma produção, e a nota de verdade sai sem resposta.
  await setEnvironment('producao');
  skipTime(t, 4);
  await call('POST', `${API}/jobs/run`, { jobId, confirmedScope: askedScope });
  const real = () => records('fiscalDocuments').find((d) => d.environment === 'production')!;
  assert.equal(real().status, 'pending_contingency');
  release();
  assert.equal((await late).status, 200);
  assert.deepEqual([h.db.listEntries('fiscalJobs', false).length, read(`orders/${sale}`).fiscalDocId], [1, real().id]);

  goOnline();
  skipTime(t, 2);
  await runQueue();
  assert.deepEqual([real().status, read(`orders/${sale}`).fiscalDocStatus, (await listJobs()).length], ['authorized', 'authorized', 0]);
});

/** Falha ou espera na hora em que a fila reserva a nota para enviar. */
function onClaim(t: TestContext, act: () => Promise<unknown>) {
  const original = h.db.runTransaction.bind(h.db);
  const restore = () => (h.db.runTransaction = original);
  t.after(restore);
  h.db.runTransaction = (async (run: Parameters<typeof original>[0]) => {
    if (/LEASE_MS/.test(run.toString())) await act();
    return original(run);
  }) as typeof original;
  return restore;
}

test('FIL-20: falha na emissão depois de gravar não faz a venda nem o pedido parecerem perdidos', async (t) => {
  await turnOn('issue');
  const order = await createOrder();
  await h.db.doc(`${S}/orders/${order}`).update({ status: 'pronto_retirada' });
  const restore = onClaim(t, () => Promise.reject(new Error('o banco caiu')));
  const sale = await sell();
  assert.deepEqual([sale.status, sale.json?.fiscalPending], [201, true], sale.text);
  assert.match(String(sale.json?.fiscalWarning), /Venda gravada.*Pendências/);
  assert.match(String((await setStatus(order, 'entregue')).fiscalMessage), /ainda não ficou pronta/);
  restore();
  assert.deepEqual(await runQueue(), { processed: 2, authorized: 2 });
});

test('FIL-21: venda cuja nota o relógio do servidor já está enviando responde que ela está a caminho', async (t) => {
  await turnOn('issue');
  let release = () => {};
  const slow = new Promise<void>((resolve) => (release = resolve));
  h.gov.onAuthorization(async (_request, answer) => {
    await slow;
    return answer();
  });
  let clock: Promise<unknown> | undefined;
  onClaim(t, async () => {
    if (clock) return;
    clock = runQueue();
    await waitFor(() => h.gov.count('autorizacao') === 1);
  });
  const sale = await sell();
  assert.deepEqual([sale.status, sale.json?.fiscalPending], [201, true], sale.text);
  assert.match(String(sale.json?.fiscalWarning), /continua sendo enviada/);
  release();
  await clock;
  assert.deepEqual([read(`orders/${orderId(sale)}`).fiscalDocStatus, h.gov.notes.size, (await listJobs()).length], ['authorized', 1, 0]);

  // Venda só com item fora da nota não tem o que esperar.
  await h.db.doc(`${S}/productVariants/item_a`).update({ excludeFromFiscal: true });
  const manual = await sell();
  assert.deepEqual([manual.status, manual.json?.fiscalPending], [201, false], manual.text);
  assert.match(String(manual.json?.fiscalWarning), /sem emissão fiscal/);
});

test('CAN-07: a nota autorizada, o pedido e o aviso de cancelamento não se separam quando o banco falha', async (t) => {
  await turnOn('issue');
  const unlinked = async () => {
    const order = await createOrder();
    await h.db.doc(`${S}/orders/${order}`).update({ status: 'pronto_retirada' });
    return order;
  };
  const jobsOf = async (order: string) => (await listJobs()).filter((j) => j.orderId === order).map((j) => j.kind);
  const failOnOrder = () => (h.db.failNextCommitPathSubstring = `${S}/orders/`);

  // O pedido é cancelado enquanto a SEFAZ responde, e o banco falha ao ligar a nota a ele.
  const first = await unlinked();
  h.gov.onAuthorization(async (_request, answer) => {
    await h.db.doc(`${S}/orders/${first}`).update({ status: 'cancelado' });
    failOnOrder();
    return answer();
  });
  await setStatus(first, 'entregue');
  goOnline();
  skipTime(t, 2);
  await runQueue();
  assert.deepEqual([read(`orders/${first}`).fiscalDocStatus, await jobsOf(first), h.gov.count('autorizacao')], ['authorized', ['cancel_note'], 1]);

  // A consulta da tela grava a autorização, e o banco falha antes de o pedido saber.
  const second = await unlinked();
  authorizeInSilence().show();
  await setStatus(second, 'entregue');
  await h.db.doc(`${S}/orders/${second}`).update({ status: 'cancelado' });
  failOnOrder();
  assert.equal((await call('GET', `${API}/documents/${read(`orders/${second}`).fiscalDocId}?refresh=true`)).status, 500);
  skipTime(t, 2);
  await runQueue();
  assert.deepEqual([read(`orders/${second}`).fiscalDocStatus, await jobsOf(second)], ['authorized', ['cancel_note']]);
});

test('RBAC-JOB-01: o caixa não força job de cancelamento nem de devolução via jobs/run', async () => {
  await h.db.doc(`fiscalJobs/${SYNTHETIC_STORE_1}__ord_cancel__cancel`).set({
    storeId: SYNTHETIC_STORE_1,
    orderId: 'ord_cancel',
    orderNumber: 'PED-901',
    kind: 'cancel_note',
    trigger: 'manual',
    status: 'needs_action',
    attempts: 0,
    createdAtMs: Date.now(),
  });
  await h.db.doc(`fiscalJobs/${SYNTHETIC_STORE_1}__ord_ret__dev`).set({
    storeId: SYNTHETIC_STORE_1,
    orderId: 'ord_ret',
    orderNumber: 'DEV-901',
    kind: 'issue',
    trigger: 'manual',
    status: 'needs_action',
    attempts: 0,
    createdAtMs: Date.now(),
    request: { storeId: SYNTHETIC_STORE_1, orderOrSaleId: 'ord_ret', isReturn: true, model: '55' },
  });
  const cancelRes = await call('POST', `${API}/jobs/run`, { jobId: `${SYNTHETIC_STORE_1}__ord_cancel__cancel` }, 'cashierS1');
  assert.deepEqual([cancelRes.status, cancelRes.json?.error], [403, 'FISCAL_SALE_REQUIRED'], cancelRes.text);
  const retRes = await call('POST', `${API}/jobs/run`, { jobId: `${SYNTHETIC_STORE_1}__ord_ret__dev` }, 'cashierS1');
  assert.deepEqual([retRes.status, retRes.json?.error], [403, 'FISCAL_SALE_REQUIRED'], retRes.text);
});
