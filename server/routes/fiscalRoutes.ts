/**
 * Rotas fiscais CampoPet (18 endpoints completos + aliases legados).
 * Suporta Notaas e NNotas com autenticação, isolamento por storeId e validação de plano.
 */
import type { Express, Response } from 'express';
import {
  apportionFiscalAdjustments,
  filterFiscalEligibleItems,
  normalizeInboundAcceptanceMode,
  type InboundItemTaxOverrideInput,
} from '../../src/lib/fiscalAutomation.ts';
import type {
  FiscalDocumentStatus,
  FiscalEnvironment,
  FiscalProviderKey,
  InboundAcceptanceMode,
  TaxAreaRule,
  TaxRegime,
} from '../../src/types/domain.ts';
import { verifyBearerToken } from '../firebaseAdmin.ts';
import { FiscalError } from '../fiscalErrors.ts';
import { fiscalService, type FiscalEmissionItem, type FiscalRecipientAddress } from '../fiscalProvider.ts';
import { newCorrelationId } from '../logger.ts';
import type { RequestWithCorrelation, RouteContext } from './routeContext.ts';

function parseProviderParam(raw: unknown): FiscalProviderKey {
  const s = String(raw || '').trim().toLowerCase();
  return s === 'nnotas' ? 'nnotas' : 'notaas';
}

/**
 * Itens marcados para ficar fora da nota levam junto sua parte de desconto, frete e acréscimos;
 * sem exclusões, vale exatamente o que foi enviado.
 */
function resolveEmissionAmounts(body: Record<string, unknown>) {
  const rawItems = Array.isArray(body.items) ? (body.items as FiscalEmissionItem[]) : [];
  const split = filterFiscalEligibleItems(rawItems, 0);
  if (split.allExcluded) {
    throw new FiscalError(
      400,
      'FISCAL_ALL_ITEMS_EXCLUDED',
      'Todos os itens foram adicionados manualmente e marcados para não lançar na nota fiscal.',
    );
  }
  const optional = (value: unknown) => (value === undefined || value === null ? undefined : Number(value));
  const informed = {
    discountBrl: optional(body.discountBrl),
    freightBrl: optional(body.freightBrl),
    additionsBrl: optional(body.additionsBrl),
  };
  const excludedCount = split.excludedManualItems.length;
  return {
    items: split.fiscalItems,
    excludedCount,
    ...(excludedCount > 0
      ? { ...apportionFiscalAdjustments({ allItems: rawItems, ...informed }), totalBrl: undefined }
      : { ...informed, totalBrl: optional(body.totalBrl) }),
  };
}

