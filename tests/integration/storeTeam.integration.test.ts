/** Equipe da loja: convite que vale uma vez, limite do plano somando a empresa inteira e quem sai não volta sozinho. */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import { invalidateOrganizationEntitlementCache } from '../../server/entitlementGuard.ts';
import {
  startFiscalIntegrationHarness,
  SYNTHETIC_ORG_1,
  SYNTHETIC_STORE_1,
  SYNTHETIC_STORE_2,
  SYNTHETIC_TOKENS,
  type FiscalIntegrationHarness,
} from './harness.ts';

type Json = Record<string, unknown>;

let h: FiscalIntegrationHarness;

before(async () => {
  h = await startFiscalIntegrationHarness();
});
beforeEach(async () => {
  await h.resetAndSeed();
  // Essencial: até 5 pessoas. A loja de teste já tem dona, gerente, caixa e estoquista.
  await setPlan('essential');
});
after(() => h.close());

async function setPlan(planId: string, status = 'active') {
  await h.db.doc(`organizations/${SYNTHETIC_ORG_1}/subscriptions/current`).update({ planId, effectivePlanId: planId, status, addons: {} });
  invalidateOrganizationEntitlementCache();
}
const read = (path: string) => h.db.dumpDoc(path) as Json | undefined;
const team = (store: string) => `/api/stores/${store}/team`;
const invite = (email: string, role = 'cashier', token: string = SYNTHETIC_TOKENS.adminS1, store: string = SYNTHETIC_STORE_1) =>
  h.request('POST', `${team(store)}/invites`, { token, body: { email, role } });
const setInvite = (inviteId: string, active: boolean) =>
  h.request('PUT', `${team(SYNTHETIC_STORE_1)}/invites/${inviteId}`, { token: SYNTHETIC_TOKENS.adminS1, body: { active } });
const setMember = (uid: string, patch: Json, token: string = SYNTHETIC_TOKENS.adminS1) =>
  h.request('PUT', `${team(SYNTHETIC_STORE_1)}/members/${uid}`, { token, body: patch });
const accept = (token: string, inviteId: string) => h.request('POST', '/api/team/accept-invite', { token, body: { inviteId } });
const account = (uid: string, email: string, extra: Json = {}) => h.addAccount({ uid, email, name: `Pessoa ${uid}`, ...extra });
const invitedId = (res: { json: Json | null }) => String(res.json?.inviteId);
const seats = async (token: string = SYNTHETIC_TOKENS.adminS1) => {
  const { json } = await h.request('GET', `/api/org/billing?storeId=${SYNTHETIC_STORE_1}`, { token });
  return (json?.usage as Json).activeUsersCount;
};

test('EQP-01: caixa e outra empresa não convidam; e-mail e perfil são conferidos, e repetir o convite só troca o perfil', async () => {
  for (const token of [SYNTHETIC_TOKENS.stockistS1, SYNTHETIC_TOKENS.cashierS1, SYNTHETIC_TOKENS.adminS2]) {
    assert.equal((await invite('novo@x.com', 'cashier', token)).status, 403);
  }
  assert.equal((await invite('sem-arroba')).json?.error, 'TEAM_EMAIL_INVALID');
  for (const role of ['customer', 'super_admin', '']) assert.equal((await invite('novo@x.com', role)).json?.error, 'TEAM_ROLE_INVALID');

  const first = await invite('  Novo@X.com ');
  assert.equal(first.status, 201, first.text);
  const saved = read(`storeInvites/${invitedId(first)}`);
  assert.deepEqual([saved?.email, saved?.role, saved?.active, saved?.storeId], ['novo@x.com', 'cashier', true, SYNTHETIC_STORE_1]);
  const again = await invite('novo@x.com', 'manager');
  assert.equal(invitedId(again), invitedId(first));
  assert.equal(read(`storeInvites/${invitedId(first)}`)?.role, 'manager');
  assert.equal(await seats(), 5);

  const member = await invite('cashier.alpha@test.campopet.local');
  assert.deepEqual([member.status, member.json?.error], [409, 'TEAM_ALREADY_MEMBER']);
});

