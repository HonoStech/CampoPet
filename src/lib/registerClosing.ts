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

/** Quem pede enquanto outro envio está em andamento espera o mesmo envio, em vez de seguir sem ele. */
export function joinRun(running: { current: Promise<void> | null }, run: () => Promise<void>): Promise<void> {
  running.current ??= run().finally(() => {
    running.current = null;
  });
  return running.current;
}
