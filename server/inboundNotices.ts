/** Notas emitidas contra o CNPJ da loja: agenda da busca, notas à espera de ciência e avisos ao lojista. */
import { FieldValue } from 'firebase-admin/firestore';
import { formatBRL } from '../src/lib/utils.ts';
import type { InboundDfeDocument, InboundNotice, InboundNotices } from '../src/types/domain.ts';
import { adminDb } from './firebaseAdmin.ts';
import { isInboundAutomatic, type FiscalContext } from './fiscalContext.ts';
import { logStructured } from './logger.ts';
import { sendStorePush, type PushMessage } from './pushNotifications.ts';

const inbound = (storeId: string) => adminDb.collection(`stores/${storeId}/fiscalInbound`);
export const captureScheduleRef = (storeId: string) => adminDb.doc(`fiscalInboundSchedule/${storeId}`);

/** De quem é a nota e em que ambiente ela existe: nota de teste não aparece para a loja que está em produção. */
export const captureScope = (ctx: FiscalContext) => `${ctx.issuer.cnpj}|${ctx.environment}`;

/** Sem `problem`, a busca voltou a funcionar e o aviso some. `isDone`: a SEFAZ acabou de ser consultada. */
export async function scheduleCapture(storeId: string, atMs = Date.now(), { problem = '', isDone = false } = {}): Promise<void> {
  await captureScheduleRef(storeId).set(
    { storeId, nextAtMs: atMs, problem, ...(isDone ? { lastSearchAtMs: Date.now(), offlineSinceMs: 0 } : {}), updatedAt: FieldValue.serverTimestamp() },
    { merge: true },
  );
}

/** Antecedência do aviso de que falta confirmar ou recusar a compra. */
const REMINDER_MS = 15 * 24 * 60 * 60 * 1000;
/** Antecedência do aviso de que falta dar ciência. */
const ACKNOWLEDGE_REMINDER_MS = 3 * 24 * 60 * 60 * 1000;
/** A SEFAZ costuma voltar em poucas horas: antes disso, o aviso só assustaria. */
const OUTAGE_MS = 6 * 60 * 60 * 1000;
/** Faltando isto para o fim do prazo da ciência, a rotina automática já devia ter dado conta. */
const STUCK_MS = 5 * 24 * 60 * 60 * 1000;
const MAX_NOTES = 500;

/** Lê até juntar as notas da fila atual: as de outro ambiente ou CNPJ não podem esconder as que valem. */
async function readNotes(ctx: FiscalContext, query: FirebaseFirestore.Query, { withCanceled = false } = {}): Promise<InboundDfeDocument[]> {
  const notes: InboundDfeDocument[] = [];
  let page = query.limit(MAX_NOTES);
  while (notes.length < MAX_NOTES) {
    const { docs } = await page.get();
    for (const d of docs) {
      const note = { ...(d.data() as Omit<InboundDfeDocument, 'id'>), id: d.id };
      if (note.captureScope === captureScope(ctx) && (withCanceled || !note.canceledBySupplier)) notes.push(note);
    }
    if (docs.length < MAX_NOTES) break;
    page = query.startAfter(docs[docs.length - 1]).limit(MAX_NOTES);
  }
  return notes;
}

/** Notas sem nenhuma resposta da loja e ainda no prazo da ciência, da que vence antes para a que vence depois. */
export async function listAwaitingAcknowledgement(ctx: FiscalContext): Promise<InboundDfeDocument[]> {
  const notes = await readNotes(ctx, inbound(ctx.storeId).where('acknowledgeBy', '>', new Date().toISOString()).orderBy('acknowledgeBy'));
  return notes.filter((n) => n.manifestStatus === 'pendente' && !n.acknowledgeProblem);
}

/** Sem confirmação nem recusa e com o prazo no fim: depois dele, o Fisco pode considerar a compra confirmada. */
async function listUnanswered(ctx: FiscalContext): Promise<InboundDfeDocument[]> {
  const now = Date.now();
  const notes = await readNotes(
    ctx,
    inbound(ctx.storeId)
      .where('answerBy', '>', new Date(now).toISOString())
      .where('answerBy', '<=', new Date(now + REMINDER_MS).toISOString())
      .orderBy('answerBy'),
  );
  return notes.filter((n) => n.manifestStatus === 'pendente' || n.manifestStatus === 'ciencia');
}

/** Compras que esperam uma resposta da loja para entrar no estoque e as que o fornecedor cancelou depois de entrarem. */
export const listReview = (ctx: FiscalContext) => readNotes(ctx, inbound(ctx.storeId).where('stockReview', '==', true), { withCanceled: true });

