/** Compras no estoque: a prévia com as perguntas, o lançamento da nota que chegou da SEFAZ ou do arquivo do fornecedor e os avisos do painel. */
import type { Express, Response } from 'express';
import { adminDb } from '../firebaseAdmin.ts';
import { fiscalConfigForRole, loadFiscalContext } from '../fiscalContext.ts';
import { FiscalError } from '../fiscalErrors.ts';
import { assertStoreEntitlement, fiscalService } from '../fiscalProvider.ts';
import { confirmPurchase, openPurchase, previewPurchase, readAnswers } from '../inboundEntry.ts';
import { newCorrelationId } from '../logger.ts';
import { INBOUND_ROLES } from '../pushNotifications.ts';
import { listStoreNotifications, markAllStoreNotificationsRead, markStoreNotificationRead } from '../storeNotifications.ts';
import type { RequestWithCorrelation, RouteContext } from './routeContext.ts';
import { requireStoreAccess } from './storeAccess.ts';

export function registerPurchaseRoutes(app: Express, ctx: RouteContext): void {
  async function openRequest(req: RequestWithCorrelation) {
    const storeId = String(req.params.storeId || '').trim();
    const denied = 'Sem permissão para lançar compras no estoque desta loja.';
    const { decoded, access } = await requireStoreAccess(ctx, req, storeId, INBOUND_ROLES, denied);
    const body = (req.body || {}) as Record<string, unknown>;
    const source = { accessKey: String(body.accessKey || ''), xml: String(body.xml || '') };
    // Importar o arquivo do fornecedor não depende do módulo fiscal; lançar a nota que veio da SEFAZ, sim.
    if (!source.xml) await assertStoreEntitlement(storeId, 'fiscal');
    const fiscal = await loadFiscalContext(adminDb, storeId);
    return { storeId, body, fiscal, note: await openPurchase(fiscal, source), actor: { uid: decoded.uid, name: access.displayName } };
  }

  app.post('/api/stores/:storeId/stock/purchases/preview', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const { fiscal, note } = await openRequest(req);
      res.status(200).json({ ok: true, purchase: await previewPurchase(fiscal, note), correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'PURCHASE_PREVIEW_ERROR', 'Não foi possível abrir a nota.', correlationId);
    }
  });

  app.post('/api/stores/:storeId/stock/purchases', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const { storeId, body, fiscal, note, actor } = await openRequest(req);
      const choice = { answers: readAnswers(body.answers, note.parsed.items.length), isConfirmed: body.confirmed === true };
      const entry = await confirmPurchase(fiscal, note, actor, choice);
      ctx.invalidatePublicCatalogCache(storeId);
      await fiscalService.writeAudit(storeId, actor.uid, {
        action: 'stock.purchase_entered',
        entityType: 'fiscalInbound',
        entityId: note.accessKey,
        summary: `${actor.name} lançou no estoque a NF-e ${note.parsed.nfeNumber} de ${note.parsed.supplierName}: ${entry.itemsCount} item(ns).`,
      });
      res.status(201).json({ ok: true, ...entry, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'PURCHASE_ENTRY_ERROR', 'Não foi possível lançar a compra no estoque.', correlationId);
    }
  });

  const openNotifications = (req: RequestWithCorrelation, storeId: string) =>
    requireStoreAccess(ctx, req, storeId, INBOUND_ROLES, 'Sem permissão para ver as entradas de compra desta loja.');

  app.get('/api/stores/:storeId/notifications', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { access } = await openNotifications(req, storeId);
      const [listed, config] = await Promise.all([listStoreNotifications(storeId, Number(req.query.limit)), fiscalService.getSanitizedConfig(storeId)]);
      res.status(200).json({ ok: true, ...listed, automation: fiscalConfigForRole(config, access.effectiveRole).automation.inbound, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'NOTIFICATIONS_ERROR', 'Não foi possível ler os avisos da loja.', correlationId);
    }
  });

  app.post('/api/stores/:storeId/notifications/read-all', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const { decoded } = await openNotifications(req, storeId);
      res.status(200).json({ ok: true, updatedCount: await markAllStoreNotificationsRead(storeId, decoded.uid), correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'NOTIFICATIONS_ERROR', 'Não foi possível marcar os avisos como lidos.', correlationId);
    }
  });

  app.post('/api/stores/:storeId/notifications/:notificationId/read', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      const notificationId = String(req.params.notificationId || '');
      const { decoded } = await openNotifications(req, storeId);
      if (!ctx.validIdRe.test(notificationId)) throw new FiscalError(400, 'INVALID_NOTIFICATION', 'Aviso inválido.');
      await markStoreNotificationRead(storeId, notificationId, decoded.uid);
      res.status(200).json({ ok: true, notificationId, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'NOTIFICATIONS_ERROR', 'Não foi possível marcar o aviso como lido.', correlationId);
    }
  });
}
