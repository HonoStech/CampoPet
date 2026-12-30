/**
 * Suíte completa de testes de integração fiscal CampoPet (F01–F26 + Segurança/RBAC).
 * Executa contra o Express real (`createApiApp`) + órgãos fiscais simulados + Firestore em memória estrito.
 */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import {
  buildSupplierNfeXml,
  makeValidAccessKey,
  makeValidAlphanumericCnpj,
  parseZipEntries,
  startFiscalIntegrationHarness,
  SYNTHETIC_ADDRESS,
  SYNTHETIC_ORG_1,
  SYNTHETIC_PFX_PASSWORD,
  SYNTHETIC_STORE_1,
  SYNTHETIC_STORE_1_CNPJ,
  SYNTHETIC_STORE_2,
  SYNTHETIC_TOKENS,
  type FiscalIntegrationHarness,
} from './harness.ts';
import {
  authorizationReply,
  connectionLost,
  readXmlBlock,
  readXmlItems,
  readXmlTag,
  soapReply,
  type FakeNote,
} from '../support/fakeGov.ts';
import { createTestPfx } from '../support/testCertificate.ts';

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

/** Nota que a SEFAZ já conhece, sem ter passado pelo teste. */
function knownNote(accessKey: string, overrides: Partial<FakeNote> = {}): FakeNote {
  return { accessKey, xml: '', protocol: '135260000099999', receivedAt: '2026-10-10T09:00:00-03:00', isCanceled: false, events: [], ...overrides };
}

// =============================================================================
// F01, F01b, F01c — Emissão básica, sem undefined, idempotência e refresh
// =============================================================================
test('F01 + F01b + F01c: emissão NFC-e autorizada sem undefined, idempotência e refresh de processing', async () => {
  // F01: emissão autorizada
  const res1 = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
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
  assert.equal(h.gov.count('autorizacao'), 1);
  assert.match(String(doc1.xmlContent), /^<\?xml[^>]*><nfeProc .*<protNFe /s, 'guarda a nota assinada com o protocolo');

  // F01b: repetição com mesmo clientTransactionId não chama a SEFAZ novamente
  const res2 = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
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
  assert.equal(h.gov.count('autorizacao'), 1);

  // F01c: documento em processing atualizado via refresh=true (limpa friendlyError com FieldValue.delete() sem undefined)
  const procDocId = 'fisc_f01c_proc';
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
    accessKey: key44,
    provider: 'sefaz',
    externalRef: 'ref_proc_99',
    friendlyError: 'Aguardando retorno SEFAZ',
    environment: 'homologation',
    issuedAt: '2026-10-10T12:00:00.000Z',
  });
  h.gov.notes.set(key44, knownNote(key44));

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
// F02 — Conteúdo da NFC-e enviada à SEFAZ
// =============================================================================
test('F02: XML enviado à SEFAZ leva natureza, pagamento, emitente e itens da venda', async () => {
  const res = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
    body: {
      clientTransactionId: 'tx_f02_0001',
      customerName: 'Maria Teste',
      paymentMethod: 'pix',
      totalBrl: 150.0,
      items: [sampleItem()],
    },
  });
  assert.equal(res.status, 201);
  const xml = h.gov.lastNote;
  assert.equal(readXmlTag(xml, 'natOp'), 'VENDA DE MERCADORIA');
  assert.equal(readXmlTag(xml, 'mod'), '65');
  assert.equal(readXmlTag(xml, 'tpAmb'), '2');
  assert.equal(readXmlTag(readXmlBlock(xml, 'pag'), 'tPag'), '17'); // Pix SEFAZ
  assert.equal(readXmlTag(readXmlBlock(xml, 'pag'), 'vPag'), '150.00');
  const emit = readXmlBlock(xml, 'emit');
  assert.equal(readXmlTag(emit, 'CNPJ'), SYNTHETIC_STORE_1_CNPJ);
  assert.equal(readXmlTag(emit, 'CRT'), '1');
  assert.equal(readXmlTag(emit, 'cMun'), '3543402', 'usa o município escolhido pela loja');
  const [first, ...others] = readXmlItems(xml);
  assert.equal(others.length, 0);
  // Em homologação a própria SEFAZ exige esta descrição no primeiro item.
  assert.equal(readXmlTag(first, 'xProd'), 'NOTA FISCAL EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL');
  assert.equal(readXmlTag(first, 'NCM'), '23091000');
  assert.equal(readXmlTag(first, 'CFOP'), '5102');
  assert.equal(readXmlTag(first, 'qCom'), '1.0000');
  assert.equal(Number(readXmlTag(first, 'vUnCom')), 150);
  assert.equal(readXmlTag(first, 'vProd'), '150.00');
  assert.match(readXmlBlock(xml, 'infNFeSupl'), /<qrCode>https:[^<]*\?p=\d{44}\|3\|2</, 'QR Code versão 3, sem CSC');
});

