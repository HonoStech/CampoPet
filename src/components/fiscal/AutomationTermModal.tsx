import React, { useEffect, useState } from 'react';
import type { FiscalAutomationTerm } from '../../types/domain.ts';
import { FIELD, LABEL, PRIMARY, SECONDARY } from './panel.ts';

interface AutomationTermModalProps {
  term: FiscalAutomationTerm;
  busy: boolean;
  errorMsg: string | null;
  onAccept: (term: FiscalAutomationTerm, confirmations: boolean[], declaredName: string) => void;
  onClose: () => void;
}

/** Ciência do proprietário: texto inteiro na tela, confirmações desmarcadas e nome digitado por ele. */
export const AutomationTermModal: React.FC<AutomationTermModalProps> = ({ term, busy, errorMsg, onAccept, onClose }) => {
  const [checks, setChecks] = useState(() => term.confirmations.map(() => false));
  const [name, setName] = useState('');
  const title = term.kind === 'issue' ? 'Ligar a emissão automática' : 'Ligar a entrada automática de notas';

  useEffect(() => {
    const closeOnEscape = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    onAccept(term, checks, name);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label={title}>
      <form
        onSubmit={submit}
        className="max-h-[90vh] w-full max-w-lg space-y-4 overflow-y-auto rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5 text-sm text-[#2C3618] dark:text-[#F4F1E6]"
      >
        <h2 className="text-base font-bold">{title}</h2>
        {term.paragraphs.map((paragraph) => (
          <p key={paragraph}>{paragraph}</p>
        ))}
        {term.confirmations.map((confirmation, index) => (
          <label key={confirmation} className="flex items-start gap-2 font-medium">
            <input
              type="checkbox"
              checked={checks[index]}
              onChange={(e) => setChecks(checks.map((checked, i) => (i === index ? e.target.checked : checked)))}
              className="mt-0.5 h-4 w-4 shrink-0 accent-[#3D4C20]"
            />
            {confirmation}
          </label>
        ))}
        <label className={LABEL}>
          Seu nome completo
          <input type="text" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} className={FIELD} />
        </label>
        <p className="text-xs">Guardamos este texto, seu nome, seu e-mail, a data e o endereço de internet usado no aceite.</p>
        {errorMsg && (
          <p role="alert" className="text-xs text-rose-700 dark:text-rose-300">
            {errorMsg}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} className={SECONDARY}>
            Agora não
          </button>
          <button type="submit" disabled={busy || !name.trim() || checks.includes(false)} className={PRIMARY}>
            Estou ciente e quero ligar
          </button>
        </div>
      </form>
    </div>
  );
};
