import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { Firestore } from 'firebase-admin/firestore';
import { auditarProducao, toCsv } from '../../scripts/auditoria-producao.ts';
import { startFiscalIntegrationHarness, SYNTHETIC_ORG_1, SYNTHETIC_ORG_2, SYNTHETIC_STORE_1, type FiscalIntegrationHarness } from './harness.ts';

let h: FiscalIntegrationHarness;
before(async () => {
  h = await startFiscalIntegrationHarness();
  await h.resetAndSeed();
});
after(() => h.close());

test('AUD-01: a conferência encontra cada caso antigo, ignora os corretos e não grava nada', async () => {
  const S = `stores/${SYNTHETIC_STORE_1}`;
  const put = (path: string, data: Record<string, unknown>) => h.db.doc(path).set(data);
  const nota = (id: string, extra: Record<string, unknown>) =>
    put(`${S}/fiscalDocuments/${id}`, { status: 'authorized', model: '65', serie: '1', number: Number(id.slice(1)), totalBrl: 10, orderOrSaleId: id, xmlContent: '<nfeProc/>', ...extra });
  await h.db.doc(`${S}/settings/fiscal`).set({ taxRegime: 'regime_regular' }, { merge: true });
  await put(`${S}/products/racao`, { name: 'Ração Boa', ncm: '2309.10.00' });
  await nota('n1', { orderOrSaleId: 'v1' });
  await nota('n2', { orderOrSaleId: 'v1' });
  await nota('n3', { orderOrSaleId: 'v1', isReturn: true });
  await nota('n4', { orderOrSaleId: 'v2', xmlContent: '', provider: 'notaas', issuedAt: '2026-05-02T10:00:00Z' });
  await nota('n5', { orderOrSaleId: 'v2', status: 'canceled', xmlContent: '' });
  await nota('n6', { xmlContent: '<CRT>1</CRT><det nItem="1"><xProd>Coleira</xProd><NCM>23091000</NCM><CSOSN>102</CSOSN></det><det nItem="2"><xProd>Ração Boa</xProd><NCM>23091000</NCM></det>' });
  await nota('n7', { xmlContent: '<CRT>3</CRT><det nItem="1"><xProd>Ração Boa</xProd><NCM>23091000</NCM></det>' });
  await nota('n8', { xmlContent: '', environment: 'simulator' });
  await nota('n9', { status: 'processing', provider: 'notaas', issuedAt: '2026-05-03T10:00:00Z' });
  await nota('n10', { status: 'processing', provider: 'sefaz' });
  await nota('n11', { status: 'pending_contingency', environment: 'simulator' });
  await put(`${S}/orders/o1`, { orderNumber: 'PED-1', status: 'em_preparo', itemsPayload: '[{"a":1},{"b"'.padEnd(1950, 'x') });
  await put(`${S}/orders/o2`, { orderNumber: 'PED-2', status: 'em_preparo', itemsPayload: '[{"a":1}]' });
  const lote = { productName: 'Vermífugo', batchCode: 'L1', nfeKey: 'k', createdAt: '2026-03-10T12:00:00Z' };
  await put(`${S}/batches/b1`, { ...lote, expiresAt: '2027-03-10' });
  await put(`${S}/batches/b2`, { ...lote, expiresAt: '2028-01-31' });
  await put(`${S}/batches/b3`, { ...lote, nfeKey: '', expiresAt: '2027-03-10' });
  await put(`organizations/${SYNTHETIC_ORG_2}/invoices/i1`, { status: 'paid' });
  await put('users/uid_cashier_s1', { storeId: SYNTHETIC_STORE_1, role: 'cashier', organizationId: SYNTHETIC_ORG_2 });

  const snapshot = () => JSON.stringify(['stores', 'organizations', `${S}/orders`, `${S}/batches`, `${S}/products`, `${S}/fiscalDocuments`, `${S}/settings`].map((c) => h.db.listEntries(c, false)));
  const original = snapshot();
  assert.ok(original.includes('PED-1'));
  const achados = (await auditarProducao(h.db as unknown as Firestore)).filter((a) => a.loja === SYNTHETIC_STORE_1 || a.loja.startsWith('org_'));
  assert.deepEqual(
    achados.map((a) => `${a.conferencia} | ${a.loja} | ${a.referencia}`).sort(),
    [
      `Cadastro com o código de outra empresa | ${SYNTHETIC_STORE_1} | conta uid_cashier_s1`,
      `Item com NCM de ração sem confirmação no cadastro | ${SYNTHETIC_STORE_1} | modelo 65 série 1 nº 6`,
      `Lote importado com validade provavelmente inventada (1 ano) | ${SYNTHETIC_STORE_1} | Vermífugo — lote L1`,
      `Mais de uma nota autorizada para a mesma venda | ${SYNTHETIC_STORE_1} | v1`,
      `Nota autorizada sem o XML guardado | ${SYNTHETIC_STORE_1} | modelo 65 série 1 nº 4`,
      `Nota cancelada sem o XML guardado | ${SYNTHETIC_STORE_1} | modelo 65 série 1 nº 5`,
      `Nota do regime regular emitida como Simples | ${SYNTHETIC_STORE_1} | modelo 65 série 1 nº 6`,
      `Nota do serviço antigo sem resposta | ${SYNTHETIC_STORE_1} | modelo 65, venda n9`,
      `Pedido com a lista de itens cortada | ${SYNTHETIC_STORE_1} | PED-1`,
      `Plano ativo sem fatura paga | ${SYNTHETIC_ORG_1} | plano pro`,
    ],
  );
  assert.equal(achados.find((a) => a.conferencia.startsWith('Item'))?.detalhe, 'Coleira');
  assert.equal(snapshot(), original);
  assert.match(toCsv([{ conferencia: 'x', loja: 'l', referencia: '=1+1', detalhe: 'a "b"' }]), /"'=1\+1";"a ""b"""/);
});
