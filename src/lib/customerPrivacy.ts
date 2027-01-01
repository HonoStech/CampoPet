import type { Customer } from '../types/domain.ts';
import { formatBRL } from './utils.ts';

/** O que muda no cadastro ao anonimizar. Compras, fiado e notas ficam: a loja tem prazo legal para guardá-los. */
export const anonymizedCustomer = (customerId: string) => ({
  name: `Cliente Anonimizado ${customerId.slice(-4)}`,
  document: '',
  stateRegistration: '',
  whatsapp: '0000000000',
  email: '',
  cep: '',
  street: '',
  number: '',
  complement: '',
  neighborhood: '',
  city: '',
  state: '',
  ruralReference: '',
  marketingConsent: false,
  consentDate: '',
  consentOrigin: 'Exclusão LGPD solicitada',
  notes: 'Dados pessoais anonimizados conforme LGPD (guarda fiscal mantida).',
  anonymized: true,
});

export function anonymizeWarning({ name, creditBalance }: Pick<Customer, 'name' | 'creditBalance'>): string {
  const debt = creditBalance > 0 ? `\n\nAtenção: há fiado em aberto de ${formatBRL(creditBalance)}. Sem os dados, será difícil cobrar.` : '';
  return `Anonimizar ${name}?${debt}\n\nNome, documento, contato, endereço, animais e propriedades serão apagados do cadastro. Não dá para desfazer.\n\nVendas, contas e notas já registradas ficam guardadas como estão.`;
}

/** O Firestore aceita até 500 gravações de uma vez. */
export const MAX_BATCH_DELETES = 400;

/**
 * Apaga em partes e lê de novo até não sobrar nada: o que outra pessoa cadastrar no meio do caminho também sai. A última
 * parte vem com `isLast`, para o cadastro do cliente mudar na mesma gravação: ou muda tudo, ou nada.
 */
export async function eraseAll<T>(readPart: () => Promise<T[]>, erasePart: (part: T[], isLast: boolean) => Promise<void>): Promise<void> {
  let isDone = false;
  for (let part = await readPart(); !isDone || part.length > 0; part = await readPart()) {
    isDone = part.length < MAX_BATCH_DELETES;
    await erasePart(part, isDone);
  }
}

/** Tira da tela o que já saiu do banco. */
export function withoutErased<T extends { id: string }>(items: T[], erased: Array<{ id: string }>): T[] {
  const ids = new Set(erased.map(({ id }) => id));
  return items.filter(({ id }) => !ids.has(id));
}
