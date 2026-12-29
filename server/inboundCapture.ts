/** Busca das notas emitidas contra o CNPJ da loja, de hora em hora, com todas as telas fechadas. */
import { EntitlementError } from './entitlementGuard.ts';
import { adminDb } from './firebaseAdmin.ts';
import { isInboundAutomatic, loadFiscalContext, type FiscalContext } from './fiscalContext.ts';
import { fiscalService } from './fiscalProvider.ts';
import { FiscalError } from './fiscalErrors.ts';
import { captureScheduleRef, describeOutage, reportCaptureProblem, scheduleCapture } from './inboundNotices.ts';
import { logStructured } from './logger.ts';
import { GovConnectionError } from './sefaz/transport.ts';

const MINUTE = 60_000;
/** Se o servidor cair no meio da busca, outra passagem a retoma depois deste prazo. */
const LEASE_MS = 10 * MINUTE;

/** Reserva a vez da loja: dois servidores não fazem a mesma busca. */
function claim(storeId: string): Promise<boolean> {
  return adminDb.runTransaction(async (tx) => {
    const ref = captureScheduleRef(storeId);
    const nextAtMs = Number((await tx.get(ref)).data()?.nextAtMs ?? Infinity);
    if (nextAtMs > Date.now()) return false;
    tx.update(ref, { nextAtMs: Date.now() + LEASE_MS });
    return true;
  });
}

async function captureStore(storeId: string, correlationId: string): Promise<boolean> {
  if (!(await claim(storeId))) return false;
  let ctx: FiscalContext | null = null;
  try {
    ctx = await loadFiscalContext(adminDb, storeId);
    // Loja suspensa não usa o módulo fiscal: a busca volta sozinha quando ela for reativada.
    if (ctx.isSuspended) {
      await scheduleCapture(storeId, Date.now() + 60 * MINUTE);
      return false;
    }
    // Com a ciência do proprietário, a nota também entra no estoque quando o XML completo chega.
    if (isInboundAutomatic(ctx)) {
      await fiscalService.autoIntegrateInboundNfe({ storeId, actorUid: 'system', correlationId });
    } else {
      await fiscalService.searchInboundDfe(storeId, undefined, correlationId);
    }
    return true;
  } catch (err) {
    // SEFAZ fora do ar volta logo. Certificado vencido ou plano sem o módulo fiscal dependem da loja.
    const isOffline = err instanceof GovConnectionError;
    const nextAtMs = Date.now() + (isOffline ? 15 : 6 * 60) * MINUTE;
    let problem = '';
    if (err instanceof EntitlementError) problem = `O módulo fiscal não está ativo no plano da loja. ${err.message}`;
    else if (isOffline) problem = await describeOutage(storeId);
    else if (err instanceof FiscalError) problem = err.message;
    if (ctx && problem) await reportCaptureProblem(ctx, nextAtMs, problem, correlationId);
    else await scheduleCapture(storeId, nextAtMs);
    logStructured('warn', 'fiscal.inbound.capture_failed', correlationId, { storeId, message: err instanceof Error ? err.message : 'erro' });
    return false;
  }
}

/** `isFull`: pode haver mais lojas com a busca vencida. */
export async function runDueInboundCaptures(correlationId: string, limit = 5): Promise<{ captured: number; isFull: boolean }> {
  const snap = await adminDb.collection('fiscalInboundSchedule').where('nextAtMs', '<=', Date.now()).orderBy('nextAtMs').limit(limit).get();
  const results = await Promise.all(snap.docs.map((d) => captureStore(d.id, correlationId)));
  return { captured: results.filter(Boolean).length, isFull: snap.size === limit };
}

/** Chamada pelas telas abertas: cobre a hospedagem que dorme e a loja que já tinha certificado antes da agenda existir. */
export async function captureWhenDue(ctx: FiscalContext, correlationId: string): Promise<void> {
  if (ctx.isDemo || !ctx.certificate) return;
  if (!(await captureScheduleRef(ctx.storeId).get()).exists) await scheduleCapture(ctx.storeId);
  await captureStore(ctx.storeId, correlationId);
}
