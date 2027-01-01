import React, { useState } from 'react';
import { fetchFiscalAutomationTerm, setFiscalAutomationViaServer, updateStoreFiscalConfig } from '../../lib/apiClient.ts';
import type { FiscalAutomationTerm, FiscalIssueTriggers } from '../../types/domain.ts';
import { AutomationTermModal } from './AutomationTermModal.tsx';
import { CARD, DANGER, PRIMARY, SECONDARY, TEXT, TITLE, WARNING, type FiscalConfigPanelProps } from './panel.ts';
import { formatDateTimeBR } from '../../lib/utils.ts';

const TRIGGERS: { key: keyof FiscalIssueTriggers; label: string; hint: string }[] = [
  { key: 'counter', label: 'Venda no caixa', hint: 'Ao concluir a venda.' },
  { key: 'delivery', label: 'Pedido para entrega', hint: 'Quando o pedido sai para entrega. A nota vai junto com a mercadoria.' },
  { key: 'pickup', label: 'Pedido para retirada', hint: 'Quando o cliente retira na loja.' },
];

interface FiscalAutomationPanelProps extends FiscalConfigPanelProps {
  isOwner: boolean;
}

/** Emissão manual ou automática. A automática só liga com a ciência do proprietário. */
export const FiscalAutomationPanel: React.FC<FiscalAutomationPanelProps> = ({ storeId, config, busy, errorMsg, run, onConfig, isOwner }) => {
  const { issue } = config.automation;
  const [triggers, setTriggers] = useState(issue.triggers);
  const [term, setTerm] = useState<FiscalAutomationTerm | null>(null);

  const hasChangedTriggers = TRIGGERS.some(({ key }) => triggers[key] !== issue.triggers[key]);
  const hasTrigger = Object.values(triggers).some(Boolean);

  const openTerm = () =>
    void run(async () => {
      setTerm((await fetchFiscalAutomationTerm(storeId, 'issue', triggers)).term);
    });

  const accept = (accepted: FiscalAutomationTerm, confirmations: boolean[], declaredName: string) =>
    void run(async () => {
      const res = await setFiscalAutomationViaServer(storeId, 'issue', {
        enabled: true,
        triggers,
        termHash: accepted.hash,
        confirmations,
        declaredName,
      });
      onConfig(res.config);
      setTerm(null);
      return 'Emissão automática ligada. O registro da sua ciência foi guardado.';
    });

  const turnOff = () =>
    void run(async () => {
      onConfig((await setFiscalAutomationViaServer(storeId, 'issue', { enabled: false })).config);
      return 'Emissão manual: as próximas notas só saem quando alguém pedir.';
    });

  const togglePause = () =>
    void run(async () => {
      const { config: saved } = await updateStoreFiscalConfig(storeId, { emissionPaused: !config.emissionPaused });
      onConfig(saved);
      return saved.emissionPaused ? 'Envio de notas pausado.' : 'Envio de notas retomado. As pendentes estão na aba Pendências.';
    });

  return (
    <div className="grid gap-5 lg:grid-cols-[3fr_2fr]">
      <section className={`${CARD} space-y-4`}>
        <div>
          <h2 className={TITLE}>Como as notas saem: {issue.enabled ? 'automática' : 'manual'}</h2>
          <p className={`mt-1 ${TEXT}`}>
            {issue.enabled
              ? `Ligada por ${issue.acceptedByName} em ${formatDateTimeBR(issue.acceptedAt)}.`
              : 'No modo manual, alguém da loja escolhe em cada venda ou pedido se a nota sai.'}
          </p>
        </div>

        {issue.suspendedReason && (
          <p role="alert" className={WARNING}>
            {issue.suspendedReason}
          </p>
        )}

        <fieldset className="space-y-2" disabled={busy || !isOwner}>
          <legend className="text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6]">No modo automático, a nota sai em:</legend>
          {TRIGGERS.map(({ key, label, hint }) => (
            <label key={key} className="flex items-start gap-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]">
              <input
                type="checkbox"
                checked={triggers[key]}
                onChange={(e) => setTriggers({ ...triggers, [key]: e.target.checked })}
                className="mt-0.5 h-4 w-4 accent-[#3D4C20]"
              />
              <span>
                <span className="font-medium">{label}</span>
                <span className={`block ${TEXT}`}>{hint}</span>
              </span>
            </label>
          ))}
        </fieldset>

        <div className="flex flex-wrap gap-2">
          {(!issue.enabled || hasChangedTriggers) && (
            <button type="button" disabled={busy || !isOwner || !hasTrigger} onClick={openTerm} className={PRIMARY}>
              {issue.enabled ? 'Ler o termo e aplicar a mudança' : 'Ler o termo e ligar a automática'}
            </button>
          )}
          {(issue.enabled || issue.suspendedReason) && (
            <button type="button" disabled={busy} onClick={turnOff} className={SECONDARY}>
              Voltar para a manual
            </button>
          )}
        </div>
        {!isOwner && <p className={TEXT}>Só o proprietário da loja liga a emissão automática. O gerente pode voltar para a manual.</p>}
      </section>

      {isOwner && (
        <section className={`${CARD} space-y-3`}>
          <h2 className={TITLE}>Pausar o envio</h2>
          <p className={TEXT}>
            Use se notas estiverem saindo com erro. Vendas e pedidos continuam normais e as notas esperam em Pendências. Vale para os dois modos.
          </p>
          <button type="button" disabled={busy} onClick={togglePause} className={config.emissionPaused ? PRIMARY : DANGER}>
            {config.emissionPaused ? 'Retomar o envio' : 'Pausar o envio de notas'}
          </button>
        </section>
      )}

      {term && <AutomationTermModal term={term} busy={busy} errorMsg={errorMsg} onAccept={accept} onClose={() => setTerm(null)} />}
    </div>
  );
};
