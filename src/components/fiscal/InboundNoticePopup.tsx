import React, { useCallback, useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { confirmInboundNoticesViaServer, fetchInboundNoticesViaServer, manifestInboundDfeViaServer } from '../../lib/apiClient.ts';
import { classifyError } from '../../lib/errorHandling.ts';
import { formatBRL, formatDateTimeBR } from '../../lib/utils.ts';
import type { InboundNotice, InboundNotices } from '../../types/domain.ts';
import { DANGER, PRIMARY, SECONDARY, TEXT, TITLE, WARNING } from './panel.ts';
import { PushToggle } from './PushToggle.tsx';

const REFRESH_MS = 2 * 60_000;
const SNOOZE_MS = 4 * 60 * 60_000;

interface InboundNoticePopupProps {
  storeId: string;
  /** Alguém tocou na notificação do aparelho: a janela abre mesmo depois de "Ver depois". */
  isRequested: boolean;
  onRequestHandled: () => void;
  /** Muda quando chega uma notificação com a tela aberta. */
  refreshSignal: number;
  /** No caixa, a janela não cobre a venda: aparece uma faixa, e a pessoa abre quando puder. */
  isCompact: boolean;
  /** Outra janela de aviso está no mesmo lugar. */
  isCovered: boolean;
  onOpenHub: () => void;
}

type Kind = 'awaiting' | 'acknowledged' | 'unanswered' | 'review';
const KINDS: Kind[] = ['awaiting', 'acknowledged', 'unanswered', 'review'];
/** Cada confirmação vale só para as notas que a pessoa viu. */
const MAX_SHOWN = 20;
const MAX_QUESTIONS = 3;

const plural = (count: number, one: string, many: string) => (count === 1 ? one : `${count} ${many}`);
const HEADINGS: Record<Kind, (count: number) => string> = {
  awaiting: (n) => plural(n, '1 nota nova contra o CNPJ da loja', 'notas novas contra o CNPJ da loja'),
  acknowledged: (n) => plural(n, 'O sistema registrou a ciência de 1 nota', 'notas com a ciência registrada pelo sistema'),
  unanswered: (n) => plural(n, 'Falta responder 1 compra', 'compras sem resposta'),
  review: (n) => plural(n, '1 nota para conferir no estoque', 'notas para conferir no estoque'),
};
const EXPLANATIONS: Record<Kind, string> = {
  awaiting: 'Dar ciência informa ao Fisco que você sabe da nota e libera o XML completo. Não confirma a compra.',
  acknowledged: 'Confira se as compras são da loja. Depois, confirme ou recuse cada uma em até 90 dias da autorização da nota.',
  unanswered: 'O prazo está acabando. Sem resposta, o Fisco pode considerar a compra confirmada.',
  review: 'Só a loja sabe responder o que está escrito em cada uma. Resolva no Hub Fiscal, aba "Notas de compra".',
};

const snoozeKey = (storeId: string) => `campopet_notas_adiadas:${storeId}`;

/** Notas que a pessoa deixou para depois. Nota nova abre a janela de novo. */
function readSnoozed(storeId: string): Set<string> {
  try {
    const saved = JSON.parse(localStorage.getItem(snoozeKey(storeId)) || 'null') as { until: number; ids: string[] } | null;
    return new Set(saved && saved.until > Date.now() ? saved.ids : []);
  } catch {
    return new Set();
  }
}

function writeSnoozed(storeId: string, ids: string[]): void {
  try {
    localStorage.setItem(snoozeKey(storeId), JSON.stringify({ until: Date.now() + SNOOZE_MS, ids }));
  } catch {
    // Navegador sem armazenamento: a janela volta na próxima consulta.
  }
}

const StockQuestions: React.FC<{ questions: string[] }> = ({ questions }) => (
  <ul className={`list-disc pl-4 ${TEXT}`}>
    {questions.slice(0, MAX_QUESTIONS).map((question) => (
      <li key={question}>{question}</li>
    ))}
    {questions.length > MAX_QUESTIONS && <li>E mais {questions.length - MAX_QUESTIONS}.</li>}
  </ul>
);

/**
 * Notas emitidas contra o CNPJ da loja: ciência manual e confirmação das que o sistema registrou.
 * Quem usa passa `key={storeId}`: aviso, erro e espera de uma loja nunca aparecem em outra.
 */
export const InboundNoticePopup: React.FC<InboundNoticePopupProps> = ({
  storeId,
  isRequested,
  onRequestHandled,
  refreshSignal,
  isCompact,
  isCovered,
  onOpenHub,
}) => {
  const [notices, setNotices] = useState<InboundNotices | null>(null);
  const [snoozed, setSnoozed] = useState(() => readSnoozed(storeId));
  const [isOpenInCompact, setOpenInCompact] = useState(false);
  const [refusing, setRefusing] = useState<InboundNotice | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; isProblem: boolean } | null>(null);

  const load = useCallback(
    () =>
      fetchInboundNoticesViaServer(storeId)
        .then((res) => setNotices(res.notices))
        // Sem internet ou sem o módulo no plano, não há o que mostrar; a próxima consulta tenta de novo.
        .catch(() => undefined),
    [storeId],
  );

  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      setSnoozed(readSnoozed(storeId));
      void load();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [storeId, load]);

  useEffect(() => {
    if (refreshSignal > 0) void load();
  }, [refreshSignal, load]);

  useEffect(() => {
    if (!isRequested) return;
    onRequestHandled();
    writeSnoozed(storeId, []);
    setSnoozed(new Set());
    setOpenInCompact(true);
    void load();
  }, [isRequested, onRequestHandled, storeId, load]);

  const groups = KINDS.map((kind) => ({ kind, notes: notices?.[kind] ?? [] })).filter(({ notes }) => notes.length > 0);
  const problem = notices?.problem || '';
  const visibleIds = [...groups.flatMap(({ kind, notes }) => notes.map((n) => `${kind}:${n.id}`)), ...(problem ? [`problem:${problem}`] : [])];
  const isSnoozed = visibleIds.every((id) => snoozed.has(id));
  if (!notices || isCovered || (isSnoozed && !message)) return null;

  const snooze = () => {
    writeSnoozed(storeId, visibleIds);
    setSnoozed(new Set(visibleIds));
    setOpenInCompact(false);
    setRefusing(null);
    setMessage(null);
  };

  const run = async (action: () => Promise<string | { problem: string }>) => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await action();
      setMessage(typeof result === 'string' ? { text: result, isProblem: false } : { text: result.problem, isProblem: true });
    } catch (err) {
      setMessage({ text: classifyError(err).userMessage, isProblem: true });
    } finally {
      await load();
      setBusy(false);
    }
  };

  const answer = (note: InboundNotice, event: 'ciencia' | 'confirmacao' | 'desconhecimento') =>
    void run(async () => {
      const res = await manifestInboundDfeViaServer(storeId, note.accessKey, event);
      setRefusing(null);
      if (event === 'ciencia') return `Ciência registrada na SEFAZ: ${note.issuerName}, NF-e ${note.number}.`;
      return res.status === 'confirmacao' ? 'Compra confirmada na SEFAZ.' : 'Recusa registrada na SEFAZ. O fornecedor consegue ver essa recusa.';
    });

  const acknowledgeAll = (notes: InboundNotice[]) =>
    void run(async () => {
      let done = 0;
      for (const note of notes) {
        try {
          await manifestInboundDfeViaServer(storeId, note.accessKey, 'ciencia');
          done += 1;
        } catch (err) {
          return { problem: `${done} de ${notes.length} registradas. ${note.issuerName}, NF-e ${note.number}: ${classifyError(err).userMessage}` };
        }
      }
      return `Ciência registrada na SEFAZ em ${plural(done, '1 nota', 'notas')}.`;
    });

  const confirmRead = (kind: 'acknowledged' | 'review', notes: InboundNotice[]) =>
    void run(async () => {
      await confirmInboundNoticesViaServer(storeId, kind, notes.map((n) => n.id));
      if (kind === 'review') return 'Leitura confirmada. O que falta responder fica no Hub Fiscal, aba "Notas de compra".';
      return 'Leitura confirmada. As compras ficam no Hub Fiscal para você confirmar ou recusar.';
    });

  if (isCompact && !isOpenInCompact) {
    return (
      <div role="status" className={`${WARNING} flex flex-wrap items-center justify-between gap-3`}>
        <span>{[...(problem ? ['A busca de notas parou'] : []), ...groups.map(({ kind, notes }) => HEADINGS[kind](notes.length))].join('. ')}.</span>
        <button type="button" onClick={() => setOpenInCompact(true)} className={SECONDARY}>
          Ver notas
        </button>
      </div>
    );
  }

  return (
    <section
      role="dialog"
      aria-label="Notas contra o CNPJ da loja"
      className="fixed bottom-5 right-5 z-40 flex max-h-[80vh] w-[calc(100%-2.5rem)] max-w-md flex-col rounded-2xl border border-[#DFD6BE] bg-[#FFFDF7] shadow-xl dark:border-[#323A27] dark:bg-[#1D2218]"
    >
      <header className="flex items-center justify-between gap-3 border-b border-[#DFD6BE] px-4 py-3 dark:border-[#323A27]">
        <h2 className={TITLE}>Notas contra o CNPJ da loja{notices.isTest ? ' (teste)' : ''}</h2>
        <button
          type="button"
          onClick={snooze}
          aria-label="Fechar e ver depois"
          className="cursor-pointer rounded p-1 text-[#5B673D] hover:bg-[#EFE9D8] dark:text-[#A7B293] dark:hover:bg-[#252B1E]"
        >
          <X className="h-4 w-4" />
        </button>
      </header>

      <div className="space-y-4 overflow-y-auto px-4 py-3">
        {message && (
          <p role={message.isProblem ? 'alert' : 'status'} className={message.isProblem ? WARNING : TEXT}>
            {message.text}
          </p>
        )}
        {problem && (
          <p role="alert" className={WARNING}>
            A busca de notas contra o CNPJ parou. {problem}
          </p>
        )}
        {groups.map(({ kind, notes }) => (
          <div key={kind} className="space-y-2">
            <h3 className={TITLE}>{HEADINGS[kind](notes.length)}</h3>
            <p className={TEXT}>{EXPLANATIONS[kind]}</p>
            <ul className="divide-y divide-[#DFD6BE]/70 dark:divide-[#323A27]">
              {notes.slice(0, MAX_SHOWN).map((note) => (
                <li key={note.id} className="space-y-2 py-2.5">
                  <div>
                    <p className="text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6]">{note.issuerName}</p>
                    <p className={TEXT}>
                      NF-e {note.number}, <span className="tabular-nums">{formatBRL(note.totalBrl)}</span>
                      {kind === 'awaiting' && note.acknowledgeBy && `. Ciência até ${formatDateTimeBR(note.acknowledgeBy)}`}
                      {(kind === 'acknowledged' || kind === 'unanswered') && note.answerBy && `. Responder até ${formatDateTimeBR(note.answerBy)}`}
                    </p>
                    {kind === 'review' && <StockQuestions questions={note.stockQuestions ?? []} />}
                  </div>
                  {refusing?.id === note.id ? (
                    <div className="space-y-2">
                      <p className={WARNING}>
                        A SEFAZ vai registrar que a loja não reconhece esta compra. Use só se a compra não for sua.
                        {note.importedToStock && ' Os itens desta nota já entraram no estoque e não saem sozinhos: ajuste o estoque depois.'}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <button type="button" disabled={busy} onClick={() => answer(note, 'desconhecimento')} className={DANGER}>
                          Registrar que não é da loja
                        </button>
                        <button type="button" disabled={busy} onClick={() => setRefusing(null)} className={SECONDARY}>
                          Voltar
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {kind === 'awaiting' && (
                        <button type="button" disabled={busy} onClick={() => answer(note, 'ciencia')} className={PRIMARY}>
                          Dar ciência
                        </button>
                      )}
                      {kind === 'unanswered' && (
                        <button type="button" disabled={busy} onClick={() => answer(note, 'confirmacao')} className={PRIMARY}>
                          Confirmar compra
                        </button>
                      )}
                      <button type="button" disabled={busy} onClick={() => setRefusing(note)} className={SECONDARY}>
                        Não reconheço
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
            {notes.length > MAX_SHOWN && <p className={TEXT}>Mais {notes.length - MAX_SHOWN} aparecem aqui depois destas.</p>}
            {kind === 'awaiting' && notes.length > 1 && (
              <button type="button" disabled={busy} onClick={() => acknowledgeAll(notes.slice(0, MAX_SHOWN))} className={PRIMARY}>
                Dar ciência nas {Math.min(notes.length, MAX_SHOWN)}
              </button>
            )}
            {(kind === 'acknowledged' || kind === 'review') && (
              <button type="button" disabled={busy} onClick={() => confirmRead(kind, notes.slice(0, MAX_SHOWN))} className={PRIMARY}>
                Estou ciente{notes.length > MAX_SHOWN && ` destas ${MAX_SHOWN}`}
              </button>
            )}
          </div>
        ))}
        <PushToggle storeId={storeId} isBrief />
      </div>

      <footer className="flex flex-wrap justify-end gap-2 border-t border-[#DFD6BE] px-4 py-3 dark:border-[#323A27]">
        <button
          type="button"
          onClick={() => {
            snooze();
            onOpenHub();
          }}
          className={SECONDARY}
        >
          Abrir o Hub Fiscal
        </button>
        <button type="button" onClick={snooze} className={SECONDARY}>
          {visibleIds.length > 0 ? 'Ver depois' : 'Fechar'}
        </button>
      </footer>
    </section>
  );
};
