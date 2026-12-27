/** Avisos de notas contra o CNPJ da loja: janela do sistema e notificações no aparelho. */
import type { Express, Response } from 'express';
import { adminDb, verifyBearerToken } from '../firebaseAdmin.ts';
import { loadFiscalContext } from '../fiscalContext.ts';
import { FiscalError } from '../fiscalErrors.ts';
import { assertStoreEntitlement, fiscalService } from '../fiscalProvider.ts';
import { captureWhenDue } from '../inboundCapture.ts';
import { confirmInboundNotices, loadInboundNotices } from '../inboundNotices.ts';
import { logStructured, newCorrelationId } from '../logger.ts';
import { forgetPushDevice, getPushStatus, INBOUND_ROLES, removePushDevice, savePushDevice, sendStorePush } from '../pushNotifications.ts';
import type { RequestWithCorrelation, RouteContext } from './routeContext.ts';

export function registerPushRoutes(app: Express, ctx: RouteContext): void {
  async function requireBuyer(req: RequestWithCorrelation) {
    const storeId = String(req.params.storeId || '').trim();
    if (!ctx.validIdRe.test(storeId)) throw new FiscalError(400, 'INVALID_STORE', 'ID de loja inválido.');
    const decoded = await verifyBearerToken(req.headers.authorization);
    const access = await ctx.resolveCallerAccess(decoded.uid, decoded.email, decoded.email_verified, storeId);
    if (!(INBOUND_ROLES as readonly string[]).includes(access.effectiveRole)) {
      throw new FiscalError(403, 'FORBIDDEN', 'Sem permissão para ver as notas de compra desta loja.');
    }
    await assertStoreEntitlement(storeId, 'fiscal');
    return { storeId, uid: decoded.uid, name: access.displayName };
  }

  type Handler = (caller: Awaited<ReturnType<typeof requireBuyer>>, req: RequestWithCorrelation, correlationId: string) => Promise<Record<string, unknown>>;
  const route = (method: 'get' | 'post' | 'delete', path: string, handler: Handler) =>
    app[method](`/api/stores/:storeId${path}`, async (req: RequestWithCorrelation, res: Response) => {
      const correlationId = req.correlationId || newCorrelationId();
      try {
        res.status(200).json({ ok: true, ...(await handler(await requireBuyer(req), req, correlationId)), correlationId });
      } catch (err) {
        ctx.sendErrorResponse(res, err, 'INBOUND_NOTICE_ERROR', 'Não foi possível consultar os avisos de notas.', correlationId);
      }
    });

  // Sair da conta não depende do plano nem do cargo: a pessoa pode ter perdido o acesso depois de ligar os avisos.
  app.delete('/api/push/device', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const { uid } = await verifyBearerToken(req.headers.authorization);
      await forgetPushDevice(uid, String((req.body as { endpoint?: unknown } | undefined)?.endpoint || ''));
      res.status(200).json({ ok: true, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'PUSH_FORGET_ERROR', 'Não foi possível desligar as notificações deste aparelho.', correlationId);
    }
  });

  // As telas consultam de tempos em tempos, e a consulta também faz a busca que estiver vencida.
  route('get', '/fiscal/inbound/notices', async ({ storeId }, _req, correlationId) => {
    const fiscal = await loadFiscalContext(adminDb, storeId);
    void captureWhenDue(fiscal, correlationId).catch((err: unknown) =>
      logStructured('warn', 'fiscal.inbound.capture_failed', correlationId, { storeId, message: err instanceof Error ? err.message : 'erro' }),
    );
    return { notices: await loadInboundNotices(fiscal) };
  });

  route('post', '/fiscal/inbound/notices/confirm', async ({ storeId, uid, name }, req) => {
    const body = (req.body || {}) as { ids?: unknown; kind?: unknown };
    const raw = body.ids;
    const kind = body.kind === 'review' ? 'review' : 'acknowledged';
    const ids = Array.isArray(raw) ? raw.map(String).filter((id) => ctx.validIdRe.test(id)).slice(0, 200) : [];
    const confirmed = await confirmInboundNotices(storeId, kind, ids, { uid, name });
    if (confirmed > 0) {
      await fiscalService.writeAudit(storeId, uid, {
        action: 'fiscal.inbound.notice_read',
        entityType: 'fiscalInbound',
        entityId: ids[0],
        summary: `${name} leu o aviso de ${confirmed} ${kind === 'review' ? 'nota(s) que não entraram no estoque' : 'ciência(s) registrada(s) pelo sistema'}.`,
      });
    }
    return { confirmed };
  });

  route('get', '/push', async ({ storeId, uid }, req) => ({ ...(await getPushStatus(storeId, uid, String(req.query.device || ''))) }));

  route('post', '/push', async ({ storeId, uid }, req) => {
    await savePushDevice(storeId, uid, (req.body as { subscription?: unknown } | undefined)?.subscription);
    return {};
  });

  route('delete', '/push', async ({ storeId, uid }, req) => {
    await removePushDevice(storeId, uid, String((req.body as { endpoint?: unknown } | undefined)?.endpoint || ''));
    return {};
  });

  route('post', '/push/test', async ({ storeId, uid }, _req, correlationId) => ({
    ...(await sendStorePush(
      storeId,
      { title: 'Avisos ligados', body: 'É assim que uma nota nova contra o seu CNPJ vai aparecer.', tag: 'inbound-test' },
      correlationId,
      uid,
    )),
  }));
}
