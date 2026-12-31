import type { Customer, FinancialEntry } from '../types/domain.ts';
import { daysUntil } from './utils.ts';

/** Clientes sem comprar há 20 dias ou com conta em aberto. `daysSince` é nulo quando não há compra registrada. */
export function findRepurchaseCandidates(customers: Customer[], entries: FinancialEntry[], today: string) {
  const openDebts = new Map<string, number>();
  for (const e of entries) {
    if (e.customerId && e.status !== 'pago') openDebts.set(e.customerId, (openDebts.get(e.customerId) ?? 0) + e.amountBrl);
  }
  return customers
    .filter((c) => !c.anonymized && Boolean(c.whatsapp))
    .map((customer) => ({
      customer,
      daysSince: customer.lastPurchaseAt ? Math.max(0, -daysUntil(customer.lastPurchaseAt, today)) : null,
      openDebt: openDebts.get(customer.id) ?? 0,
    }))
    .filter((item) => (item.daysSince ?? 0) >= 20 || item.openDebt > 0)
    .sort((a, b) => (b.daysSince ?? -1) - (a.daysSince ?? -1));
}