/** Todas as que pedem algo da loja. */
export async function listOpenInbound(ctx: FiscalContext): Promise<InboundDfeDocument[]> {
  const found = await Promise.all([listAwaitingAcknowledgement(ctx), listUnanswered(ctx), listReview(ctx)]);
  return [...new Map(found.flat().map((n) => [n.id, n])).values()];
}

const toNotice = (n: InboundDfeDocument): InboundNotice => ({
  id: n.id,
  accessKey: n.accessKey,
  issuerName: n.issuerName,
  issuerCnpjMasked: n.issuerCnpjMasked,
  number: n.number,
  issuedAt: n.issuedAt,
  totalBrl: n.totalBrl,
  acknowledgeBy: n.acknowledgeBy || '',
  answerBy: n.answerBy || '',
  importedToStock: n.importedToStock === true,
  stockQuestions: n.stockQuestions ?? [],
});

const toIso = (ms: unknown) => (ms ? new Date(Number(ms)).toISOString() : '');

export async function loadInboundNotices(ctx: FiscalContext): Promise<InboundNotices> {
  const [awaiting, acknowledged, unanswered, review, schedule] = await Promise.all([
    listAwaitingAcknowledgement(ctx),
    readNotes(ctx, inbound(ctx.storeId).where('noticePending', '==', true)),
    listUnanswered(ctx),
    listReview(ctx),
    captureScheduleRef(ctx.storeId).get(),
  ]);
  const isAutomatic = isInboundAutomatic(ctx);
  // Com a rotina ligada, só aparece a ciência que ela não está conseguindo registrar.
  const stuckBefore = new Date(Date.now() + STUCK_MS).toISOString();
  return {
    awaiting: awaiting.filter((n) => !isAutomatic || String(n.acknowledgeBy) < stuckBefore).map(toNotice),
    acknowledged: acknowledged.map(toNotice),
    unanswered: unanswered.map(toNotice),
    review: review.map(toNotice),
    problem: String(schedule.data()?.problem || ''),
    lastSearchAt: toIso(schedule.data()?.lastSearchAtMs),
    nextSearchAt: toIso(schedule.data()?.nextAtMs),
    isAutomatic,
    isTest: ctx.environment !== 'producao',
  };
}

/** Alguém da loja leu o aviso: das ciências que o sistema registrou ou das notas que ficaram fora do estoque. */
export async function confirmInboundNotices(
  storeId: string,
  kind: 'acknowledged' | 'review',
  ids: string[],
  actor: { uid: string; name: string },
): Promise<number> {
  const field = kind === 'review' ? 'stockReview' : 'noticePending';
  const refs = [...new Set(ids)].map((id) => inbound(storeId).doc(id));
  if (refs.length === 0) return 0;
  return adminDb.runTransaction(async (tx) => {
    const unread = (await tx.getAll(...refs)).filter((snap) => snap.data()?.[field] === true);
    for (const snap of unread) {
      const reading = { noticeConfirmedAt: new Date().toISOString(), noticeConfirmedByUid: actor.uid, noticeConfirmedByName: actor.name.slice(0, 120) };
      tx.update(snap.ref, { [field]: false, ...(kind === 'acknowledged' ? reading : {}) });
    }
    return unread.length;
  });
}

const MESSAGES = {
  acknowledge: {
    one: 'O prazo da ciência está acabando',
    many: 'O prazo da ciência está acabando',
    action: 'Toque para dar ciência ou recusar. Depois do prazo, a SEFAZ não aceita mais a ciência.',
  },
  awaiting: { one: 'Nova nota contra o seu CNPJ', many: 'Novas notas contra o seu CNPJ', action: 'Toque para dar ciência ou recusar.' },
  acknowledged: { one: 'Ciência registrada na SEFAZ', many: 'Ciências registradas na SEFAZ', action: 'Toque para conferir se a compra é sua.' },
  unanswered: {
    one: 'Falta responder uma compra',
    many: 'Falta responder compras',
    action: 'Toque para confirmar ou recusar. Sem resposta, o Fisco pode considerar a compra confirmada.',
  },
  review: { one: 'Uma nota não entrou no estoque', many: 'Notas que não entraram no estoque', action: 'Toque para conferir e lançar.' },
  canceled: { one: 'O fornecedor cancelou uma nota', many: 'Fornecedores cancelaram notas', action: 'Os itens já estavam no estoque. Toque para conferir.' },
};

