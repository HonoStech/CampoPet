/**
 * Suíte completa de testes de integração fiscal CampoPet (F01–F26 + Segurança/RBAC).
 * Executa contra o Express real (`createApiApp`) + Mock HTTP local Notaas + Firestore em memória estrito.
 */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import {
  buildSupplierNfeXml,
  makeValidAccessKey,
  makeValidAlphanumericCnpj,
  parseZipEntries,
  startFiscalIntegrationHarness,
  SYNTHETIC_API_KEY,
  SYNTHETIC_CSC_TOKEN,
  SYNTHETIC_ORG_1,
  SYNTHETIC_STORE_1,
  SYNTHETIC_STORE_1_CNPJ,
  SYNTHETIC_STORE_2,
  SYNTHETIC_TOKENS,
  SYNTHETIC_WEBHOOK_SECRET,
  type FiscalIntegrationHarness,
} from './harness.ts';

let h: FiscalIntegrationHarness;

before(async () => {
  h = await startFiscalIntegrationHarness();
});

beforeEach(async () => {
  await h.resetAndSeed();
});

after(async () => {
  await h.close();
});

function sampleItem(overrides: Record<string, unknown> = {}) {
  return {
    productId: 'prod_racao_01',
    variantId: 'var_racao_01',
    name: 'Ração Premium Cães Adultos 15kg',
    ncm: '23091000',
    cfop: '5102',
    unit: 'UN',
    qty: 1,
    unitPrice: 150.0,
    ...overrides,
  };
}

// =============================================================================
// F01, F01b, F01c — Emissão básica, sem undefined, idempotência e refresh
// =============================================================================
test('F01 + F01b + F01c: emissão NFC-e autorizada sem undefined, idempotência e refresh de processing', async () => {
  // F01: emissão autorizada
  const res1 = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      clientTransactionId: 'tx_f01_0001',
      orderOrSaleId: 'sale_f01_0001',
      customerName: 'CONSUMIDOR FINAL',
      paymentMethod: 'pix',
      totalBrl: 150.0,
      items: [sampleItem()],
    },
  });
  assert.equal(res1.status, 201, `esperava 201, recebeu ${res1.status}: ${res1.text}`);
  const doc1 = res1.json?.document as Record<string, unknown>;
  assert.equal(doc1.status, 'authorized');
  assert.equal(doc1.number, 1);
  assert.ok(typeof doc1.accessKey === 'string' && doc1.accessKey.length === 44);
  assert.ok(typeof doc1.protocol === 'string' && doc1.protocol.length > 0);
  const postCountAfterFirst = h.mockNotaas.requests.filter((r) => r.method === 'POST' && r.pathname === '/v1/nfce').length;
  assert.equal(postCountAfterFirst, 1);

  // F01b: repetição com mesmo clientTransactionId não chama provedor novamente
  const res2 = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      clientTransactionId: 'tx_f01_0001',
      orderOrSaleId: 'sale_f01_0001',
      customerName: 'CONSUMIDOR FINAL',
      paymentMethod: 'pix',
      totalBrl: 150.0,
      items: [sampleItem()],
    },
  });
  assert.equal(res2.status, 201);
  const doc2 = res2.json?.document as Record<string, unknown>;
  assert.equal(doc2.id, doc1.id);
  assert.equal(doc2.number, doc1.number);
  const postCountAfterSecond = h.mockNotaas.requests.filter((r) => r.method === 'POST' && r.pathname === '/v1/nfce').length;
  assert.equal(postCountAfterSecond, 1);

  // F01c: documento em processing atualizado via refresh=true (limpa friendlyError com FieldValue.delete() sem undefined)
  const procDocId = 'fisc_f01c_proc';
  const extId = 'notaas_proc_ext_1';
  const key44 = makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '65', number: 99 });
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/fiscalDocuments/${procDocId}`).set({
    id: procDocId,
    organizationId: SYNTHETIC_ORG_1,
    storeId: SYNTHETIC_STORE_1,
    orderOrSaleId: 'sale_proc_99',
    model: '65',
    serie: '001',
    number: 99,
    status: 'processing',
    customerName: 'CONSUMIDOR FINAL',
    totalBrl: 50,
    provider: 'notaas',
    externalId: extId,
    externalRef: 'ref_proc_99',
    friendlyError: 'Aguardando retorno SEFAZ',
    environment: 'homologacao',
    issuedAt: '2026-10-10T12:00:00.000Z',
  });
  h.mockNotaas.documentsByRef.set(extId, {
    id: extId,
    status: 'authorized',
    cStat: '100',
    xMotivo: 'Autorizado o uso da NF-e',
    accessKey: key44,
    protocol: '135260000099999',
    xml: `<nfeProc><NFe><infNFe Id="NFe${key44}"></infNFe></NFe></nfeProc>`,
  });

  const detailRes = await h.request(
    'GET',
    `/api/stores/${SYNTHETIC_STORE_1}/fiscal/documents/${procDocId}?refresh=true`,
    { token: SYNTHETIC_TOKENS.adminS1 },
  );
  assert.equal(detailRes.status, 200, `refresh falhou: ${detailRes.text}`);
  const refreshed = detailRes.json?.document as Record<string, unknown>;
  assert.equal(refreshed.status, 'authorized');
  assert.equal(refreshed.accessKey, key44);
  const storedDoc = h.db.dumpDoc(`stores/${SYNTHETIC_STORE_1}/fiscalDocuments/${procDocId}`);
  assert.equal('friendlyError' in (storedDoc || {}), false, 'friendlyError deveria ter sido removido via FieldValue.delete()');
});

// =============================================================================
// F02 — Contrato canônico de payload enviado à Notaas
// =============================================================================
test('F02: payload enviado à Notaas contém naturezaOperacao, pagamentos e itens canônicos', async () => {
  const res = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      clientTransactionId: 'tx_f02_0001',
      customerName: 'Maria Teste',
      paymentMethod: 'pix',
      totalBrl: 150.0,
      items: [sampleItem()],
    },
  });
  assert.equal(res.status, 201);
  const postReq = h.mockNotaas.requests.find((r) => r.method === 'POST' && r.pathname === '/v1/nfce');
  assert.ok(postReq?.body, 'requisição POST /v1/nfce esperada');
  assert.equal(postReq.body.naturezaOperacao, 'VENDA DE MERCADORIA');
  assert.ok(Array.isArray(postReq.body.pagamentos), 'pagamentos deve ser array');
  const pags = postReq.body.pagamentos as Array<Record<string, unknown>>;
  assert.equal(pags[0].forma, '17'); // Pix SEFAZ
  assert.equal(pags[0].valor, 150);
  const itens = postReq.body.itens as Array<Record<string, unknown>>;
  assert.equal(itens.length, 1);
  assert.equal(itens[0].descricao, 'Ração Premium Cães Adultos 15kg');
  assert.equal(itens[0].ncm, '23091000');
  assert.equal(itens[0].cfop, '5102');
  assert.equal(itens[0].quantidade, 1);
  assert.equal(itens[0].valorUnitario, 150);
  assert.equal(itens[0].valorTotal, 150);
});

// =============================================================================
// F03 — Reconciliação contábil em centavos (granel, desconto, bloqueio de divergência)
// =============================================================================
test('F03: bloqueia total divergente (400) e aceita soma exata em centavos com granel e desconto', async () => {
  // Divergência explícita (inclusive totalBrl = 0 ou diferente)
  const badRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      clientTransactionId: 'tx_f03_mismatch',
      paymentMethod: 'dinheiro',
      totalBrl: 99.99,
      items: [sampleItem({ qty: 1, unitPrice: 150.0 })],
    },
  });
  assert.equal(badRes.status, 400);
  assert.equal(badRes.json?.error, 'FISCAL_TOTAL_MISMATCH');
  assert.equal(h.mockNotaas.requests.filter((r) => r.pathname === '/v1/nfce').length, 0);

  // Granel 0.333 kg * R$ 19,99 = R$ 6,66 + R$ 10,00 - desconto R$ 1,00 = R$ 15,66
  const okRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      clientTransactionId: 'tx_f03_bulk_ok',
      paymentMethod: 'debito',
      discountBrl: 1.0,
      totalBrl: 15.66,
      items: [
        sampleItem({ name: 'Ração Granel', unit: 'KG', qty: 0.333, unitPrice: 19.99 }),
        sampleItem({ name: 'Petisco', unit: 'UN', qty: 1, unitPrice: 10.0 }),
      ],
    },
  });
  assert.equal(okRes.status, 201, `esperava 201, recebeu ${okRes.status}: ${okRes.text}`);
  const postReq = h.mockNotaas.requests.find((r) => r.pathname === '/v1/nfce');
  assert.equal(postReq?.body?.valorSubtotal, 16.66);
  assert.equal(postReq?.body?.valorDesconto, 1);
  assert.equal(postReq?.body?.valorTotal, 15.66);
});

// =============================================================================
// F04 — CFOP sempre de saída (5xxx/6xxx), nunca entrada (1xxx/2xxx/3xxx)
// =============================================================================
test('F04: produto cadastrado com CFOP de entrada (1403/1102) emite CFOP de saída (5405/6404)', async () => {
  // Venda interna SP -> SP (produto tem cfop='1403' no cadastro)
  const internalRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      clientTransactionId: 'tx_f04_internal',
      paymentMethod: 'credito',
      items: [
        {
          productId: 'prod_entrada_cfop',
          variantId: 'var_entrada_cfop',
          name: 'Antipulgas Importado XML',
          ncm: '30049099',
          cfop: '1403',
          unit: 'UN',
          qty: 1,
          unitPrice: 89.9,
        },
      ],
    },
  });
  assert.equal(internalRes.status, 201);
  const nfceReq = h.mockNotaas.requests.find((r) => r.pathname === '/v1/nfce');
  const nfceItens = nfceReq?.body?.itens as Array<Record<string, unknown>>;
  assert.equal(nfceItens[0].cfop, '5405');

  // Venda interestadual SP -> MG (NF-e 55)
  const interRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfe/emit`, {
    token: SYNTHETIC_TOKENS.adminS1,
    body: {
      clientTransactionId: 'tx_f04_interstate',
      customerName: 'Agro Minas Ltda',
      customerDocument: '45997418000153',
      customerUf: 'MG',
      paymentMethod: 'boleto',
      items: [
        {
          productId: 'prod_entrada_cfop',
          variantId: 'var_entrada_cfop',
          name: 'Antipulgas Importado XML',
          ncm: '30049099',
          cfop: '2102',
          unit: 'UN',
          qty: 2,
          unitPrice: 89.9,
        },
      ],
    },
  });
  assert.equal(interRes.status, 201);
  const nfeReq = h.mockNotaas.requests.find((r) => r.pathname === '/v1/nfe');
  const nfeItens = nfeReq?.body?.itens as Array<Record<string, unknown>>;
  // Produto com CSOSN 500 (ST) em venda interestadual deve sair como 6404 (jamais 2102)
  assert.equal(nfeItens[0].cfop, '6404');
});

