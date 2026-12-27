/** Processa a fila de notas: na hora da venda, a cada minuto pelo relógio do servidor e pelo endereço `/api/internal/fiscal/tick`. */
import { FieldValue } from 'firebase-admin/firestore';
import type { FiscalDocument } from '../src/types/domain.ts';
import { EntitlementError } from './entitlementGuard.ts';
import { adminDb } from './firebaseAdmin.ts';
import { automationScope, isIssueAutomatic, loadFiscalContext, type FiscalContext } from './fiscalContext.ts';
import { FiscalError } from './fiscalErrors.ts';
import { MAX_ATTEMPTS, nextAttemptDelay, syncJobWithDocument, type FiscalJob } from './fiscalJobs.ts';
import { fiscalService, hasOpenNote } from './fiscalProvider.ts';
import { runDueInboundCaptures } from './inboundCapture.ts';
import { logStructured, newCorrelationId } from './logger.ts';
import { cityUfLabel } from './municipios.ts';
import { loadRecipientFiscalData } from './recipientAddress.ts';

/** Passado esse tempo, a nota parada no meio volta para a fila: o processo que a tinha caiu. */
const LEASE_MS = 3 * 60_000;
const SCOPE_CHANGED = 'FISCAL_JOB_SCOPE_CHANGED';

export interface FiscalJobResult {
  jobId: string;
  document: FiscalDocument | null;
  /** Por que a nota ainda não saiu; vazio quando saiu. */
  problem: string;
  needsAction: boolean;
}

const jobRef = (jobId: string) => adminDb.doc(`fiscalJobs/${jobId}`);

async function isOrderCanceled(storeId: string, orderId: string): Promise<boolean> {
  const order = await adminDb.doc(`stores/${storeId}/orders/${orderId.replace(/\//g, '_')}`).get();
  return order.data()?.status === 'cancelado';
}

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

/** O operador desistiu da nota. A reserva e a baixa disputam o mesmo registro: a nota que está saindo não é dispensada. */
export function dismissFiscalJob(storeId: string, jobId: string): Promise<FiscalJob> {
  return adminDb.runTransaction(async (tx) => {
    const job = jobId && !jobId.includes('/') ? ((await tx.get(jobRef(jobId))).data() as FiscalJob | undefined) : undefined;
    if (job?.storeId !== storeId) throw new FiscalError(404, 'FISCAL_JOB_NOT_FOUND', 'Esta pendência já foi resolvida.');
    if (job.kind === 'issue') {
      const orderRef = adminDb.doc(`stores/${storeId}/orders/${job.orderId.replace(/\//g, '_')}`);
      const order = await tx.get(orderRef);
      if (job.status === 'running') {
        throw new FiscalError(409, 'FISCAL_JOB_IN_PROGRESS', 'Esta nota está sendo enviada agora. Aguarde alguns segundos e atualize a lista.');
      }
      const isWaiting = job.status !== 'needs_action' && (job.fiscalDocId || (await hasOpenNote(tx, storeId, job.orderId)));
      // Parada ou não, a de produção pode já valer para o Fisco.
      if (isWaiting || (await hasOpenNote(tx, storeId, job.orderId, { isReal: true }))) {
        throw new FiscalError(409, 'FISCAL_JOB_IN_PROGRESS', 'Esta nota já saiu para a SEFAZ e pode estar valendo. Toque em "Enviar agora" para o sistema conferir.');
      }
      if (order.exists) tx.update(orderRef, { fiscalNoteDismissed: true });
    }
    tx.delete(jobRef(jobId));
    return job;
  });
}

async function postpone(jobId: string, job: FiscalJob, err: unknown): Promise<FiscalJobResult> {
  const failure = err as Partial<FiscalError> & { document?: FiscalDocument; askedScope?: string };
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
      askedScope: failure.askedScope || FieldValue.delete(),
      ...(failure.document?.id ? { fiscalDocId: failure.document.id } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true },
  );
  return { jobId, document: failure.document || null, problem: message, needsAction };
}

/** A loja mudou depois da venda: a nota só sai para o destino que o operador leu e confirmou. */
function assertScope(job: FiscalJob, ctx: FiscalContext, confirmedScope: string | undefined): void {
  const scope = automationScope(ctx);
  if (job.scope === scope || confirmedScope === scope) return;
  const value = ctx.environment === 'producao' ? 'em produção, com valor fiscal' : 'em homologação, sem valor fiscal';
  const issuer = [ctx.city && cityUfLabel(ctx.city), ctx.issuer.cnpj && `CNPJ ${ctx.issuer.cnpj}`].filter(Boolean).join(', ');
  const err = new FiscalError(
    409,
    SCOPE_CHANGED,
    `O ambiente, o município ou o CNPJ da loja mudou depois desta venda. Se ela foi só um teste, tire da lista. "Enviar agora" emite a nota ${value}${issuer ? `, por ${issuer}` : ''}.`,
  );
  throw Object.assign(err, { askedScope: scope });
}

