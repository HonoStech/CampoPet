import React, { useEffect, useState } from 'react';
import { CheckCircle2, Circle } from 'lucide-react';
import { fetchFiscalSetupViaServer } from '../../lib/apiClient.ts';
import { classifyError } from '../../lib/errorHandling.ts';
import type { FiscalSetupStep, FiscalSetupStepId, SanitizedFiscalConfigDTO } from '../../types/domain.ts';
import { CARD, SECONDARY, TEXT, TITLE, WARNING } from './panel.ts';

const ACTIONS: Record<FiscalSetupStepId, string> = {
  company: 'Preencher',
  certificate: 'Enviar',
  taxes: 'Configurar',
  test_note: 'Emitir',
  production: 'Abrir',
  simples_rates: 'Informar',
  legacy_notes: 'Ver as notas',
  issue: 'Ler o termo',
  inbound: 'Ler o termo',
  devices: 'Ativar',
};

interface SetupStepsProps {
  storeId: string;
  /** Muda depois de cada gravação: os passos são conferidos de novo. */
  config: SanitizedFiscalConfigDTO;
  /** Muda quando uma nota sai ou é resolvida. */
  notesVersion: unknown;
  /** Muda quando as notificações do aparelho são ligadas ou desligadas. */
  devicesVersion?: number;
  onOpen: (step: FiscalSetupStepId) => void;
}

/** O que falta para a loja emitir notas. Some quando todos os passos obrigatórios estão prontos. */
export const SetupSteps: React.FC<SetupStepsProps> = ({ storeId, config, notesVersion, devicesVersion = 0, onOpen }) => {
  const [steps, setSteps] = useState<FiscalSetupStep[]>([]);
  const [problem, setProblem] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let isStale = false;
    fetchFiscalSetupViaServer(storeId)
      .then((res) => {
        if (isStale) return;
        setSteps(res.steps);
        setProblem('');
      })
      .catch((err: unknown) => !isStale && setProblem(classifyError(err).userMessage));
    return () => {
      isStale = true;
    };
  }, [storeId, config, notesVersion, devicesVersion, attempt]);

  if (problem) {
    return (
      <div role="alert" className={`${WARNING} flex flex-wrap items-center justify-between gap-3`}>
        <span>Não foi possível conferir o que falta para emitir. {problem}</span>
        <button type="button" onClick={() => setAttempt((n) => n + 1)} className={SECONDARY}>
          Conferir de novo
        </button>
      </div>
    );
  }
  const required = steps.filter((step) => !step.isOptional);
  const doneCount = required.filter((step) => step.isDone).length;
  if (doneCount === required.length) return null;
  const optional = steps.filter((step) => step.isOptional && !step.isDone);

  return (
    <section className={`${CARD} space-y-4`} aria-label="O que falta para emitir notas">
      <div>
        <h2 className={TITLE}>O que falta para emitir notas</h2>
        <p className={`mt-1 ${TEXT} tabular-nums`}>
          {doneCount} de {required.length} passos prontos.
        </p>
      </div>
      <StepList steps={required} onOpen={onOpen} />
      {optional.length > 0 && (
        <>
          <h3 className={`${TITLE} border-t border-[#DFD6BE] pt-4 dark:border-[#323A27]`}>Quando quiser</h3>
          <StepList steps={optional} onOpen={onOpen} />
        </>
      )}
    </section>
  );
};

function StepList({ steps, onOpen }: { steps: FiscalSetupStep[]; onOpen: (step: FiscalSetupStepId) => void }) {
  return (
    <ol className="space-y-3">
      {steps.map((step) => (
        <li key={step.id} className="flex items-start gap-2.5">
          {step.isDone ? (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700 dark:text-emerald-400" aria-label="Pronto" />
          ) : (
            <Circle className="mt-0.5 h-4 w-4 shrink-0 text-[#8A9367]" aria-label="Falta" />
          )}
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6]">{step.title}</p>
            <p className={TEXT}>{step.detail}</p>
          </div>
          {!step.isDone && (
            <button type="button" onClick={() => onOpen(step.id)} aria-label={`${ACTIONS[step.id]}: ${step.title}`} className={SECONDARY}>
              {ACTIONS[step.id]}
            </button>
          )}
        </li>
      ))}
    </ol>
  );
}