// =============================================================================
// F05 — Enriquecimento fiscal a partir de pedidos/produtos e bloqueio sem NCM
// =============================================================================
test('F05: enriquece NCM/CFOP do cadastro na emissão de pedido e bloqueia produto sem NCM válido', async () => {
  // Item enviado apenas com productId/variantId sem ncm/cfop
  const resOk = await h.request('POST', '/api/fiscal/issue', {
    token: SYNTHETIC_TOKENS.adminS1,
    body: {
      storeId: SYNTHETIC_STORE_1,
      model: '65',
      clientTransactionId: 'tx_f05_enrich',
      orderOrSaleId: 'ord_f05_1',
      paymentMethod: 'pix',
      items: [
        {
          productId: 'prod_racao_01',
          variantId: 'var_racao_01',
          qty: 1,
          unitPrice: 150,
        },
      ],
    },
  });
  assert.equal(resOk.status, 201, `esperava 201, recebeu ${resOk.status}: ${resOk.text}`);
  const req = h.mockNotaas.requests.find((r) => r.pathname === '/v1/nfce');
  const itens = req?.body?.itens as Array<Record<string, unknown>>;
  assert.equal(itens[0].ncm, '23091000');
  assert.equal(itens[0].cfop, '5102');
  assert.ok(String(itens[0].descricao).includes('Ração Premium Cães Adultos 15kg'));

  // Produto sem NCM válido -> bloqueado com 400 antes do provedor
  const resBad = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.adminS1,
    body: {
      clientTransactionId: 'tx_f05_no_ncm',
      paymentMethod: 'dinheiro',
      items: [
        {
          productId: 'prod_sem_ncm',
          variantId: 'var_sem_ncm',
          qty: 1,
          unitPrice: 25,
        },
      ],
    },
  });
  assert.equal(resBad.status, 400);
  assert.equal(resBad.json?.error, 'FISCAL_INVALID_ITEM_NCM');
  assert.equal(h.mockNotaas.requests.filter((r) => r.pathname === '/v1/nfce').length, 1);
});

// =============================================================================
// F06 — Concorrência dupla com mesmo clientTransactionId
// =============================================================================
test('F06: duas emissões simultâneas com mesmo clientTransactionId geram exatamente 1 POST ao provedor', async () => {
  h.mockNotaas.setHandler(async (req, _res, defaultHandle) => {
    if (req.method === 'POST' && req.pathname === '/v1/nfce') {
      await new Promise((r) => setTimeout(r, 80));
    }
    defaultHandle();
  });

  const payload = {
    clientTransactionId: 'tx_f06_concurrent_1',
    orderOrSaleId: 'sale_f06_1',
    paymentMethod: 'pix',
    totalBrl: 150,
    items: [sampleItem()],
  };

  const [r1, r2] = await Promise.all([
    h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
      token: SYNTHETIC_TOKENS.cashierS1,
      body: payload,
    }),
    h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
      token: SYNTHETIC_TOKENS.cashierS1,
      body: payload,
    }),
  ]);

  assert.equal(r1.status, 201);
  assert.equal(r2.status, 201);
  const d1 = r1.json?.document as Record<string, unknown>;
  const d2 = r2.json?.document as Record<string, unknown>;
  assert.equal(d1.id, d2.id);
  assert.equal(d1.number, d2.number);
  const posts = h.mockNotaas.requests.filter((r) => r.method === 'POST' && r.pathname === '/v1/nfce');
  assert.equal(posts.length, 1, 'deveria enviar exatamente 1 POST para Notaas');
});

