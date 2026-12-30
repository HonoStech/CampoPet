import React, { useState } from 'react';
import { settleLegacyNoteViaServer } from '../../lib/apiClient.ts';
import { describeFiscalOutcome } from '../../lib/fiscalAutomation.ts';
import { formatBRL } from '../../lib/utils.ts';
import type { FiscalDocument } from '../../types/domain.ts';
import { CARD, DANGER, FIELD, formatDateTimeBR, LABEL, PRIMARY, SECONDARY, TEXT, TITLE, WARNING, type FiscalPanelProps } from './panel.ts';
import { usePrivacy } from '../Privacy.tsx';

interface LegacyNoteModalProps extends FiscalPanelProps {
  note: FiscalDocument;
  onSettled: () => Promise<void>;
  onClose: () => void;
}

/** Nota que o serviço antigo recebeu e não respondeu: só o painel dele diz se ela existe. */
export const LegacyNoteModal: React.FC<LegacyNoteModalProps> = ({ storeId, note, busy, errorMsg, run, onSettled, onClose }) => {
  const privacy = usePrivacy();
  const [accessKey, setAccessKey] = useState('');
  const title = `${note.model === '65' ? 'NFC-e' : 'NF-e'} sem resposta do serviço antigo`;

  const settle = (answer: Parameters<typeof settleLegacyNoteViaServer>[2]) =>
    void run(async () => {
      const { document } = await settleLegacyNoteViaServer(storeId, note.id, answer);
      onClose();
      await onSettled();
      if ('notIssued' in answer) return 'Registrado: a nota não foi emitida. A venda pode ser emitida de novo.';
      const xmlHint = document.xmlContent ? '' : ' Baixe o XML no painel antigo: ele não veio para cá.';
      return `Nota nº ${document.number}: ${describeFiscalOutcome(document)}${xmlHint}`;
    });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label={title}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          settle({ accessKey });
        }}
        className={`${CARD} w-full max-w-lg space-y-3`}
      >
        <h2 className={TITLE}>{title}</h2>
        <p className={TEXT}>
          Esta nota foi enviada antes de o sistema falar direto com a SEFAZ, e a resposta não chegou. Abra o painel do serviço antigo e procure a venda. Se a nota existir, copie a chave de acesso.
        </p>
        <p className={`${TEXT} font-semibold`}>
          Venda enviada em {formatDateTimeBR(note.issuedAt)}, {formatBRL(note.totalBrl)}
          {note.customerName ? `, ${privacy.name(note.customerName)}` : ''}. Confira se a data e o valor são os mesmos no painel.
        </p>
        <label className={LABEL}>
          Chave de acesso
          <input
            type="text"
            required
            autoComplete="off"
            maxLength={60}
            value={accessKey}
            onChange={(e) => setAccessKey(e.target.value)}
            className={`${FIELD} font-mono`}
          />
        </label>
        {errorMsg && (
          <p role="alert" className={WARNING}>
            {errorMsg}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} className={SECONDARY}>
            Voltar
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (window.confirm('Você conferiu no painel antigo e esta nota não existe lá? Se ela existir, emitir de novo gera duas notas para a mesma venda.')) {
                settle({ notIssued: true });
              }
            }}
            className={DANGER}
          >
            A nota não existe no painel
          </button>
          <button type="submit" disabled={busy} className={PRIMARY}>
            Conferir na SEFAZ
          </button>
        </div>
      </form>
    </div>
  );
};
