/** Separação por cargo: cada rota da loja, com cada cargo, conforme `src/lib/permissions.ts`. */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { ROLES_WITH, type Permission } from '../../src/lib/permissions.ts';
import type { UserRole } from '../../src/types/domain.ts';
import { startFiscalIntegrationHarness, SYNTHETIC_ADDRESS, SYNTHETIC_ORG_1, SYNTHETIC_STORE_1, SYNTHETIC_STORE_2, SYNTHETIC_TOKENS } from './harness.ts';

type Harness = Awaited<ReturnType<typeof startFiscalIntegrationHarness>>;
let h: Harness;
before(async () => { h = await startFiscalIntegrationHarness(); });
after(async () => { await h.close(); });
beforeEach(async () => { await h.resetAndSeed(); });

const TOKENS: Partial<Record<UserRole, string>> = {
  admin: SYNTHETIC_TOKENS.adminS1,
  manager: SYNTHETIC_TOKENS.managerS1,
  cashier: SYNTHETIC_TOKENS.cashierS1,
  stockist: SYNTHETIC_TOKENS.stockistS1,
  customer: SYNTHETIC_TOKENS.customerS1,
};
const S = `/api/stores/${SYNTHETIC_STORE_1}`;
const store = { storeId: SYNTHETIC_STORE_1 };

/** Pedidos com dados inválidos de propósito: quem tem o cargo passa da porta e recebe outro erro, sem mudar nada. */
const ROUTES: Array<[Permission, 'GET' | 'POST' | 'PUT' | 'DELETE', string, Record<string, unknown>?]> = [
  ['sell', 'POST', '/api/registers/open', { ...store, openingFloatBrl: -1 }],
  ['sell', 'POST', '/api/registers/reg_x/movement', { ...store, type: 'x' }],
  ['sell', 'POST', '/api/registers/reg_x/close', store],
  ['sell', 'POST', '/api/pdv/sync-sale', { ...store, clientTransactionId: 'pdv_cargo_teste_00000001', registerSessionId: 'reg_x', items: [], paymentMethod: 'dinheiro' }],
  ['sell', 'POST', `${S}/payments/pdv-pix`, {}],
  ['sell', 'GET', `${S}/fiscal/documents`],
  ['sell', 'GET', `${S}/fiscal/documents/nao_existe`],
  ['sell', 'GET', `${S}/fiscal/jobs`],
  ['sell', 'GET', `${S}/fiscal/alerts`],
  ['settleCredit', 'GET', `${S}/open-credit`],
  ['settleCredit', 'POST', '/api/financial/entries/nao_existe/settle', { ...store, paymentMethod: 'pix' }],
  ['finance', 'POST', '/api/financial/entries', { ...store, amountBrl: 0 }],
  ['receiveNotes', 'GET', `${S}/fiscal/inbound/search`],
  ['receiveNotes', 'POST', `${S}/stock/purchases/preview`, {}],
  ['receiveNotes', 'POST', `${S}/stock/purchases`, {}],
  ['receiveNotes', 'GET', `${S}/notifications`],
  ['manageNotes', 'GET', `${S}/fiscal/documents/monthly-xml?month=invalido`],
  ['manageNotes', 'GET', `${S}/fiscal/return-source/nao_existe`],
  ['manageNotes', 'POST', '/api/fiscal/cancel', { ...store, fiscalDocId: 'nao_existe', reason: 'x' }],
  ['manageNotes', 'POST', '/api/fiscal/cce', { ...store, fiscalDocId: 'nao_existe', correction: 'x' }],
  ['manageNotes', 'POST', '/api/fiscal/inutilize', store],
  ['manageNotes', 'POST', `${S}/fiscal/services`, {}],
  ['editCatalog', 'GET', `${S}/fiscal/tax-setup`],
  ['team', 'POST', `${S}/team/invites`, { email: 'invalido', role: 'cashier' }],
  ['ownStore', 'PUT', `${S}/fiscal/config`, { environment: 'invalido' }],
  ['manageNotes', 'PUT', `${S}/fiscal/automation/invalido`, {}],
  ['manageNotes', 'POST', `${S}/fiscal/certificate`, {}],
  ['ownStore', 'DELETE', `${S}/fiscal/certificate`],
  ['ownStore', 'POST', `${S}/fiscal/automation/issue/term`, {}],
  ['ownStore', 'GET', `${S}/fiscal/setup`],
  ['ownStore', 'PUT', `${S}/fiscal/tax-setup`, {}],
  ['ownStore', 'GET', `${S}/payments/providers`],
  ['ownStore', 'PUT', `${S}/payments/config`, { providerId: 'invalido' }],
  ['ownStore', 'POST', `${S}/payments/test-connection`, { providerId: 'invalido' }],
  ['ownStore', 'POST', '/api/pro/stores', { sourceStoreId: SYNTHETIC_STORE_1 }],
  ['ownStore', 'POST', '/api/pro/stock-transfer', { sourceStoreId: SYNTHETIC_STORE_1, targetStoreId: 'filial_x', variantId: 'v', quantity: 1 }],
];