// =============================================================================
// F07 — Rejeição SEFAZ, bloqueio de payload idêntico e correção com histórico
// =============================================================================
test('F07: rejeição SEFAZ exige correção de payload (409) e preserva histórico na reemissão corrigida', async () => {
  let rejectNext = true;
  h.mockNotaas.setHandler((req, res, defaultHandle) => {
    if (req.method === 'POST' && req.pathname === '/v1/nfce' && rejectNext) {
      rejectNext = false;
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ cStat: '778', xMotivo: 'Informado NCM inexistente' }));
      return;
    }
    defaultHandle();
  });

  // 1ª tentativa -> rejeitada pela SEFAZ
  const rejRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      clientTransactionId: 'tx_f07_retry',
      paymentMethod: 'dinheiro',
      totalBrl: 150,
      items: [sampleItem({ ncm: '99999999' })],
    },
  });
  assert.equal(rejRes.status, 422);
  assert.equal(rejRes.json?.sefazCode, '778');
  const rejDoc = rejRes.json?.document as Record<string, unknown>;
  assert.equal(rejDoc.status, 'rejected');

  // 2ª tentativa com MESMO payload -> bloqueada com 409 sem chamar provedor
  const sameRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      clientTransactionId: 'tx_f07_retry',
      paymentMethod: 'dinheiro',
      totalBrl: 150,
      items: [sampleItem({ ncm: '99999999' })],
    },
  });
  assert.equal(sameRes.status, 409);
  assert.equal(sameRes.json?.error, 'FISCAL_CORRECTION_REQUIRED');
  assert.equal(h.mockNotaas.requests.filter((r) => r.pathname === '/v1/nfce').length, 1);

  // 3ª tentativa com NCM corrigido -> autorizada sem duplicar documento
  const fixedRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      clientTransactionId: 'tx_f07_retry',
      paymentMethod: 'dinheiro',
      totalBrl: 150,
      items: [sampleItem({ ncm: '23091000' })],
    },
  });
  assert.equal(fixedRes.status, 201, `esperava 201, recebeu ${fixedRes.status}: ${fixedRes.text}`);
  const fixedDoc = fixedRes.json?.document as Record<string, unknown>;
  assert.equal(fixedDoc.status, 'authorized');
  assert.equal(fixedDoc.id, rejDoc.id);
  const attempts = fixedDoc.attemptsHistory as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(attempts) && attempts.length >= 2, 'attemptsHistory deve registrar tentativa rejeitada e autorizada');
});

// =============================================================================
// F08 — Falha 5xx / timeout / 502 não-JSON -> pending_contingency e recuperação
// =============================================================================
test('F08: erro 503/502 HTML gera pending_contingency e recuperação consulta GET antes de reemitir com mesmo número', async () => {
  // Cenário 8a: Notaas retorna 502 HTML não-JSON, documento NÃO existe no provedor -> retry reemite com MESMO número
  let failOnce = true;
  h.mockNotaas.setHandler((req, res, defaultHandle) => {
    if (req.method === 'POST' && req.pathname === '/v1/nfce' && failOnce) {
      failOnce = false;
      res.writeHead(502, { 'Content-Type': 'text/html' });
      res.end('<html><body>502 Bad Gateway</body></html>');
      return;
    }
    defaultHandle();
  });

  const firstTry = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      clientTransactionId: 'tx_f08_reemit',
      paymentMethod: 'pix',
      totalBrl: 150,
      items: [sampleItem()],
    },
  });
  assert.equal(firstTry.status, 503);
  assert.equal(firstTry.json?.recoverable, true);
  const pendingDoc = firstTry.json?.document as Record<string, unknown>;
  assert.equal(pendingDoc.status, 'pending_contingency');
  const reservedNumber = pendingDoc.number as number;

  const retryRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      clientTransactionId: 'tx_f08_reemit',
      paymentMethod: 'pix',
      totalBrl: 150,
      items: [sampleItem()],
    },
  });
  assert.equal(retryRes.status, 201);
  const recoveredDoc = retryRes.json?.document as Record<string, unknown>;
  assert.equal(recoveredDoc.status, 'authorized');
  assert.equal(recoveredDoc.number, reservedNumber, 'deve preservar o mesmo número na reemissão');
  assert.ok(
    h.mockNotaas.requests.some((r) => r.method === 'GET' && r.pathname.startsWith('/v1/documents/')),
    'deve consultar GET /v1/documents/:ref antes de reemitir',
  );

  // Cenário 8b: timeout ambíguo onde Notaas JÁ autorizou -> retry reconcilia via GET sem 2º POST!
  h.mockNotaas.requests.length = 0;
  let simulateAmbiguousTimeout = true;
  h.mockNotaas.setHandler((req, res, defaultHandle) => {
    if (req.method === 'POST' && req.pathname === '/v1/nfce' && simulateAmbiguousTimeout) {
      simulateAmbiguousTimeout = false;
      const ref = String(req.body?.externalRef || '');
      const num = Number(req.body?.numero || 2);
      const key = makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '65', number: num });
      // Provedor efetivamente autorizou internamente, mas resposta ao cliente falhou com 503
      h.mockNotaas.documentsByRef.set(ref, {
        id: 'notaas_ambig_1',
        externalRef: ref,
        status: 'authorized',
        cStat: '100',
        xMotivo: 'Autorizado o uso da NF-e',
        numero: num,
        serie: '001',
        accessKey: key,
        protocol: '135260000088888',
        xml: `<nfeProc><NFe><infNFe Id="NFe${key}"></infNFe></NFe></nfeProc>`,
      });
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'UPSTREAM_TIMEOUT' }));
      return;
    }
    defaultHandle();
  });

  const ambig1 = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      clientTransactionId: 'tx_f08_ambiguous',
      paymentMethod: 'pix',
      totalBrl: 150,
      items: [sampleItem()],
    },
  });
  assert.equal(ambig1.status, 503);

  const ambig2 = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      clientTransactionId: 'tx_f08_ambiguous',
      paymentMethod: 'pix',
      totalBrl: 150,
      items: [sampleItem()],
    },
  });
  assert.equal(ambig2.status, 201);
  assert.equal((ambig2.json?.document as Record<string, unknown>).status, 'authorized');
  const postCallsAmbig = h.mockNotaas.requests.filter((r) => r.method === 'POST' && r.pathname === '/v1/nfce');
  assert.equal(postCallsAmbig.length, 1, 'não deve enviar segundo POST quando GET já encontrou autorizado');
});

