/** Pedido do código do aplicativo autenticador no meio do login. Sem Firebase: a tela de entrada importa este arquivo. */
export interface CodeRequest {
  /** Confere o código. Se estiver errado, lança o erro e o pedido continua aberto. */
  submit: (code: string) => Promise<void>;
  cancel: () => void;
}

let pending: CodeRequest | null = null;
const listeners = new Set<() => void>();

function setPending(request: CodeRequest | null) {
  pending = request;
  for (const notify of listeners) notify();
}

export const readCodeRequest = (): CodeRequest | null => pending;

export function watchCodeRequest(notify: () => void): () => void {
  listeners.add(notify);
  return () => void listeners.delete(notify);
}

export const errorCode = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'code' in error ? String(error.code || '') : '';

/** Depois destes erros, digitar outra vez resolve. Os demais encerram o login. */
const CAN_RETRY = ['auth/invalid-verification-code', 'auth/missing-verification-code', 'auth/network-request-failed'];

export function askForCode<T>(check: (code: string) => Promise<T>): Promise<T> {
  pending?.cancel();
  return new Promise<T>((resolve, reject) => {
    const close = () => {
      if (pending === request) setPending(null);
    };
    const request: CodeRequest = {
      submit: async (code) => {
        try {
          const result = await check(code);
          close();
          resolve(result);
        } catch (error) {
          if (CAN_RETRY.includes(errorCode(error))) throw error;
          close();
          reject(error);
        }
      },
      cancel: () => {
        close();
        reject(Object.assign(new Error('Pedido do código fechado.'), { code: 'app/code-cancelled' }));
      },
    };
    setPending(request);
  });
}

/**
 * Faz a mudança na conta. Se o Google exigir confirmar a conta antes, devolve o que fazer depois da confirmação:
 * `afterConfirm`, ou a própria mudança quando repeti-la adianta.
 */
export async function doOrConfirmAccount(
  action: () => Promise<void>,
  afterConfirm: () => Promise<void> = action,
): Promise<(() => Promise<void>) | null> {
  try {
    await action();
    return null;
  } catch (error) {
    if (errorCode(error) !== 'auth/requires-recent-login') throw error;
    return afterConfirm;
  }
}
