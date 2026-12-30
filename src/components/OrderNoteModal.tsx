import React, { useState, type ReactNode } from 'react';
import { isValidCpfOrCnpj } from '../lib/fiscalIdentifiers.ts';
import type { OrderNoteRecipient } from '../lib/fiscalEmission.ts';
import type { StoreOrder } from '../types/domain.ts';
import { AddressFields, EMPTY_ADDRESS } from './AddressFields.tsx';
import { CARD, FIELD, LABEL, PRIMARY, SECONDARY, TEXT, TITLE, WARNING } from './fiscal/panel.ts';
import { usePrivacy } from './Privacy.tsx';
import { LINK } from './SearchPicker.tsx';

interface OrderNoteModalProps {
  order: StoreOrder;
  busy: boolean;
  errorMsg: string | null;
  onClose: () => void;
  onSubmit: (recipient: OrderNoteRecipient) => void;
}

/** O que já veio no pedido fica escondido até alguém trocar. */
function KeptField({ label, kept, onReplace, children }: { label: string; kept: string; onReplace: () => void; children: ReactNode }) {
  if (!kept) return children;
  return (
    <div className={LABEL}>
      {label}
      <p className="mt-1 flex items-baseline justify-between gap-3 font-normal">
        <span>{kept}</span>
        <button type="button" onClick={onReplace} className={LINK}>
          Trocar
        </button>
      </p>
    </div>
  );
}

/** Completa o que a nota de uma entrega exige: modelo, CPF ou CNPJ e endereço em campos. */
export const OrderNoteModal: React.FC<OrderNoteModalProps> = ({ order, busy, errorMsg, onClose, onSubmit }) => {
  const [model, setModel] = useState<'65' | '55'>(order.fiscalDocModel || '65');
  const [customerName, setCustomerName] = useState(order.customerName);
  const [customerDocument, setCustomerDocument] = useState(order.customerDocument || '');
  const [customerAddress, setCustomerAddress] = useState(order.deliveryFiscalAddress || EMPTY_ADDRESS);
  const privacy = usePrivacy();
  const [replaced, setReplaced] = useState({ name: false, document: false, address: false });
  const keeps = (field: keyof typeof replaced, value: string) => (value && !privacy.isRevealed && !replaced[field] ? privacy[field](value) : '');
  const replace = (field: keyof typeof replaced, clear: () => void) => () => {
    setReplaced({ ...replaced, [field]: true });
    clear();
  };
  const isDocumentValid = isValidCpfOrCnpj(customerDocument);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label="Dados para a nota do pedido">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit({ model, customerName, customerDocument, customerAddress });
        }}
        className={`${CARD} max-h-[90vh] w-full max-w-lg space-y-3 overflow-y-auto`}
      >
        <h2 className={TITLE}>Nota do pedido {order.orderNumber}</h2>
        <p className={TEXT}>Nota de entrega precisa do CPF ou CNPJ e do endereço de quem recebe. No pedido consta: {privacy.address(order.deliveryAddress)}</p>
        <label className={LABEL}>
          Tipo de nota
          <select value={model} onChange={(e) => setModel(e.target.value as '65' | '55')} className={FIELD}>
            <option value="65">NFC-e (consumidor, entrega no mesmo estado)</option>
            <option value="55">NF-e (outro estado ou empresa)</option>
          </select>
        </label>
        <KeptField label="Nome" kept={keeps('name', order.customerName)} onReplace={replace('name', () => setCustomerName(''))}>
          <label className={LABEL}>
            Nome
            <input type="text" required value={customerName} onChange={(e) => setCustomerName(e.target.value)} className={FIELD} />
          </label>
        </KeptField>
        <KeptField label="CPF ou CNPJ" kept={keeps('document', order.customerDocument || '')} onReplace={replace('document', () => setCustomerDocument(''))}>
          <label className={LABEL}>
            CPF ou CNPJ
            <input
              type="text"
              inputMode="numeric"
              required
              value={customerDocument}
              onChange={(e) => setCustomerDocument(e.target.value)}
              className={FIELD}
            />
            {customerDocument && !isDocumentValid && <span className="mt-1 block font-normal text-[#964427] dark:text-[#F2A990]">Confira o número.</span>}
          </label>
        </KeptField>
        <KeptField
          label="Endereço"
          kept={keeps('address', order.deliveryFiscalAddress ? order.deliveryAddress : '')}
          onReplace={replace('address', () => setCustomerAddress(EMPTY_ADDRESS))}
        >
          <AddressFields value={customerAddress} onChange={setCustomerAddress} required />
        </KeptField>
        {!order.deliveryFiscalAddress && !privacy.isRevealed && (
          <p className={TEXT}>
            {privacy.canReveal ? 'Para ver o endereço do pedido, use "Mostrar dados" no topo.' : 'Sem o endereço em mãos, peça ao gerente ou ao proprietário para completar.'}
          </p>
        )}
        {errorMsg && (
          <p role="alert" className={WARNING}>
            {errorMsg}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={SECONDARY}>
            Voltar
          </button>
          <button type="submit" disabled={busy || !isDocumentValid} className={PRIMARY}>
            Emitir nota
          </button>
        </div>
      </form>
    </div>
  );
};