// =============================================================================
// F09 — Contabilização idempotente de cota mensal fiscal
// =============================================================================
test('F09: cota mensal fiscal incrementa 1x por documento autorizado e 0x em rejeições/duplicidades', async () => {
  const getQuota = () => Number(h.db.dumpDoc(`organizations/${SYNTHETIC_ORG_1}/usageMeters/current`)?.fiscalDocumentsCount || 0);
  assert.equal(getQuota(), 0);

  // 1) Emissão rejeitada -> cota permanece 0
  h.mockNotaas.setHandler((req, res, defaultHandle) => {
    if (req.method === 'POST' && req.pathname === '/v1/nfce') {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ cStat: '539', xMotivo: 'Duplicidade' }));
      return;
    }
    defaultHandle();
  });
  const rej = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: { clientTransactionId: 'tx_f09_rej', paymentMethod: 'dinheiro', totalBrl: 150, items: [sampleItem()] },
  });
  assert.equal(rej.status, 422);
  assert.equal(getQuota(), 0);

  // 2) Emissão autorizada + replay idempotente -> cota = 1
  h.mockNotaas.setHandler(null);
  const ok1 = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: { clientTransactionId: 'tx_f09_ok1', paymentMethod: 'pix', totalBrl: 150, items: [sampleItem()] },
  });
  assert.equal(ok1.status, 201);
  assert.equal(getQuota(), 1);

  await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: { clientTransactionId: 'tx_f09_ok1', paymentMethod: 'pix', totalBrl: 150, items: [sampleItem()] },
  });
  assert.equal(getQuota(), 1);

  // 3) Emissão assíncrona (processing) -> cota ainda 1; webhook authorized -> cota = 2; webhook duplicado -> ainda 2
  const asyncDocId = 'fisc_f09_async';
  const asyncExtId = 'notaas_async_f09';
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/fiscalDocuments/${asyncDocId}`).set({
    id: asyncDocId,
    organizationId: SYNTHETIC_ORG_1,
    storeId: SYNTHETIC_STORE_1,
    orderOrSaleId: 'ord_f09_async',
    model: '65',
    serie: '001',
    number: 55,
    status: 'processing',
    customerName: 'Consumidor',
    totalBrl: 50,
    provider: 'notaas',
    externalId: asyncExtId,
    environment: 'homologacao',
    issuedAt: new Date().toISOString(),
  });
  const whPayload = JSON.stringify({
    event: 'document.authorized',
    storeId: SYNTHETIC_STORE_1,
    data: { id: asyncExtId, status: 'authorized', cStat: '100', protocol: '135260000055555' },
  });
  const whRes1 = await h.request('POST', '/api/webhooks/fiscal/notaas', {
    rawBody: whPayload,
    headers: {
      'x-notaas-signature': h.signWebhookBody(whPayload),
      'x-notaas-delivery-id': 'dlv_f09_1',
    },
  });
  assert.equal(whRes1.status, 200);
  assert.equal(getQuota(), 2);

  // Segundo webhook diferente mantendo authorized não pode contabilizar de novo
  const whRes2 = await h.request('POST', '/api/webhooks/fiscal/notaas', {
    rawBody: whPayload,
    headers: {
      'x-notaas-signature': h.signWebhookBody(whPayload),
      'x-notaas-delivery-id': 'dlv_f09_2',
    },
  });
  assert.equal(whRes2.status, 200);
  assert.equal(getQuota(), 2);
});

// =============================================================================
// F10 — Validação de CPF/CNPJ do destinatário (NF-e 55 obrigatória, NFC-e 65 opcional)
// =============================================================================
test('F10: NF-e 55 exige CPF/CNPJ válido; NFC-e 65 aceita anônimo mas bloqueia documento inválido', async () => {
  // NF-e 55 sem documento -> 400
  const nfeNoDoc = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfe/emit`, {
    token: SYNTHETIC_TOKENS.adminS1,
    body: {
      clientTransactionId: 'tx_f10_nfe_nodoc',
      customerName: 'Cliente Sem Doc',
      customerDocument: '',
      paymentMethod: 'boleto',
      items: [sampleItem()],
    },
  });
  assert.equal(nfeNoDoc.status, 400);
  assert.equal(nfeNoDoc.json?.error, 'INVALID_RECIPIENT_DOCUMENT');
  assert.equal(h.mockNotaas.requests.filter((r) => r.pathname === '/v1/nfe').length, 0);

  // NFC-e 65 com CPF inválido -> 400
  const nfceBadCpf = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      clientTransactionId: 'tx_f10_nfce_badcpf',
      customerName: 'Cliente',
      customerDocument: '111.111.111-11',
      paymentMethod: 'dinheiro',
      items: [sampleItem()],
    },
  });
  assert.equal(nfceBadCpf.status, 400);
  assert.equal(nfceBadCpf.json?.error, 'INVALID_RECIPIENT_DOCUMENT');

  // NFC-e 65 sem CPF/CNPJ -> 201
  const nfceAnon = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      clientTransactionId: 'tx_f10_nfce_anon',
      customerName: 'CONSUMIDOR FINAL',
      paymentMethod: 'dinheiro',
      items: [sampleItem()],
    },
  });
  assert.equal(nfceAnon.status, 201);
});

// =============================================================================
// F11 — Regime Regular IBS/CBS 2026 vs Simples Nacional
// =============================================================================
test('F11: regime_regular bloqueia sem alíquotas IBS/CBS, envia grupos quando configurado, e simples_nacional omite', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-10T15:00:00Z') });
  // 1) Simples Nacional -> omite ibsCbs
  const snRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      clientTransactionId: 'tx_f11_simples',
      paymentMethod: 'pix',
      items: [sampleItem()],
    },
  });
  assert.equal(snRes.status, 201);
  const snReq = h.mockNotaas.requests.find((r) => r.pathname === '/v1/nfce');
  assert.equal((snReq?.body?.totais as Record<string, unknown>)?.ibsCbs, undefined);

  // 2) Muda loja para regime_regular SEM configurar alíquotas -> bloqueia com 400
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/settings/fiscal`).update({ taxRegime: 'regime_regular', crt: '3' });
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/settings/main`).update({ taxRegime: 'regime_regular' });

  const regUnconf = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      clientTransactionId: 'tx_f11_reg_unconf',
      paymentMethod: 'pix',
      items: [sampleItem()],
    },
  });
  assert.equal(regUnconf.status, 400);
  assert.equal(regUnconf.json?.error, 'FISCAL_IBS_CBS_NOT_CONFIGURED');

  // 3) Configura alíquotas IBS/CBS no item -> envia itens[].impostos.ibsCbs e totais.ibsCbs
  h.mockNotaas.requests.length = 0;
  const regConf = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: {
      clientTransactionId: 'tx_f11_reg_conf',
      paymentMethod: 'pix',
      items: [sampleItem({ ibsPercent: 0.1, cbsPercent: 0.9, ibsCbsClass: '000001' })],
    },
  });
  assert.equal(regConf.status, 201, `esperava 201, recebeu ${regConf.status}: ${regConf.text}`);
  const regReq = h.mockNotaas.requests.find((r) => r.pathname === '/v1/nfce');
  const regTotais = regReq?.body?.totais as Record<string, unknown>;
  assert.ok(regTotais?.ibsCbs, 'totais.ibsCbs deve existir no regime_regular');
  const ibsCbsTot = regTotais.ibsCbs as Record<string, unknown>;
  assert.equal(ibsCbsTot.vIBS, 0.15); // 0.1% de 150
  assert.equal(ibsCbsTot.vCBS, 1.35); // 0.9% de 150
  const regItens = regReq?.body?.itens as Array<Record<string, unknown>>;
  assert.ok((regItens[0].impostos as Record<string, unknown>)?.ibsCbs);
});

