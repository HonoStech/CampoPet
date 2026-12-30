import { CheckCircle2, Download, FileDown, RefreshCw, Undo2 } from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  autoIntegrateInboundDfeViaServer,
  fetchFiscalAutomationTerm,
  fetchInboundNoticesViaServer,
  manifestInboundDfeViaServer,
  searchInboundDfeViaServer,
  setFiscalAutomationViaServer,
  type PurchaseSource,
} from '../../lib/apiClient.ts';
import { classifyError } from '../../lib/errorHandling.ts';
import { formatDocument, noteIssuerDocument } from '../../lib/fiscalIdentifiers.ts';
import { formatBRL, formatDateBR, formatQty } from '../../lib/utils.ts';
import type { FiscalAutomationTerm, InboundDfeDocument, InboundNotices, ProductVariant } from '../../types/domain.ts';
import { Dialog } from '../Dialog.tsx';
import { PurchaseEntryPanel } from '../PurchaseEntryPanel.tsx';
import { LIST_STEP, ShowMore } from '../ShowMore.tsx';
import { AutomationTermModal } from './AutomationTermModal.tsx';
import {
  CARD,
  countLabel,
  DANGER,
  describeEntry,
  FIELD,
  type FiscalConfigPanelProps,
  formatDateTimeBR,
  LABEL,
  PRIMARY,
  saveBlob,
  SECONDARY,
  TEXT,
  TITLE,
  WARNING,
} from './panel.ts';
import { PushToggle } from './PushToggle.tsx';

const MANIFEST_LABELS: Record<InboundDfeDocument['manifestStatus'], string> = {
  pendente: 'Sem ciência',
  ciencia: 'Ciência registrada',
  confirmacao: 'Compra confirmada',
  desconhecimento: 'Compra não reconhecida',
  nao_realizada: 'Compra não realizada',
};
const REFUSED = ['desconhecimento', 'nao_realizada'];
/** Com este atraso, a rotina do servidor não está rodando. */
const LATE_SEARCH_MS = 2 * 3_600_000;

/** O que a SEFAZ ainda aceita para a nota. Depois da confirmação ou da recusa, a loja só pode trocar uma pela outra. */
function inboundActions(note: InboundDfeDocument) {
  const now = new Date().toISOString();
  const isOpen = !note.canceledBySupplier && (!note.answerBy || note.answerBy > now);
  return {
    acknowledge: isOpen && note.manifestStatus === 'pendente' && !note.acknowledgeProblem && (!note.acknowledgeBy || note.acknowledgeBy > now),
    confirm: isOpen && note.manifestStatus !== 'confirmacao',
    refuse: isOpen && !REFUSED.includes(note.manifestStatus),
  };
}

function inboundDeadline(note: InboundDfeDocument): string {
  if (note.canceledBySupplier) return 'O fornecedor cancelou esta nota.';
  const read = note.noticeConfirmedAt ? ` Aviso lido por ${note.noticeConfirmedByName || 'alguém da loja'} em ${formatDateTimeBR(note.noticeConfirmedAt)}.` : '';
  if (note.manifestStatus !== 'pendente' && note.manifestStatus !== 'ciencia') return read.trim();
  const { acknowledge } = inboundActions(note);
  const parts = [
    note.acknowledgeProblem && `Ciência recusada pela SEFAZ: ${note.acknowledgeProblem}`,
    acknowledge && note.acknowledgeBy && `Ciência até ${formatDateTimeBR(note.acknowledgeBy)}.`,
    note.answerBy && `Confirmar ou recusar até ${formatDateTimeBR(note.answerBy)}.`,
  ];
  return parts.filter(Boolean).join(' ') + read;
}