test('EQP-02: o limite do plano soma as lojas da empresa e os convites em aberto', async () => {
  const first = await invite('um@x.com');
  assert.equal(first.status, 201);
  const refused = await invite('dois@x.com');
  assert.deepEqual([refused.status, refused.json?.error], [403, 'PLAN_LIMIT_EXCEEDED']);
  assert.match(String(refused.json?.message), /5\/5 pessoas com acesso/);

  // Cancelar um convite ou desligar alguém abre a vaga; ligar de novo ocupa.
  assert.equal((await setInvite(invitedId(first), false)).status, 200);
  assert.equal(await seats(), 4);
  assert.equal((await invite('dois@x.com')).status, 201);
  assert.equal((await setInvite(invitedId(first), true)).json?.error, 'PLAN_LIMIT_EXCEEDED');
  assert.equal((await setMember('uid_stockist_s1', { active: false })).status, 200);
  assert.equal((await setInvite(invitedId(first), true)).status, 200);
  assert.equal((await setMember('uid_stockist_s1', { active: true })).json?.error, 'PLAN_LIMIT_EXCEEDED');
  assert.equal(read('users/uid_stockist_s1')?.active, false);

  // Quem trabalha na filial conta também.
  await h.db.doc('stores/filial_eqp').set({ ...read(`stores/${SYNTHETIC_STORE_1}`), name: 'Filial' });
  await h.db.doc('users/uid_filial').set({ uid: 'uid_filial', email: 'filial@x.com', displayName: 'F', role: 'cashier', storeId: 'filial_eqp', inviteId: '', active: true });
  assert.equal(await seats(), 6);
  const elsewhere = await invite('filial@x.com');
  assert.match(String(elsewhere.json?.message), /em outra loja da empresa/);

  await setPlan('pro');
  assert.equal((await setMember('uid_stockist_s1', { active: true })).status, 200);
});

test('EQP-03: dois convites ao mesmo tempo para a última vaga: só um passa', async () => {
  const results = await Promise.all([invite('um@x.com'), invite('dois@x.com')]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 403]);
  assert.equal(await seats(), 5);
});

test('EQP-04: o convite vale uma vez, só para o e-mail dele e só com o e-mail confirmado', async () => {
  const inviteId = invitedId(await invite('nova@x.com', 'stockist'));
  assert.equal((await accept(account('uid_outra', 'outra@x.com'), inviteId)).json?.error, 'INVITE_NOT_FOUND');
  assert.equal((await accept(account('uid_nova', 'nova@x.com', { email_verified: false }), inviteId)).status, 403);
  assert.equal((await accept(account('uid_nova', 'nova@x.com'), 'inv_inventado')).status, 404);

  const nova = account('uid_nova', 'Nova@X.com');
  const accepted = await accept(nova, inviteId);
  assert.equal(accepted.status, 200, accepted.text);
  const profile = accepted.json?.profile as Json;
  assert.deepEqual([profile.id, profile.role, profile.storeId, profile.active], ['uid_nova', 'stockist', SYNTHETIC_STORE_1, true]);
  const saved = read('users/uid_nova');
  assert.deepEqual([saved?.email, saved?.role, saved?.inviteId, saved?.displayName], ['nova@x.com', 'stockist', inviteId, 'Pessoa uid_nova']);
  assert.deepEqual([read(`storeInvites/${inviteId}`)?.active, read(`storeInvites/${inviteId}`)?.acceptedByUid], [false, 'uid_nova']);
  assert.equal(await seats(), 5);

  assert.equal((await accept(nova, inviteId)).json?.error, 'INVITE_NOT_FOUND');
  assert.equal((await setInvite(inviteId, true)).json?.error, 'INVITE_USED');
});