// =============================================================================
// F12 — Cancelamento rejeitado em HTTP 200 não marca canceled
// =============================================================================
test('F12: cancelamento rejeitado em HTTP 200 preserva status authorized e grava erro; cStat 135 cancela', async () => {
  const emitRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: { clientTransactionId: 'tx_f12_doc', paymentMethod: 'pix', items: [sampleItem()] },
  });
  const docId = (emitRes.json?.document as Record<string, unknown>).id as string;

  // Provedor devolve HTTP 200 mas com rejeição SEFAZ 501
  h.mockNotaas.setHandler((req, res, defaultHandle) => {
    if (req.method === 'POST' && req.pathname.endsWith('/cancel')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: false,
          status: 'rejected',
          cStat: '501',
          xMotivo: 'Prazo de cancelamento superior ao previsto na legislação',
        }),
      );
      return;
    }
    defaultHandle();
  });

  const cancelRej = await h.request(
    'POST',
    `/api/stores/${SYNTHETIC_STORE_1}/fiscal/documents/${docId}/cancel`,
    {
      token: SYNTHETIC_TOKENS.adminS1,
      body: { reason: 'Cliente desistiu da compra após entrega' },
    },
  );
  assert.equal(cancelRej.status, 422);
  const storedAfterRej = h.db.dumpDoc(`stores/${SYNTHETIC_STORE_1}/fiscalDocuments/${docId}`);
  assert.equal(storedAfterRej?.status, 'authorized', 'não deve marcar canceled quando SEFAZ rejeitou');
  assert.ok(String(storedAfterRej?.lastCancellationError || '').includes('Prazo de cancelamento'));

  // Agora provedor confirma cStat 135 -> marca canceled
  h.mockNotaas.setHandler(null);
  const cancelOk = await h.request(
    'POST',
    `/api/stores/${SYNTHETIC_STORE_1}/fiscal/documents/${docId}/cancel`,
    {
      token: SYNTHETIC_TOKENS.adminS1,
      body: { reason: 'Cancelamento autorizado dentro do prazo legal' },
    },
  );
  assert.equal(cancelOk.status, 200);
  const storedAfterOk = h.db.dumpDoc(`stores/${SYNTHETIC_STORE_1}/fiscalDocuments/${docId}`);
  assert.equal(storedAfterOk?.status, 'canceled');
});

// =============================================================================
// F13 — Inutilização avança numeração, impede sobreposição e evita reuso
// =============================================================================
test('F13: inutilização de faixa 10..15 avança contador, impede sobreposição (409) e emissão pula faixa', async () => {
  // Ajusta próximo número para 10
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/settings/fiscal`).update({ nfceNextNumber: 10 });
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/settings/main`).update({ nfceNextNumber: 10 });

  const inutRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/inutilize`, {
    token: SYNTHETIC_TOKENS.adminS1,
    body: {
      model: '65',
      serie: '001',
      startNumber: 10,
      endNumber: 15,
      reason: 'Salto de numeração por falha de energia elétrica',
    },
  });
  assert.equal(inutRes.status, 200, `inutilização falhou: ${inutRes.text}`);

  // Sobreposição bloqueada com 409
  const overlapRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/inutilize`, {
    token: SYNTHETIC_TOKENS.adminS1,
    body: {
      model: '65',
      serie: '001',
      startNumber: 14,
      endNumber: 18,
      reason: 'Tentativa de inutilização sobreposta para teste',
    },
  });
  assert.equal(overlapRes.status, 409);

  // Próxima emissão DEVE usar número 16
  const emitRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: { clientTransactionId: 'tx_f13_after_inut', paymentMethod: 'dinheiro', items: [sampleItem()] },
  });
  assert.equal(emitRes.status, 201);
  assert.equal((emitRes.json?.document as Record<string, unknown>).number, 16);
});

