import React, { useEffect, useState } from 'react';
import { fetchFiscalAlertsViaServer } from '../../lib/apiClient.ts';
import type { FiscalAlerts } from '../../types/domain.ts';
import { SECONDARY, WARNING } from './panel.ts';

const REFRESH_MS = 2 * 60_000;

interface FiscalAlertsBarProps {
  storeId: string;
  /** Muda quando o operador troca de tela: a situação é consultada de novo. */
  section: string;
  onOpenHub: () => void;
}

/** Venda sem nota não pode passar despercebida: o aviso aparece em qualquer tela, não só no Hub Fiscal. */
export const FiscalAlertsBar: React.FC<FiscalAlertsBarProps> = ({ storeId, section, onOpenHub }) => {
  const [loaded, setLoaded] = useState<{ storeId: string; alerts: FiscalAlerts } | null>(null);

  useEffect(() => {
    let isStale = false;
    const load = () =>
      fetchFiscalAlertsViaServer(storeId)
        .then(({ alerts }) => !isStale && setLoaded({ storeId, alerts }))
        // Sem internet, o caixa continua; a próxima consulta atualiza o aviso.
        .catch(() => undefined);
    void load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      isStale = true;
      clearInterval(timer);
    };
  }, [storeId, section]);

  const alerts = loaded?.storeId === storeId ? loaded.alerts : null;
  if (!alerts || section === 'fiscal') return null;
  const { needsAction, waiting, automationSuspended, emissionPaused } = alerts;
  const next = emissionPaused ? 'espera a emissão ser retomada' : 'aguarda a SEFAZ e será reenviada sozinha';
  const nextMany = emissionPaused ? 'esperam a emissão ser retomada' : 'aguardam a SEFAZ e serão reenviadas sozinhas';
  const messages = [
    automationSuspended && `As vendas estão saindo sem nota automática. ${automationSuspended}`,
    needsAction > 0 && (needsAction === 1 ? '1 nota precisa da sua atenção.' : `${needsAction} notas precisam da sua atenção.`),
    waiting > 0 && (waiting === 1 ? `1 nota ${next}.` : `${waiting} notas ${nextMany}.`),
  ].filter(Boolean);
  if (messages.length === 0) return null;

  return (
    <div role="status" className={`${WARNING} flex flex-wrap items-center justify-between gap-3`}>
      <span>{messages.join(' ')}</span>
      <button type="button" onClick={onOpenHub} className={SECONDARY}>
        Abrir o Hub Fiscal
      </button>
    </div>
  );
};