for (const [permission, method, path, body] of ROUTES) {
  test(`CARGO-10: ${permission}: ${method} ${path.replace(S, '/api/stores/:id')}`, async () => {
    for (const [role, token] of Object.entries(TOKENS)) {
      const res = await h.request(method, path, { token, ...(body ? { body } : {}) });
      assert.notEqual(res.status, 401, `${role}: a rota pede outra entrada`);
      const code = (res.json as { error?: string } | null)?.error;
      const isRefused = res.status === 403 && code === 'FORBIDDEN';
      const isAllowed = ROLES_WITH[permission].includes(role as UserRole);
      assert.equal(isRefused, !isAllowed, `${role}: ${res.status} ${code}`);
    }
    const outsider = await h.request(method, path, { token: SYNTHETIC_TOKENS.adminS2, ...(body ? { body } : {}) });
    assert.equal(outsider.status, 403, 'o dono de outra empresa não entra');
  });
}

const entry = (id: string, data: Record<string, unknown>) =>
  h.db.doc(`stores/${SYNTHETIC_STORE_1}/financialEntries/${id}`).set({
    organizationId: SYNTHETIC_ORG_1, storeId: SYNTHETIC_STORE_1, category: 'x', description: 'Crediário PDV-1', counterpartyName: 'Maria da Silva',
    paymentMethod: 'crediario', amountBrl: 50, dueDate: '2027-01-10', status: 'pendente', createdByUid: 'uid_admin_s1', ...data,
  });