// =============================================================================
// F14, F15, F16, F17, F18 — Webhooks: segredo obrigatório, HMAC rawBody,
// deduplicação por evento, monotonicidade e atomicidade/rollback transacional
// =============================================================================
test('F14 + F15 + F16 + F17 + F18: hardening completo de webhooks fiscais', async () => {
  const docId = 'fisc_wh_doc_1';
  const extId = 'notaas_wh_ext_1';
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/fiscalDocuments/${docId}`).set({
    id: docId,
    organizationId: SYNTHETIC_ORG_1,
    storeId: SYNTHETIC_STORE_1,
    orderOrSaleId: 'sale_wh_1',
    model: '65',
    serie: '001',
    number: 77,
    status: 'processing',
    customerName: 'Cliente WH',
    totalBrl: 100,
    provider: 'notaas',
    externalId: extId,
    environment: 'homologacao',
    issuedAt: '2026-10-12T10:00:00.000Z',
  });

  // F14: sem segredo configurado -> 401
  const prevNotaasSec = process.env.NOTAAS_WEBHOOK_SECRET;
  const prevFiscalSec = process.env.FISCAL_WEBHOOK_SECRET;
  delete process.env.NOTAAS_WEBHOOK_SECRET;
  delete process.env.FISCAL_WEBHOOK_SECRET;
  const bodyAuth = JSON.stringify({
    event: 'document.authorized',
    storeId: SYNTHETIC_STORE_1,
    data: { id: extId, status: 'authorized', cStat: '100', protocol: '135260000077777' },
  });
  const noSecRes = await h.request('POST', '/api/webhooks/fiscal/notaas', { rawBody: bodyAuth });
  assert.equal(noSecRes.status, 401);
  assert.equal(noSecRes.json?.error, 'WEBHOOK_SECRET_NOT_CONFIGURED');
  process.env.NOTAAS_WEBHOOK_SECRET = prevNotaasSec;
  process.env.FISCAL_WEBHOOK_SECRET = prevFiscalSec;

  // F15: HMAC inválido ou corpo adulterado -> 401
  const validSig = h.signWebhookBody(bodyAuth);
  const badSigRes = await h.request('POST', '/api/webhooks/fiscal/notaas', {
    rawBody: `${bodyAuth} `, // 1 espaço adulterado quebra HMAC do rawBody
    headers: { 'x-notaas-signature': validSig, 'x-notaas-delivery-id': 'dlv_tampered' },
  });
  assert.equal(badSigRes.status, 401);

  // F18: falha transacional durante processamento do webhook -> rollback completo, retry posterior funciona
  h.db.failNextCommitPathSubstring = `fiscalDocuments/${docId}`;
  const failRes = await h.request('POST', '/api/webhooks/fiscal/notaas', {
    rawBody: bodyAuth,
    headers: { 'x-notaas-signature': validSig, 'x-notaas-delivery-id': 'dlv_f18_atomic' },
  });
  assert.equal(failRes.status, 500);
  assert.equal(h.db.dumpDoc(`stores/${SYNTHETIC_STORE_1}/fiscalDocuments/${docId}`)?.status, 'processing');

  // Reenvio com o MESMO deliveryId após rollback deve ser processado (não preso como duplicado!)
  const retryAtomic = await h.request('POST', '/api/webhooks/fiscal/notaas', {
    rawBody: bodyAuth,
    headers: { 'x-notaas-signature': validSig, 'x-notaas-delivery-id': 'dlv_f18_atomic' },
  });
  assert.equal(retryAtomic.status, 200);
  assert.equal(retryAtomic.json?.duplicate, undefined);
  assert.equal(retryAtomic.json?.updatedDocId, docId);
  assert.equal(h.db.dumpDoc(`stores/${SYNTHETIC_STORE_1}/fiscalDocuments/${docId}`)?.status, 'authorized');

  // F16a: reenvio do MESMO deliveryId -> duplicate: true
  const dupRes = await h.request('POST', '/api/webhooks/fiscal/notaas', {
    rawBody: bodyAuth,
    headers: { 'x-notaas-signature': validSig, 'x-notaas-delivery-id': 'dlv_f18_atomic' },
  });
  assert.equal(dupRes.status, 200);
  assert.equal(dupRes.json?.duplicate, true);

  // F17: evento atrasado (processing após authorized) -> ignorado sem regredir estado
  const bodyLateProc = JSON.stringify({
    event: 'document.processing',
    storeId: SYNTHETIC_STORE_1,
    data: { id: extId, status: 'processing' },
  });
  const lateRes = await h.request('POST', '/api/webhooks/fiscal/notaas', {
    rawBody: bodyLateProc,
    headers: {
      'x-notaas-signature': h.signWebhookBody(bodyLateProc),
      'x-notaas-delivery-id': 'dlv_f17_late',
    },
  });
  assert.equal(lateRes.status, 200);
  assert.equal(lateRes.json?.ignoredRegression, true);
  assert.equal(h.db.dumpDoc(`stores/${SYNTHETIC_STORE_1}/fiscalDocuments/${docId}`)?.status, 'authorized');

  // F16b: segundo evento distinto para o MESMO documento (canceled) -> processado normalmente!
  const bodyCancel = JSON.stringify({
    event: 'document.canceled',
    storeId: SYNTHETIC_STORE_1,
    data: { id: extId, status: 'canceled', cStat: '135', protocol: '135269999977777' },
  });
  const cancelWhRes = await h.request('POST', '/api/webhooks/fiscal/notaas', {
    rawBody: bodyCancel,
    headers: {
      'x-notaas-signature': h.signWebhookBody(bodyCancel),
      'x-notaas-delivery-id': 'dlv_f16_cancel',
    },
  });
  assert.equal(cancelWhRes.status, 200);
  assert.equal(cancelWhRes.json?.updatedDocId, docId);
  assert.equal(h.db.dumpDoc(`stores/${SYNTHETIC_STORE_1}/fiscalDocuments/${docId}`)?.status, 'canceled');
});

// =============================================================================
// F19, F20, F21 — DistDF-e resumo sem XML, idempotência por chave e múltiplos <rastro>
// =============================================================================
test('F19 + F20 + F21: DistDF-e resumo sem XML, integração idempotente por chave e múltiplos <rastro> + bloqueio XXE', async () => {
  const keySummary = makeValidAccessKey({ cnpj14: '45997418000153', model: '55', number: 7001 });
  const keyFull = makeValidAccessKey({ cnpj14: '45997418000153', model: '55', number: 7002 });

  const fullXml = buildSupplierNfeXml({
    accessKey: keyFull,
    supplierCnpj: '45997418000153',
    destCnpj: SYNTHETIC_STORE_1_CNPJ,
    number: 7002,
    items: [
      {
        code: 'SUP-VAC-01',
        name: 'Vacina V10 Importada',
        ncm: '30023090',
        cfop: '1403',
        unit: 'UN',
        qty: 10,
        unitPrice: 35.0,
        rastros: [
          { nLote: 'LOTE-A-2027', qLote: 6, dVal: '2027-06-30' },
          { nLote: 'LOTE-B-2027', qLote: 4, dVal: '2027-09-30' },
        ],
      },
    ],
  });

  let callIdx = 0;
  h.mockNotaas.setHandler((req, res, defaultHandle) => {
    if (req.method === 'GET' && req.pathname === '/v1/dfe/inbound') {
      callIdx += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          lastNsu: '000000000000042',
          documents: [
            // F19: documento resumo (resNFe) SEM campo xml
            {
              id: `res_id_${callIdx}`,
              accessKey: keySummary,
              nsu: '000000000000041',
              issuerName: 'Fornecedor Resumo Ltda',
              issuerCnpj: '45997418000153',
              destinationCnpj: SYNTHETIC_STORE_1_CNPJ,
              totalBrl: 500,
              issuedAt: '2026-10-15T10:00:00.000Z',
              manifestStatus: 'pendente',
            },
            // F20 + F21: nota completa com 2 <rastro> e note.id mudando entre buscas
            {
              id: `full_id_${callIdx}`,
              accessKey: keyFull,
              nsu: '000000000000042',
              issuerName: 'Distribuidora CampoVerde Ltda',
              issuerCnpj: '45997418000153',
              destinationCnpj: SYNTHETIC_STORE_1_CNPJ,
              totalBrl: 350,
              issuedAt: '2026-10-15T14:20:00.000Z',
              manifestStatus: 'ciencia',
              xml: fullXml,
            },
          ],
        }),
      );
      return;
    }
    defaultHandle();
  });

  // F19: busca DistDF-e não falha por xmlContent: undefined
  const searchRes = await h.request('GET', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/inbound/search`, {
    token: SYNTHETIC_TOKENS.stockistS1,
  });
  assert.equal(searchRes.status, 200, `inbound search falhou: ${searchRes.text}`);

  // F20: duas chamadas concorrentes de auto-integrate com mesmo accessKey (mesmo com note.id diferente) somam estoque APENAS 1x
  const [int1, int2] = await Promise.all([
    h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/inbound/auto-integrate`, {
      token: SYNTHETIC_TOKENS.adminS1,
      body: {},
    }),
    h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/inbound/auto-integrate`, {
      token: SYNTHETIC_TOKENS.adminS1,
      body: {},
    }),
  ]);
  assert.equal(int1.status, 200, `auto-integrate 1 falhou: ${int1.text}`);
  assert.equal(int2.status, 200, `auto-integrate 2 falhou: ${int2.text}`);

  // Verifica estoque e 2 lotes FEFO distintos (F21) + CFOP de saída gravado no produto (F04)
  const variants = h.db.listEntries(`stores/${SYNTHETIC_STORE_1}/productVariants`, false);
  const vacVar = variants.find((v) => String(v.data.productName || '').includes('Vacina V10'));
  assert.ok(vacVar, 'variante Vacina V10 deve ter sido criada');
  assert.equal(vacVar.data.stockQty, 10, 'estoque deve ser exatamente 10 (não 20 por concorrência)');

  const batches = h.db
    .listEntries(`stores/${SYNTHETIC_STORE_1}/batches`, false)
    .filter((b) => b.data.nfeKey === keyFull);
  assert.equal(batches.length, 2, 'deve criar 2 lotes FEFO distintos a partir dos 2 <rastro>');
  const lotA = batches.find((b) => b.data.batchCode === 'LOTE-A-2027');
  const lotB = batches.find((b) => b.data.batchCode === 'LOTE-B-2027');
  assert.equal(lotA?.data.quantity, 6);
  assert.equal(lotA?.data.expiresAt, '2027-06-30');
  assert.equal(lotB?.data.quantity, 4);
  assert.equal(lotB?.data.expiresAt, '2027-09-30');

  const prod = h.db.dumpDoc(`stores/${SYNTHETIC_STORE_1}/products/${vacVar.data.productId}`);
  assert.ok(String(prod?.cfop || '').startsWith('5'), `produto importado deve salvar CFOP de saída, recebeu ${prod?.cfop}`);

  // F21 extra: parser XML rejeita XXE e rejeita soma de <rastro> divergente de <qCom>
  const { parseNfeSupplierXml } = await import('../../src/lib/nfeXmlParser.ts');
  assert.throws(
    () => parseNfeSupplierXml('<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><nfeProc/>'),
    /DOCTYPE|ENTITY/i,
  );
  const badRastroXml = buildSupplierNfeXml({
    accessKey: keyFull,
    supplierCnpj: '45997418000153',
    destCnpj: SYNTHETIC_STORE_1_CNPJ,
    items: [
      {
        code: 'X1',
        name: 'Item Divergente',
        ncm: '30023090',
        cfop: '1102',
        qty: 10,
        unitPrice: 10,
        rastros: [
          { nLote: 'L1', qLote: 3, dVal: '2027-06-30' },
          { nLote: 'L2', qLote: 4, dVal: '2027-07-30' },
        ],
      },
    ],
  });
  assert.throws(() => parseNfeSupplierXml(badRastroXml), /rastro|lote/i);
});

