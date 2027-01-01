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

export const inParts = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
