import React from 'react';
import type { AddonTerms } from '../../types/domain.ts';
import { formatBRL } from '../../lib/utils.ts';
import { Dialog } from '../Dialog.tsx';
import { LegalText } from './LegalText.tsx';
import { ALERT, MAIN_BUTTON, SIDE_BUTTON } from './styles.ts';

interface AddonOrderDialogProps {
  terms: AddonTerms;
  busy: boolean;
  /** O pedido já foi confirmado e o Pix está sendo gerado. */
  isPaying: boolean;
  errorMsg: string | null;
  onConfirm: () => void;
  onClose: () => void;
}

/** Resumo do adicional, com o valor de agora e o das renovações, antes de gerar o Pix. */
export const AddonOrderDialog: React.FC<AddonOrderDialogProps> = ({ terms, busy, isPaying, errorMsg, onConfirm, onClose }) => (
  <Dialog label="Contratar o adicional" onClose={onClose} isLocked={busy} className="max-w-xl">
    <div className="space-y-4 p-5 text-base">
      <LegalText text={terms.text} />
      <p className="font-semibold">{terms.confirmation}</p>
      <p>Guardamos este resumo, a sua conta, a data, o endereço de internet e o navegador usados. A cópia fica em Pagamentos.</p>
      {errorMsg && (
        <p role="alert" className={ALERT}>
          {errorMsg}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" disabled={busy} onClick={onClose} className={SIDE_BUTTON}>
          Agora não
        </button>
        <button type="button" disabled={busy} onClick={onConfirm} className={MAIN_BUTTON}>
          {isPaying ? 'Gerando o Pix…' : `Confirmar e pagar ${formatBRL(terms.amountBrl)} por Pix`}
        </button>
      </div>
    </div>
  </Dialog>
);
