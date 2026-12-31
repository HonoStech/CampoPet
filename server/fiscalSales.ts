/** Liga vendas e pedidos à fila de notas: decide se a nota deve sair, por qual motivo e em qual modelo. */
import { FieldValue, type Transaction } from 'firebase-admin/firestore';
import { filterFiscalEligibleItems } from '../src/lib/fiscalAutomation.ts';
import { parseOrderLineItems } from '../src/lib/orderDomain.ts';
import { formatBRL, lineTotalBrl } from '../src/lib/utils.ts';
import type { FiscalDocument, FiscalIssueTriggers, FiscalJobTrigger, OrderStatus, StoreOrder } from '../src/types/domain.ts';
import { readTriggers } from './fiscalConsent.ts';
import { automationScope, isIssueAutomatic, loadFiscalContext } from './fiscalContext.ts';
import { fiscalJobRef, queueIssue, queueNoteToCancel, type FiscalJob } from './fiscalJobs.ts';
import { runFiscalJob, type FiscalJobResult } from './fiscalQueue.ts';
import { adminDb } from './firebaseAdmin.ts';
import { logStructured } from './logger.ts';
import { makeServerId } from './serverIds.ts';

/** O caixa não fica preso esperando a SEFAZ: passado esse tempo, a nota segue na fila. */
const CHECKOUT_WAIT_MS = 12_000;

export interface IssueSettings {
  /** Momentos em que a nota sai sozinha, ou nulo quando a loja emite manualmente. */
  triggers: FiscalIssueTriggers | null;
  uf: string;
  isProduction: boolean;
  scope: string;
}

export async function loadIssueSettings(storeId: string): Promise<IssueSettings> {
  const ctx = await loadFiscalContext(adminDb, storeId);
  return {
    triggers: isIssueAutomatic(ctx) ? readTriggers(ctx.settings.automation?.issue?.triggers) : null,
    uf: ctx.uf,
    isProduction: ctx.environment === 'producao',
    scope: automationScope(ctx),
  };
}

/** NFC-e só vale para entrega no próprio estado; para outro estado, a nota é NF-e. */
export function modelForOrder(order: Pick<StoreOrder, 'fulfillmentType' | 'deliveryFiscalAddress'>, storeUf: string): '55' | '65' {
  const uf = order.fulfillmentType === 'entrega' ? order.deliveryFiscalAddress?.uf : '';
  return uf && storeUf && uf !== storeUf ? '55' : '65';
}

/** Modelo da nota de um pedido quando a tela não escolheu: o que já foi pedido, o da nota anterior ou o do endereço. */
export async function resolveOrderModel(storeId: string, orderId: string): Promise<'55' | '65'> {
  if (!orderId || orderId.includes('/')) return '65';
  const [orderSnap, jobSnap, ctx] = await Promise.all([
    adminDb.doc(`stores/${storeId}/orders/${orderId}`).get(),
    fiscalJobRef(adminDb, storeId, orderId).get(),
    loadFiscalContext(adminDb, storeId),
  ]);
  const order = orderSnap.data() as StoreOrder | undefined;
  const asked = (jobSnap.data() as FiscalJob | undefined)?.request?.model;
  if (asked || !order) return asked || '65';
  const note = order.fiscalDocId ? await adminDb.doc(`stores/${storeId}/fiscalDocuments/${order.fiscalDocId}`).get() : null;
  return (note?.data() as FiscalDocument | undefined)?.model || modelForOrder(order, ctx.uf);
}

/** Momento da saída da mercadoria em um pedido on-line. O pagamento, sozinho, não emite nota. */
export function triggerForStatus(
  order: Pick<StoreOrder, 'fulfillmentType' | 'fiscalQueuedAt'>,
  nextStatus: OrderStatus,
): FiscalJobTrigger | null {
  if (order.fulfillmentType !== 'entrega') return nextStatus === 'entregue' ? 'pickup' : null;
  // "Entregue" cobre a entrega que saiu antes de a rotina ser ligada.
  return nextStatus === 'saiu_entrega' || (nextStatus === 'entregue' && !order.fiscalQueuedAt) ? 'delivery' : null;
}

/** Sem nota, ou com uma que não vale: a venda ainda precisa de uma. Nota ligada e não encontrada fica para a loja conferir. */
export function needsNote(
  order: Pick<StoreOrder, 'fiscalDocId'>,
  note: Pick<FiscalDocument, 'status' | 'environment'> | null,
  isProduction: boolean,
): boolean {
  if (!note) return !order.fiscalDocId;
  // Nota de teste não vale para a loja que já está em produção.
  return ['rejected', 'canceled', 'inutilized'].includes(note.status) || (isProduction && note.environment === 'homologation');
}

export interface SaleIssueInput {
  storeId: string;
  organizationId: string;
  orderId: string;
  order: Omit<StoreOrder, 'id'>;
  trigger: FiscalJobTrigger;
  model: '55' | '65';
  customerId?: string;
  customerDocument?: string;
  /** Forma de pagamento do caixa, mais detalhada que a do pedido. */
  paymentMethod?: string;
  scope: string;
  actor: { uid: string; email: string; role: string };
}

