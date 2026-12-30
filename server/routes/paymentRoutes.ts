/**
 * Rotas Multi-Provedor de Pagamentos das Vendas da Loja (Vitrine & PDV).
 * Assinaturas do SaaS permanecem isoladas em `server/saasBilling.ts`.
 */
import { loadIssueSettings } from '../fiscalSales.ts';
import type { Express, Response } from 'express';
import type { PaymentMethodKey, PaymentProviderId, UserRole } from '../../src/types/domain.ts';
import {
  isValidPaymentProviderId,
  PAYMENT_PROVIDERS_LIST,
} from '../../src/lib/paymentProvidersCatalog.ts';
import { verifyBearerToken } from '../firebaseAdmin.ts';
import { newCorrelationId } from '../logger.ts';
import { recordStoreAction } from '../storeAudit.ts';
import { paymentOrchestrator } from '../storePayments.ts';
import type { RequestWithCorrelation, RouteContext } from './routeContext.ts';

function normalizeHeaders(req: RequestWithCorrelation): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    out[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
  }
  return out;
}

const PAYMENT_METHODS: ReadonlySet<string> = new Set(['pix', 'credit_card', 'debit_card', 'boleto', 'pay_on_delivery']);

function isStoreStaff(role: UserRole): boolean {
  return role === 'admin' || role === 'manager' || role === 'cashier';
}

