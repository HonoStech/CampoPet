/** Processa a fila de notas. Não há relógio próprio: roda dentro dos pedidos do app e do endereço `/api/internal/fiscal/tick`. */
import { FieldValue } from 'firebase-admin/firestore';
import type { FiscalDocument, StoreOrder } from '../src/types/domain.ts';
import { EntitlementError } from './entitlementGuard.ts';
import { adminDb } from './firebaseAdmin.ts';
import { isIssueAutomatic, loadFiscalContext } from './fiscalContext.ts';
import { FiscalError } from './fiscalErrors.ts';
import { MAX_ATTEMPTS, nextAttemptDelay, queueNoteToCancel, syncJobWithDocument, type FiscalJob } from './fiscalJobs.ts';
import { fiscalService } from './fiscalProvider.ts';
import { logStructured } from './logger.ts';
import { loadRecipientFiscalData } from './recipientAddress.ts';

/** Passado esse tempo, a nota parada no meio volta para a fila: o processo que a tinha caiu. */
const LEASE_MS = 3 * 60_000;

export interface FiscalJobResult {
  jobId: string;
  document: FiscalDocument | null;
  /** Por que a nota ainda não saiu; vazio quando saiu. */
  problem: string;
  needsAction: boolean;
}

const jobRef = (jobId: string) => adminDb.doc(`fiscalJobs/${jobId}`);

/** Uma nota só é processada por um pedido de cada vez, mesmo com vários servidores. */
function claimJob(jobId: string, isForced: boolean): Promise<FiscalJob | null> {
  return adminDb.runTransaction(async (tx) => {
    const job = (await tx.get(jobRef(jobId))).data() as FiscalJob | undefined;
    if (!job || job.kind !== 'issue' || !job.request) return null;
    const isDue = Number(job.nextAttemptAtMs ?? Infinity) <= Date.now();
    if (!isDue && !(isForced && job.status !== 'running')) return null;
    const attempts = isForced && job.status === 'needs_action' ? 1 : (job.attempts || 0) + 1;
    tx.set(
      jobRef(jobId),
      { status: 'running', attempts, nextAttemptAtMs: Date.now() + LEASE_MS, updatedAt: FieldValue.serverTimestamp() },
      { merge: true },
    );
    return { ...job, attempts };
  });
}

async function postpone(jobId: string, job: FiscalJob, err: unknown): Promise<FiscalJobResult> {
  const failure = err as Partial<FiscalError> & { document?: FiscalDocument };
  const message = err instanceof Error ? err.message : 'Falha desconhecida ao emitir a nota.';
  const isTemporary =
    err instanceof FiscalError
      ? Boolean(err.recoverable) || ['FISCAL_EMISSION_IN_PROGRESS', 'FISCAL_EMISSION_PAUSED'].includes(err.code)
      : !(err instanceof EntitlementError) && !failure.statusCode;
  const needsAction = !isTemporary || job.attempts >= MAX_ATTEMPTS;
  await jobRef(jobId).set(
    {
      status: needsAction ? 'needs_action' : 'waiting',
      nextAttemptAtMs: needsAction ? FieldValue.delete() : Date.now() + nextAttemptDelay(job.attempts),
      lastError: message.slice(0, 400),
      lastErrorCode: String(failure.code || ''),
      ...(failure.document?.id ? { fiscalDocId: failure.document.id } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true },
  );
  return { jobId, document: failure.document || null, problem: message, needsAction };
}

export async function runFiscalJob(
  jobId: string,
  correlationId: string,
  options: { isForced?: boolean; actorUid?: string } = {},
): Promise<FiscalJobResult | null> {
  const job = await claimJob(jobId, Boolean(options.isForced));
  if (!job?.request) return null;
  const { request } = job;
  try {
    const order = (await adminDb.doc(`stores/${request.storeId}/orders/${job.orderId.replace(/\//g, '_')}`).get()).data() as
      | StoreOrder
      | undefined;
    // Nota já enviada precisa ser concluída mesmo com a rotina desligada ou o pedido cancelado.
    if (!job.fiscalDocId) {
      if (order?.status === 'cancelado') {
        await jobRef(jobId).delete();
        return null;
      }
      const isAutomatic = job.trigger !== 'manual' && !options.isForced;
      if (isAutomatic && !isIssueAutomatic(await loadFiscalContext(adminDb, request.storeId))) {
        throw new FiscalError(409, 'FISCAL_AUTOMATION_OFF', 'A emissão automática está desligada. Emita esta nota manualmente.');
      }
    }
    const needsRecipient = (request.model === '55' || request.isDelivery) && !request.customerAddress && job.customerId;
    const recipient = needsRecipient ? await loadRecipientFiscalData(adminDb, request.storeId, String(job.customerId)) : {};
    const document = await fiscalService.emitDocument({
      ...request,
      ...recipient,
      customerDocument: request.customerDocument || recipient.customerDocument,
      actorUid: options.actorUid || request.actorUid,
      correlationId,
    });
    await syncJobWithDocument(adminDb, request, document);
    const isDone = document.status === 'authorized';
    if (isDone && order?.status === 'cancelado') {
      const { storeId, orderId, orderNumber } = job;
      await adminDb.runTransaction(async (tx) => queueNoteToCancel(adminDb, tx, { storeId, orderId, orderNumber, fiscalDocId: document.id }));
    }
    return {
      jobId,
      document,
      problem: isDone ? '' : document.friendlyError || document.danfeSummary,
      needsAction: document.status === 'rejected',
    };
  } catch (err) {
    logStructured('warn', 'fiscal.job.postponed', correlationId, {
      jobId,
      attempts: job.attempts,
      code: (err as { code?: string }).code,
      message: err instanceof Error ? err.message : 'erro',
    });
    return postpone(jobId, job, err);
  }
}

/** Tenta as notas vencidas, da mais antiga para a mais nova. Com `storeId`, só as da loja. */
export async function runDueFiscalJobs(
  correlationId: string,
  options: { storeId?: string; limit?: number } = {},
): Promise<{ processed: number; authorized: number }> {
  const { storeId, limit = 3 } = options;
  const now = Date.now();
  let due: string[];
  if (storeId) {
    const snap = await adminDb.collection('fiscalJobs').where('storeId', '==', storeId).limit(200).get();
    due = snap.docs
      .map((d) => ({ id: d.id, at: Number((d.data() as FiscalJob).nextAttemptAtMs ?? Infinity) }))
      .filter((j) => j.at <= now)
      .sort((a, b) => a.at - b.at)
      .map((j) => j.id);
  } else {
    const snap = await adminDb.collection('fiscalJobs').where('nextAttemptAtMs', '<=', now).orderBy('nextAttemptAtMs').limit(limit).get();
    due = snap.docs.map((d) => d.id);
  }
  const results = await Promise.all(due.slice(0, limit).map((id) => runFiscalJob(id, correlationId)));
  const done = results.filter((r) => r !== null);
  return { processed: done.length, authorized: done.filter((r) => r.document?.status === 'authorized').length };
}