// =============================================================================
// F22, F23, F24 — Exportação ZIP mensal (fuso SP, paginação >500, sem XML sintético)
// =============================================================================
test('F22 + F24: ZIP mensal respeita America/Sao_Paulo, exclui rejeitadas/pendentes e nunca fabrica XML sintético', async () => {
  // F22: 2026-11-01T01:30:00.000Z == 2026-10-31 22:30 em America/Sao_Paulo -> pertence a 2026-10!
  const keyBoundary = makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '65', number: 101 });
  const keyMissingXml = makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '65', number: 102 });
  const keyRejected = makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '65', number: 103 });
  const keyPending = makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '65', number: 104 });

  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/fiscalDocuments/doc_boundary`).set({
    id: 'doc_boundary',
    organizationId: SYNTHETIC_ORG_1,
    storeId: SYNTHETIC_STORE_1,
    orderOrSaleId: 's_101',
    model: '65',
    serie: '001',
    number: 101,
    status: 'authorized',
    customerName: 'Boundary SP',
    totalBrl: 50,
    accessKey: keyBoundary,
    provider: 'notaas',
    environment: 'homologacao',
    xmlContent: `<nfeProc><NFe><infNFe Id="NFe${keyBoundary}"><ide><nNF>101</nNF></ide></infNFe></NFe></nfeProc>`,
    issuedAt: '2026-11-01T01:30:00.000Z',
  });

  // F24: autorizado sem xmlContent e sem XML no provedor (404) -> NÃO fabricar cStat 100!
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/fiscalDocuments/doc_no_xml`).set({
    id: 'doc_no_xml',
    organizationId: SYNTHETIC_ORG_1,
    storeId: SYNTHETIC_STORE_1,
    orderOrSaleId: 's_102',
    model: '65',
    serie: '001',
    number: 102,
    status: 'authorized',
    customerName: 'Sem XML',
    totalBrl: 60,
    accessKey: keyMissingXml,
    externalId: 'notaas_missing_xml_102',
    provider: 'notaas',
    environment: 'homologacao',
    issuedAt: '2026-10-20T15:00:00.000Z',
  });

  // F24: rejeitada e pendente NÃO entram no ZIP
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/fiscalDocuments/doc_rejected`).set({
    id: 'doc_rejected',
    organizationId: SYNTHETIC_ORG_1,
    storeId: SYNTHETIC_STORE_1,
    orderOrSaleId: 's_103',
    model: '65',
    serie: '001',
    number: 103,
    status: 'rejected',
    customerName: 'Rejeitada',
    totalBrl: 70,
    accessKey: keyRejected,
    provider: 'notaas',
    environment: 'homologacao',
    xmlContent: '<xml>nao deve entrar</xml>',
    issuedAt: '2026-10-20T16:00:00.000Z',
  });
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/fiscalDocuments/doc_pending`).set({
    id: 'doc_pending',
    organizationId: SYNTHETIC_ORG_1,
    storeId: SYNTHETIC_STORE_1,
    orderOrSaleId: 's_104',
    model: '65',
    serie: '001',
    number: 104,
    status: 'pending_contingency',
    customerName: 'Pendente',
    totalBrl: 80,
    accessKey: keyPending,
    provider: 'notaas',
    environment: 'homologacao',
    issuedAt: '2026-10-20T17:00:00.000Z',
  });

  const zipRes = await h.request(
    'GET',
    `/api/stores/${SYNTHETIC_STORE_1}/fiscal/documents/monthly-xml?month=2026-10`,
    { token: SYNTHETIC_TOKENS.adminS1 },
  );
  assert.equal(zipRes.status, 200, `ZIP mensal falhou: ${zipRes.text}`);
  const entries = parseZipEntries(zipRes.buffer);
  const xmlEntries = entries.filter((e) => e.filename.endsWith('.xml'));
  assert.equal(xmlEntries.length, 1, 'somente doc_boundary tem XML real válido');
  assert.ok(xmlEntries[0].filename.includes(keyBoundary));

  const manifestEntry = entries.find((e) => e.filename === 'resumo_2026-10.json');
  assert.ok(manifestEntry, 'manifest resumo_2026-10.json deve existir');
  const manifest = JSON.parse(manifestEntry.content.toString('utf8')) as {
    totalDocumentos: number;
    totalAusentes: number;
    ausentes: Array<{ id: string }>;
  };
  assert.equal(manifest.totalDocumentos, 1);
  assert.equal(manifest.totalAusentes, 1);
  assert.equal(manifest.ausentes[0].id, 'doc_no_xml');
});

test('F23: ZIP mensal pagina além de 500 documentos com startAfter e exporta todos os 530 XMLs', async () => {
  const totalDocs = 530;
  for (let i = 1; i <= totalDocs; i++) {
    const key = makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '65', number: 2000 + i });
    const id = `doc_202609_${String(i).padStart(4, '0')}`;
    await h.db.doc(`stores/${SYNTHETIC_STORE_1}/fiscalDocuments/${id}`).set({
      id,
      organizationId: SYNTHETIC_ORG_1,
      storeId: SYNTHETIC_STORE_1,
      orderOrSaleId: `sale_${i}`,
      model: '65',
      serie: '001',
      number: 2000 + i,
      status: 'authorized',
      customerName: 'Consumidor',
      totalBrl: 10,
      accessKey: key,
      provider: 'notaas',
      environment: 'homologacao',
      xmlContent: `<nfeProc><NFe><infNFe Id="NFe${key}"></infNFe></NFe></nfeProc>`,
      issuedAt: '2026-09-15T14:00:00.000Z',
    });
  }

  const zipRes = await h.request(
    'GET',
    `/api/stores/${SYNTHETIC_STORE_1}/fiscal/documents/monthly-xml?month=2026-09`,
    { token: SYNTHETIC_TOKENS.adminS1 },
  );
  assert.equal(zipRes.status, 200);
  const entries = parseZipEntries(zipRes.buffer);
  const xmlFiles = entries.filter((e) => e.filename.endsWith('.xml'));
  assert.equal(xmlFiles.length, totalDocs, `esperava ${totalDocs} XMLs exportados, obteve ${xmlFiles.length}`);
});

