import React, { useState } from 'react';
import type { AcceptancePayload } from '../../lib/apiClient.ts';
import type { ContractTerms } from '../../types/domain.ts';
import { LegalText } from './LegalText.tsx';
import { ALERT, INPUT, INPUT_LABEL, MAIN_BUTTON, PAGE_TEXT, SOFT_TEXT } from './styles.ts';

interface AcceptanceFormProps {
  terms: ContractTerms;
  busy: boolean;
  errorMsg: string;
  onAccept: (acceptance: AcceptancePayload) => void;
}

const SCROLL =
  'max-h-[45vh] overflow-y-auto rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-4 dark:border-[#323A27] dark:bg-[#141710]';

/**
 * Texto inteiro na tela, confirmações desmarcadas e nome digitado por quem aceita.
 * Quem usa este formulário passa `key={terms.hash}`: texto novo começa sem nada marcado.
 */
export const AcceptanceForm: React.FC<AcceptanceFormProps> = ({ terms, busy, errorMsg, onAccept }) => {
  const [checks, setChecks] = useState(() => terms.confirmations.map(() => false));
  const [declaredName, setDeclaredName] = useState('');
  const [jobTitle, setJobTitle] = useState('');
  const isComplete = checks.every(Boolean) && declaredName.trim() !== '' && jobTitle.trim() !== '';

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    onAccept({ termHash: terms.hash, confirmations: checks, declaredName, jobTitle });
  };

  return (
    <form onSubmit={submit} className={`space-y-4 text-base ${PAGE_TEXT}`}>
      <div role="region" aria-label="Termos de uso" tabIndex={0} className={SCROLL}>
        <LegalText text={terms.text} />
      </div>
      <div role="region" aria-label="Segurança e proteção de dados" tabIndex={0} className={SCROLL}>
        <LegalText text={terms.annex} />
      </div>

      <div className="space-y-3">
        {terms.confirmations.map((confirmation, index) => (
          <label key={confirmation} className="flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={checks[index]}
              onChange={(e) => setChecks(checks.map((checked, i) => (i === index ? e.target.checked : checked)))}
              className="mt-0.5 h-5 w-5 shrink-0 accent-[#3D4C20] cursor-pointer"
            />
            <span>{confirmation}</span>
          </label>
        ))}
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className={INPUT_LABEL}>
          Nome completo
          <input type="text" autoComplete="name" maxLength={120} value={declaredName} onChange={(e) => setDeclaredName(e.target.value)} className={INPUT} />
        </label>
        <label className={INPUT_LABEL}>
          Cargo
          <input
            type="text"
            autoComplete="organization-title"
            placeholder="Ex.: proprietário(a)"
            maxLength={80}
            value={jobTitle}
            onChange={(e) => setJobTitle(e.target.value)}
            className={INPUT}
          />
        </label>
      </div>
      <p className={SOFT_TEXT}>
        Guardamos este texto, seu nome, seu cargo, seu e-mail, a data, o endereço de internet e o navegador usados no aceite. Você pode baixar a cópia em PDF depois.
      </p>
      {errorMsg && (
        <p role="alert" className={ALERT}>
          {errorMsg}
        </p>
      )}
      <button type="submit" disabled={busy || !isComplete} className={`w-full ${MAIN_BUTTON}`}>
        {busy ? 'Abrindo o pagamento…' : 'Aceitar e ir para o pagamento'}
      </button>
    </form>
  );
};
