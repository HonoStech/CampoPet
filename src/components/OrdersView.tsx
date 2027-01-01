import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  FileSpreadsheet,
  MapPin,
  Package,
  Phone,
  Search,
  ShoppingBag,
  Truck,
  XCircle,
} from 'lucide-react';
import { pollCheckoutIntentStatusViaServer, updateOrderStatusViaServer } from '../lib/apiClient.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { needsRecipientReview, type OrderNoteRecipient } from '../lib/fiscalEmission.ts';
import { isCounterSale as isCounterOrder, unpaidOrderDeadline } from '../lib/orderDomain.ts';
import { refreshProblem } from '../lib/afterSave.ts';
import { formatBRL, formatDateBR, formatDateTimeBR, formatKg, lineTotalBrl, textFilter } from '../lib/utils.ts';
import {
  ORDER_STATUS_LABELS,
  type FiscalDocumentStatus,
  type OrderLineItem,
  type OrderStatus,
  type StoreOrder,
} from '../types/domain.ts';
import { WARNING } from './fiscal/panel.ts';
import { OrderNoteModal } from './OrderNoteModal.tsx';
import { RecurringOrdersPanel } from './RecurringOrdersPanel.tsx';
import { RegisterSelect } from './RegisterSelect.tsx';
import { usePrivacy } from './Privacy.tsx';

interface OrdersViewProps {
  storeId: string;
  orders: StoreOrder[];
  canIssueFiscal?: boolean;
  readOnly?: boolean;
  /** Proprietário e gerente desfazem venda do balcão. */
  canUndoSale?: boolean;
  hasMoreOrders?: boolean;
  loadingMoreOrders?: boolean;
  onLoadMoreOrders?: () => void;
  /** Devolve a situação da nota para o operador; null quando a ação foi tratada fora daqui. */
  onIssueFiscalForOrder?: (order: StoreOrder, recipient?: OrderNoteRecipient) => Promise<string | null>;
  onRefresh: () => Promise<void>;
}

/** Situações de pagamento que pedem uma ação da loja. */
const PAYMENT_ALERTS: Record<string, string | undefined> = {
  refund_required: 'Pedido pago e cancelado: devolva o dinheiro',
  paid_after_cancel: 'Pago depois do cancelamento: devolva o dinheiro',
  duplicate_payment: 'Pago duas vezes: devolva uma das cobranças',
  amount_mismatch: 'Valor recebido menor que o cobrado',
};

const NOTE_STATUS_LABELS: Record<FiscalDocumentStatus, string> = {
  authorized: 'nota emitida',
  processing: 'nota aguardando a SEFAZ',
  pending_contingency: 'nota ainda sem resposta da SEFAZ',
  canceled: 'nota cancelada',
  rejected: 'nota recusada',
  inutilized: 'sem nota',
};