const EnteredItems: React.FC<{ note: InboundDfeDocument }> = ({ note }) => (
  <details className="text-xs">
    <summary className="cursor-pointer font-semibold text-[#3D4C20] dark:text-[#CBE09A]">O que entrou no estoque</summary>
    <ul className="mt-2 divide-y divide-[#DFD6BE]/70 dark:divide-[#323A27]">
      {(note.stockItems ?? []).map((item, index) => (
        <li key={index} className="space-y-0.5 py-2">
          <p className="font-medium">
            {item.productName}
            {item.isNew && ' (produto novo)'}
          </p>
          <p className="tabular-nums">
            {formatQty(item.units)} a {formatBRL(item.unitCostBrl)} cada. Impostos na venda: {item.taxes || 'a definir'}.
          </p>
          {item.name !== item.productName && <p className={TEXT}>Na nota: {item.name}</p>}
          {item.notices.map((notice) => (
            <p key={notice} className={TEXT}>
              {notice}
            </p>
          ))}
        </li>
      ))}
    </ul>
  </details>
);

interface RefusePurchaseDialogProps {
  note: InboundDfeDocument;
  busy: boolean;
  errorMsg: string | null;
  onRefuse: (event: 'desconhecimento' | 'nao_realizada', justification?: string) => void;
  onClose: () => void;
}

const RefusePurchaseDialog: React.FC<RefusePurchaseDialogProps> = ({ note, busy, errorMsg, onRefuse, onClose }) => {
  const [event, setEvent] = useState<'desconhecimento' | 'nao_realizada'>('desconhecimento');
  const [reason, setReason] = useState('');
  const isIncomplete = event === 'nao_realizada' && reason.trim().length < 15;
  return (
    <Dialog label="Recusar a compra" onClose={onClose} isLocked={busy} className="max-w-lg">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onRefuse(event, event === 'nao_realizada' ? reason.trim() : undefined);
        }}
        className="space-y-4 p-5 text-sm"
      >
        <h2 className="text-base font-bold">
          Recusar a NF-e {note.number} de {note.issuerName}
        </h2>
        <fieldset className="space-y-2">
          <legend className="mb-1">O que aconteceu?</legend>
          <label className="flex items-start gap-2">
            <input type="radio" name="refusal" checked={event === 'desconhecimento'} onChange={() => setEvent('desconhecimento')} className="mt-1 accent-[#3D4C20]" />
            Não reconheço: a loja não fez esta compra.
          </label>
          <label className="flex items-start gap-2">
            <input type="radio" name="refusal" checked={event === 'nao_realizada'} onChange={() => setEvent('nao_realizada')} className="mt-1 accent-[#3D4C20]" />
            A compra não se concluiu: a mercadoria não chegou ou foi recusada na entrega.
          </label>
        </fieldset>
        {event === 'nao_realizada' && (
          <label className={LABEL}>
            Motivo, com pelo menos 15 letras
            <textarea rows={3} maxLength={255} value={reason} onChange={(e) => setReason(e.target.value)} className={FIELD} />
          </label>
        )}
        <p className="text-xs">
          A SEFAZ registra a recusa em nome da loja, e o fornecedor consegue ver.
          {note.importedToStock && ' Os itens desta nota já entraram no estoque e não saem sozinhos: ajuste o estoque depois.'}
        </p>
        {errorMsg && (
          <p role="alert" className="text-xs text-rose-700 dark:text-rose-300">
            {errorMsg}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className={SECONDARY}>
            Voltar
          </button>
          <button type="submit" disabled={busy || isIncomplete} className={DANGER}>
            Registrar a recusa na SEFAZ
          </button>
        </div>
      </form>
    </Dialog>
  );
};

interface InboundPanelProps extends FiscalConfigPanelProps {
  isOwner: boolean;
  variants: ProductVariant[];
  /** Muda quando chega nota nova com a lista aberta. */
  signal: number;
  /** Uma compra entrou no estoque: saldos e catálogo mudaram. */
  onStockChanged: () => Promise<void>;
  /** Ausente para quem não pode emitir nota. */
  onReturnNote?: (accessKey: string) => void;
  onDevicesChanged?: () => void;
}

