import { ArrowUpRight, Bell, CheckCheck, PackageCheck, RefreshCw, Zap } from 'lucide-react';
import React, { useCallback, useEffect, useState } from 'react';
import {
  autoIntegrateInboundDfeViaServer,
  fetchFiscalAutomationTerm,
  fetchStoreNotificationsViaServer,
  markAllStoreNotificationsReadViaServer,
  markStoreNotificationReadViaServer,
  setFiscalAutomationViaServer,
} from '../../lib/apiClient.ts';
import { classifyError } from '../../lib/errorHandling.ts';
import type { FiscalAutomationTerm, SanitizedFiscalConfigDTO } from '../../types/domain.ts';
import type { StoreSection } from '../../lib/permissions.ts';
import { AutomationTermModal } from './AutomationTermModal.tsx';
import { CARD, countLabel, describeEntry, SECONDARY, TEXT, TITLE, WARNING } from './panel.ts';
import { formatDateTimeBR } from '../../lib/utils.ts';

const SHOWN = 5;

interface StockArrivalsPanelProps {
  storeId: string;
  /** Só o proprietário dá a ciência que liga a entrada automática. */
  isOwner: boolean;
  hasFiscalFeature: boolean;
  /** Muda quando chega uma notificação com a tela aberta. */
  refreshSignal: number;
  onStockChanged: () => Promise<void>;
  onNavigate: (section: StoreSection, subTab?: string) => void;
}

type Arrivals = Awaited<ReturnType<typeof fetchStoreNotificationsViaServer>>;

const describeMode = (automation: Arrivals['automation']) =>
  automation.enabled
    ? `O sistema dá ciência nas notas contra o CNPJ da loja e lança no estoque as compras que não deixam dúvida. Ligado por ${automation.acceptedByName} em ${formatDateTimeBR(automation.acceptedAt)}.`
    : 'Cada nota contra o CNPJ da loja espera alguém dar ciência e lançar no estoque.';

/**
 * Compras que entraram no estoque e o modo de aceite das notas contra o CNPJ da loja.
 * Quem usa passa `key={storeId}`: aviso e resposta de uma loja nunca aparecem em outra.
 */