/** `isForced` antecipa a tentativa; só `confirmedScope` libera a venda feita em outro ambiente, município ou CNPJ. */
export async function runFiscalJob(
  jobId: string,
  correlationId: string,
  options: { isForced?: boolean; actorUid?: string; confirmedScope?: string } = {},
): Promise<FiscalJobResult | null> {
  const job = await claimJob(jobId, Boolean(options.isForced));
  if (!job?.request) return null;
  const { request } = job;
  try {
    const ctx = await loadFiscalContext(adminDb, request.storeId);
    assertScope(job, ctx, options.confirmedScope);
    // Nota já enviada precisa ser concluída mesmo com a rotina desligada.
    if (!options.isForced && !job.fiscalDocId && job.trigger !== 'manual' && !isIssueAutomatic(ctx)) {
      throw new FiscalError(409, 'FISCAL_AUTOMATION_OFF', 'A emissão automática está desligada. Emita esta nota manualmente.');
    }
    const needsRecipient = (request.model === '55' || request.isDelivery) && !request.customerAddress && job.customerId;
    const recipient = needsRecipient ? await loadRecipientFiscalData(adminDb, request.storeId, String(job.customerId)) : {};
    const document = await fiscalService.emitDocument({
      ...request,
      ...recipient,
      customerDocument: request.customerDocument || recipient.customerDocument,
      actorUid: options.actorUid || request.actorUid,
      correlationId,
      expectedScope: automationScope(ctx),
    });
    await syncJobWithDocument(adminDb, request, automationScope(ctx), document);
    if (document.status === 'rejected' && (await isOrderCanceled(request.storeId, job.orderId))) await jobRef(jobId).delete();
    const isDone = document.status === 'authorized';
    return {
      jobId,
      document,
      problem: isDone ? '' : document.friendlyError || document.danfeSummary,
      needsAction: document.status === 'rejected',
    };
  } catch (err) {
    const isSettled = (err as { code?: string }).code === 'FISCAL_ORDER_CANCELED';
    const hasNote = !isSettled && Boolean(job.fiscalDocId || (err as { document?: FiscalDocument }).document);
    // A nota pode ter saído sem ter sido gravada: aí a pendência fica até ela ser concluída.
    if (!hasNote && (await isOrderCanceled(request.storeId, job.orderId)) && !(await hasOpenNote(null, request.storeId, job.orderId))) {
      await jobRef(jobId).delete();
      return null;
    }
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

/** Pararam por um motivo que não está na nota: basta tentar de novo depois de resolvido. */
const RETRY_WITH_THE_REST = new Set(['PLAN_LIMIT_EXCEEDED', 'SUBSCRIPTION_INACTIVE', 'FEATURE_NOT_INCLUDED', 'FISCAL_AUTOMATION_OFF', 'FISCAL_EMISSION_PAUSED', SCOPE_CHANGED]);
/** Com o último lote, ainda cabe na espera do navegador. */
const RETRY_ALL_MS = 12_000;

/**
 * A nota recusada pela SEFAZ ou com cadastro incompleto só sai depois de corrigida, uma a uma. A venda feita em outro
 * ambiente, município ou CNPJ também: quem decide é a loja, olhando para ela.
 */
function canRetryNow(job: FiscalJob, scope: string): boolean {
  if (job.kind !== 'issue' || job.scope !== scope) return false;
  const code = job.lastErrorCode || '';
  return job.status !== 'needs_action' || RETRY_WITH_THE_REST.has(code) || (job.attempts >= MAX_ATTEMPTS && !/^\d+$/.test(code));
}

/** O operador pediu para enviar tudo: tenta também as que ainda não venceram e as que pararam por cota. */
export async function retryStoreJobs(
  storeId: string,
  correlationId: string,
  actorUid: string,
): Promise<{ processed: number; authorized: number; remaining: number }> {
  const [snap, ctx] = await Promise.all([
    adminDb.collection('fiscalJobs').where('storeId', '==', storeId).limit(200).get(),
    loadFiscalContext(adminDb, storeId),
  ]);
  const queue = snap.docs
    .map((d) => ({ id: d.id, ...(d.data() as FiscalJob) }))
    .filter((job) => canRetryNow(job, automationScope(ctx)))
    .sort((a, b) => a.createdAtMs - b.createdAtMs)
    .map((job) => job.id);
  const deadline = Date.now() + RETRY_ALL_MS;
  let processed = 0;
  let authorized = 0;
  while (queue.length > 0 && Date.now() < deadline) {
    const results = await Promise.all(queue.splice(0, 3).map((id) => runFiscalJob(id, correlationId, { isForced: true, actorUid })));
    processed += results.filter((r) => r !== null).length;
    authorized += results.filter((r) => r?.document?.status === 'authorized').length;
  }
  return { processed, authorized, remaining: queue.length };
}

const CLOCK_MS = 60_000;
const CLOCK_BATCH = 10;

/** Repete a tarefa enquanto o servidor estiver no ar, sem começar outra antes de a anterior acabar. */
function repeat(everyMs: number, run: (correlationId: string, deadline: number) => Promise<void>): NodeJS.Timeout {
  let isRunning = false;
  const timer = setInterval(async () => {
    if (isRunning) return;
    isRunning = true;
    const correlationId = newCorrelationId();
    try {
      await run(correlationId, Date.now() + CLOCK_MS);
    } catch (err) {
      logStructured('warn', 'fiscal.clock.failed', correlationId, { message: err instanceof Error ? err.message : 'erro' });
    } finally {
      isRunning = false;
    }
  }, everyMs);
  return timer.unref();
}

/**
 * As notas pendentes são reenviadas e as de compra são buscadas, com ou sem tela aberta. São tarefas separadas: a
 * demora de uma não atrasa a outra. Uma leva por minuto não daria conta de muitas lojas, por isso a repetição.
 */
export function startFiscalClock(everyMs = CLOCK_MS): NodeJS.Timeout[] {
  return [
    repeat(everyMs, async (correlationId, deadline) => {
      let processed: number;
      do ({ processed } = await runDueFiscalJobs(correlationId, { limit: CLOCK_BATCH }));
      while (processed === CLOCK_BATCH && Date.now() < deadline);
    }),
    repeat(everyMs, async (correlationId, deadline) => {
      let isFull: boolean;
      do ({ isFull } = await runDueInboundCaptures(correlationId));
      while (isFull && Date.now() < deadline);
    }),
  ];
}
