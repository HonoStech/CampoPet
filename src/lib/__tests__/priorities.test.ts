import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { describe, it } from 'node:test';
import { createApiApp } from '../../../server/app.ts';
import {
  maskDocument,
  maskEmail,
  maskPhone,
  maskUid,
  sanitizeForLog,
} from '../../../server/logger.ts';
import { verifySaasMercadoPagoWebhookSignature } from '../../../server/mercadoPagoSaas.ts';
import type { Product, ProductVariant } from '../../types/domain.ts';
import {
  getCachedStoreCatalog,
  invalidateStoreCatalogCache,
  setCachedStoreCatalog,
} from '../catalogCache.ts';
import { classifyError } from '../errorHandling.ts';
import {
  canTransitionOrderStatus,
  normalizeAndValidateOrderItems,
  OrderValidationError,
} from '../orderDomain.ts';
import {
  getSessionQueryMetrics,
  recordCacheHit,
  resetSessionQueryMetrics,
} from '../queryMetrics.ts';

function buildFixtureCatalog() {
  const baseProduct = {
    subdivision: 'Cães',
    productType: 'Alimento',
    supplier: 'Fornecedor CampoPet',
    description: 'Item de teste',
    indication: 'Uso geral',
    imageUrl: '',
    cest: '',
    cfop: '5102',
    csosn: '102',
    origin: '0',
    gtin: '',
    ibsCbsClass: 'padrao',
    active: true,
  };

  const products = new Map<string, Product>([
    [
      'prod_racao',
      {
        ...baseProduct,
        id: 'prod_racao',
        sku: 'CP-15',
        name: 'Ração CampoPet Premium Adulto',
        categoryId: 'cat_racao',
        categoryName: 'Rações',
        brand: 'CampoPet',
        unit: 'un',
        restrictionType: 'livre',
        ncm: '23091000',
      },
    ],
    [
      'prod_controlado',
      {
        ...baseProduct,
        id: 'prod_controlado',
        sku: 'VF-10',
        name: 'Antibiótico Veterinário Controlado',
        categoryId: 'cat_farma',
        categoryName: 'Farmácia',
        brand: 'VetFarma',
        unit: 'cx',
        restrictionType: 'controle_especial',
        ncm: '30049099',
      },
    ],
    [
      'prod_retirada',
      {
        ...baseProduct,
        id: 'prod_retirada',
        sku: 'BV-01',
        name: 'Vacina Refrigerada V10',
        categoryId: 'cat_farma',
        categoryName: 'Farmácia',
        brand: 'BioVet',
        unit: 'un',
        restrictionType: 'somente_retirada',
        ncm: '30023090',
      },
    ],
  ]);

  const variants = new Map<string, ProductVariant>([
    [
      'var_racao_15kg',
      {
        id: 'var_racao_15kg',
        productId: 'prod_racao',
        productName: 'Ração CampoPet Premium Adulto',
        label: '15 kg',
        sku: 'CP-15',
        barcode: '789000000001',
        packWeightKg: 15,
        isBulk: false,
        bulkSourceVariantId: '',
        costPrice: 120,
        salePrice: 189.9,
        marginPercent: 36.8,
        stockQty: 10,
        minStock: 2,
        reservedQty: 2, // disponível real = 8
        active: true,
      },
    ],
    [
      'var_controlado',
      {
        id: 'var_controlado',
        productId: 'prod_controlado',
        productName: 'Antibiótico Veterinário Controlado',
        label: '10 comp',
        sku: 'VF-10',
        barcode: '789000000002',
        packWeightKg: 0.1,
        isBulk: false,
        bulkSourceVariantId: '',
        costPrice: 40,
        salePrice: 89.9,
        marginPercent: 55.5,
        stockQty: 20,
        minStock: 2,
        reservedQty: 0,
        active: true,
      },
    ],
    [
      'var_retirada',
      {
        id: 'var_retirada',
        productId: 'prod_retirada',
        productName: 'Vacina Refrigerada V10',
        label: 'Dose 1 ml',
        sku: 'BV-01',
        barcode: '789000000003',
        packWeightKg: 0.05,
        isBulk: false,
        bulkSourceVariantId: '',
        costPrice: 35,
        salePrice: 75,
        marginPercent: 53.3,
        stockQty: 5,
        minStock: 1,
        reservedQty: 0,
        active: true,
      },
    ],
  ]);

  return { products, variants };
}

