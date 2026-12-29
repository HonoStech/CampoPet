/** Loja virtual: o cliente vê tudo o que está à venda, e nada do que é interno. */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { FieldValue } from 'firebase-admin/firestore';
import type { Product, ProductVariant } from '../../src/types/domain.ts';
import { startFiscalIntegrationHarness, SYNTHETIC_STORE_1, type FiscalIntegrationHarness } from './harness.ts';

let h: FiscalIntegrationHarness;
before(async () => {
  h = await startFiscalIntegrationHarness();
  await h.resetAndSeed();
});
after(() => h.close());

const store = `stores/${SYNTHETIC_STORE_1}`;
const now = () => ({ updatedAt: FieldValue.serverTimestamp() });
const two = (n: number) => String(n).padStart(3, '0');

async function catalog(): Promise<{ products: Product[]; variants: ProductVariant[] }> {
  const res = await h.request('GET', `/api/public/stores/${SYNTHETIC_STORE_1}/catalog`);
  assert.equal(res.status, 200, res.text);
  return res.json as unknown as { products: Product[]; variants: ProductVariant[] };
}

test('LOJ-01: a loja virtual mostra todos os produtos à venda e, depois, o que mudou', async (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  for (let i = 1; i <= 130; i += 1) {
    await h.db.doc(`${store}/products/p_${i}`).set({
      name: `Produto ${two(i)}`, categoryId: 'cat', categoryName: 'Rações', supplier: 'Fornecedor sigiloso', ncm: '23091000', active: i !== 130, ...now(),
    });
    for (const size of [1, 2]) {
      await h.db.doc(`${store}/productVariants/v_${i}_${size}`).set({
        productId: `p_${i}`, productName: `Produto ${two(i)}`, label: `${size} kg`, barcode: '7891234567895', costPrice: 7.77, salePrice: 10 * size,
        marginPercent: 28, stockQty: 5, reservedQty: 2, active: true, ...now(),
      });
    }
  }

  const first = await catalog();
  const mine = first.products.filter((p) => p.id.startsWith('p_'));
  assert.equal(mine.length, 129);
  assert.equal(first.variants.filter((v) => v.id.startsWith('v_')).length, 258);
  assert.deepEqual(first.products.map((p) => p.name), [...first.products.map((p) => p.name)].sort((a, b) => a.localeCompare(b, 'pt-BR')));
  assert.deepEqual(first.variants.find((v) => v.id === 'v_129_2'), {
    id: 'v_129_2', productId: 'p_129', productName: 'Produto 129', label: '2 kg', sku: '', barcode: '', packWeightKg: 1, isBulk: false,
    bulkSourceVariantId: '', costPrice: 0, salePrice: 20, marginPercent: 0, stockQty: 3, minStock: 0, reservedQty: 0, active: true,
  });
  for (const secret of ['Fornecedor sigiloso', '23091000', '7891234567895', '7.77']) assert.ok(!JSON.stringify(first).includes(secret), secret);

  t.mock.timers.setTime(start + 120_000);
  await h.db.doc(`${store}/products/p_1`).update({ active: false, ...now() });
  await h.db.doc(`${store}/products/p_130`).update({ active: true, ...now() });
  await h.db.doc(`${store}/productVariants/v_2_1`).update({ salePrice: 12.5, ...now() });
  await h.db.doc(`${store}/productVariants/v_2_2`).update({ active: false, ...now() });
  const second = await catalog();
  const ids = new Set([...second.products, ...second.variants].map((item) => item.id));
  assert.deepEqual(['p_1', 'v_1_1', 'p_130', 'v_130_1', 'v_2_1', 'v_2_2', 'p_129'].map((id) => ids.has(id)), [false, false, true, true, true, false, true]);
  assert.equal(second.variants.find((v) => v.id === 'v_2_1')?.salePrice, 12.5);

  t.mock.timers.setTime(start + 240_000);
  await h.db.doc(store).update({ status: 'suspended' });
  assert.equal((await h.request('GET', `/api/public/stores/${SYNTHETIC_STORE_1}/catalog`)).status, 403);
});

test('LOJ-02: o pedido de contato não mostra a quem o envia o e-mail que recebe os contatos', async (t) => {
  const previous = process.env.CAMPOPET_CONTACT_EMAIL;
  t.after(() => {
    if (previous === undefined) delete process.env.CAMPOPET_CONTACT_EMAIL;
    else process.env.CAMPOPET_CONTACT_EMAIL = previous;
  });
  const send = (body: Record<string, unknown> = {}) =>
    h.request('POST', '/api/public/contact-lead', { body: { fullName: 'Marina Prado', phone: '(16) 99999-0000', interestedPlan: 'pro', ...body } });

  process.env.CAMPOPET_CONTACT_EMAIL = 'Interno@campopet.test';
  for (const res of [await send(), await send({ website: 'http://robo.test' })]) {
    assert.equal(res.status, 200, res.text);
    assert.ok(!res.text.includes('@'), res.text);
  }
  const superAdmin = h.addAccount({ uid: 'uid_geral', email: 'geral@campopet.test', super_admin: true });
  const listed = async () => (await h.request('GET', '/api/super-admin/leads', { token: superAdmin })).json;
  assert.equal((await listed())?.contactEmail, 'interno@campopet.test');

  delete process.env.CAMPOPET_CONTACT_EMAIL;
  assert.equal((await send()).status, 200);
  const { contactEmail, leads } = (await listed()) as { contactEmail: string; leads: Array<{ destinationEmail: string }> };
  assert.equal(contactEmail, '', 'sem a variável, nenhum e-mail pessoal entra no lugar');
  assert.deepEqual(leads.map((lead) => lead.destinationEmail).sort(), ['', 'interno@campopet.test']);
});
