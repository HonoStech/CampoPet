/** Aviso do plano no topo do sistema. O do plano anual fecha e volta na etapa seguinte; depois do vencimento, fica na tela. */
import { X } from 'lucide-react';
import React, { useState } from 'react';
import type { PlanNotice } from '../lib/planNotice.ts';
import { closePlanNotice, readClosedPlanNotice } from '../lib/session.ts';

interface PlanNoticeBarProps {
  notice: PlanNotice;
  organizationId: string;
  onOpenBilling?: () => void;
}

export function PlanNoticeBar({ notice, organizationId, onOpenBilling }: PlanNoticeBarProps) {
  const [closedNow, setClosedNow] = useState<string | null>(null);
  const { closeKey } = notice;
  const storageKey = closeKey && `${organizationId}:${closeKey}`;
  if (closeKey && (closedNow === storageKey || readClosedPlanNotice(organizationId) === closeKey)) return null;

  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#964427]/35 bg-[#F8E9DF] px-4 py-3 text-xs text-[#964427] dark:border-[#964427]/55 dark:bg-[#2F1D17] dark:text-[#F0997B]"
    >
      <span className="min-w-0 flex-1">{notice.text}</span>
      {onOpenBilling && (
        <button
          type="button"
          onClick={onOpenBilling}
          className="rounded-lg bg-[#964427] px-3 py-1.5 font-semibold text-[#FFFDF7] hover:bg-[#7D381F] cursor-pointer"
        >
          Abrir Meu Plano
        </button>
      )}
      {closeKey && storageKey && (
        <button
          type="button"
          aria-label="Fechar aviso"
          onClick={() => {
            closePlanNotice(organizationId, closeKey);
            setClosedNow(storageKey);
          }}
          className="rounded-lg p-1.5 hover:bg-[#964427]/10 cursor-pointer"
        >
          <X className="h-4 w-4" />
        </button>
      )}
    </div>
  );
}
