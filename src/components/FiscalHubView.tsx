import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Ban,
  CalendarClock,
  CheckCircle2,
  Download,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FolderDown,
  Inbox,
  KeyRound,
  Lock,
  Plus,
  Printer,
  RefreshCw,
  Save,
  Search,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Undo2,
  Upload,
  X,
} from 'lucide-react';
import {
  ApiEntitlementError,
  autoIntegrateInboundDfeViaServer,
  cancelStoreFiscalDocViaServer,
  downloadFiscalArtifactBlob,
  downloadMonthlyFiscalXmlZipBlob,
  fetchStoreFiscalConfig,
  inutilizeStoreFiscalRangeViaServer,
  manifestInboundDfeViaServer,
  refreshFiscalDocumentStatusViaServer,
  searchInboundDfeViaServer,
  searchStoreFiscalDocumentsViaServer,
  sendStoreFiscalCceViaServer,
  syncFiscalCompanyViaServer,
  testFiscalConnectionViaServer,
  updateStoreFiscalConfig,
  updateStoreTaxAreaRulesViaServer,
  uploadFiscalCertificateViaServer,
  type FiscalRecipientAddressInput,
} from '../lib/apiClient.ts';
import { AppOperationalError, classifyError } from '../lib/errorHandling.ts';
import {
  DEFAULT_TAX_AREA_RULES,
  describeFiscalOutcome,
  getMonthlyXmlAvailability,
  getPreviousClosedMonth,
  mergeTaxAreaRules,
  TAX_AREA_KEYS,
  TAX_AREA_LABELS,
  type InboundItemTaxOverrideInput,
} from '../lib/fiscalAutomation.ts';
import { maskCnpj, maskDocument } from '../lib/masking.ts';
import { useFiscalEmission } from '../hooks/useFiscalEmission.ts';
import { ReturnNoteModal } from './ReturnNoteModal.tsx';
import UnresolvedEmissionNotice from './UnresolvedEmissionNotice.tsx';
import { parseNfeSupplierXml, type ParsedNfeDocument } from '../lib/nfeXmlParser.ts';
import { formatBRL, formatDateBR, lookupCep, mergeCepIntoAddress } from '../lib/utils.ts';
import type {
  FiscalDocument,
  FiscalDocumentStatus,
  FiscalEnvironment,
  FiscalProviderKey,
  InboundDfeDocument,
  SanitizedFiscalConfigDTO,
  StoreMainSettings,
  StoreTenant,
  TaxAreaKey,
  TaxAreaRule,
  TaxRegime,
  UsageMeters,
} from '../types/domain.ts';

interface FiscalHubViewProps {
  storeId: string;
  currentStore: StoreTenant | null;
  mainSettings: StoreMainSettings | null;
  fiscalDocuments: FiscalDocument[];
  usageMeters?: UsageMeters | null;
  fiscalQuota: number;
  hasFiscalFeature: boolean;
  onUpgradeClick: () => void;
  onEntitlementError: (err: ApiEntitlementError) => void;
  onRefresh: () => Promise<void>;
}