test('EQP-05: quem sai da equipe não volta pelo convite antigo, nem pelo que uma versão antiga deixou ligado', async () => {
  // A versão antiga aceitava o convite e deixava-o ligado.
  const old = { email: 'cashier.alpha@test.campopet.local', storeId: SYNTHETIC_STORE_1, storeName: 'Loja', role: 'cashier', active: true, createdByUid: 'x' };
  await h.db.doc('storeInvites/inv_usado').set(old);
  await h.db.doc('storeInvites/inv_segundo').set({ ...old, role: 'admin' });
  await h.db.doc('users/uid_cashier_s1').update({ inviteId: 'inv_usado' });
  assert.equal(await seats(), 5, 'o convite usado não ocupa vaga; o outro, sim');

  const out = await setMember('uid_cashier_s1', { role: 'customer' });
  assert.equal(out.status, 200, out.text);
  assert.equal(await seats(), 3);
  for (const id of ['inv_usado', 'inv_segundo']) {
    assert.equal(read(`storeInvites/${id}`)?.active, false);
    assert.equal((await accept(SYNTHETIC_TOKENS.cashierS1, id)).status, 404);
  }
  assert.equal(read('users/uid_cashier_s1')?.role, 'customer');

  // Quem já tinha saído antes da correção ficou com o convite ligado: ele não devolve o acesso.
  await h.db.doc('storeInvites/inv_usado').update({ active: true });
  assert.equal((await accept(SYNTHETIC_TOKENS.cashierS1, 'inv_usado')).json?.error, 'INVITE_NOT_FOUND');
  assert.equal(read('users/uid_cashier_s1')?.role, 'customer');

  // Um convite novo, sim.
  const back = await invite('cashier.alpha@test.campopet.local', 'stockist');
  assert.equal((await accept(SYNTHETIC_TOKENS.cashierS1, invitedId(back))).status, 200);
  assert.deepEqual([read('users/uid_cashier_s1')?.role, read('storeInvites/inv_usado')?.active], ['stockist', false]);
});

test('EQP-06: ninguém muda o próprio acesso nem o de pessoa de outra loja', async () => {
  assert.equal((await setMember('uid_admin_s1', { role: 'cashier' })).json?.error, 'TEAM_SELF');
  assert.equal((await setMember('uid_admin_s2', { active: false })).json?.error, 'TEAM_MEMBER_NOT_FOUND');
  assert.equal((await setMember('uid_customer_s1', { role: 'admin' })).json?.error, 'TEAM_MEMBER_NOT_FOUND');
  assert.equal((await setMember('uid_cashier_s1', { role: 'super_admin' })).json?.error, 'TEAM_ROLE_INVALID');
  assert.equal((await setMember('uid_cashier_s1', { role: 'manager' }, SYNTHETIC_TOKENS.managerS1)).status, 403);
  assert.equal(read('users/uid_admin_s2')?.active, true);

  await h.db.doc('storeInvites/inv_beta').set({ email: 'b@x.com', storeId: SYNTHETIC_STORE_2, storeName: 'Beta', role: 'admin', active: true, createdByUid: 'x' });
  assert.equal((await setInvite('inv_beta', false)).status, 404);
  assert.equal(read('storeInvites/inv_beta')?.active, true);

  assert.equal((await setMember('uid_cashier_s1', { role: 'manager' })).status, 200);
  assert.equal(read('users/uid_cashier_s1')?.role, 'manager');
  const audits = h.db.listEntries(`stores/${SYNTHETIC_STORE_1}/auditLogs`, false).map(({ data }) => String(data.summary));
  assert.ok(audits.some((summary) => summary.includes('Operador de Caixa para Gerente')), audits.join(' | '));
});

test('EQP-07: o plano que diminuiu não deixa entrar mais gente, e quem trabalha em outra empresa espera sair de lá', async () => {
  const inviteId = invitedId(await invite('nova@x.com'));
  await setPlan('starter');
  const full = await accept(account('uid_cheio', 'nova@x.com'), inviteId);
  assert.deepEqual([full.status, full.json?.error], [409, 'TEAM_FULL']);
  assert.equal(read('users/uid_cheio'), undefined);
  assert.equal(read(`storeInvites/${inviteId}`)?.active, true);

  await setPlan('pro');
  const busy = await invite('admin.beta@test.campopet.local', 'manager');
  assert.equal(busy.status, 201, 'a loja não fica sabendo que a pessoa trabalha em outra empresa');
  assert.equal((await accept(SYNTHETIC_TOKENS.adminS2, invitedId(busy))).json?.error, 'TEAM_ALREADY_STAFF');
  assert.equal(read('users/uid_admin_s2')?.storeId, SYNTHETIC_STORE_2);

  // Desligada pela outra empresa, entra nesta. Desligada desta, só volta quando a loja ligar o acesso.
  await h.db.doc('users/uid_admin_s2').update({ active: false });
  assert.equal((await accept(SYNTHETIC_TOKENS.adminS2, invitedId(busy))).status, 200);
  assert.deepEqual([read('users/uid_admin_s2')?.storeId, read('users/uid_admin_s2')?.role, read('users/uid_admin_s2')?.active], [SYNTHETIC_STORE_1, 'manager', true]);
  await setMember('uid_cashier_s1', { active: false });
  await h.db.doc('storeInvites/inv_sobra').set({ email: 'cashier.alpha@test.campopet.local', storeId: SYNTHETIC_STORE_1, storeName: 'Loja', role: 'admin', active: true, createdByUid: 'x' });
  assert.equal((await accept(SYNTHETIC_TOKENS.cashierS1, 'inv_sobra')).json?.error, 'TEAM_ALREADY_STAFF');
});