test('CARGO-11: o caixa acha o fiado pelo nome, pelo CPF ou pelo telefone e vê o nome do cliente', async () => {
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/customers/cli_maria`).set({ name: 'Maria da Silva', document: '529.982.247-25', whatsapp: '(17) 99888-7766' });
  await entry('fin_maria', { type: 'crediario', customerId: 'cli_maria' });
  await entry('fin_joao', { type: 'crediario', counterpartyName: 'João Souza', description: 'Crediário PDV-2', dueDate: '2027-01-05' });
  await entry('fin_pago', { type: 'crediario', status: 'pago' });
  await entry('fin_aluguel', { type: 'pagar', counterpartyName: 'Imobiliária' });
  const list = async (q = '') => {
    const res = await h.request('GET', `${S}/open-credit?q=${encodeURIComponent(q)}`, { token: SYNTHETIC_TOKENS.cashierS1 });
    assert.equal(res.status, 200);
    return res.json as { entries: Array<Record<string, unknown>>; total: number };
  };
  const all = await list();
  assert.deepEqual(all.entries.map((e) => e.id), ['fin_joao', 'fin_maria'], 'só fiado em aberto, do vencimento mais antigo ao mais novo');
  assert.deepEqual(all.entries[1], { id: 'fin_maria', customerName: 'Maria da Silva', description: 'Crediário PDV-1', amountBrl: 50, dueDate: '2027-01-10' });
  for (const q of ['silva maria', '52998224725', '99888-7766']) {
    assert.deepEqual((await list(q)).entries.map((e) => e.id), ['fin_maria'], q);
  }
  assert.equal((await list('ninguém')).total, 0);
});

test('CARGO-12: o caixa dá baixa no fiado, e não em outra conta', async () => {
  await entry('fin_fiado', { type: 'crediario' });
  await entry('fin_pagar', { type: 'pagar' });
  await entry('fin_receber', { type: 'receber' });
  const settle = (id: string, token: string) =>
    h.request('POST', `/api/financial/entries/${id}/settle`, { token, body: { ...store, paymentMethod: 'pix' } });
  assert.equal((await settle('fin_fiado', SYNTHETIC_TOKENS.cashierS1)).status, 200);
  assert.equal((await settle('fin_pagar', SYNTHETIC_TOKENS.cashierS1)).status, 403);
  assert.equal((await settle('fin_receber', SYNTHETIC_TOKENS.cashierS1)).status, 403);
  assert.equal(h.db.dumpDoc(`stores/${SYNTHETIC_STORE_1}/financialEntries/fin_pagar`)?.status, 'pendente');
  assert.equal((await settle('fin_pagar', SYNTHETIC_TOKENS.managerS1)).status, 200);
});

test('CARGO-13: o caixa emite só a nota de uma venda registrada', async () => {
  const body = { orderOrSaleId: 'venda_que_nao_existe', paymentMethod: 'dinheiro', items: [] };
  for (const path of [`${S}/fiscal/nfce/emit`, `${S}/fiscal/nfe/emit`, '/api/fiscal/issue']) {
    const send = (extra: Record<string, unknown>, token: string) => h.request('POST', path, { token, body: { ...store, ...body, ...extra } });
    const code = async (extra: Record<string, unknown>, token: string) => ((await send(extra, token)).json as { error?: string }).error;
    assert.equal(await code({}, SYNTHETIC_TOKENS.cashierS1), 'FISCAL_SALE_REQUIRED', path);
    assert.notEqual(await code({}, SYNTHETIC_TOKENS.managerS1), 'FISCAL_SALE_REQUIRED', path);
    assert.equal(await code({}, SYNTHETIC_TOKENS.stockistS1), 'FORBIDDEN', path);
    await h.db.doc(`stores/${SYNTHETIC_STORE_1}/orders/venda_ok`).set({ status: 'entregue', customerName: 'Maria', totalBrl: 1 });
    assert.notEqual(await code({ orderOrSaleId: 'venda_ok' }, SYNTHETIC_TOKENS.cashierS1), 'FISCAL_SALE_REQUIRED', path);
    if (path.endsWith('nfe/emit')) {
      assert.equal(await code({ orderOrSaleId: 'venda_ok', isReturn: true }, SYNTHETIC_TOKENS.cashierS1), 'FISCAL_SALE_REQUIRED');
    }
  }
});

test('CARGO-14: o gerente cuida de caixas e estoquistas da loja, e não sobe ninguém', async () => {
  const manager = SYNTHETIC_TOKENS.managerS1;
  const invite = (role: string, email = 'novo@exemplo.com', token: string = manager) => h.request('POST', `${S}/team/invites`, { token, body: { email, role } });
  const member = (uid: string, body: Record<string, unknown>) => h.request('PUT', `${S}/team/members/${uid}`, { token: manager, body });
  await h.db.doc(`organizations/${SYNTHETIC_ORG_1}/subscriptions/current`).update({ planId: 'pro', effectivePlanId: 'pro' }).catch(() => undefined);

  assert.equal((await invite('cashier')).status, 201);
  assert.equal((await invite('manager', 'outro@exemplo.com')).status, 403);
  assert.equal((await invite('admin', 'outro@exemplo.com')).status, 403);
  // Convite de gerente feito pelo dono: o gerente não troca nem cancela.
  const owned = (await invite('manager', 'gerente2@exemplo.com', SYNTHETIC_TOKENS.adminS1)).json as { inviteId: string };
  assert.equal((await invite('cashier', 'gerente2@exemplo.com')).status, 403);
  assert.equal((await h.request('PUT', `${S}/team/invites/${owned.inviteId}`, { token: manager, body: { active: false } })).status, 403);

  assert.equal((await member('uid_cashier_s1', { role: 'stockist' })).status, 200);
  assert.equal((await member('uid_cashier_s1', { role: 'manager' })).status, 403);
  assert.equal((await member('uid_cashier_s1', { active: false })).status, 200);
  assert.equal((await member('uid_admin_s1', { active: false })).status, 403);
  assert.equal((await member('uid_admin_s1', { role: 'cashier' })).status, 403);
  assert.equal(h.db.dumpDoc('users/uid_admin_s1')?.role, 'admin');
  assert.equal((await h.request('POST', `/api/stores/${SYNTHETIC_STORE_2}/team/invites`, { token: manager, body: { email: 'x@exemplo.com', role: 'cashier' } })).status, 403);
});

test('CARGO-15: só o dono recebe cobranças, preço e dados da empresa no plano', async () => {
  await h.db.doc(`organizations/${SYNTHETIC_ORG_1}`).update({ ownerEmail: 'dona@exemplo.com', primaryCnpj: '11222333000181' });
  await h.db.doc(`organizations/${SYNTHETIC_ORG_1}/subscriptions/current`).set(
    { mpPreapprovalId: 'preapproval-secreto-1234', mpLastPaymentId: 'pay_1', chainId: 'fat_1', contractId: 'ctr_1' }, { merge: true });
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}`).set({ ownerEmail: 'dona@exemplo.com', contactPhone: '17998887766' }, { merge: true });
  const read = async (token: string) => (await h.request('GET', `/api/org/billing?storeId=${SYNTHETIC_STORE_1}`, { token })).json as {
    organization: Record<string, unknown>; subscription: Record<string, unknown>; transferTargets: unknown[]; usage: Record<string, unknown>;
    stores: Array<Record<string, unknown>>;
  };
  assert.equal((await read(SYNTHETIC_TOKENS.adminS1)).organization.ownerEmail, 'dona@exemplo.com');
  for (const token of [SYNTHETIC_TOKENS.managerS1, SYNTHETIC_TOKENS.cashierS1, SYNTHETIC_TOKENS.stockistS1]) {
    const plan = await read(token);
    assert.equal(plan.organization.ownerEmail, undefined);
    assert.equal(plan.organization.primaryCnpj, undefined);
    assert.equal('monthlyRecurringBrl' in plan.subscription, false);
    for (const field of ['mpLastPaymentId', 'chainId', 'contractId']) assert.equal(field in plan.subscription, false, field);
    assert.equal(plan.subscription.mpPreapprovalId, '••••••••1234', 'o aviso ainda sabe que há cobrança no cartão');
    assert.deepEqual(plan.transferTargets, []);
    assert.deepEqual(plan.stores.map((s) => Object.keys(s).sort()), [['id', 'name']]);
  }
});