function push(ctx: FiscalContext, message: PushMessage, correlationId: string): void {
  const title = `${ctx.environment === 'producao' ? '' : '[Teste] '}${message.title}`;
  void sendStorePush(ctx.storeId, { ...message, title }, correlationId).catch((err: unknown) =>
    logStructured('warn', 'fiscal.inbound.push_failed', correlationId, { storeId: ctx.storeId, message: err instanceof Error ? err.message : 'erro' }),
  );
}

/** Avisa os aparelhos da equipe. Falha no aviso não atrapalha a busca: a janela do sistema mostra as mesmas notas. */
export function announceInbound(ctx: FiscalContext, kind: keyof typeof MESSAGES, notes: InboundDfeDocument[], correlationId: string): void {
  if (notes.length === 0 || ctx.isDemo) return;
  const { one, many, action } = MESSAGES[kind];
  const isSingle = notes.length === 1;
  const total = formatBRL(notes.reduce((sum, n) => sum + n.totalBrl, 0));
  const subject = isSingle ? `${notes[0].issuerName}, NF-e ${notes[0].number}, ${total}.` : `${notes.length} notas, ${total} no total.`;
  const question = kind === 'review' && isSingle ? notes[0].stockQuestions?.[0] : undefined;
  push(ctx, { title: isSingle ? one : many, body: [subject, question, action].filter(Boolean).join(' '), tag: `inbound-${kind}` }, correlationId);
}

/** Produto que a loja nunca vendeu chega fora do caixa e da loja virtual, à espera de preço e conferência. */
export function announceNewProducts(ctx: FiscalContext, names: string[], correlationId: string): void {
  if (names.length === 0 || ctx.isDemo) return;
  const isSingle = names.length === 1;
  const listed = `${names.slice(0, 3).map((name) => name.slice(0, 80)).join(', ')}${names.length > 3 ? ' e outros' : ''}`;
  push(
    ctx,
    {
      title: isSingle ? 'Produto novo para conferir' : `${names.length} produtos novos para conferir`,
      body: `${listed}. Já ${isSingle ? 'está' : 'estão'} no estoque. Confira e defina o preço em Catálogo para poder vender.`,
      tag: 'inbound-products',
    },
    correlationId,
  );
}

/** A busca parou por algo que só a loja resolve. Avisa uma vez por motivo. */
export async function reportCaptureProblem(ctx: FiscalContext, atMs: number, problem: string, correlationId: string): Promise<void> {
  const isKnown = (await captureScheduleRef(ctx.storeId).get()).data()?.problem === problem;
  await scheduleCapture(ctx.storeId, atMs, { problem });
  if (!isKnown) push(ctx, { title: 'A busca de notas parou', body: `${problem} Toque para abrir o sistema.`, tag: 'inbound-problem' }, correlationId);
}

/** Motivo para mostrar quando a SEFAZ está fora do ar há horas; vazio enquanto a queda é recente. */
export async function describeOutage(storeId: string): Promise<string> {
  const ref = captureScheduleRef(storeId);
  const since = Number((await ref.get()).data()?.offlineSinceMs) || Date.now();
  await ref.set({ offlineSinceMs: since }, { merge: true });
  if (Date.now() - since < OUTAGE_MS) return '';
  const from = new Date(since).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo' });
  return `A SEFAZ não responde desde ${from}. O sistema tenta de novo a cada 15 minutos.`;
}

/** Avisa uma vez cada nota sem ciência no fim do prazo. A que acabou de chegar já tem o próprio aviso. */
export async function remindAcknowledgement(ctx: FiscalContext, arrived: InboundDfeDocument[], correlationId: string): Promise<void> {
  const isNew = new Set(arrived.map((n) => n.id));
  const limit = new Date(Date.now() + ACKNOWLEDGE_REMINDER_MS).toISOString();
  const notes = (await listAwaitingAcknowledgement(ctx)).filter(
    (n) => !n.acknowledgeReminderAt && !isNew.has(n.id) && String(n.acknowledgeBy) <= limit,
  );
  await Promise.all(notes.map((n) => inbound(ctx.storeId).doc(n.id).update({ acknowledgeReminderAt: new Date().toISOString() })));
  announceInbound(ctx, 'acknowledge', notes, correlationId);
}

/** Avisa uma vez cada compra sem resposta que está perto do fim do prazo. */
export async function remindUnanswered(ctx: FiscalContext, correlationId: string): Promise<void> {
  const notes = (await listUnanswered(ctx)).filter((n) => !n.answerReminderAt);
  await Promise.all(notes.map((n) => inbound(ctx.storeId).doc(n.id).update({ answerReminderAt: new Date().toISOString() })));
  announceInbound(ctx, 'unanswered', notes, correlationId);
}