test('EQP-09: convite de cliente da loja de demonstração não ocupa vaga da equipe e continua valendo', async () => {
  await h.db.doc('storeInvites/inv_cliente').set({ email: 'visita@x.com', storeId: SYNTHETIC_STORE_1, storeName: 'Demo', role: 'customer', active: true, createdByUid: 'x' });
  assert.equal(await seats(), 4);
  assert.equal((await invite('nova@x.com')).status, 201);
  const visit = await accept(account('uid_visita', 'visita@x.com'), 'inv_cliente');
  assert.equal(visit.status, 200, visit.text);
  assert.deepEqual([read('users/uid_visita')?.role, read('users/uid_visita')?.storeId], ['customer', SYNTHETIC_STORE_1]);
  assert.equal(await seats(), 5);
});

test('EQP-08: plano vencido não convida, mas quem administra ainda entra para pagar', async () => {
  const inviteId = invitedId(await invite('dona@x.com', 'admin'));
  await setPlan('essential', 'canceled');
  assert.equal((await invite('outra@x.com')).json?.error, 'SUBSCRIPTION_INACTIVE');
  assert.equal((await accept(account('uid_dona', 'dona@x.com'), inviteId)).status, 200);
  assert.equal(read('users/uid_dona')?.role, 'admin');
});

test('EQP-10: dois proprietários que se tiram ao mesmo tempo não deixam a loja sem ninguém', async () => {
  const dois = await account('uid_admin2_s1', 'dono2@x.com');
  assert.equal((await accept(dois, invitedId(await invite('dono2@x.com', 'admin')))).status, 200);
  const results = await Promise.all([
    setMember('uid_admin2_s1', { active: false }),
    setMember('uid_admin_s1', { active: false }, dois),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 403], results.map((r) => r.text).join());
  const active = ['uid_admin_s1', 'uid_admin2_s1'].filter((uid) => read(`users/${uid}`)?.active);
  assert.equal(active.length, 1);
});

test('EQP-11: e-mail com maiúsculas, convite já usado por outro UID, super_admin e troca de organização', async () => {
  // Perfil legado com e-mail misto: convidar novamente recusa e desligar desativa os convites em minúsculas.
  await h.db.doc('users/uid_cashier_s1').update({ email: 'Cashier.Alpha@Test.CampoPet.Local' });
  await h.db.doc('storeInvites/inv_mix').set({
    email: 'cashier.alpha@test.campopet.local',
    storeId: SYNTHETIC_STORE_1,
    storeName: 'Loja',
    role: 'admin',
    active: true,
    createdByUid: 'x',
  });
  assert.equal((await invite('cashier.alpha@test.campopet.local', 'cashier')).json?.error, 'TEAM_ALREADY_MEMBER');
  assert.equal((await setMember('uid_cashier_s1', { role: 'customer' })).status, 200);
  assert.equal(read('storeInvites/inv_mix')?.active, false, 'convite em minúsculas é desligado mesmo com perfil em maiúsculas');
  assert.equal((await accept(SYNTHETIC_TOKENS.cashierS1, 'inv_mix')).status, 404);

  // Convite legado ainda ativo mas referenciado por outro membro ou com acceptedByUid não volta a valer.
  await h.db.doc('storeInvites/inv_legacy_used').set({
    email: 'outra@x.com',
    storeId: SYNTHETIC_STORE_1,
    storeName: 'Loja',
    role: 'cashier',
    active: true,
    acceptedByUid: 'uid_antigo',
    createdByUid: 'x',
  });
  assert.equal((await accept(account('uid_nova2', 'outra@x.com'), 'inv_legacy_used')).json?.error, 'INVITE_NOT_FOUND');

  await h.db.doc('storeInvites/inv_ref_used').set({
    email: 'cashier.alpha@test.campopet.local',
    storeId: SYNTHETIC_STORE_1,
    storeName: 'Loja',
    role: 'manager',
    active: true,
    createdByUid: 'x',
  });
  await h.db.doc('users/uid_cashier_s1').update({ inviteId: 'inv_ref_used' });
  assert.equal(
    (await accept(account('uid_nova_conta_mesmo_email', 'cashier.alpha@test.campopet.local'), 'inv_ref_used')).json?.error,
    'INVITE_NOT_FOUND',
  );

  // Conta super_admin não aceita convite de loja.
  const supInvite = invitedId(await invite('sup@x.com', 'admin'));
  assert.equal((await accept(account('uid_sup', 'sup@x.com', { super_admin: true }), supInvite)).status, 403);

  // Ex-funcionário de outra empresa atualiza organizationId ao entrar nesta.
  await setPlan('pro');
  await h.db.doc('users/uid_admin_s2').update({ active: false, organizationId: 'org_antiga' });
  const moveInvite = invitedId(await invite('admin.beta@test.campopet.local', 'manager'));
  assert.equal((await accept(SYNTHETIC_TOKENS.adminS2, moveInvite)).status, 200);
  assert.equal(read('users/uid_admin_s2')?.organizationId, SYNTHETIC_ORG_1);
});

