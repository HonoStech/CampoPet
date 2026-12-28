import React from 'react';
import { X } from 'lucide-react';
import type { ContractTerms } from '../../types/domain.ts';
import { Dialog } from '../Dialog.tsx';
import { LegalText } from './LegalText.tsx';

/** Contrato para ler antes de contratar: termos de uso e segurança de dados, sem aceite. */
export const TermsViewer: React.FC<{ terms: ContractTerms; onClose: () => void }> = ({ terms, onClose }) => (
  <Dialog label="Contrato" onClose={onClose} className="overflow-hidden">
    <div className="flex max-h-[calc(94vh-2px)] flex-col">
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
  </Dialog>
);