test('CARGO-17: caixa e estoquista sabem se a nota sai, sem telefone, endereço, certificado nem quem assinou', async () => {
  const settings = h.db.doc(`stores/${SYNTHETIC_STORE_1}/settings/fiscal`);
  const signed = { enabled: true, acceptedByName: 'Dona Assinante', acceptedAt: '2026-12-01T00:00:00.000Z' };
  await settings.set({ phone: '17998887766', automation: { issue: signed, inbound: signed } }, { merge: true });
  const read = (path: string, token: string) => h.request('GET', `${S}/${path}`, { token });
  for (const token of [SYNTHETIC_TOKENS.adminS1, SYNTHETIC_TOKENS.managerS1]) {
    const config = (await read('fiscal/config', token)).json?.config as { phone: string; certificate: { subject: string } };
    assert.equal(config.phone, '17998887766');
    assert.notEqual(config.certificate.subject, '');
  }
  for (const token of [SYNTHETIC_TOKENS.cashierS1, SYNTHETIC_TOKENS.stockistS1]) {
    const res = await read('fiscal/config', token);
    const config = res.json?.config as Record<string, unknown> & { certificate: Record<string, unknown>; address: object };
    assert.equal(res.text.includes('Dona Assinante'), false);
    assert.equal(config.phone, '');
    assert.equal(config.stateRegistration, '');
    assert.deepEqual([...new Set(Object.values(config.address))], ['']);
    assert.equal(config.certificate.installed, true);
    assert.deepEqual([config.certificate.subject, config.certificate.thumbprint], ['', '']);
    assert.equal(config.taxSetup, null);
  }
  assert.equal((await read('notifications', SYNTHETIC_TOKENS.managerS1)).text.includes('Dona Assinante'), true);
  assert.equal((await read('notifications', SYNTHETIC_TOKENS.stockistS1)).text.includes('Dona Assinante'), false);
});

