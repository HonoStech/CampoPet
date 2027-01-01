/** Rotas fiscais do CampoPet: autenticação, papel do usuário e isolamento por loja. A regra fica em `fiscalProvider.ts`. */
import crypto from 'node:crypto';
import type { Express, Response } from 'express';
import { apportionFiscalAdjustments, filterFiscalEligibleItems } from '../../src/lib/fiscalAutomation.ts';
import {
  STAFF_ROLES,
  type FiscalAlerts,
  type FiscalDocumentStatus,
  type ServiceInvoice,
  type TaxRegime,
  type UserRole,
} from '../../src/types/domain.ts';
import { can, ROLES_WITH } from '../../src/lib/permissions.ts';
import { adminDb } from '../firebaseAdmin.ts';
import { buildAutomationTerm, readTriggers, setAutomation, type AutomationKind } from '../fiscalConsent.ts';
import { fiscalConfigForRole, loadFiscalContext, type StoreFiscalAddress } from '../fiscalContext.ts';
import { FiscalError } from '../fiscalErrors.ts';
import { listFiscalJobs, type FiscalJob } from '../fiscalJobs.ts';
import { assertStoreEntitlement, fiscalService } from '../fiscalProvider.ts';
import { dismissFiscalJob, retryStoreJobs, runDueFiscalJobs, runFiscalJob } from '../fiscalQueue.ts';
import { readFiscalSetup } from '../fiscalSetup.ts';
import type { FiscalEmissionItem, FiscalRecipientAddress } from '../fiscalTypes.ts';
import { resolveOrderModel } from '../fiscalSales.ts';
import { runDueInboundCaptures } from '../inboundCapture.ts';
import { scheduleCapture } from '../inboundNotices.ts';
import { logStructured, newCorrelationId } from '../logger.ts';
import { listMunicipios } from '../municipios.ts';
import { runOrderExpiryClock } from '../orderExpiry.ts';
import { readDeliveryAddress } from '../recipientAddress.ts';
import {
  cancelServiceInvoice,
  checkServiceInvoice,
  downloadServiceInvoice,
  getCityServiceRules,
  issueServiceInvoice,
  hasServiceInvoice,
  listServiceInvoices,
  serviceInvoiceSummary,
} from '../nfse.ts';
import { runBillingClock } from '../serverClock.ts';
import type { RequestWithCorrelation, RouteContext } from './routeContext.ts';
import { readSigningActor, requireStoreAccess } from './storeAccess.ts';

const TEXT_FIELDS = [
  'environment', 'cnpj', 'razaoSocial', 'nomeFantasia', 'stateRegistration', 'municipalRegistration', 'phone', 'uf', 'cityCode',
  'nfceSerie', 'nfeSerie',
] as const;
const ADDRESS_FIELDS = ['logradouro', 'numero', 'complemento', 'bairro', 'cep'] as const;
const RECIPIENT_ADDRESS_FIELDS = ['logradouro', 'numero', 'complemento', 'bairro', 'codigoMunicipio', 'cidade', 'uf', 'cep'] as const;

function pickText<K extends string>(source: Record<string, unknown>, fields: readonly K[]): Partial<Record<K, string>> {
  const entries = fields.filter((f) => typeof source[f] === 'string').map((f) => [f, String(source[f]).slice(0, 160)]);
  return Object.fromEntries(entries) as Partial<Record<K, string>>;
}

function pickRecipientAddress(raw: unknown): FiscalRecipientAddress | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const picked = pickText(raw as Record<string, unknown>, RECIPIENT_ADDRESS_FIELDS);
  return Object.keys(picked).length > 0 ? (picked as FiscalRecipientAddress) : undefined;
}

function readPercent(value: unknown, label: string): number {
  const percent = Number(value);
  if (value === null || value === '' || !Number.isFinite(percent) || percent < 0 || percent > 100) {
    throw new FiscalError(422, 'FISCAL_RATE_INVALID', `Alíquota de ${label} inválida.`);
  }
  return percent;
}

