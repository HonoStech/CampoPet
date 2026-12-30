import { Eye, EyeOff } from 'lucide-react';
import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { maskAddress, maskDocument, maskEmail, maskName, maskPhone } from '../lib/masking.ts';

type Shown = (value: string | null | undefined) => string;

interface Privacy {
  /** Só dono e gerente podem ver o dado inteiro. */
  canReveal: boolean;
  isRevealed: boolean;
  toggle: () => void;
  name: Shown;
  document: Shown;
  phone: Shown;
  email: Shown;
  address: Shown;
}

const MASKED = { name: maskName, document: maskDocument, phone: maskPhone, email: maskEmail, address: maskAddress };
const plain: Shown = (value) => value?.trim() || '—';
const REVEALED: typeof MASKED = { name: plain, document: plain, phone: plain, email: plain, address: plain };

/** Volta a esconder sozinho: a tela do balcão fica à vista de quem passa. */
const REVEAL_MS = 5 * 60_000;

/** Fora do painel da loja, tudo fica escondido. */
const PrivacyContext = createContext<Privacy>({ canReveal: false, isRevealed: false, toggle: () => undefined, ...MASKED });
export const PrivacyProvider = PrivacyContext.Provider;
export const usePrivacy = () => useContext(PrivacyContext);

/** Nome, documento, telefone, e-mail e endereço saem escondidos. Trocar de loja ou de cargo esconde de novo. */
export function usePrivacyControl(canReveal: boolean, storeId: string): Privacy {
  const [revealedFor, setRevealedFor] = useState('');
  const isRevealed = canReveal && storeId !== '' && revealedFor === storeId;
  useEffect(() => {
    if (!isRevealed) {
      setRevealedFor('');
      return;
    }
    const timer = setTimeout(() => setRevealedFor(''), REVEAL_MS);
    return () => clearTimeout(timer);
  }, [isRevealed]);
  return useMemo(
    () => ({ canReveal, isRevealed, toggle: () => setRevealedFor(isRevealed ? '' : storeId), ...(isRevealed ? REVEALED : MASKED) }),
    [canReveal, isRevealed, storeId],
  );
}

export function PrivacyToggle({ privacy, className }: { privacy: Privacy; className: string }) {
  if (!privacy.canReveal) return null;
  const Icon = privacy.isRevealed ? EyeOff : Eye;
  return (
    <button type="button" onClick={privacy.toggle} aria-pressed={privacy.isRevealed} className={className}>
      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
      {privacy.isRevealed ? 'Esconder dados' : 'Mostrar dados'}
    </button>
  );
}
