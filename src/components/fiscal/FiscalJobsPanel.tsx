import React from 'react';
import { RefreshCw } from 'lucide-react';
import { dismissFiscalJobViaServer, runFiscalJobsViaServer } from '../../lib/apiClient.ts';
import { describeFiscalOutcome } from '../../lib/fiscalAutomation.ts';
import type { FiscalJobView } from '../../types/domain.ts';
import { CARD, PRIMARY, SECONDARY, TEXT, TITLE, type FiscalPanelProps } from './panel.ts';
import { formatDateTimeBR } from '../../lib/utils.ts';

const ORIGIN: Record<FiscalJobView['trigger'], string> = {
  counter: 'Venda no caixa',
  delivery: 'Pedido para entrega',
  pickup: 'Pedido para retirada',
  manual: 'Pedido de nota manual',
};

interface FiscalJobsPanelProps extends FiscalPanelProps {
  jobs: FiscalJobView[];
  /** Recarrega a lista de pendências e a de notas. */
  onChanged: () => Promise<void>;
  onOpenNote: (fiscalDocId: string) => void;
  /** Cancelar a nota e dispensar a pendência ficam com o gerente e o proprietário. */
  canManage: boolean;
}

/** Notas que ainda não saíram ou que precisam ser canceladas. A venda já está valendo em todos os casos. */
export const FiscalJobsPanel: React.FC<FiscalJobsPanelProps> = ({ storeId, busy, run, jobs, onChanged, onOpenNote, canManage }) => {
  const retry = (job: FiscalJobView) => {
    if (job.askedScope && !window.confirm(`${job.lastError} Emitir a nota do pedido ${job.orderNumber}?`)) return;
    void run(async () => {
      try {
        const { result } = await runFiscalJobsViaServer(storeId, { jobId: job.id, confirmedScope: job.askedScope });
        const text = result?.document ? describeFiscalOutcome(result.document) : result?.problem || '';
        return result?.document?.status === 'authorized' ? text : { problem: text || 'A nota ainda não saiu. Veja o motivo na lista.' };
      } finally {
        await onChanged();
      }
    });
  };

  const retryAll = () =>
    void run(async () => {
      const { processed = 0, authorized = 0, remaining = 0 } = await runFiscalJobsViaServer(storeId);
      await onChanged();
      if (processed === 0) return { problem: 'As notas da lista precisam de correção antes de sair. Veja o motivo em cada uma.' };
      const rest = remaining > 0 ? ` Faltam ${remaining}: toque de novo para continuar.` : '';
      const text = `${authorized} de ${processed} nota(s) saíram.${rest}`;
      return authorized === processed ? text : { problem: `${text} As outras continuam na lista, com o motivo.` };
    });

  const dismiss = (job: FiscalJobView) => {
    if (!window.confirm(`Tirar o pedido ${job.orderNumber} da lista? A nota desta venda não será emitida por aqui. A decisão fica registrada.`)) return;
    void run(async () => {
      await dismissFiscalJobViaServer(storeId, job.id);
      await onChanged();
      return `Pedido ${job.orderNumber} saiu da lista de pendências.`;
    });
  };

  return (
    <section className={`${CARD} space-y-4`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className={TITLE}>Pendências</h2>
          <p className={`mt-1 ${TEXT}`}>A venda já está registrada. Falta só a nota.</p>
        </div>
        {jobs.some((job) => job.kind === 'issue') && (
          <button type="button" disabled={busy} onClick={retryAll} className={PRIMARY}>
            <RefreshCw className="h-3.5 w-3.5" /> Enviar as pendentes
          </button>
        )}
      </div>

      {jobs.length === 0 && <p className={`py-6 text-center ${TEXT}`}>Nenhuma pendência. Todas as notas pedidas já saíram.</p>}

      <ul className="space-y-2.5">
        {jobs.map((job) => {
          const isCancel = job.kind === 'cancel_note';
          return (
            <li
              key={job.id}
              className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FCF9F0] dark:bg-[#161A12] p-3.5 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <p className="font-semibold">
                  Pedido {job.orderNumber}
                  {isCancel ? ': cancelar a nota' : ` · ${job.model === '65' ? 'NFC-e' : 'NF-e'}`}
                </p>
                <p className={TEXT}>
                  {isCancel ? 'O pedido foi cancelado, mas a nota continua valendo.' : ORIGIN[job.trigger]} · {formatDateTimeBR(job.createdAt)}
                </p>
                {job.lastError && <p className={job.status === 'needs_action' ? 'text-rose-700 dark:text-rose-300' : TEXT}>{job.lastError}</p>}
                {job.status === 'waiting' && job.attempts > 0 && (
                  <p className={TEXT}>
                    {job.attempts} tentativa(s). Próxima a partir de {formatDateTimeBR(job.nextAttemptAt)}.
                  </p>
                )}
                {job.status === 'running' && <p className={TEXT}>Enviando agora.</p>}
              </div>
              <div className="flex flex-wrap gap-2">
                {isCancel ? (
                  <button type="button" disabled={busy} onClick={() => onOpenNote(job.fiscalDocId)} className={PRIMARY}>
                    {canManage ? 'Ver a nota e cancelar' : 'Ver a nota'}
                  </button>
                ) : (
                  <button type="button" disabled={busy || job.status === 'running'} onClick={() => retry(job)} className={PRIMARY}>
                    Enviar agora
                  </button>
                )}
                {canManage && (
                  <button type="button" disabled={busy || job.status === 'running'} onClick={() => dismiss(job)} className={SECONDARY}>
                    Tirar da lista
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
};
