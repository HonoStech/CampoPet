/** As compras pagas que sustentam a assinatura, e o que acontece com elas quando um adicional sai. */
import { changeAddonUnits, contractedAddonPrices, priceAddons, type SelectedAddons } from '../src/lib/contracting.ts';
import { getDaysUntilPeriodEnd } from '../src/lib/entitlements.ts';
import type { AddonId, BillingInvoice, OrganizationSubscription } from '../src/types/domain.ts';
import { addDaysIso, addMonthsIso, daysBetweenIso } from './brDates.ts';
import { adminDb } from './firebaseAdmin.ts';

type Converted = Array<Pick<BillingInvoice, 'id' | 'convertedAddons'>>;

export function isSimulatedInvoice(invoice: Pick<BillingInvoice, 'mpPaymentId' | 'mpPreapprovalId'>): boolean {
  return (
    String(invoice.mpPaymentId || '').startsWith('mp_sim_') ||
    String(invoice.mpPreapprovalId || '').startsWith('pre_sim_')
  );
}

export const recentInvoices = (organizationId: string) =>
  adminDb.collection(`organizations/${organizationId}/invoices`).orderBy('issuedAt', 'desc').limit(50);

const paidMs = (i: BillingInvoice) => i.paidAtMs ?? Date.parse(`${i.paidAt}T00:00:00-03:00`);

/** Compras que sustentam a assinatura de agora, da mais nova para a mais antiga: o plano, as renovações dele e os adicionais. */
export function currentPurchases(sub: OrganizationSubscription, found: FirebaseFirestore.QuerySnapshot): BillingInvoice[] {
  return found.docs
    .map((doc) => ({ ...(doc.data() as BillingInvoice), id: doc.id }))
    .filter((i) => i.status === 'paid' && !i.isUndone && i.paidAt && !isSimulatedInvoice(i))
    .filter((i) =>
      i.kind === 'addon'
        ? // O comprado antes da troca de plano, no mesmo dia, já virou dias do plano novo.
          String(i.paidAt) > sub.currentPeriodStart || (i.paidAt === sub.currentPeriodStart && i.contractId === sub.contractId)
        : i.billingCycle === sub.billingCycle && (!sub.chainId || i.chainId === sub.chainId),
    )
    .sort((a, b) => paidMs(b) - paidMs(a));
}

/** Adicionais da compra: unidades, quantas já viraram dias do plano e quanto cada uma custa por mês, pelo preço da compra. */
export function boughtAddons(invoice: BillingInvoice): Array<{ id: AddonId; qty: number; converted: number; unitBrl: number }> {
  const months = invoice.billingCycle === 'annual' ? 12 : 1;
  // O adicional avulso é cobrado pelos dias que faltam: o valor dele não diz o preço do mês.
  const prices =
    invoice.kind === 'addon'
      ? invoice.addonsBrl || priceAddons(invoice.addons)
      : contractedAddonPrices({ ...invoice, addons: invoice.addons || {}, monthlyRecurringBrl: invoice.amountBrl / months });
  return (Object.entries(prices) as Array<[AddonId, number]>).map(([id, brl]) => {
    const qty = Number(invoice.addons?.[id] || 1);
    return { id, qty, converted: Number(invoice.convertedAddons?.[id] || 0), unitBrl: brl / qty };
  });
}

/**
 * A assinatura sem uma unidade do adicional, que é a comprada por último, e as compras que a pagaram: a do adicional ou
 * do plano e as renovações feitas depois. Os dias já pagos dela viram dias a mais do plano.
 */
export function withoutAddonUnit(sub: OrganizationSubscription, purchases: BillingInvoice[], id: AddonId) {
  const isPaidPeriod = sub.status === 'active' && sub.expirationEnforced === true;
  const converted: Converted = [];
  // Sai pelo preço da própria compra. Na compra sem o preço gravado, pela média do que a loja contratou, e não pelo de hoje.
  let unitBrl = Number(contractedAddonPrices(sub)[id] || 0) / Number(sub.addons?.[id] || 1);
  for (const invoice of isPaidPeriod ? purchases : []) {
    const unit = boughtAddons(invoice).find((bought) => bought.id === id);
    if (!unit || unit.converted >= unit.qty) continue;
    if (converted.length === 0 && invoice.addonsBrl) unitBrl = unit.unitBrl;
    converted.push({ id: invoice.id, convertedAddons: { ...invoice.convertedAddons, [id]: unit.converted + 1 } });
    if (invoice.kind === 'addon') break;
  }
  const change = changeAddonUnits(sub, id, -1, -unitBrl);
  const extraDays = isPaidPeriod ? Math.floor((Math.max(0, getDaysUntilPeriodEnd(sub)) * unitBrl) / change.monthlyRecurringBrl) : 0;
  const subscription: OrganizationSubscription = {
    ...sub,
    ...change,
    ...(extraDays > 0
      ? { currentPeriodEnd: addDaysIso(sub.currentPeriodEnd, extraDays), addonDays: (sub.addonDays || 0) + extraDays }
      : {}),
  };
  return { subscription, converted };
}

/**
 * A renovação paga sem um adicional que a loja ainda tem desliga ele, como o botão de desligar: os dias já pagos dele
 * viram dias a mais do plano.
 */
export function withoutDroppedAddons(sub: OrganizationSubscription, purchases: BillingInvoice[], kept: SelectedAddons) {
  const conversions = new Map<string, BillingInvoice['convertedAddons']>();
  let subscription = sub;
  for (const id of Object.keys(sub.addons || {}) as AddonId[]) {
    while (Number(subscription.addons?.[id] || 0) > Number(kept[id] || 0)) {
      const now = purchases.map((i) => ({ ...i, convertedAddons: conversions.get(i.id) || i.convertedAddons }));
      const change = withoutAddonUnit(subscription, now, id);
      subscription = change.subscription;
      for (const { id: invoiceId, convertedAddons } of change.converted) conversions.set(invoiceId, convertedAddons);
    }
  }
  return { subscription, converted: [...conversions].map(([id, convertedAddons]) => ({ id, convertedAddons })) as Converted };
}

/**
 * Devolvida a compra de um adicional que já tinha passado para a renovação: o que a renovação pagou por ele, do fim do
 * período antigo em diante, vira dias a mais do plano. `sub` já vem sem a unidade devolvida.
 */
export function renewedAddonDays(sub: OrganizationSubscription, purchases: BillingInvoice[], returned: BillingInvoice, id: AddonId) {
  const converted: Converted = [];
  let unitBrl = 0;
  for (const invoice of purchases) {
    if (invoice.kind === 'addon' || paidMs(invoice) <= paidMs(returned)) continue;
    const unit = boughtAddons(invoice).find((bought) => bought.id === id);
    if (!unit || unit.converted >= unit.qty) continue;
    unitBrl ||= unit.unitBrl;
    converted.push({ id: invoice.id, convertedAddons: { ...invoice.convertedAddons, [id]: unit.converted + 1 } });
  }
  const renewedFrom = addMonthsIso(sub.currentPeriodEnd, -converted.length * (sub.billingCycle === 'annual' ? 12 : 1));
  const extraDays = Math.floor((daysBetweenIso(renewedFrom, sub.currentPeriodEnd) * unitBrl) / sub.monthlyRecurringBrl);
  return {
    converted,
    period: extraDays > 0 ? { currentPeriodEnd: addDaysIso(sub.currentPeriodEnd, extraDays), addonDays: (sub.addonDays || 0) + extraDays } : null,
  };
}
