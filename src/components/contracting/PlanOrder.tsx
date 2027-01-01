import React from 'react';
import { Minus, Plus } from 'lucide-react';
import { paymentMethodFor, quotePlan, sanitizeAddons, type PlanSelection } from '../../lib/contracting.ts';
import { ADDON_CATALOG, PLAN_CATALOG } from '../../lib/plans.ts';
import { formatBRL } from '../../lib/utils.ts';
import type { AddonId, PlanId } from '../../types/domain.ts';
import { INNER_BOX, INPUT_LABEL, PAGE_TEXT, SOFT_TEXT } from './styles.ts';

const PLAN_IDS = Object.keys(PLAN_CATALOG) as PlanId[];

interface PlanOrderProps {
  selection: PlanSelection;
  onChange: (next: PlanSelection) => void;
}

/** Plano, período e adicionais, com o preço de cada escolha. */
export const PlanOrder: React.FC<PlanOrderProps> = ({ selection, onChange }) => {
  const isAnnual = selection.billingCycle === 'annual';
  const setAddon = (id: AddonId, qty: number) => onChange({ ...selection, addons: sanitizeAddons({ ...selection.addons, [id]: qty }, selection.planId) });
  const addons = Object.values(ADDON_CATALOG).filter((def) => def.eligiblePlans.includes(selection.planId));

  return (
    <div className={`space-y-4 text-sm ${PAGE_TEXT}`}>
      <fieldset>
        <legend className={INPUT_LABEL}>Plano</legend>
        <div className="mt-1.5 space-y-2">
          {PLAN_IDS.map((id) => {
            const plan = PLAN_CATALOG[id];
            return (
              <label key={id} className={`flex items-start gap-2.5 cursor-pointer ${INNER_BOX}`}>
                <input
                  type="radio"
                  name="plano"
                  checked={selection.planId === id}
                  onChange={() => onChange({ ...selection, planId: id, addons: sanitizeAddons(selection.addons, id) })}
                  className="mt-1 h-4 w-4 shrink-0 accent-[#3D4C20]"
                />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap justify-between gap-x-3 font-semibold">
                    <span>{plan.name}</span>
                    <span className="tabular-nums">
                      {isAnnual ? `${formatBRL(plan.annualTotalBrl)} por ano` : `${formatBRL(plan.monthlyPriceBrl)} por mês`}
                    </span>
                  </span>
                  <span className={`block text-xs ${SOFT_TEXT}`}>{plan.tagline}</span>
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>

      <fieldset>
        <legend className={INPUT_LABEL}>Período</legend>
        <div className="mt-1.5 grid gap-2 sm:grid-cols-2">
          {(['monthly', 'annual'] as const).map((cycle) => (
            <label key={cycle} className={`flex items-start gap-2.5 cursor-pointer ${INNER_BOX}`}>
              <input
                type="radio"
                name="periodo"
                checked={selection.billingCycle === cycle}
                onChange={() => onChange({ ...selection, billingCycle: cycle })}
                className="mt-0.5 h-4 w-4 shrink-0 accent-[#3D4C20]"
              />
              <span>
                <span className="font-semibold">{cycle === 'annual' ? 'Anual' : 'Mensal'}</span>
                <span className={`block text-xs ${SOFT_TEXT}`}>
                  {cycle === 'annual' ? 'Cobrança automática de 12 meses por vez, renovada todo ano até você cancelar. O plano sai cerca de 2 meses mais barato. Os adicionais não têm desconto.' : 'Você paga um mês por vez, com Pix, cartão, boleto ou saldo. Nada é cobrado sozinho.'}
                </span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      {addons.length > 0 && (
        <fieldset>
          <legend className={INPUT_LABEL}>Adicionais (opcional)</legend>
          <div className="mt-1.5 space-y-2">
            {addons.map((def) => {
              const qty = selection.addons[def.id] || 0;
              return (
                <div key={def.id} className={`flex items-start justify-between gap-3 ${INNER_BOX}`}>
                  <div className="min-w-0">
                    <p className="font-semibold">
                      {def.name} <span className="tabular-nums">+{formatBRL(def.monthlyPriceBrl)}/mês</span>
                    </p>
                    <p className={`text-xs ${SOFT_TEXT}`}>{def.description}</p>
                  </div>
                  {def.repeatable ? (
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={qty === 0}
                        aria-label={`Tirar ${def.name}`}
                        onClick={() => setAddon(def.id, qty - 1)}
                        className="rounded border border-[#DFD6BE] p-2 disabled:opacity-40 dark:border-[#323A27] cursor-pointer disabled:cursor-default"
                      >
                        <Minus className="h-3.5 w-3.5" />
                      </button>
                      <span className="w-6 text-center font-semibold tabular-nums">{qty}</span>
                      <button
                        type="button"
                        aria-label={`Incluir ${def.name}`}
                        onClick={() => setAddon(def.id, qty + 1)}
                        className="rounded border border-[#DFD6BE] p-2 dark:border-[#323A27] cursor-pointer"
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ) : (
                    <input
                      type="checkbox"
                      aria-label={`Incluir ${def.name}`}
                      checked={qty > 0}
                      onChange={(e) => setAddon(def.id, e.target.checked ? 1 : 0)}
                      className="mt-1 h-5 w-5 shrink-0 accent-[#3D4C20] cursor-pointer"
                    />
                  )}
                </div>
              );
            })}
          </div>
        </fieldset>
      )}
    </div>
  );
};

/** Quanto será cobrado, por quanto tempo vale e se renova. A conta é a mesma que o servidor cobra. */
export const OrderTotal: React.FC<{ selection: PlanSelection }> = ({ selection }) => {
  const { lines, months, chargeBrl } = quotePlan(selection);
  const period = months === 12 ? '12 meses' : '1 mês';
  return (
    <div className={`space-y-2 text-sm ${PAGE_TEXT}`}>
      {lines.map((line) => (
        <p key={line.label} className="flex justify-between gap-3">
          <span>
            {line.label} ({period})
          </span>
          <span className="shrink-0 tabular-nums">{formatBRL(line.amountBrl)}</span>
        </p>
      ))}
      <p className="flex justify-between gap-3 border-t border-[#DFD6BE] pt-2 text-base font-bold dark:border-[#323A27]">
        <span>Total cobrado agora</span>
        <span className="shrink-0 tabular-nums">{formatBRL(chargeBrl)}</span>
      </p>
      <p className="text-xs font-semibold">
        {paymentMethodFor(selection.billingCycle) === 'checkout_pro'
          ? `Pagamento único: vale por ${period} e não renova sozinho.`
          : `Cobrança automática de ${formatBRL(chargeBrl)} a cada ${period}, no cartão ou em outro meio que você escolher no Mercado Pago, até você cancelar.`}
      </p>
      <p className={`text-xs ${SOFT_TEXT}`}>Você pode desistir em até 7 dias e receber tudo de volta.</p>
    </div>
  );
};
