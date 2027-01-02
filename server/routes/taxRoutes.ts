/** Tabela de impostos da loja: situação, prévia, confirmação e ajuste por produto ou por NCM. */
import { ROLES_WITH } from '../../src/lib/permissions.ts';
import type { Express, Response } from 'express';
import type { TaxChoiceScope, UserRole } from '../../src/types/domain.ts';
import { assertEntitlementForStore } from '../entitlementGuard.ts';
import { adminDb } from '../firebaseAdmin.ts';
import { FiscalError } from '../fiscalErrors.ts';
import { assertStoreEntitlement, fiscalService } from '../fiscalProvider.ts';
import { resumeTaxJobs } from '../fiscalQueue.ts';
import { newCorrelationId } from '../logger.ts';
import { confirmTaxSetup, previewTaxSetup, readTaxAudit, readTaxSetupStatus, setProductTaxes } from '../taxSetup.ts';
import type { RequestWithCorrelation, RouteContext } from './routeContext.ts';
import { readSigningActor, requireStoreAccess } from './storeAccess.ts';

const SCOPES: readonly TaxChoiceScope[] = ['produto', 'ncm', 'digitado'];

export function registerTaxRoutes(app: Express, ctx: RouteContext): void {
  const base = '/api/stores/:storeId/fiscal';
  async function openRequest(req: RequestWithCorrelation, roles: readonly UserRole[]) {
    const storeId = String(req.params.storeId || '').trim();
    const caller = await requireStoreAccess(ctx, req, storeId, roles, 'Sem permissão para mexer nos impostos desta loja.');
    await assertStoreEntitlement(storeId, 'fiscal');
    return { storeId, caller, body: (req.body || {}) as Record<string, unknown> };
  }

  app.get(`${base}/tax-setup`, async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const { storeId } = await openRequest(req, ROLES_WITH.editCatalog);
      res.status(200).json({ ok: true, status: await readTaxSetupStatus(adminDb, storeId), correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_TAX_SETUP_ERROR', 'Não foi possível abrir os impostos da loja.', correlationId);
    }
  });

  app.post(`${base}/tax-setup/preview`, async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const { storeId, body } = await openRequest(req, ROLES_WITH.ownStore);
      const preview = await previewTaxSetup(adminDb, storeId, { draft: body.draft, includeExisting: body.includeExisting === true });
      res.status(200).json({ ok: true, preview, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_TAX_SETUP_ERROR', 'Não foi possível preparar a prévia dos impostos.', correlationId);
    }
  });

  app.put(`${base}/tax-setup`, async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const { storeId, body, caller } = await openRequest(req, ROLES_WITH.ownStore);
      const { joinedCount } = await confirmTaxSetup(adminDb, {
        storeId,
        draft: body.draft,
        includeExisting: body.includeExisting === true,
        termHash: typeof body.termHash === 'string' ? body.termHash : '',
        confirmations: body.confirmations,
        declaredName: typeof body.declaredName === 'string' ? body.declaredName : '',
        actor: await readSigningActor(req, caller, correlationId),
      });
      const resumedCount = await resumeTaxJobs(storeId);
      res.status(200).json({ ok: true, joinedCount, resumedCount, config: await fiscalService.getSanitizedConfig(storeId), correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_TAX_SETUP_ERROR', 'Não foi possível salvar a tabela de impostos.', correlationId);
    }
  });

  app.put(`${base}/products/:productId/taxes`, async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const { storeId, body, caller } = await openRequest(req, ROLES_WITH.editCatalog);
      const productId = String(req.params.productId || '').trim();
      const scope = SCOPES.find((s) => s === body.scope);
      if (!ctx.validIdRe.test(productId) || !scope) {
        throw new FiscalError(400, 'FISCAL_TAX_CHOICE_INVALID', 'Diga qual produto muda e se a mudança vale só para ele ou para o NCM.');
      }
      await setProductTaxes(adminDb, {
        storeId,
        productId,
        scope,
        choice: body.choice,
        ncm: typeof body.ncm === 'string' ? body.ncm : undefined,
        actor: await readSigningActor(req, caller, correlationId),
      });
      await resumeTaxJobs(storeId);
      res.status(200).json({ ok: true, config: await fiscalService.getSanitizedConfig(storeId), correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'FISCAL_TAX_CHOICE_ERROR', 'Não foi possível salvar os impostos do produto.', correlationId);
    }
  });

  app.get('/api/pro/tax-audit', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.query.storeId || '').trim();
      const { access } = await requireStoreAccess(ctx, req, storeId, ROLES_WITH.editCatalog, 'Só o proprietário e o gerente conferem os impostos do catálogo.');
      await assertEntitlementForStore(storeId, { feature: 'tax_audit_intelligence' }, access.store);
      res.status(200).json({ ok: true, ...(await readTaxAudit(adminDb, storeId)), correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'TAX_AUDIT_ERROR', 'Não foi possível gerar o alerta fiscal do catálogo.', correlationId);
    }
  });
}