export function registerPaymentRoutes(app: Express, ctx: RouteContext): void {
  // 1. GET /api/stores/:storeId/payments/providers — catálogo das 15 agências + config sanitizada da loja
  app.get('/api/stores/:storeId/payments/providers', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      if (!ctx.validIdRe.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }
      const decoded = await verifyBearerToken(req.headers.authorization);
      const access = await ctx.resolveCallerAccess(decoded, storeId);
      if (access.effectiveRole !== 'admin' && access.effectiveRole !== 'manager' && access.effectiveRole !== 'cashier') {
        res.status(403).json({ error: 'FORBIDDEN', correlationId });
        return;
      }
      const config = await paymentOrchestrator.getSanitizedConfig(storeId, ctx.extractRequestOrigin(req));
      res.status(200).json({
        ok: true,
        providers: PAYMENT_PROVIDERS_LIST,
        config,
        correlationId,
      });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'PAYMENTS_PROVIDERS_ERROR', 'Erro ao carregar agências pagadoras.', correlationId);
    }
  });

  // 2. PUT /api/stores/:storeId/payments/config — salva agência ativa, métodos, parcelas, desconto Pix e credenciais criptografadas
  app.put('/api/stores/:storeId/payments/config', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      if (!ctx.validIdRe.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }
      const decoded = await verifyBearerToken(req.headers.authorization);
      const access = await ctx.resolveCallerAccess(decoded, storeId);
      if (access.effectiveRole !== 'admin') {
        res.status(403).json({
          error: 'FORBIDDEN',
          message: 'Apenas o Proprietário / Admin pode alterar a agência pagadora e credenciais da loja.',
          correlationId,
        });
        return;
      }
      const body = (req.body || {}) as {
        activeProvider?: PaymentProviderId;
        environment?: 'sandbox' | 'production';
        enabledMethods?: PaymentMethodKey[];
        maxInstallments?: number;
        pixDiscountPercent?: number;
        recurringDiscountPercent?: number;
        pixExpirationMinutes?: number;
        boletoDaysToExpire?: number;
        allowPayOnDelivery?: boolean;
        publicKey?: string;
        pixKey?: string;
        pixBeneficiaryName?: string;
        pixCity?: string;
        accountMetadata?: Record<string, string>;
        credentials?: Record<string, string>;
      };
      if (!isValidPaymentProviderId(body.activeProvider)) {
        res.status(400).json({ error: 'INVALID_PROVIDER', message: 'Agência pagadora inválida.', correlationId });
        return;
      }
      const config = await paymentOrchestrator.saveConfig({
        storeId,
        activeProvider: body.activeProvider,
        environment: body.environment,
        enabledMethods: body.enabledMethods,
        maxInstallments: body.maxInstallments,
        pixDiscountPercent: body.pixDiscountPercent,
        recurringDiscountPercent: body.recurringDiscountPercent,
        pixExpirationMinutes: body.pixExpirationMinutes,
        boletoDaysToExpire: body.boletoDaysToExpire,
        allowPayOnDelivery: body.allowPayOnDelivery,
        publicKey: body.publicKey,
        pixKey: body.pixKey,
        pixBeneficiaryName: body.pixBeneficiaryName,
        pixCity: body.pixCity,
        accountMetadata: body.accountMetadata,
        credentials: body.credentials,
        actorUid: decoded.uid,
        actorEmail: decoded.email,
        actorRole: access.effectiveRole,
        originUrl: ctx.extractRequestOrigin(req),
        correlationId,
      });
      res.status(200).json({ ok: true, config, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'PAYMENTS_CONFIG_ERROR', 'Erro ao salvar configuração de pagamento.', correlationId);
    }
  });

  // 3. POST /api/stores/:storeId/payments/test-connection — testa credenciais no provedor selecionado
  app.post('/api/stores/:storeId/payments/test-connection', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      if (!ctx.validIdRe.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }
      const decoded = await verifyBearerToken(req.headers.authorization);
      const access = await ctx.resolveCallerAccess(decoded, storeId);
      if (access.effectiveRole !== 'admin' && access.effectiveRole !== 'manager') {
        res.status(403).json({ error: 'FORBIDDEN', correlationId });
        return;
      }
      const result = await paymentOrchestrator.testConnection(storeId, ctx.extractRequestOrigin(req), correlationId);
      res.status(200).json({ ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'PAYMENTS_TEST_ERROR', 'Erro ao testar conexão com a agência pagadora.', correlationId);
    }
  });

  // 3a. POST /api/stores/:storeId/payments/webhook — cadastra na agência o endereço do aviso de pagamento
  app.post('/api/stores/:storeId/payments/webhook', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      if (!ctx.validIdRe.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }
      const decoded = await verifyBearerToken(req.headers.authorization);
      const access = await ctx.resolveCallerAccess(decoded, storeId);
      if (access.effectiveRole !== 'admin') {
        res.status(403).json({ error: 'FORBIDDEN', correlationId });
        return;
      }
      const replace = (req.body as { replace?: unknown } | undefined)?.replace === true;
      const result = await paymentOrchestrator.registerWebhook(storeId, ctx.extractRequestOrigin(req), replace, correlationId);
      if (result.status === 'registered') {
        await recordStoreAction(storeId, { uid: decoded.uid, email: decoded.email, role: access.effectiveRole }, {
          action: 'payments.webhook',
          entityType: 'settings',
          entityId: 'payments',
          summary: 'Aviso de pagamento cadastrado na agência pagadora',
        });
      }
      res.status(200).json({ ok: result.status === 'registered', ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'PAYMENTS_WEBHOOK_REGISTER_ERROR', 'Erro ao ativar o aviso de pagamento.', correlationId);
    }
  });

  // 3b. POST /api/stores/:storeId/payments/pdv-pix — gera Pix dinâmico no PDV usando agência ativa da loja
  app.post('/api/stores/:storeId/payments/pdv-pix', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      if (!ctx.validIdRe.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }
      const decoded = await verifyBearerToken(req.headers.authorization);
      const access = await ctx.resolveCallerAccess(decoded, storeId);
      if (access.effectiveRole === 'customer' || access.effectiveRole === 'stockist') {
        res.status(403).json({ error: 'FORBIDDEN', correlationId });
        return;
      }
      const body = (req.body || {}) as {
        amountBrl?: number;
        reference?: string;
        customerName?: string;
        customerDocument?: string;
      };
      const amountBrl = Number(body.amountBrl || 0);
      if (!Number.isFinite(amountBrl) || amountBrl <= 0) {
        res.status(400).json({ error: 'INVALID_AMOUNT', message: 'Valor inválido para cobrança Pix.', correlationId });
        return;
      }
      const intent = await paymentOrchestrator.createPdvDynamicPix({
        storeId,
        amountBrl,
        reference: String(body.reference || `PDV${Date.now().toString().slice(-6)}`).slice(0, 40),
        customerName: body.customerName ? String(body.customerName).slice(0, 80) : undefined,
        customerDocument: body.customerDocument ? String(body.customerDocument).slice(0, 20) : undefined,
        originUrl: ctx.extractRequestOrigin(req),
        correlationId,
      });
      res.status(201).json({ ok: true, intent, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'PDV_PIX_ERROR', 'Erro ao gerar cobrança Pix no PDV.', correlationId);
    }
  });

  // 4. GET /api/public/stores/:slug/checkout-options — público (zero chaves privadas ou CNPJ aberto)
  app.get('/api/public/stores/:slug/checkout-options', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.slug || '').trim();
      if (!ctx.validIdRe.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }
      const [options, { triggers }] = await Promise.all([
        paymentOrchestrator.getPublicCheckoutOptions(storeId, ctx.extractRequestOrigin(req)),
        loadIssueSettings(storeId),
      ]);
      res.setHeader('Cache-Control', 'public, max-age=15');
      res.status(200).json({ ok: true, options: { ...options, requiresDeliveryDocument: Boolean(triggers?.delivery) }, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'CHECKOUT_OPTIONS_ERROR', 'Erro ao consultar opções de pagamento.', correlationId);
    }
  });

  // 5. POST /api/public/stores/:slug/checkout/intents — cria cobrança na agência ativa da loja
  app.post('/api/public/stores/:slug/checkout/intents', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.slug || '').trim();
      if (!ctx.validIdRe.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }
      const decoded = await verifyBearerToken(req.headers.authorization);
      const access = await ctx.resolveStorefrontCustomerAccess(decoded, storeId);
      const body = (req.body || {}) as {
        orderId?: string;
        method?: PaymentMethodKey;
        installments?: number;
        payerName?: string;
        payerDocument?: string;
      };
      const orderId = String(body.orderId || '').trim();
      if (!ctx.validIdRe.test(orderId)) {
        res.status(400).json({ error: 'INVALID_ORDER_ID', correlationId });
        return;
      }
      const method = String(body.method || 'pix');
      if (!PAYMENT_METHODS.has(method)) {
        res.status(400).json({ error: 'INVALID_PAYMENT_METHOD', message: 'Forma de pagamento inválida.', correlationId });
        return;
      }

      const intent = await paymentOrchestrator.createCheckoutIntent({
        storeId,
        orderId,
        method: method as PaymentMethodKey,
        installments: body.installments,
        payerName: String(body.payerName || access.displayName || '').slice(0, 120),
        payerEmail: decoded.email || 'cliente@campopet.com.br',
        payerDocument: body.payerDocument ? String(body.payerDocument).slice(0, 20) : undefined,
        callerUid: decoded.uid,
        isStaff: isStoreStaff(access.effectiveRole),
        originUrl: ctx.extractRequestOrigin(req),
        correlationId,
      });
      res.status(201).json({ ok: true, intent, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'CHECKOUT_INTENT_ERROR', 'Erro ao criar intenção de pagamento.', correlationId);
    }
  });

  // 6. GET /api/public/stores/:slug/checkout/intents/:intentId/status — polling de status do pagamento
  app.get('/api/public/stores/:slug/checkout/intents/:intentId/status', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.slug || '').trim();
      const intentId = String(req.params.intentId || '').trim();
      if (!ctx.validIdRe.test(storeId) || !ctx.validIdRe.test(intentId)) {
        res.status(400).json({ error: 'INVALID_INPUT', correlationId });
        return;
      }
      const decoded = await verifyBearerToken(req.headers.authorization);
      const access = await ctx.resolveStorefrontCustomerAccess(decoded, storeId);
      const status = await paymentOrchestrator.getIntentStatus(storeId, intentId, {
        uid: decoded.uid,
        isStaff: isStoreStaff(access.effectiveRole),
      });
      res.status(200).json({ ok: true, ...status, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'CHECKOUT_STATUS_ERROR', 'Erro ao consultar status do pagamento.', correlationId);
    }
  });

  // 6b. POST /api/public/stores/:slug/checkout/intents/:intentId/simulate-paid — restrito à demonstração e à equipe em sandbox
  app.post('/api/public/stores/:slug/checkout/intents/:intentId/simulate-paid', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.slug || '').trim();
      const intentId = String(req.params.intentId || '').trim();
      const orderId = String((req.body as { orderId?: string } | undefined)?.orderId || '').trim();
      if (!ctx.validIdRe.test(storeId) || !ctx.validIdRe.test(orderId) || !ctx.validIdRe.test(intentId)) {
        res.status(400).json({ error: 'INVALID_INPUT', correlationId });
        return;
      }
      const decoded = await verifyBearerToken(req.headers.authorization);
      const access = await ctx.resolveStorefrontCustomerAccess(decoded, storeId);
      const result = await paymentOrchestrator.simulateOrderPaid({
        storeId,
        orderId,
        intentId,
        callerUid: decoded.uid,
        isStaff: isStoreStaff(access.effectiveRole),
        originUrl: ctx.extractRequestOrigin(req),
      });
      res.status(200).json({ ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'CHECKOUT_SIMULATE_ERROR', 'Erro ao simular confirmação sandbox.', correlationId);
    }
  });

  // 7. POST /api/webhooks/payments/:provider/:storeId — webhook genérico por provedor + loja
  app.post('/api/webhooks/payments/:provider/:storeId', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const providerParam = String(req.params.provider || '').trim().toLowerCase();
      const storeId = String(req.params.storeId || '').trim();
      if (!isValidPaymentProviderId(providerParam) || !ctx.validIdRe.test(storeId)) {
        res.status(400).json({ error: 'INVALID_WEBHOOK_PARAMS', correlationId });
        return;
      }
      const result = await paymentOrchestrator.handleWebhook({
        providerId: providerParam,
        storeId,
        headers: normalizeHeaders(req),
        body: (req.body || {}) as Record<string, unknown>,
        query: (req.query || {}) as Record<string, unknown>,
        rawBody: req.rawBody,
        originUrl: ctx.extractRequestOrigin(req),
        correlationId,
      });
      res.status(200).json({ ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'PAYMENT_WEBHOOK_ERROR', 'Erro ao processar webhook de pagamento.', correlationId);
    }
  });

  // Alias legado de webhook Mercado Pago por loja (mantido para integrações existentes)
  app.post('/api/webhooks/mercadopago/store/:storeId', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      if (!ctx.validIdRe.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }
      const result = await paymentOrchestrator.handleWebhook({
        providerId: 'mercadopago',
        storeId,
        headers: normalizeHeaders(req),
        body: (req.body || {}) as Record<string, unknown>,
        query: (req.query || {}) as Record<string, unknown>,
        rawBody: req.rawBody,
        originUrl: ctx.extractRequestOrigin(req),
        correlationId,
      });
      res.status(200).json({ ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'STORE_MP_WEBHOOK_FAILED', 'Falha no webhook Mercado Pago.', correlationId);
    }
  });
}
