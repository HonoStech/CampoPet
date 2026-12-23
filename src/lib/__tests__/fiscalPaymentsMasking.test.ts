import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isMaskedValue,
  maskApiKey,
  maskCnpj,
  maskCpf,
  maskDocument,
  maskEmail,
  maskPhone,
} from '../masking.ts';
import {
  filterSupportedMethodsForProvider,
  PAYMENT_PROVIDERS_LIST,
  PAYMENT_PROVIDERS_REGISTRY,
} from '../paymentProvidersCatalog.ts';
import {
  decryptSecret,
  encryptSecret,
  preserveSecretIfMasked,
} from '../../../server/secretVault.ts';
import { sanitizeForLog } from '../../../server/logger.ts';
import {
  buildSanitizedFiscalConfigDTO,
  createFiscalProvider,
  mapSefazRejection,
  NOTAAS_ENDPOINTS,
  NNOTAS_ENDPOINTS,
} from '../../../server/fiscalProvider.ts';
import {
  createPaymentAdapter,
  generatePixEmvBrCode,
} from '../../../server/storePayments.ts';

test('masking utilities mask CNPJ, CPF, API keys, email and phone consistently', () => {
  assert.equal(maskCnpj('12.345.678/0001-99'), '**.***.***/****-99');
  assert.equal(maskCpf('123.456.789-01'), '***.***.***-01');
  assert.equal(maskDocument('12345678000199'), '**.***.***/****-99');
  assert.equal(maskDocument('12345678901'), '***.***.***-01');
  assert.equal(maskApiKey('sk_live_abc123456789'), '••••••••6789');
  assert.equal(maskEmail('lojista@campopet.com.br'), 'lo***@campopet.com.br');
  assert.equal(maskPhone('(16) 99876-5432'), '(16) *****-5432');
  assert.equal(isMaskedValue('••••••••6789'), true);
  assert.equal(isMaskedValue('**.***.***/****-99'), true);
  assert.equal(isMaskedValue(''), true);
  assert.equal(isMaskedValue('real_new_secret_key_999'), false);
});

test('secretVault encrypts/decrypts AES-256-GCM and preserveSecretIfMasked never overwrites with masked values', () => {
  const original = 'sk_live_super_secret_token_9876';
  const encrypted = encryptSecret(original);
  assert.notEqual(encrypted, original);
  assert.equal(decryptSecret(encrypted), original);

  // Incoming empty or masked value preserves existing encrypted ciphertext
  assert.equal(preserveSecretIfMasked('', encrypted), encrypted);
  assert.equal(preserveSecretIfMasked('••••••••9876', encrypted), encrypted);
  assert.equal(preserveSecretIfMasked('***', encrypted), encrypted);

  // Incoming new plaintext replaces ciphertext
  const replaced = preserveSecretIfMasked('sk_live_new_key_4321', encrypted);
  assert.notEqual(replaced, encrypted);
  assert.equal(decryptSecret(replaced), 'sk_live_new_key_4321');
});

test('server logger redacts sensitive keys, tokens, PEM blocks, CPF and CNPJ recursively', () => {
  const sanitized = sanitizeForLog({
    authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.secret',
    apiKey: 'notaas_key_999',
    api_key: 'nnotas_key_888',
    senha: 'pfx_password_123',
    csc: 'ABC123456789',
    pfx: 'MIIK...base64...',
    privateKey: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
    certificate: '-----BEGIN CERTIFICATE-----\nxyz\n-----END CERTIFICATE-----',
    nested: {
      cnpj: '12.345.678/0001-99',
      cpf: '123.456.789-01',
      email: 'financeiro@loja.com.br',
      note: 'Erro com Bearer secret_token_xyz para CNPJ 12.345.678/0001-99',
    },
  }) as Record<string, unknown>;

  assert.equal(sanitized.authorization, '[REDACTED]');
  assert.equal(sanitized.apiKey, '[REDACTED]');
  assert.equal(sanitized.api_key, '[REDACTED]');
  assert.equal(sanitized.senha, '[REDACTED]');
  assert.equal(sanitized.csc, '[REDACTED]');
  assert.equal(sanitized.pfx, '[REDACTED]');
  assert.equal(sanitized.privateKey, '[REDACTED]');
  assert.equal(sanitized.certificate, '[REDACTED]');

  const nested = sanitized.nested as Record<string, string>;
  assert.equal(nested.cnpj, '**.***.***/****-99');
  assert.equal(nested.cpf, '***.***.***-01');
  assert.equal(nested.email, 'fi***@loja.com.br');
  assert.ok(!nested.note.includes('secret_token_xyz'));
  assert.ok(!nested.note.includes('12.345.678/0001-99'));
});

