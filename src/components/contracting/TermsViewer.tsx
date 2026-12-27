import React, { useEffect } from 'react';
import { X } from 'lucide-react';
import type { ContractTerms } from '../../types/domain.ts';
import { LegalText } from './LegalText.tsx';
import { PAGE_TEXT } from './styles.ts';

/** Contrato para ler antes de contratar: termos de uso e segurança de dados, sem aceite. */
export const TermsViewer: React.FC<{ terms: ContractTerms; onClose: () => void }> = ({ terms, onClose }) => {
  useEffect(() => {
    const closeOnEscape = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 sm:p-4" role="dialog" aria-modal="true" aria-label="Contrato">
      <div
        className={`flex max-h-[94vh] w-full max-w-3xl flex-col rounded-2xl border border-[#DFD6BE] bg-[#FFFDF7] dark:border-[#323A27] dark:bg-[#1D2218] ${PAGE_TEXT}`}
      >
        <div className="flex items-center justify-between gap-3 border-b border-[#DFD6BE] px-5 py-3 dark:border-[#323A27]">
          <p className="text-sm font-bold">Contrato, versão {terms.version}</p>
          <button type="button" onClick={onClose} aria-label="Fechar" className="rounded-lg p-1.5 hover:bg-[#F1EBDB] dark:hover:bg-[#252B1E] cursor-pointer">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div tabIndex={0} role="region" aria-label="Texto do contrato" className="space-y-8 overflow-y-auto p-5">
          <LegalText text={terms.text} />
          <LegalText text={terms.annex} />
        </div>
      </div>
    </div>
  );
};