// =============================================================================
// F25 + F26 — CNPJ Alfanumérico (IN RFB nº 2.229/2024) em XML de entrada,
// configuração fiscal e syncCompany
// =============================================================================
test('F25 + F26: CNPJ alfanumérico válido preservado em config, syncCompany e importação XML; DV inválido rejeitado', async () => {
  const validAlphaStoreCnpj = makeValidAlphanumericCnpj('12ABC34501DE');
  const validAlphaSupplierCnpj = makeValidAlphanumericCnpj('98XYZ7650001');
  const invalidAlphaCnpj = `${validAlphaStoreCnpj.slice(0, 12)}99`;

  // F26a: DV inválido -> 400
  const badCfg = await h.request('PUT', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/config`, {
    token: SYNTHETIC_TOKENS.adminS1,
    body: { cnpj: invalidAlphaCnpj },
  });
  assert.equal(badCfg.status, 400);

  // F26b: CNPJ alfanumérico válido -> aceito, formatado preservando letras e enviado intacto no syncCompany
  const okCfg = await h.request('PUT', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/config`, {
    token: SYNTHETIC_TOKENS.adminS1,
    body: { cnpj: validAlphaStoreCnpj },
  });
  assert.equal(okCfg.status, 200, `config alpha falhou: ${okCfg.text}`);
  const cfgDto = okCfg.json?.config as Record<string, unknown>;
  assert.equal(cfgDto.hasCnpj, true);
  assert.ok(
    String(cfgDto.cnpjMasked || '').endsWith(`-${validAlphaStoreCnpj.slice(-2)}`),
    `esperava DV preservado em cnpjMasked: ${cfgDto.cnpjMasked}`,
  );
  const storedMain = h.db.dumpDoc(`stores/${SYNTHETIC_STORE_1}/settings/main`);
  assert.ok(String(storedMain?.cnpj || '').includes('ABC'), `esperava letras preservadas em ${storedMain?.cnpj}`);

  const syncRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/companies/sync`, {
    token: SYNTHETIC_TOKENS.adminS1,
    body: {},
  });
  assert.equal(syncRes.status, 200);
  const syncReq = h.mockNotaas.requests.find((r) => r.method === 'POST' && r.pathname === '/v1/companies');
  assert.equal(syncReq?.body?.cnpj, validAlphaStoreCnpj, 'syncCompany deve enviar CNPJ alfanumérico sem corromper letras');

  // F25: XML de entrada com CNPJ alfanumérico do fornecedor e destinatário + chave de 44 chars alfanuméricos
  const alphaAccessKey = makeValidAccessKey({
    cnpj14: validAlphaSupplierCnpj,
    model: '55',
    number: 8801,
  });
  const alphaXml = buildSupplierNfeXml({
    accessKey: alphaAccessKey,
    supplierCnpj: validAlphaSupplierCnpj,
    supplierName: 'Fornecedor Alpha 2026 Ltda',
    destCnpj: validAlphaStoreCnpj,
    number: 8801,
    items: [
      {
        code: 'ALP-01',
        name: 'Suplemento Alpha 2026',
        ncm: '23099090',
        cfop: '1102',
        unit: 'UN',
        qty: 5,
        unitPrice: 40,
      },
    ],
  });

  h.mockNotaas.setHandler((req, res, defaultHandle) => {
    if (req.method === 'GET' && req.pathname === '/v1/dfe/inbound') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          lastNsu: '000000000000099',
          documents: [
            {
              id: 'alpha_inbound_1',
              accessKey: alphaAccessKey,
              nsu: '000000000000099',
              issuerName: 'Fornecedor Alpha 2026 Ltda',
              issuerCnpj: validAlphaSupplierCnpj,
              destinationCnpj: validAlphaStoreCnpj,
              totalBrl: 200,
              issuedAt: '2026-10-18T12:00:00.000Z',
              manifestStatus: 'ciencia',
              xml: alphaXml,
            },
          ],
        }),
      );
      return;
    }
    defaultHandle();
  });

  const intAlpha = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/inbound/auto-integrate`, {
    token: SYNTHETIC_TOKENS.adminS1,
    body: {},
  });
  assert.equal(intAlpha.status, 200, `auto-integrate alpha falhou: ${intAlpha.text}`);
  assert.equal(intAlpha.json?.integratedNotesCount, 1);
  const alphaVariants = h.db
    .listEntries(`stores/${SYNTHETIC_STORE_1}/productVariants`, false)
    .find((v) => String(v.data.productName || '').includes('Suplemento Alpha'));
  assert.equal(alphaVariants?.data.stockQty, 5);
});

// =============================================================================
// Segurança, RBAC, Isolamento Multi-Tenant e Proteção de Segredos
// =============================================================================
test('Segurança e RBAC: 401 sem token, 403 cross-store, 403 cashier, segredos ocultos e justificativa < 15 chars', async () => {
  // 1) 401 sem token
  const noAuth = await h.request('GET', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/config`);
  assert.equal(noAuth.status, 401);

  // 2) 403 cross-store (admin da store_beta tentando acessar store_alpha)
  const crossStore = await h.request('GET', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/config`, {
    token: SYNTHETIC_TOKENS.adminS2,
  });
  assert.equal(crossStore.status, 403);

  // 3) Segredos nunca expostos em GET /fiscal/config e armazenados criptografados
  const cfgRes = await h.request('GET', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/config`, {
    token: SYNTHETIC_TOKENS.adminS1,
  });
  assert.equal(cfgRes.status, 200);
  assert.equal(cfgRes.text.includes(SYNTHETIC_API_KEY), false, 'API Key jamais deve aparecer na resposta');
  assert.equal(cfgRes.text.includes(SYNTHETIC_CSC_TOKEN), false, 'CSC Token jamais deve aparecer na resposta');
  assert.equal(cfgRes.text.includes(SYNTHETIC_WEBHOOK_SECRET), false, 'Webhook secret jamais deve vazar');
  const rawSecrets = h.db.dumpDoc(`stores/${SYNTHETIC_STORE_1}/private_secrets/fiscal`);
  assert.ok(rawSecrets?.apiKeyEncrypted && rawSecrets.apiKeyEncrypted !== SYNTHETIC_API_KEY, 'API Key deve estar criptografada');

  // 4) Cashier recebe 403 em PUT /fiscal/config, cancelamento e inutilização
  const cashierCfg = await h.request('PUT', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/config`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: { uf: 'RJ' },
  });
  assert.equal(cashierCfg.status, 403);

  const cashierInut = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/inutilize`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: { model: '65', serie: '001', startNumber: 50, endNumber: 51, reason: 'Teste de permissão cashier' },
  });
  assert.equal(cashierInut.status, 403);

  // Emite um doc para testar RBAC e validação de justificativa no cancelamento
  const emitted = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.cashierS1,
    body: { clientTransactionId: 'tx_sec_cancel', paymentMethod: 'dinheiro', items: [sampleItem()] },
  });
  const docId = (emitted.json?.document as Record<string, unknown>).id as string;

  const cashierCancel = await h.request(
    'POST',
    `/api/stores/${SYNTHETIC_STORE_1}/fiscal/documents/${docId}/cancel`,
    {
      token: SYNTHETIC_TOKENS.cashierS1,
      body: { reason: 'Tentativa de cancelamento por caixa sem permissão' },
    },
  );
  assert.equal(cashierCancel.status, 403);

  // 5) Justificativa de cancelamento < 15 caracteres -> 400
  const shortCancel = await h.request(
    'POST',
    `/api/stores/${SYNTHETIC_STORE_1}/fiscal/documents/${docId}/cancel`,
    {
      token: SYNTHETIC_TOKENS.adminS1,
      body: { reason: 'curta demais' },
    },
  );
  assert.equal(shortCancel.status, 400);
});
