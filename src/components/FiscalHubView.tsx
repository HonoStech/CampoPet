import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Ban,
  CalendarClock,
  CheckCircle2,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FolderDown,
  Inbox,
  Lock,
  Percent,
  Plus,
  Printer,
  RefreshCw,
  Scissors,
  Search,
  Send,
  ShieldCheck,
  Undo2,
  X,
  Zap,
} from 'lucide-react';
import {
  ApiEntitlementError,
  cancelStoreFiscalDocViaServer,
  downloadFiscalArtifactBlob,
  downloadMonthlyFiscalXmlZipBlob,
  fetchFiscalJobsViaServer,
  fetchStoreFiscalConfig,
  inutilizeStoreFiscalRangeViaServer,
  fetchStoredFiscalDocumentViaServer,
  refreshFiscalDocumentStatusViaServer,
  searchStoreFiscalDocumentsViaServer,
  sendStoreFiscalCceViaServer,
  testFiscalConnectionViaServer,
} from '../lib/apiClient.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { describeFiscalOutcome, getMonthlyXmlAvailability, getPreviousClosedMonth, isUnansweredLegacyNote } from '../lib/fiscalAutomation.ts';
import { formatCnpj, formatDocument, noteCustomerDocument } from '../lib/fiscalIdentifiers.ts';
import { hasPrintableDanfe, notesToShow, type NoteSearch } from '../lib/fiscalScreens.ts';
import { can, type Permission } from '../lib/permissions.ts';
import { useFiscalEmission } from '../hooks/useFiscalEmission.ts';
import { AddressFields, EMPTY_ADDRESS } from './AddressFields.tsx';
import { FiscalAutomationPanel } from './fiscal/FiscalAutomationPanel.tsx';
import { FiscalCertificatePanel } from './fiscal/FiscalCertificatePanel.tsx';
import { FiscalCompanyPanel } from './fiscal/FiscalCompanyPanel.tsx';
import { FiscalJobsPanel } from './fiscal/FiscalJobsPanel.tsx';
import { InboundPanel } from './fiscal/InboundPanel.tsx';
import { LegacyNoteModal } from './fiscal/LegacyNoteModal.tsx';
import { saveBlob, SECONDARY, WARNING } from './fiscal/panel.ts';
import { ServiceInvoicePanel } from './fiscal/ServiceInvoicePanel.tsx';
import { SetupSteps } from './fiscal/SetupSteps.tsx';
import { TaxSetupPanel } from './fiscal/TaxSetupPanel.tsx';
import { ReturnNoteModal } from './ReturnNoteModal.tsx';
import UnresolvedEmissionNotice from './UnresolvedEmissionNotice.tsx';
import { formatBRL, formatDateBR } from '../lib/utils.ts';
import type {
  FiscalDocument,
  FiscalDocumentStatus,
  FiscalJobView,
  FiscalSetupStepId,
  ProductVariant,
  SanitizedFiscalConfigDTO,
  StoreTenant,
  UsageMeters,
  UserRole,
} from '../types/domain.ts';

type FiscalTab = 'docs' | 'jobs' | 'services' | 'inbound' | 'taxes' | 'automation' | 'company' | 'inutilizar';

/** Cada perfil vê as abas que o servidor aceita dele: nas outras, a tela só mostraria uma recusa. */
const TAB_PERMISSIONS: Record<FiscalTab, Permission> = {
  docs: 'sell',
  jobs: 'sell',
  services: 'manageNotes',
  inbound: 'receiveNotes',
  taxes: 'editCatalog',
  automation: 'manageNotes',
  company: 'manageNotes',
  inutilizar: 'manageNotes',
};

const STEP_TABS: Record<FiscalSetupStepId, FiscalTab> = {
  company: 'company',
  certificate: 'company',
  taxes: 'taxes',
  test_note: 'docs',
  production: 'company',
  simples_rates: 'company',
  legacy_notes: 'docs',
  issue: 'automation',
  inbound: 'inbound',
  devices: 'inbound',
};

interface FiscalHubViewProps {
  storeId: string;
  currentStore: StoreTenant | null;
  role: UserRole;
  /** Muda quando a janela de aviso manda abrir a lista de notas de compra; zero nas outras entradas. */
  inboundSignal: number;
  variants: ProductVariant[];
  fiscalDocuments: FiscalDocument[];
  usageMeters?: UsageMeters | null;
  fiscalQuota: number;
  hasFiscalFeature: boolean;
  /** Falta para quem não cuida do plano. */
  onUpgradeClick?: () => void;
  onEntitlementError: (err: ApiEntitlementError) => void;
  onRefresh: () => Promise<void>;
}