/** Só os campos que a tela edita: nada além disso chega ao cadastro fiscal. */
function readConfigBody(body: Record<string, unknown>) {
  const taxRegime = body.taxRegime as TaxRegime | undefined;
  if (taxRegime !== undefined && !['simples_nacional', 'mei', 'regime_regular'].includes(taxRegime)) {
    throw new FiscalError(422, 'FISCAL_REGIME_INVALID', 'Regime tributário inválido.');
  }
  const address = body.address && typeof body.address === 'object' ? (body.address as Record<string, unknown>) : null;
  const rates = body.simplesRates && typeof body.simplesRates === 'object' ? (body.simplesRates as Record<string, unknown>) : null;
  return {
    ...pickText(body, TEXT_FIELDS),
    ...(address ? { address: pickText(address, ADDRESS_FIELDS) as StoreFiscalAddress } : {}),
    ...(rates ? { simplesRates: { ibs: readPercent(rates.ibs, 'IBS'), cbs: readPercent(rates.cbs, 'CBS') } } : {}),
    taxRegime,
    nfceNextNumber: body.nfceNextNumber ? Number(body.nfceNextNumber) : undefined,
    nfeNextNumber: body.nfeNextNumber ? Number(body.nfeNextNumber) : undefined,
    emissionPaused: typeof body.emissionPaused === 'boolean' ? body.emissionPaused : undefined,
  };
}

function isTickAuthorized(header: string | undefined): boolean {
  const secret = String(process.env.FISCAL_TICK_SECRET || '').trim();
  const given = String(header || '').replace(/^Bearer\s+/i, '').trim();
  if (secret.length < 16 || !given) return false;
  const hash = (value: string) => crypto.createHash('sha256').update(value).digest();
  return crypto.timingSafeEqual(hash(secret), hash(given));
}

/**
 * Itens marcados para ficar fora da nota levam junto sua parte de desconto, frete e acréscimos;
 * sem exclusões, vale exatamente o que foi enviado. O caixa não envia itens nem valores: vale o que a venda gravou.
 */
