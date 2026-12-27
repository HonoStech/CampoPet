import React, { useLayoutEffect, useRef } from 'react';

interface DialogProps {
  label: string;
  onClose: () => void;
  /** Há um pedido em andamento: a janela só fecha quando ele termina. */
  isLocked?: boolean;
  className?: string;
  children: React.ReactNode;
}

/** Janela sobre a página. O navegador prende o foco nela, deixa o resto parado e devolve o foco a quem a abriu. */
export const Dialog: React.FC<DialogProps> = ({ label, onClose, isLocked = false, className = '', children }) => {
  const ref = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-label={label}
      onCancel={(e) => {
        // Desistir de escolher um arquivo também gera este evento.
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        if (!isLocked) onClose();
      }}
      // No segundo Esc seguido, há navegador que fecha mesmo assim.
      onClose={() => {
        if (!ref.current || ref.current.open) return;
        if (isLocked) ref.current.showModal();
        else onClose();
      }}
      className={`m-auto max-h-[94vh] w-[calc(100%-1.5rem)] max-w-3xl rounded-2xl border border-[#DFD6BE] bg-[#FFFDF7] text-[#2C3618] backdrop:bg-black/50 dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#F4F1E6] ${className}`}
    >
      {children}
    </dialog>
  );
};
