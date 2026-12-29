import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  DollarSign,
  Lock,
  Phone,
  Plus,
  X,
} from 'lucide-react';
import {
  ApiEntitlementError,
  createFinancialEntryViaServer,
  settleFinancialEntryViaServer,
} from '../lib/apiClient.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { daysUntil, formatBRL, formatDateBR, parseBrlInput, todayIsoDate } from '../lib/utils.ts';
import type { Customer, FinancialEntry, SettlePayment } from '../types/domain.ts';
import { CUSTOMER_SEARCH, SearchPicker } from './SearchPicker.tsx';
import { SettleEntryDialog } from './SettleEntryDialog.tsx';
import { LIST_STEP, ShowMore } from './ShowMore.tsx';

interface FinancialViewProps {
  storeId: string;
  entries: FinancialEntry[];
  customers: Customer[];
  hasCrediarioFeature?: boolean;
  hasFinancialFeature: boolean;
  onUpgradeClick: () => void;
  onEntitlementError: (err: ApiEntitlementError) => void;
  onRefresh: () => Promise<void>;
}

export const FinancialView: React.FC<FinancialViewProps> = ({
  storeId,
  entries,
  customers,
  hasCrediarioFeature = true,
  hasFinancialFeature,
  onUpgradeClick,
  onEntitlementError,
  onRefresh,
}) => {
  const [tab, setTab] = useState<'all' | 'receber' | 'pagar' | 'crediario' | 'repurchase'>(
    hasFinancialFeature ? 'all' : 'crediario',
  );
  const [modalOpen, setModalOpen] = useState(false);
  const [entryType, setEntryType] = useState<'receber' | 'pagar' | 'crediario'>(
    hasFinancialFeature ? 'receber' : 'crediario',
  );
  const [description, setDescription] = useState('');
  const [counterpartyName, setCounterpartyName] = useState('');
  const [customerId, setCustomerId] = useState('');
  const [settling, setSettling] = useState<FinancialEntry | null>(null);
  const [amountStr, setAmountStr] = useState('');
  const [dueDate, setDueDate] = useState(todayIsoDate());
  const [category, setCategory] = useState('Caderneta / Crediário');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [shownCount, setShownCount] = useState(LIST_STEP);

  useEffect(() => {
    if (!hasFinancialFeature) {
      setTab('crediario');
      setEntryType('crediario');
    } else if (tab === 'crediario') {
      setTab('all');
    }
  }, [hasFinancialFeature]);

  const summary = useMemo(() => {
    let openReceivable = 0;
    let openPayable = 0;
    let openCrediario = 0;
    let settledCrediario = 0;
    let settledNet = 0;

    for (const e of entries) {
      if (e.status === 'pago') {
        settledNet += e.type === 'pagar' ? -e.amountBrl : e.amountBrl;
        if (e.type === 'crediario') settledCrediario += e.amountBrl;
      } else {
        if (e.type === 'receber') openReceivable += e.amountBrl;
        if (e.type === 'pagar') openPayable += e.amountBrl;
        if (e.type === 'crediario') openCrediario += e.amountBrl;
      }
    }
    return { openReceivable, openPayable, openCrediario, settledCrediario, settledNet };
  }, [entries]);

  const repurchaseCandidates = useMemo(() => {
    const today = todayIsoDate();
    const openDebts = new Map<string, number>();
    for (const e of entries) {
      if (e.customerId && e.status !== 'pago') openDebts.set(e.customerId, (openDebts.get(e.customerId) ?? 0) + e.amountBrl);
    }
    return customers
      .filter((c) => !c.anonymized && Boolean(c.whatsapp))
      .map((c) => {
        const daysSince = c.lastPurchaseAt
          ? Math.max(0, -daysUntil(c.lastPurchaseAt, today))
          : 30;
        return { customer: c, daysSince, openDebt: openDebts.get(c.id) ?? 0 };
      })
      .filter((item) => item.daysSince >= 20 || item.openDebt > 0)
      .sort((a, b) => b.daysSince - a.daysSince);
  }, [customers, entries]);

  if (!hasCrediarioFeature && !hasFinancialFeature) {
    return (
      <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center dark:border-[#323A27] dark:bg-[#1D2218]">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-[#964427]/35 bg-[#F8E9DF] text-[#964427] dark:border-[#964427]/50 dark:bg-[#2F1D17] dark:text-[#F0997B]">
          <Lock className="h-5 w-5" />
        </div>
        <h1 className="mt-4 text-lg font-bold text-[#2C3618] dark:text-[#F4F1E6]">
          Módulo Financeiro, Crediário &amp; Recompra Preditiva
        </h1>
        <p className="mx-auto mt-2 max-w-lg text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
          Controle sua caderneta / crediário, contas a pagar/receber e fluxo de caixa diário.
        </p>
        <button
          type="button"
          onClick={onUpgradeClick}
          className="mt-5 inline-flex items-center gap-2 rounded-lg bg-[#3D4C20] px-5 py-2.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
        >
          Liberar Módulo Financeiro
        </button>
      </div>
    );
  }

  const visibleEntries = entries.filter((e) => {
    if (!hasFinancialFeature) return e.type === 'crediario';
    if (tab === 'all') return true;
    if (tab === 'repurchase') return false;
    return e.type === tab;
  });

  const openCreate = () => {
    if (!hasFinancialFeature) setEntryType('crediario');
    setDescription('');
    setCounterpartyName('');
    setCustomerId('');
    setAmountStr('');
    setDueDate(todayIsoDate());
    setCategory('Caderneta / Crediário');
    setErrorMsg(null);
    setModalOpen(true);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErrorMsg(null);
    try {
      const amountBrl = parseBrlInput(amountStr);
      if (!amountBrl) {
        setErrorMsg('Informe um valor maior que zero, no formato 1.250,00.');
        return;
      }
      const customer = entryType === 'crediario' ? customers.find((c) => c.id === customerId) : undefined;
      if (entryType === 'crediario' && !customer) {
        setErrorMsg('Escolha o cliente da caderneta.');
        return;
      }
      await createFinancialEntryViaServer({
        storeId,
        ...(customer ? { customerId: customer.id } : {}),
        type: entryType,
        category: category.trim() || 'Operacional',
        description: description.trim(),
        counterpartyName: customer?.name || counterpartyName.trim() || 'Diversos',
        paymentMethod: entryType === 'crediario' ? 'crediario' : 'pix',
        amountBrl,
        dueDate,
      });
      setModalOpen(false);
      setFeedback('Lançamento financeiro registrado.');
      await onRefresh();
    } catch (err) {
      if (err instanceof ApiEntitlementError) onEntitlementError(err);
      else setErrorMsg(classifyError(err).userMessage);
    } finally {
      setBusy(false);
    }
  };

  const handleSettle = async (entry: FinancialEntry, payment: SettlePayment) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      await settleFinancialEntryViaServer(entry.id, storeId, payment);
      setSettling(null);
      setFeedback(payment.paymentMethod === 'dinheiro' && entry.type !== 'pagar' && !payment.isOutsideRegister ? 'Baixa feita, e o dinheiro entrou no caixa.' : 'Baixa feita.');
      await onRefresh();
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col gap-3 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 sm:flex-row sm:items-center sm:justify-between dark:border-[#323A27] dark:bg-[#1D2218]">
        <div>
          <h1 className="text-lg font-bold text-[#2C3618] dark:text-[#F4F1E6]">
            {hasFinancialFeature
              ? 'Financeiro, Fluxo de Caixa & Crediário'
              : 'Caderneta & Crediário (Fiado no Balcão)'}
          </h1>
          <p className="mt-0.5 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
            {hasFinancialFeature
              ? 'Contas a pagar e receber, títulos de fiado/crediário e alertas de recompra de ração.'
              : 'Incluso no plano Starter: acompanhe saldos de caderneta do balcão e dê baixa em 1 clique. Contas a pagar/receber completas disponíveis no Essential.'}
          </p>
        </div>
        <button
          type="button"
          onClick={openCreate}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
        >
          <Plus className="h-3.5 w-3.5" />
          {hasFinancialFeature ? 'Novo Lançamento' : 'Lançar na Caderneta'}
        </button>
      </div>

      {feedback && (
        <div className="flex items-center gap-2 rounded-xl border border-[#556B2F]/35 bg-[#EBF0DB] px-4 py-2.5 text-xs font-medium text-[#2C3618] dark:border-[#6A8339]/45 dark:bg-[#242C1B] dark:text-[#F4F1E6]">
          <CheckCircle2 className="h-4 w-4 text-[#3D4C20] dark:text-[#A9BD78]" />
          {feedback}
        </div>
      )}

      {errorMsg && (
        <div className="rounded-xl border border-[#964427]/40 bg-[#F8E9DF] px-4 py-2.5 text-xs text-[#964427] dark:border-[#964427]/60 dark:bg-[#2F1D17] dark:text-[#F0997B]">
          {errorMsg}
        </div>
      )}

      {/* KPIs Financeiros / Caderneta */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-4 dark:border-[#323A27] dark:bg-[#1D2218]">
          <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">Crediário / Caderneta em aberto</p>
          <p className="mt-1 tabular-nums text-lg font-bold text-[#2C3618] dark:text-[#F4F1E6]">
            {formatBRL(summary.openCrediario)}
          </p>
        </div>
        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-4 dark:border-[#323A27] dark:bg-[#1D2218]">
          <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
            {hasFinancialFeature ? 'A Receber (em aberto)' : 'Recebido na Caderneta'}
          </p>
          <p className="mt-1 tabular-nums text-lg font-bold text-[#3D4C20] dark:text-[#A9BD78]">
            {formatBRL(
              hasFinancialFeature ? summary.openReceivable : summary.settledCrediario,
            )}
          </p>
        </div>
        {hasFinancialFeature && (
          <>
            <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-4 dark:border-[#323A27] dark:bg-[#1D2218]">
              <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">A Pagar (fornecedores)</p>
              <p className="mt-1 tabular-nums text-lg font-bold text-[#964427] dark:text-[#F0997B]">
                {formatBRL(summary.openPayable)}
              </p>
            </div>
            <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-4 dark:border-[#323A27] dark:bg-[#1D2218]">
              <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">Saldo Realizado (Pago)</p>
              <p className="mt-1 tabular-nums text-lg font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                {formatBRL(summary.settledNet)}
              </p>
            </div>
          </>
        )}
      </div>

      {/* Filtros */}
      <div className="flex flex-wrap gap-2">
        {(
          [
            { id: 'crediario', label: 'Caderneta / Crediário', gated: false },
            { id: 'all', label: 'Todos os Lançamentos', gated: !hasFinancialFeature },
            { id: 'receber', label: 'A Receber', gated: !hasFinancialFeature },
            { id: 'pagar', label: 'A Pagar', gated: !hasFinancialFeature },
            {
              id: 'repurchase',
              label: `Recompra Preditiva (${repurchaseCandidates.length})`,
              gated: !hasFinancialFeature,
            },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => {
              if (item.gated) {
                onUpgradeClick();
                return;
              }
              setTab(item.id);
              setShownCount(LIST_STEP);
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold cursor-pointer ${
              tab === item.id
                ? 'bg-[#3D4C20] text-[#FFFDF7]'
                : 'border border-[#DFD6BE] bg-[#FFFDF7] text-[#2C3618] dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#F4F1E6]'
            }`}
          >
            {item.gated && <Lock className="h-3 w-3 opacity-60" />}
            {item.label}
          </button>
        ))}
      </div>

      {tab === 'repurchase' ? (
        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 space-y-3 dark:border-[#323A27] dark:bg-[#1D2218]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                Radar de Recompra Preditiva &amp; Cobrança Amigável
              </h2>
              <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                Tutores/produtores com ciclo de ração próximo do fim ou pendências em aberto.
              </p>
            </div>
          </div>

          {repurchaseCandidates.length === 0 ? (
            <p className="py-6 text-center text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
              Nenhum cliente aguardando recompra ou cobrança no momento.
            </p>
          ) : (
            <div className="space-y-2">
              {repurchaseCandidates.slice(0, shownCount).map(({ customer, daysSince, openDebt }) => (
                <div
                  key={customer.id}
                  className="flex flex-col gap-2 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3 sm:flex-row sm:items-center sm:justify-between dark:border-[#323A27] dark:bg-[#141710]"
                >
                  <div>
                    <p className="text-xs font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                      {customer.name} ·{' '}
                      <span className="font-normal text-[#4E5C2E] dark:text-[#B4BEA3]">
                        {daysSince} dias desde a última compra
                      </span>
                    </p>
                    {openDebt > 0 && (
                      <p className="text-[11px] font-semibold text-[#964427] dark:text-[#F0997B]">
                        Crediário em aberto: {formatBRL(openDebt)}
                      </p>
                    )}
                  </div>
                  <div className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-1.5 text-xs font-medium text-[#2C3618] tabular-nums dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#F4F1E6]">
                    <Phone className="h-3.5 w-3.5 text-[#556B2F] dark:text-[#A9C27B]" />
                    {customer.whatsapp || 'Sem telefone cadastrado'}
                  </div>
                </div>
              ))}
              <ShowMore total={repurchaseCandidates.length} shown={shownCount} onMore={setShownCount} />
            </div>
          )}
        </div>
      ) : (
        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 dark:border-[#323A27] dark:bg-[#1D2218]">
          {visibleEntries.length === 0 ? (
            <p className="py-8 text-center text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
              Nenhum lançamento encontrado neste filtro.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[#DFD6BE] text-[#4E5C2E] dark:border-[#323A27] dark:text-[#B4BEA3]">
                    <th className="py-2 pr-3 font-semibold">Vencimento</th>
                    <th className="py-2 pr-3 font-semibold">Tipo</th>
                    <th className="py-2 pr-3 font-semibold">Descrição / Pessoa</th>
                    <th className="py-2 pr-3 font-semibold">Valor</th>
                    <th className="py-2 pr-3 font-semibold">Status</th>
                    <th className="py-2 text-right font-semibold">Ação</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleEntries.slice(0, shownCount).map((entry) => (
                    <tr
                      key={entry.id}
                      className="border-b border-[#DFD6BE]/60 dark:border-[#323A27]/60"
                    >
                      <td className="py-2.5 pr-3 tabular-nums text-[#4E5C2E] dark:text-[#B4BEA3]">
                        {formatDateBR(entry.dueDate)}
                      </td>
                      <td className="py-2.5 pr-3 font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                        {entry.type === 'receber'
                          ? 'A Receber'
                          : entry.type === 'pagar'
                            ? 'A Pagar'
                            : 'Crediário'}
                      </td>
                      <td className="py-2.5 pr-3">
                        <p className="font-medium text-[#2C3618] dark:text-[#F4F1E6]">
                          {entry.description}
                        </p>
                        <p className="text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                          {entry.counterpartyName} · {entry.category}
                        </p>
                      </td>
                      <td className="py-2.5 pr-3 tabular-nums font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                        {formatBRL(entry.amountBrl)}
                      </td>
                      <td className="py-2.5 pr-3">
                        <span
                          className={`font-semibold ${
                            entry.status === 'pago'
                              ? 'text-[#3D4C20] dark:text-[#A9BD78]'
                              : 'text-[#964427] dark:text-[#F0997B]'
                          }`}
                        >
                          {entry.status === 'pago' ? 'Quitado' : 'Em aberto'}
                        </span>
                      </td>
                      <td className="py-2.5 text-right">
                        {entry.status !== 'pago' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              setErrorMsg(null);
                              setSettling(entry);
                            }}
                            className="inline-flex items-center gap-1 rounded-md border border-[#3D4C20]/35 px-2.5 py-1 text-[11px] font-semibold text-[#3D4C20] hover:bg-[#EBF0DB] dark:border-[#A9BD78]/40 dark:text-[#A9BD78] cursor-pointer"
                          >
                            <DollarSign className="h-3 w-3" />
                            Dar baixa
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <ShowMore total={visibleEntries.length} shown={shownCount} onMore={setShownCount} />
            </div>
          )}
        </div>
      )}

      {settling && (
        <SettleEntryDialog
          storeId={storeId}
          entry={settling}
          busy={busy}
          errorMsg={errorMsg}
          onConfirm={(payment) => void handleSettle(settling, payment)}
          onClose={() => setSettling(null)}
        />
      )}

      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={handleCreate}
            className="w-full max-w-md rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 space-y-3 shadow-xl dark:border-[#323A27] dark:bg-[#1D2218]"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                Novo Lançamento Financeiro
              </h3>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="p-1 text-[#4E5C2E] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">Tipo</label>
                <select
                  value={entryType}
                  onChange={(e) =>
                    setEntryType(e.target.value as 'receber' | 'pagar' | 'crediario')
                  }
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                >
                  <option value="crediario">Crediário / Caderneta</option>
                  {hasFinancialFeature && <option value="receber">A Receber</option>}
                  {hasFinancialFeature && <option value="pagar">A Pagar</option>}
                </select>
              </div>
              <div>
                <label className="block text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                  Vencimento
                </label>
                <input
                  type="date"
                  required
                  value={dueDate}
                  onChange={(e) => setDueDate(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                />
              </div>
            </div>
            <div>
              <label className="block text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">Descrição</label>
              <input
                type="text"
                required
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Ex.: Boleto Distribuidora Ração / Parcela Crediário"
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
              />
            </div>
            {entryType === 'crediario' && (
              <SearchPicker {...CUSTOMER_SEARCH} label="Cliente da caderneta" items={customers} value={customerId} onChange={setCustomerId} />
            )}
            <div className="grid grid-cols-2 gap-2">
              {entryType !== 'crediario' && (
                <div>
                  <label className="block text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                    Cliente / Fornecedor
                  </label>
                  <input
                    type="text"
                    required
                    value={counterpartyName}
                    onChange={(e) => setCounterpartyName(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                  />
                </div>
              )}
              <div>
                <label className="block text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                  Valor (R$)
                </label>
                <input
                  type="text"
                  required
                  inputMode="decimal"
                  placeholder="0,00"
                  value={amountStr}
                  onChange={(e) => setAmountStr(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs tabular-nums dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                />
              </div>
            </div>
            <div>
              <label className="block text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                Categoria gerencial
              </label>
              <input
                type="text"
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
              />
            </div>
            {errorMsg && (
              <p role="alert" className="text-xs font-medium text-[#964427] dark:text-[#F0997B]">
                {errorMsg}
              </p>
            )}
            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-lg bg-[#3D4C20] py-2.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
            >
              {busy ? 'Salvando...' : 'Salvar Lançamento'}
            </button>
          </form>
        </div>
      )}
    </div>
  );
};
