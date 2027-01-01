import { useState } from 'react';
import type { OutboxTransactionRecord } from '../lib/offlineDb.ts';
import { unsentCashBrl } from '../lib/registerClosing.ts';
import { formatBRL, parseBrlInput } from '../lib/utils.ts';
import type { RegisterSession } from '../types/domain.ts';
import { countLabel } from './fiscal/panel.ts';

interface CloseRegisterFormProps {
  session: RegisterSession;
  /** Vendas deste caixa guardadas no aparelho e ainda não enviadas. */
  unsentSales: OutboxTransactionRecord[];
  isBusy: boolean;
  onClose: (countedBrl: number, acceptedSaleIds: string[]) => void;
}

/** O valor contado começa vazio: preenchido com o esperado, a falta de dinheiro passava com um clique. */
export function CloseRegisterForm({ session, unsentSales, isBusy, onClose }: CloseRegisterFormProps) {
  const [countedStr, setCountedStr] = useState('');
  const [problem, setProblem] = useState('');
  const [acceptedKey, setAcceptedKey] = useState('');
  const saleIds = unsentSales.map((sale) => sale.clientTransactionId);
  // A confirmação vale só para as vendas que estavam na tela.
  const key = saleIds.join(' ');
  // Sem venda parada, a confirmação antiga perde a validade: se a mesma venda voltar, a pergunta volta.
  if (!key && acceptedKey) setAcceptedKey('');

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const counted = parseBrlInput(countedStr);
    if (counted === null || counted < 0) {
      setProblem('Valor contado inválido. Use o formato 1.250,00.');
      return;
    }
    setProblem('');
    onClose(counted, acceptedKey === key ? saleIds : []);
  };

  return (
    <form onSubmit={handleSubmit} className="mt-4 space-y-3">
      <div className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3 text-xs dark:border-[#323A27] dark:bg-[#141710]">
        <p className="font-semibold text-[#2C3618] dark:text-[#F4F1E6]">Esperado em dinheiro: {formatBRL(session.expectedCashBrl)}</p>
        <p className="mt-1 text-[#4E5C2E] dark:text-[#B4BEA3]">
          Total vendido no turno: {formatBRL(session.totalSalesBrl)} ({countLabel(session.salesCount, 'venda', 'vendas')})
        </p>
      </div>
      {unsentSales.length > 0 && (
        <div role="alert" className="space-y-2 rounded-lg border border-[#B55835]/40 bg-[#F8E9DF] p-3 text-xs text-[#7D381F]">
          <p className="font-semibold">
            {countLabel(unsentSales.length, 'venda deste caixa ainda não foi enviada', 'vendas deste caixa ainda não foram enviadas')}: {formatBRL(unsentCashBrl(unsentSales))} em dinheiro.
          </p>
          <p>O caixa continua aberto. Envie antes de fechar, em “Vendas a enviar”. Se fechar agora, esse dinheiro aparece como sobra, e as vendas entram no próximo caixa.</p>
          <label className="flex items-start gap-2">
            <input type="checkbox" required checked={acceptedKey === key} onChange={(e) => setAcceptedKey(e.target.checked ? key : '')} className="mt-0.5" />
            Quero fechar assim mesmo. Isso fica anotado no caixa.
          </label>
        </div>
      )}
      <div>
        <label htmlFor="closing-counted" className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
          Valor contado na gaveta (R$)
        </label>
        <input
          id="closing-counted"
          type="text"
          inputMode="decimal"
          required
          placeholder="Conte o dinheiro e digite o valor"
          value={countedStr}
          onChange={(e) => {
            setCountedStr(e.target.value);
            setProblem('');
          }}
          className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs tabular-nums dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
        />
        {problem && <p role="alert" className="mt-1 text-xs text-[#964427] dark:text-[#F0997B]">{problem}</p>}
      </div>
      <button
        type="submit"
        disabled={isBusy}
        className="w-full rounded-lg bg-[#964427] py-2.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#7D381F] disabled:opacity-60 cursor-pointer"
      >
        {isBusy ? 'Fechando...' : 'Confirmar fechamento do caixa'}
      </button>
    </form>
  );
}