const STATUS_BADGES: Record<FiscalDocumentStatus, { label: string; cls: string }> = {
  authorized: { label: 'Autorizada', cls: 'bg-[#E6EED4] text-[#2C3618] dark:bg-[#232D19] dark:text-[#CBE09A]' },
  processing: { label: 'Processando', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-200' },
  pending_contingency: { label: 'Contingência', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-200' },
  canceled: { label: 'Cancelada', cls: 'bg-rose-100 text-rose-800 dark:bg-rose-950/50 dark:text-rose-200' },
  rejected: { label: 'Rejeitada SEFAZ', cls: 'bg-rose-100 text-rose-800 dark:bg-rose-950/50 dark:text-rose-200' },
  inutilized: { label: 'Inutilizada', cls: 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300' },
};

const EMPTY_ADDRESS: FiscalRecipientAddressInput = {
  logradouro: '',
  numero: '',
  bairro: '',
  codigoMunicipio: '',
  cidade: '',
  uf: '',
  cep: '',
};

const MANIFEST_LABELS: Record<InboundDfeDocument['manifestStatus'], string> = {
  pendente: 'Pendente',
  ciencia: 'Ciência da Operação',
  confirmacao: 'Confirmada',
  desconhecimento: 'Desconhecimento',
  nao_realizada: 'Não Realizada',
};

export const FiscalHubView: React.FC<FiscalHubViewProps> = ({
  storeId,
  currentStore,
  mainSettings,
  fiscalDocuments,
  usageMeters,
  fiscalQuota,
  hasFiscalFeature,
  onUpgradeClick,
  onEntitlementError,
  onRefresh,
}) => {
  const [tab, setTab] = useState<'docs' | 'inbound' | 'onboard' | 'inutilizar'>('docs');
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Config sanitizada do servidor
  const [serverConfig, setServerConfig] = useState<SanitizedFiscalConfigDTO | null>(null);
  const [provider, setProvider] = useState<FiscalProviderKey>('notaas');
  const [environment, setEnvironment] = useState<FiscalEnvironment>('homologacao');
  const [cnpjInput, setCnpjInput] = useState('');
  const [replaceCnpj, setReplaceCnpj] = useState(false);
  const [razaoSocial, setRazaoSocial] = useState(mainSettings?.storeName || currentStore?.name || '');
  const [stateRegistration, setStateRegistration] = useState(
    mainSettings?.stateRegistration || currentStore?.stateRegistration || '',
  );
  const [uf, setUf] = useState('');
  const [taxRegime, setTaxRegime] = useState<TaxRegime>(mainSettings?.taxRegime || 'simples_nacional');
  const [nfceSerie, setNfceSerie] = useState('001');
  const [nfceNextNumber, setNfceNextNumber] = useState(1);
  const [nfeSerie, setNfeSerie] = useState('001');
  const [nfeNextNumber, setNfeNextNumber] = useState(1);
  const [cscId, setCscId] = useState('');
  const [cscToken, setCscToken] = useState('');
  const [replaceCsc, setReplaceCsc] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [replaceApiKey, setReplaceApiKey] = useState(false);
  const [apiSecret, setApiSecret] = useState('');
  const [replaceApiSecret, setReplaceApiSecret] = useState(false);

  // Certificado A1
  const [pfxBase64, setPfxBase64] = useState('');
  const [pfxFilename, setPfxFilename] = useState('');
  const [pfxPassword, setPfxPassword] = useState('');
  const [a1Subject, setA1Subject] = useState('');
  const [a1ExpiresAt, setA1ExpiresAt] = useState('');

  // Status SEFAZ
  const [sefazCheck, setSefazCheck] = useState<{
    ok: boolean;
    sefazStatus: string;
    cStat: string;
    message: string;
    latencyMs: number;
    uf: string;
    provider: FiscalProviderKey;
  } | null>(null);

  // Busca & Consulta de Notas
  const [docsList, setDocsList] = useState<FiscalDocument[]>(fiscalDocuments);
  const [filterProvider, setFilterProvider] = useState<'' | FiscalProviderKey>('');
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
  const [emitAddress, setEmitAddress] = useState<FiscalRecipientAddressInput>(EMPTY_ADDRESS);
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
  const [cceTarget, setCceTarget] = useState<FiscalDocument | null>(null);
  const [cceText, setCceText] = useState('');

  // Inutilização
  const [inutModel, setInutModel] = useState<'65' | '55'>('65');
  const [inutSerie, setInutSerie] = useState('001');
  const [inutStart, setInutStart] = useState(1);
  const [inutEnd, setInutEnd] = useState(1);
  const [inutReason, setInutReason] = useState('Salto de numeração por falha de contingência no caixa.');

  // Notas de Entrada (DistDF-e) + Integração Automática CNPJ & Alíquotas por Área/Item
  const [inboundNotes, setInboundNotes] = useState<InboundDfeDocument[]>([]);
  const [inboundLastNsu, setInboundLastNsu] = useState('');
  const [parsedImportPreview, setParsedImportPreview] = useState<{
    note: InboundDfeDocument;
    parsed: ParsedNfeDocument;
  } | null>(null);
  const [autoIntegrateInboundNfe, setAutoIntegrateInboundNfe] = useState(true);
  const [taxAreaRules, setTaxAreaRules] = useState<TaxAreaRule[]>(() =>
    mergeTaxAreaRules(DEFAULT_TAX_AREA_RULES),
  );
  const [showAreaRulesEditor, setShowAreaRulesEditor] = useState(false);
  const [autoSyncRunning, setAutoSyncRunning] = useState(false);
  const [editingNoteKey, setEditingNoteKey] = useState<string | null>(null);
  const [itemTaxDrafts, setItemTaxDrafts] = useState<Record<number, InboundItemTaxOverrideInput>>({});
  const autoIntegratedStoreRef = useRef<string>('');

  // Download mensal dos XMLs emitidos (ícone disponível exclusivamente a partir do 1º dia do mês subsequente)
  const [selectedXmlMonth, setSelectedXmlMonth] = useState<string>(() => getPreviousClosedMonth());
  const monthlyXmlAvailability = useMemo(() => {
    try {
      return getMonthlyXmlAvailability(selectedXmlMonth);
    } catch {
      return null;
    }
  }, [selectedXmlMonth]);

  useEffect(() => {
    setDocsList(fiscalDocuments);
  }, [fiscalDocuments]);

  const loadConfig = useCallback(async () => {
    if (!hasFiscalFeature || !storeId) return;
    try {
      const res = await fetchStoreFiscalConfig(storeId);
      const cfg = res.config;
      setServerConfig(cfg);
      setProvider(cfg.provider);
      setEnvironment(cfg.environment);
      setRazaoSocial(cfg.razaoSocial || currentStore?.name || '');
      setStateRegistration(cfg.stateRegistration || '');
      setUf(cfg.uf || '');
      setTaxRegime(cfg.taxRegime);
      setNfceSerie(cfg.nfceSerie || '001');
      setNfceNextNumber(cfg.nfceNextNumber || 1);
      setNfeSerie(cfg.nfeSerie || '001');
      setNfeNextNumber(cfg.nfeNextNumber || 1);
      setCscId(cfg.cscId || '');
      setA1Subject(cfg.certificate.subject || '');
      if (cfg.certificate.validUntil) setA1ExpiresAt(cfg.certificate.validUntil);
      setAutoIntegrateInboundNfe(cfg.autoIntegrateInboundNfe !== false);
      if (cfg.taxAreaRules) {
        setTaxAreaRules(mergeTaxAreaRules(cfg.taxAreaRules));
      }
    } catch {
      // Silencioso no primeiro carregamento caso offline/sem permissão
    }
  }, [hasFiscalFeature, storeId, currentStore?.name]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  // Integração automática das NF-e destinadas ao CNPJ do lojista ao carregar o Hub Fiscal
  useEffect(() => {
    if (!hasFiscalFeature || !storeId || !serverConfig) return;
    if (serverConfig.autoIntegrateInboundNfe === false) return;
    if (autoIntegratedStoreRef.current === storeId) return;
    autoIntegratedStoreRef.current = storeId;

    let cancelled = false;
    setAutoSyncRunning(true);
    void autoIntegrateInboundDfeViaServer(storeId)
      .then(async (res) => {
        if (cancelled) return;
        setInboundNotes(res.notes);
        if (res.integratedNotesCount > 0) {
          setFeedback(
            `Integração automática CNPJ: ${res.integratedNotesCount} NF-e (${res.totalItemsIntegrated} item(ns)) integrada(s) ao estoque com ajuste de alíquotas por item e área.`,
          );
          await onRefresh();
        }
      })
      .catch(() => {
        // Falha silenciosa na rotina automática em segundo plano; botão manual continua disponível
      })
      .finally(() => {
        if (!cancelled) setAutoSyncRunning(false);
      });

    return () => {
      cancelled = true;
    };
  }, [hasFiscalFeature, storeId, serverConfig, onRefresh]);

  const handleApiError = (err: unknown, fallback: string) => {
    if (err instanceof ApiEntitlementError) {
      onEntitlementError(err);
      return;
    }
    const info = classifyError(err);
    setErrorMsg(info.userMessage || (err instanceof Error ? err.message : fallback));
  };

  const handleSearchDocuments = async (refreshRemote = false) => {
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await loadDocuments(refreshRemote);
      setFeedback(
        refreshRemote
          ? `Sincronização SEFAZ concluída (${res.total} documento(s) encontrado(s)).`
          : `${res.total} documento(s) encontrado(s).`,
      );
    } catch (err) {
      handleApiError(err, 'Erro ao buscar documentos fiscais.');
    } finally {
      setBusy(false);
    }
  };

  const loadDocuments = async (refreshRemote = false) => {
    const res = await searchStoreFiscalDocumentsViaServer(storeId, {
      provider: filterProvider || undefined,
      model: filterModel || undefined,
      status: filterStatus || undefined,
      query: filterQuery || undefined,
      startDate: filterStartDate || undefined,
      endDate: filterEndDate || undefined,
      refresh: refreshRemote,
    });
    setDocsList(res.items);
    return res;
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await updateStoreFiscalConfig(storeId, {
        provider,
        environment,
        cnpj: replaceCnpj || !serverConfig?.hasCnpj ? cnpjInput : undefined,
        razaoSocial,
        nomeFantasia: razaoSocial,
        stateRegistration,
        uf,
        taxRegime,
        crt: taxRegime === 'regime_regular' ? '3' : '1',
        nfceSerie,
        nfceNextNumber,
        nfeSerie,
        nfeNextNumber,
        cscId,
        cscToken: replaceCsc || !serverConfig?.hasCscToken ? cscToken : undefined,
        apiKey: replaceApiKey || !serverConfig?.hasApiKey ? apiKey : undefined,
        apiSecret: replaceApiSecret || !serverConfig?.hasApiSecret ? apiSecret : undefined,
      });
      setServerConfig(res.config);
      // O servidor pode ter avançado a numeração enquanto o formulário estava aberto.
      setNfceNextNumber(res.config.nfceNextNumber || 1);
      setNfeNextNumber(res.config.nfeNextNumber || 1);
      setCnpjInput('');
      setReplaceCnpj(false);
      setCscToken('');
      setReplaceCsc(false);
      setApiKey('');
      setReplaceApiKey(false);
      setApiSecret('');
      setReplaceApiSecret(false);
      setFeedback(
        `Configuração fiscal salva com segurança para ${res.config.provider.toUpperCase()} (${res.config.environment}). Credenciais criptografadas no servidor.`,
      );
      await onRefresh();
    } catch (err) {
      handleApiError(err, 'Falha ao salvar configuração fiscal.');
    } finally {
      setBusy(false);
    }
  };

  const handleSyncCompany = async () => {
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await syncFiscalCompanyViaServer(storeId);
      setFeedback(res.message);
      await loadConfig();
    } catch (err) {
      handleApiError(err, 'Falha ao sincronizar empresa no provedor fiscal.');
    } finally {
      setBusy(false);
    }
  };

  const handlePfxFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setPfxFilename(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      setPfxBase64(result.includes(',') ? result.split(',')[1] : result);
    };
    reader.readAsDataURL(file);
  };

  const handleUploadCertificate = async () => {
    if (!pfxBase64 || !pfxPassword) {
      setErrorMsg('Selecione o arquivo .pfx e informe a senha do Certificado Digital A1.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await uploadFiscalCertificateViaServer(storeId, {
        pfxBase64,
        password: pfxPassword,
        subject: a1Subject || undefined,
        validUntil: a1ExpiresAt || undefined,
      });
      setPfxBase64('');
      setPfxFilename('');
      setPfxPassword('');
      setFeedback(
        `Certificado A1 instalado com sucesso! Impressão SHA-1: ${res.certificate.thumbprint.slice(0, 12)}... · Validade: ${res.certificate.validUntil || 'não informada'}`,
      );
      await loadConfig();
    } catch (err) {
      handleApiError(err, 'Erro ao enviar Certificado A1.');
    } finally {
      setBusy(false);
    }
  };

  const handleTestConnection = async () => {
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const status = await testFiscalConnectionViaServer(storeId);
      setSefazCheck(status);
      if (status.ok) {
        setFeedback(`${status.provider.toUpperCase()} / SEFAZ-${status.uf}: ${status.message} (${status.latencyMs}ms)`);
      } else {
        setErrorMsg(`${status.provider.toUpperCase()} / SEFAZ-${status.uf}: ${status.message}`);
      }
    } catch (err) {
      handleApiError(err, 'Erro ao testar conexão com provedor fiscal.');
    } finally {
      setBusy(false);
    }
  };

  const handleEmitCepLookup = async () => {
    if (emitAddress.cep.replace(/\D/g, '').length !== 8) return;
    try {
      const found = await lookupCep(emitAddress.cep);
      setEmitAddress((prev) => (prev.cep === emitAddress.cep ? mergeCepIntoAddress(prev, found) : prev));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Não foi possível consultar o CEP.');
    }
  };

  const isRegularRegime = (serverConfig?.taxRegime || mainSettings?.taxRegime) === 'regime_regular';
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
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5_000);
      setFeedback(`${kind === 'xml' ? 'XML' : 'DANFE PDF'} baixado via servidor autenticado.`);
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
      setDocsList((prev) => prev.map((d) => (d.id === doc.id ? res.document : d)));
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

  const handleSearchInbound = async () => {
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await searchInboundDfeViaServer(storeId, inboundLastNsu || undefined);
      setInboundNotes(res.documents);
      setInboundLastNsu('');
      setFeedback(`${res.documents.length} nota(s) destinada(s) encontrada(s) via ${res.provider.toUpperCase()}.`);
    } catch (err) {
      handleApiError(err, 'Erro ao consultar notas de entrada (DistDF-e).');
    } finally {
      setBusy(false);
    }
  };

  const handleManifestInbound = async (
    note: InboundDfeDocument,
    eventType: 'ciencia' | 'confirmacao' | 'desconhecimento',
  ) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await manifestInboundDfeViaServer(storeId, note.accessKey, eventType);
      setInboundNotes((prev) =>
        prev.map((n) =>
          n.accessKey === note.accessKey && res.status !== 'pendente' ? { ...n, manifestStatus: res.status } : n,
        ),
      );
      setFeedback(res.message);
    } catch (err) {
      handleApiError(err, 'Erro ao manifestar nota fiscal.');
    } finally {
      setBusy(false);
    }
  };

  const handlePreviewXmlForStock = (note: InboundDfeDocument) => {
    if (!note.xmlContent) {
      setErrorMsg('Manifeste Ciência da Operação primeiro para liberar o download do XML completo.');
      return;
    }
    try {
      const parsed = parseNfeSupplierXml(note.xmlContent);
      setParsedImportPreview({ note, parsed });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'XML da NF-e incompatível com o parser.');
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
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setFeedback(
        `Pacote ${filename} baixado com sucesso (${count} XML(s) emitido(s) em ${selectedXmlMonth}).`,
      );
    } catch (err) {
      handleApiError(err, 'Não foi possível baixar os XMLs emitidos no mês.');
    } finally {
      setBusy(false);
    }
  };

  const handleAutoIntegrateNow = async () => {
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await autoIntegrateInboundDfeViaServer(storeId, {
        lastNsu: inboundLastNsu || undefined,
      });
      setInboundNotes(res.notes);
      setFeedback(
        res.integratedNotesCount > 0
          ? `Integração CNPJ concluída: ${res.integratedNotesCount} NF-e (${res.totalItemsIntegrated} item(ns)) lançada(s) no estoque com alíquotas ajustadas por item e área.`
          : `Nenhuma NF-e nova pendente (${res.skippedAlreadyIntegratedCount} já integrada(s) ao estoque).${
              res.waitingManualCount
                ? ` ${res.waitingManualCount} nota(s) são de antes do início da captura: confira e use "Lançar no estoque" se a mercadoria ainda não entrou.`
                : ''
            }`,
      );
      if (res.integratedNotesCount > 0) {
        await onRefresh();
      }
    } catch (err) {
      handleApiError(err, 'Erro ao integrar notas fiscais destinadas ao CNPJ.');
    } finally {
      setBusy(false);
    }
  };

  const handleIntegrateNote = async (note: InboundDfeDocument) => {
    if (!window.confirm(`Lançar os itens da NF-e ${note.number} (${note.issuerName}) no estoque? Confirme só se a mercadoria ainda não foi lançada.`)) return;
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await autoIntegrateInboundDfeViaServer(storeId, { targetAccessKey: note.accessKey });
      setInboundNotes(res.notes);
      setFeedback(
        res.integratedNotesCount > 0
          ? `NF-e ${note.number} lançada no estoque (${res.totalItemsIntegrated} item(ns)).`
          : `A NF-e ${note.number} não foi lançada: ela já está no estoque ou não é destinada a esta loja.`,
      );
      await onRefresh();
    } catch (err) {
      handleApiError(err, 'Erro ao lançar a nota no estoque.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveTaxAreaRules = async (nextAutoFlag?: boolean) => {
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const flag = typeof nextAutoFlag === 'boolean' ? nextAutoFlag : autoIntegrateInboundNfe;
      const res = await updateStoreTaxAreaRulesViaServer(storeId, {
        taxAreaRules,
        autoIntegrateInboundNfe: flag,
      });
      setServerConfig(res.config);
      setAutoIntegrateInboundNfe(res.config.autoIntegrateInboundNfe !== false);
      if (res.config.taxAreaRules) {
        setTaxAreaRules(mergeTaxAreaRules(res.config.taxAreaRules));
      }
      setFeedback('Regras de alíquota por área e integração automática salvas com sucesso.');
    } catch (err) {
      handleApiError(err, 'Erro ao salvar regras de alíquota por área.');
    } finally {
      setBusy(false);
    }
  };

  const openNoteItemTaxEditor = (note: InboundDfeDocument) => {
    if (editingNoteKey === note.accessKey) {
      setEditingNoteKey(null);
      setItemTaxDrafts({});
      return;
    }
    const drafts: Record<number, InboundItemTaxOverrideInput> = {};
    (note.taxAdjustments || []).forEach((adj, idx) => {
      drafts[idx] = {
        itemIndex: idx,
        gtin: adj.gtin,
        taxArea: adj.taxArea,
        icmsPercent: adj.icmsPercent,
        pisPercent: adj.pisPercent,
        cofinsPercent: adj.cofinsPercent,
        ibsPercent: adj.ibsPercent,
        cbsPercent: adj.cbsPercent,
        cfop: adj.cfop,
        csosn: adj.csosn,
        monofasicoPisCofins: adj.monofasicoPisCofins,
      };
    });
    setItemTaxDrafts(drafts);
    setEditingNoteKey(note.accessKey);
  };

  const handleApplyItemTaxOverrides = async (note: InboundDfeDocument) => {
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const itemOverrides = Object.values(itemTaxDrafts);
      const res = await autoIntegrateInboundDfeViaServer(storeId, {
        targetAccessKey: note.accessKey,
        reapplyTaxOnly: Boolean(note.importedToStock),
        itemOverrides,
      });
      setInboundNotes(res.notes);
      setEditingNoteKey(null);
      setItemTaxDrafts({});
      setFeedback(
        `Alíquotas individuais ajustadas e aplicadas aos itens da NF-e #${note.number}.`,
      );
      await onRefresh();
    } catch (err) {
      handleApiError(err, 'Erro ao aplicar alíquotas ajustadas por item.');
    } finally {
      setBusy(false);
    }
  };

  if (!hasFiscalFeature) {
    return (
      <div className="mx-auto max-w-3xl rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-8 text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-[#E6EED4] dark:bg-[#232D19] text-[#3D4C20] dark:text-[#A9C27B]">
          <Lock className="h-6 w-6" />
        </div>
        <h1 className="mt-4 text-xl font-bold text-[#2C3618] dark:text-[#F4F1E6]">
          Hub Fiscal Multi-Provedor (Notaas & NNotas)
        </h1>
        <p className="mt-2 text-sm text-[#5B673D] dark:text-[#A7B293]">
          Emita NFC-e (Mod. 65), NF-e (Mod. 55), consulte notas de entrada (DistDF-e) e gerencie Certificado A1 no plano Essential, Pro ou Add-on Fiscal.
        </p>
        <button
          type="button"
          onClick={onUpgradeClick}
          className="mt-5 inline-flex items-center gap-2 rounded-xl bg-[#3D4C20] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#2F3B18] cursor-pointer"
        >
          Ver planos e habilitar módulo fiscal
        </button>
      </div>
    );
  }

  const emittedCount = usageMeters?.fiscalDocumentsCount || docsList.length;

  return (
    <div className="space-y-5">
      {/* Cabeçalho + Seletor Rápido de Provedor e Status SEFAZ */}
      <div className="rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <FileSpreadsheet className="h-5 w-5 text-[#3D4C20] dark:text-[#A9C27B]" />
              <h1 className="text-xl font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                Hub Fiscal — Notaas & NNotas
              </h1>
              <span className="rounded-md bg-[#E6EED4] dark:bg-[#232D19] px-2 py-0.5 text-[11px] font-semibold uppercase text-[#2C3618] dark:text-[#CBE09A]">
                {(serverConfig?.provider || provider).toUpperCase()} · {environment === 'producao' ? 'Produção' : 'Homologação'}
              </span>
            </div>
            <p className="mt-1 text-xs text-[#5B673D] dark:text-[#A7B293]">
              CNPJ emitente: <span className="font-mono font-semibold">{serverConfig?.cnpjMasked || maskCnpj(currentStore?.cnpj)}</span>
              {' · '}Certificado A1:{' '}
              <span className="font-semibold">
                {serverConfig?.certificate.installed
                  ? `Instalado (val. ${serverConfig.certificate.validUntil || 'ativo'})`
                  : 'Não enviado'}
              </span>
              {' · '}Cota mensal: <span className="font-mono font-semibold">{emittedCount}/{fiscalQuota < 0 ? '∞' : fiscalQuota}</span>
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {/* Download mensal de XMLs emitidos: ícone exibido SOMENTE a partir do 1º dia do mês subsequente */}
            <div className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FAF6EC] dark:bg-[#161A12] px-2.5 py-1.5">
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

            <button
              type="button"
              disabled={busy}
              onClick={handleTestConnection}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] px-3 py-2 text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#F3ECE0] dark:hover:bg-[#252B1E] cursor-pointer whitespace-nowrap"
            >
              <Activity className="h-3.5 w-3.5 text-[#3D4C20] dark:text-[#A9C27B]" />
              Testar Conexão & SEFAZ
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
          </div>
        </div>

        {sefazCheck && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#F7F3E7] dark:bg-[#161A12] px-3 py-2 text-xs">
            <span className="flex items-center gap-2 font-medium text-[#2C3618] dark:text-[#F4F1E6]">
              {sefazCheck.ok ? (
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              ) : (
                <AlertTriangle className="h-4 w-4 text-rose-600" />
              )}
              SEFAZ/{sefazCheck.uf || '—'}
              {sefazCheck.cStat ? ` [${sefazCheck.cStat}]` : ''}: {sefazCheck.message}
            </span>
            <span className="font-mono text-[11px] text-[#5B673D] dark:text-[#A7B293]">
              {sefazCheck.provider.toUpperCase()} · {sefazCheck.latencyMs}ms
            </span>
          </div>
        )}

        {/* Abas principais */}
        <div className="mt-4 flex flex-wrap gap-1.5 border-t border-[#DFD6BE] dark:border-[#323A27] pt-3">
          {[
            { id: 'docs', label: 'Busca & Consulta de Notas', icon: Search },
            { id: 'inbound', label: 'Notas de Entrada (DistDF-e)', icon: Inbox },
            { id: 'onboard', label: 'Provedor, Empresa & Certificado A1', icon: ShieldCheck },
            { id: 'inutilizar', label: 'Inutilização de Faixa', icon: Ban },
          ].map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id as typeof tab)}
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

      {/* ABA 1: BUSCA & CONSULTA DE NOTAS */}
      {tab === 'docs' && (
        <div className="rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5 space-y-4">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-6">
            <input
              type="text"
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              placeholder="Número, chave 44 dígitos, cliente..."
              className="lg:col-span-2 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            />
            <select
              value={filterProvider}
              onChange={(e) => setFilterProvider(e.target.value as '' | FiscalProviderKey)}
              className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            >
              <option value="">Todos provedores</option>
              <option value="notaas">Notaas</option>
              <option value="nnotas">NNotas</option>
            </select>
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
              <option value="">Todos status</option>
              <option value="authorized">Autorizada</option>
              <option value="processing">Processando</option>
              <option value="canceled">Cancelada</option>
              <option value="rejected">Rejeitada</option>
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
                title="Sincronizar status no provedor fiscal"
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
                          <span className="rounded bg-[#EFE9D8] dark:bg-[#242B1E] px-1.5 py-0.5 text-[10px] font-mono uppercase text-[#4E5C2E] dark:text-[#B4BEA3]">
                            {(doc.provider || 'notaas').toUpperCase()}
                          </span>
                        </div>
                        <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                          {doc.customerName} {doc.customerDocument ? `· ${maskDocument(doc.customerDocument)}` : ''} ·{' '}
                          <span className="font-semibold text-[#2C3618] dark:text-[#F4F1E6]">{formatBRL(doc.totalBrl)}</span> ·{' '}
                          {formatDateBR(doc.issuedAt)}
                        </p>
                        {doc.accessKey && (
                          <p className="font-mono text-[11px] text-[#5B673D] dark:text-[#98A485] break-all">
                            Chave: {doc.accessKey} {doc.protocol ? `· Prot: ${doc.protocol}` : ''}
                          </p>
                        )}
                        {doc.status === 'authorized' && doc.cancellationRequestedAt && (
                          <p className="text-[11px] text-amber-800 dark:text-amber-200">
                            Cancelamento enviado; aguardando a SEFAZ.
                          </p>
                        )}
                        {doc.friendlyError && (
                          <p className="text-[11px] text-rose-700 dark:text-rose-300">{doc.friendlyError}</p>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleRefreshDocStatus(doc)}
                          className="inline-flex items-center gap-1 rounded-md border border-[#DFD6BE] dark:border-[#323A27] px-2 py-1 text-[11px] font-medium text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] cursor-pointer"
                        >
                          <RefreshCw className="h-3 w-3" /> Status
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
                          disabled={busy || !['authorized', 'canceled'].includes(doc.status)}
                          onClick={() => handleDownloadArtifact(doc, 'pdf')}
                          className="disabled:opacity-50 inline-flex items-center gap-1 rounded-md border border-[#DFD6BE] dark:border-[#323A27] px-2 py-1 text-[11px] font-medium text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] cursor-pointer"
                        >
                          <Printer className="h-3 w-3" /> DANFE PDF
                        </button>
                        {doc.status === 'authorized' && doc.model === '55' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setCceTarget(doc)}
                            className="inline-flex items-center gap-1 rounded-md border border-[#DFD6BE] dark:border-[#323A27] px-2 py-1 text-[11px] font-medium text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] cursor-pointer"
                          >
                            <FileText className="h-3 w-3" /> CC-e
                          </button>
                        )}
                        {doc.status === 'authorized' && !doc.isReturn && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setReturnNoteId(doc.id)}
                            className="inline-flex items-center gap-1 rounded-md border border-[#DFD6BE] dark:border-[#323A27] px-2 py-1 text-[11px] font-medium text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] cursor-pointer"
                          >
                            <Undo2 className="h-3 w-3" /> Devolução
                          </button>
                        )}
                        {doc.status === 'authorized' && (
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

      {/* ABA 2: NOTAS DE ENTRADA (DistDF-e) + INTEGRAÇÃO AUTOMÁTICA CNPJ & ALÍQUOTAS */}
      {tab === 'inbound' && (
        <div className="rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                Notas Destinadas ao CNPJ da Loja (Integração Automática + Ajuste de Alíquotas)
              </h2>
              <p className="text-xs text-[#5B673D] dark:text-[#A7B293]">
                As NF-e emitidas contra o CNPJ da unidade entram sozinhas no estoque e no cadastro fiscal, com ajuste de alíquotas (ICMS, PIS, COFINS, IBS, CBS, CFOP e CSOSN) por área e por item. Compras de antes da primeira captura só entram pelo botão "Lançar no estoque".
              </p>
              <label className="mt-2 inline-flex items-center gap-2 cursor-pointer text-xs font-medium text-[#2C3618] dark:text-[#F4F1E6]">
                <input
                  type="checkbox"
                  checked={autoIntegrateInboundNfe}
                  disabled={busy}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setAutoIntegrateInboundNfe(checked);
                    void handleSaveTaxAreaRules(checked);
                  }}
                  className="h-4 w-4 rounded border-[#3D4C20] accent-[#3D4C20]"
                />
                Integrar automaticamente todas as notas destinadas ao CNPJ do lojista
                {autoSyncRunning && (
                  <span className="text-[11px] text-[#5B673D] dark:text-[#A9C27B]">
                    (Sincronizando...)
                  </span>
                )}
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setShowAreaRulesEditor((prev) => !prev)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FAF6EC] dark:bg-[#161A12] px-3 py-2 text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] cursor-pointer whitespace-nowrap"
              >
                <SlidersHorizontal className="h-3.5 w-3.5 text-[#3D4C20] dark:text-[#A9C27B]" />
                Alíquotas por Área
              </button>
              <input
                type="text"
                value={inboundLastNsu}
                onChange={(e) => setInboundLastNsu(e.target.value)}
                placeholder="NSU (opcional)"
                title="Em branco, a busca continua de onde parou."
                className="w-32 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs font-mono text-[#2C3618] dark:text-[#F4F1E6]"
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleAutoIntegrateNow()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#2F3B18] disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${busy || autoSyncRunning ? 'animate-spin' : ''}`} />
                Integrar CNPJ Agora
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleSearchInbound}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] px-3 py-2 text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] cursor-pointer whitespace-nowrap"
              >
                <Download className="h-3.5 w-3.5" />
                Apenas Consultar
              </button>
            </div>
          </div>

          {/* Tabela editável de Alíquotas por Área */}
          {showAreaRulesEditor && (
            <div className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FAF6EC] dark:bg-[#161A12] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wide text-[#2C3618] dark:text-[#F4F1E6]">
                    Tabela de Alíquotas por Área (Aplicada na Integração Automática)
                  </h3>
                  <p className="text-[11px] text-[#5B673D] dark:text-[#A7B293]">
                    Defina alíquotas padrão por segmento. Operações interestaduais ajustam CFOP e ICMS automaticamente. No regime regular, IBS e CBS seguem a alíquota oficial do ano em 2026 e 2027, mesmo que a tabela tenha outro valor.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSaveTaxAreaRules()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#2F3B18] disabled:opacity-50 cursor-pointer"
                >
                  <Save className="h-3.5 w-3.5" />
                  Salvar Alíquotas por Área
                </button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#DFD6BE] dark:border-[#323A27] text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                    <tr>
                      <th className="py-2 pr-2">Área / Segmento</th>
                      <th className="py-2 px-1.5">ICMS %</th>
                      <th className="py-2 px-1.5">PIS %</th>
                      <th className="py-2 px-1.5">COFINS %</th>
                      <th className="py-2 px-1.5">IBS %</th>
                      <th className="py-2 px-1.5">CBS %</th>
                      <th className="py-2 px-1.5">CFOP Int.</th>
                      <th className="py-2 px-1.5">CFOP Inter.</th>
                      <th className="py-2 px-1.5">CSOSN</th>
                      <th className="py-2 pl-1.5 text-center">Monof.</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#DFD6BE]/70 dark:divide-[#323A27]">
                    {taxAreaRules.map((rule, rIdx) => (
                      <tr key={rule.area}>
                        <td className="py-2 pr-2 font-medium text-[#2C3618] dark:text-[#F4F1E6] whitespace-nowrap">
                          {rule.label}
                        </td>
                        {(['icmsPercent', 'pisPercent', 'cofinsPercent', 'ibsPercent', 'cbsPercent'] as const).map(
                          (field) => (
                            <td key={field} className="py-1.5 px-1">
                              <input
                                type="number"
                                step="0.01"
                                min={0}
                                max={100}
                                disabled={
                                  rule.monofasicoPisCofins &&
                                  (field === 'pisPercent' || field === 'cofinsPercent')
                                }
                                value={rule[field]}
                                onChange={(e) => {
                                  const val = Number(e.target.value);
                                  setTaxAreaRules((prev) =>
                                    prev.map((item, idx) =>
                                      idx === rIdx ? { ...item, [field]: val } : item,
                                    ),
                                  );
                                }}
                                className="w-16 rounded border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-1.5 py-1 font-mono text-[11px] tabular-nums text-[#2C3618] dark:text-[#F4F1E6] disabled:opacity-50"
                              />
                            </td>
                          ),
                        )}
                        <td className="py-1.5 px-1">
                          <input
                            type="text"
                            maxLength={4}
                            value={rule.cfopEntradaInterna}
                            onChange={(e) =>
                              setTaxAreaRules((prev) =>
                                prev.map((item, idx) =>
                                  idx === rIdx ? { ...item, cfopEntradaInterna: e.target.value } : item,
                                ),
                              )
                            }
                            className="w-14 rounded border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-1.5 py-1 font-mono text-[11px] text-[#2C3618] dark:text-[#F4F1E6]"
                          />
                        </td>
                        <td className="py-1.5 px-1">
                          <input
                            type="text"
                            maxLength={4}
                            value={rule.cfopEntradaInterestadual}
                            onChange={(e) =>
                              setTaxAreaRules((prev) =>
                                prev.map((item, idx) =>
                                  idx === rIdx
                                    ? { ...item, cfopEntradaInterestadual: e.target.value }
                                    : item,
                                ),
                              )
                            }
                            className="w-14 rounded border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-1.5 py-1 font-mono text-[11px] text-[#2C3618] dark:text-[#F4F1E6]"
                          />
                        </td>
                        <td className="py-1.5 px-1">
                          <input
                            type="text"
                            maxLength={4}
                            value={rule.csosnPadrao}
                            onChange={(e) =>
                              setTaxAreaRules((prev) =>
                                prev.map((item, idx) =>
                                  idx === rIdx ? { ...item, csosnPadrao: e.target.value } : item,
                                ),
                              )
                            }
                            className="w-12 rounded border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-1.5 py-1 font-mono text-[11px] text-[#2C3618] dark:text-[#F4F1E6]"
                          />
                        </td>
                        <td className="py-1.5 pl-1.5 text-center">
                          <input
                            type="checkbox"
                            checked={rule.monofasicoPisCofins}
                            onChange={(e) => {
                              const mono = e.target.checked;
                              setTaxAreaRules((prev) =>
                                prev.map((item, idx) =>
                                  idx === rIdx
                                    ? {
                                        ...item,
                                        monofasicoPisCofins: mono,
                                        pisPercent: mono ? 0 : item.pisPercent || 1.65,
                                        cofinsPercent: mono ? 0 : item.cofinsPercent || 7.6,
                                      }
                                    : item,
                                ),
                              );
                            }}
                            className="h-3.5 w-3.5 accent-[#3D4C20]"
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {inboundNotes.length === 0 ? (
            <p className="py-8 text-center text-xs text-[#5B673D] dark:text-[#A7B293]">
              Clique em &ldquo;Integrar CNPJ Agora&rdquo; para sincronizar e integrar automaticamente todas as NF-e destinadas ao CNPJ desta unidade.
              Se o provedor não oferecer essa busca, importe o XML do fornecedor em Estoque.
            </p>
          ) : (
            <div className="space-y-3">
              {inboundNotes.map((note) => {
                const isEditingItems = editingNoteKey === note.accessKey;
                return (
                  <div
                    key={note.id}
                    className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FCF9F0] dark:bg-[#161A12] p-3.5 space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                            {note.issuerName}
                          </span>
                          <span className="font-mono text-[11px] text-[#5B673D] dark:text-[#A7B293]">
                            {note.issuerCnpjMasked}
                          </span>
                          <span className="rounded bg-[#E6EED4] dark:bg-[#232D19] px-2 py-0.5 text-[10px] font-semibold text-[#2C3618] dark:text-[#CBE09A]">
                            {MANIFEST_LABELS[note.manifestStatus]}
                          </span>
                          {note.importedToStock && (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#3D4C20] dark:text-[#A9C27B]">
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              Integrada ao estoque ({note.integratedItemsCount ?? note.taxAdjustments?.length ?? 0} item(ns))
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                          NF-e #{note.number} Série {note.serie} · {formatDateBR(note.issuedAt)} ·{' '}
                          <span className="font-semibold text-[#2C3618] dark:text-[#F4F1E6] tabular-nums">{formatBRL(note.totalBrl)}</span>
                        </p>
                        <p className="font-mono text-[10px] text-[#5B673D] dark:text-[#98A485] break-all">
                          Chave: {note.accessKey} · NSU {note.nsu}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {note.taxAdjustments && note.taxAdjustments.length > 0 && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => openNoteItemTaxEditor(note)}
                            className="inline-flex items-center gap-1 rounded-md border border-[#3D4C20]/40 px-2.5 py-1.5 text-[11px] font-semibold text-[#3D4C20] dark:text-[#A9C27B] hover:bg-[#E6EED4] dark:hover:bg-[#232D19] cursor-pointer"
                          >
                            <SlidersHorizontal className="h-3 w-3" />
                            {isEditingItems ? 'Fechar ajuste' : 'Ajustar alíquotas por item'}
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleManifestInbound(note, 'ciencia')}
                          className="rounded-md border border-[#DFD6BE] dark:border-[#323A27] px-2.5 py-1.5 text-[11px] font-semibold text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] cursor-pointer"
                        >
                          Manifestar Ciência
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleManifestInbound(note, 'confirmacao')}
                          className="rounded-md border border-emerald-400 dark:border-emerald-700 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-800 dark:text-emerald-200 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 cursor-pointer"
                        >
                          Confirmar Operação
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handlePreviewXmlForStock(note)}
                          className="inline-flex items-center gap-1 rounded-md bg-[#3D4C20] px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#2E3A17] cursor-pointer"
                        >
                          <FileCode2 className="h-3 w-3" /> Ver XML
                        </button>
                        {note.xmlAvailable && !note.importedToStock && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleIntegrateNote(note)}
                            className="rounded-md border border-[#3D4C20]/40 px-2.5 py-1.5 text-[11px] font-semibold text-[#3D4C20] dark:text-[#A9C27B] hover:bg-[#E6EED4] dark:hover:bg-[#232D19] cursor-pointer"
                          >
                            Lançar no estoque
                          </button>
                        )}
                        {note.xmlAvailable && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setReturnNoteId(note.accessKey)}
                            className="inline-flex items-center gap-1 rounded-md border border-[#DFD6BE] dark:border-[#323A27] px-2.5 py-1.5 text-[11px] font-semibold text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] cursor-pointer"
                          >
                            <Undo2 className="h-3 w-3" /> Devolver ao fornecedor
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Resumo / Editor de Alíquotas aplicadas por item e área */}
                    {note.taxAdjustments && note.taxAdjustments.length > 0 && (
                      <div className="border-t border-[#DFD6BE]/80 dark:border-[#323A27] pt-2.5 space-y-2">
                        <div className="overflow-x-auto">
                          <table className="w-full text-left text-[11px]">
                            <thead className="text-[#5B673D] dark:text-[#A7B293]">
                              <tr>
                                <th className="py-1 pr-2">Item / NCM</th>
                                <th className="py-1 px-1.5">Área Fiscal</th>
                                <th className="py-1 px-1.5">CFOP / CSOSN</th>
                                <th className="py-1 px-1.5 text-right">ICMS</th>
                                <th className="py-1 px-1.5 text-right">PIS / COFINS</th>
                                <th className="py-1 px-1.5 text-right">IBS / CBS</th>
                                <th className="py-1 pl-2">Regra aplicada</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-[#DFD6BE]/50 dark:divide-[#323A27]">
                              {note.taxAdjustments.map((adj, itemIdx) => {
                                const draft = itemTaxDrafts[itemIdx];
                                return (
                                  <tr key={`${note.id}_adj_${itemIdx}`}>
                                    <td className="py-1.5 pr-2">
                                      <p className="font-medium text-[#2C3618] dark:text-[#F4F1E6]">
                                        {adj.productName}
                                      </p>
                                      <p className="font-mono text-[10px] text-[#5B673D] dark:text-[#98A485]">
                                        NCM {adj.ncm || '—'} · {adj.emitterUf}→{adj.storeUf}
                                      </p>
                                    </td>
                                    <td className="py-1.5 px-1.5">
                                      {isEditingItems && draft ? (
                                        <select
                                          value={draft.taxArea || adj.taxArea}
                                          onChange={(e) => {
                                            const nextArea = e.target.value as TaxAreaKey;
                                            const areaRule = taxAreaRules.find((r) => r.area === nextArea);
                                            setItemTaxDrafts((prev) => ({
                                              ...prev,
                                              [itemIdx]: {
                                                ...prev[itemIdx],
                                                taxArea: nextArea,
                                                ...(areaRule
                                                  ? {
                                                      icmsPercent: areaRule.icmsPercent,
                                                      pisPercent: areaRule.monofasicoPisCofins ? 0 : areaRule.pisPercent,
                                                      cofinsPercent: areaRule.monofasicoPisCofins ? 0 : areaRule.cofinsPercent,
                                                      ibsPercent: areaRule.ibsPercent,
                                                      cbsPercent: areaRule.cbsPercent,
                                                      cfop: adj.interstate
                                                        ? areaRule.cfopEntradaInterestadual
                                                        : areaRule.cfopEntradaInterna,
                                                      csosn: areaRule.csosnPadrao,
                                                      monofasicoPisCofins: areaRule.monofasicoPisCofins,
                                                    }
                                                  : {}),
                                              },
                                            }));
                                          }}
                                          className="rounded border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-1.5 py-1 text-[11px] text-[#2C3618] dark:text-[#F4F1E6]"
                                        >
                                          {TAX_AREA_KEYS.map((k) => (
                                            <option key={k} value={k}>
                                              {TAX_AREA_LABELS[k]}
                                            </option>
                                          ))}
                                        </select>
                                      ) : (
                                        <span className="font-medium text-[#2C3618] dark:text-[#F4F1E6]">
                                          {adj.taxAreaLabel}
                                        </span>
                                      )}
                                    </td>
                                    <td className="py-1.5 px-1.5 font-mono tabular-nums text-[#2C3618] dark:text-[#F4F1E6]">
                                      {isEditingItems && draft ? (
                                        <div className="flex items-center gap-1">
                                          <input
                                            type="text"
                                            maxLength={4}
                                            value={draft.cfop ?? adj.cfop}
                                            onChange={(e) =>
                                              setItemTaxDrafts((prev) => ({
                                                ...prev,
                                                [itemIdx]: { ...prev[itemIdx], cfop: e.target.value },
                                              }))
                                            }
                                            className="w-12 rounded border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-1 py-0.5 text-[11px]"
                                          />
                                          <input
                                            type="text"
                                            maxLength={4}
                                            value={draft.csosn ?? adj.csosn}
                                            onChange={(e) =>
                                              setItemTaxDrafts((prev) => ({
                                                ...prev,
                                                [itemIdx]: { ...prev[itemIdx], csosn: e.target.value },
                                              }))
                                            }
                                            className="w-10 rounded border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-1 py-0.5 text-[11px]"
                                          />
                                        </div>
                                      ) : (
                                        `${adj.cfop} / ${adj.csosn}`
                                      )}
                                    </td>
                                    <td className="py-1.5 px-1.5 text-right font-mono tabular-nums text-[#2C3618] dark:text-[#F4F1E6]">
                                      {isEditingItems && draft ? (
                                        <input
                                          type="number"
                                          step="0.01"
                                          min={0}
                                          max={100}
                                          value={draft.icmsPercent ?? adj.icmsPercent}
                                          onChange={(e) =>
                                            setItemTaxDrafts((prev) => ({
                                              ...prev,
                                              [itemIdx]: {
                                                ...prev[itemIdx],
                                                icmsPercent: Number(e.target.value),
                                              },
                                            }))
                                          }
                                          className="w-14 rounded border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-1 py-0.5 text-right text-[11px]"
                                        />
                                      ) : (
                                        `${adj.icmsPercent}%`
                                      )}
                                    </td>
                                    <td className="py-1.5 px-1.5 text-right font-mono tabular-nums text-[#2C3618] dark:text-[#F4F1E6]">
                                      {isEditingItems && draft ? (
                                        <div className="inline-flex items-center gap-1">
                                          <input
                                            type="number"
                                            step="0.01"
                                            min={0}
                                            max={100}
                                            value={draft.pisPercent ?? adj.pisPercent}
                                            onChange={(e) =>
                                              setItemTaxDrafts((prev) => ({
                                                ...prev,
                                                [itemIdx]: {
                                                  ...prev[itemIdx],
                                                  pisPercent: Number(e.target.value),
                                                  monofasicoPisCofins: false,
                                                },
                                              }))
                                            }
                                            className="w-12 rounded border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-1 py-0.5 text-right text-[11px]"
                                          />
                                          <input
                                            type="number"
                                            step="0.01"
                                            min={0}
                                            max={100}
                                            value={draft.cofinsPercent ?? adj.cofinsPercent}
                                            onChange={(e) =>
                                              setItemTaxDrafts((prev) => ({
                                                ...prev,
                                                [itemIdx]: {
                                                  ...prev[itemIdx],
                                                  cofinsPercent: Number(e.target.value),
                                                  monofasicoPisCofins: false,
                                                },
                                              }))
                                            }
                                            className="w-12 rounded border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-1 py-0.5 text-right text-[11px]"
                                          />
                                        </div>
                                      ) : adj.monofasicoPisCofins ? (
                                        '0% (Monof.)'
                                      ) : (
                                        `${adj.pisPercent}% / ${adj.cofinsPercent}%`
                                      )}
                                    </td>
                                    <td className="py-1.5 px-1.5 text-right font-mono tabular-nums text-[#4E5C2E] dark:text-[#B4BEA3]">
                                      {adj.ibsPercent}% / {adj.cbsPercent}%
                                    </td>
                                    <td className="py-1.5 pl-2 text-[#5B673D] dark:text-[#A7B293]">
                                      {adj.adjustmentNote}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                        {isEditingItems && (
                          <div className="flex justify-end gap-2 pt-1">
                            <button
                              type="button"
                              onClick={() => {
                                setEditingNoteKey(null);
                                setItemTaxDrafts({});
                              }}
                              className="rounded-md border border-[#DFD6BE] dark:border-[#323A27] px-3 py-1.5 text-[11px] font-medium text-[#4E5C2E] dark:text-[#B4BEA3] cursor-pointer"
                            >
                              Cancelar
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleApplyItemTaxOverrides(note)}
                              className="inline-flex items-center gap-1 rounded-md bg-[#3D4C20] px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-[#2F3B18] disabled:opacity-50 cursor-pointer"
                            >
                              <Save className="h-3 w-3" />
                              Aplicar alíquotas ajustadas aos itens
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {parsedImportPreview && (
            <div className="rounded-xl border-2 border-[#3D4C20] bg-[#F7F3E7] dark:bg-[#181E13] p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                  Prévia XML pronto para entrada no estoque — NF-e #{parsedImportPreview.parsed.nfeNumber} ({parsedImportPreview.parsed.supplierName})
                </h3>
                <button type="button" onClick={() => setParsedImportPreview(null)} className="cursor-pointer">
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="space-y-1.5">
                {parsedImportPreview.parsed.items.map((item, idx) => (
                  <div
                    key={`${item.name}_${idx}`}
                    className="flex flex-wrap items-center justify-between rounded-lg bg-[#FFFDF7] dark:bg-[#1D2218] px-3 py-2 text-xs"
                  >
                    <span className="font-medium text-[#2C3618] dark:text-[#F4F1E6]">
                      {item.name} (NCM {item.ncm || '—'})
                    </span>
                    <span className="font-mono text-[#4E5C2E] dark:text-[#B4BEA3]">
                      {item.quantity} {item.unit} × {formatBRL(item.unitCost)}
                    </span>
                  </div>
                ))}
              </div>
              <p className="text-[11px] text-[#5B673D] dark:text-[#A7B293]">
                XML validado pelo parser oficial. Baixe ou copie o XML para concluir o vínculo de lotes FEFO na tela de Estoque.
              </p>
            </div>
          )}
        </div>
      )}

      {/* ABA 3: PROVEDOR (NOTAAS / NNOTAS), CREDENCIAMENTO & CERTIFICADO A1 */}
      {tab === 'onboard' && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
          <form
            onSubmit={handleSaveConfig}
            className="rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5 space-y-4"
          >
            <h2 className="text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
              Provedor Fiscal & Credenciais
            </h2>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">Provedor Ativo</label>
                <select
                  value={provider}
                  onChange={(e) => setProvider(e.target.value as FiscalProviderKey)}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6]"
                >
                  <option value="notaas">Notaas (NFC-e / NF-e / DistDF-e)</option>
                  <option value="nnotas">NNotas (não homologado)</option>
                </select>
                {provider === 'nnotas' && (
                  <p role="alert" className="mt-1 text-[11px] text-amber-800 dark:text-amber-200">
                    O contrato da NNotas não foi confirmado em documentação oficial. Não use em produção antes de emitir e
                    cancelar uma nota em homologação.
                  </p>
                )}
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">Ambiente SEFAZ</label>
                <select
                  value={environment}
                  onChange={(e) => setEnvironment(e.target.value as FiscalEnvironment)}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6]"
                >
                  <option value="homologacao">Homologação (Sem valor fiscal)</option>
                  <option value="producao">Produção (SEFAZ Oficial)</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">CNPJ Emitente</label>
                  {serverConfig?.hasCnpj && !replaceCnpj && (
                    <button
                      type="button"
                      onClick={() => setReplaceCnpj(true)}
                      className="text-[11px] font-semibold text-[#3D4C20] dark:text-[#A9C27B] underline cursor-pointer"
                    >
                      Substituir CNPJ
                    </button>
                  )}
                </div>
                {serverConfig?.hasCnpj && !replaceCnpj ? (
                  <div className="mt-1 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#F5F0E3] dark:bg-[#161A12] px-3 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]">
                    {serverConfig.cnpjMasked}
                  </div>
                ) : (
                  <input
                    type="text"
                    value={cnpjInput}
                    onChange={(e) => setCnpjInput(e.target.value)}
                    placeholder="00.000.000/0001-00"
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                  />
                )}
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">Inscrição Estadual (IE)</label>
                <input
                  type="text"
                  value={stateRegistration}
                  onChange={(e) => setStateRegistration(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="col-span-2">
                <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">Razão Social</label>
                <input
                  type="text"
                  value={razaoSocial}
                  onChange={(e) => setRazaoSocial(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">UF</label>
                <input
                  type="text"
                  maxLength={2}
                  value={uf}
                  onChange={(e) => setUf(e.target.value.toUpperCase())}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 font-mono text-xs uppercase text-[#2C3618] dark:text-[#F4F1E6]"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div>
                <label className="block text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">Série NFC-e</label>
                <input
                  type="text"
                  value={nfceSerie}
                  onChange={(e) => setNfceSerie(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-1.5 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">Próx. NFC-e</label>
                <input
                  type="number"
                  min={1}
                  value={nfceNextNumber}
                  onChange={(e) => setNfceNextNumber(Number(e.target.value))}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-1.5 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">Série NF-e</label>
                <input
                  type="text"
                  value={nfeSerie}
                  onChange={(e) => setNfeSerie(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-1.5 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">Próx. NF-e</label>
                <input
                  type="number"
                  min={1}
                  value={nfeNextNumber}
                  onChange={(e) => setNfeNextNumber(Number(e.target.value))}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-1.5 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">Regime (CRT)</label>
                <select
                  value={taxRegime}
                  onChange={(e) => setTaxRegime(e.target.value as TaxRegime)}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                >
                  <option value="simples_nacional">CRT 1 — Simples Nacional</option>
                  <option value="regime_regular">CRT 3 — Regime Normal (Lucro Real/Presumido)</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">CSC ID Token (NFC-e)</label>
                <input
                  type="text"
                  value={cscId}
                  onChange={(e) => setCscId(e.target.value)}
                  placeholder="000001"
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                />
              </div>
            </div>

            {/* Credenciais sigilosas mascaradas */}
            <div className="space-y-3 border-t border-[#DFD6BE] dark:border-[#323A27] pt-3">
              <p className="flex items-center gap-1.5 text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                <KeyRound className="h-3.5 w-3.5 text-[#3D4C20] dark:text-[#A9C27B]" />
                Credenciais Protegidas (Cofre AES-256-GCM)
              </p>

              <div>
                <div className="flex items-center justify-between">
                  <label className="text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                    API Key ({provider.toUpperCase()})
                  </label>
                  {serverConfig?.hasApiKey && !replaceApiKey && (
                    <button
                      type="button"
                      onClick={() => setReplaceApiKey(true)}
                      className="text-[11px] font-semibold text-[#3D4C20] dark:text-[#A9C27B] underline cursor-pointer"
                    >
                      Substituir credencial
                    </button>
                  )}
                </div>
                {serverConfig?.hasApiKey && !replaceApiKey ? (
                  <div className="mt-1 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#F5F0E3] dark:bg-[#161A12] px-3 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]">
                    Configurado ({serverConfig.apiKeyMasked})
                  </div>
                ) : (
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder={`Informe a API Key da ${provider.toUpperCase()} (vazio usa env do servidor)`}
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                  />
                )}
              </div>

              {provider === 'nnotas' && (
                <div>
                  <div className="flex items-center justify-between">
                    <label className="text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">API Secret (NNotas — opcional)</label>
                    {serverConfig?.hasApiSecret && !replaceApiSecret && (
                      <button
                        type="button"
                        onClick={() => setReplaceApiSecret(true)}
                        className="text-[11px] font-semibold text-[#3D4C20] dark:text-[#A9C27B] underline cursor-pointer"
                      >
                        Substituir credencial
                      </button>
                    )}
                  </div>
                  {serverConfig?.hasApiSecret && !replaceApiSecret ? (
                    <div className="mt-1 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#F5F0E3] dark:bg-[#161A12] px-3 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]">
                      Configurado ({serverConfig.apiSecretMasked})
                    </div>
                  ) : (
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={apiSecret}
                      onChange={(e) => setApiSecret(e.target.value)}
                      placeholder="API Secret NNotas"
                      className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                    />
                  )}
                </div>
              )}

              <div>
                <div className="flex items-center justify-between">
                  <label className="text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">Código CSC (Token NFC-e)</label>
                  {serverConfig?.hasCscToken && !replaceCsc && (
                    <button
                      type="button"
                      onClick={() => setReplaceCsc(true)}
                      className="text-[11px] font-semibold text-[#3D4C20] dark:text-[#A9C27B] underline cursor-pointer"
                    >
                      Substituir credencial
                    </button>
                  )}
                </div>
                {serverConfig?.hasCscToken && !replaceCsc ? (
                  <div className="mt-1 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#F5F0E3] dark:bg-[#161A12] px-3 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]">
                    Configurado ({serverConfig.cscTokenMasked})
                  </div>
                ) : (
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={cscToken}
                    onChange={(e) => setCscToken(e.target.value)}
                    placeholder="Código alfanumérico CSC da SEFAZ"
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                  />
                )}
              </div>
            </div>

            <div className="flex flex-wrap gap-2 pt-2">
              <button
                type="submit"
                disabled={busy}
                className="rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-semibold text-white hover:bg-[#2F3B18] cursor-pointer"
              >
                Salvar Configuração Fiscal
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleSyncCompany}
                className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] px-3.5 py-2 text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] cursor-pointer"
              >
                Sincronizar Empresa na {provider.toUpperCase()}
              </button>
            </div>
          </form>

          {/* Certificado Digital A1 (.pfx) */}
          <div className="rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5 space-y-4">
            <h2 className="text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
              Certificado Digital A1 (.pfx)
            </h2>
            <p className="text-xs text-[#5B673D] dark:text-[#A7B293]">
              O arquivo .pfx e a senha são transmitidos via TLS, enviados ao provedor ativo ({provider.toUpperCase()}) e criptografados no cofre privado do servidor. Apenas metadados públicos ficam visíveis.
            </p>

            {serverConfig?.certificate.installed && (
              <div className="rounded-xl border border-emerald-300 dark:border-emerald-800 bg-emerald-50/70 dark:bg-emerald-950/30 p-3.5 text-xs space-y-1">
                <p className="font-semibold text-emerald-900 dark:text-emerald-200">
                  Certificado A1 ativo ({serverConfig.certificate.status})
                </p>
                <p className="text-emerald-800 dark:text-emerald-300">
                  Titular: {serverConfig.certificate.subject || 'Empresa Emitente'}
                </p>
                <p className="font-mono text-[11px] text-emerald-800 dark:text-emerald-300">
                  Validade: {serverConfig.certificate.validUntil || '—'} · SHA-1: {serverConfig.certificate.thumbprint ? `${serverConfig.certificate.thumbprint.slice(0, 14)}...` : '—'}
                </p>
              </div>
            )}

            <div className="space-y-3">
              <label className="flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed border-[#DFD6BE] dark:border-[#323A27] p-5 text-center hover:bg-[#F7F3E7] dark:hover:bg-[#161A12]">
                <Upload className="h-5 w-5 text-[#3D4C20] dark:text-[#A9C27B]" />
                <span className="mt-1.5 text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                  {pfxFilename || 'Selecionar arquivo Certificado A1 (.pfx ou .p12)'}
                </span>
                <input type="file" accept=".pfx,.p12" onChange={handlePfxFileChange} className="hidden" />
              </label>

              <div>
                <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">Senha do Certificado A1</label>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={pfxPassword}
                  onChange={(e) => setPfxPassword(e.target.value)}
                  placeholder="Digite a senha do arquivo .pfx"
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">Titular (opcional)</label>
                  <input
                    type="text"
                    value={a1Subject}
                    onChange={(e) => setA1Subject(e.target.value)}
                    placeholder="CN=MINHA LOJA LTDA"
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">Validade</label>
                  <input
                    type="date"
                    value={a1ExpiresAt}
                    onChange={(e) => setA1ExpiresAt(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                  />
                </div>
              </div>

              <button
                type="button"
                disabled={busy || !pfxBase64 || !pfxPassword}
                onClick={handleUploadCertificate}
                className="w-full rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-semibold text-white hover:bg-[#2F3B18] disabled:opacity-50 cursor-pointer"
              >
                Enviar & Criptografar Certificado A1
              </button>
            </div>

            {serverConfig?.webhookUrl && (
              <div className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#F7F3E7] dark:bg-[#161A12] p-3 text-[11px]">
                <p className="font-semibold text-[#2C3618] dark:text-[#F4F1E6]">URL de Webhook Fiscal ({provider.toUpperCase()})</p>
                <p className="mt-1 font-mono break-all text-[#5B673D] dark:text-[#A7B293]">{serverConfig.webhookUrl}</p>
              </div>
            )}
          </div>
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
                Emissão Avulsa ({provider.toUpperCase()})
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
              <div className="grid grid-cols-6 gap-2">
                <input
                  type="text"
                  value={emitCustomerIe}
                  onChange={(e) => setEmitCustomerIe(e.target.value)}
                  placeholder="Inscrição estadual (se contribuinte)"
                  aria-label="Inscrição estadual do destinatário"
                  className="col-span-4 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                />
                <input
                  type="text"
                  inputMode="numeric"
                  value={emitAddress.cep}
                  onChange={(e) => setEmitAddress({ ...emitAddress, cep: e.target.value })}
                  onBlur={handleEmitCepLookup}
                  placeholder="CEP"
                  aria-label="CEP do destinatário"
                  className="col-span-2 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                />
                {(
                  [
                    ['logradouro', 'Logradouro', 'col-span-4'],
                    ['numero', 'Número', 'col-span-2'],
                    ['bairro', 'Bairro', 'col-span-3'],
                    ['cidade', 'Cidade', 'col-span-3'],
                    ['uf', 'UF', 'col-span-2'],
                    ['codigoMunicipio', 'Código IBGE do município', 'col-span-4'],
                  ] as const
                ).map(([field, label, span]) => (
                  <input
                    key={field}
                    type="text"
                    value={emitAddress[field]}
                    onChange={(e) =>
                      setEmitAddress({
                        ...emitAddress,
                        [field]: field === 'uf' ? e.target.value.toUpperCase().slice(0, 2) : e.target.value,
                      })
                    }
                    placeholder={label}
                    aria-label={`${label} do destinatário`}
                    className={`${span} rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]`}
                  />
                ))}
              </div>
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