test('dual fiscal adapters (Notaas & NNotas) emit, search DistDF-e, cancel, CC-e, and map SEFAZ errors', async () => {
  assert.ok(NOTAAS_ENDPOINTS.emitNfce.includes('nfce'));
  assert.ok(NNOTAS_ENDPOINTS.emitNfce.includes('nfce'));

  for (const providerKey of ['notaas', 'nnotas'] as const) {
    const adapter = createFiscalProvider(providerKey, {
      storeId: 'demo_campopet',
      environment: 'homologacao',
      cnpj: '12345678000199',
      uf: 'SP',
      isDemo: true,
    });

    const conn = await adapter.testConnection('SP');
    assert.equal(conn.ok, true);
    assert.equal(conn.provider, providerKey);

    const emitted = await adapter.emitDocument({
      externalRef: `sale_${providerKey}_001`,
      model: '65',
      serie: '001',
      number: 42,
      customerName: 'Consumidor Teste',
      customerDocument: '12345678901',
      paymentMethod: 'pix',
      totalBrl: 149.9,
      items: [{ name: 'Racao 15kg', ncm: '23091000', cfop: '5102', unit: 'UN', qty: 1, unitPrice: 149.9 }],
    });
    assert.equal(emitted.document.provider, providerKey);
    assert.equal(emitted.document.status, 'authorized');
    assert.equal(emitted.document.accessKey.length, 44);
    assert.ok(emitted.document.xmlContent?.includes('<nfeProc'));

    const inbound = await adapter.searchInboundDfe({ cnpj: '12345678000199' });
    assert.ok(inbound.documents.length >= 1);
    assert.ok(inbound.documents[0].issuerCnpjMasked.includes('**.***.***'));

    const manifest = await adapter.manifestInboundDfe({
      chave: inbound.documents[0].accessKey,
      eventType: 'ciencia',
    });
    assert.equal(manifest.status, 'ciencia');

    const cancelRes = await adapter.cancelDocument(emitted.document.externalId, 'Cancelamento de teste operacional');
    assert.equal(cancelRes.status, 'canceled');

    const cceRes = await adapter.sendCorrectionLetter(emitted.document.externalId, 'Correcao de endereco de entrega no campo adicional', 1);
    assert.ok(cceRes.protocol.includes('CCE'));

    const whk = adapter.parseWebhookEvent({
      eventId: `evt_${providerKey}_1`,
      storeId: 'store_1',
      status: 'autorizada',
      chave_acesso: emitted.document.accessKey,
    });
    assert.equal(whk.provider, providerKey);
    assert.equal(whk.status, 'authorized');
  }

  assert.ok(mapSefazRejection('204').includes('Numeração duplicada'));
  assert.ok(mapSefazRejection('280').includes('Certificado digital A1'));
  assert.ok(mapSefazRejection('706').includes('CSC'));
});

