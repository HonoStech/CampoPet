import React, { useState } from 'react';
import type { OutboxTransactionRecord } from '../lib/offlineDb.ts';
import { formatBRL } from '../lib/utils.ts';
import { countLabel, formatDateTimeBR, PRIMARY, SECONDARY, TEXT, TITLE } from './fiscal/panel.ts';

interface PendingSalesPanelProps {
  sales: OutboxTransactionRecord[];
  canSend: boolean;
  isSending: boolean;
  onSend: () => void;
  onDiscard: (clientTransactionId: string) => void;
}

/** Vendas guardadas neste aparelho, com o motivo de cada uma ainda não ter entrado no sistema. */
export function PendingSalesPanel({ sales, canSend, isSending, onSend, onDiscard }: PendingSalesPanelProps) {
  const [discardingId, setDiscardingId] = useState('');
  return (
    <section aria-label="Vendas a enviar" className="space-y-3 border-b border-[#DFD6BE] bg-[#FFFDF7] p-4 dark:border-[#323A27] dark:bg-[#1D2218]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className={TITLE}>{countLabel(sales.length, 'venda guardada', 'vendas guardadas')} neste aparelho</h2>
          <p className={TEXT}>Elas só entram no estoque, no caixa e nas notas depois de enviadas. Não limpe os dados do navegador antes disso.</p>
        </div>
        <button type="button" disabled={!canSend || isSending} onClick={onSend} className={PRIMARY}>
          {isSending ? 'Enviando...' : 'Enviar agora'}
        </button>
      </div>
      <ul className="divide-y divide-[#DFD6BE] dark:divide-[#323A27]">
        {sales.map((sale) => (
          <li key={sale.clientTransactionId} className="flex flex-wrap items-start justify-between gap-2 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]">
            <div className="min-w-0 flex-1">
              <p className="font-semibold tabular-nums">
                {formatDateTimeBR(sale.createdAtIso)} · {formatBRL(sale.totalBrl)} · {countLabel(sale.itemsCount, 'item', 'itens')}
              </p>
              <p className={sale.status === 'error' ? 'text-[#964427] dark:text-[#F0997B]' : TEXT}>
                {sale.lastError || 'Esperando a internet.'}
              </p>
              {discardingId === sale.clientTransactionId && (
                <p className="mt-1">Tirar da lista apaga esta venda: ela não entra no estoque nem no caixa.</p>
              )}
            </div>
            {sale.status === 'error' &&
              (discardingId === sale.clientTransactionId ? (
                <span className="flex gap-2">
                  <button type="button" disabled={isSending} onClick={() => onDiscard(sale.clientTransactionId)} className={SECONDARY}>
                    Apagar a venda
                  </button>
                  <button type="button" onClick={() => setDiscardingId('')} className={SECONDARY}>
                    Voltar
                  </button>
                </span>
              ) : (
                <button type="button" disabled={isSending} onClick={() => setDiscardingId(sale.clientTransactionId)} className={SECONDARY}>
                  Tirar da lista
                </button>
              ))}
          </li>
        ))}
      </ul>
    </section>
  );
}
