/**
 * O que a loja contrata e quanto paga. A página de planos, o termo de uso e a cobrança fazem a conta aqui,
 * para o valor aceito ser sempre o valor cobrado.
 */
import type { AddonId, BillingCycle, BillingInvoice, OrganizationSubscription, PlanId, UserProfile } from '../types/domain.ts';
import { calculateRecurringMonthlyBrl } from './entitlements.ts';
import { ADDON_CATALOG, PLAN_CATALOG } from './plans.ts';
import { roundBrl } from './utils.ts';

/** Por quantos dias o Mercado Pago tenta de novo a cobrança automática recusada. */
export const CARD_RETRY_DAYS = 10;

export type SelectedAddons = Partial<Record<AddonId, number>>;
/** Preço mensal de cada adicional, somando as unidades. */
export type AddonPrices = Partial<Record<AddonId, number>>;

/** Checkout Pro paga um período por vez; no cartão recorrente, o Mercado Pago cobra sozinho a cada período. */
export type PlanPaymentMethod = Extract<BillingInvoice['paymentMethod'], 'checkout_pro' | 'cartao_recorrente'>;

/** O plano mensal é pago pelo cliente a cada mês, no Checkout Pro. O anual é cobrado sozinho, na recorrência do cartão. */
export const paymentMethodFor = (billingCycle: BillingCycle): PlanPaymentMethod =>
  billingCycle === 'annual' ? 'cartao_recorrente' : 'checkout_pro';

/** Situação do pedido com a cobrança automática já autorizada no Mercado Pago, antes do primeiro pagamento. */
export const describeAuthorizedCharge = (lastStatus: string | undefined): string =>
  lastStatus === 'rejected'
    ? 'A primeira cobrança não foi aprovada, e nada foi cobrado. O Mercado Pago tenta de novo por até 10 dias. Para usar outro cartão, faça outro pedido.'
    : 'Cobrança automática autorizada. Falta o Mercado Pago confirmar a primeira cobrança, o que pode levar 1 hora. O plano é liberado em seguida.';

export interface PlanSelection {
  planId: PlanId;
  billingCycle: BillingCycle;
  addons: SelectedAddons;
}

export interface QuoteLine {
  label: string;
  amountBrl: number;
}

export interface PlanQuote {
  lines: QuoteLine[];
  /** Meses pagos nesta cobrança. */
  months: 1 | 12;
  monthlyBrl: number;
  chargeBrl: number;
}

export function isPlanId(value: unknown): value is PlanId {
  return typeof value === 'string' && Object.hasOwn(PLAN_CATALOG, value);
}

/** Descarta adicional desconhecido, quantidade inválida e, com o plano informado, o que ele já inclui. */
export function sanitizeAddons(raw: unknown, planId?: PlanId): SelectedAddons {
  const out: SelectedAddons = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const def of Object.values(ADDON_CATALOG)) {
    if (planId && !def.eligiblePlans.includes(planId)) continue;
    const qty = Math.floor(Number((raw as Record<string, unknown>)[def.id]));
    if (Number.isFinite(qty) && qty > 0) out[def.id] = def.repeatable ? Math.min(20, qty) : 1;
  }
  return out;
}

/** Plano desconhecido devolve null: contratar outro no lugar cobraria o que ninguém escolheu. */
export function readPlanSelection(raw: { planId?: unknown; billingCycle?: unknown; addons?: unknown }): PlanSelection | null {
  if (!isPlanId(raw.planId)) return null;
  if (raw.billingCycle !== 'monthly' && raw.billingCycle !== 'annual') return null;
  return { planId: raw.planId, billingCycle: raw.billingCycle, addons: sanitizeAddons(raw.addons, raw.planId) };
}

export function quotePlan({ planId, billingCycle, addons }: PlanSelection): PlanQuote {
  const plan = PLAN_CATALOG[planId];
  const months = billingCycle === 'annual' ? 12 : 1;
  const planMonthly = billingCycle === 'annual' ? plan.annualMonthlyPriceBrl : plan.monthlyPriceBrl;
  const lines: QuoteLine[] = [{ label: `Plano ${plan.name}`, amountBrl: roundBrl(planMonthly * months) }];
  for (const def of Object.values(ADDON_CATALOG)) {
    const qty = addons[def.id] || 0;
    if (qty > 0) {
      lines.push({ label: qty > 1 ? `${def.name} (${qty})` : def.name, amountBrl: roundBrl(def.monthlyPriceBrl * qty * months) });
    }
  }
  const monthlyBrl = calculateRecurringMonthlyBrl(planId, billingCycle, addons);
  return { lines, months, monthlyBrl, chargeBrl: roundBrl(monthlyBrl * months) };
}

export const sumAddonPrices = (prices: AddonPrices): number => roundBrl(Object.values(prices).reduce((sum, brl) => sum + Number(brl || 0), 0));

