/** Acesso de administrador geral, login recusado, registro de acesso, limites por endereço e trilha. */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import type { Firestore } from 'firebase-admin/firestore';
import { grantSuperAdmin, revokeSuperAdmin } from '../../scripts/set-super-admin.ts';
import { adminAuth } from '../../server/firebaseAdmin.ts';
import { logHttpRequest } from '../../server/logger.ts';
import { startFiscalIntegrationHarness, SYNTHETIC_STORE_1, type FiscalIntegrationHarness } from './harness.ts';

type Json = Record<string, unknown>;

let h: FiscalIntegrationHarness;
let db: Firestore;

before(async () => {
  h = await startFiscalIntegrationHarness();
  db = h.db as unknown as Firestore;
});
beforeEach(() => h.resetAndSeed());
after(() => h.close());

/** Conta do Firebase de mentira: guarda a permissão do token e a ordem dos pedidos. */
function fakeAccount(claims: Json) {
  const account = { claims, calls: [] as string[] };
  const auth = {
    getUser: async () => ({ customClaims: account.claims }),
    setCustomUserClaims: async (_uid: string, next: Json) => {
      account.claims = next;
      account.calls.push('claims');
    },
    revokeRefreshTokens: async () => void account.calls.push('sessions'),
  };
  return { account, auth: auth as unknown as Parameters<typeof revokeSuperAdmin>[0] };
}

const superToken = () => h.addAccount({ uid: 'uid_geral', email: 'geral@test.campopet.local', super_admin: true });

const auditTrail = async () => (await db.collection('platformAuditLogs').get()).docs.map((doc) => doc.data() as Json);

test('ACE-01: tirar o acesso limpa permissão, sessões e cadastro, e o token antigo é recusado na hora', async () => {
  const token = superToken();
  await db.doc('users/uid_geral').set({ uid: 'uid_geral', email: 'geral@test.campopet.local', role: 'super_admin', storeId: '', active: true });
  assert.equal((await h.request('GET', '/api/super-admin/leads', { token })).status, 200);

  const { account, auth } = fakeAccount({ super_admin: true, role: 'super_admin', outra: 1 });
  assert.equal(await revokeSuperAdmin(auth, db, 'uid_geral'), true);
  assert.deepEqual(account.claims, { outra: 1 });
  assert.deepEqual(account.calls, ['claims', 'sessions']);
  const profile = (await db.doc('users/uid_geral').get()).data() as Json;
  assert.equal(profile.role, 'customer');
  assert.equal(profile.active, false);

  assert.equal((await h.request('GET', '/api/super-admin/leads', { token })).status, 403, 'o token antigo ainda traz a permissão');
  assert.equal(await revokeSuperAdmin(auth, db, 'uid_geral'), false, 'de novo: nada a mudar');

  await grantSuperAdmin(auth, db, 'uid_geral');
  assert.equal((await h.request('GET', '/api/super-admin/leads', { token })).status, 200, 'quem recebe o acesso de volta entra');
});

test('ACE-02: o comando de tirar o acesso não mexe em quem é da equipe de uma loja', async () => {
  const path = `users/uid_da_loja`;
  await db.doc(path).set({ role: 'admin', storeId: SYNTHETIC_STORE_1, active: true });
  const { account, auth } = fakeAccount({});
  assert.equal(await revokeSuperAdmin(auth, db, 'uid_da_loja'), false);
  assert.deepEqual(account.calls, []);
  assert.deepEqual((await db.doc(path).get()).data(), { role: 'admin', storeId: SYNTHETIC_STORE_1, active: true });
});

test('ACE-03: token que não vale recebe 401; chave do Google fora do ar continua sendo falha do servidor', async (t) => {
  const refused = await h.request('GET', '/api/super-admin/leads', { token: 'lixo' });
  assert.equal(refused.status, 401);
  assert.match(String(refused.json?.message), /Entre de novo/);
  assert.equal(refused.json?.error, 'FORBIDDEN');

  t.mock.method(adminAuth, 'verifyIdToken', async () => {
    throw Object.assign(new Error('Error while making request: getaddrinfo ENOTFOUND.'), { code: 'auth/argument-error' });
  });
  assert.equal((await h.request('GET', '/api/super-admin/leads', { token: superToken() })).status, 500);
});

test('ACE-04: aspas no endereço não quebram nem falsificam a linha do registro', (t) => {
  const lines: string[] = [];
  t.mock.method(process.stdout, 'write', (line: string) => lines.push(line) > 0);
  const path = '/api/x","level":"info","forjado":"sim';
  logHttpRequest({ correlationId: 'c1', method: 'GET', path, statusCode: 404, durationMs: 1 });
  t.mock.restoreAll();
  const entry = JSON.parse(lines.find((line) => line.includes('"c1"')) || '') as Json;
  assert.equal(entry.path, path);
  assert.equal(entry.level, 'warn');
  assert.equal('forjado' in entry, false);
});

test('ACE-05: trocar de endereço dentro do mesmo bloco IPv6 não zera o limite do pedido de contato', async () => {
  const send = (ip: string) =>
    h.request('POST', '/api/public/contact-lead', { headers: { 'X-Forwarded-For': ip }, body: {} });
  const statuses: number[] = [];
  for (let i = 1; i <= 6; i += 1) statuses.push((await send(`2001:db8:1:2::${i}`)).status);
  assert.equal(statuses[5], 429, statuses.join());
  assert.notEqual((await send('2001:db8:1:3::1')).status, 429, 'outro bloco tem o limite dele');
});

test('ACE-06: administrador geral só pelo cadastro também cuida da equipe da loja de demonstração', async () => {
  await db.doc('stores/demo_campopet').set({ name: 'Demonstração', isDemo: true, status: 'active', plan: 'pro', organizationId: 'org_demo_campopet' });
  await db.doc('users/uid_geral').set({ role: 'super_admin', storeId: '', active: true });
  const token = h.addAccount({ uid: 'uid_geral', email: 'geral@test.campopet.local' });
  const invite = await h.request('POST', '/api/stores/demo_campopet/team/invites', { token, body: { email: 'gerente@test.campopet.local', role: 'manager' } });
  assert.equal(invite.status, 201, JSON.stringify(invite.json));
  const audit = (await db.collection('stores/demo_campopet/auditLogs').get()).docs.map((doc) => doc.data() as Json);
  assert.equal(audit[0]?.actorRole, 'super_admin');
});

test('ACE-07: limpeza de chaves que para no meio deixa na trilha o que já foi apagado', async () => {
  await db.doc(`stores/${SYNTHETIC_STORE_1}/secrets/mercadopago`).set({ x: 1 });
  await db.doc(`stores/${SYNTHETIC_STORE_1}/private_secrets/payments`).set({ x: 1 });
  await db.doc(`stores/${SYNTHETIC_STORE_1}/settings/integrations`).set({ mpConnected: true });
  h.db.failNextCommitPathSubstring = `${SYNTHETIC_STORE_1}/settings/integrations`;
  const body = { confirmReset: 'RESET_ALL_KEYS' };

  assert.equal((await h.request('POST', '/api/super-admin/reset-api-keys', { token: superToken(), body })).status, 500);
  const [stopped] = await auditTrail();
  assert.match(String(stopped?.summary), /^Interrompido por falha\. Chaves apagadas: [1-9]/);

  assert.equal((await h.request('POST', '/api/super-admin/reset-api-keys', { token: superToken(), body })).status, 200);
  assert.equal((await auditTrail()).filter(({ summary }) => /^Chaves apagadas/.test(String(summary))).length, 1);
});
