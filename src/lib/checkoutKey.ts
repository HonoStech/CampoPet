/**
 * Código que acompanha o pedido até a loja responder. Fica no aparelho: se a resposta se perde e a página é aberta de
 * novo, o mesmo código vai junto e o servidor reconhece o pedido que já fez, em vez de criar outro.
 */
import { makeSafeId } from './utils.ts';

const keys = new Map<string, string>();
const storageKey = (storeId: string) => `campopet_checkout_key_${storeId}`;

function save(storeId: string, key: string): string {
  keys.set(storeId, key);
  try {
    localStorage.setItem(storageKey(storeId), key);
  } catch {
    // Sem espaço ou com o armazenamento bloqueado, vale o da memória.
  }
  return key;
}

function readSaved(storeId: string): string | null {
  try {
    return localStorage.getItem(storageKey(storeId));
  } catch {
    return null;
  }
}

export const currentCheckoutKey = (storeId: string): string => keys.get(storeId) ?? save(storeId, readSaved(storeId) || makeSafeId('idemp'));

/** Só depois de a loja confirmar o pedido: o próximo é outro. */
export const renewCheckoutKey = (storeId: string): string => save(storeId, makeSafeId('idemp'));