describe('Prioridade 1 — Integridade de pedidos e estoque no servidor', () => {
  it('calcula subtotal, desconto Pix 5% e total exclusivamente pelos preços do catálogo', () => {
    const { products, variants } = buildFixtureCatalog();
    const result = normalizeAndValidateOrderItems(
      [{ variantId: 'var_racao_15kg', qty: 2 }],
      variants,
      products,
      { fulfillmentType: 'entrega', paymentMethod: 'pix', isRecurring: false },
    );

    assert.equal(result.subtotalBrl, 379.8);
    assert.equal(result.discountBrl, 18.99);
    assert.equal(result.totalBrl, 360.81);
    assert.equal(result.lineItems[0].unitPrice, 189.9);
  });

  it('consolida variantes duplicadas e impede overselling considerando reservedQty', () => {
    const { products, variants } = buildFixtureCatalog();
    assert.throws(
      () =>
        normalizeAndValidateOrderItems(
          [
            { variantId: 'var_racao_15kg', qty: 5 },
            { variantId: 'var_racao_15kg', qty: 4 }, // total = 9 > (10 - 2)
          ],
          variants,
          products,
          { fulfillmentType: 'retirada', paymentMethod: 'cartao', isRecurring: false },
        ),
      (err: unknown) => err instanceof OrderValidationError && err.code === 'INSUFFICIENT_STOCK',
    );
  });

  it('bloqueia produtos controlados e exige retirada presencial para somente_retirada', () => {
    const { products, variants } = buildFixtureCatalog();

    assert.throws(
      () =>
        normalizeAndValidateOrderItems(
          [{ variantId: 'var_controlado', qty: 1 }],
          variants,
          products,
          { fulfillmentType: 'retirada', paymentMethod: 'pix', isRecurring: false },
        ),
      (err: unknown) => err instanceof OrderValidationError && err.code === 'RESTRICTED_PRODUCT',
    );

    assert.throws(
      () =>
        normalizeAndValidateOrderItems(
          [{ variantId: 'var_retirada', qty: 1 }],
          variants,
          products,
          { fulfillmentType: 'entrega', paymentMethod: 'pix', isRecurring: false },
        ),
      (err: unknown) => err instanceof OrderValidationError && err.code === 'PICKUP_ONLY_PRODUCT',
    );
  });
});

describe('Prioridade 2 — Autorização e máquina de estados por papel', () => {
  it('bloqueia cliente de marcar pedido como em_preparo, pronto_retirada, saiu_entrega ou entregue', () => {
    for (const nextStatus of ['em_preparo', 'pronto_retirada', 'saiu_entrega', 'entregue'] as const) {
      const check = canTransitionOrderStatus({
        actorRole: 'customer',
        isOrderOwner: true,
        currentStatus: 'aguardando_pagamento',
        nextStatus,
        fulfillmentType: 'entrega',
      });
      assert.equal(check.allowed, false);
    }
  });

  it('permite ao cliente apenas cancelar seu próprio pedido enquanto aguardando_pagamento', () => {
    assert.equal(
      canTransitionOrderStatus({
        actorRole: 'customer',
        isOrderOwner: true,
        currentStatus: 'aguardando_pagamento',
        nextStatus: 'cancelado',
        fulfillmentType: 'entrega',
      }).allowed,
      true,
    );

    assert.equal(
      canTransitionOrderStatus({
        actorRole: 'customer',
        isOrderOwner: true,
        currentStatus: 'em_preparo',
        nextStatus: 'cancelado',
        fulfillmentType: 'entrega',
      }).allowed,
      false,
    );

    assert.equal(
      canTransitionOrderStatus({
        actorRole: 'customer',
        isOrderOwner: false,
        currentStatus: 'aguardando_pagamento',
        nextStatus: 'cancelado',
        fulfillmentType: 'entrega',
      }).allowed,
      false,
    );
  });

  it('exige fluxo coerente com entrega vs retirada para a equipe da loja', () => {
    assert.equal(
      canTransitionOrderStatus({
        actorRole: 'cashier',
        isOrderOwner: false,
        currentStatus: 'em_preparo',
        nextStatus: 'saiu_entrega',
        fulfillmentType: 'entrega',
      }).allowed,
      true,
    );
    assert.equal(
      canTransitionOrderStatus({
        actorRole: 'cashier',
        isOrderOwner: false,
        currentStatus: 'em_preparo',
        nextStatus: 'pronto_retirada',
        fulfillmentType: 'entrega',
      }).allowed,
      false,
    );
  });
});