test('SanitizedFiscalConfigDTO never leaks plaintext CNPJ or raw API/CSC secrets', () => {
  const dto = buildSanitizedFiscalConfigDTO({
    storeId: 'store_abc',
    storeData: { cnpj: '12.345.678/0001-99', name: 'AgroPet Teste', cityUf: 'Ribeirao Preto/SP' },
    fiscalDoc: { provider: 'nnotas', environment: 'producao', cscId: '000001' },
    secrets: {
      apiKeyEncrypted: encryptSecret('nnotas_secret_live_key_7777'),
      cscTokenEncrypted: encryptSecret('CSC_REAL_SECRET_8888'),
    },
    origin: 'https://campopet.store',
  });

  const serialized = JSON.stringify(dto);
  assert.equal(dto.cnpjMasked, '**.***.***/****-99');
  assert.equal(dto.apiKeyMasked, '••••••••7777');
  assert.equal(dto.cscTokenMasked, '••••••••8888');
  assert.ok(!serialized.includes('12.345.678/0001-99'));
  assert.ok(!serialized.includes('nnotas_secret_live_key_7777'));
  assert.ok(!serialized.includes('CSC_REAL_SECRET_8888'));
});

test('15-provider payment catalog enforces supported methods per agency and generates valid EMV Pix BR Code', async () => {
  assert.equal(PAYMENT_PROVIDERS_LIST.length, 15);
  assert.ok(PAYMENT_PROVIDERS_REGISTRY.stone);
  assert.ok(PAYMENT_PROVIDERS_REGISTRY.infinitepay);
  assert.ok(PAYMENT_PROVIDERS_REGISTRY.banco_inter);
  assert.ok(PAYMENT_PROVIDERS_REGISTRY.banco_do_brasil);
  assert.ok(PAYMENT_PROVIDERS_REGISTRY.custom_pix_manual);

  // Banco Inter só suporta Pix e Boleto (deve bloquear credit_card/debit_card)
  const interMethods = filterSupportedMethodsForProvider(
    'banco_inter',
    ['pix', 'credit_card', 'debit_card', 'boleto'],
    false,
  );
  assert.deepEqual(interMethods, ['pix', 'boleto']);

  // InfinitePay suporta Pix, Crédito e Débito (deve bloquear boleto)
  const infMethods = filterSupportedMethodsForProvider(
    'infinitepay',
    ['pix', 'credit_card', 'boleto'],
    false,
  );
  assert.deepEqual(infMethods, ['pix', 'credit_card']);

  // EMV Pix BR Code válido com CRC16 de 4 hex chars
  const brCode = generatePixEmvBrCode({
    pixKey: '12345678000199',
    merchantName: 'AGROPET CAMPO VERDE',
    merchantCity: 'RIBEIRAO PRETO',
    amountBrl: 89.5,
    txid: 'PED00123',
  });
  assert.ok(brCode.startsWith('000201'));
  assert.ok(brCode.includes('br.gov.bcb.pix'));
  assert.match(brCode.slice(-8), /^6304[0-9A-F]{4}$/);

  // Testar adapters dedicados e parametrizados em modo sandbox
  for (const id of ['stone', 'infinitepay', 'mercadopago', 'banco_inter', 'sicoob', 'custom_pix_manual'] as const) {
    const adapter = createPaymentAdapter(id);
    const charge = await adapter.createCharge(
      {
        storeId: 'demo_campopet',
        storeName: 'CampoPet Demo',
        providerId: id,
        environment: 'sandbox',
        isDemo: true,
        publicKey: '',
        pixKey: 'pix@campopet.com.br',
        pixBeneficiaryName: 'CAMPOPET DEMO',
        pixCity: 'SAO PAULO',
        accountMetadata: {},
        secrets: {},
        pixExpirationMinutes: 30,
        boletoDaysToExpire: 3,
        originUrl: 'https://campopet.store',
      },
      {
        intentId: `pint_${id}`,
        orderId: 'ord_1',
        orderNumber: 'CP-1001',
        method: 'pix',
        amountBrl: 100,
        originalAmountBrl: 100,
        discountBrl: 0,
        installments: 1,
        payerName: 'Cliente Teste',
        payerEmail: 'cliente@teste.com',
        description: 'Pedido CP-1001',
        webhookUrl: `https://campopet.store/api/webhooks/payments/${id}/demo_campopet`,
        returnUrl: 'https://campopet.store',
      },
    );
    assert.equal(charge.provider, id);
    assert.equal(charge.method, 'pix');
    assert.ok(charge.pix?.qrCodeText.startsWith('000201'));
  }
});
