/**
 * Fila de notas (`fiscalJobs`): o que precisa sair e ainda não saiu. O registro nasce junto com a venda, some quando a
 * nota é autorizada e só o servidor grava. `nextAttemptAtMs` existe só nos que o sistema ainda vai tentar sozinho.
 */
import { FieldValue, type Firestore, type Transaction } from 'firebase-admin/firestore';
import type { FiscalDocument, FiscalJobStatus, FiscalJobTrigger, FiscalJobView } from '../src/types/domain.ts';
import type { EmitDocumentInput } from './fiscalProvider.ts';
import { stripUndefined } from './stripUndefined.ts';

export type FiscalJobRequest = Omit<EmitDocumentInput, 'correlationId' | 'expectedScope' | 'sentIn' | 'claimId'>;

export interface FiscalJob {
  storeId: string;
  orderId: string;
  orderNumber: string;
  kind: 'issue' | 'cancel_note';
  trigger: FiscalJobTrigger;
  status: FiscalJobStatus;
  attempts: number;
  nextAttemptAtMs?: number;
  /** Quem está processando agora. Se o prazo vencer e outro assumir, o anterior não mexe mais na pendência. */
  claimId?: string;
  lastError?: string;
  lastErrorCode?: string;
  fiscalDocId?: string;
  /** Cadastro do cliente, de onde saem endereço e inscrição estadual na hora de emitir. */
  customerId?: string;
  request?: FiscalJobRequest;
  /** CNPJ, município e ambiente da loja quando a venda foi feita: uma venda de teste não pode virar nota de verdade sozinha. */
  scope?: string;
  /** Destino mostrado no aviso de que a loja mudou. A confirmação do operador vale só para ele. */
  askedScope?: string;
  createdAtMs: number;
}

const MINUTE = 60_000;
/** Espera entre as tentativas; a última se repete até o limite, cerca de dois dias. */
const BACKOFF_MS = [1, 2, 5, 15, 30, 60].map((m) => m * MINUTE);
export const MAX_ATTEMPTS = 50;

export const nextAttemptDelay = (attempts: number) => BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length) - 1] ?? BACKOFF_MS[0];

const safeId = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 200);

export function fiscalJobRef(db: Firestore, storeId: string, reference: string, isReturn = false) {
  return db.doc(`fiscalJobs/${safeId(storeId)}__${safeId(reference)}${isReturn ? '__dev' : ''}`);
}

export function cancelJobRef(db: Firestore, storeId: string, orderId: string) {
  return db.doc(`fiscalJobs/${safeId(storeId)}__${safeId(orderId)}__cancel`);
}

