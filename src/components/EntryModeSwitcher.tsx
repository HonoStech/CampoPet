import React from 'react';

export type EntryMode = 'login' | 'plans';

interface EntryModeSwitcherProps {
  active: EntryMode;
  onChange: (mode: EntryMode) => void;
  className?: string;
}

/**
 * Controle segmentado padronizado para alternar entre acesso ("Entrar")
 * e "Planos e demonstração", seguindo o mesmo padrão visual em todas as telas
 * de entrada e demonstração pública.
 */
export const EntryModeSwitcher: React.FC<EntryModeSwitcherProps> = ({
  active,
  onChange,
  className = '',
}) => {
  return (
    <div
      role="tablist"
      aria-label="Navegação de acesso, planos e demonstração"
      className={`inline-flex items-center rounded-2xl border border-[#DCE3E6] bg-[#ECF1F2] p-1 ${className}`}
    >
      <button
        type="button"
        role="tab"
        aria-selected={active === 'login'}
        onClick={() => onChange('login')}
        className={`rounded-xl px-5 py-2 text-sm transition-all cursor-pointer whitespace-nowrap ${
          active === 'login'
            ? 'bg-white font-bold text-[#1E2D24] shadow-[0_1px_3px_rgba(15,23,42,0.10)]'
            : 'bg-transparent font-semibold text-[#4E605B] hover:text-[#1E2D24]'
        }`}
      >
        Entrar
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={active === 'plans'}
        onClick={() => onChange('plans')}
        className={`rounded-xl px-5 py-2 text-sm transition-all cursor-pointer whitespace-nowrap ${
          active === 'plans'
            ? 'bg-white font-bold text-[#1E2D24] shadow-[0_1px_3px_rgba(15,23,42,0.10)]'
            : 'bg-transparent font-semibold text-[#4E605B] hover:text-[#1E2D24]'
        }`}
      >
        Planos e demonstração
      </button>
    </div>
  );
};
