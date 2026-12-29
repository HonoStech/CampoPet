import React from 'react';

export const LIST_STEP = 60;

interface ShowMoreProps {
  total: number;
  shown: number;
  onMore: (shown: number) => void;
}

/** Lista longa aparece por partes, para a tela não travar. */
export const ShowMore: React.FC<ShowMoreProps> = ({ total, shown, onMore }) =>
  total <= shown ? null : (
    <div className="flex justify-center py-3">
      <button
        type="button"
        onClick={() => onMore(shown + LIST_STEP)}
        className="rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-5 py-2 text-xs font-semibold text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#F4F1E6] dark:hover:bg-[#252B1E]"
      >
        Mostrar mais (faltam {total - shown})
      </button>
    </div>
  );