export const StockArrivalsPanel: React.FC<StockArrivalsPanelProps> = ({ storeId, isOwner, hasFiscalFeature, refreshSignal, onStockChanged, onNavigate }) => {
  const [arrivals, setArrivals] = useState<Arrivals | null>(null);
  const [term, setTerm] = useState<FiscalAutomationTerm | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [problem, setProblem] = useState('');

  const load = useCallback(() => fetchStoreNotificationsViaServer(storeId, SHOWN).then(setArrivals), [storeId]);
  useEffect(() => {
    // Sem conexão, o painel some e o resto da tela continua.
    load().catch(() => undefined);
  }, [load, refreshSignal]);

  const run = async (action: () => Promise<string | void>) => {
    setBusy(true);
    setMessage('');
    setProblem('');
    try {
      setMessage((await action()) || '');
      await load();
    } catch (err) {
      setProblem(classifyError(err).userMessage);
    } finally {
      setBusy(false);
    }
  };

  const showMode = ({ automation }: SanitizedFiscalConfigDTO) => setArrivals((shown) => shown && { ...shown, automation: automation.inbound });
  const search = async () => {
    const res = await autoIntegrateInboundDfeViaServer(storeId);
    if (res.integratedNotesCount > 0) await onStockChanged();
    return describeEntry(res);
  };
  const openTerm = () => void run(async () => setTerm((await fetchFiscalAutomationTerm(storeId, 'inbound')).term));
  const acceptTerm = (accepted: FiscalAutomationTerm, confirmations: boolean[], declaredName: string) =>
    void run(async () => {
      const { config } = await setFiscalAutomationViaServer(storeId, 'inbound', { enabled: true, termHash: accepted.hash, confirmations, declaredName });
      setTerm(null);
      showMode(config);
      // Já está ligado. Se a SEFAZ não responder agora, a busca de hora em hora continua o trabalho.
      const found = await search().catch((err: unknown) => `A primeira busca não terminou: ${classifyError(err).userMessage}`);
      return `Entrada automática ligada. ${found}`;
    });
  const turnOff = () =>
    void run(async () => {
      const { config } = await setFiscalAutomationViaServer(storeId, 'inbound', { enabled: false });
      showMode(config);
      return 'Entrada manual ligada. As notas novas esperam a sua ciência e o seu lançamento.';
    });

  if (!arrivals) return null;
  const { automation, notifications, unreadCount } = arrivals;
  const modes = [
    { label: 'Entrada manual', isOn: !automation.enabled, choose: turnOff },
    { label: 'Entrada automática', isOn: automation.enabled, choose: openTerm },
  ];
  return (
    <section aria-label="Notas de compra e entradas no estoque" className={`${CARD} space-y-4 text-[#2C3618] dark:text-[#F4F1E6]`}>
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#DFD6BE] pb-4 dark:border-[#323A27]">
        <div className="min-w-0 max-w-2xl flex-1 basis-72 space-y-1">
          <h2 className={`${TITLE} flex flex-wrap items-center gap-2`}>
            <Bell className="h-4 w-4 text-[#3D4C20] dark:text-[#A9C27B]" aria-hidden="true" />
            Notas de compra e entradas no estoque
            {unreadCount > 0 && (
              <span className="rounded-md bg-[#B55835] px-2 py-0.5 text-[11px] font-bold tabular-nums text-[#FFFDF7]">{countLabel(unreadCount, 'nova', 'novas')}</span>
            )}
          </h2>
          <p className={TEXT}>{hasFiscalFeature ? describeMode(automation) : 'As compras que a loja lança pelo XML do fornecedor aparecem aqui.'}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {hasFiscalFeature && isOwner && (
            <div role="group" aria-label="Modo de entrada das notas" className="inline-flex rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-0.5 dark:border-[#323A27] dark:bg-[#161A12]">
              {modes.map(({ label, isOn, choose }) => (
                <button
                  key={label}
                  type="button"
                  aria-pressed={isOn}
                  disabled={busy}
                  onClick={() => !isOn && choose()}
                  className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-semibold disabled:opacity-50 ${
                    isOn ? 'bg-[#3D4C20] text-[#FFFDF7]' : 'cursor-pointer text-[#4E5C2E] hover:text-[#2C3618] dark:text-[#B4BEA3] dark:hover:text-[#F4F1E6]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          {hasFiscalFeature && !isOwner && (
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
              {automation.enabled && <Zap className="h-3.5 w-3.5" aria-hidden="true" />}
              {modes.find((mode) => mode.isOn)?.label}
            </span>
          )}
          {hasFiscalFeature && automation.enabled && (
            <button type="button" disabled={busy} onClick={() => void run(search)} className={SECONDARY}>
              <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} aria-hidden="true" />
              Verificar agora
            </button>
          )}
          {unreadCount > 0 && (
            <button type="button" disabled={busy} onClick={() => void run(async () => void (await markAllStoreNotificationsReadViaServer(storeId)))} className={SECONDARY}>
              <CheckCheck className="h-3.5 w-3.5" aria-hidden="true" />
              Marcar lidas
            </button>
          )}
          <button type="button" onClick={() => (hasFiscalFeature ? onNavigate('fiscal', 'inbound') : onNavigate('stock', 'xml'))} className={SECONDARY}>
            {hasFiscalFeature ? 'Abrir notas de compra' : 'Importar XML'}
            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {hasFiscalFeature && automation.suspendedReason && (
        <p role="alert" className={WARNING}>
          A entrada automática parou. {automation.suspendedReason}
        </p>
      )}
      {message && (
        <p role="status" className="text-xs font-medium">
          {message}
        </p>
      )}
      {problem && !term && (
        <p role="alert" className={WARNING}>
          {problem}
        </p>
      )}

      {notifications.length === 0 ? (
        <p className={TEXT}>Nenhuma compra entrou no estoque por nota ainda. Quando entrar, o aviso aparece aqui.</p>
      ) : (
        <ul className="divide-y divide-[#DFD6BE] dark:divide-[#323A27]">
          {notifications.map((notice) => (
            <li key={notice.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="flex min-w-0 items-start gap-2.5">
                <PackageCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#3D4C20] dark:text-[#A9C27B]" aria-hidden="true" />
                <div className="min-w-0 space-y-0.5">
                  <p className={`text-xs ${notice.read ? 'font-medium' : 'font-bold'}`}>
                    {notice.title}
                    {!notice.read && <span className="ml-2 rounded bg-[#B55835]/15 px-1.5 py-0.5 text-[11px] text-[#964427] dark:text-[#F2B59E]">Nova</span>}
                  </p>
                  <p className={TEXT}>{notice.message}</p>
                  <p className={`${TEXT} tabular-nums`}>{formatDateTimeBR(notice.createdAtIso)}</p>
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap gap-2">
                <button type="button" onClick={() => onNavigate('stock', 'batches')} className={SECONDARY}>
                  Ver estoque
                </button>
                {!notice.read && (
                  <button type="button" disabled={busy} onClick={() => void run(async () => void (await markStoreNotificationReadViaServer(storeId, notice.id)))} className={SECONDARY}>
                    Marcar lida
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {term && <AutomationTermModal term={term} busy={busy} errorMsg={problem || null} onAccept={acceptTerm} onClose={() => setTerm(null)} />}
    </section>
  );
};
