/** Quem entra em qual empresa: decide a loja em que a pessoa trabalha, e não o que está escrito no cadastro dela. */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import {
  startFiscalIntegrationHarness,
  SYNTHETIC_ORG_1,
  SYNTHETIC_ORG_2,
  SYNTHETIC_STORE_1,
  SYNTHETIC_STORE_2,
  SYNTHETIC_TOKENS,
  type FiscalIntegrationHarness,
} from './harness.ts';
import { invalidateOrganizationEntitlementCache } from '../../server/entitlementGuard.ts';

let h: FiscalIntegrationHarness;

before(async () => {
  h = await startFiscalIntegrationHarness();
});
beforeEach(async () => {
  await h.resetAndSeed();
  await h.db.doc(`organizations/${SYNTHETIC_ORG_1}/invoices/inv_1`).set({ amountBrl: 10, issuedAt: '2026-01-01', status: 'paid' });
  await h.db.doc(`organizations/${SYNTHETIC_ORG_1}/subscriptions/current`).update({ planId: 'pro', effectivePlanId: 'pro', status: 'active' });
  invalidateOrganizationEntitlementCache();
});
after(() => h.close());

const billing = (token: string, storeId: string) => h.request('GET', `/api/org/billing?storeId=${storeId}`, { token });

test('ACC-01: escrever o código de outra empresa no próprio cadastro não abre a loja dela', async () => {
  for (const organizationId of [SYNTHETIC_ORG_2, SYNTHETIC_ORG_1]) {
    await h.db.doc('users/uid_admin_s2').update({ organizationId });
    assert.equal((await billing(SYNTHETIC_TOKENS.adminS2, SYNTHETIC_STORE_1)).status, 403, organizationId);
    assert.equal((await billing(SYNTHETIC_TOKENS.adminS2, SYNTHETIC_STORE_2)).status, 200);
  }
});

test('ACC-02: o administrador abre a filial sem nada no cadastro; gerente e caixa seguem na loja deles', async () => {
  for (const uid of ['uid_admin_s1', 'uid_manager_s1', 'uid_cashier_s1']) await h.db.doc(`users/${uid}`).update({ organizationId: '' });
  const created = await h.request('POST', '/api/pro/stores', {
    token: SYNTHETIC_TOKENS.adminS1,
    body: { sourceStoreId: SYNTHETIC_STORE_1, name: 'Filial', cityCode: '3550308' },
  });
  assert.equal(created.status, 201, created.text);
  const branch = (created.json?.store as { id: string }).id;
  assert.equal((await billing(SYNTHETIC_TOKENS.adminS1, branch)).status, 200);
  assert.equal((await billing(SYNTHETIC_TOKENS.managerS1, branch)).status, 403);
  assert.equal((await billing(SYNTHETIC_TOKENS.cashierS1, branch)).status, 403);
  assert.equal((await billing(SYNTHETIC_TOKENS.managerS1, SYNTHETIC_STORE_1)).status, 200);
});

test('ACC-03: cobranças só para quem administra a loja, e nada para o cliente dela', async () => {
  const seen = async (token: string) => {
    const { status, json } = await billing(token, SYNTHETIC_STORE_1);
    return [status, (json?.invoices as unknown[] | undefined)?.length];
  };
  assert.deepEqual(await seen(SYNTHETIC_TOKENS.adminS1), [200, 1]);
  assert.deepEqual(await seen(SYNTHETIC_TOKENS.managerS1), [200, 1]);
  assert.deepEqual(await seen(SYNTHETIC_TOKENS.cashierS1), [200, 0]);
  assert.deepEqual(await seen(SYNTHETIC_TOKENS.customerS1), [403, undefined]);
});

