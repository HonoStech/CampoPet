import type { FinancialEntry } from '../types/domain.ts';

/** Somas do financeiro: o que está em aberto e o que já entrou ou saiu. O que foi devolvido não conta. */
export function summarizeEntries(entries: FinancialEntry[]) {
  let openReceivable = 0;
  let openPayable = 0;
  let openCrediario = 0;
  let settledCrediario = 0;
  let settledNet = 0;

  for (const e of entries) {
    if (e.refundedAt) continue;
    if (e.status === 'pago') {
      settledNet += e.type === 'pagar' ? -e.amountBrl : e.amountBrl;
      if (e.type === 'crediario') settledCrediario += e.amountBrl;
    } else {
      if (e.type === 'receber') openReceivable += e.amountBrl;
      if (e.type === 'pagar') openPayable += e.amountBrl;
      if (e.type === 'crediario') openCrediario += e.amountBrl;
    }
  }
  return { openReceivable, openPayable, openCrediario, settledCrediario, settledNet };
}