/** Põe a nota na fila, na mesma transação da venda. Devolve o aviso sobre itens que ficam fora da nota. */
export function queueSaleIssue(tx: Transaction, input: SaleIssueInput): { isQueued: boolean; notice: string } {
  const { storeId, orderId, order, actor } = input;
  tx.set(adminDb.doc(`stores/${storeId}/orders/${orderId}`), { fiscalQueuedAt: new Date().toISOString(), fiscalNoteDismissed: false }, { merge: true });
  const split = filterFiscalEligibleItems(parseOrderLineItems(order.itemsPayload));
  const excluded = split.excludedManualItems;
  if (excluded.length > 0) {
    const excludedBrl = excluded.reduce((sum, it) => sum + lineTotalBrl(it.qty, it.unitPrice), 0);
    tx.set(adminDb.doc(`stores/${storeId}/auditLogs/${makeServerId('audit')}`), {
      action: 'SALE_ITEMS_WITHOUT_INVOICE',
      entityType: 'order',
      entityId: orderId,
      summary: `Venda ${order.orderNumber}: ${formatBRL(excludedBrl)} fora da nota (${excluded.map((it) => it.productName).join(', ')})`.slice(0, 300),
      actorUid: actor.uid,
      actorEmail: actor.email.slice(0, 160),
      actorRole: actor.role,
      createdAt: FieldValue.serverTimestamp(),
    });
  }
  if (split.allExcluded) {
    return {
      isQueued: false,
      notice: 'Venda gravada sem emissão fiscal: todos os itens foram adicionados manualmente e marcados para não lançar em nota fiscal.',
    };
  }
  queueIssue(adminDb, tx, {
    trigger: input.trigger,
    orderNumber: order.orderNumber,
    customerId: input.customerId,
    scope: input.scope,
    // Sem itens: na hora de emitir, eles são lidos do próprio pedido e do cadastro atual dos produtos.
    request: {
      storeId,
      organizationId: input.organizationId,
      model: input.model,
      orderOrSaleId: orderId,
      customerName: order.noteRecipientName || order.customerName,
      customerDocument: input.customerDocument || order.customerDocument || '',
      customerAddress: order.deliveryFiscalAddress,
      isDelivery: input.trigger === 'delivery',
      paymentMethod: input.paymentMethod || order.paymentMethod,
      items: [],
      actorUid: actor.uid,
    },
  });
  return {
    isQueued: true,
    notice:
      excluded.length > 0
        ? `${excluded.length} item(ns) adicionado(s) manualmente ficaram fora da nota fiscal conforme marcação.`
        : '',
  };
}

/** Pedido cancelado: a nota pendente é dispensada, e a autorizada vira aviso para a loja decidir. Devolve se há nota valendo. */
export function settleCanceledOrder(
  tx: Transaction,
  input: { storeId: string; orderId: string; orderNumber: string; note: FiscalDocument | null; job: FiscalJob | undefined; hasOpenNote: boolean },
): boolean {
  const { storeId, orderId, orderNumber, note, job, hasOpenNote } = input;
  if (note?.status === 'authorized') {
    queueNoteToCancel(adminDb, tx, { storeId, orderId, orderNumber, fiscalDocId: note.id });
    return true;
  }
  // Nota que já saiu, ou que está saindo agora, continua na fila até ter resposta.
  const isOnItsWay = hasOpenNote || note?.status === 'processing' || note?.status === 'pending_contingency' || job?.status === 'running';
  if (!isOnItsWay) tx.delete(fiscalJobRef(adminDb, storeId, orderId));
  return false;
}

/**
 * Tenta emitir agora, enquanto o operador espera. O que não terminar a tempo continua na fila. A venda já está gravada:
 * uma falha aqui não pode chegar ao operador como falha da venda, porque ele a faria de novo.
 */
export async function issueQueuedSale(
  storeId: string,
  orderId: string,
  correlationId: string,
  options: { isForced?: boolean } = {},
): Promise<FiscalJobResult | 'pending' | null> {
  const ref = fiscalJobRef(adminDb, storeId, orderId);
  const issue = async () => {
    const result = await runFiscalJob(ref.id, correlationId, options);
    // Sem resultado e com a pendência na fila: outro processo está enviando esta mesma nota.
    return result || ((await ref.get()).exists ? ('pending' as const) : null);
  };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'pending'>((resolve) => {
    timer = setTimeout(() => resolve('pending'), CHECKOUT_WAIT_MS);
  });
  try {
    return await Promise.race([issue(), timeout]);
  } catch (err) {
    logStructured('error', 'fiscal.issue.failed', correlationId, { jobId: ref.id, message: err instanceof Error ? err.message : 'erro' });
    return 'pending';
  } finally {
    clearTimeout(timer);
  }
}