/** Notas emitidas contra o CNPJ da loja: ciência, resposta da compra e entrada no estoque. */
export const InboundPanel: React.FC<InboundPanelProps> = ({
  storeId,
  busy,
  errorMsg,
  run,
  config,
  onConfig,
  isOwner,
  variants,
  signal,
  onStockChanged,
  onReturnNote,
  onDevicesChanged,
}) => {
  const [notes, setNotes] = useState<InboundDfeDocument[]>([]);
  const [schedule, setSchedule] = useState<Pick<InboundNotices, 'problem' | 'lastSearchAt' | 'nextSearchAt'> | null>(null);
  const [opening, setOpening] = useState<{ isRunning: boolean; message: string; problem: string }>({ isRunning: true, message: '', problem: '' });
  const [shown, setShown] = useState(LIST_STEP);
  const [term, setTerm] = useState<FiscalAutomationTerm | null>(null);
  const [entering, setEntering] = useState<PurchaseSource | null>(null);
  const [refusing, setRefusing] = useState<InboundDfeDocument | null>(null);
  const isAutomatic = config.automation.inbound.enabled;
  // Trocar esta função não pode repetir a busca feita ao abrir a lista.
  const stockChanged = useRef(onStockChanged);
  useEffect(() => {
    stockChanged.current = onStockChanged;
  });

  const loadSchedule = useCallback(() => fetchInboundNoticesViaServer(storeId).then((res) => setSchedule(res.notices)), [storeId]);

  /** Busca o que houver de novo. Com `entersStock`, lança também as compras que não deixam dúvida. */
  const refresh = useCallback(
    async (entersStock: boolean): Promise<{ message: string; hasEntered: boolean }> => {
      if (entersStock) {
        const res = await autoIntegrateInboundDfeViaServer(storeId);
        setNotes(res.notes);
        if (res.integratedNotesCount > 0) await stockChanged.current();
        return { message: describeEntry(res), hasEntered: res.integratedNotesCount > 0 };
      }
      const res = await searchInboundDfeViaServer(storeId);
      setNotes(res.documents);
      const next = res.nextSearchAt ? ` A Receita libera a próxima consulta em ${formatDateTimeBR(res.nextSearchAt)}.` : '';
      return { message: `${countLabel(res.documents.length, 'nota emitida', 'notas emitidas')} contra o CNPJ da loja.${next}`, hasEntered: false };
    },
    [storeId],
  );

  useEffect(() => {
    let isStale = false;
    setOpening({ isRunning: true, message: '', problem: '' });
    refresh(isAutomatic)
      .then(({ message, hasEntered }) => !isStale && setOpening({ isRunning: false, message: hasEntered ? message : '', problem: '' }))
      .catch((err: unknown) => !isStale && setOpening({ isRunning: false, message: '', problem: classifyError(err).userMessage }))
      // Sem o horário da busca, a lista continua útil.
      .finally(() => void loadSchedule().catch(() => undefined));
    return () => {
      isStale = true;
    };
  }, [refresh, loadSchedule, isAutomatic, signal]);

  const search = (entersStock: boolean) =>
    void run(async () => {
      const { message } = await refresh(entersStock);
      await loadSchedule().catch(() => undefined);
      return message;
    });

  const answer = (note: InboundDfeDocument, event: Parameters<typeof manifestInboundDfeViaServer>[2], justification?: string) =>
    void run(async () => {
      const res = await manifestInboundDfeViaServer(storeId, note.accessKey, event, justification);
      setNotes((all) => all.map((n) => (n.id === note.id && res.status !== 'pendente' ? { ...n, manifestStatus: res.status } : n)));
      setRefusing(null);
      return res.message;
    });

  const openTerm = () => void run(async () => setTerm((await fetchFiscalAutomationTerm(storeId, 'inbound')).term));
  const acceptTerm = (accepted: FiscalAutomationTerm, confirmations: boolean[], declaredName: string) =>
    void run(async () => {
      const res = await setFiscalAutomationViaServer(storeId, 'inbound', { enabled: true, termHash: accepted.hash, confirmations, declaredName });
      onConfig(res.config);
      setTerm(null);
      return 'Automática ligada. O registro do seu aceite foi guardado.';
    });
  const turnOff = () =>
    void run(async () => {
      onConfig((await setFiscalAutomationViaServer(storeId, 'inbound', { enabled: false })).config);
      return 'Automática desligada. As notas continuam chegando de hora em hora, e a ciência volta a ser sua, nota a nota.';
    });

  const finishEntry = (message: string) => {
    setEntering(null);
    void run(async () => {
      const [saved] = await Promise.all([searchInboundDfeViaServer(storeId), onStockChanged()]);
      setNotes(saved.documents);
      return message;
    });
  };

  const isLate = Boolean(schedule?.nextSearchAt) && Date.parse(schedule!.nextSearchAt) < Date.now() - LATE_SEARCH_MS;
  return (
    <section className={`${CARD} space-y-4 text-[#2C3618] dark:text-[#F4F1E6]`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-2xl space-y-2">
          <h2 className={TITLE}>Notas de compra emitidas contra o CNPJ da loja</h2>
          <p className={TEXT}>
            O sistema busca as notas de hora em hora e avisa quando chega uma nova. Dê ciência em até 10 dias da autorização da nota, e confirme ou recuse a compra em até 90 dias. Compras de antes da primeira busca só entram no estoque pelo botão "Lançar no estoque".
          </p>
          <p className="flex flex-wrap items-center gap-2 text-xs font-medium">
            Ciência e entrada no estoque: {isAutomatic ? 'automáticas' : 'manuais'}
            {isAutomatic ? (
              <button type="button" disabled={busy} onClick={turnOff} className="font-semibold underline cursor-pointer">
                Desligar
              </button>
            ) : isOwner ? (
              <button type="button" disabled={busy} onClick={openTerm} className="font-semibold underline cursor-pointer">
                Ler o termo e ligar a automática
              </button>
            ) : (
              <span className="font-normal">Só o proprietário da loja liga a entrada automática.</span>
            )}
          </p>
          {config.automation.inbound.suspendedReason && (
            <p role="alert" className={WARNING}>
              {config.automation.inbound.suspendedReason}
            </p>
          )}
          {schedule?.lastSearchAt && (
            <p className={TEXT}>
              Última busca: {formatDateTimeBR(schedule.lastSearchAt)}. {!isLate && schedule.nextSearchAt && `Próxima: ${formatDateTimeBR(schedule.nextSearchAt)}.`}
            </p>
          )}
          {isLate && (
            <p role="alert" className={WARNING}>
              A busca automática devia ter rodado em {formatDateTimeBR(schedule!.nextSearchAt)} e não rodou. Use "Buscar e lançar no estoque" e avise o CampoPet. Os contatos estão em Meu Plano & Uso.
            </p>
          )}
          {schedule?.problem && (
            <p role="alert" className={WARNING}>
              A busca automática parou. {schedule.problem}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" disabled={busy || opening.isRunning} onClick={() => search(true)} className={PRIMARY}>
            <RefreshCw className={`h-3.5 w-3.5 ${busy || opening.isRunning ? 'animate-spin' : ''}`} aria-hidden="true" />
            Buscar e lançar no estoque
          </button>
          <button type="button" disabled={busy || opening.isRunning} onClick={() => search(false)} className={SECONDARY}>
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            Só buscar
          </button>
        </div>
      </div>
      <PushToggle storeId={storeId} onChanged={onDevicesChanged} />

      {opening.message && (
        <p role="status" className="text-xs font-medium">
          {opening.message}
        </p>
      )}
      {opening.problem && opening.problem !== schedule?.problem && (
        <p role="alert" className={WARNING}>
          Não foi possível buscar agora. {opening.problem}
        </p>
      )}
      {notes.length === 0 && (
        <p className={`py-8 text-center ${TEXT}`}>
          {opening.isRunning
            ? 'Buscando as notas...'
            : 'Nenhuma nota recebida ainda. A busca roda de hora em hora depois que a loja instala o certificado A1. Você também pode importar o XML em Estoque.'}
        </p>
      )}

      <ul className="space-y-3">
        {notes.slice(0, shown).map((note) => {
          const can = inboundActions(note);
          const isRefused = REFUSED.includes(note.manifestStatus);
          const canEnter = note.xmlAvailable && !note.importedToStock && !note.canceledBySupplier && !isRefused;
          return (
            <li key={note.id} className="space-y-3 rounded-xl border border-[#DFD6BE] bg-[#FCF9F0] p-3.5 dark:border-[#323A27] dark:bg-[#161A12]">
              <div>
                <p className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-bold">{note.issuerName}</span>
                  <span className={TEXT}>{formatDocument(noteIssuerDocument(note))}</span>
                  <span className="rounded bg-[#E6EED4] px-2 py-0.5 text-[11px] font-semibold dark:bg-[#232D19] dark:text-[#CBE09A]">{MANIFEST_LABELS[note.manifestStatus]}</span>
                  {note.importedToStock && (
                    <span className="inline-flex items-center gap-1 font-semibold text-[#3D4C20] dark:text-[#A9C27B]">
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                      No estoque ({countLabel(note.integratedItemsCount ?? 0, 'item', 'itens')})
                    </span>
                  )}
                </p>
                <p className="mt-0.5 text-xs">
                  NF-e {note.number}, série {note.serie} · {formatDateBR(note.issuedAt)} · <span className="font-semibold tabular-nums">{formatBRL(note.totalBrl)}</span>
                </p>
                <p className={`break-all ${TEXT}`}>
                  Chave {note.accessKey} · NSU {note.nsu}
                </p>
                <p className={TEXT}>{inboundDeadline(note)}</p>
                {!note.xmlAvailable && !note.canceledBySupplier && !isRefused && (
                  <p className={TEXT}>Só o resumo chegou. O XML completo vem na busca seguinte à ciência.</p>
                )}
              </div>
              {(note.stockQuestions ?? []).length > 0 && (
                <div className={`${WARNING} space-y-1`}>
                  {canEnter && <p className="font-semibold">Para entrar no estoque, falta você conferir:</p>}
                  {note.stockQuestions!.map((question) => (
                    <p key={question}>{question}</p>
                  ))}
                </div>
              )}
              {(note.stockItems ?? []).length > 0 && <EnteredItems note={note} />}
              <div className="flex flex-wrap gap-1.5">
                {canEnter && (
                  <button type="button" disabled={busy} onClick={() => setEntering({ accessKey: note.accessKey })} className={PRIMARY}>
                    {note.stockQuestions?.length ? 'Conferir e lançar no estoque' : 'Lançar no estoque'}
                  </button>
                )}
                {can.acknowledge && (
                  <button type="button" disabled={busy} onClick={() => answer(note, 'ciencia')} className={SECONDARY}>
                    Dar ciência
                  </button>
                )}
                {can.confirm && (
                  <button type="button" disabled={busy} onClick={() => answer(note, 'confirmacao')} className={SECONDARY}>
                    Confirmar compra
                  </button>
                )}
                {can.refuse && (
                  <button type="button" disabled={busy} onClick={() => setRefusing(note)} className={SECONDARY}>
                    Recusar a compra
                  </button>
                )}
                {note.xmlContent && (
                  <button
                    type="button"
                    onClick={() => saveBlob(new Blob([note.xmlContent!], { type: 'application/xml' }), `${note.accessKey}.xml`)}
                    className={SECONDARY}
                  >
                    <FileDown className="h-3.5 w-3.5" aria-hidden="true" /> Baixar XML
                  </button>
                )}
                {note.xmlAvailable && onReturnNote && (
                  <button type="button" disabled={busy} onClick={() => onReturnNote(note.accessKey)} className={SECONDARY}>
                    <Undo2 className="h-3.5 w-3.5" aria-hidden="true" /> Devolver ao fornecedor
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <ShowMore total={notes.length} shown={shown} onMore={setShown} />

      {term && <AutomationTermModal term={term} busy={busy} errorMsg={errorMsg} onAccept={acceptTerm} onClose={() => setTerm(null)} />}
      {entering && (
        <Dialog label="Lançar a compra no estoque" onClose={() => setEntering(null)}>
          <div className="p-5">
            <PurchaseEntryPanel storeId={storeId} source={entering} variants={variants} onEntered={finishEntry} onClose={() => setEntering(null)} />
          </div>
        </Dialog>
      )}
      {refusing && (
        <RefusePurchaseDialog
          note={refusing}
          busy={busy}
          errorMsg={errorMsg}
          onRefuse={(event, justification) => answer(refusing, event, justification)}
          onClose={() => setRefusing(null)}
        />
      )}
    </section>
  );
};