/** Registra a nota a emitir na mesma transação da venda: se o servidor cair, a pendência continua lá. */
export function queueIssue(
  db: Firestore,
  tx: Transaction,
  job: { trigger: FiscalJobTrigger; orderNumber: string; customerId?: string; scope: string; request: FiscalJobRequest },
): void {
  const { request } = job;
  const record: FiscalJob = {
    storeId: request.storeId,
    orderId: request.orderOrSaleId,
    orderNumber: job.orderNumber,
    kind: 'issue',
    trigger: job.trigger,
    status: 'waiting',
    attempts: 0,
    nextAttemptAtMs: Date.now(),
    customerId: job.customerId,
    scope: job.scope,
    request,
    createdAtMs: Date.now(),
  };
  tx.set(fiscalJobRef(db, request.storeId, request.orderOrSaleId), {
    ...stripUndefined(record),
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
}

const FINAL_STATUSES = ['authorized', 'canceled', 'inutilized'];

/**
 * A venda já tem nota: a pendência dela acabou. Uma nota de teste não encerra a pendência que outro processo assumiu,
 * porque ele pode estar emitindo a de verdade.
 */
export async function closeJobOf(
  db: Firestore,
  sale: { storeId: string; orderOrSaleId: string; isReturn?: boolean },
  doc: FiscalDocument,
  claimId?: string,
): Promise<void> {
  if (!FINAL_STATUSES.includes(doc.status)) return;
  const ref = fiscalJobRef(db, sale.storeId, sale.orderOrSaleId, sale.isReturn);
  await db.runTransaction(async (tx) => {
    const job = (await tx.get(ref)).data() as FiscalJob | undefined;
    if (!job) return;
    const isMine = claimId === undefined ? job.status !== 'running' : job.claimId === claimId;
    if (isMine || doc.environment !== 'homologation') tx.delete(ref);
  });
  await closeCancelNotice(db, sale.storeId, doc);
}

/** Nota cancelada: o aviso para cancelar esta nota acabou, por onde quer que o cancelamento tenha chegado. */
export async function closeCancelNotice(db: Firestore, storeId: string, doc: FiscalDocument): Promise<void> {
  if (doc.status !== 'canceled' || doc.isReturn || !doc.orderOrSaleId || doc.orderOrSaleId.includes('/')) return;
  const ref = cancelJobRef(db, storeId, doc.orderOrSaleId);
  await db.runTransaction(async (tx) => {
    const job = (await tx.get(ref)).data() as FiscalJob | undefined;
    if (job?.fiscalDocId === doc.id) tx.delete(ref);
  });
}

/**
 * Mantém a pendência igual à situação da nota, qualquer que seja a tela de onde ela foi emitida.
 * `request` fica de fora quando a emissão já gravou o que foi mesmo enviado: aí vale o que está na pendência.
 */
export async function syncJobWithDocument(
  db: Firestore,
  sale: Pick<FiscalJobRequest, 'storeId' | 'orderOrSaleId' | 'isReturn'>,
  scope: string,
  doc: FiscalDocument,
  options: { request?: FiscalJobRequest; claimId?: string; problem?: { code: string; message: string } } = {},
): Promise<void> {
  const { request, claimId, problem } = options;
  if (FINAL_STATUSES.includes(doc.status)) return closeJobOf(db, sale, doc, claimId);
  const ref = fiscalJobRef(db, sale.storeId, sale.orderOrSaleId, sale.isReturn);
  await db.runTransaction(async (tx) => {
    const existing = (await tx.get(ref)).data() as FiscalJob | undefined;
    const isRejected = doc.status === 'rejected';
    const isTakenOver = claimId !== undefined && existing?.claimId !== claimId;
    // Rejeição na tela de quem emitiu já está visível lá; só vira pendência se a nota era esperada pela fila.
    if (isTakenOver || (!existing && (isRejected || !request))) return;
    const attempts = Math.max(1, existing?.attempts || 0);
    const isExhausted = attempts >= MAX_ATTEMPTS;
    tx.set(
      ref,
      {
        ...stripUndefined({
          storeId: sale.storeId,
          orderId: sale.orderOrSaleId,
          orderNumber: existing?.orderNumber || '',
          kind: 'issue',
          trigger: existing?.trigger || 'manual',
          request,
          scope,
          createdAtMs: existing?.createdAtMs || Date.now(),
        }),
        attempts,
        status: isRejected || isExhausted ? 'needs_action' : 'waiting',
        nextAttemptAtMs: isRejected || isExhausted ? FieldValue.delete() : Date.now() + nextAttemptDelay(attempts),
        lastError: (doc.friendlyError || problem?.message || doc.danfeSummary || '').slice(0, 400),
        lastErrorCode: doc.sefazCode || problem?.code || '',
        fiscalDocId: doc.id,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
  });
}

/** Pedido cancelado com nota autorizada: a nota só é cancelada por decisão da loja. */
export function queueNoteToCancel(
  db: Firestore,
  tx: Transaction,
  input: { storeId: string; orderId: string; orderNumber: string; fiscalDocId: string },
): void {
  const record: FiscalJob = {
    ...input,
    kind: 'cancel_note',
    trigger: 'manual',
    status: 'needs_action',
    attempts: 0,
    lastError: 'O pedido foi cancelado, mas a nota continua valendo. Cancele a nota na SEFAZ ou faça a devolução.',
    lastErrorCode: 'FISCAL_NOTE_STILL_VALID',
    createdAtMs: Date.now(),
  };
  tx.set(cancelJobRef(db, input.storeId, input.orderId), { ...record, updatedAt: FieldValue.serverTimestamp() });
}

export async function listFiscalJobs(db: Firestore, storeId: string): Promise<FiscalJobView[]> {
  const snap = await db.collection('fiscalJobs').where('storeId', '==', storeId).limit(200).get();
  return snap.docs
    .map((d) => {
      const job = d.data() as FiscalJob;
      return {
        id: d.id,
        orderId: job.orderId,
        orderNumber: job.orderNumber,
        kind: job.kind,
        trigger: job.trigger,
        model: job.request?.model || ('65' as const),
        status: job.status,
        attempts: job.attempts,
        nextAttemptAt: job.nextAttemptAtMs ? new Date(job.nextAttemptAtMs).toISOString() : '',
        lastError: job.lastError || '',
        lastErrorCode: job.lastErrorCode || '',
        askedScope: job.askedScope || '',
        fiscalDocId: job.fiscalDocId || '',
        createdAt: new Date(job.createdAtMs || Date.now()).toISOString(),
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
