/** Contas e decisões das telas fiscais, separadas para poder testar. */
import type { FiscalDocument, TaxRegime } from '../types/domain.ts';

export interface NoteSearch {
  storeId: string;
  hasFilter: boolean;
  /** Lista do painel no momento da busca. */
  base: FiscalDocument[];
  items: FiscalDocument[];
}

/** Notas da tela. A busca com filtro fica até a próxima busca; sem filtro, vale a lista mais nova do painel. */
export function notesToShow(search: NoteSearch | null, latest: FiscalDocument[], storeId: string): FiscalDocument[] {
  if (search?.storeId !== storeId) return latest;
  return search.hasFilter || search.base === latest ? search.items : latest;
}

interface SimplesFields {
  taxRegime: TaxRegime;
  simplesIbs: string;
  simplesCbs: string;
}

/** Alíquotas do Simples que mudaram na tela. Campo vazio não é zero: a nota sairia com imposto errado. */
export function simplesRatesToSave(
  now: SimplesFields,
  before: SimplesFields,
): { rates?: { ibs: number; cbs: number }; problem?: string } {
  const isChanged = now.simplesIbs !== before.simplesIbs || now.simplesCbs !== before.simplesCbs;
  if (now.taxRegime !== 'simples_nacional' || !isChanged) return {};
  const [ibs, cbs] = [now.simplesIbs, now.simplesCbs].map((value) => value.trim().replace(',', '.'));
  if (!ibs || !cbs) return { problem: 'Preencha as duas alíquotas do Simples, IBS e CBS. Se uma delas for zero, digite 0.' };
  return { rates: { ibs: Number(ibs), cbs: Number(cbs) } };
}

/** DANFE só da nota que vale. A NFC-e emitida sem conexão é entregue antes da autorização, mas deixa de valer se for recusada. */
export function hasPrintableDanfe(doc: Pick<FiscalDocument, 'status' | 'contingency'>): boolean {
  return ['authorized', 'canceled'].includes(doc.status) || (doc.contingency === 9 && doc.status !== 'rejected');
}
