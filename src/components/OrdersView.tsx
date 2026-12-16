import React, { useMemo, useState } from 'react';
import { doc, serverTimestamp, updateDoc } from 'firebase/firestore';
import {
  CheckCircle2,
  Clock,
  MapPin,
  Package,
  Phone,
  Search,
  ShoppingBag,
  Truck,
  XCircle,
} from 'lucide-react';
import { db, handleFirestoreError, OperationType } from '../lib/firebase.ts';
import { formatBRL, formatDateBR, formatKg } from '../lib/utils.ts';
import {
  ORDER_STATUS_LABELS,
  type OrderLineItem,
  type OrderStatus,
  type StoreOrder,
} from '../types/domain.ts';

interface OrdersViewProps {
  storeId: string;
  orders: StoreOrder[];
  readOnly?: boolean;
  onRefresh: () => Promise<void>;
}

const FILTER_TABS: { id: 'ALL' | OrderStatus; label: string }[] = [
  { id: 'ALL', label: 'Todos' },
  { id: 'aguardando_pagamento', label: 'Novos / Aguardando' },
  { id: 'em_preparo', label: 'Em separação' },
  { id: 'saiu_entrega', label: 'Saiu para entrega' },
  { id: 'pronto_retirada', label: 'Pronto p/ retirada' },
  { id: 'entregue', label: 'Entregues' },
  { id: 'cancelado', label: 'Cancelados' },
];

