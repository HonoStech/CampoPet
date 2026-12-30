/** Dinheiro e fiado do balcão: o que entra e sai da gaveta do caixa e da caderneta do cliente. */
import { FieldValue, type DocumentReference, type Firestore, type Transaction } from 'firebase-admin/firestore';
import { getCalendarDateSaoPaulo } from '../src/lib/fiscalAutomation.ts';
import { OrderValidationError, roundBrl } from '../src/lib/orderDomain.ts';
import { formatBRL } from '../src/lib/utils.ts';
import type { Customer, FinancialEntry, RegisterCashMovement, RegisterSession, StoreOrder } from '../src/types/domain.ts';
import { makeServerId } from './serverIds.ts';

const KEPT_SALES = 60;

/** O documento do caixa tem limite de tamanho: saem dele as vendas antigas, que estão em Pedidos, e nunca as retiradas. */
export function withMovement(movements: RegisterCashMovement[] | undefined, added: RegisterCashMovement): RegisterCashMovement[] {
  const all = [...(movements || []), added];
  const extra = all.filter((move) => move.type === 'venda').length - KEPT_SALES;
  let dropped = 0;
  return all.filter((move) => move.type !== 'venda' || ++dropped > extra);
}

/** Cliente e soma do que ele ainda deve no crediário. Só lê, para poder ser chamada antes das gravações da transação. */
export async function readCustomerCredit(db: Firestore, tx: Transaction, storeId: string, customerId: string) {
  const customerRef = db.doc(`stores/${storeId}/customers/${customerId}`);
  const [customerSnap, entriesSnap] = await Promise.all([
    tx.get(customerRef),
    tx.get(db.collection(`stores/${storeId}/financialEntries`).where('customerId', '==', customerId)),
  ]);
  const openBrl = entriesSnap.docs
    .map((d) => d.data() as FinancialEntry)
    .filter((e) => e.type === 'crediario' && e.status !== 'pago')
    .reduce((sum, e) => roundBrl(sum + Number(e.amountBrl || 0)), 0);
  return { customerRef, customer: customerSnap.exists ? (customerSnap.data() as Partial<Customer>) : null, openBrl };
}

interface OpenRegister extends RegisterSession {
  ref: DocumentReference;
}

export async function readOpenRegisters(db: Firestore, tx: Transaction, storeId: string): Promise<OpenRegister[]> {
  const open = await tx.get(db.collection(`stores/${storeId}/registerSessions`).where('status', '==', 'open'));
  return open.docs.map((snap) => ({ ...(snap.data() as RegisterSession), id: snap.id, ref: snap.ref }));
}

/** O primeiro caixa pedido que estiver aberto; sem pedido, o único aberto. */
export function pickRegister(open: OpenRegister[], wanted: Array<string | undefined>): OpenRegister {
  const chosen = wanted.map((id) => open.find((register) => register.id === id)).find(Boolean) ?? (open.length === 1 ? open[0] : undefined);
  if (chosen) return chosen;
  if (open.length === 0) throw new OrderValidationError('REGISTER_NOT_OPEN', 'Abra um caixa primeiro: o dinheiro precisa entrar ou sair de um caixa aberto.', 409);
  throw new OrderValidationError('REGISTER_CHOICE_REQUIRED', `Há mais de um caixa aberto (${open.map((r) => r.registerName).join(', ')}). Escolha um deles.`, 409);
}

interface Actor {
  uid: string;
  name: string;
}

/** A venda desfeita sai do total e da quantidade do caixa que a registrou. */
const withoutSale = (register: OpenRegister, amountBrl: number) => ({
  totalSalesBrl: roundBrl(Math.max(0, (register.totalSalesBrl || 0) - amountBrl)),
  salesCount: Math.max(0, Number(register.salesCount || 0) - 1),
});

