import { lazy, type ComponentType } from 'react';

/**
 * Tela que baixa à parte e entra direto quando o arquivo já desceu. Pelo `lazy` comum, o React mostra a espera mesmo assim
 * e segura a troca por 300 ms.
 */
export function separateScreen<Props>(load: () => Promise<ComponentType<Props>>) {
  let screen: { default: ComponentType<Props> } | null = null;
  const download = async () => (screen ??= { default: await load() });
  // O React lê a resposta de um `then` que responde na hora sem suspender a tela.
  const openNow = () => ({ then: (use: (loaded: typeof screen) => void) => use(screen) }) as unknown as ReturnType<typeof download>;
  return { Screen: lazy(() => (screen ? openNow() : download())), download };
}
