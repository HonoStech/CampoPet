import { buildOutboxSyncPayload, type OutboxTransactionRecord } from './offlineDb.ts';
import { formatBRL, roundBrl } from './utils.ts';

/** Vendas guardadas no aparelho que ainda entrariam neste caixa. Fechar antes delas mostra uma sobra que não existe. */
export function findUnsentSales(sales: OutboxTransactionRecord[], registerId: string, openRegisterIds: string[]): OutboxTransactionRecord[] {
  return sales.filter((sale) => sale.status !== 'synced' && buildOutboxSyncPayload(sale, openRegisterIds, registerId)?.registerSessionId === registerId);
}

export function unsentCashBrl(sales: OutboxTransactionRecord[]): number {
  return roundBrl(sales.reduce((sum, sale) => sum + (sale.payload.paymentMethod === 'dinheiro' ? sale.totalBrl : 0), 0));
}

/** O servidor guarda só o começo do texto: o que explica a diferença vem antes do nome. */
export function closingNote(actorName: string, unsentSales: OutboxTransactionRecord[]): string {
  const checkedBy = `Conferência de fechamento por ${actorName}`;
  if (unsentSales.length === 0) return checkedBy;
  return `Fechado com ${unsentSales.length} ${unsentSales.length === 1 ? 'venda não enviada' : 'vendas não enviadas'} (${formatBRL(unsentCashBrl(unsentSales))} em dinheiro). ${checkedBy}`;
}

type Run = () => Promise<void>;

/**
 * Um envio por vez. Quem pede o mesmo envio espera o que está em andamento. Se algo mudou desde que ele começou, como
 * um caixa aberto, o pedido vem com outra função e roda logo depois.
 */
export function joinRun(running: { current: { run: Run; done: Promise<void> } | null }, run: Run): Promise<void> {
  const ongoing = running.current;
  if (ongoing?.run === run) return ongoing.done;
  const previous = ongoing ? ongoing.done.catch(() => undefined) : Promise.resolve();
  const done = previous.then(run).finally(() => {
    if (running.current?.done === done) running.current = null;
  });
  running.current = { run, done };
  return done;
}
