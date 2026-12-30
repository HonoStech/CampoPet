import React, { useState } from 'react';
import { ArrowUpRight, Lock, Plus, Sparkles, X } from 'lucide-react';
import { ADDON_CATALOG, ASK_OWNER_FOR_PLAN, PLAN_CATALOG } from '../lib/plans.ts';
import { formatBRL } from '../lib/utils.ts';
import type { AddonId, PlanId } from '../types/domain.ts';

interface UpgradePromptModalProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  reason: string;
  current?: number;
  limit?: number;
  upgradePlanId?: PlanId;
  addonId?: AddonId;
  isDemo?: boolean;
  /** Falta para quem não cuida do plano. */
  onGoToBilling?: () => void;
  onActivateAddon?: (addonId: AddonId) => Promise<void>;
  onSimulatePlan?: (planId: PlanId) => Promise<void>;
}

export const UpgradePromptModal: React.FC<UpgradePromptModalProps> = ({
  open,
  onClose,
  title,
  reason,
  current,
  limit,
  upgradePlanId = 'essential',
  addonId,
  isDemo,
  onGoToBilling,
  onActivateAddon,
  onSimulatePlan,
}) => {
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  if (!open) return null;

  const targetPlan = PLAN_CATALOG[upgradePlanId] || PLAN_CATALOG.essential;
  const addon = addonId ? ADDON_CATALOG[addonId] : undefined;
  const pct =
    current !== undefined && limit !== undefined && limit > 0
      ? Math.min(100, Math.round((current / limit) * 100))
      : null;

  const handleAddon = async () => {
    if (!addon || !onActivateAddon) return;
    setBusy(true);
    setErrMsg(null);
    try {
      await onActivateAddon(addon.id);
      onClose();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Não foi possível ativar o adicional.');
    } finally {
      setBusy(false);
    }
  };

  const handleSimPlan = async () => {
    if (!onSimulatePlan) return;
    setBusy(true);
    setErrMsg(null);
    try {
      await onSimulatePlan(targetPlan.id);
      onClose();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Não foi possível alternar o plano.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title || 'Recurso do plano superior'}
    >
      <div className="w-full max-w-lg rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6 shadow-2xl dark:border-[#323A27] dark:bg-[#1D2218]">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[#964427]/30 bg-[#F8E9DF] text-[#964427] dark:border-[#964427]/50 dark:bg-[#2F1D17] dark:text-[#F0997B]">
              <Lock className="h-4 w-4" />
            </span>
            <div>
              <h2 className="text-base font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                {title || 'Recurso ou cota do plano atingida'}
              </h2>
              <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                Controle de assinatura CampoPet
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar janela"
            className="rounded-lg p-1.5 text-[#4E5C2E] hover:bg-[#F1EBDB] dark:text-[#B4BEA3] dark:hover:bg-[#282F21] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-4 text-sm text-[#2C3618] dark:text-[#F4F1E6]">{reason}</p>

        {pct !== null && current !== undefined && limit !== undefined && (
          <div className="mt-4 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3 dark:border-[#323A27] dark:bg-[#141710]">
            <div className="flex items-center justify-between text-xs font-medium text-[#2C3618] dark:text-[#F4F1E6]">
              <span>Uso atual do plano</span>
              <span className="tabular-nums font-bold">
                {current} / {limit} ({pct}%)
              </span>
            </div>
            <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-[#DFD6BE] dark:bg-[#323A27]">
              <div
                className="h-full bg-[#964427] transition-all"
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>
        )}

        <div className="mt-4 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-4 dark:border-[#323A27] dark:bg-[#141710]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold uppercase tracking-wide text-[#3D4C20] dark:text-[#A9BD78]">
              Plano {targetPlan.name} · {formatBRL(targetPlan.monthlyPriceBrl)}/mês
            </span>
            <span className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3] tabular-nums">
              Anual: {formatBRL(targetPlan.annualTotalBrl)}
            </span>
          </div>
          <ul className="mt-2 space-y-1 text-xs text-[#2C3618] dark:text-[#F4F1E6]">
            {targetPlan.highlights.slice(0, 4).map((item) => (
              <li key={item}>· {item}</li>
            ))}
          </ul>
        </div>

        {errMsg && (
          <p className="mt-3 text-xs font-medium text-[#964427] dark:text-[#F0997B]">
            {errMsg}
          </p>
        )}

        <div className="mt-5 flex flex-wrap items-center justify-end gap-2.5">
          {addon && onActivateAddon && (
            <button
              type="button"
              disabled={busy}
              onClick={handleAddon}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#3D4C20] bg-[#EBF0DB] px-3.5 py-2 text-xs font-semibold text-[#2C3618] hover:bg-[#DFE7C8] disabled:opacity-60 dark:border-[#6A8339] dark:bg-[#242C1B] dark:text-[#F4F1E6] cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
              Ativar {addon.name} (+{formatBRL(addon.monthlyPriceBrl)}/mês)
            </button>
          )}

          {isDemo && onSimulatePlan && (
            <button
              type="button"
              disabled={busy}
              onClick={handleSimPlan}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3.5 py-2 text-xs font-semibold text-[#2C3618] hover:bg-[#F1EBDB] disabled:opacity-60 dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6] cursor-pointer"
            >
              <Sparkles className="h-3.5 w-3.5" />
              Simular {targetPlan.name} na Demo
            </button>
          )}

          {onGoToBilling ? (
            <button
              type="button"
              onClick={() => {
                onClose();
                onGoToBilling();
              }}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
            >
              Ver em Meu Plano &amp; Uso
              <ArrowUpRight className="h-3.5 w-3.5" />
            </button>
          ) : (
            <p className="text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6]">{ASK_OWNER_FOR_PLAN}</p>
          )}
        </div>
      </div>
    </div>
  );
};
