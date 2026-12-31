import { DollarSign, Search } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { fetchOpenCredit, settleFinancialEntryViaServer } from '../lib/apiClient.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { formatBRL, formatDateBR } from '../lib/utils.ts';
import type { OpenCredit, SettlePayment } from '../types/domain.ts';
import { CARD, FIELD, LABEL, SECONDARY, TEXT, TITLE } from './fiscal/panel.ts';
import { SettleEntryDialog } from './SettleEntryDialog.tsx';

/** O que o caixa vê do financeiro: o fiado em aberto, com o nome já mascarado pelo servidor, para dar baixa. */
export function OpenCreditPanel({ storeId }: { storeId: string }) {
  const [query, setQuery] = useState('');
  const [list, setList] = useState<{ entries: OpenCredit[]; total: number } | null>(null);
  const [settling, setSettling] = useState<OpenCredit | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [problem, setProblem] = useState('');

  const load = useCallback(
    async (text: string) => {
      setIsBusy(true);
      setProblem('');
      try {
        setList(await fetchOpenCredit(storeId, text));
      } catch (err) {
        setProblem(classifyError(err).userMessage);
      } finally {
        setIsBusy(false);
      }
    },
    [storeId],
  );

  useEffect(() => {
    void load('');
  }, [load]);

  const handleSearch = (event: FormEvent) => {
    event.preventDefault();
    setNotice('');
    void load(query);
  };

  const handleSettle = async (entry: OpenCredit, payment: SettlePayment) => {
    setIsBusy(true);
    setProblem('');
    let isRepeated = false;
    try {
      isRepeated = (await settleFinancialEntryViaServer(entry.id, storeId, payment)).alreadyPaid;
    } catch (err) {
      setProblem(classifyError(err).userMessage);
      setIsBusy(false);
      return;
    }
    setSettling(null);
    setNotice(isRepeated ? 'Esta conta já estava paga. Nada foi lançado agora.' : `Baixa de ${formatBRL(entry.amountBrl)} gravada.`);
    await load(query);
  };

  return (
    <div className={`${CARD} space-y-4`}>
      <div>
        <h1 className={TITLE}>Fiado em aberto</h1>
        <p className={TEXT}>Procure a conta do cliente e dê baixa quando ele pagar. O restante do financeiro fica com o gerente e o proprietário.</p>
      </div>
      <form onSubmit={handleSearch} className="flex flex-wrap items-end gap-2">
        <label className={`min-w-0 flex-1 ${LABEL}`}>
          Nome, CPF, telefone ou descrição
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} className={FIELD} />
        </label>
        <button type="submit" disabled={isBusy} className={SECONDARY}>
          <Search className="h-3.5 w-3.5" aria-hidden="true" />
          Procurar
        </button>
      </form>
      {notice && (
        <p role="status" className="text-xs font-medium text-[#3D4C20] dark:text-[#C8DDA2]">
          {notice}
        </p>
      )}
      {problem && !settling && (
        <p role="alert" className="text-xs font-medium text-[#964427] dark:text-[#F0997B]">
          {problem}
        </p>
      )}
      {!list && !problem && <p className={TEXT}>Carregando o fiado...</p>}
      {list?.entries.length === 0 && <p className={TEXT}>Nenhuma conta em aberto encontrada.</p>}
      {list && list.entries.length > 0 && (
        <ul className="divide-y divide-[#DFD6BE] text-xs dark:divide-[#323A27]">
          {list.entries.map((entry) => (
            <li key={entry.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <span className="min-w-0 text-[#2C3618] dark:text-[#F4F1E6]">
                <strong>{entry.customerName}</strong> · {entry.description}
                <span className={`block ${TEXT}`}>Vence em {formatDateBR(entry.dueDate)}</span>
              </span>
              <span className="inline-flex items-center gap-3">
                <strong className="tabular-nums text-[#2C3618] dark:text-[#F4F1E6]">{formatBRL(entry.amountBrl)}</strong>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => {
                    setProblem('');
                    setNotice('');
                    setSettling(entry);
                  }}
                  className={SECONDARY}
                >
                  <DollarSign className="h-3.5 w-3.5" aria-hidden="true" />
                  Dar baixa
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {list && list.total > list.entries.length && (
        <p className={TEXT}>
          Mostrando {list.entries.length} de {list.total}. Procure pelo nome para achar as outras.
        </p>
      )}
      {settling && (
        <SettleEntryDialog
          storeId={storeId}
          entry={{ type: 'crediario', amountBrl: settling.amountBrl, description: settling.description, counterpartyName: settling.customerName }}
          busy={isBusy}
          errorMsg={problem || null}
          onConfirm={(payment) => void handleSettle(settling, payment)}
          onClose={() => setSettling(null)}
        />
      )}
    </div>
  );
}