// =============================================================================
// F03 — Reconciliação contábil em centavos (granel, desconto, bloqueio de divergência)
// =============================================================================
test('F03: bloqueia total divergente (400) e aceita soma exata em centavos com granel e desconto', async () => {
  // Divergência explícita (inclusive totalBrl = 0 ou diferente)
  const badRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
    body: {
      clientTransactionId: 'tx_f03_mismatch',
      paymentMethod: 'dinheiro',
      totalBrl: 99.99,
      items: [sampleItem({ qty: 1, unitPrice: 150.0 })],
    },
  });
  assert.equal(badRes.status, 400);
  assert.equal(badRes.json?.error, 'FISCAL_TOTAL_MISMATCH');
  assert.equal(h.gov.count('autorizacao'), 0);

  // Granel 0.333 kg * R$ 19,99 = R$ 6,66 + R$ 10,00 - desconto R$ 1,00 = R$ 15,66
  const okRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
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
  const total = readXmlBlock(h.gov.lastNote, 'ICMSTot');
  assert.equal(readXmlTag(total, 'vProd'), '16.66');
  assert.equal(readXmlTag(total, 'vDesc'), '1.00');
  assert.equal(readXmlTag(total, 'vNF'), '15.66');
});

// =============================================================================
// F04 — CFOP sempre de saída (5xxx/6xxx), nunca entrada (1xxx/2xxx/3xxx)
// =============================================================================
test('F04: produto cadastrado com CFOP de entrada (1403/1102) emite CFOP de saída (5405, 6404 para empresa e 6108 para consumidor de fora)', async () => {
  // Venda interna SP -> SP (produto tem cfop='1403' no cadastro)
  const internalRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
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
  assert.equal(readXmlTag(h.gov.lastNote, 'CFOP'), '5405');

  // Venda interestadual SP -> MG (NF-e 55)
  const sellToMg = (clientTransactionId: string, customerStateRegistration = '') => h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfe/emit`, {
    token: SYNTHETIC_TOKENS.adminS1,
    body: {
      clientTransactionId,
      customerStateRegistration,
      customerName: 'Agro Minas Ltda',
      customerDocument: '45997418000153',
      customerUf: 'MG',
      customerAddress: { ...SYNTHETIC_ADDRESS, codigoMunicipio: '3106200', cidade: 'Belo Horizonte', uf: 'MG', cep: '30110000' },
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
  // Produto com CSOSN 500 (ST) em venda interestadual: 6404 para contribuinte e 6108 para os outros (jamais 2102)
  for (const [id, registration, cfop] of [['tx_f04_empresa', '0623079040081', '6404'], ['tx_f04_consumidor', '', '6108']]) {
    const interRes = await sellToMg(id, registration);
    assert.equal(interRes.status, 201, interRes.text);
    assert.equal(readXmlTag(h.gov.lastNote, 'CFOP'), cfop);
    assert.equal(readXmlTag(h.gov.lastNote, 'idDest'), '2');
  }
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
  assert.equal(readXmlTag(h.gov.lastNote, 'NCM'), '23091000');
  assert.equal(readXmlTag(h.gov.lastNote, 'CFOP'), '5102');
  const [stored] = (resOk.json?.document as { items: Array<{ name: string }> }).items;
  assert.ok(stored.name.includes('Ração Premium Cães Adultos 15kg'));

  // Produto sem NCM válido -> bloqueado com 400 antes da SEFAZ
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
  assert.equal(h.gov.count('autorizacao'), 1);
});

// =============================================================================
// F06 — Concorrência dupla com mesmo clientTransactionId
// =============================================================================
test('F06: duas emissões simultâneas com mesmo clientTransactionId geram exatamente 1 envio à SEFAZ', async () => {
  h.gov.onAuthorization(async (_call, answer) => {
    await new Promise((r) => setTimeout(r, 80));
    return answer();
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
      token: SYNTHETIC_TOKENS.managerS1,
      body: payload,
    }),
    h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
      token: SYNTHETIC_TOKENS.managerS1,
      body: payload,
    }),
  ]);

  assert.equal(r1.status, 201);
  assert.equal(r2.status, 201);
  const d1 = r1.json?.document as Record<string, unknown>;
  const d2 = r2.json?.document as Record<string, unknown>;
  assert.equal(d1.id, d2.id);
  assert.equal(d1.number, d2.number);
  assert.equal(h.gov.count('autorizacao'), 1);
});

// =============================================================================
// F07 — Rejeição SEFAZ, bloqueio de payload idêntico e correção com histórico
// =============================================================================
test('F07: rejeição SEFAZ exige correção de payload (409) e preserva histórico na reemissão corrigida', async () => {
  let rejectNext = true;
  h.gov.onAuthorization((call, answer) => {
    if (!rejectNext) return answer();
    rejectNext = false;
    return authorizationReply('778', 'Rejeicao: Informado NCM inexistente', call.accessKey);
  });

  // 1ª tentativa -> rejeitada pela SEFAZ
  const rejRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
    body: {
      clientTransactionId: 'tx_f07_retry',
      paymentMethod: 'dinheiro',
      totalBrl: 150,
      items: [sampleItem({ ncm: '99999999' })],
    },
  });
  const rejDoc = rejRes.json?.document as Record<string, unknown>;
  assert.equal(rejDoc.status, 'rejected', rejRes.text);
  assert.equal(rejDoc.sefazCode, '778');
  assert.ok(rejDoc.friendlyError, 'a rejeição vem explicada para o operador');

  // 2ª tentativa com MESMO payload -> bloqueada com 409 sem chamar a SEFAZ
  const sameRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
    body: {
      clientTransactionId: 'tx_f07_retry',
      paymentMethod: 'dinheiro',
      totalBrl: 150,
      items: [sampleItem({ ncm: '99999999' })],
    },
  });
  assert.equal(sameRes.status, 409);
  assert.equal(sameRes.json?.error, 'FISCAL_CORRECTION_REQUIRED');
  assert.equal(h.gov.count('autorizacao'), 1);

  // 3ª tentativa com NCM corrigido -> autorizada sem duplicar documento
  const fixedRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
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
  assert.equal(fixedDoc.number, rejDoc.number, 'rejeição não gasta o número');
  const attempts = fixedDoc.attemptsHistory as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(attempts) && attempts.length >= 2, 'attemptsHistory deve registrar tentativa rejeitada e autorizada');
});

// =============================================================================
// F08 — Falha de comunicação -> pending_contingency e recuperação pela chave
// =============================================================================
test('F08: envio sem resposta fica pendente e a recuperação consulta a chave antes de reemitir com o mesmo número', async () => {
  const emit = (clientTransactionId: string) =>
    h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
      token: SYNTHETIC_TOKENS.managerS1,
      body: { clientTransactionId, paymentMethod: 'pix', totalBrl: 150, items: [sampleItem()] },
    });

  // Cenário 8a: a resposta é uma página de erro e a nota NÃO chegou -> a repetição reemite com o MESMO número
  let failOnce = true;
  h.gov.onAuthorization((_call, answer) => {
    if (!failOnce) return answer();
    failOnce = false;
    return { statusCode: 502, body: Buffer.from('<html><body>502 Bad Gateway</body></html>') };
  });
  const firstTry = await emit('tx_f08_reemit');
  assert.equal(firstTry.status, 503);
  assert.equal(firstTry.json?.recoverable, true);
  const pendingDoc = firstTry.json?.document as Record<string, unknown>;
  assert.equal(pendingDoc.status, 'pending_contingency');
  assert.equal(String(pendingDoc.accessKey).length, 44, 'a chave enviada fica guardada para a consulta');

  const retryRes = await emit('tx_f08_reemit');
  assert.equal(retryRes.status, 201, retryRes.text);
  const recoveredDoc = retryRes.json?.document as Record<string, unknown>;
  assert.equal(recoveredDoc.status, 'authorized');
  assert.equal(recoveredDoc.number, pendingDoc.number, 'deve preservar o mesmo número na reemissão');
  const services = h.gov.calls.map((c) => c.service);
  assert.deepEqual(services, ['autorizacao', 'consulta', 'autorizacao'], 'consulta antes de reemitir');
  assert.equal(h.gov.calls[1].accessKey, pendingDoc.accessKey);

  // Cenário 8b: a SEFAZ autorizou e só a resposta se perdeu -> a repetição encontra a nota, sem 2º envio
  h.gov.calls = [];
  let loseReply = true;
  h.gov.onAuthorization((_call, answer) => {
    const reply = answer();
    if (!loseReply) return reply;
    loseReply = false;
    throw connectionLost(true);
  });
  const ambig1 = await emit('tx_f08_ambiguous');
  assert.equal(ambig1.status, 503);
  const ambig2 = await emit('tx_f08_ambiguous');
  assert.equal(ambig2.status, 201);
  const found = ambig2.json?.document as Record<string, unknown>;
  assert.equal(found.status, 'authorized');
  assert.equal(found.accessKey, h.gov.calls[0].accessKey);
  assert.match(String(found.xmlContent), /<protNFe /);
  assert.equal(h.gov.count('autorizacao'), 1, 'não deve enviar de novo quando a consulta já encontrou a nota');
});

// =============================================================================
// F09 — Contabilização idempotente de cota mensal fiscal
// =============================================================================
test('F09: cota mensal fiscal incrementa 1x por documento autorizado e 0x em rejeições, duplicidades e notas de teste', async () => {
  const getQuota = () => Number(h.db.dumpDoc(`organizations/${SYNTHETIC_ORG_1}/usageMeters/current`)?.fiscalDocumentsCount || 0);
  const tested = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
    body: { clientTransactionId: 'tx_f09_teste', paymentMethod: 'pix', totalBrl: 150, items: [sampleItem()] },
  });
  assert.equal((tested.json?.document as Record<string, unknown>).status, 'authorized', tested.text);
  assert.equal(getQuota(), 0, 'a nota de teste não conta');
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/settings/fiscal`).set({ environment: 'producao' }, { merge: true });

  // 1) Emissão rejeitada -> cota permanece 0
  h.gov.onAuthorization((call) => authorizationReply('778', 'Rejeicao: Informado NCM inexistente', call.accessKey));
  const rej = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
    body: { clientTransactionId: 'tx_f09_rej', paymentMethod: 'dinheiro', totalBrl: 150, items: [sampleItem()] },
  });
  assert.equal((rej.json?.document as Record<string, unknown>).status, 'rejected', rej.text);
  assert.equal(getQuota(), 0);

  // 2) Emissão autorizada + replay idempotente -> cota = 1
  h.gov.handler = null;
  const ok1 = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
    body: { clientTransactionId: 'tx_f09_ok1', paymentMethod: 'pix', totalBrl: 150, items: [sampleItem()] },
  });
  assert.equal(ok1.status, 201);
  assert.equal(getQuota(), 1);

  await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
    body: { clientTransactionId: 'tx_f09_ok1', paymentMethod: 'pix', totalBrl: 150, items: [sampleItem()] },
  });
  assert.equal(getQuota(), 1);

  // 3) Nota em processamento -> cota ainda 1; consulta que encontra a autorização -> 2; nova consulta -> ainda 2
  const asyncDocId = 'fisc_f09_async';
  const asyncKey = makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '65', number: 55 });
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
    accessKey: asyncKey,
    provider: 'sefaz',
    environment: 'production',
    issuedAt: new Date().toISOString(),
  });
  h.gov.notes.set(asyncKey, knownNote(asyncKey));
  const refresh = () =>
    h.request('GET', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/documents/${asyncDocId}?refresh=true`, { token: SYNTHETIC_TOKENS.adminS1 });
  assert.equal((await refresh()).status, 200);
  assert.equal(getQuota(), 2);
  assert.equal((await refresh()).status, 200);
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
  assert.equal(h.gov.calls.length, 0);

  // NFC-e 65 com CPF inválido -> 400
  const nfceBadCpf = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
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
    token: SYNTHETIC_TOKENS.managerS1,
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
    token: SYNTHETIC_TOKENS.managerS1,
    body: {
      clientTransactionId: 'tx_f11_simples',
      paymentMethod: 'pix',
      items: [sampleItem()],
    },
  });
  assert.equal(snRes.status, 201);
  assert.doesNotMatch(h.gov.lastNote, /<IBSCBS|<gIBSCBS|<IBSCBSTot/);

  // 2) Muda loja para regime_regular SEM configurar alíquotas -> bloqueia com 400
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/settings/fiscal`).update({ taxRegime: 'regime_regular', crt: '3' });
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/settings/main`).update({ taxRegime: 'regime_regular' });

  const regUnconf = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
    body: {
      clientTransactionId: 'tx_f11_reg_unconf',
      paymentMethod: 'pix',
      items: [sampleItem()],
    },
  });
  assert.equal(regUnconf.status, 400);
  assert.equal(regUnconf.json?.error, 'FISCAL_IBS_CBS_NOT_CONFIGURED');

  // 3) Configura alíquotas IBS/CBS no item -> envia IBSCBS no item e IBSCBSTot no total
  const regConf = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
    body: {
      clientTransactionId: 'tx_f11_reg_conf',
      paymentMethod: 'pix',
      items: [sampleItem({ icmsPercent: 18, ibsPercent: 0.1, cbsPercent: 0.9, ibsCbsClass: '000001' })],
    },
  });
  assert.equal(regConf.status, 201, `esperava 201, recebeu ${regConf.status}: ${regConf.text}`);
  const totals = readXmlBlock(h.gov.lastNote, 'IBSCBSTot');
  assert.ok(totals, 'IBSCBSTot deve existir no regime regular');
  assert.equal(readXmlTag(totals, 'vIBS'), '0.12'); // base sem ICMS, PIS e COFINS: 150 − 27 − 4,49 = 118,51
  assert.equal(readXmlTag(totals, 'vCBS'), '1.07');
  const [regItem] = readXmlItems(h.gov.lastNote);
  assert.equal(readXmlTag(readXmlBlock(regItem, 'IBSCBS'), 'cClassTrib'), '000001');
});

// =============================================================================
// F12 — Cancelamento recusado não marca canceled
// =============================================================================
test('F12: cancelamento recusado pela SEFAZ preserva a autorização e grava o erro; cStat 135 cancela', async () => {
  const emitRes = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
    body: { clientTransactionId: 'tx_f12_doc', paymentMethod: 'pix', items: [sampleItem()] },
  });
  const docId = (emitRes.json?.document as Record<string, unknown>).id as string;

  h.gov.handler = (call, answer) =>
    call.service === 'evento'
      ? soapReply(
          'NFeRecepcaoEvento4',
          '<retEnvEvento versao="1.00"><cStat>128</cStat><xMotivo>Lote de Evento Processado</xMotivo><retEvento versao="1.00"><infEvento><cStat>501</cStat><xMotivo>Rejeicao: Prazo de cancelamento superior ao previsto na legislacao</xMotivo></infEvento></retEvento></retEnvEvento>',
        )
      : answer();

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

  // Agora a SEFAZ confirma com cStat 135 -> marca canceled
  h.gov.handler = null;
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
  assert.match(h.gov.calls.at(-1)?.xml || '', /<tpEvento>110111<.*<xJust>Cancelamento autorizado dentro do prazo legal</s);
  assert.ok(storedAfterOk?.protocol, 'o protocolo da autorização continua na nota');
});

// =============================================================================
// F13 — Inutilização avança numeração, impede sobreposição e evita reuso
// =============================================================================
test('F13: inutilização de faixa 10..15 avança contador, impede sobreposição (409) e emissão pula faixa', async () => {
  // São Paulo, Bahia e Acre desligaram a inutilização: a loja do teste fica em Belo Horizonte.
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/settings/fiscal`).update({ nfceNextNumber: 10, uf: 'MG', cityCode: '3106200' });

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
  const sentRange = h.gov.calls.at(-1)?.xml || '';
  assert.equal(readXmlTag(sentRange, 'cUF'), '31');
  assert.equal(readXmlTag(sentRange, 'nNFIni'), '10');
  assert.equal(readXmlTag(sentRange, 'nNFFin'), '15');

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
    token: SYNTHETIC_TOKENS.managerS1,
    body: { clientTransactionId: 'tx_f13_after_inut', paymentMethod: 'dinheiro', items: [sampleItem()] },
  });
  assert.equal(emitRes.status, 201, emitRes.text);
  assert.equal((emitRes.json?.document as Record<string, unknown>).number, 16);
});