const STATUS_BADGES: Record<FiscalDocumentStatus, { label: string; cls: string }> = {
  authorized: { label: 'Autorizada', cls: 'bg-[#E6EED4] text-[#2C3618] dark:bg-[#232D19] dark:text-[#CBE09A]' },
  processing: { label: 'Processando', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-200' },
  pending_contingency: { label: 'Contingência', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-200' },
  canceled: { label: 'Cancelada', cls: 'bg-rose-100 text-rose-800 dark:bg-rose-950/50 dark:text-rose-200' },
  rejected: { label: 'Recusada pela SEFAZ', cls: 'bg-rose-100 text-rose-800 dark:bg-rose-950/50 dark:text-rose-200' },
  inutilized: { label: 'Inutilizada', cls: 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300' },
};

export const FiscalHubView: React.FC<FiscalHubViewProps> = ({
  storeId,
  currentStore,
  role,
  inboundSignal,
  variants,
  fiscalDocuments,
  usageMeters,
  fiscalQuota,
  hasFiscalFeature,
  onUpgradeClick,
  onEntitlementError,
  onRefresh,
}) => {
  /** Só o proprietário liga a automática, pausa o envio e muda os dados da empresa. */
  const isOwner = can(role, 'ownStore');
  const canSell = can(role, 'sell');
  const canManage = can(role, 'manageNotes');
  const [openTab, setTab] = useState<FiscalTab>(canSell ? 'docs' : 'inbound');
  /** Sem o módulo no plano, a nota já emitida continua sendo da loja: dá para consultar, baixar e cancelar. */
  const isTabOpen = (id: FiscalTab) => (hasFiscalFeature || id === 'docs') && can(role, TAB_PERMISSIONS[id]);
  const tab = isTabOpen(openTab) ? openTab : canSell ? 'docs' : null;
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Config sanitizada do servidor
  const [serverConfig, setServerConfig] = useState<SanitizedFiscalConfigDTO | null>(null);
  const [isConfigMissing, setIsConfigMissing] = useState(false);
  const [jobs, setJobs] = useState<FiscalJobView[]>([]);

  // Status SEFAZ
  const [sefazCheck, setSefazCheck] = useState<Awaited<ReturnType<typeof testFiscalConnectionViaServer>> | null>(null);

  // Busca & Consulta de Notas
  const [noteSearch, setNoteSearch] = useState<NoteSearch | null>(null);
  const docsList = notesToShow(noteSearch, fiscalDocuments, storeId);
  const [devicesVersion, setDevicesVersion] = useState(0);
  const [filterModel, setFilterModel] = useState<'' | '55' | '65'>('');
  const [filterStatus, setFilterStatus] = useState<'' | FiscalDocumentStatus>('');
  const [filterQuery, setFilterQuery] = useState('');
  const [filterStartDate, setFilterStartDate] = useState('');
  const [filterEndDate, setFilterEndDate] = useState('');

  // Emissão Avulsa
  const [showEmitModal, setShowEmitModal] = useState(false);
  const [emitModel, setEmitModel] = useState<'65' | '55'>('65');
  const [emitCustomerName, setEmitCustomerName] = useState('CONSUMIDOR FINAL');
  const [emitCustomerDoc, setEmitCustomerDoc] = useState('');
  const [emitCustomerIe, setEmitCustomerIe] = useState('');
  const [emitAddress, setEmitAddress] = useState(EMPTY_ADDRESS);
  const [emitItemName, setEmitItemName] = useState('');
  const [emitItemNcm, setEmitItemNcm] = useState('');
  const [emitItemQty, setEmitItemQty] = useState(1);
  const [emitItemPrice, setEmitItemPrice] = useState(0);
  const [emitItemCst, setEmitItemCst] = useState('00');
  const [emitItemIcms, setEmitItemIcms] = useState('');
  const [emitItemClassTrib, setEmitItemClassTrib] = useState('');
  const emission = useFiscalEmission(storeId, 'avulsa');
  const [emitPaymentMethod, setEmitPaymentMethod] = useState('pix');

  // Modais de Cancelamento e CC-e
  const [cancelTarget, setCancelTarget] = useState<FiscalDocument | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [returnNoteId, setReturnNoteId] = useState<string | null>(null);
  const [legacyNote, setLegacyNote] = useState<FiscalDocument | null>(null);
  const [cceTarget, setCceTarget] = useState<FiscalDocument | null>(null);
  const [cceText, setCceText] = useState('');

  // Inutilização
  const [inutModel, setInutModel] = useState<'65' | '55'>('65');
  const [inutSerie, setInutSerie] = useState('001');
  const [inutStart, setInutStart] = useState(1);
  const [inutEnd, setInutEnd] = useState(1);
  const [inutReason, setInutReason] = useState('Salto de numeração por falha de contingência no caixa.');

  // Download mensal dos XMLs emitidos (ícone disponível exclusivamente a partir do 1º dia do mês subsequente)
  const [selectedXmlMonth, setSelectedXmlMonth] = useState<string>(() => getPreviousClosedMonth());
  const monthlyXmlAvailability = useMemo(() => {
    try {
      return getMonthlyXmlAvailability(selectedXmlMonth);
    } catch {
      return null;
    }
  }, [selectedXmlMonth]);

  const loadConfig = useCallback(async () => {
    if (!storeId) return;
    setIsConfigMissing(false);
    try {
      setServerConfig((await fetchStoreFiscalConfig(storeId)).config);
    } catch (err) {
      setIsConfigMissing(true);
      setErrorMsg(classifyError(err).userMessage);
    }
  }, [storeId]);

  const loadJobs = useCallback(async () => {
    if (!hasFiscalFeature || !storeId || !canSell) return;
    try {
      setJobs((await fetchFiscalJobsViaServer(storeId)).jobs);
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    }
  }, [hasFiscalFeature, storeId, canSell]);

  useEffect(() => {
    void loadConfig();
    void loadJobs();
  }, [loadConfig, loadJobs]);

  useEffect(() => {
    if (inboundSignal > 0) setTab('inbound');
  }, [inboundSignal]);

  const handleApiError = (err: unknown, fallback: string) => {
    if (err instanceof ApiEntitlementError) {
      onEntitlementError(err);
      return;
    }
    const info = classifyError(err);
    setErrorMsg(info.userMessage || (err instanceof Error ? err.message : fallback));
  };

  /** Ação de um painel: o texto devolvido vai para a faixa do topo. */
  const runPanelAction = async (action: () => Promise<string | { problem: string } | void>) => {
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const result = await action();
      if (typeof result === 'string') setFeedback(result);
      else if (result) setErrorMsg(result.problem);
    } catch (err) {
      handleApiError(err, 'Não foi possível concluir a ação.');
    } finally {
      setBusy(false);
    }
  };

  const handleSearchDocuments = async (refreshRemote = false) => {
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await loadDocuments(refreshRemote);
      setFeedback(
        refreshRemote
          ? `Situação conferida na SEFAZ (${res.total} nota(s) encontrada(s)).`
          : `${res.total} documento(s) encontrado(s).`,
      );
    } catch (err) {
      handleApiError(err, 'Erro ao buscar documentos fiscais.');
    } finally {
      setBusy(false);
    }
  };

  const loadDocuments = async (refreshRemote = false) => {
    const filters = {
      model: filterModel || undefined,
      status: filterStatus || undefined,
      query: filterQuery || undefined,
      startDate: filterStartDate || undefined,
      endDate: filterEndDate || undefined,
    };
    const res = await searchStoreFiscalDocumentsViaServer(storeId, { ...filters, refresh: refreshRemote });
    setNoteSearch({ storeId, hasFilter: Object.values(filters).some(Boolean), base: fiscalDocuments, items: res.items });
    return res;
  };

  const handleTestConnection = async () => {
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const status = await testFiscalConnectionViaServer(storeId);
      setSefazCheck(status);
    } catch (err) {
      handleApiError(err, 'Não foi possível falar com a SEFAZ.');
    } finally {
      setBusy(false);
    }
  };

  const isRegularRegime = serverConfig?.taxRegime === 'regime_regular';
  const buildManualPayload = () => ({
    customerName: emitCustomerName || 'CONSUMIDOR FINAL',
    customerDocument: emitCustomerDoc,
    ...(emitModel === '55'
      ? {
          customerStateRegistration: emitCustomerIe || undefined,
          customerUf: emitAddress.uf || undefined,
          customerAddress: emitAddress,
        }
      : {}),
    paymentMethod: emitPaymentMethod,
    totalBrl: Math.round(emitItemQty * emitItemPrice * 100) / 100,
    items: [
      {
        name: emitItemName,
        ncm: emitItemNcm,
        // Vazio: o servidor escolhe pela situação do ICMS e pela UF do destinatário.
        cfop: '',
        unit: 'UN',
        qty: emitItemQty,
        unitPrice: emitItemPrice,
        // O item avulso não vem do cadastro: no regime regular, os tributos são informados aqui.
        ...(isRegularRegime
          ? {
              csosn: emitItemCst,
              ...(emitItemCst === '00' ? { icmsPercent: Number(emitItemIcms) } : {}),
              ibsCbsClass: emitItemClassTrib,
            }
          : {}),
      },
    ],
  });

  const emitManualWith = async (action: () => Promise<FiscalDocument | null>, isPrevious = false) => {
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const doc = await action();
      if (!doc) return;
      if (isPrevious) {
        setErrorMsg(`Envio anterior: ${describeFiscalOutcome(doc)} Se ainda precisa da nota com os dados desta tela, transmita de novo.`);
      } else if (doc.status === 'rejected') {
        setErrorMsg(describeFiscalOutcome(doc));
      } else {
        setShowEmitModal(false);
        setFeedback(describeFiscalOutcome(doc));
      }
      await loadDocuments();
      await onRefresh();
    } catch (err) {
      handleApiError(err, 'Erro ao emitir nota fiscal.');
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadArtifact = async (doc: FiscalDocument, kind: 'xml' | 'pdf') => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const { blob, filename } = await downloadFiscalArtifactBlob(storeId, doc.id, kind);
      saveBlob(blob, filename);
      setFeedback(`${kind === 'xml' ? 'XML' : 'DANFE'} baixado.`);
    } catch (err) {
      handleApiError(err, `Erro ao baixar ${kind.toUpperCase()}.`);
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshDocStatus = async (doc: FiscalDocument) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await refreshFiscalDocumentStatusViaServer(storeId, doc.id);
      setNoteSearch((prev) => ({
        ...(prev?.storeId === storeId ? prev : { storeId, hasFilter: false }),
        base: fiscalDocuments,
        items: notesToShow(prev, fiscalDocuments, storeId).map((d) => (d.id === doc.id ? res.document : d)),
      }));
      setFeedback(`Nota #${res.document.number} atualizada: ${STATUS_BADGES[res.document.status]?.label || res.document.status}.`);
    } catch (err) {
      handleApiError(err, 'Erro ao consultar status na SEFAZ.');
    } finally {
      setBusy(false);
    }
  };

  const handleCancelSubmit = async () => {
    if (!cancelTarget) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await cancelStoreFiscalDocViaServer(storeId, cancelTarget.id, cancelReason);
      setCancelTarget(null);
      setCancelReason('');
      setFeedback(res.message);
      await loadDocuments();
      await loadJobs();
      await onRefresh();
    } catch (err) {
      handleApiError(err, 'Erro ao cancelar nota fiscal.');
    } finally {
      setBusy(false);
    }
  };

  const handleCceSubmit = async () => {
    if (!cceTarget) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await sendStoreFiscalCceViaServer(storeId, cceTarget.id, cceText);
      setCceTarget(null);
      setCceText('');
      setFeedback(res.message);
      await loadDocuments();
      await onRefresh();
    } catch (err) {
      handleApiError(err, 'Erro ao registrar Carta de Correção.');
    } finally {
      setBusy(false);
    }
  };

  const handleInutilize = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await inutilizeStoreFiscalRangeViaServer(storeId, {
        model: inutModel,
        serie: inutSerie,
        startNumber: inutStart,
        endNumber: inutEnd,
        reason: inutReason,
      });
      setFeedback(res.message);
      await loadDocuments();
      await onRefresh();
    } catch (err) {
      handleApiError(err, 'Erro ao inutilizar numeração.');
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadMonthlyXmlZip = async () => {
    if (!monthlyXmlAvailability?.isAvailable) return;
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const { blob, filename, count } = await downloadMonthlyFiscalXmlZipBlob(
        storeId,
        selectedXmlMonth,
      );
      saveBlob(blob, filename);
      setFeedback(
        `Pacote ${filename} baixado com sucesso (${count} XML(s) emitido(s) em ${selectedXmlMonth}).`,
      );
    } catch (err) {
      handleApiError(err, 'Não foi possível baixar os XMLs emitidos no mês.');
    } finally {
      setBusy(false);
    }
  };

  /** Sem o consumo do plano, o contador some: o tamanho da lista não é o do mês. */
  const emittedCount = usageMeters?.fiscalDocumentsCount;

  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <FileSpreadsheet className="h-5 w-5 text-[#3D4C20] dark:text-[#A9C27B]" />
              <h1 className="text-xl font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                Hub Fiscal
              </h1>
              <span className="rounded-md bg-[#E6EED4] dark:bg-[#232D19] px-2 py-0.5 text-[11px] font-semibold uppercase text-[#2C3618] dark:text-[#CBE09A]">
                {serverConfig?.isDemo ? 'Demonstração' : serverConfig?.environment === 'producao' ? 'Produção' : 'Homologação'}
              </span>
            </div>
            <p className="mt-1 text-xs text-[#5B673D] dark:text-[#A7B293]">
              CNPJ emitente: <span className="font-mono font-semibold">{formatCnpj(serverConfig?.cnpj || currentStore?.cnpj) || '—'}</span>
              {hasFiscalFeature && <>
              {' · '}Certificado A1:{' '}
              <span className="font-semibold">
                {serverConfig?.certificate.installed
                  ? `vale até ${formatDateBR(serverConfig.certificate.validUntil)}`
                  : 'não enviado'}
              </span>
              {' · '}Emissão:{' '}
              <span className="font-semibold">
                {serverConfig?.emissionPaused ? 'pausada' : serverConfig?.automation.issue.enabled ? 'automática' : 'manual'}
              </span>
              {emittedCount !== undefined && (
                <>{' · '}Notas no mês: <span className="font-mono font-semibold">{emittedCount}/{fiscalQuota < 0 ? '∞' : fiscalQuota}</span></>
              )}
              </>}
            </p>
            {emittedCount !== undefined && fiscalQuota > 0 && emittedCount >= fiscalQuota * 0.8 && (
              <p className="mt-1 text-xs font-semibold text-[#9A5B13] dark:text-[#E0B36A]">
                {emittedCount >= fiscalQuota
                  ? 'As notas do seu plano acabaram neste mês. As próximas vendas ficam em Pendências. Depois de ampliar o plano ou virar o mês, use "Enviar as pendentes".'
                  : `Restam ${fiscalQuota - emittedCount} nota(s) do seu plano neste mês. Depois disso, a emissão para até a virada do mês ou a ampliação do plano.`}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {/* Download mensal de XMLs emitidos: ícone exibido SOMENTE a partir do 1º dia do mês subsequente */}
            {canManage && (
              <div className="inline-flex flex-wrap items-center gap-1.5 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FAF6EC] dark:bg-[#161A12] px-2.5 py-1.5">
                <CalendarClock className="h-3.5 w-3.5 text-[#4E5C2E] dark:text-[#A9C27B]" />
                <label htmlFor="fiscal-monthly-xml-month" className="text-[11px] font-medium text-[#4E5C2E] dark:text-[#B4BEA3] whitespace-nowrap">
                  XMLs do mês:
                </label>
                <input
                  id="fiscal-monthly-xml-month"
                  type="month"
                  value={selectedXmlMonth}
                  onChange={(e) => setSelectedXmlMonth(e.target.value)}
                  className="bg-transparent font-mono text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6] focus:outline-none tabular-nums"
                />
                {monthlyXmlAvailability?.isAvailable ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleDownloadMonthlyXmlZip()}
                    title={`Baixar pacote ZIP dos XMLs emitidos em ${selectedXmlMonth}`}
                    aria-label={`Baixar pacote ZIP dos XMLs emitidos em ${selectedXmlMonth}`}
                    className="inline-flex items-center gap-1 rounded-md bg-[#3D4C20] px-2 py-1 text-[11px] font-semibold text-white hover:bg-[#2E3A17] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    <FolderDown className="h-3.5 w-3.5" />
                    Baixar ZIP
                  </button>
                ) : (
                  <span
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-[#964427] dark:text-[#F0997B] whitespace-nowrap"
                    title={monthlyXmlAvailability?.reason}
                  >
                    <Lock className="h-3 w-3" />
                    Libera em {monthlyXmlAvailability?.availableFromBr || '01/mês seg.'}
                  </span>
                )}
              </div>
            )}

            {canManage && hasFiscalFeature && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleTestConnection}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] px-3 py-2 text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#F3ECE0] dark:hover:bg-[#252B1E] cursor-pointer whitespace-nowrap"
                >
                  <Activity className="h-3.5 w-3.5 text-[#3D4C20] dark:text-[#A9C27B]" />
                  Testar conexão com a SEFAZ
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setShowEmitModal(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#2E3A17] cursor-pointer whitespace-nowrap"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Emitir NFC-e / NF-e
                </button>
              </>
            )}
          </div>
        </div>

        {sefazCheck && (
          <ul role="status" className="mt-3 space-y-1.5 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#F7F3E7] dark:bg-[#161A12] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]">
            {sefazCheck.services.map((service) => (
              <li key={service.label} className="flex items-center gap-2 font-medium">
                {service.ok ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" aria-hidden="true" />
                ) : (
                  <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600" aria-hidden="true" />
                )}
                {service.label}, SEFAZ/{sefazCheck.uf || '—'}
                {service.cStat ? ` [${service.cStat}]` : ''}: {service.message}
              </li>
            ))}
            <li className="text-[#5B673D] dark:text-[#A7B293]">
              As abas Notas de compra e Notas de serviço usam sistemas nacionais, e cada uma avisa quando o dela não responde.
            </li>
          </ul>
        )}

        {/* Abas principais */}
        <div className="mt-4 flex flex-wrap gap-1.5 border-t border-[#DFD6BE] dark:border-[#323A27] pt-3">
          {[
            { id: 'docs', label: 'Notas emitidas', icon: Search },
            { id: 'jobs', label: jobs.length > 0 ? `Pendências (${jobs.length})` : 'Pendências', icon: AlertTriangle },
            { id: 'services', label: 'Notas de serviço', icon: Scissors },
            { id: 'inbound', label: 'Notas de compra', icon: Inbox },
            { id: 'taxes', label: serverConfig?.taxSetupProblem ? 'Impostos (falta configurar)' : 'Impostos', icon: Percent },
            { id: 'automation', label: 'Manual ou automática', icon: Zap },
            { id: 'company', label: 'Empresa e certificado', icon: ShieldCheck },
            ...(serverConfig?.supportsInutilization ? [{ id: 'inutilizar', label: 'Inutilizar numeração', icon: Ban }] : []),
          ].filter((item) => isTabOpen(item.id as FiscalTab)).map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id as FiscalTab)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition cursor-pointer ${
                  active
                    ? 'bg-[#3D4C20] text-white'
                    : 'text-[#4E5C2E] dark:text-[#B4BEA3] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E]'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {item.label}
              </button>
            );
          })}
        </div>
      </div>

      {feedback && (
        <div className="flex items-center justify-between rounded-xl border border-emerald-300 bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-950/40 px-4 py-2.5 text-xs text-emerald-900 dark:text-emerald-200">
          <span>{feedback}</span>
          <button type="button" onClick={() => setFeedback(null)} className="cursor-pointer"><X className="h-3.5 w-3.5" /></button>
        </div>
      )}
      {errorMsg && (
        <div className="flex items-center justify-between rounded-xl border border-rose-300 bg-rose-50 dark:border-rose-800 dark:bg-rose-950/40 px-4 py-2.5 text-xs text-rose-900 dark:text-rose-200">
          <span>{errorMsg}</span>
          <button type="button" onClick={() => setErrorMsg(null)} className="cursor-pointer"><X className="h-3.5 w-3.5" /></button>
        </div>
      )}

      {!hasFiscalFeature && (
        <div className={`${WARNING} flex flex-wrap items-center justify-between gap-3`}>
          <span>
            {canSell
              ? 'O plano atual não inclui a emissão de notas. As que a loja já emitiu continuam aqui para consultar, baixar e cancelar no prazo. O pacote do mês traz também as notas de serviço.'
              : 'O plano atual não busca as notas de compra. Receba pelo arquivo XML em Estoque.'}
          </span>
          {onUpgradeClick && (
            <button type="button" onClick={onUpgradeClick} className={SECONDARY}>
              Ver planos com emissão
            </button>
          )}
        </div>
      )}
      {isConfigMissing && !serverConfig && (
        <div className={`${WARNING} flex flex-wrap items-center justify-between gap-3`}>
          <span>A configuração fiscal não abriu. Sem ela, as outras abas ficam vazias.</span>
          <button type="button" onClick={() => void loadConfig()} className={SECONDARY}>
            Tentar de novo
          </button>
        </div>
      )}
      {serverConfig && isOwner && hasFiscalFeature && (
        <SetupSteps
          storeId={storeId}
          config={serverConfig}
          notesVersion={docsList}
          devicesVersion={devicesVersion}
          onOpen={(step) => {
            setTab(STEP_TABS[step]);
            if (step === 'test_note') setShowEmitModal(true);
          }}
        />
      )}

      {/* ABA 1: BUSCA & CONSULTA DE NOTAS */}
      {tab === 'docs' && (
        <div className="rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5 space-y-4">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
            <input
              type="text"
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              placeholder="Número, chave 44 dígitos, cliente..."
              className="lg:col-span-2 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            />
            <select
              value={filterModel}
              onChange={(e) => setFilterModel(e.target.value as '' | '55' | '65')}
              className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            >
              <option value="">Mod. 55 e 65</option>
              <option value="65">NFC-e (65)</option>
              <option value="55">NF-e (55)</option>
            </select>
            <select
              value={filterStatus}
              onChange={(e) => setFilterStatus(e.target.value as '' | FiscalDocumentStatus)}
              className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            >
              <option value="">Todas as situações</option>
              <option value="authorized">Autorizada</option>
              <option value="processing">Processando</option>
              <option value="canceled">Cancelada</option>
              <option value="rejected">Recusada</option>
              <option value="inutilized">Inutilizada</option>
            </select>
            <div className="flex gap-1.5">
              <button
                type="button"
                disabled={busy}
                onClick={() => handleSearchDocuments(false)}
                className="flex-1 rounded-lg bg-[#3D4C20] px-3 py-2 text-xs font-semibold text-white hover:bg-[#2F3B18] cursor-pointer"
              >
                Filtrar
              </button>
              <button
                type="button"
                disabled={busy}
                title="Conferir a situação na SEFAZ"
                onClick={() => handleSearchDocuments(true)}
                className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#F3ECE0] dark:hover:bg-[#252B1E] cursor-pointer"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:w-80">
            <input
              type="date"
              value={filterStartDate}
              onChange={(e) => setFilterStartDate(e.target.value)}
              aria-label="Data inicial"
              className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-1.5 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            />
            <input
              type="date"
              value={filterEndDate}
              onChange={(e) => setFilterEndDate(e.target.value)}
              aria-label="Data final"
              className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-1.5 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            />
          </div>

          {docsList.length === 0 ? (
            <p className="py-10 text-center text-xs text-[#5B673D] dark:text-[#A7B293]">
              Nenhum documento fiscal encontrado para os filtros informados.
            </p>
          ) : (
            <div className="space-y-2.5">
              {docsList.map((doc) => {
                const badge = STATUS_BADGES[doc.status] || STATUS_BADGES.processing;
                return (
                  <div
                    key={doc.id}
                    className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FCF9F0] dark:bg-[#161A12] p-3.5"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                            {doc.model === '65' ? 'NFC-e' : 'NF-e'} #{doc.number} (Série {doc.serie})
                          </span>
                          <span className={`rounded px-2 py-0.5 text-[11px] font-semibold ${badge.cls}`}>
                            {badge.label}
                          </span>
                          {doc.environment !== 'production' && (
                            <span className="rounded bg-[#EFE9D8] dark:bg-[#242B1E] px-1.5 py-0.5 text-[10px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                              Sem valor fiscal
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                          {[doc.customerName, formatDocument(noteCustomerDocument(doc))].filter(Boolean).join(' · ')} ·{' '}
                          <span className="font-semibold text-[#2C3618] dark:text-[#F4F1E6]">{formatBRL(doc.totalBrl)}</span> ·{' '}
                          {formatDateBR(doc.issuedAt)}
                        </p>
                        {doc.accessKey && (
                          <p className="font-mono text-[11px] text-[#5B673D] dark:text-[#98A485] break-all">
                            Chave: {doc.accessKey} {doc.protocol ? `· Prot: ${doc.protocol}` : ''}
                          </p>
                        )}
                        {isUnansweredLegacyNote(doc) && (
                          <p className="text-[11px] text-amber-800 dark:text-amber-200">
                            O serviço antigo não respondeu esta nota.{' '}
                            {canManage ? 'Use "Resolver" para informar o que consta no painel dele.' : 'O gerente ou o proprietário resolve por aqui.'}
                          </p>
                        )}
                        {doc.friendlyError && (
                          <p className="text-[11px] text-rose-700 dark:text-rose-300">{doc.friendlyError}</p>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {canManage && isUnansweredLegacyNote(doc) && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              setErrorMsg(null);
                              setLegacyNote(doc);
                            }}
                            className="inline-flex items-center gap-1 rounded-md border border-amber-300 dark:border-amber-800 px-2 py-1 text-[11px] font-medium text-amber-800 dark:text-amber-200 hover:bg-amber-50 dark:hover:bg-amber-950/40 cursor-pointer"
                          >
                            <FileText className="h-3 w-3" /> Resolver
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleRefreshDocStatus(doc)}
                          className="inline-flex items-center gap-1 rounded-md border border-[#DFD6BE] dark:border-[#323A27] px-2 py-1 text-[11px] font-medium text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] cursor-pointer"
                        >
                          <RefreshCw className="h-3 w-3" /> Situação
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleDownloadArtifact(doc, 'xml')}
                          className="inline-flex items-center gap-1 rounded-md border border-[#DFD6BE] dark:border-[#323A27] px-2 py-1 text-[11px] font-medium text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] cursor-pointer"
                        >
                          <FileCode2 className="h-3 w-3" /> XML
                        </button>
                        <button
                          type="button"
                          disabled={busy || !hasPrintableDanfe(doc)}
                          onClick={() => handleDownloadArtifact(doc, 'pdf')}
                          className="disabled:opacity-50 inline-flex items-center gap-1 rounded-md border border-[#DFD6BE] dark:border-[#323A27] px-2 py-1 text-[11px] font-medium text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] cursor-pointer"
                        >
                          <Printer className="h-3 w-3" /> DANFE PDF
                        </button>
                        {canManage && hasFiscalFeature && doc.status === 'authorized' && doc.model === '55' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setCceTarget(doc)}
                            className="inline-flex items-center gap-1 rounded-md border border-[#DFD6BE] dark:border-[#323A27] px-2 py-1 text-[11px] font-medium text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] cursor-pointer"
                          >
                            <FileText className="h-3 w-3" /> CC-e
                          </button>
                        )}
                        {canManage && hasFiscalFeature && doc.status === 'authorized' && !doc.isReturn && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setReturnNoteId(doc.id)}
                            className="inline-flex items-center gap-1 rounded-md border border-[#DFD6BE] dark:border-[#323A27] px-2 py-1 text-[11px] font-medium text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] cursor-pointer"
                          >
                            <Undo2 className="h-3 w-3" /> Devolução
                          </button>
                        )}
                        {canManage && doc.status === 'authorized' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setCancelTarget(doc)}
                            className="inline-flex items-center gap-1 rounded-md border border-rose-300 dark:border-rose-800 px-2 py-1 text-[11px] font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer"
                          >
                            <Ban className="h-3 w-3" /> Cancelar
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {serverConfig && tab === 'inbound' && (
        <InboundPanel
          key={storeId}
          storeId={storeId}
          busy={busy}
          errorMsg={errorMsg}
          run={runPanelAction}
          config={serverConfig}
          onConfig={setServerConfig}
          isOwner={isOwner}
          variants={variants}
          signal={inboundSignal}
          onStockChanged={onRefresh}
          onReturnNote={canManage ? setReturnNoteId : undefined}
          onDevicesChanged={() => setDevicesVersion((n) => n + 1)}
        />
      )}
      {serverConfig && tab === 'taxes' && (
        <TaxSetupPanel
          key={storeId}
          storeId={storeId}
          busy={busy}
          errorMsg={errorMsg}
          run={runPanelAction}
          config={serverConfig}
          onConfig={setServerConfig}
          isOwner={isOwner}
          onCatalogChanged={onRefresh}
        />
      )}
      {serverConfig && tab === 'jobs' && (
        <FiscalJobsPanel
          storeId={storeId}
          busy={busy}
          errorMsg={errorMsg}
          run={runPanelAction}
          jobs={jobs}
          canManage={canManage}
          onChanged={async () => {
            await Promise.all([loadJobs(), loadDocuments()]);
            await onRefresh();
          }}
          onOpenNote={(fiscalDocId) => {
            setFilterQuery('');
            setTab('docs');
            // A lista pode estar filtrada ou não trazer uma nota antiga: a que será cancelada é buscada pela identificação.
            void runPanelAction(async () => {
              const { document } = await fetchStoredFiscalDocumentViaServer(storeId, fiscalDocId);
              if (document.status !== 'authorized') return `A nota nº ${document.number} está como "${STATUS_BADGES[document.status].label}".`;
              if (!canManage) return `A nota nº ${document.number} está autorizada. Quem cancela é o gerente ou o proprietário.`;
              setCancelTarget(document);
            });
          }}
        />
      )}
      {serverConfig && tab === 'services' && (
        <ServiceInvoicePanel key={storeId} storeId={storeId} busy={busy} errorMsg={errorMsg} run={runPanelAction} config={serverConfig} />
      )}
      {serverConfig && tab === 'automation' && (
        <FiscalAutomationPanel
          storeId={storeId}
          busy={busy}
          errorMsg={errorMsg}
          run={runPanelAction}
          config={serverConfig}
          onConfig={setServerConfig}
          isOwner={isOwner}
        />
      )}
      {serverConfig && tab === 'company' && (
        <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[3fr_2fr]">
          <FiscalCompanyPanel
            storeId={storeId}
            busy={busy}
            errorMsg={errorMsg}
            run={runPanelAction}
            config={serverConfig}
            onConfig={setServerConfig}
            isOwner={isOwner}
          />
          <FiscalCertificatePanel
            isOwner={isOwner}
            storeId={storeId}
            busy={busy}
            errorMsg={errorMsg}
            run={runPanelAction}
            config={serverConfig}
            onConfig={setServerConfig}
          />
        </div>
      )}
      {/* ABA 4: INUTILIZAÇÃO */}
      {tab === 'inutilizar' && (
        <form
          onSubmit={handleInutilize}
          className="max-w-xl rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5 space-y-4"
        >
          <h2 className="text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
            Inutilização de Numeração SEFAZ
          </h2>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <select
              value={inutModel}
              onChange={(e) => setInutModel(e.target.value as '65' | '55')}
              className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            >
              <option value="65">NFC-e (65)</option>
              <option value="55">NF-e (55)</option>
            </select>
            <input
              type="text"
              value={inutSerie}
              onChange={(e) => setInutSerie(e.target.value)}
              placeholder="Série"
              className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            />
            <input
              type="number"
              min={1}
              value={inutStart}
              onChange={(e) => setInutStart(Number(e.target.value))}
              placeholder="Nº Inicial"
              className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            />
            <input
              type="number"
              min={1}
              value={inutEnd}
              onChange={(e) => setInutEnd(Number(e.target.value))}
              placeholder="Nº Final"
              className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            />
          </div>
          <textarea
            rows={3}
            value={inutReason}
            onChange={(e) => setInutReason(e.target.value)}
            placeholder="Justificativa com no mínimo 15 caracteres..."
            className="w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] p-3 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
          />
          <button
            type="submit"
            disabled={busy || inutReason.trim().length < 15}
            className="rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-semibold text-white hover:bg-[#2F3B18] disabled:opacity-50 cursor-pointer"
          >
            Protocolar Inutilização na SEFAZ
          </button>
        </form>
      )}

      {/* MODAL EMISSÃO AVULSA */}
      {showEmitModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void emitManualWith(() => emission.emit(emitModel, buildManualPayload()));
            }}
            className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5 space-y-3"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                Emissão avulsa
              </h3>
              <button type="button" onClick={() => setShowEmitModal(false)} className="cursor-pointer"><X className="h-4 w-4" /></button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <select
                value={emitModel}
                onChange={(e) => setEmitModel(e.target.value as '65' | '55')}
                className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
              >
                <option value="65">NFC-e (Modelo 65)</option>
                <option value="55">NF-e (Modelo 55)</option>
              </select>
              <select
                value={emitPaymentMethod}
                onChange={(e) => setEmitPaymentMethod(e.target.value)}
                className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
              >
                <option value="pix">Pix</option>
                <option value="credito">Cartão de Crédito</option>
                <option value="debito">Cartão de Débito</option>
                <option value="dinheiro">Dinheiro</option>
                <option value="boleto">Boleto</option>
              </select>
            </div>
            <input
              type="text"
              value={emitCustomerName}
              onChange={(e) => setEmitCustomerName(e.target.value)}
              placeholder="Nome do destinatário"
              className="w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            />
            <input
              type="text"
              value={emitCustomerDoc}
              onChange={(e) => setEmitCustomerDoc(e.target.value)}
              placeholder={emitModel === '55' ? 'CPF ou CNPJ (obrigatório)' : 'CPF ou CNPJ (opcional na NFC-e)'}
              className="w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            />
            {emitModel === '55' && (
              <>
                <input
                  type="text"
                  value={emitCustomerIe}
                  onChange={(e) => setEmitCustomerIe(e.target.value)}
                  placeholder="Inscrição estadual (se contribuinte)"
                  aria-label="Inscrição estadual do destinatário"
                  className="w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                />
                <AddressFields value={emitAddress} onChange={setEmitAddress} required />
              </>
            )}
            <input
              type="text"
              required
              value={emitItemName}
              onChange={(e) => setEmitItemName(e.target.value)}
              placeholder="Descrição do produto"
              className="w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            />
            <div className="grid grid-cols-3 gap-2">
              <input
                type="text"
                value={emitItemNcm}
                onChange={(e) => setEmitItemNcm(e.target.value)}
                placeholder="NCM"
                className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
              />
              <input
                type="number"
                step="0.01"
                min={0.01}
                value={emitItemQty}
                onChange={(e) => setEmitItemQty(Number(e.target.value))}
                placeholder="Qtd"
                className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
              />
              <input
                type="number"
                step="0.01"
                min={0.01}
                value={emitItemPrice || ''}
                onChange={(e) => setEmitItemPrice(Number(e.target.value))}
                placeholder="Valor"
                className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
              />
            </div>
            {isRegularRegime && (
              <div className="grid grid-cols-3 gap-2">
                <select
                  value={emitItemCst}
                  onChange={(e) => setEmitItemCst(e.target.value)}
                  aria-label="Situação do ICMS (CST)"
                  className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                >
                  <option value="00">CST 00 · tributado</option>
                  <option value="40">CST 40 · isento</option>
                  <option value="41">CST 41 · não tributado</option>
                  <option value="60">CST 60 · ICMS já pago (ST)</option>
                </select>
                <input
                  type="number"
                  step="0.01"
                  min={0}
                  max={100}
                  required={emitItemCst === '00'}
                  disabled={emitItemCst !== '00'}
                  value={emitItemCst === '00' ? emitItemIcms : ''}
                  onChange={(e) => setEmitItemIcms(e.target.value)}
                  placeholder="ICMS %"
                  aria-label="Alíquota de ICMS"
                  className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6] disabled:opacity-50"
                />
                <input
                  type="text"
                  inputMode="numeric"
                  required
                  pattern="[0-9]{6}"
                  title="6 dígitos. 000001 é a tributação integral; confirme com o contador."
                  value={emitItemClassTrib}
                  onChange={(e) => setEmitItemClassTrib(e.target.value.trim())}
                  placeholder="cClassTrib"
                  aria-label="Classificação IBS/CBS (cClassTrib)"
                  className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                />
              </div>
            )}
            {errorMsg && (
              <p role="alert" className="text-xs text-rose-700 dark:text-rose-300">
                {errorMsg}
              </p>
            )}
            {emission.needsDecision && (
              <UnresolvedEmissionNotice
                busy={busy}
                onResume={() => void emitManualWith(emission.resumePrevious, true)}
                onEmitAsNew={() => void emitManualWith(() => emission.emitAsNew(emitModel, buildManualPayload()))}
              />
            )}
            <button
              type="submit"
              disabled={busy}
              className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-semibold text-white hover:bg-[#2F3B18] disabled:opacity-60 cursor-pointer"
            >
              <Send className="h-3.5 w-3.5" /> Transmitir para SEFAZ
            </button>
          </form>
        </div>
      )}

      {returnNoteId && (
        <ReturnNoteModal
          storeId={storeId}
          noteId={returnNoteId}
          onClose={() => setReturnNoteId(null)}
          onEmitted={(doc) => {
            setReturnNoteId(null);
            setErrorMsg(null);
            setFeedback(`Devolução: ${describeFiscalOutcome(doc)}`);
            void loadDocuments();
            void onRefresh();
          }}
          onPreviousFound={() => {
            void loadDocuments();
            void onRefresh();
          }}
        />
      )}

      {/* MODAL CANCELAMENTO */}
      {legacyNote && (
        <LegacyNoteModal
          storeId={storeId}
          note={legacyNote}
          busy={busy}
          errorMsg={errorMsg}
          run={runPanelAction}
          onClose={() => setLegacyNote(null)}
          onSettled={async () => {
            await Promise.all([loadJobs(), loadDocuments()]);
            await onRefresh();
          }}
        />
      )}

      {cancelTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5 space-y-3">
            <h3 className="text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
              Cancelar {cancelTarget.model === '65' ? 'NFC-e' : 'NF-e'} #{cancelTarget.number}
            </h3>
            <textarea
              rows={3}
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder="Motivo do cancelamento (mínimo 15 caracteres exigido pela SEFAZ)..."
              className="w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] p-3 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            />
            {errorMsg && (
              <p role="alert" className="text-xs text-rose-700 dark:text-rose-300">
                {errorMsg}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setCancelTarget(null)} className="rounded-lg border px-3 py-1.5 text-xs cursor-pointer">Fechar</button>
              <button
                type="button"
                disabled={busy || cancelReason.trim().length < 15}
                onClick={handleCancelSubmit}
                className="rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white disabled:opacity-50 cursor-pointer"
              >
                Confirmar Cancelamento
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL CC-e */}
      {cceTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5 space-y-3">
            <h3 className="text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
              Carta de Correção (CC-e) — NF-e #{cceTarget.number}
            </h3>
            <textarea
              rows={3}
              value={cceText}
              onChange={(e) => setCceText(e.target.value)}
              placeholder="Texto da correção (mínimo 15 caracteres; não altera valores fiscais ou destinatário)..."
              className="w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] p-3 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            />
            {errorMsg && (
              <p role="alert" className="text-xs text-rose-700 dark:text-rose-300">
                {errorMsg}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setCceTarget(null)} className="rounded-lg border px-3 py-1.5 text-xs cursor-pointer">Fechar</button>
              <button
                type="button"
                disabled={busy || cceText.trim().length < 15}
                onClick={handleCceSubmit}
                className="rounded-lg bg-[#3D4C20] px-3.5 py-1.5 text-xs font-semibold text-white disabled:opacity-50 cursor-pointer"
              >
                Transmitir CC-e
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
