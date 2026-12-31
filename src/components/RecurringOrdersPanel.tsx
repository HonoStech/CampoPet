import React, { useCallback, useEffect, useState } from 'react';
import { collection, doc, query, serverTimestamp, updateDoc, where } from 'firebase/firestore';
import { classifyError } from '../lib/errorHandling.ts';
import { db } from '../lib/firebase.ts';
import { trackedGetDocs } from '../lib/queryMetrics.ts';
import { addDaysIsoDate, formatDateBR, todayIsoDate } from '../lib/utils.ts';
import type { RecurringSubscription } from '../types/domain.ts';
import { CARD, DANGER, SECONDARY, TEXT, TITLE } from './fiscal/panel.ts';

interface RecurringOrdersPanelProps {
  storeId: string;
}

/** Clientes que pediram recompra na loja virtual. O pedido não nasce sozinho: a loja combina a entrega e marca como atendida. */
export const RecurringOrdersPanel: React.FC<RecurringOrdersPanelProps> = ({ storeId }) => {
  const [items, setItems] = useState<RecurringSubscription[]>([]);
  const [busyId, setBusyId] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const snap = await trackedGetDocs(query(collection(db, 'stores', storeId, 'subscriptions'), where('status', '==', 'ativa')), {
      module: 'orders',
      logicalPath: 'stores/{storeId}/subscriptions',
    });
    const found = snap.docs.map((d) => ({ ...(d.data() as Omit<RecurringSubscription, 'id'>), id: d.id }));
    setItems(found.sort((a, b) => a.nextDeliveryDate.localeCompare(b.nextDeliveryDate)));
  }, [storeId]);

  useEffect(() => {
    setItems([]);
    load().catch((err: unknown) => setErrorMsg(classifyError(err).userMessage));
  }, [load]);

  const save = async (item: RecurringSubscription, changes: Partial<Pick<RecurringSubscription, 'status' | 'nextDeliveryDate'>>) => {
    setBusyId(item.id);
    setErrorMsg(null);
    try {
      await updateDoc(doc(db, 'stores', storeId, 'subscriptions', item.id), { ...changes, updatedAt: serverTimestamp() });
      await load();
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setBusyId('');
    }
  };

  const markServed = (item: RecurringSubscription) => {
    const today = todayIsoDate();
    const from = item.nextDeliveryDate > today ? item.nextDeliveryDate : today;
    return save(item, { nextDeliveryDate: addDaysIsoDate(from, item.frequencyDays) });
  };

  const cancel = async (item: RecurringSubscription) => {
    if (!window.confirm(`Cancelar a compra recorrente de ${item.customerName} (${item.productName})? O cliente vê o cancelamento na loja virtual.`)) return;
    await save(item, { status: 'cancelada' });
  };

  if (items.length === 0 && !errorMsg) return null;
  const today = todayIsoDate();
  return (
    <section aria-label="Compras recorrentes" className={`${CARD} space-y-3 text-[#2C3618] dark:text-[#F4F1E6]`}>
      <div>
        <h2 className={TITLE}>Compras recorrentes ({items.length})</h2>
        <p className={TEXT}>O sistema não cria o pedido sozinho. Combine a entrega com o cliente, registre a venda e marque como atendida.</p>
      </div>
      {errorMsg && (
        <p role="alert" className="text-xs font-medium text-rose-700 dark:text-rose-300">
          {errorMsg}
        </p>
      )}
      <ul className="divide-y divide-[#DFD6BE]/60 dark:divide-[#323A27]/60">
        {items.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs">
            <span className="min-w-0">
              <strong>{item.customerName}</strong>
              {item.petName && ` (${item.petName})`}: {item.quantity} × {item.productName}, {item.variantLabel}
              <span className={`block ${item.nextDeliveryDate <= today ? 'font-semibold text-[#964427] dark:text-[#F0997B]' : ''}`}>
                {item.nextDeliveryDate <= today ? 'Combinar desde' : 'Combinar em'} {formatDateBR(item.nextDeliveryDate)}, a cada {item.frequencyDays} dias
              </span>
            </span>
            <span className="flex flex-wrap gap-2">
              <button type="button" disabled={busyId !== ''} onClick={() => void markServed(item)} className={SECONDARY}>
                Marcar como atendida
              </button>
              <button type="button" disabled={busyId !== ''} onClick={() => void cancel(item)} className={DANGER}>
                Cancelar
              </button>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
};