describe('Prioridade 3 — Webhook HMAC SaaS, saúde do servidor e proteção de rotas privadas', () => {
  it('valida assinatura x-signature (ts=...,v1=...) do Mercado Pago SaaS e rejeita payload adulterado', () => {
    const secret = 'mp_whsec_test_campopet_12345';
    const ts = '1704908010';
    const dataId = '987654321';
    const requestId = 'req_abc_001';
    const manifest = `id:${dataId};request-id:${requestId};ts:${ts};`;
    const digest = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
    const header = `ts=${ts},v1=${digest}`;

    assert.equal(
      verifySaasMercadoPagoWebhookSignature({
        secret,
        xSignature: header,
        xRequestId: requestId,
        dataId,
      }),
      true,
    );
    assert.equal(
      verifySaasMercadoPagoWebhookSignature({
        secret,
        xSignature: `ts=${ts},v1=deadbeef`,
        xRequestId: requestId,
        dataId,
      }),
      false,
    );
    assert.equal(
      verifySaasMercadoPagoWebhookSignature({
        secret,
        xSignature: header,
        xRequestId: requestId,
        dataId: 'tampered_999',
      }),
      false,
    );
  });

  it('responde GET /api/health e exige autenticação nas rotas SaaS de billing, PDV e fiscal', async () => {
    const app = createApiApp();
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const base = `http://127.0.0.1:${address.port}`;

      const healthRes = await fetch(`${base}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as {
        status: string;
        service: string;
      };
      assert.equal(healthBody.status, 'ok');
      assert.equal(healthBody.service, 'campopet-saas-api');

      const unauthBillingRes = await fetch(`${base}/api/billing/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          storeId: 'demo_campopet',
          targetPlanId: 'essential',
          billingCycle: 'monthly',
          paymentMethod: 'pix',
        }),
      });
      assert.equal(unauthBillingRes.status, 401);

      const unauthPdvRes = await fetch(`${base}/api/pdv/sync-sale`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ storeId: 'demo_campopet', items: [] }),
      });
      assert.equal(unauthPdvRes.status, 401);

      const nonBillingWebhookRes = await fetch(`${base}/api/webhooks/mercadopago`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'evt_merchant', type: 'merchant_order' }),
      });
      assert.equal(nonBillingWebhookRes.status, 200);
      const webhookBody = (await nonBillingWebhookRes.json()) as { ignored?: boolean };
      assert.equal(webhookBody.ignored, true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Prioridade 4 — Métricas de consulta e cache de catálogo por loja', () => {
  it('contabiliza cache hits na sessão e isola cache por storeId', () => {
    resetSessionQueryMetrics();
    invalidateStoreCatalogCache();

    setCachedStoreCatalog('loja_a', {
      store: null,
      mainSettings: null,
      categories: [],
      products: [],
      variants: [],
    });
    assert.ok(getCachedStoreCatalog('loja_a'));
    assert.equal(getCachedStoreCatalog('loja_b'), null);

    recordCacheHit('catalogCache');
    const metrics = getSessionQueryMetrics();
    assert.equal(metrics.cacheHits, 1);
  });
});

describe('Prioridade 5 — Observabilidade, mascaramento de PII e classificação de erros', () => {
  it('mascara e-mail, telefone, CPF/CNPJ, UID e chaves secretas em logs estruturados', () => {
    assert.equal(maskEmail('maria.silva@campopet.com.br'), 'ma***@campopet.com.br');
    assert.equal(maskPhone('(16) 99182-4410'), '***-4410');
    assert.equal(maskDocument('389.412.778-20'), '***.***.***-20');
    assert.equal(maskUid('abc123456789xyz'), 'abc1...xyz');

    const sanitized = sanitizeForLog({
      actorEmail: 'joao@loja.com',
      actorUid: 'uid_secret_998877',
      authorization: 'Bearer eyJhbGci...',
      accessToken: 'APP_USR-supersecret-token-9999',
      mercadopago_access_token: 'APP_USR-another-secret',
      webhookSecret: 'whsec_123456',
      customerPhone: '16999887766',
      note: 'teste normal',
    }) as Record<string, unknown>;

    assert.equal(sanitized.actorEmail, 'jo***@loja.com');
    assert.equal(sanitized.actorUid, 'uid_...877');
    assert.equal(sanitized.authorization, '[REDACTED]');
    assert.equal(sanitized.accessToken, '[REDACTED]');
    assert.equal(sanitized.mercadopago_access_token, '[REDACTED]');
    assert.equal(sanitized.webhookSecret, '[REDACTED]');
    assert.equal(sanitized.customerPhone, '***-7766');
    assert.equal(sanitized.note, 'teste normal');
  });

  it('distingue erros de rede, timeout, permissão e conflito', () => {
    assert.equal(classifyError(new DOMException('timed out', 'TimeoutError')).category, 'timeout');
    assert.equal(classifyError({ code: 'permission-denied' }).category, 'permission');
    assert.equal(classifyError(new TypeError('Failed to fetch')).category, 'network');
    assert.equal(classifyError(new Error('conflict'), 409).category, 'conflict');
  });
});
