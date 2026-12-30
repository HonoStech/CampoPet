/** Fiado em aberto, para quem dá a baixa no balcão. O nome sai mascarado daqui: a procura acontece no servidor. */
import type { Express, Response } from 'express';
import { maskName } from '../../src/lib/masking.ts';
import { ROLES_WITH } from '../../src/lib/permissions.ts';
import { digitsOf } from '../../src/lib/itemTaxes.ts';
import { textFilter } from '../../src/lib/utils.ts';
import type { Customer, FinancialEntry, OpenCredit } from '../../src/types/domain.ts';
import { adminDb } from '../firebaseAdmin.ts';
import { newCorrelationId } from '../logger.ts';
import type { RequestWithCorrelation, RouteContext } from './routeContext.ts';
import { requireStoreAccess } from './storeAccess.ts';

const PAGE = 50;

export function registerCreditRoutes(app: Express, ctx: RouteContext): void {
  app.get('/api/stores/:storeId/open-credit', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const storeId = String(req.params.storeId || '').trim();
      await requireStoreAccess(ctx, req, storeId, ROLES_WITH.settleCredit, 'Sem permissão para ver o fiado desta loja.');
      const query = String(req.query.q || '').trim().slice(0, 80);
      const snap = await adminDb
        .collection(`stores/${storeId}/financialEntries`)
        .where('type', '==', 'crediario')
        .where('status', 'in', ['pendente', 'atrasado'])
        .get();
      const entries = snap.docs
        .map((doc) => ({ ...(doc.data() as Omit<FinancialEntry, 'id'>), id: doc.id }))
        .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
      const matching = query ? entries.filter(await matcher(storeId, query, entries)) : entries;
      const open: OpenCredit[] = matching.slice(0, PAGE).map(({ id, counterpartyName, description, amountBrl, dueDate }) => ({
        id,
        customerName: maskName(counterpartyName),
        description,
        amountBrl,
        dueDate,
      }));
      res.status(200).json({ ok: true, entries: open, total: matching.length, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'OPEN_CREDIT_ERROR', 'Não foi possível carregar o fiado.', correlationId);
    }
  });
}

/** Procura pelo nome escrito na conta ou pelo CPF e telefone do cadastro. */
async function matcher(storeId: string, query: string, entries: FinancialEntry[]): Promise<(entry: FinancialEntry) => boolean> {
  const digits = digitsOf(query);
  if (digits.length < 4) {
    const matches = textFilter(query);
    return (entry) => matches(entry.counterpartyName, entry.description);
  }
  const ids = [...new Set(entries.flatMap((entry) => (entry.customerId ? [entry.customerId] : [])))];
  const customers = ids.length ? await adminDb.getAll(...ids.map((id) => adminDb.doc(`stores/${storeId}/customers/${id}`))) : [];
  const found = new Set(
    customers
      .filter((snap) => {
        const customer = snap.data() as Customer | undefined;
        return digitsOf(customer?.document).includes(digits) || digitsOf(customer?.whatsapp).includes(digits);
      })
      .map((snap) => snap.id),
  );
  return (entry) => found.has(entry.customerId || '') || digitsOf(entry.description).includes(digits);
}