test('ACC-04: quem não trabalha na loja não mexe no pedido dela, nem com o código da empresa no cadastro', async () => {
  const order = (storeId: string) => h.db.doc(`stores/${storeId}/orders/ped_acc`);
  const seed = { orderNumber: '1', customerUid: 'uid_cliente', status: 'aguardando_pagamento', fulfillmentType: 'retirada', itemsPayload: '[]', totalBrl: 10 };
  await order(SYNTHETIC_STORE_1).set(seed);
  const advance = (token: string, storeId: string) =>
    h.request('POST', '/api/orders/ped_acc/status', { token, body: { storeId, nextStatus: 'em_preparo' } });
  await h.db.doc('users/uid_admin_s2').update({ organizationId: SYNTHETIC_ORG_1 });
  assert.equal((await advance(SYNTHETIC_TOKENS.adminS2, SYNTHETIC_STORE_1)).status, 403);

  // Filial da mesma empresa: o administrador entra; o gerente da matriz, não.
  await h.db.doc('stores/filial_acc').set({ ...(h.db.dumpDoc(`stores/${SYNTHETIC_STORE_1}`) as Record<string, unknown>), name: 'Filial' });
  await order('filial_acc').set(seed);
  assert.equal((await advance(SYNTHETIC_TOKENS.managerS1, 'filial_acc')).status, 403);
  const moved = await advance(SYNTHETIC_TOKENS.adminS1, 'filial_acc');
  assert.equal(moved.status, 200, moved.text);
});

test('ACC-05: só o administrador recebe os dados das filiais; o gerente vê o nome, para transferir estoque', async () => {
  const main = h.db.dumpDoc(`stores/${SYNTHETIC_STORE_1}`) as Record<string, unknown>;
  await h.db.doc('stores/filial_acc').set({ ...main, name: 'Filial', contactPhone: '16999990000' });
  await h.db.doc('stores/filial_parada').set({ ...main, name: 'Fechada', status: 'suspended' });
  const seen = async (token: string) => {
    const { json } = await billing(token, SYNTHETIC_STORE_1);
    return [(json?.stores as Array<{ id: string }>).map((s) => s.id).sort(), json?.transferTargets];
  };
  const targets = [{ id: 'filial_acc', name: 'Filial' }];
  assert.deepEqual(await seen(SYNTHETIC_TOKENS.adminS1), [['filial_acc', SYNTHETIC_STORE_1], targets]);
  assert.deepEqual(await seen(SYNTHETIC_TOKENS.managerS1), [[SYNTHETIC_STORE_1], targets]);
  for (const token of [SYNTHETIC_TOKENS.cashierS1, SYNTHETIC_TOKENS.stockistS1]) assert.deepEqual(await seen(token), [[SYNTHETIC_STORE_1], []]);
});

test('ACC-06: caixa e estoquista sabem se o plano está em dia, e não quanto a empresa paga', async () => {
  const prices = { monthlyRecurringBrl: 239.9, addonsBrl: { addon_extra_register: 49.9 } };
  await h.db.doc(`organizations/${SYNTHETIC_ORG_1}/subscriptions/current`).update({ ...prices, replaced: { planId: 'essential', ...prices } });
  const seen = async (token: string) => (await billing(token, SYNTHETIC_STORE_1)).json?.subscription as Record<string, unknown>;
  for (const token of [SYNTHETIC_TOKENS.cashierS1, SYNTHETIC_TOKENS.stockistS1]) {
    const plan = await seen(token);
    assert.deepEqual([plan.status, plan.monthlyRecurringBrl, plan.addonsBrl, plan.replaced], ['active', undefined, undefined, undefined]);
  }
  for (const token of [SYNTHETIC_TOKENS.adminS1, SYNTHETIC_TOKENS.managerS1]) {
    assert.equal((await seen(token)).monthlyRecurringBrl, 239.9);
  }
});

test('ACC-07: quem tem a loja suspensa lê o motivo escrito por quem suspendeu', async () => {
  const reason = 'Certificado de outra empresa. Corrija até 10/01.';
  const seen = async () => (await billing(SYNTHETIC_TOKENS.adminS1, SYNTHETIC_STORE_1)).json?.suspensionReason;
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}`).update({ status: 'suspended', suspensionReason: reason });
  assert.equal(await seen(), reason);
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}`).update({ status: 'active' });
  assert.equal(await seen(), '', 'loja liberada não mostra motivo antigo');
});
