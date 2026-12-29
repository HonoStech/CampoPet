import { useEffect, useRef } from 'react';
import { parseStoreIdFromUrl } from '../lib/storeLink.ts';

/** Endereços que abrem uma tela uma vez só. Depois de abertos, saem da barra. */
const ONE_TIME_LINKS = ['notas', 'contratar', 'contratacao'];

const storefrontInAddress = () => parseStoreIdFromUrl(window.location.search, window.location.pathname);

const currentAddress = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;

function firstAddress(): string {
  const params = new URLSearchParams(window.location.search);
  return ONE_TIME_LINKS.some((name) => params.has(name)) ? window.location.pathname : currentAddress();
}

function addressOf(storefrontId: string | null): string {
  if (storefrontId === storefrontInAddress()) return currentAddress();
  return storefrontId ? `/?loja=${encodeURIComponent(storefrontId)}` : '/';
}

/**
 * Botão Voltar do navegador: cada tela aberta vira um passo do histórico, e voltar mostra a anterior em vez de sair do
 * sistema. `onBack` recebe a tela pedida e devolve a que mostrou: quem entrou depois pode não ter acesso à primeira.
 */
export function useBrowserBack<Screen extends { storefrontId: string | null }>(
  screen: Screen,
  onBack: (screen: Screen) => Screen,
): void {
  const key = JSON.stringify(screen);
  const shownKey = useRef('');
  const latest = useRef({ screen, onBack });

  useEffect(() => {
    latest.current = { screen, onBack };
    if (shownKey.current === key) return;
    if (shownKey.current) window.history.pushState({ screen }, '', addressOf(screen.storefrontId));
    else window.history.replaceState({ screen }, '', firstAddress());
    shownKey.current = key;
  });

  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      const saved = (event.state as { screen?: Screen } | null)?.screen;
      // Passo sem tela guardada: uma loja aberta pelo endereço ou um link para um trecho da mesma página.
      const target = saved ?? { ...latest.current.screen, storefrontId: storefrontInAddress() };
      shownKey.current = JSON.stringify(latest.current.onBack(target));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
}
