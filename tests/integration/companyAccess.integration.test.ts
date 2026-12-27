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
  await h.db.doc(`organizations/${SYNTHETIC_ORG_1}/apiKeys/key_1`).set({ name: 'Chave' });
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

test('ACC-03: cobranças só para quem administra, chaves só para o administrador, e nada para o cliente da loja', async () => {
  const seen = async (token: string) => {
    const { status, json } = await billing(token, SYNTHETIC_STORE_1);
    return [status, (json?.invoices as unknown[] | undefined)?.length, (json?.apiKeys as unknown[] | undefined)?.length];
  };
  assert.deepEqual(await seen(SYNTHETIC_TOKENS.adminS1), [200, 1, 1]);
  assert.deepEqual(await seen(SYNTHETIC_TOKENS.managerS1), [200, 1, 0]);
  assert.deepEqual(await seen(SYNTHETIC_TOKENS.cashierS1), [200, 0, 0]);
  assert.deepEqual(await seen(SYNTHETIC_TOKENS.customerS1), [403, undefined, undefined]);
});