// =============================================================================
// F14–F18 — Os avisos (webhooks) do serviço antigo saíram: quem informa a situação é a consulta à SEFAZ
// =============================================================================
test('F14: o endereço de avisos do serviço antigo não existe mais e não altera nenhuma nota', async () => {
  const docId = 'fisc_wh_doc_1';
  const path = `stores/${SYNTHETIC_STORE_1}/fiscalDocuments/${docId}`;
  await h.db.doc(path).set({ id: docId, storeId: SYNTHETIC_STORE_1, status: 'processing', provider: 'notaas', externalId: 'ext_1', model: '65' });
  for (const provider of ['notaas', 'nnotas']) {
    const res = await h.request('POST', `/api/webhooks/fiscal/${provider}`, {
      rawBody: JSON.stringify({ event: 'document.authorized', storeId: SYNTHETIC_STORE_1, data: { id: 'ext_1', status: 'authorized' } }),
    });
    assert.equal(res.status, 404);
  }
  assert.equal(h.db.dumpDoc(path)?.status, 'processing');
});

test('F17: a consulta nunca faz a nota autorizada voltar atrás e traz o cancelamento feito fora do sistema', async () => {
  const emitted = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
    token: SYNTHETIC_TOKENS.managerS1,
    body: { clientTransactionId: 'tx_f17_refresh', paymentMethod: 'pix', items: [sampleItem()] },
  });
  const doc = emitted.json?.document as { id: string; accessKey: string; protocol: string };
  const refresh = () =>
    h.request('GET', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/documents/${doc.id}?refresh=true`, { token: SYNTHETIC_TOKENS.adminS1 });
  const stored = () => h.db.dumpDoc(`stores/${SYNTHETIC_STORE_1}/fiscalDocuments/${doc.id}`);

  // A base da SEFAZ pode demorar a mostrar a nota: "não consta" não desfaz uma autorização.
  const note = h.gov.notes.get(doc.accessKey)!;
  h.gov.notes.delete(doc.accessKey);
  await refresh();
  assert.equal(stored()?.status, 'authorized');

  h.gov.notes.set(doc.accessKey, { ...note, isCanceled: true });
  assert.equal((await refresh()).status, 200);
  assert.equal(stored()?.status, 'canceled');
  assert.equal(stored()?.protocol, doc.protocol, 'o cancelamento não apaga o protocolo de autorização');
});

test('F18: se o banco falhar depois da consulta, a nota não muda e a consulta seguinte conclui', async () => {
  const accessKey = makeValidAccessKey({ cnpj14: SYNTHETIC_STORE_1_CNPJ, model: '65', number: 77 });
  const path = `stores/${SYNTHETIC_STORE_1}/fiscalDocuments/fisc_f18`;
  await h.db.doc(path).set({
    id: 'fisc_f18', organizationId: SYNTHETIC_ORG_1, storeId: SYNTHETIC_STORE_1, orderOrSaleId: 'sale_f18', model: '65', serie: '001', number: 77,
    status: 'processing', customerName: 'Cliente', totalBrl: 100, provider: 'sefaz', accessKey, environment: 'homologation', issuedAt: '2026-10-12T10:00:00.000Z',
  });
  h.gov.notes.set(accessKey, knownNote(accessKey));
  const refresh = () =>
    h.request('GET', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/documents/fisc_f18?refresh=true`, { token: SYNTHETIC_TOKENS.adminS1 });
  h.db.failNextCommitPathSubstring = 'fiscalDocuments/fisc_f18';
  await refresh();
  assert.equal(h.db.dumpDoc(path)?.status, 'processing');
  assert.equal((await refresh()).status, 200);
  assert.equal(h.db.dumpDoc(path)?.status, 'authorized');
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
        cfop: '5403',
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

  h.gov.inbound = [
    // F19: resumo da nota, sem o XML completo
    {
      schema: 'resNFe_v1.01',
      xml: `<resNFe versao="1.01" xmlns="http://www.portalfiscal.inf.br/nfe"><chNFe>${keySummary}</chNFe><CNPJ>45997418000153</CNPJ><xNome>Fornecedor Resumo Ltda</xNome><IE>123456789012</IE><dhEmi>2026-12-15T10:00:00-03:00</dhEmi><tpNF>1</tpNF><vNF>500.00</vNF><digVal>AAAA</digVal><dhRecbto>2026-12-15T10:01:00-03:00</dhRecbto><nProt>135260000007001</nProt><cSitNFe>1</cSitNFe></resNFe>`,
    },
    // F20 + F21: nota completa com 2 <rastro>
    { schema: 'procNFe_v4.00', xml: fullXml },
  ];
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/settings/fiscal`).update({ inboundStartDate: '2026-01-01' });

  // F19: a busca grava o resumo, que não tem XML
  const searchRes = await h.request('GET', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/inbound/search`, {
    token: SYNTHETIC_TOKENS.stockistS1,
  });
  assert.equal(searchRes.status, 200, `inbound search falhou: ${searchRes.text}`);
  const listed = searchRes.json?.documents as Array<{ accessKey: string; xmlAvailable: boolean }>;
  assert.deepEqual(listed.map((d) => [d.accessKey, d.xmlAvailable]).sort(), [[keySummary, false], [keyFull, true]].sort());

  // F20: duas chamadas concorrentes de auto-integrate com mesmo accessKey somam estoque APENAS 1x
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

  // Verifica estoque e 2 lotes FEFO distintos (F21) + impostos da venda pela tabela da loja (F04)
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
  assert.deepEqual([prod?.taxByTable, prod?.ncm, prod?.cfop, prod?.active], [true, '30023090', '', false], 'o CFOP da compra (5403) não vira o da venda');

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
    provider: 'sefaz',
    environment: 'homologation',
    xmlContent: `<nfeProc><NFe><infNFe Id="NFe${keyBoundary}"><ide><nNF>101</nNF></ide></infNFe></NFe></nfeProc>`,
    issuedAt: '2026-11-01T01:30:00.000Z',
  });

  // F24: autorizada sem xmlContent -> vai para a lista de ausentes; o sistema não fabrica o arquivo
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
    provider: 'sefaz',
    environment: 'homologation',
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
    provider: 'sefaz',
    environment: 'homologation',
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
    provider: 'sefaz',
    environment: 'homologation',
    issuedAt: '2026-10-20T17:00:00.000Z',
  });
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/fiscalDocuments/inut_1`).set({
    model: '65', serie: '1', number: 40, status: 'inutilized', totalBrl: 0, accessKey: 'INUT-65-1-40-42', provider: 'sefaz',
    environment: 'production', xmlContent: '<ProcInutNFe/>', issuedAt: '2026-10-21T17:00:00.000Z',
  });
  const service = { status: 'authorized', number: 7, accessKey: 'NFSE7', xmlContent: '<NFSe/>', issuedAt: '2026-10-21T17:00:00.000Z' };
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/serviceInvoices/nfse_7`).set({ ...service, environment: 'production' });
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/serviceInvoices/nfse_7t`).set({ ...service, environment: 'homologation' });

  const zipRes = await h.request(
    'GET',
    `/api/stores/${SYNTHETIC_STORE_1}/fiscal/documents/monthly-xml?month=2026-10`,
    { token: SYNTHETIC_TOKENS.adminS1 },
  );
  assert.equal(zipRes.status, 200, `ZIP mensal falhou: ${zipRes.text}`);
  const entries = parseZipEntries(zipRes.buffer);
  const xmlEntries = entries.filter((e) => e.filename.endsWith('.xml'));
  // A nota de teste não tem valor fiscal: fica em pasta própria, para o contador não lançar como venda.
  assert.deepEqual(xmlEntries.map((e) => e.filename).sort(), [
    'inutilizacao_mod65_serie1_num40_INUT-65-1-40-42.xml',
    'nfse_num7_NFSE7.xml',
    `notas-de-teste-sem-valor/mod65_serie001_num101_${keyBoundary}.xml`,
    'notas-de-teste-sem-valor/nfse_num7_NFSE7.xml',
  ]);
  assert.equal(xmlEntries.find((e) => e.filename.startsWith('inutilizacao_'))?.content.toString('utf8'), '<ProcInutNFe/>');

  const manifestEntry = entries.find((e) => e.filename === 'resumo_2026-10.json');
  assert.ok(manifestEntry, 'manifest resumo_2026-10.json deve existir');
  const manifest = JSON.parse(manifestEntry.content.toString('utf8')) as {
    totalDocumentos: number;
    totalDeTeste: number;
    totalAusentes: number;
    ausentes: Array<{ id: string }>;
  };
  assert.equal(manifest.totalDocumentos, 2);
  assert.equal(manifest.totalDeTeste, 1);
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
      provider: 'sefaz',
      environment: 'homologation',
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
// configuração fiscal e nota emitida
// =============================================================================
test('F25 + F26: CNPJ alfanumérico válido preservado em config, certificado, nota emitida e importação XML; DV inválido rejeitado', async () => {
  const validAlphaStoreCnpj = makeValidAlphanumericCnpj('12ABC34501DE');
  const validAlphaSupplierCnpj = makeValidAlphanumericCnpj('98XYZ7650001');
  const invalidAlphaCnpj = `${validAlphaStoreCnpj.slice(0, 12)}99`;

  // F26a: DV inválido -> 400
  const badCfg = await h.request('PUT', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/config`, {
    token: SYNTHETIC_TOKENS.adminS1,
    body: { cnpj: invalidAlphaCnpj },
  });
  assert.equal(badCfg.status, 400);

  // F26b: CNPJ alfanumérico válido -> aceito, formatado preservando letras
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

  // O certificado da loja anterior não serve para o CNPJ novo: nada é emitido até trocar.
  const emit = () =>
    h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
      token: SYNTHETIC_TOKENS.managerS1,
      body: { clientTransactionId: 'tx_f26_alpha', paymentMethod: 'pix', items: [sampleItem()] },
    });
  const mismatched = await emit();
  assert.equal(mismatched.json?.error, 'FISCAL_CERTIFICATE_CNPJ_MISMATCH', mismatched.text);
  assert.equal(h.gov.calls.length, 0);

  const upload = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/certificate`, {
    token: SYNTHETIC_TOKENS.adminS1,
    body: { pfxBase64: createTestPfx({ cnpj: validAlphaStoreCnpj }).toString('base64'), password: SYNTHETIC_PFX_PASSWORD },
  });
  assert.equal(upload.status, 200, upload.text);
  const emitted = await emit();
  assert.equal(emitted.status, 201, emitted.text);
  assert.equal(readXmlTag(readXmlBlock(h.gov.lastNote, 'emit'), 'CNPJ'), validAlphaStoreCnpj, 'a nota leva o CNPJ com as letras');
  assert.ok(String((emitted.json?.document as { accessKey: string }).accessKey).includes(validAlphaStoreCnpj));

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
        cfop: '5102',
        unit: 'UN',
        qty: 5,
        unitPrice: 40,
      },
    ],
  });

  h.gov.inbound = [{ schema: 'procNFe_v4.00', xml: alphaXml }];
  await h.db.doc(`stores/${SYNTHETIC_STORE_1}/settings/fiscal`).update({ inboundStartDate: '2026-01-01' });
  const searched = await h.request('GET', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/inbound/search`, { token: SYNTHETIC_TOKENS.adminS1 });
  assert.equal(searched.status, 200, searched.text);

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
  const vault = JSON.stringify(h.db.dumpDoc(`stores/${SYNTHETIC_STORE_1}/private_secrets/fiscalCertificate`));
  assert.match(vault, /bundleEncrypted/);
  for (const text of [cfgRes.text, vault]) {
    assert.doesNotMatch(text, /PRIVATE KEY|BEGIN CERTIFICATE/, 'a chave do certificado nunca aparece aberta');
    assert.equal(text.includes(SYNTHETIC_PFX_PASSWORD), false, 'a senha do certificado não é guardada');
  }
  assert.doesNotMatch(cfgRes.text, /bundleEncrypted/);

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
    token: SYNTHETIC_TOKENS.managerS1,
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
