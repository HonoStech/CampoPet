import React, { useState } from 'react';
import { formatBRL } from '../lib/utils.ts';
import type { FinancialEntry, SettlePayment } from '../types/domain.ts';
import { CARD, FIELD, LABEL, PRIMARY, SECONDARY, TEXT, TITLE } from './fiscal/panel.ts';
import { RegisterSelect } from './RegisterSelect.tsx';
import { usePrivacy } from './Privacy.tsx';

const METHODS: Array<{ id: SettlePayment['paymentMethod']; label: string }> = [
  { id: 'dinheiro', label: 'Dinheiro' },
  { id: 'pix', label: 'Pix' },
  { id: 'debito', label: 'Cartão de débito' },
  { id: 'credito', label: 'Cartão de crédito' },
  { id: 'boleto', label: 'Boleto' },
];

interface SettleEntryDialogProps {
  storeId: string;
  entry: Pick<FinancialEntry, 'type' | 'amountBrl' | 'description' | 'counterpartyName'>;
  busy: boolean;
  errorMsg: string | null;
  onConfirm: (payment: SettlePayment) => void;
  onClose: () => void;
}

/** Dá baixa numa conta dizendo como ela foi paga. Dinheiro recebido entra na gaveta de um caixa aberto. */
export function SettleEntryDialog({ storeId, entry, busy, errorMsg, onConfirm, onClose }: SettleEntryDialogProps) {
  const { name } = usePrivacy();
  const [paymentMethod, setPaymentMethod] = useState<SettlePayment['paymentMethod'] | ''>('');
  const [registerSessionId, setRegisterSessionId] = useState('');
  const [isOutsideRegister, setIsOutsideRegister] = useState(false);
  const isPayable = entry.type === 'pagar';
  const isCashIn = paymentMethod === 'dinheiro' && !isPayable;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-labelledby="settle-title">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!paymentMethod) return;
          onConfirm({ paymentMethod, ...(isCashIn ? (isOutsideRegister ? { isOutsideRegister } : { registerSessionId }) : {}) });
        }}
        className={`${CARD} w-full max-w-md space-y-3 shadow-xl`}
      >
        <h3 id="settle-title" className={TITLE}>
          {isPayable ? 'Pagar' : 'Receber'} {formatBRL(entry.amountBrl)}
        </h3>
        <p className={TEXT}>
          {name(entry.counterpartyName)} · {entry.description}
        </p>
        <label className={LABEL}>
          {isPayable ? 'Como a loja pagou' : 'Como o cliente pagou'}
          <select required value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value as SettlePayment['paymentMethod'])} className={FIELD}>
            <option value="">Escolha</option>
            {METHODS.map((method) => (
              <option key={method.id} value={method.id}>
                {method.label}
              </option>
            ))}
          </select>
        </label>
        {isCashIn && !isOutsideRegister && (
          <RegisterSelect storeId={storeId} label="Entrou em qual caixa" value={registerSessionId} onChange={setRegisterSessionId} />
        )}
        {isCashIn && (
          <label className={`flex items-center gap-2 ${TEXT}`}>
            <input type="checkbox" checked={isOutsideRegister} onChange={(e) => setIsOutsideRegister(e.target.checked)} />
            O dinheiro não foi para nenhum caixa
          </label>
        )}
        {isPayable && paymentMethod === 'dinheiro' && <p className={TEXT}>Se o dinheiro saiu do caixa, registre também a sangria no PDV.</p>}
        {errorMsg && (
          <p role="alert" className="text-xs font-medium text-[#964427] dark:text-[#F0997B]">
            {errorMsg}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={SECONDARY}>
            Voltar
          </button>
          <button type="submit" disabled={busy || !paymentMethod} className={PRIMARY}>
            {busy ? 'Gravando...' : 'Dar baixa'}
          </button>
        </div>
      </form>
    </div>
  );
}
