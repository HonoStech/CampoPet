/** Liga vendas e pedidos à fila de notas: decide se a nota deve sair, por qual motivo e em qual modelo. */
import { FieldValue, type Transaction } from 'firebase-admin/firestore';
import { filterFiscalEligibleItems } from '../src/lib/fiscalAutomation.ts';
import { parseOrderLineItems } from '../src/lib/orderDomain.ts';
import { formatBRL } from '../src/lib/utils.ts';
import type { FiscalDocument, FiscalIssueTriggers, FiscalJobTrigger, OrderStatus, StoreOrder } from '../src/types/domain.ts';
import { readTriggers } from './fiscalConsent.ts';
import { isIssueAutomatic, loadFiscalContext } from './fiscalContext.ts';
import { cancelJobRef, fiscalJobRef, queueIssue, queueNoteToCancel } from './fiscalJobs.ts';
import { runFiscalJob, type FiscalJobResult } from './fiscalQueue.ts';
import { adminDb } from './firebaseAdmin.ts';
import { makeServerId } from './serverIds.ts';

/** O caixa não fica preso esperando a SEFAZ: passado esse tempo, a nota segue na fila. */
const CHECKOUT_WAIT_MS = 12_000;

/** Momentos em que a nota sai sozinha, ou nulo quando a loja emite manualmente. */
export async function loadIssueTriggers(storeId: string): Promise<(FiscalIssueTriggers & { uf: string }) | null> {
  const ctx = await loadFiscalContext(adminDb, storeId);
  return isIssueAutomatic(ctx) ? { ...readTriggers(ctx.settings.automation?.issue?.triggers), uf: ctx.uf } : null;
}

/** NFC-e só vale para entrega no próprio estado; para outro estado, a nota é NF-e. */
export function modelForOrder(order: Pick<StoreOrder, 'fulfillmentType' | 'deliveryFiscalAddress'>, storeUf: string): '55' | '65' {
  const uf = order.fulfillmentType === 'entrega' ? order.deliveryFiscalAddress?.uf : '';
  return uf && storeUf && uf !== storeUf ? '55' : '65';
}

/** Momento da saída da mercadoria em um pedido on-line. O pagamento, sozinho, não emite nota. */
export function triggerForStatus(order: Pick<StoreOrder, 'fulfillmentType'>, nextStatus: OrderStatus): FiscalJobTrigger | null {
  if (order.fulfillmentType === 'entrega') return nextStatus === 'saiu_entrega' ? 'delivery' : null;
  return nextStatus === 'entregue' ? 'pickup' : null;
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
  actor: { uid: string; email: string; role: string };
}

/** Põe a nota na fila, na mesma transação da venda. Devolve o aviso sobre itens que ficam fora da nota. */
export function queueSaleIssue(tx: Transaction, input: SaleIssueInput): { isQueued: boolean; notice: string } {
  const { storeId, orderId, order, actor } = input;
  const split = filterFiscalEligibleItems(parseOrderLineItems(order.itemsPayload));
  const excluded = split.excludedManualItems;
  if (excluded.length > 0) {
    const excludedBrl = excluded.reduce((sum, it) => sum + it.qty * it.unitPrice, 0);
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
    // Sem itens: na hora de emitir, eles são lidos do próprio pedido e do cadastro atual dos produtos.
    request: {
      storeId,
      organizationId: input.organizationId,
      model: input.model,
      orderOrSaleId: orderId,
      customerName: order.customerName,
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

/** Pedido cancelado: a nota pendente é dispensada e a nota autorizada vira aviso para a loja decidir. */
export function settleCanceledOrder(
  tx: Transaction,
  input: { storeId: string; orderId: string; orderNumber: string; note: FiscalDocument | null },
): void {
  const { storeId, orderId, orderNumber, note } = input;
  if (note?.status === 'authorized') {
    queueNoteToCancel(adminDb, tx, { storeId, orderId, orderNumber, fiscalDocId: note.id });
    return;
  }
  // Nota que já saiu para a SEFAZ continua na fila até ter resposta.
  if (note?.status !== 'processing' && note?.status !== 'pending_contingency') tx.delete(fiscalJobRef(adminDb, storeId, orderId));
}

export async function hasNoteToCancel(storeId: string, orderId: string): Promise<boolean> {
  return (await cancelJobRef(adminDb, storeId, orderId).get()).exists;
}

/** Tenta emitir agora, enquanto o operador espera. O que não terminar a tempo continua na fila. */
export async function issueQueuedSale(
  storeId: string,
  orderId: string,
  correlationId: string,
  options: { isForced?: boolean } = {},
): Promise<FiscalJobResult | 'pending' | null> {
  const job = runFiscalJob(fiscalJobRef(adminDb, storeId, orderId).id, correlationId, options);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'pending'>((resolve) => {
    timer = setTimeout(() => resolve('pending'), CHECKOUT_WAIT_MS);
  });
  try {
    return await Promise.race([job, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