export const OrdersView: React.FC<OrdersViewProps> = ({
  storeId,
  orders,
  readOnly = false,
  onRefresh,
}) => {
  const [statusFilter, setStatusFilter] = useState<'ALL' | OrderStatus>('ALL');
  const [searchTerm, setSearchTerm] = useState('');
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [cancelConfirmId, setCancelConfirmId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const pendingAcceptCount = orders.filter(
    (o) => o.status === 'aguardando_pagamento',
  ).length;
  const activeProgressCount = orders.filter(
    (o) =>
      o.status === 'em_preparo' ||
      o.status === 'pronto_retirada' ||
      o.status === 'saiu_entrega',
  ).length;
  const totalOrdersRevenue = orders
    .filter((o) => o.status !== 'cancelado')
    .reduce((sum, o) => sum + (o.totalBrl || 0), 0);

  const filteredOrders = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return orders.filter((ord) => {
      if (statusFilter !== 'ALL' && ord.status !== statusFilter) return false;
      if (!q) return true;
      return (
        ord.orderNumber.toLowerCase().includes(q) ||
        ord.customerName.toLowerCase().includes(q) ||
        ord.customerPhone.toLowerCase().includes(q) ||
        ord.itemsSummary.toLowerCase().includes(q)
      );
    });
  }, [orders, statusFilter, searchTerm]);

  const handleUpdateStatus = async (order: StoreOrder, nextStatus: OrderStatus) => {
    if (readOnly) return;
    setUpdatingId(order.id);
    setFeedback(null);
    try {
      await updateDoc(doc(db, 'stores', storeId, 'orders', order.id), {
        status: nextStatus,
        updatedAt: serverTimestamp(),
      });
      setCancelConfirmId(null);
      setFeedback(
        `Pedido ${order.orderNumber} atualizado para "${ORDER_STATUS_LABELS[nextStatus]}".`,
      );
      await onRefresh();
    } catch (err) {
      handleFirestoreError(
        err,
        OperationType.UPDATE,
        `stores/${storeId}/orders/${order.id}`,
      );
    } finally {
      setUpdatingId(null);
    }
  };

  const parseLineItems = (payload: string): OrderLineItem[] => {
    try {
      const parsed = JSON.parse(payload || '[]');
      return Array.isArray(parsed) ? (parsed as OrderLineItem[]) : [];
    } catch {
      return [];
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-[#2C3618]">
            Pedidos Recebidos
          </h1>
          <p className="mt-1 text-sm text-[#4E5C2E]">
            Aceite novos pedidos da loja on-line, acompanhe a separação e informe quando sair para entrega ou ficar pronto para retirada.
          </p>
        </div>
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          <p className="text-xs font-medium text-[#4E5C2E]">Total de pedidos</p>
          <p className="mt-2 text-2xl font-bold text-[#2C3618] tabular-nums">
            {orders.length}
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E]">Pedidos sincronizados</p>
        </div>

        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          <p className="text-xs font-medium text-[#4E5C2E]">Aguardando aceite</p>
          <p className="mt-2 text-2xl font-bold text-[#964427] tabular-nums">
            {pendingAcceptCount}
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E]">Novos pedidos na fila</p>
        </div>

        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          <p className="text-xs font-medium text-[#4E5C2E]">Em separação / rota</p>
          <p className="mt-2 text-2xl font-bold text-[#3D4C20] tabular-nums">
            {activeProgressCount}
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E]">Em andamento na loja</p>
        </div>

        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          <p className="text-xs font-medium text-[#4E5C2E]">Volume em pedidos</p>
          <p className="mt-2 text-2xl font-bold text-[#2C3618] tabular-nums">
            {formatBRL(totalOrdersRevenue)}
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E]">Exceto cancelados</p>
        </div>
      </div>

      {feedback && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-[#556B2F]/30 bg-[#EBF0DB] px-4 py-3 text-sm text-[#3D4C20]">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            {feedback}
          </span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-xs font-medium text-[#4E5C2E] hover:text-[#2C3618] cursor-pointer"
          >
            Fechar
          </button>
        </div>
      )}

      {/* Filtros */}
      <div className="space-y-3">
        <div className="relative max-w-md">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#687745]" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Buscar por número, cliente, telefone ou item..."
            className="w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] py-2 pl-9 pr-3 text-sm text-[#2C3618] placeholder:text-[#687745]"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-1.5">
          {FILTER_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setStatusFilter(tab.id)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                statusFilter === tab.id
                  ? 'bg-[#3D4C20] text-[#FFFDF7]'
                  : 'text-[#4E5C2E] hover:bg-[#F1EBDB] hover:text-[#2C3618]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Lista de pedidos */}
      {filteredOrders.length === 0 ? (
        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center">
          <ShoppingBag className="mx-auto h-8 w-8 text-[#687745]" />
          <p className="mt-2 text-sm font-semibold text-[#2C3618]">
            Nenhum pedido encontrado neste filtro
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E]">
            Quando um cliente finalizar uma compra na loja on-line, o pedido aparece aqui e emite um alerta na tela.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {filteredOrders.map((ord) => {
            const lines = parseLineItems(ord.itemsPayload);
            const busy = updatingId === ord.id;
            const isConfirmingCancel = cancelConfirmId === ord.id;

            return (
              <article
                key={ord.id}
                className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 space-y-4"
              >
                <div className="flex flex-col gap-3 border-b border-[#DFD6BE] pb-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-sm font-bold text-[#2C3618] tabular-nums">
                      <span>{ord.orderNumber}</span>
                      <span aria-hidden="true" className="text-[#687745]">
                        ·
                      </span>
                      <span className="font-medium text-[#4E5C2E]">
                        {formatDateBR(ord.orderDate)}
                      </span>
                      {ord.isRecurring && (
                        <>
                          <span aria-hidden="true" className="text-[#687745]">
                            ·
                          </span>
                          <span className="text-xs font-medium text-[#3D4C20]">
                            Recorrente ({ord.frequencyDays} dias)
                          </span>
                        </>
                      )}
                    </div>
                    <p className="text-sm font-semibold text-[#2C3618]">
                      {ord.customerName}
                    </p>
                    <div className="flex flex-wrap items-center gap-3 text-xs text-[#4E5C2E]">
                      {ord.customerPhone && (
                        <span className="inline-flex items-center gap-1">
                          <Phone className="h-3.5 w-3.5" />
                          {ord.customerPhone}
                        </span>
                      )}
                      <span className="inline-flex items-center gap-1">
                        {ord.fulfillmentType === 'retirada' ? (
                          <MapPin className="h-3.5 w-3.5" />
                        ) : (
                          <Truck className="h-3.5 w-3.5" />
                        )}
                        {ord.fulfillmentType === 'retirada'
                          ? 'Retirada na loja'
                          : 'Entrega local'}{' '}
                        · {ord.deliveryAddress}
                      </span>
                    </div>
                  </div>

                  <div className="text-left sm:text-right shrink-0 space-y-1">
                    <p
                      className={`text-xs font-bold ${
                        ord.status === 'entregue' || ord.status === 'pronto_retirada'
                          ? 'text-[#3D4C20]'
                          : ord.status === 'cancelado'
                            ? 'text-[#964427]'
                            : ord.status === 'aguardando_pagamento'
                              ? 'text-[#964427]'
                              : 'text-[#8C5310]'
                      }`}
                    >
                      {ORDER_STATUS_LABELS[ord.status]}
                    </p>
                    <p className="text-base font-bold text-[#2C3618] tabular-nums">
                      {formatBRL(ord.totalBrl)}
                    </p>
                    <p className="text-[11px] uppercase text-[#4E5C2E]">
                      {ord.paymentMethod}
                    </p>
                  </div>
                </div>

                {/* Itens do pedido */}
                {lines.length > 0 ? (
                  <div className="divide-y divide-[#DFD6BE] rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3.5">
                    {lines.map((line, idx) => (
                      <div
                        key={`${ord.id}_${line.variantId}_${idx}`}
                        className="flex items-center justify-between gap-3 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <span className="font-semibold text-[#2C3618] tabular-nums">
                            {line.isBulk ? formatKg(line.qty) : `${line.qty}x`}
                          </span>{' '}
                          <span className="font-medium text-[#2C3618]">
                            {line.productName}
                          </span>{' '}
                          <span className="text-[#4E5C2E]">({line.label})</span>
                        </div>
                        <span className="shrink-0 font-semibold text-[#2C3618] tabular-nums">
                          {formatBRL(line.unitPrice * line.qty)}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-[#2C3618]">{ord.itemsSummary}</p>
                )}

                {/* Controles de status para o lojista */}
                {!readOnly &&
                  ord.status !== 'entregue' &&
                  ord.status !== 'cancelado' && (
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <div className="flex flex-wrap items-center gap-2">
                        {ord.status === 'aguardando_pagamento' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleUpdateStatus(ord, 'em_preparo')}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3.5 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 cursor-pointer whitespace-nowrap"
                          >
                            <Package className="h-3.5 w-3.5" />
                            Aceitar e iniciar separação
                          </button>
                        )}

                        {ord.status === 'em_preparo' &&
                          ord.fulfillmentType === 'entrega' && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleUpdateStatus(ord, 'saiu_entrega')}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3.5 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 cursor-pointer whitespace-nowrap"
                            >
                              <Truck className="h-3.5 w-3.5" />
                              Saiu para entrega
                            </button>
                          )}

                        {ord.status === 'em_preparo' &&
                          ord.fulfillmentType === 'retirada' && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleUpdateStatus(ord, 'pronto_retirada')}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3.5 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 cursor-pointer whitespace-nowrap"
                            >
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              Marcar pronto para retirada
                            </button>
                          )}

                        {(ord.status === 'saiu_entrega' ||
                          ord.status === 'pronto_retirada') && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleUpdateStatus(ord, 'entregue')}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3.5 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 cursor-pointer whitespace-nowrap"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Confirmar entrega / retirada
                          </button>
                        )}
                      </div>

                      {!isConfirmingCancel ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setCancelConfirmId(ord.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-[#B55835]/30 bg-[#F8E9DF] px-3 py-1.5 text-xs font-medium text-[#964427] hover:bg-[#F3DCCE] cursor-pointer whitespace-nowrap"
                        >
                          <XCircle className="h-3.5 w-3.5" />
                          Cancelar pedido
                        </button>
                      ) : (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleUpdateStatus(ord, 'cancelado')}
                            className="rounded-lg bg-[#964427] px-3 py-1.5 text-xs font-semibold text-[#FFFDF7] cursor-pointer whitespace-nowrap"
                          >
                            Confirmar cancelamento
                          </button>
                          <button
                            type="button"
                            onClick={() => setCancelConfirmId(null)}
                            className="rounded-lg border border-[#DFD6BE] px-2.5 py-1.5 text-xs text-[#2C3618] cursor-pointer whitespace-nowrap"
                          >
                            Voltar
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                {ord.status === 'entregue' && (
                  <p className="flex items-center gap-1.5 text-xs font-medium text-[#3D4C20]">
                    <Clock className="h-3.5 w-3.5" />
                    Pedido concluído.
                  </p>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
};