function resolveEmissionAmounts(role: UserRole, sent: Record<string, unknown>) {
  const body = can(role, 'manageNotes') ? sent : {};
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

/** O caixa emite a nota da venda. Nota avulsa e devolução ficam com a gerência. */
async function assertCanIssue(role: UserRole, storeId: string, orderOrSaleId: unknown, isReturn = false): Promise<void> {
  if (can(role, 'manageNotes')) return;
  const saleId = String(orderOrSaleId || '').trim();
  const isSale = !isReturn && Boolean(saleId) && !saleId.includes('/') && (await adminDb.doc(`stores/${storeId}/orders/${saleId}`).get()).exists;
  if (!isSale) {
    throw new FiscalError(403, 'FISCAL_SALE_REQUIRED', 'O caixa emite só a nota de uma venda registrada. Peça ao gerente a nota avulsa ou de devolução.');
  }
}

export function registerFiscalRoutes(app: Express, ctx: RouteContext): void {
  const requireStoreRole = (req: RequestWithCorrelation, storeId: string, roles: readonly UserRole[]) =>
    requireStoreAccess(ctx, req, storeId, roles, 'Sem permissão para operar o módulo fiscal desta loja.');

  // 1. GET /api/stores/:storeId/fiscal/config — configuração fiscal sanitizada
  app.get('/api/stores/:storeId/fiscal/config', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { access } = await requireStoreRole(req, storeId, STAFF_ROLES);
      const config = fiscalConfigForRole(await fiscalService.getSanitizedConfig(storeId), access.effectiveRole);
      res.status(200).json({ ok: true, config, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_CONFIG_READ_ERROR', 'Erro ao consultar configuração fiscal.', correlationId);
    }
  });

  // 1a. GET /api/stores/:storeId/fiscal/setup — o que falta para a loja emitir
  app.get('/api/stores/:storeId/fiscal/setup', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      await requireStoreRole(req, storeId, ROLES_WITH.ownStore);
      await assertStoreEntitlement(storeId, 'fiscal');
      res.status(200).json({ ok: true, steps: await readFiscalSetup(storeId), correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_SETUP_ERROR', 'Não foi possível conferir o que falta para emitir.', correlationId);
    }
  });

  // 1b. GET /api/fiscal/municipios?uf=MG — municípios do estado, com o código IBGE
  app.get('/api/fiscal/municipios', (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const cities = listMunicipios(String(req.query.uf || '')).map(({ code, name }) => ({ code, name }));
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.status(200).json({ ok: true, cities, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_CITIES_ERROR', 'Erro ao listar os municípios.', correlationId);
    }
  });

  // 2. PUT /api/stores/:storeId/fiscal/config — cadastro fiscal, município, ambiente, séries e pausa
  app.put('/api/stores/:storeId/fiscal/config', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded, access } = await requireStoreRole(req, storeId, ROLES_WITH.ownStore);
      const config = await fiscalService.updateConfig({
        storeId,
        ...readConfigBody((req.body || {}) as Record<string, unknown>),
        actorUid: decoded.uid,
        isOwner: access.effectiveRole === 'admin',
        correlationId,
      });
      res.status(200).json({ ok: true, config, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_CONFIG_UPDATE_ERROR', 'Erro ao salvar configuração fiscal.', correlationId);
    }
  });

  // 3. Emissão automática e entrada automática: texto da ciência e liga/desliga
  const automationKind = (raw: unknown): AutomationKind => (raw === 'inbound' ? 'inbound' : 'issue');

  app.post('/api/stores/:storeId/fiscal/automation/:kind/term', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      await requireStoreRole(req, storeId, ROLES_WITH.ownStore);
      const fiscal = await loadFiscalContext(adminDb, storeId);
      // O que impede de ligar aparece antes da leitura, e não depois do nome digitado.
      fiscal.gateway.assertReady();
      const triggers = readTriggers((req.body as { triggers?: unknown } | undefined)?.triggers);
      res.status(200).json({ ok: true, term: buildAutomationTerm(fiscal, automationKind(req.params.kind), triggers), correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_TERM_ERROR', 'Erro ao abrir o texto da ciência.', correlationId);
    }
  });

  app.put('/api/stores/:storeId/fiscal/automation/:kind', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      // O gerente só desliga: ligar pede a ciência do dono, conferida em `setAutomation`.
      const caller = await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
      const body = (req.body || {}) as Record<string, unknown>;
      const kind = automationKind(req.params.kind);
      await setAutomation(adminDb, {
        storeId,
        kind,
        enabled: body.enabled === true,
        triggers: body.triggers,
        termHash: typeof body.termHash === 'string' ? body.termHash : '',
        confirmations: body.confirmations,
        declaredName: typeof body.declaredName === 'string' ? body.declaredName : '',
        actor: await readSigningActor(req, caller, correlationId),
      });
      // As notas que já esperavam pela ciência entram na próxima passagem.
      if (kind === 'inbound' && body.enabled === true && !storeId.startsWith('demo_')) await scheduleCapture(storeId);
      res.status(200).json({ ok: true, config: await fiscalService.getSanitizedConfig(storeId), correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_AUTOMATION_ERROR', 'Erro ao mudar a emissão automática.', correlationId);
    }
  });

  // 3b. Pendências: notas que deviam ter saído e ainda não saíram
  app.get('/api/stores/:storeId/fiscal/jobs', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      await requireStoreRole(req, storeId, ROLES_WITH.sell);
      res.status(200).json({ ok: true, jobs: await listFiscalJobs(adminDb, storeId), correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_JOBS_ERROR', 'Erro ao listar as pendências de nota.', correlationId);
    }
  });

  // Resumo para o aviso no topo do sistema. As telas consultam de tempos em tempos, e a consulta já move a fila.
  app.get('/api/stores/:storeId/fiscal/alerts', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      await requireStoreRole(req, storeId, ROLES_WITH.sell);
      const [jobs, config] = await Promise.all([listFiscalJobs(adminDb, storeId), fiscalService.getSanitizedConfig(storeId)]);
      if (jobs.some((j) => j.status === 'waiting')) {
        void runDueFiscalJobs(correlationId, { storeId }).catch((err: unknown) =>
          logStructured('warn', 'fiscal.alerts.run_failed', correlationId, { storeId, message: err instanceof Error ? err.message : 'erro' }),
        );
      }
      const needsAction = jobs.filter((j) => j.status === 'needs_action').length;
      const alerts: FiscalAlerts = {
        needsAction,
        waiting: jobs.length - needsAction,
        automationSuspended: config.automation.issue.suspendedReason,
        emissionPaused: config.emissionPaused,
      };
      res.status(200).json({ ok: true, alerts, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_ALERTS_ERROR', 'Erro ao conferir as pendências de nota.', correlationId);
    }
  });

  app.post('/api/stores/:storeId/fiscal/jobs/run', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded, access } = await requireStoreRole(req, storeId, ROLES_WITH.sell);
      const canManageNotes = can(access.effectiveRole, 'manageNotes');
      const body = (req.body || {}) as { jobId?: unknown; confirmedScope?: unknown };
      const jobId = String(body.jobId || '');
      if (!jobId) {
        res.status(200).json({
          ok: true,
          ...(await retryStoreJobs(storeId, correlationId, decoded.uid, { onlySaleIssues: !canManageNotes })),
          correlationId,
        });
        return;
      }
      if (jobId.includes('/')) throw new FiscalError(404, 'FISCAL_JOB_NOT_FOUND', 'Esta pendência já foi resolvida.');
      const jobSnap = await adminDb.doc(`fiscalJobs/${jobId}`).get();
      const job = jobSnap.data() as FiscalJob | undefined;
      if (!jobSnap.exists || job?.storeId !== storeId) {
        throw new FiscalError(404, 'FISCAL_JOB_NOT_FOUND', 'Esta pendência já foi resolvida.');
      }
      if (!canManageNotes) {
        if (job.kind !== 'issue') {
          throw new FiscalError(403, 'FISCAL_SALE_REQUIRED', 'O caixa emite só a nota de uma venda registrada. Peça ao gerente a nota avulsa, de devolução ou o cancelamento.');
        }
        await assertCanIssue(access.effectiveRole, storeId, job.orderId, Boolean(job.request?.isReturn));
      }
      const result = await runFiscalJob(jobId, correlationId, {
        isForced: true,
        actorUid: decoded.uid,
        confirmedScope: String(body.confirmedScope || ''),
      });
      res.status(200).json({ ok: true, result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_JOBS_RUN_ERROR', 'Erro ao tentar emitir a nota pendente.', correlationId);
    }
  });

  app.delete('/api/stores/:storeId/fiscal/jobs/:jobId', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded } = await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
      const job = await dismissFiscalJob(storeId, String(req.params.jobId || ''));
      await fiscalService.writeAudit(storeId, decoded.uid, {
        action: 'fiscal.job.dismiss',
        entityType: 'fiscalJob',
        entityId: job.orderId,
        summary: `Pendência de nota dispensada: venda ${job.orderNumber || job.orderId}. Motivo que estava na lista: ${job.lastError || 'nenhum'}`,
      });
      res.status(200).json({ ok: true, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_JOB_DISMISS_ERROR', 'Erro ao dispensar a pendência.', correlationId);
    }
  });

  // Para um agendador externo: faz o que o relógio do servidor faz, mesmo com todas as telas fechadas.
  app.post('/api/internal/fiscal/tick', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    if (!isTickAuthorized(req.headers.authorization)) {
      res.status(401).json({ error: 'UNAUTHORIZED', correlationId });
      return;
    }
    try {
      const [queue, inbound] = await Promise.all([
        runDueFiscalJobs(correlationId, { limit: 10 }),
        runDueInboundCaptures(correlationId),
        runBillingClock(correlationId),
        runOrderExpiryClock(correlationId),
      ]);
      res.status(200).json({ ok: true, ...queue, captured: inbound.captured, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_TICK_ERROR', 'Erro ao processar a fila de notas.', correlationId);
    }
  });

  // 4. POST /api/stores/:storeId/fiscal/certificate — upload certificado A1 (.pfx) + senha
  app.post('/api/stores/:storeId/fiscal/certificate', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      // O contrato (server/contractTermText.ts) diz que o gerente também envia o certificado.
      const { decoded } = await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
      const body = (req.body || {}) as { pfxBase64?: string; password?: string };
      const certificate = await fiscalService.uploadCertificate({
        storeId,
        pfxBase64: String(body.pfxBase64 || ''),
        password: String(body.password || ''),
        actorUid: decoded.uid,
        correlationId,
      });
      res.status(200).json({ ok: true, certificate, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_CERTIFICATE_ERROR', 'Erro ao enviar certificado digital A1.', correlationId);
    }
  });

  // 4b. DELETE — remove o certificado do sistema
  app.delete('/api/stores/:storeId/fiscal/certificate', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded } = await requireStoreRole(req, storeId, ROLES_WITH.ownStore);
      await fiscalService.removeCertificate(storeId, decoded.uid);
      res.status(200).json({ ok: true, config: await fiscalService.getSanitizedConfig(storeId), correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_CERTIFICATE_ERROR', 'Erro ao remover o certificado digital A1.', correlationId);
    }
  });

  // 5. POST /api/stores/:storeId/fiscal/test-connection — pergunta à SEFAZ se o serviço está no ar
  app.post('/api/stores/:storeId/fiscal/test-connection', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
      const status = await fiscalService.testConnection(storeId, correlationId);
      res.status(200).json({ ...status, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_TEST_ERROR', 'Erro ao testar a conexão com a SEFAZ.', correlationId);
    }
  });

  // 6. POST /api/stores/:storeId/fiscal/nfce/emit — emite NFC-e (Modelo 65)
  app.post('/api/stores/:storeId/fiscal/nfce/emit', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded, access } = await requireStoreRole(req, storeId, ROLES_WITH.sell);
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
        customerAddress?: FiscalRecipientAddress;
        isDelivery?: boolean;
        confirmResend?: boolean;
        items?: FiscalEmissionItem[];
      };
      await assertCanIssue(access.effectiveRole, storeId, body.orderOrSaleId || body.clientTransactionId);
      const amounts = resolveEmissionAmounts(access.effectiveRole, body as Record<string, unknown>);

      const document = await fiscalService.emitDocument({
        storeId,
        organizationId: access.store.organizationId || `org_${storeId}`,
        model: '65',
        orderOrSaleId: String(body.orderOrSaleId || body.clientTransactionId || `pdv_${Date.now()}`),
        clientTransactionId: body.clientTransactionId ? String(body.clientTransactionId) : undefined,
        customerName: String(body.customerName || 'CONSUMIDOR FINAL'),
        customerDocument: body.customerDocument ? String(body.customerDocument) : '',
        customerUf: body.customerUf ? String(body.customerUf) : undefined,
        customerAddress: pickRecipientAddress(body.customerAddress),
        isDelivery: body.isDelivery === true,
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
      const { decoded, access } = await requireStoreRole(req, storeId, ROLES_WITH.sell);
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
        isDelivery?: boolean;
        confirmResend?: boolean;
        items?: FiscalEmissionItem[];
      };
      await assertCanIssue(access.effectiveRole, storeId, body.orderOrSaleId || body.clientTransactionId, Boolean(body.isReturn || body.referenceAccessKey));
      const amounts = resolveEmissionAmounts(access.effectiveRole, body as Record<string, unknown>);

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
        operationNature: body.operationNature && can(access.effectiveRole, 'manageNotes') ? String(body.operationNature) : undefined,
        isReturn: Boolean(body.isReturn),
        referenceAccessKey: body.referenceAccessKey ? String(body.referenceAccessKey) : undefined,
        customerAddress: pickRecipientAddress(body.customerAddress),
        isDelivery: body.isDelivery === true,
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
      await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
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
      await requireStoreRole(req, storeId, ROLES_WITH.sell);
      const q = req.query;
      const result = await fiscalService.listDocuments(
        storeId,
        {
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
      await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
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
      await requireStoreRole(req, storeId, ROLES_WITH.sell);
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
      await requireStoreRole(req, storeId, ROLES_WITH.receiveNotes);
      const result = await fiscalService.searchInboundDfe(storeId, correlationId);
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
      const { decoded } = await requireStoreRole(req, storeId, ROLES_WITH.receiveNotes);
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

  // 11b. POST /api/stores/:storeId/fiscal/inbound/auto-integrate — lança no estoque as compras que não deixam dúvida
  app.post('/api/stores/:storeId/fiscal/inbound/auto-integrate', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded, access } = await requireStoreRole(req, storeId, ROLES_WITH.receiveNotes);
      const result = await fiscalService.autoIntegrateInboundNfe({ storeId, actorUid: decoded.uid, actorName: access.displayName, correlationId });
      if (result.integratedNotesCount > 0) ctx.invalidatePublicCatalogCache(storeId);
      res.status(200).json({ ok: true, ...result, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_AUTO_INTEGRATE_ERROR', 'Erro ao lançar no estoque as notas contra o CNPJ da loja.', correlationId);
    }
  });

  // 12. GET /api/stores/:storeId/fiscal/documents/:idOrKey/xml — proxy autenticado XML
  app.get('/api/stores/:storeId/fiscal/documents/:idOrKey/xml', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const idOrKey = String(req.params.idOrKey || '').trim();
      await requireStoreRole(req, storeId, ROLES_WITH.sell);
      const file = await fiscalService.downloadXml(storeId, idOrKey);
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
      await requireStoreRole(req, storeId, ROLES_WITH.sell);
      const file = await fiscalService.downloadPdf(storeId, idOrKey);
      res.setHeader('Content-Type', file.contentType);
      res.setHeader('Content-Disposition', `inline; filename="${file.filename}"`);
      res.status(200).send(file.buffer);
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_PDF_ERROR', 'Erro ao gerar DANFE PDF.', correlationId);
    }
  });

  // 13b. POST /api/stores/:storeId/fiscal/documents/:idOrKey/legacy — encerra a nota que o serviço antigo não respondeu
  app.post('/api/stores/:storeId/fiscal/documents/:idOrKey/legacy', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded } = await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
      const body = (req.body || {}) as { accessKey?: string; notIssued?: boolean };
      const document = await fiscalService.settleLegacyNote({
        storeId,
        idOrKey: String(req.params.idOrKey || '').trim(),
        accessKey: String(body.accessKey || ''),
        isNotIssued: body.notIssued === true,
        actorUid: decoded.uid,
        correlationId,
      });
      res.status(200).json({ ok: true, document, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_LEGACY_ERROR', 'Erro ao encerrar a nota do serviço antigo.', correlationId);
    }
  });

  // 14. POST /api/stores/:storeId/fiscal/documents/:idOrKey/cancel — cancelamento (>= 15 chars)
  app.post('/api/stores/:storeId/fiscal/documents/:idOrKey/cancel', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const idOrKey = String(req.params.idOrKey || '').trim();
      const { decoded } = await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
      const body = (req.body || {}) as { reason?: string; justification?: string };
      const result = await fiscalService.cancelDocument({
        storeId,
        idOrKey,
        reason: String(body.reason || body.justification || ''),
        actorUid: decoded.uid,
        correlationId,
      });
      res.status(200).json({ ok: true, ...result, correlationId });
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
      const { decoded } = await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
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
      const { decoded, access } = await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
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
      await requireStoreRole(req, storeId, STAFF_ROLES);
      const status = await fiscalService.testConnection(storeId, correlationId);
      res.status(200).json({ ...status, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_SEFAZ_STATUS_ERROR', 'Erro ao consultar status da SEFAZ.', correlationId);
    }
  });

  // 18. Notas de serviço (NFS-e): regras do município, emissão, consulta, cancelamento e arquivos
  const SERVICES = '/api/stores/:storeId/fiscal/services';

  app.get(`${SERVICES}/city`, async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
      res.status(200).json({ ok: true, rules: await getCityServiceRules(adminDb, storeId), correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_NFSE_CITY_ERROR', 'Erro ao consultar as regras do município.', correlationId);
    }
  });

  app.get(SERVICES, async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
      res.status(200).json({ ok: true, invoices: await listServiceInvoices(adminDb, storeId), correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_NFSE_LIST_ERROR', 'Erro ao listar as notas de serviço.', correlationId);
    }
  });

  app.post(SERVICES, async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded, access } = await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
      const body = (req.body || {}) as Record<string, unknown>;
      const text = (field: string) => (typeof body[field] === 'string' ? String(body[field]).trim() : '');
      const requestId = text('requestId');
      if (!ctx.validIdempotencyRe.test(requestId)) throw new FiscalError(400, 'INVALID_IDEMPOTENCY_KEY', 'Identificação do envio inválida.');
      // Repetir um envio que já virou nota não gasta outra da cota do mês.
      await assertStoreEntitlement(storeId, 'fiscal', { checkQuota: !(await hasServiceInvoice(adminDb, storeId, requestId)) });
      const invoice = await issueServiceInvoice(adminDb, {
        storeId,
        requestId,
        serviceKey: text('serviceKey'),
        description: text('description'),
        totalBrl: Number(body.totalBrl),
        customerName: text('customerName'),
        customerDocument: text('customerDocument'),
        customerEmail: text('customerEmail').slice(0, 80),
      });
      await recordServiceInvoice(storeId, decoded.uid, access.store.organizationId, invoice, 'fiscal.nfse.emit');
      res.status(200).json({ ok: true, invoice, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_NFSE_ISSUE_ERROR', 'Erro ao emitir a nota de serviço.', correlationId);
    }
  });

  app.post(`${SERVICES}/:id/check`, async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded, access } = await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
      const invoice = await checkServiceInvoice(adminDb, storeId, readId(req.params.id));
      await recordServiceInvoice(storeId, decoded.uid, access.store.organizationId, invoice, 'fiscal.nfse.check');
      res.status(200).json({ ok: true, invoice, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_NFSE_CHECK_ERROR', 'Erro ao consultar a nota de serviço.', correlationId);
    }
  });

  app.post(`${SERVICES}/:id/cancel`, async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded, access } = await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
      const body = (req.body || {}) as { reasonCode?: unknown; reason?: unknown };
      const invoice = await cancelServiceInvoice(adminDb, {
        storeId,
        id: readId(req.params.id),
        reasonCode: Number(body.reasonCode),
        reason: String(body.reason || ''),
      });
      await recordServiceInvoice(storeId, decoded.uid, access.store.organizationId, invoice, 'fiscal.nfse.cancel');
      res.status(200).json({ ok: true, invoice, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_NFSE_CANCEL_ERROR', 'Erro ao cancelar a nota de serviço.', correlationId);
    }
  });

  app.get(`${SERVICES}/:id/:kind(xml|pdf)`, async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
      const file = await downloadServiceInvoice(adminDb, storeId, readId(req.params.id), req.params.kind === 'pdf' ? 'pdf' : 'xml');
      res.setHeader('Content-Type', file.contentType);
      res.setHeader('Content-Disposition', `inline; filename="${file.filename}"`);
      res.status(200).send(file.buffer);
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_NFSE_FILE_ERROR', 'Erro ao baixar a nota de serviço.', correlationId);
    }
  });

  function readId(raw: string): string {
    if (!ctx.validIdRe.test(raw)) throw new FiscalError(400, 'INVALID_ID', 'Identificação da nota inválida.');
    return raw;
  }

  async function recordServiceInvoice(storeId: string, uid: string, organizationId: string | undefined, invoice: ServiceInvoice, action: string) {
    await fiscalService.writeAudit(storeId, uid, {
      action,
      entityType: 'serviceInvoice',
      entityId: invoice.id,
      summary: serviceInvoiceSummary(invoice),
    });
    if (invoice.status === 'authorized') {
      await fiscalService.countInQuota(organizationId || `org_${storeId}`, { ...invoice, id: `nfse_${invoice.id}` });
    }
  }

  // Nota de um pedido, pela tela de Pedidos.
  app.post('/api/fiscal/issue', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const storeId = String(body.storeId || '').trim();
      const { decoded, access } = await requireStoreRole(req, storeId, ROLES_WITH.sell);
      await assertCanIssue(access.effectiveRole, storeId, body.orderOrSaleId || body.clientTransactionId, Boolean(body.isReturn || body.referenceAccessKey));
      const amounts = resolveEmissionAmounts(access.effectiveRole, body as Record<string, unknown>);
      const orderOrSaleId = String(body.orderOrSaleId || body.clientTransactionId || `manual_${Date.now()}`);
      const doc = await fiscalService.emitDocument({
        storeId,
        organizationId: access.store.organizationId || `org_${storeId}`,
        model: body.model === '55' || body.model === '65' ? body.model : await resolveOrderModel(storeId, orderOrSaleId),
        orderOrSaleId,
        clientTransactionId: typeof body.clientTransactionId === 'string' ? body.clientTransactionId : undefined,
        customerName: String(body.customerName || 'CONSUMIDOR FINAL'),
        customerDocument: typeof body.customerDocument === 'string' ? body.customerDocument : '',
        customerUf: typeof body.customerUf === 'string' ? body.customerUf : undefined,
        customerAddress: readDeliveryAddress(body.customerAddress) || undefined,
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

  // === Endereços antigos, ainda usados por telas abertas em versões anteriores ===
  app.post('/api/fiscal/cancel', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const body = (req.body || {}) as { storeId?: string; fiscalDocId?: string; reason?: string };
      const storeId = String(body.storeId || '').trim();
      const { decoded } = await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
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
      const { decoded } = await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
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
      const { decoded, access } = await requireStoreRole(req, storeId, ROLES_WITH.manageNotes);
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