test('CARGO-18: a nota emitida pelo caixa leva só os itens e o valor da venda', async () => {
  const line = { productId: 'prod_racao_01', variantId: 'var_racao_01', productName: 'Ração', label: '15 kg', qty: 1, unitPrice: 150 };
  const forged = {
    paymentMethod: 'pix', items: [{ ...line, name: 'Ração', qty: 9 }], freightBrl: 500, additionsBrl: 300, discountBrl: 100, operationNature: 'OUTRA OPERACAO',
    customerName: 'Empresa Teste', customerDocument: '52998224725', customerAddress: SYNTHETIC_ADDRESS,
  };
  const order = (id: string, data: Record<string, unknown>) =>
    h.db.doc(`stores/${SYNTHETIC_STORE_1}/orders/${id}`).set({ status: 'entregue', customerName: 'Consumidor Final', paymentMethod: 'pix', ...data });
  const routes = [`${S}/fiscal/nfce/emit`, `${S}/fiscal/nfe/emit`, '/api/fiscal/issue'];
  for (const [i, path] of routes.entries()) {
    const send = (orderOrSaleId: string) =>
      h.request('POST', path, { token: SYNTHETIC_TOKENS.cashierS1, body: { ...store, ...forged, orderOrSaleId } });
    await order(`venda_${i}`, { totalBrl: 150, items: [line] });
    const res = await send(`venda_${i}`);
    assert.equal(res.status, 201, res.text);
    assert.equal((res.json?.document as { totalBrl: number }).totalBrl, 150, path);
    assert.equal(h.gov.lastNote.includes('OUTRA OPERACAO'), false, path);
    // Venda antiga, sem itens gravados: o caixa não escolhe o que vai na nota.
    await order(`venda_vazia_${i}`, { totalBrl: 150 });
    const before = h.gov.count('autorizacao');
    assert.equal((await send(`venda_vazia_${i}`)).json?.error, 'FISCAL_EMPTY_ITEMS', path);
    assert.equal(h.gov.count('autorizacao'), before, path);
  }
});

test('CARGO-16: vencimento que não existe no calendário é recusado', async () => {
  const res = await h.request('POST', '/api/financial/entries', {
    token: SYNTHETIC_TOKENS.adminS1,
    body: { ...store, type: 'pagar', amountBrl: 10, dueDate: '2027-02-30', description: 'Conta' },
  });
  assert.equal(res.status, 400);
  assert.equal((res.json as { error: string }).error, 'INVALID_DUE_DATE');
});
