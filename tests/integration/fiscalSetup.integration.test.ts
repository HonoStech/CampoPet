/** Passo a passo do Hub Fiscal: cada passo muda pelo que o servidor confere, e só dono e gerente veem. */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import type { FiscalSetupStep, FiscalSetupStepId } from '../../src/types/domain.ts';
import { invalidateOrganizationEntitlementCache } from '../../server/entitlementGuard.ts';
import { startFiscalIntegrationHarness, SYNTHETIC_ORG_1, SYNTHETIC_STORE_1, SYNTHETIC_TOKENS, type FiscalIntegrationHarness } from './harness.ts';

let h: FiscalIntegrationHarness;

before(async () => {
  h = await startFiscalIntegrationHarness();
});
beforeEach(() => h.resetAndSeed());
after(() => h.close());

const base = `stores/${SYNTHETIC_STORE_1}`;
const setup = (token: string = SYNTHETIC_TOKENS.adminS1) => h.request('GET', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/setup`, { token });
const steps = async () => {
  const res = await setup();
  assert.equal(res.status, 200, res.text);
  return new Map((res.json?.steps as FiscalSetupStep[]).map((step) => [step.id, step]));
};
const pending = async () => [...(await steps()).values()].filter((step) => !step.isDone && !step.isOptional).map((step) => step.id);
const setFiscal = (patch: Record<string, unknown>) => h.db.doc(`${base}/settings/fiscal`).set(patch, { merge: true });
const note = (id: string, data: Record<string, unknown>) =>
  h.db.doc(`${base}/fiscalDocuments/${id}`).set({ id, storeId: SYNTHETIC_STORE_1, model: '65', environment: 'homologation', ...data });

test('PAS-01: só o dono da loja vê os passos, e só com o módulo fiscal', async () => {
  assert.equal((await setup(SYNTHETIC_TOKENS.adminS1)).status, 200);
  for (const token of [SYNTHETIC_TOKENS.managerS1, SYNTHETIC_TOKENS.cashierS1, SYNTHETIC_TOKENS.stockistS1, SYNTHETIC_TOKENS.customerS1, SYNTHETIC_TOKENS.adminS2]) {
    assert.equal((await setup(token)).status, 403);
  }
  await h.db.doc(`organizations/${SYNTHETIC_ORG_1}/subscriptions/current`).update({ planId: 'starter', effectivePlanId: 'starter', addons: {} });
  invalidateOrganizationEntitlementCache();
  assert.equal((await setup()).json?.error, 'FEATURE_NOT_INCLUDED');
});

test('PAS-02: cada passo muda com o fato que ele confere, e desfaz quando o fato deixa de valer', async () => {
  const order: FiscalSetupStepId[] = ['company', 'certificate', 'taxes', 'test_note', 'production', 'simples_rates', 'issue', 'inbound', 'devices'];
  assert.deepEqual([...(await steps()).keys()], order);
  assert.deepEqual(await pending(), ['taxes', 'test_note', 'production', 'simples_rates']);

  // Dados da empresa
  const saved = h.db.dumpDoc(`${base}/settings/fiscal`) as Record<string, unknown>;
  await setFiscal({ stateRegistration: '' });
  await h.db.doc(base).update({ stateRegistration: '' });
  assert.match(String((await steps()).get('company')?.detail), /^Falta: inscrição estadual/);
  await h.db.doc(`${base}/settings/fiscal`).set({ ...saved, stateRegistration: '123456789012' });
  assert.equal((await steps()).get('company')?.isDone, true);

  // Nota de teste: só vale a que a SEFAZ autorizou por este sistema
  await note('antiga', { provider: 'notaas', status: 'authorized' });
  await note('recusada', { provider: 'sefaz', status: 'rejected' });
  assert.equal((await steps()).get('test_note')?.isDone, false);
  await note('teste', { provider: 'sefaz', status: 'canceled' });
  assert.equal((await steps()).get('test_note')?.isDone, true);

  // Produção e percentuais do Simples
  await setFiscal({ environment: 'producao', simplesRates: { ibs: 0.1, cbs: 0.9 } });
  assert.deepEqual(await pending(), ['taxes']);
  await h.db.doc(`${base}/fiscalDocuments/teste`).delete();
  const first = (await steps()).get('test_note')!;
  assert.deepEqual([first.title, /terá valor fiscal/.test(first.detail)], ['Emitir a primeira nota', true]);
  await setFiscal({ taxRegime: 'regime_regular' });
  assert.equal((await steps()).has('simples_rates'), false);
});

test('PAS-03: nota do serviço antigo sem resposta vira um passo, e some quando é resolvida', async () => {
  await note('a', { provider: 'notaas', status: 'processing', environment: 'production' });
  await note('b', { provider: 'nnotas', status: 'pending_contingency', environment: 'production' });
  await note('nossa', { provider: 'sefaz', status: 'processing', environment: 'production' });
  assert.match(String((await steps()).get('legacy_notes')?.detail), /^2 notas ficaram sem resposta/);
  await note('a', { provider: 'notaas', status: 'canceled', environment: 'production' });
  assert.match(String((await steps()).get('legacy_notes')?.detail), /^1 nota ficou sem resposta/);
  await note('b', { provider: 'nnotas', status: 'authorized', environment: 'production' });
  assert.equal((await steps()).has('legacy_notes'), false);
});

test('PAS-04: sem certificado o passo volta a faltar, e aparelho com avisos conclui o opcional', async () => {
  assert.equal((await steps()).get('certificate')?.isDone, true);
  const removed = await h.request('DELETE', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/certificate`, { token: SYNTHETIC_TOKENS.adminS1 });
  assert.equal(removed.status, 200, removed.text);
  const { isDone, detail } = (await steps()).get('certificate')!;
  assert.deepEqual([isDone, /\.pfx/.test(detail)], [false, true]);

  assert.deepEqual([(await steps()).get('devices')?.isDone, (await steps()).get('devices')?.isOptional], [false, true]);
  await h.db.doc(`${base}/pushDevices/d1`).set({ uid: 'uid_admin_s1' });
  assert.equal((await steps()).get('devices')?.isDone, true);

  await setFiscal({ taxRegime: 'mei', crt: '4' });
  const meiTaxes = (await steps()).get('taxes')!;
  assert.equal(meiTaxes.isDone, true);
  assert.match(meiTaxes.detail, /MEI/);
});