export function moveRegisterCash(
  tx: Transaction,
  register: OpenRegister,
  move: { type: 'recebimento' | 'estorno'; amountBrl: number; paymentMethod: RegisterCashMovement['paymentMethod']; note: string; actor: Actor; undoneSaleBrl?: number },
): void {
  const { type, amountBrl, paymentMethod, note, actor, undoneSaleBrl } = move;
  const cashBrl = paymentMethod === 'dinheiro' ? (type === 'estorno' ? -amountBrl : amountBrl) : 0;
  const expected = roundBrl(register.expectedCashBrl || 0);
  if (expected + cashBrl < 0) {
    throw new OrderValidationError(
      'INSUFFICIENT_CASH',
      `O ${register.registerName} tem só ${formatBRL(expected)} em dinheiro. Registre um reforço (suprimento) antes de devolver ${formatBRL(amountBrl)}.`,
      409,
    );
  }
  tx.update(register.ref, {
    expectedCashBrl: roundBrl(expected + cashBrl),
    ...(undoneSaleBrl === undefined ? {} : withoutSale(register, undoneSaleBrl)),
    movements: withMovement(register.movements, {
      id: makeServerId('rmov'),
      type,
      amountBrl,
      ...(paymentMethod ? { paymentMethod } : {}),
      note: note.slice(0, 160),
      actorUid: actor.uid,
      actorName: actor.name,
      createdAtIso: new Date().toISOString(),
    }),
    updatedAt: FieldValue.serverTimestamp(),
  });
}

export interface CounterUndo {
  /** O que a loja precisa fazer com o dinheiro, em uma frase. */
  message: string;
  /** O dinheiro já saiu do caixa nesta operação. */
  isRefunded: boolean;
  apply: () => void;
}

/** Desfaz o dinheiro de uma venda do balcão. Primeiro só lê; `apply` grava, depois das outras leituras da transação. */
export async function prepareCounterUndo(
  db: Firestore,
  tx: Transaction,
  input: { storeId: string; orderId: string; order: StoreOrder; registerSessionId?: string; actor: Actor },
): Promise<CounterUndo> {
  const { storeId, orderId, order, registerSessionId, actor } = input;
  const open = await readOpenRegisters(db, tx, storeId);
  const saleRegister = open.find((register) => register.id === order.registerSessionId);
  const entrySnap = order.paymentMethod === 'a_prazo'
    ? (await tx.get(db.collection(`stores/${storeId}/financialEntries`).where('saleId', '==', orderId))).docs[0]
    : undefined;
  const entry = entrySnap?.data() as FinancialEntry | undefined;
  const amountBrl = roundBrl(order.totalBrl);
  const total = formatBRL(amountBrl);
  const note = `Venda ${order.orderNumber} desfeita`;

  if (entrySnap && entry && entry.status !== 'pago') {
    const credit = entry.customerId ? await readCustomerCredit(db, tx, storeId, entry.customerId) : null;
    return {
      message: `${total} saíram da caderneta do cliente.`,
      isRefunded: false,
      apply: () => {
        tx.delete(entrySnap.ref);
        if (credit?.customer) {
          tx.update(credit.customerRef, { creditBalance: roundBrl(Math.max(0, credit.openBrl - amountBrl)), updatedAt: FieldValue.serverTimestamp() });
        }
        if (saleRegister) moveRegisterCash(tx, saleRegister, { type: 'estorno', amountBrl, paymentMethod: 'crediario', note, actor, undoneSaleBrl: amountBrl });
      },
    };
  }

  // O fiado já pago fica no histórico, marcado: sem a marca, o dinheiro devolvido seguia contando como receita.
  const markRefunded = () => {
    if (entrySnap) tx.update(entrySnap.ref, { refundedAt: getCalendarDateSaoPaulo(), updatedAt: FieldValue.serverTimestamp() });
  };
  const paidWith = entry?.paymentMethod ?? order.paymentMethod;
  if (paidWith !== 'dinheiro') {
    return {
      message: `Devolva ${total} ao cliente: Pix e cartão não voltam sozinhos.`,
      isRefunded: false,
      apply: () => {
        markRefunded();
        if (saleRegister) moveRegisterCash(tx, saleRegister, { type: 'estorno', amountBrl, paymentMethod: paidWith === 'pix' || paidWith === 'debito' ? paidWith : 'credito', note, actor, undoneSaleBrl: amountBrl });
      },
    };
  }
  const register = pickRegister(open, [registerSessionId, order.registerSessionId]);
  return {
    message: `${total} saíram do ${register.registerName}: entregue o dinheiro ao cliente.`,
    isRefunded: true,
    apply: () => {
      markRefunded();
      const isSameRegister = register.id === saleRegister?.id;
      moveRegisterCash(tx, register, { type: 'estorno', amountBrl, paymentMethod: 'dinheiro', note, actor, ...(isSameRegister ? { undoneSaleBrl: amountBrl } : {}) });
      if (saleRegister && !isSameRegister) tx.update(saleRegister.ref, { ...withoutSale(saleRegister, amountBrl), updatedAt: FieldValue.serverTimestamp() });
    },
  };
}