/** Preço de hoje, ou o de uma tabela antiga. O que já foi contratado vale pelo preço gravado na assinatura e na fatura. */
export function priceAddons(addons: SelectedAddons | undefined, formerPrices: AddonPrices = {}): AddonPrices {
  const known = Object.entries(sanitizeAddons(addons)) as Array<[AddonId, number]>;
  return Object.fromEntries(known.map(([id, qty]) => [id, roundBrl((formerPrices[id] ?? ADDON_CATALOG[id].monthlyPriceBrl) * qty)]));
}

type PricedSubscription = Pick<OrganizationSubscription, 'planId' | 'billingCycle' | 'addons' | 'addonsBrl' | 'monthlyRecurringBrl'>;

/** Tabela em vigor quando a assinatura e a fatura ainda não guardavam o preço de cada adicional. */
const PRICES_BEFORE_RECORD: AddonPrices = { addon_fiscal: 39.9, addon_extra_register: 49.9, addon_extra_store: 49.9 };

/** Preço contratado de cada adicional. No registro anterior a esse campo, é a tabela que explica o que ele paga além do plano. */
export function contractedAddonPrices(sub: PricedSubscription): AddonPrices {
  if (sub.addonsBrl) return sub.addonsBrl;
  const paid = roundBrl(Math.max(0, sub.monthlyRecurringBrl - calculateRecurringMonthlyBrl(sub.planId, sub.billingCycle)));
  const today = priceAddons(sub.addons);
  const exact = [today, priceAddons(sub.addons, PRICES_BEFORE_RECORD)].find((prices) => sumAddonPrices(prices) === paid);
  if (exact) return exact;
  // Valor combinado à parte: reparte na proporção dos preços de hoje.
  const total = sumAddonPrices(today);
  return Object.fromEntries(Object.entries(today).map(([id, brl]) => [id, roundBrl((brl * paid) / total)]));
}

/** A assinatura depois de um adicional entrar ou sair. O plano e os outros adicionais continuam pelo preço contratado. */
export function changeAddonUnits(
  sub: PricedSubscription,
  id: AddonId,
  units: number,
  unitsBrl: number,
): Required<Pick<OrganizationSubscription, 'addons' | 'addonsBrl' | 'monthlyRecurringBrl'>> {
  const { [id]: had = 0, ...addons } = sub.addons || {};
  const { [id]: paid = 0, ...addonsBrl } = contractedAddonPrices(sub);
  const qty = had + units;
  const brl = qty > 0 ? Math.max(0, roundBrl(paid + unitsBrl)) : 0;
  return {
    addons: qty > 0 ? { ...addons, [id]: qty } : addons,
    addonsBrl: qty > 0 ? { ...addonsBrl, [id]: brl } : addonsBrl,
    monthlyRecurringBrl: roundBrl(sub.monthlyRecurringBrl - paid + brl),
  };
}

/** Quanto o cartão cobra por período: o valor contratado, e não o preço de hoje. */
export const recurringChargeBrl = (sub: Pick<OrganizationSubscription, 'billingCycle' | 'monthlyRecurringBrl'>): number =>
  sub.billingCycle === 'annual' ? roundBrl(sub.monthlyRecurringBrl * 12) : sub.monthlyRecurringBrl;

/** Escolha na URL e entre o login e a volta: `essential.annual.addon_extra_register-2`. */
export function encodeSelection({ planId, billingCycle, addons }: PlanSelection): string {
  return [planId, billingCycle, ...Object.entries(addons).map(([id, qty]) => `${id}-${qty}`)].join('.');
}

export function decodeSelection(text: string): PlanSelection | null {
  const [planId, billingCycle, ...rest] = text.split('.');
  return readPlanSelection({ planId, billingCycle, addons: Object.fromEntries(rest.map((part) => part.split('-'))) });
}

const DEFAULT_SELECTION: PlanSelection = { planId: 'essential', billingCycle: 'monthly', addons: {} };

/** `?contratar=essential.annual` abre a contratação. `?contratacao=<pedido>` é a volta do pagamento de uma loja nova. */
export function readContractingLink(search: string): { selection: PlanSelection; contractId: string } | null {
  const params = new URLSearchParams(search);
  const contractId = params.get('contratacao');
  if (contractId && contractId !== 'plano') return { selection: DEFAULT_SELECTION, contractId };
  const choice = params.get('contratar');
  return choice === null ? null : { selection: decodeSelection(choice) || DEFAULT_SELECTION, contractId: '' };
}

/** Volta do pagamento de uma loja que já usa o sistema. */
export const isPlanPaymentReturn = (search: string): boolean => new URLSearchParams(search).get('contratacao') === 'plano';

/** O cadastro atende uma loja só, e o administrador geral não pode perder o cargo dele. */
export function worksInAStore(profile: Partial<UserProfile> | null | undefined): boolean {
  if (profile?.role === 'super_admin') return true;
  return Boolean(profile?.storeId) && profile?.active !== false && profile?.role !== 'customer';
}
