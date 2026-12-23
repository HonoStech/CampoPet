import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Ban,
  CheckCircle2,
  Download,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Inbox,
  KeyRound,
  Lock,
  Plus,
  Printer,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Upload,
  X,
} from 'lucide-react';
import {
  ApiEntitlementError,
  cancelStoreFiscalDocViaServer,
  downloadFiscalArtifactBlob,
  emitStoreFiscalDocViaServer,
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
  uploadFiscalCertificateViaServer,
} from '../lib/apiClient.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { maskCnpj, maskDocument } from '../lib/masking.ts';
import { parseNfeSupplierXml, type ParsedNfeDocument } from '../lib/nfeXmlParser.ts';
import { formatBRL, formatDateBR } from '../lib/utils.ts';
import type {
  FiscalDocument,
  FiscalDocumentStatus,
  FiscalEnvironment,
  FiscalProviderKey,
  InboundDfeDocument,
  SanitizedFiscalConfigDTO,
  StoreMainSettings,
  StoreTenant,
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
  const [uf, setUf] = useState('SP');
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
  const [a1ExpiresAt, setA1ExpiresAt] = useState('2027-06-30');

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
  const [emitItemName, setEmitItemName] = useState('Ração Premium Cães Adultos 15kg');
  const [emitItemNcm, setEmitItemNcm] = useState('23091000');
  const [emitItemQty, setEmitItemQty] = useState(1);
  const [emitItemPrice, setEmitItemPrice] = useState(169.9);
  const [emitPaymentMethod, setEmitPaymentMethod] = useState('pix');

  // Modais de Cancelamento e CC-e
  const [cancelTarget, setCancelTarget] = useState<FiscalDocument | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [cceTarget, setCceTarget] = useState<FiscalDocument | null>(null);
  const [cceText, setCceText] = useState('');

  // Inutilização
  const [inutModel, setInutModel] = useState<'65' | '55'>('65');
  const [inutSerie, setInutSerie] = useState('001');
  const [inutStart, setInutStart] = useState(1);
  const [inutEnd, setInutEnd] = useState(1);
  const [inutReason, setInutReason] = useState('Salto de numeração por falha de contingência no caixa.');

  // Notas de Entrada (DistDF-e)
  const [inboundNotes, setInboundNotes] = useState<InboundDfeDocument[]>([]);
  const [inboundLastNsu, setInboundLastNsu] = useState('0');
  const [parsedImportPreview, setParsedImportPreview] = useState<{
    note: InboundDfeDocument;
    parsed: ParsedNfeDocument;
  } | null>(null);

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
      setUf(cfg.uf || 'SP');
      setTaxRegime(cfg.taxRegime);
      setNfceSerie(cfg.nfceSerie || '001');
      setNfceNextNumber(cfg.nfceNextNumber || 1);
      setNfeSerie(cfg.nfeSerie || '001');
      setNfeNextNumber(cfg.nfeNextNumber || 1);
      setCscId(cfg.cscId || '');
      setA1Subject(cfg.certificate.subject || '');
      if (cfg.certificate.validUntil) setA1ExpiresAt(cfg.certificate.validUntil);
    } catch {
      // Silencioso no primeiro carregamento caso offline/sem permissão
    }
  }, [hasFiscalFeature, storeId, currentStore?.name]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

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
        `Certificado A1 instalado com sucesso! Impressão SHA-1: ${res.certificate.thumbprint.slice(0, 12)}... · Validade: ${res.certificate.validUntil}`,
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

  const handleEmitManual = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const totalBrl = Math.round(emitItemQty * emitItemPrice * 100) / 100;
      const res = await emitStoreFiscalDocViaServer(storeId, emitModel, {
        customerName: emitCustomerName || 'CONSUMIDOR FINAL',
        customerDocument: emitCustomerDoc,
        paymentMethod: emitPaymentMethod,
        totalBrl,
        items: [
          {
            name: emitItemName,
            ncm: emitItemNcm,
            cfop: '5102',
            unit: 'UN',
            qty: emitItemQty,
            unitPrice: emitItemPrice,
          },
        ],
      });
      setShowEmitModal(false);
      setFeedback(
        `${res.document.model === '65' ? 'NFC-e' : 'NF-e'} #${res.document.number} emitida via ${res.document.provider.toUpperCase()} · Status: ${res.document.status}`,
      );
      await handleSearchDocuments(false);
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
      await handleSearchDocuments(false);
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
      await handleSearchDocuments(false);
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
      await handleSearchDocuments(false);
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
      const res = await searchInboundDfeViaServer(storeId, inboundLastNsu);
      setInboundNotes(res.documents);
      setInboundLastNsu(res.lastNsu);
      setFeedback(`${res.documents.length} nota(s) destinada(s) encontrada(s) via ${res.provider.toUpperCase()} (NSU ${res.lastNsu}).`);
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
        prev.map((n) => (n.accessKey === note.accessKey ? { ...n, manifestStatus: res.status } : n)),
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
            <button
              type="button"
              disabled={busy}
              onClick={handleTestConnection}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] px-3 py-2 text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#F3ECE0] dark:hover:bg-[#252B1E] cursor-pointer"
            >
              <Activity className="h-3.5 w-3.5 text-[#3D4C20] dark:text-[#A9C27B]" />
              Testar Conexão & SEFAZ
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setShowEmitModal(true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#2E3A17] cursor-pointer"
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
              SEFAZ/{sefazCheck.uf} [{sefazCheck.cStat}]: {sefazCheck.message}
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
                          disabled={busy}
                          onClick={() => handleDownloadArtifact(doc, 'pdf')}
                          className="inline-flex items-center gap-1 rounded-md border border-[#DFD6BE] dark:border-[#323A27] px-2 py-1 text-[11px] font-medium text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] cursor-pointer"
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

      {/* ABA 2: NOTAS DE ENTRADA (DistDF-e) */}
      {tab === 'inbound' && (
        <div className="rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                Notas Destinadas ao CNPJ da Loja (DistDF-e)
              </h2>
              <p className="text-xs text-[#5B673D] dark:text-[#A7B293]">
                Consulte NF-e emitidas por fornecedores, manifeste Ciência/Confirmação e importe os itens direto para entrada de estoque.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={inboundLastNsu}
                onChange={(e) => setInboundLastNsu(e.target.value)}
                placeholder="Último NSU"
                className="w-36 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs font-mono text-[#2C3618] dark:text-[#F4F1E6]"
              />
              <button
                type="button"
                disabled={busy}
                onClick={handleSearchInbound}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#2F3B18] cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" />
                Buscar na SEFAZ
              </button>
            </div>
          </div>

          {inboundNotes.length === 0 ? (
            <p className="py-8 text-center text-xs text-[#5B673D] dark:text-[#A7B293]">
              Clique em &ldquo;Buscar na SEFAZ&rdquo; para sincronizar notas fiscais de fornecedores destinadas a esta unidade.
            </p>
          ) : (
            <div className="space-y-2.5">
              {inboundNotes.map((note) => (
                <div
                  key={note.id}
                  className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FCF9F0] dark:bg-[#161A12] p-3.5 flex flex-wrap items-center justify-between gap-3"
                >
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
                    </div>
                    <p className="mt-0.5 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                      NF-e #{note.number} Série {note.serie} · {formatDateBR(note.issuedAt)} ·{' '}
                      <span className="font-semibold text-[#2C3618] dark:text-[#F4F1E6]">{formatBRL(note.totalBrl)}</span>
                    </p>
                    <p className="font-mono text-[10px] text-[#5B673D] dark:text-[#98A485] break-all">
                      Chave: {note.accessKey} · NSU {note.nsu}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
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
                      <FileCode2 className="h-3 w-3" /> Importar XML p/ Estoque
                    </button>
                  </div>
                </div>
              ))}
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
                  <option value="nnotas">NNotas (NFC-e / NF-e / DistDF-e)</option>
                </select>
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
            onSubmit={handleEmitManual}
            className="w-full max-w-md rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5 space-y-3"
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
              placeholder="CPF ou CNPJ (opcional na NFC-e)"
              className="w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            />
            <input
              type="text"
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
                value={emitItemPrice}
                onChange={(e) => setEmitItemPrice(Number(e.target.value))}
                placeholder="Valor"
                className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
              />
            </div>
            <button
              type="submit"
              disabled={busy}
              className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-semibold text-white hover:bg-[#2F3B18] cursor-pointer"
            >
              <Send className="h-3.5 w-3.5" /> Transmitir para SEFAZ
            </button>
          </form>
        </div>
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
