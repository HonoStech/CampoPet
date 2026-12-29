import React, { useEffect, useRef, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { registerSW } from 'virtual:pwa-register';

/** A cópia para uso sem internet passa de 2 MB: espera a primeira tela e as fotos dela terminarem. */
const COPY_DELAY_MS = 5_000;

export const PwaUpdatePrompt: React.FC = () => {
  const [needRefresh, setNeedRefresh] = useState(false);
  const [updating, setUpdating] = useState(false);
  const updateSwRef = useRef<((reloadPage?: boolean) => Promise<void>) | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      updateSwRef.current = registerSW({
        immediate: true,
        onNeedRefresh() {
          setNeedRefresh(true);
        },
        onRegisterError(error) {
          console.warn('CampoPet PWA register skipped:', error);
        },
      });
    }, COPY_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);

  if (!needRefresh) return null;

  const handleApplyUpdate = async () => {
    setUpdating(true);
    try {
      await updateSwRef.current?.(true);
    } finally {
      setUpdating(false);
    }
  };

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-4 right-4 z-50 flex max-w-sm items-center gap-3 rounded-xl border border-[#3D4C20]/30 bg-[#FFFDF7] px-4 py-3 text-xs text-[#2C3618] shadow-lg"
    >
      <div className="min-w-0 flex-1">
        <p className="font-semibold text-[#2C3618]">Nova versão do CampoPet disponível</p>
        <p className="mt-0.5 text-[11px] text-[#4E5C2E]">
          Atualize quando finalizar a venda atual para evitar interrupções no caixa.
        </p>
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          disabled={updating}
          onClick={() => void handleApplyUpdate()}
          className="inline-flex items-center gap-1 rounded-lg bg-[#3D4C20] px-3 py-1.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 cursor-pointer"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${updating ? 'animate-spin' : ''}`} />
          {updating ? 'Atualizando...' : 'Atualizar'}
        </button>
        <button
          type="button"
          aria-label="Adiar atualização"
          onClick={() => setNeedRefresh(false)}
          className="rounded-lg p-1.5 text-[#5B673D] hover:bg-[#F1EBDB] cursor-pointer"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
};