export function registerFiscalRoutes(app: Express, ctx: RouteContext): void {
  async function requireStoreRole(
    req: RequestWithCorrelation,
    storeId: string,
    allowedRoles: Array<'admin' | 'manager' | 'cashier' | 'stockist'>,
  ) {
    if (!ctx.validIdRe.test(storeId)) {
      const err = new Error('ID de loja inválido.');
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }
    const decoded = await verifyBearerToken(req.headers.authorization);
    const access = await ctx.resolveCallerAccess(
      decoded.uid,
      decoded.email,
      decoded.email_verified,
      storeId,
      decoded.super_admin === true,
    );
    if (!allowedRoles.includes(access.effectiveRole as 'admin' | 'manager' | 'cashier' | 'stockist')) {
      const err = new Error('Sem permissão para operar o módulo fiscal desta loja.');
      (err as Error & { statusCode?: number }).statusCode = 403;
      throw err;
    }
    return { decoded, access };
  }

  // 1. GET /api/stores/:storeId/fiscal/config — configuração fiscal sanitizada
  app.get('/api/stores/:storeId/fiscal/config', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      await requireStoreRole(req, storeId, ['admin', 'manager', 'cashier', 'stockist']);
      const config = await fiscalService.getSanitizedConfig(storeId, ctx.extractRequestOrigin(req));
      res.status(200).json({ ok: true, config, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_CONFIG_READ_ERROR', 'Erro ao consultar configuração fiscal.', correlationId);
    }
  });

  // 2. PUT /api/stores/:storeId/fiscal/config — salva provedor, ambiente, séries e credenciais (preserva segredos mascarados)
  app.put('/api/stores/:storeId/fiscal/config', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded } = await requireStoreRole(req, storeId, ['admin', 'manager']);
      const body = (req.body || {}) as {
        provider?: FiscalProviderKey;
        environment?: FiscalEnvironment | 'homologation' | 'production' | 'simulator';
        cnpj?: string;
        razaoSocial?: string;
        nomeFantasia?: string;
        stateRegistration?: string;
        uf?: string;
        taxRegime?: TaxRegime;
        crt?: '1' | '3';
        nfceSerie?: string;
        nfceNextNumber?: number;
        nfeSerie?: string;
        nfeNextNumber?: number;
        cscId?: string;
        cscToken?: string;
        apiKey?: string;
        apiSecret?: string;
        inboundAcceptanceMode?: InboundAcceptanceMode;
      };
      const config = await fiscalService.updateConfig({
        storeId,
        ...body,
        actorUid: decoded.uid,
        origin: ctx.extractRequestOrigin(req),
        correlationId,
      });
      res.status(200).json({ ok: true, config, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_CONFIG_UPDATE_ERROR', 'Erro ao salvar configuração fiscal.', correlationId);
    }
  });

  // 3. POST /api/stores/:storeId/fiscal/companies/sync — cadastra/atualiza empresa emitente
  app.post('/api/stores/:storeId/fiscal/companies/sync', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded } = await requireStoreRole(req, storeId, ['admin', 'manager']);
      const result = await fiscalService.syncCompany(storeId, decoded.uid, correlationId);
      res.status(200).json({ ok: true, ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_COMPANY_SYNC_ERROR', 'Erro ao sincronizar empresa no provedor fiscal.', correlationId);
    }
  });

  // 4. POST /api/stores/:storeId/fiscal/certificate — upload certificado A1 (.pfx) + senha
  app.post('/api/stores/:storeId/fiscal/certificate', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded } = await requireStoreRole(req, storeId, ['admin', 'manager']);
      const body = (req.body || {}) as {
        pfxBase64?: string;
        password?: string;
        subject?: string;
        validUntil?: string;
      };
      const certificate = await fiscalService.uploadCertificate({
        storeId,
        pfxBase64: String(body.pfxBase64 || ''),
        password: String(body.password || ''),
        subject: body.subject ? String(body.subject) : undefined,
        validUntil: body.validUntil ? String(body.validUntil) : undefined,
        actorUid: decoded.uid,
        correlationId,
      });
      res.status(200).json({ ok: true, certificate, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_CERTIFICATE_ERROR', 'Erro ao enviar certificado digital A1.', correlationId);
    }
  });

  // 5. POST /api/stores/:storeId/fiscal/test-connection — testa autenticação + status SEFAZ
  app.post('/api/stores/:storeId/fiscal/test-connection', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      await requireStoreRole(req, storeId, ['admin', 'manager', 'cashier']);
      const status = await fiscalService.testConnection(storeId, correlationId);
      res.status(200).json({ ...status, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_TEST_ERROR', 'Erro ao testar conexão com o provedor fiscal.', correlationId);
    }
  });

  // 6. POST /api/stores/:storeId/fiscal/nfce/emit — emite NFC-e (Modelo 65)
  app.post('/api/stores/:storeId/fiscal/nfce/emit', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded, access } = await requireStoreRole(req, storeId, ['admin', 'manager', 'cashier']);
      const body = (req.body || {}) as {
        orderOrSaleId?: string;
        clientTransactionId?: string;
        customerName?: string;
        customerDocument?: string;
        customerUf?: string;
        paymentMethod?: string;
        discountBrl?: number;
        freightBrl?: number;
        additionsBrl?: number;
        totalBrl?: number;
        confirmResend?: boolean;
        items?: FiscalEmissionItem[];
      };
      const amounts = resolveEmissionAmounts(body as Record<string, unknown>);

      const document = await fiscalService.emitDocument({
        storeId,
        organizationId: access.store.organizationId || `org_${storeId}`,
        model: '65',
        orderOrSaleId: String(body.orderOrSaleId || body.clientTransactionId || `pdv_${Date.now()}`),
        clientTransactionId: body.clientTransactionId ? String(body.clientTransactionId) : undefined,
        customerName: String(body.customerName || 'CONSUMIDOR FINAL'),
        customerDocument: body.customerDocument ? String(body.customerDocument) : '',
        customerUf: body.customerUf ? String(body.customerUf) : undefined,
        paymentMethod: String(body.paymentMethod || 'dinheiro'),
        discountBrl: amounts.discountBrl,
        freightBrl: amounts.freightBrl,
        additionsBrl: amounts.additionsBrl,
        totalBrl: amounts.totalBrl,
        confirmResend: body.confirmResend === true,
        items: amounts.items,
        actorUid: decoded.uid,
        correlationId,
      });
      res.status(201).json({
        ok: true,
        document,
        excludedManualItemsCount: amounts.excludedCount,
        correlationId,
      });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_NFCE_EMIT_ERROR', 'Erro ao emitir NFC-e.', correlationId);
    }
  });

  // 7. POST /api/stores/:storeId/fiscal/nfe/emit — emite NF-e (Modelo 55)
  app.post('/api/stores/:storeId/fiscal/nfe/emit', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded, access } = await requireStoreRole(req, storeId, ['admin', 'manager', 'cashier']);
      const body = (req.body || {}) as {
        orderOrSaleId?: string;
        clientTransactionId?: string;
        customerName?: string;
        customerDocument?: string;
        customerStateRegistration?: string;
        customerUf?: string;
        paymentMethod?: string;
        discountBrl?: number;
        freightBrl?: number;
        additionsBrl?: number;
        totalBrl?: number;
        operationNature?: string;
        isReturn?: boolean;
        referenceAccessKey?: string;
        customerAddress?: FiscalRecipientAddress;
        confirmResend?: boolean;
        items?: FiscalEmissionItem[];
      };
      const amounts = resolveEmissionAmounts(body as Record<string, unknown>);

      const document = await fiscalService.emitDocument({
        storeId,
        organizationId: access.store.organizationId || `org_${storeId}`,
        model: '55',
        orderOrSaleId: String(body.orderOrSaleId || body.clientTransactionId || `nfe_${Date.now()}`),
        clientTransactionId: body.clientTransactionId ? String(body.clientTransactionId) : undefined,
        customerName: String(body.customerName || 'CLIENTE'),
        customerDocument: body.customerDocument ? String(body.customerDocument) : '',
        customerStateRegistration: body.customerStateRegistration ? String(body.customerStateRegistration) : undefined,
        customerUf: body.customerUf ? String(body.customerUf) : undefined,
        paymentMethod: String(body.paymentMethod || 'boleto'),
        discountBrl: amounts.discountBrl,
        freightBrl: amounts.freightBrl,
        additionsBrl: amounts.additionsBrl,
        totalBrl: amounts.totalBrl,
        confirmResend: body.confirmResend === true,
        operationNature: body.operationNature ? String(body.operationNature) : undefined,
        isReturn: Boolean(body.isReturn),
        referenceAccessKey: body.referenceAccessKey ? String(body.referenceAccessKey) : undefined,
        customerAddress: body.customerAddress && typeof body.customerAddress === 'object' ? body.customerAddress : undefined,
        items: amounts.items,
        actorUid: decoded.uid,
        correlationId,
      });
      res.status(201).json({
        ok: true,
        document,
        excludedManualItemsCount: amounts.excludedCount,
        correlationId,
      });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_NFE_EMIT_ERROR', 'Erro ao emitir NF-e.', correlationId);
    }
  });

  // 7b. GET /api/stores/:storeId/fiscal/return-source/:idOrKey — nota original com o saldo a devolver de cada item
  app.get('/api/stores/:storeId/fiscal/return-source/:idOrKey', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      await requireStoreRole(req, storeId, ['admin', 'manager', 'cashier']);
      const source = await fiscalService.getReturnSource(storeId, String(req.params.idOrKey || '').trim());
      res.status(200).json({ ok: true, source, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_RETURN_SOURCE_ERROR', 'Erro ao abrir a nota para devolução.', correlationId);
    }
  });

  // 8. GET /api/stores/:storeId/fiscal/documents — busca paginada + filtros + refresh=true
  app.get('/api/stores/:storeId/fiscal/documents', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      await requireStoreRole(req, storeId, ['admin', 'manager', 'cashier', 'stockist']);
      const q = req.query;
      const result = await fiscalService.listDocuments(
        storeId,
        {
          provider: q.provider === 'notaas' || q.provider === 'nnotas' ? q.provider : undefined,
          model: q.model === '55' || q.model === '65' ? q.model : undefined,
          status: typeof q.status === 'string' && q.status ? (q.status as FiscalDocumentStatus) : undefined,
          startDate: typeof q.startDate === 'string' && q.startDate ? q.startDate : undefined,
          endDate: typeof q.endDate === 'string' && q.endDate ? q.endDate : undefined,
          number: typeof q.number === 'string' && q.number ? q.number : undefined,
          chaveAcesso: typeof q.chaveAcesso === 'string' && q.chaveAcesso ? q.chaveAcesso : undefined,
          recipientDoc: typeof q.recipientDoc === 'string' && q.recipientDoc ? q.recipientDoc : undefined,
          query: typeof q.query === 'string' && q.query ? q.query : undefined,
          page: q.page ? Number(q.page) : 1,
          pageSize: q.pageSize ? Number(q.pageSize) : 20,
          refresh: q.refresh === 'true' || q.refresh === '1',
        },
        correlationId,
      );
      res.status(200).json({ ok: true, ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_LIST_ERROR', 'Erro ao buscar documentos fiscais.', correlationId);
    }
  });

  // 8b. GET /api/stores/:storeId/fiscal/documents/monthly-xml?month=YYYY-MM — pacote ZIP mensal (somente a partir do 1º dia do mês subsequente)
  // Registrado ANTES de /documents/:idOrKey para evitar conflito de rota no Express
  app.get('/api/stores/:storeId/fiscal/documents/monthly-xml', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const month = String(req.query.month || '').trim();
      await requireStoreRole(req, storeId, ['admin', 'manager', 'cashier', 'stockist']);
      const zip = await fiscalService.downloadMonthlyXmlZip(storeId, month, correlationId);
      res.setHeader('Content-Type', zip.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${zip.filename}"`);
      res.setHeader('X-Fiscal-Xml-Count', String(zip.count));
      res.status(200).send(zip.buffer);
    } catch (err) {
      ctx.sendErrorResponse(
        res,
        err,
        'FISCAL_MONTHLY_XML_ERROR',
        'Não foi possível gerar o pacote mensal de XMLs.',
        correlationId,
      );
    }
  });

  // 9. GET /api/stores/:storeId/fiscal/documents/:idOrKey — detalhe + status SEFAZ
  app.get('/api/stores/:storeId/fiscal/documents/:idOrKey', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const idOrKey = String(req.params.idOrKey || '').trim();
      await requireStoreRole(req, storeId, ['admin', 'manager', 'cashier', 'stockist']);
      const document = await fiscalService.getDocumentDetail(
        storeId,
        idOrKey,
        req.query.refresh !== 'false',
        correlationId,
      );
      res.status(200).json({ ok: true, document, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_DETAIL_ERROR', 'Erro ao consultar documento fiscal.', correlationId);
    }
  });

  // 10. GET /api/stores/:storeId/fiscal/inbound/search — DistDF-e / Notas Destinadas
  app.get('/api/stores/:storeId/fiscal/inbound/search', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      await requireStoreRole(req, storeId, ['admin', 'manager', 'stockist']);
      const lastNsu = typeof req.query.lastNsu === 'string' ? req.query.lastNsu : undefined;
      const result = await fiscalService.searchInboundDfe(storeId, lastNsu, correlationId);
      res.status(200).json({ ok: true, ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_INBOUND_ERROR', 'Erro ao consultar notas de entrada (DistDF-e).', correlationId);
    }
  });

  // 11. POST /api/stores/:storeId/fiscal/inbound/:chave/manifest — Manifestação do Destinatário
  app.post('/api/stores/:storeId/fiscal/inbound/:chave/manifest', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const chave = String(req.params.chave || '').trim();
      const { decoded } = await requireStoreRole(req, storeId, ['admin', 'manager', 'stockist']);
      const body = (req.body || {}) as {
        eventType?: 'ciencia' | 'confirmacao' | 'desconhecimento' | 'nao_realizada';
        justification?: string;
      };
      const eventType = body.eventType ?? 'ciencia';
      if (!['ciencia', 'confirmacao', 'desconhecimento', 'nao_realizada'].includes(eventType)) {
        throw new FiscalError(400, 'FISCAL_MANIFEST_EVENT_INVALID', 'Tipo de manifestação inválido.');
      }
      const result = await fiscalService.manifestInboundDfe({
        storeId,
        chave,
        eventType,
        justification: body.justification ? String(body.justification) : undefined,
        actorUid: decoded.uid,
        correlationId,
      });
      res.status(200).json({ ok: true, ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_MANIFEST_ERROR', 'Erro ao manifestar nota fiscal de entrada.', correlationId);
    }
  });

  // 11b. POST /api/stores/:storeId/fiscal/inbound/auto-integrate — integra automaticamente todas as NF-e destinadas ao CNPJ da loja quando em modo AUTO (ou sob acionamento manual explícito)
  app.post('/api/stores/:storeId/fiscal/inbound/auto-integrate', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded, access } = await requireStoreRole(req, storeId, ['admin', 'manager', 'stockist']);
      const body = (req.body || {}) as {
        lastNsu?: string;
        targetAccessKey?: string;
        reapplyTaxOnly?: boolean;
        triggerSource?: 'auto' | 'manual';
        itemOverrides?: InboundItemTaxOverrideInput[];
      };
      const result = await fiscalService.autoIntegrateInboundNfe({
        storeId,
        lastNsu: typeof body.lastNsu === 'string' ? body.lastNsu : undefined,
        targetAccessKey: typeof body.targetAccessKey === 'string' ? body.targetAccessKey : undefined,
        reapplyTaxOnly: Boolean(body.reapplyTaxOnly),
        triggerSource: body.triggerSource === 'manual' ? 'manual' : 'auto',
        itemOverrides: Array.isArray(body.itemOverrides) ? body.itemOverrides : undefined,
        actorUid: decoded.uid,
        actorName: access.displayName,
        correlationId,
      });
      res.status(200).json({ ok: true, ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(
        res,
        err,
        'FISCAL_AUTO_INTEGRATE_ERROR',
        'Erro ao integrar automaticamente as notas destinadas ao CNPJ da loja.',
        correlationId,
      );
    }
  });

  // 11b-2. POST /api/stores/:storeId/fiscal/inbound/:chave/accept — aceite manual explícito de uma NF-e (valida CNPJ + confirma operação + entrada de estoque + notificação)
  app.post('/api/stores/:storeId/fiscal/inbound/:chave/accept', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const chave = String(req.params.chave || '').trim();
      const { decoded, access } = await requireStoreRole(req, storeId, ['admin', 'manager', 'stockist']);
      const body = (req.body || {}) as {
        itemOverrides?: InboundItemTaxOverrideInput[];
      };
      const result = await fiscalService.autoIntegrateInboundNfe({
        storeId,
        targetAccessKey: chave,
        triggerSource: 'manual',
        itemOverrides: Array.isArray(body.itemOverrides) ? body.itemOverrides : undefined,
        actorUid: decoded.uid,
        actorName: access.displayName,
        correlationId,
      });
      res.status(200).json({ ok: true, ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(
        res,
        err,
        'FISCAL_MANUAL_ACCEPT_ERROR',
        'Erro ao aceitar e integrar nota fiscal de entrada.',
        correlationId,
      );
    }
  });

  // 11c. PUT /api/stores/:storeId/fiscal/tax-areas — salva tabela de alíquotas por área e modo de aceite (MANUAL | AUTO)
  app.put('/api/stores/:storeId/fiscal/tax-areas', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded } = await requireStoreRole(req, storeId, ['admin', 'manager']);
      const body = (req.body || {}) as {
        taxAreaRules?: Partial<TaxAreaRule>[];
        inboundAcceptanceMode?: InboundAcceptanceMode;
        autoIntegrateInboundNfe?: boolean;
      };
      const config = await fiscalService.updateTaxAreaRules({
        storeId,
        taxAreaRules: Array.isArray(body.taxAreaRules) ? body.taxAreaRules : undefined,
        inboundAcceptanceMode:
          body.inboundAcceptanceMode === 'AUTO' || body.inboundAcceptanceMode === 'MANUAL'
            ? body.inboundAcceptanceMode
            : undefined,
        autoIntegrateInboundNfe:
          typeof body.autoIntegrateInboundNfe === 'boolean'
            ? body.autoIntegrateInboundNfe
            : undefined,
        actorUid: decoded.uid,
        origin: ctx.extractRequestOrigin(req),
        correlationId,
      });
      res.status(200).json({ ok: true, config, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(
        res,
        err,
        'FISCAL_TAX_AREAS_ERROR',
        'Erro ao salvar regras de alíquota por área.',
        correlationId,
      );
    }
  });

  // 11d. PUT /api/stores/:storeId/fiscal/acceptance-mode — define explicitamente aceite MANUAL ou AUTO para a loja
  app.put('/api/stores/:storeId/fiscal/acceptance-mode', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded } = await requireStoreRole(req, storeId, ['admin', 'manager']);
      const body = (req.body || {}) as { mode?: unknown };
      const rawMode = typeof body.mode === 'string' ? body.mode.trim().toUpperCase() : '';
      if (rawMode !== 'MANUAL' && rawMode !== 'AUTO') {
        const err = new Error('Modo de aceite inválido. Utilize MANUAL ou AUTO.');
        (err as Error & { statusCode?: number }).statusCode = 400;
        throw err;
      }
      const mode = normalizeInboundAcceptanceMode(rawMode);
      const config = await fiscalService.updateTaxAreaRules({
        storeId,
        inboundAcceptanceMode: mode,
        autoIntegrateInboundNfe: mode === 'AUTO',
        actorUid: decoded.uid,
        origin: ctx.extractRequestOrigin(req),
        correlationId,
      });
      res.status(200).json({ ok: true, mode, config, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(
        res,
        err,
        'FISCAL_ACCEPTANCE_MODE_ERROR',
        'Erro ao atualizar o modo de aceite das notas fiscais.',
        correlationId,
      );
    }
  });

  // 11e. GET /api/stores/:storeId/notifications — notificações do painel principal (aceite automático e entrada de estoque)
  app.get('/api/stores/:storeId/notifications', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      await requireStoreRole(req, storeId, ['admin', 'manager', 'cashier', 'stockist']);
      const limitCount = req.query.limit ? Number(req.query.limit) : 20;
      const result = await fiscalService.listStoreNotifications(storeId, limitCount);
      res.status(200).json({ ok: true, ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(
        res,
        err,
        'STORE_NOTIFICATIONS_READ_ERROR',
        'Erro ao carregar notificações da loja.',
        correlationId,
      );
    }
  });

  // 11f. POST /api/stores/:storeId/notifications/read-all — marca todas as notificações como lidas
  app.post('/api/stores/:storeId/notifications/read-all', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded } = await requireStoreRole(req, storeId, ['admin', 'manager', 'cashier', 'stockist']);
      const result = await fiscalService.markAllStoreNotificationsRead(storeId, decoded.uid);
      res.status(200).json({ ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(
        res,
        err,
        'STORE_NOTIFICATIONS_UPDATE_ERROR',
        'Erro ao marcar notificações como lidas.',
        correlationId,
      );
    }
  });

  // 11g. POST /api/stores/:storeId/notifications/:notificationId/read — marca uma notificação específica como lida
  app.post('/api/stores/:storeId/notifications/:notificationId/read', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const notificationId = String(req.params.notificationId || '').trim();
      const { decoded } = await requireStoreRole(req, storeId, ['admin', 'manager', 'cashier', 'stockist']);
      const result = await fiscalService.markStoreNotificationRead(storeId, notificationId, decoded.uid);
      res.status(200).json({ ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(
        res,
        err,
        'STORE_NOTIFICATION_READ_ERROR',
        'Erro ao marcar notificação como lida.',
        correlationId,
      );
    }
  });

  // 12. GET /api/stores/:storeId/fiscal/documents/:idOrKey/xml — proxy autenticado XML
  app.get('/api/stores/:storeId/fiscal/documents/:idOrKey/xml', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const idOrKey = String(req.params.idOrKey || '').trim();
      await requireStoreRole(req, storeId, ['admin', 'manager', 'cashier', 'stockist']);
      const file = await fiscalService.downloadXml(storeId, idOrKey, correlationId);
      res.setHeader('Content-Type', file.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
      res.status(200).send(file.buffer);
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_XML_ERROR', 'Erro ao baixar XML da nota fiscal.', correlationId);
    }
  });

  // 13. GET /api/stores/:storeId/fiscal/documents/:idOrKey/pdf — proxy autenticado DANFE PDF
  app.get('/api/stores/:storeId/fiscal/documents/:idOrKey/pdf', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const idOrKey = String(req.params.idOrKey || '').trim();
      await requireStoreRole(req, storeId, ['admin', 'manager', 'cashier', 'stockist']);
      const file = await fiscalService.downloadPdf(storeId, idOrKey, correlationId);
      res.setHeader('Content-Type', file.contentType);
      res.setHeader('Content-Disposition', `inline; filename="${file.filename}"`);
      res.status(200).send(file.buffer);
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_PDF_ERROR', 'Erro ao gerar DANFE PDF.', correlationId);
    }
  });

  // 14. POST /api/stores/:storeId/fiscal/documents/:idOrKey/cancel — cancelamento (>= 15 chars)
  app.post('/api/stores/:storeId/fiscal/documents/:idOrKey/cancel', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const idOrKey = String(req.params.idOrKey || '').trim();
      const { decoded } = await requireStoreRole(req, storeId, ['admin', 'manager']);
      const body = (req.body || {}) as { reason?: string; justification?: string };
      const result = await fiscalService.cancelDocument({
        storeId,
        idOrKey,
        reason: String(body.reason || body.justification || ''),
        actorUid: decoded.uid,
        correlationId,
      });
      res.status('pending' in result && result.pending ? 202 : 200).json({ ok: true, ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_CANCEL_ERROR', 'Erro ao cancelar documento fiscal.', correlationId);
    }
  });

  // 15. POST /api/stores/:storeId/fiscal/nfe/:idOrKey/cce — Carta de Correção NF-e (>= 15 chars)
  app.post('/api/stores/:storeId/fiscal/nfe/:idOrKey/cce', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const idOrKey = String(req.params.idOrKey || '').trim();
      const { decoded } = await requireStoreRole(req, storeId, ['admin', 'manager']);
      const body = (req.body || {}) as { text?: string; correctionText?: string };
      const result = await fiscalService.sendCorrectionLetter({
        storeId,
        idOrKey,
        text: String(body.text || body.correctionText || ''),
        actorUid: decoded.uid,
        correlationId,
      });
      res.status(200).json({ ok: true, ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_CCE_ERROR', 'Erro ao enviar Carta de Correção.', correlationId);
    }
  });

  // 16. POST /api/stores/:storeId/fiscal/inutilize — inutilização de numeração
  app.post('/api/stores/:storeId/fiscal/inutilize', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded, access } = await requireStoreRole(req, storeId, ['admin', 'manager']);
      const body = (req.body || {}) as {
        model?: '55' | '65';
        serie?: string;
        startNumber?: number;
        endNumber?: number;
        reason?: string;
      };
      const result = await fiscalService.inutilizeRange({
        storeId,
        organizationId: access.store.organizationId || `org_${storeId}`,
        model: body.model === '55' ? '55' : '65',
        serie: String(body.serie || '001'),
        startNumber: Number(body.startNumber || 0),
        endNumber: Number(body.endNumber || 0),
        reason: String(body.reason || ''),
        actorUid: decoded.uid,
        correlationId,
      });
      res.status(200).json({ ok: true, ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_INUTILIZE_ERROR', 'Erro ao inutilizar numeração fiscal.', correlationId);
    }
  });

  // 17. GET /api/stores/:storeId/fiscal/sefaz/status — status do serviço SEFAZ da UF
  app.get('/api/stores/:storeId/fiscal/sefaz/status', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      await requireStoreRole(req, storeId, ['admin', 'manager', 'cashier', 'stockist']);
      const status = await fiscalService.testConnection(storeId, correlationId);
      res.status(200).json({ ...status, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_SEFAZ_STATUS_ERROR', 'Erro ao consultar status da SEFAZ.', correlationId);
    }
  });

  // 18. POST /api/webhooks/fiscal/:provider — webhook assíncrono Notaas/NNotas (HMAC-SHA256 + idempotência atômica)
  app.post('/api/webhooks/fiscal/:provider', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const provider = parseProviderParam(req.params.provider);
      const signatureHeader =
        req.header('x-notaas-signature') ||
        req.header('x-nnotas-signature') ||
        req.header('x-webhook-signature') ||
        req.header('x-signature') ||
        undefined;
      const deliveryIdHeader =
        req.header('x-notaas-delivery') ||
        req.header('x-notaas-delivery-id') ||
        req.header('x-nnotas-delivery-id') ||
        req.header('x-webhook-delivery-id') ||
        req.header('x-event-id') ||
        undefined;
      const secretHeader =
        req.header('x-fiscal-webhook-secret') ||
        req.header('x-webhook-secret') ||
        undefined;
      const result = await fiscalService.handleWebhook({
        provider,
        secretHeader,
        signatureHeader,
        deliveryIdHeader,
        rawBody: req.rawBody,
        payload: (req.body || {}) as Record<string, unknown>,
        correlationId,
      });
      res.status(result.unmatched ? 202 : 200).json({ ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_WEBHOOK_ERROR', 'Erro ao processar webhook fiscal.', correlationId);
    }
  });

  // === Aliases legados mantidos por compatibilidade retroativa ===
  app.post('/api/fiscal/onboard', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const storeId = String(body.storeId || '').trim();
      const { decoded } = await requireStoreRole(req, storeId, ['admin', 'manager']);
      const config = await fiscalService.updateConfig({
        storeId,
        provider: body.provider === 'nnotas' ? 'nnotas' : 'notaas',
        environment: body.environment === 'production' || body.environment === 'producao' ? 'producao' : 'homologacao',
        cnpj: typeof body.cnpj === 'string' ? body.cnpj : undefined,
        stateRegistration: typeof body.ie === 'string' ? body.ie : undefined,
        taxRegime: body.taxRegime === 'regime_regular' || body.taxRegime === 'simples_nacional' ? body.taxRegime : undefined,
        cscId: typeof body.cscId === 'string' ? body.cscId : undefined,
        cscToken: typeof body.cscToken === 'string' ? body.cscToken : undefined,
        nfceSerie: typeof body.nfceSerie === 'string' ? body.nfceSerie : undefined,
        nfceNextNumber: body.nfceNextNumber ? Number(body.nfceNextNumber) : undefined,
        nfeSerie: typeof body.nfeSerie === 'string' ? body.nfeSerie : undefined,
        nfeNextNumber: body.nfeNextNumber ? Number(body.nfeNextNumber) : undefined,
        actorUid: decoded.uid,
        origin: ctx.extractRequestOrigin(req),
        correlationId,
      });
      if (body.pfxBase64 && body.pfxPassword) {
        await fiscalService.uploadCertificate({
          storeId,
          pfxBase64: String(body.pfxBase64),
          password: String(body.pfxPassword),
          subject: typeof body.a1CertSubject === 'string' ? body.a1CertSubject : undefined,
          validUntil: typeof body.a1CertExpiresAt === 'string' ? body.a1CertExpiresAt : undefined,
          actorUid: decoded.uid,
          correlationId,
        });
      }
      const synced = await fiscalService.syncCompany(storeId, decoded.uid, correlationId);
      res.status(200).json({ ok: true, companyId: synced.companyId, config, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_ONBOARD_ERROR', 'Erro ao credenciar loja fiscal.', correlationId);
    }
  });

  app.post('/api/fiscal/issue', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const storeId = String(body.storeId || '').trim();
      const { decoded, access } = await requireStoreRole(req, storeId, ['admin', 'manager', 'cashier']);
      const amounts = resolveEmissionAmounts(body as Record<string, unknown>);
      const doc = await fiscalService.emitDocument({
        storeId,
        organizationId: access.store.organizationId || `org_${storeId}`,
        model: body.model === '55' ? '55' : '65',
        orderOrSaleId: String(body.orderOrSaleId || body.clientTransactionId || `manual_${Date.now()}`),
        clientTransactionId: typeof body.clientTransactionId === 'string' ? body.clientTransactionId : undefined,
        customerName: String(body.customerName || 'CONSUMIDOR FINAL'),
        customerDocument: typeof body.customerDocument === 'string' ? body.customerDocument : '',
        customerUf: typeof body.customerUf === 'string' ? body.customerUf : undefined,
        paymentMethod: String(body.paymentMethod || 'dinheiro'),
        discountBrl: amounts.discountBrl,
        freightBrl: amounts.freightBrl,
        additionsBrl: amounts.additionsBrl,
        totalBrl: amounts.totalBrl,
        confirmResend: body.confirmResend === true,
        items: amounts.items,
        actorUid: decoded.uid,
        correlationId,
      });
      res.status(201).json({ ok: true, document: doc, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_ISSUE_ERROR', 'Erro ao emitir documento fiscal.', correlationId);
    }
  });

  app.post('/api/fiscal/cancel', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const body = (req.body || {}) as { storeId?: string; fiscalDocId?: string; reason?: string };
      const storeId = String(body.storeId || '').trim();
      const { decoded } = await requireStoreRole(req, storeId, ['admin', 'manager']);
      const out = await fiscalService.cancelDocument({
        storeId,
        idOrKey: String(body.fiscalDocId || ''),
        reason: String(body.reason || ''),
        actorUid: decoded.uid,
        correlationId,
      });
      res.status(200).json({ ok: true, ...out, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_CANCEL_ERROR', 'Erro ao cancelar documento fiscal.', correlationId);
    }
  });

  app.post('/api/fiscal/cce', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const body = (req.body || {}) as { storeId?: string; fiscalDocId?: string; correctionText?: string };
      const storeId = String(body.storeId || '').trim();
      const { decoded } = await requireStoreRole(req, storeId, ['admin', 'manager']);
      const out = await fiscalService.sendCorrectionLetter({
        storeId,
        idOrKey: String(body.fiscalDocId || ''),
        text: String(body.correctionText || ''),
        actorUid: decoded.uid,
        correlationId,
      });
      res.status(200).json({ ok: true, ...out, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_CCE_ERROR', 'Erro ao enviar CC-e.', correlationId);
    }
  });

  app.post('/api/fiscal/inutilize', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const body = (req.body || {}) as {
        storeId?: string;
        model?: '55' | '65';
        serie?: string;
        startNumber?: number;
        endNumber?: number;
        reason?: string;
      };
      const storeId = String(body.storeId || '').trim();
      const { decoded, access } = await requireStoreRole(req, storeId, ['admin', 'manager']);
      const out = await fiscalService.inutilizeRange({
        storeId,
        organizationId: access.store.organizationId || `org_${storeId}`,
        model: body.model === '55' ? '55' : '65',
        serie: String(body.serie || '001'),
        startNumber: Number(body.startNumber || 0),
        endNumber: Number(body.endNumber || 0),
        reason: String(body.reason || ''),
        actorUid: decoded.uid,
        correlationId,
      });
      res.status(200).json({ ok: true, ...out, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_INUTILIZE_ERROR', 'Erro ao inutilizar numeração.', correlationId);
    }
  });
}