test('EQP-12: nem super_admin consegue deixar a organização sem nenhum admin ativo', async () => {
  const { updateMember } = await import('../../server/storeTeam.ts');
  const store = { id: SYNTHETIC_STORE_1, ...read(`stores/${SYNTHETIC_STORE_1}`) } as Parameters<typeof updateMember>[0];
  await assert.rejects(
    () => updateMember(store, 'uid_admin_s1', { active: false }, { uid: 'uid_super', email: 'super@x.com', role: 'super_admin' }),
    (err: { code?: string; statusCode?: number }) => err.code === 'TEAM_LAST_ADMIN' && err.statusCode === 409,
  );
});

test('EQP-13: setInvite valida boolean, recusa convite vencido ou de quem já está na equipe e não cobra vaga de cliente', async () => {
  const firstId = invitedId(await invite('um@x.com', 'cashier'));
  // active ausente ou não-booleano não cancela silenciosamente.
  const bad = await h.request('PUT', `${team(SYNTHETIC_STORE_1)}/invites/${firstId}`, {
    token: SYNTHETIC_TOKENS.adminS1,
    body: { active: 'true' },
  });
  assert.equal(bad.status, 400);
  assert.equal(read(`storeInvites/${firstId}`)?.active, true);

  // Convite vencido não pode ser reativado.
  await setInvite(firstId, false);
  await h.db.doc(`storeInvites/${firstId}`).update({ expiresAt: { toMillis: () => Date.now() - 60_000 } });
  assert.deepEqual([(await setInvite(firstId, true)).status, (await setInvite(firstId, true)).json?.error], [409, 'INVITE_EXPIRED']);

  // Convite antigo cancelado de quem já entrou na equipe não pode ser reativado.
  await h.db.doc('storeInvites/inv_cancelado_staff').set({
    email: 'cashier.alpha@test.campopet.local',
    storeId: SYNTHETIC_STORE_1,
    storeName: 'Loja',
    role: 'cashier',
    active: false,
    createdByUid: 'x',
  });
  const staffAgain = await setInvite('inv_cancelado_staff', true);
  assert.deepEqual([staffAgain.status, staffAgain.json?.error], [409, 'TEAM_ALREADY_MEMBER']);

  // Convite de cliente pode ser reativado mesmo com todas as vagas da equipe ocupadas.
  assert.equal((await invite('vaga5@x.com', 'cashier')).status, 201);
  assert.equal(await seats(), 5);
  await h.db.doc('storeInvites/inv_cliente_off').set({
    email: 'cliente@x.com',
    storeId: SYNTHETIC_STORE_1,
    storeName: 'Loja',
    role: 'customer',
    active: false,
    createdByUid: 'x',
  });
  assert.equal((await setInvite('inv_cliente_off', true)).status, 200);
  assert.equal(await seats(), 5);
});