function noteLabel(order: StoreOrder): string {
  if (order.fiscalDocId) return ` · ${order.fiscalDocStatus ? NOTE_STATUS_LABELS[order.fiscalDocStatus] : 'com nota'}`;
  const isWaiting = order.fiscalQueuedAt && !order.fiscalNoteDismissed && order.status !== 'cancelado';
  return isWaiting ? ' · nota pendente, veja no Hub Fiscal' : '';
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
  canIssueFiscal = false,
  readOnly = false,
  canUndoSale = false,
  hasMoreOrders = false,
  loadingMoreOrders = false,
  onLoadMoreOrders,
  onIssueFiscalForOrder,
  onRefresh,
}) => {
  const privacy = usePrivacy();
  const [statusFilter, setStatusFilter] = useState<'ALL' | OrderStatus>('ALL');
  const [searchTerm, setSearchTerm] = useState('');
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [cancelConfirmId, setCancelConfirmId] = useState<string | null>(null);
  /** Caixa de onde sai o dinheiro da venda desfeita. */
  const [refundRegisterId, setRefundRegisterId] = useState('');
  /** Pedido de entrega à espera do CPF e do endereço para a nota. */
  const [noteOrder, setNoteOrder] = useState<StoreOrder | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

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
    const matches = textFilter(searchTerm);
    return orders.filter(
      (ord) =>
        (statusFilter === 'ALL' || ord.status === statusFilter) &&
        matches(ord.orderNumber, ord.customerName, ord.customerPhone, ord.itemsSummary),
    );
  }, [orders, statusFilter, searchTerm]);

  /** O que já foi gravado continua valendo se a tela não atualizar: a falha entra no fim do aviso. */
  const refreshScreen = async () => {
    const problem = await refreshProblem(onRefresh);
    if (problem) setFeedback((shown) => (shown ?? '') + problem);
  };

  const handleUpdateStatus = async (order: StoreOrder, nextStatus: OrderStatus) => {
    if (readOnly) return;
    setUpdatingId(order.id);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const { fiscalMessage, moneyMessage } = await updateOrderStatusViaServer(order.id, storeId, nextStatus, refundRegisterId || undefined);
      setCancelConfirmId(null);
      const outcome = moneyMessage
        ? `Venda ${order.orderNumber} desfeita. ${moneyMessage}`
        : nextStatus === 'cancelado' && order.paymentStatus === 'paid'
          ? `Pedido ${order.orderNumber} cancelado. O pagamento de ${formatBRL(order.totalBrl)} não volta sozinho: devolva o valor ao cliente.`
          : `Pedido ${order.orderNumber} atualizado para "${ORDER_STATUS_LABELS[nextStatus]}".`;
      setFeedback([outcome, fiscalMessage].filter(Boolean).join(' '));
      await refreshScreen();
    } catch (err) {
      const classified = classifyError(err);
      setErrorMsg(err instanceof Error ? err.message : classified.userMessage);
    } finally {
      setUpdatingId(null);
    }
  };

  const handleCheckPix = async (order: StoreOrder) => {
    if (!order.paymentIntentId) return;
    setUpdatingId(order.id);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const { status } = await pollCheckoutIntentStatusViaServer(storeId, order.paymentIntentId);
      setFeedback(
        status === 'paid'
          ? `Pix do pedido ${order.orderNumber} confirmado.`
          : `O Pix do pedido ${order.orderNumber} ainda não foi confirmado pela Efí.`,
      );
      if (status !== 'pending') await refreshScreen();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : classifyError(err).userMessage);
    } finally {
      setUpdatingId(null);
    }
  };

  const handleIssueFiscal = async (order: StoreOrder, recipient?: OrderNoteRecipient) => {
    if (readOnly || !onIssueFiscalForOrder) return;
    if (!recipient && needsRecipientReview(order)) {
      setErrorMsg(null);
      setNoteOrder(order);
      return;
    }
    setUpdatingId(order.id);
    setFeedback(null);
    setErrorMsg(null);
    try {
      setFeedback(await onIssueFiscalForOrder(order, recipient));
      // Se falhar, a janela continua aberta com o que foi digitado.
      setNoteOrder(null);
    } catch (err) {
      const classified = classifyError(err);
      setErrorMsg(err instanceof Error ? err.message : classified.userMessage);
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
          <h1 className="text-2xl font-bold text-[#2C3618] dark:text-[#F4F1E6]">
            Pedidos Recebidos
          </h1>
          <p className="mt-1 text-sm text-[#4E5C2E] dark:text-[#B4BEA3]">
            Aceite pedidos do catálogo digital, acompanhe a separação e finalize entrega ou retirada no balcão.
          </p>
        </div>
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5">
          <p className="text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">Total de pedidos</p>
          <p className="mt-2 text-2xl font-bold text-[#2C3618] dark:text-[#F4F1E6] tabular-nums">
            {orders.length}
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">Pedidos sincronizados</p>
        </div>

        <div className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5">
          <p className="text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">Aguardando aceite</p>
          <p className="mt-2 text-2xl font-bold text-[#964427] dark:text-[#E5987C] tabular-nums">
            {pendingAcceptCount}
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">Novos pedidos na fila</p>
        </div>

        <div className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5">
          <p className="text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">Em separação / rota</p>
          <p className="mt-2 text-2xl font-bold text-[#3D4C20] dark:text-[#A9C27B] tabular-nums">
            {activeProgressCount}
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">Em andamento na loja</p>
        </div>

        <div className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5">
          <p className="text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">Volume em pedidos</p>
          <p className="mt-2 text-2xl font-bold text-[#2C3618] dark:text-[#F4F1E6] tabular-nums">
            {formatBRL(totalOrdersRevenue)}
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">Exceto cancelados</p>
        </div>
      </div>

      {feedback && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-[#556B2F]/30 bg-[#EBF0DB] dark:bg-[#232D1B] px-4 py-3 text-sm text-[#3D4C20] dark:text-[#C8DDA2]">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            {feedback}
          </span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-xs font-medium hover:underline cursor-pointer"
          >
            Fechar
          </button>
        </div>
      )}

      {errorMsg && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-[#964427]/35 bg-[#F8E9DF] dark:bg-[#341E17] px-4 py-3 text-sm text-[#964427] dark:text-[#F2A990]">
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="text-xs font-medium cursor-pointer"
          >
            Fechar
          </button>
        </div>
      )}

      {!readOnly && <RecurringOrdersPanel storeId={storeId} />}

      {/* Filtros */}
      <div className="space-y-3">
        <div className="relative max-w-md">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#687745]" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Buscar por número, cliente, telefone ou item..."
            className="w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] py-2 pl-9 pr-3 text-sm text-[#2C3618] dark:text-[#F4F1E6] placeholder:text-[#687745]"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1 rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-1.5">
          {FILTER_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setStatusFilter(tab.id)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                statusFilter === tab.id
                  ? 'bg-[#3D4C20] text-[#FFFDF7]'
                  : 'text-[#4E5C2E] dark:text-[#B4BEA3] hover:bg-[#F1EBDB] dark:hover:bg-[#272E20]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Lista de pedidos */}
      {filteredOrders.length === 0 ? (
        <div className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-8 text-center">
          <ShoppingBag className="mx-auto h-8 w-8 text-[#687745]" />
          <p className="mt-2 text-sm font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
            Nenhum pedido encontrado neste filtro
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
            Quando um pedido for registrado pelo PDV Balcão ou catálogo digital, ele aparecerá aqui.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {filteredOrders.map((ord) => {
            const lines = parseLineItems(ord.itemsPayload);
            const busy = updatingId === ord.id;
            const isConfirmingCancel = cancelConfirmId === ord.id;
            const isCounterSale = isCounterOrder(ord);
            const deadline = unpaidOrderDeadline(ord);

            return (
              <article
                key={ord.id}
                className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5 space-y-4"
              >
                <div className="flex flex-col gap-3 border-b border-[#DFD6BE] dark:border-[#323A27] pb-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6] tabular-nums">
                      <span>{ord.orderNumber}</span>
                      <span aria-hidden="true" className="text-[#687745]">
                        ·
                      </span>
                      <span className="font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                        {formatDateBR(ord.orderDate)}
                      </span>
                      {ord.isRecurring && (
                        <>
                          <span aria-hidden="true" className="text-[#687745]">
                            ·
                          </span>
                          <span className="text-xs font-medium text-[#3D4C20] dark:text-[#A9C27B]">
                            Recorrente ({ord.frequencyDays} dias)
                          </span>
                        </>
                      )}
                    </div>
                    <p className="text-sm font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                      {ord.customerName}
                    </p>
                    <div className="flex flex-wrap items-center gap-3 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                      {ord.customerPhone && (
                        <span className="inline-flex items-center gap-1">
                          <Phone className="h-3.5 w-3.5" />
                          {privacy.phone(ord.customerPhone)}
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
                        · {ord.fulfillmentType === 'retirada' ? ord.deliveryAddress : privacy.address(ord.deliveryAddress)}
                      </span>
                    </div>
                  </div>

                  <div className="text-left sm:text-right shrink-0 space-y-1">
                    {PAYMENT_ALERTS[ord.mpPaymentStatusDetail || ''] && (
                      <p className="rounded bg-[#FBE9E2] px-2 py-1 text-[11px] font-bold text-[#8A2F12] dark:bg-[#3A1D13] dark:text-[#F0B09A]">
                        {PAYMENT_ALERTS[ord.mpPaymentStatusDetail || '']}
                      </p>
                    )}
                    <p
                      className={`text-xs font-bold ${
                        ord.status === 'entregue' || ord.status === 'pronto_retirada'
                          ? 'text-[#3D4C20] dark:text-[#A9C27B]'
                          : ord.status === 'cancelado'
                            ? 'text-[#964427] dark:text-[#E5987C]'
                            : ord.status === 'aguardando_pagamento'
                              ? 'text-[#964427] dark:text-[#E5987C]'
                              : 'text-[#8C5310] dark:text-[#E3B369]'
                      }`}
                    >
                      {ORDER_STATUS_LABELS[ord.status]}
                    </p>
                    <p className="text-base font-bold text-[#2C3618] dark:text-[#F4F1E6] tabular-nums">
                      {formatBRL(ord.totalBrl)}
                    </p>
                    <p className="text-[11px] uppercase text-[#4E5C2E] dark:text-[#B4BEA3]">
                      Pagamento: {ord.paymentMethod}
                      {ord.paymentStatus === 'paid' ? ' · pago' : ''}
                      {noteLabel(ord)}
                    </p>
                  </div>
                </div>

                {/* Itens do pedido */}
                {lines.length > 0 ? (
                  <div className="divide-y divide-[#DFD6BE] dark:divide-[#323A27] rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FAF6EC] dark:bg-[#161A12] px-3.5">
                    {lines.map((line, idx) => (
                      <div
                        key={`${ord.id}_${line.variantId}_${idx}`}
                        className="flex items-center justify-between gap-3 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <span className="font-semibold text-[#2C3618] dark:text-[#F4F1E6] tabular-nums">
                            {line.isBulk ? formatKg(line.qty) : `${line.qty}x`}
                          </span>{' '}
                          <span className="font-medium text-[#2C3618] dark:text-[#F4F1E6]">
                            {line.productName}
                          </span>{' '}
                          <span className="text-[#4E5C2E] dark:text-[#B4BEA3]">({line.label})</span>
                        </div>
                        <span className="shrink-0 font-semibold text-[#2C3618] dark:text-[#F4F1E6] tabular-nums">
                          {formatBRL(lineTotalBrl(line.qty, line.unitPrice))}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-[#2C3618] dark:text-[#F4F1E6]">{ord.itemsSummary}</p>
                )}

                {ord.reviewNote && <p className={WARNING}>Confira: {ord.reviewNote}</p>}
                {deadline && (
                  <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                    O cliente pode pagar até {formatDateTimeBR(deadline.payUntilMs)}. Sem pagamento, o pedido é cancelado sozinho e os produtos voltam ao estoque. Se o
                    dinheiro já caiu na conta da loja, aceite o pedido.
                  </p>
                )}
                {ord.cancelReason === 'unpaid' && <p className={WARNING}>Cancelado pelo sistema: o pagamento não chegou no prazo.</p>}

                {/* Controles de status e fiscal */}
                {!readOnly &&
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

                        {ord.paymentProvider === 'efi' &&
                          ord.paymentMethod === 'pix' &&
                          ord.paymentIntentId &&
                          ord.paymentStatus === 'pending' && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleCheckPix(ord)}
                              className="rounded-lg border border-[#3D4C20]/35 px-3 py-2 text-xs font-semibold text-[#3D4C20] dark:text-[#C8DDA2] disabled:opacity-60 cursor-pointer whitespace-nowrap"
                            >
                              Conferir Pix
                            </button>
                          )}

                        {canIssueFiscal && onIssueFiscalForOrder && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleIssueFiscal(ord)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-[#3D4C20]/35 bg-[#EBF0DB] dark:bg-[#232D1B] px-3 py-2 text-xs font-semibold text-[#3D4C20] dark:text-[#C8DDA2] hover:opacity-90 cursor-pointer whitespace-nowrap"
                          >
                            <FileSpreadsheet className="h-3.5 w-3.5" />
                            {ord.fiscalDocId ? 'Conferir / reenviar nota' : 'Emitir nota'}
                          </button>
                        )}
                      </div>

                      {(ord.status !== 'entregue' || (canUndoSale && isCounterSale)) && (
                        !isConfirmingCancel ? (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              setRefundRegisterId('');
                              setCancelConfirmId(ord.id);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-[#B55835]/30 bg-[#F8E9DF] dark:bg-[#341E17] px-3 py-1.5 text-xs font-medium text-[#964427] dark:text-[#F2A990] cursor-pointer whitespace-nowrap"
                          >
                            <XCircle className="h-3.5 w-3.5" />
                            {isCounterSale ? 'Desfazer venda' : 'Cancelar pedido'}
                          </button>
                        ) : (
                          <div className="flex flex-wrap items-end gap-2">
                            {isCounterSale && ord.paymentStatus === 'paid' && ['dinheiro', 'a_prazo'].includes(ord.paymentMethod) && (
                              <RegisterSelect storeId={storeId} label="Devolver o dinheiro pelo caixa" value={refundRegisterId} onChange={setRefundRegisterId} />
                            )}
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleUpdateStatus(ord, 'cancelado')}
                              className="rounded-lg bg-[#964427] px-3 py-1.5 text-xs font-semibold text-[#FFFDF7] cursor-pointer whitespace-nowrap"
                            >
                              {isCounterSale ? 'Desfazer: estoque e dinheiro voltam' : 'Confirmar cancelamento'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setCancelConfirmId(null)}
                              className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] px-2.5 py-1.5 text-xs text-[#2C3618] dark:text-[#F4F1E6] cursor-pointer whitespace-nowrap"
                            >
                              Voltar
                            </button>
                          </div>
                        )
                      )}
                    </div>
                  )}

                {ord.status === 'entregue' && (
                  <p className="flex items-center gap-1.5 text-xs font-medium text-[#3D4C20] dark:text-[#A9C27B]">
                    <Clock className="h-3.5 w-3.5" />
                    Pedido concluído.
                  </p>
                )}
              </article>
            );
          })}

          {hasMoreOrders && onLoadMoreOrders && (
            <div className="flex justify-center pt-2">
              <button
                type="button"
                disabled={loadingMoreOrders}
                onClick={() => onLoadMoreOrders()}
                className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-5 py-2 text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#F1EBDB] dark:hover:bg-[#272E20] disabled:opacity-60 cursor-pointer"
              >
                {loadingMoreOrders ? 'Carregando...' : 'Carregar mais pedidos anteriores'}
              </button>
            </div>
          )}
        </div>
      )}
      {noteOrder && (
        <OrderNoteModal
          order={noteOrder}
          busy={updatingId !== null}
          errorMsg={errorMsg}
          onClose={() => setNoteOrder(null)}
          onSubmit={(recipient) => void handleIssueFiscal(noteOrder, recipient)}
        />
      )}
    </div>
  );
};
