import React, { useMemo, useState } from 'react';
import {
  ArrowLeftRight,
  Building2,
  CheckCircle2,
  KeyRound,
  Lock,
  Plus,
  ShieldAlert,
  TrendingUp,
} from 'lucide-react';
import {
  ApiEntitlementError,
  createProApiKeyViaServer,
  createProBranchStoreViaServer,
  createStockTransferViaServer,
  fetchProTaxAuditViaServer,
  type OrgBillingOverviewResponse,
} from '../lib/apiClient.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { calculateAbcCurve, daysUntil, formatBRL, todayIsoDate } from '../lib/utils.ts';
import type {
  Product,
  ProductBatch,
  ProductVariant,
  StockTransfer,
} from '../types/domain.ts';

interface ProAnalyticsViewProps {
  storeId: string;
  overview: OrgBillingOverviewResponse | null;
  products: Product[];
  variants: ProductVariant[];
  batches: ProductBatch[];
  stockTransfers: StockTransfer[];
  hasProMultiStore: boolean;
  hasTaxAudit: boolean;
  hasAdvancedReports: boolean;
  hasApiWebhooks: boolean;
  onUpgradeClick: () => void;
  onEntitlementError: (err: ApiEntitlementError) => void;
  onSelectStore: (targetStoreId: string) => void;
  onRefresh: () => Promise<void>;
}

export const ProAnalyticsView: React.FC<ProAnalyticsViewProps> = ({
  storeId,
  overview,
  variants,
  batches,
  stockTransfers,
  hasProMultiStore,
  hasTaxAudit,
  hasAdvancedReports,
  hasApiWebhooks,
  onUpgradeClick,
  onEntitlementError,
  onSelectStore,
  onRefresh,
}) => {
  const [branchName, setBranchName] = useState('');
  const [branchCity, setBranchCity] = useState('');
  const [branchCnpj, setBranchCnpj] = useState('');

  const [transferTargetId, setTransferTargetId] = useState('');
  const [transferVariantId, setTransferVariantId] = useState(variants[0]?.id || '');
  const [transferQty, setTransferQty] = useState('2');

  const [auditResult, setAuditResult] = useState<{
    auditedProductsCount: number;
    monofasicoCount: number;
    findings: Array<{
      productId: string;
      productName: string;
      ncm: string;
      cfop: string;
      severity: 'alerta' | 'info';
      finding: string;
      monofasicoEligible: boolean;
    }>;
  } | null>(null);

  const [apiLabel, setApiLabel] = useState('ERP Contábil / Webhook');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [newRawKey, setNewRawKey] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const abcRows = useMemo(() => calculateAbcCurve(variants).slice(0, 12), [variants]);

  const expiryLosses = useMemo(() => {
    const today = todayIsoDate();
    return batches
      .filter((b) => b.quantity > 0 && daysUntil(b.expiresAt, today) < 0)
      .reduce((sum, b) => sum + b.quantity * b.costPrice, 0);
  }, [batches]);

  const stores = overview?.stores || [];
  const otherStores = stores.filter((s) => s.id !== storeId);

  if (!hasProMultiStore && !hasTaxAudit && !hasAdvancedReports) {
    return (
      <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center dark:border-[#323A27] dark:bg-[#1D2218]">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-[#964427]/35 bg-[#F8E9DF] text-[#964427] dark:border-[#964427]/50 dark:bg-[#2F1D17] dark:text-[#F0997B]">
          <Lock className="h-5 w-5" />
        </div>
        <h1 className="mt-4 text-lg font-bold text-[#2C3618] dark:text-[#F4F1E6]">
          Rede Multi-Loja, Auditoria Tributária &amp; Curva ABC (Plano Pro)
        </h1>
        <p className="mx-auto mt-2 max-w-lg text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
          Gerencie múltiplas filiais/CNPJs em visão consolidada, transfira lotes entre unidades, audite NCM/PIS/COFINS monofásico, acompanhe Curva ABC e gere chaves de API/Webhooks no plano{' '}
          <strong>Pro</strong>.
        </p>
        <button
          type="button"
          onClick={onUpgradeClick}
          className="mt-5 inline-flex items-center gap-2 rounded-lg bg-[#3D4C20] px-5 py-2.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
        >
          Fazer upgrade para o Plano Pro
        </button>
      </div>
    );
  }

  const handleCreateBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await createProBranchStoreViaServer({
        sourceStoreId: storeId,
        name: branchName.trim(),
        cityUf: branchCity.trim(),
        cnpj: branchCnpj.trim(),
      });
      setBranchName('');
      setBranchCity('');
      setBranchCnpj('');
      setFeedback(`Filial "${res.store.name}" criada e vinculada à organização.`);
      await onRefresh();
    } catch (err) {
      if (err instanceof ApiEntitlementError) onEntitlementError(err);
      else setErrorMsg(classifyError(err).userMessage);
    } finally {
      setBusy(false);
    }
  };

  const handleTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!transferTargetId || !transferVariantId) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await createStockTransferViaServer({
        sourceStoreId: storeId,
        targetStoreId: transferTargetId,
        variantId: transferVariantId,
        quantity: Math.max(0.1, Number(transferQty) || 1),
      });
      setFeedback('Transferência de estoque e lote entre filiais concluída.');
      await onRefresh();
    } catch (err) {
      if (err instanceof ApiEntitlementError) onEntitlementError(err);
      else setErrorMsg(classifyError(err).userMessage);
    } finally {
      setBusy(false);
    }
  };

  const handleRunTaxAudit = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetchProTaxAuditViaServer(storeId);
      setAuditResult(res);
    } catch (err) {
      if (err instanceof ApiEntitlementError) onEntitlementError(err);
      else setErrorMsg(classifyError(err).userMessage);
    } finally {
      setBusy(false);
    }
  };

  const handleCreateApiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await createProApiKeyViaServer({
        storeId,
        label: apiLabel.trim(),
        webhookUrl: webhookUrl.trim() || undefined,
      });
      setNewRawKey(res.rawSecretOnce);
      setFeedback('Chave de API gerada. Copie o segredo agora (exibido apenas uma vez).');
      await onRefresh();
    } catch (err) {
      if (err instanceof ApiEntitlementError) onEntitlementError(err);
      else setErrorMsg(classifyError(err).userMessage);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 dark:border-[#323A27] dark:bg-[#1D2218]">
        <h1 className="text-lg font-bold text-[#2C3618] dark:text-[#F4F1E6]">
          Gestão Multi-Loja, Auditoria Tributária &amp; Inteligência Pro
        </h1>
        <p className="mt-0.5 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
          Visão consolidada da rede ({stores.length} unidade(s)), transferências inter-filiais, Curva ABC e API/Webhooks.
        </p>
      </div>

      {feedback && (
        <div className="flex items-center gap-2 rounded-xl border border-[#556B2F]/35 bg-[#EBF0DB] px-4 py-2.5 text-xs font-medium text-[#2C3618] dark:border-[#6A8339]/45 dark:bg-[#242C1B] dark:text-[#F4F1E6]">
          <CheckCircle2 className="h-4 w-4 text-[#3D4C20] dark:text-[#A9BD78]" />
          {feedback}
        </div>
      )}

      {errorMsg && (
        <div className="rounded-xl border border-[#964427]/40 bg-[#F8E9DF] px-4 py-2.5 text-xs text-[#964427] dark:border-[#964427]/60 dark:bg-[#2F1D17] dark:text-[#F0997B]">
          {errorMsg}
        </div>
      )}

      {/* Multi-Loja & Transferencia */}
      {hasProMultiStore && (
        <div className="grid gap-5 lg:grid-cols-2">
          <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 space-y-4 dark:border-[#323A27] dark:bg-[#1D2218]">
            <h2 className="flex items-center gap-2 text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
              <Building2 className="h-4 w-4 text-[#3D4C20] dark:text-[#A9BD78]" />
              Unidades / CNPJs da Organização
            </h2>
            <div className="space-y-2">
              {stores.map((st) => (
                <div
                  key={st.id}
                  className="flex items-center justify-between rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs dark:border-[#323A27] dark:bg-[#141710]"
                >
                  <div>
                    <p className="font-bold text-[#2C3618] dark:text-[#F4F1E6]">{st.name}</p>
                    <p className="text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                      {st.cityUf} {st.cnpj ? `· CNPJ ${st.cnpj}` : ''}
                    </p>
                  </div>
                  {st.id === storeId ? (
                    <span className="font-semibold text-[#3D4C20] dark:text-[#A9BD78]">
                      Ativa agora
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onSelectStore(st.id)}
                      className="rounded border border-[#3D4C20] px-2.5 py-1 font-semibold text-[#3D4C20] dark:border-[#A9BD78] dark:text-[#A9BD78] cursor-pointer"
                    >
                      Acessar filial
                    </button>
                  )}
                </div>
              ))}
            </div>

            <form
              onSubmit={handleCreateBranch}
              className="space-y-2.5 border-t border-[#DFD6BE] pt-3 dark:border-[#323A27]"
            >
              <p className="text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                Cadastrar nova filial / CNPJ
              </p>
              <div className="grid gap-2 sm:grid-cols-3">
                <input
                  type="text"
                  required
                  value={branchName}
                  onChange={(e) => setBranchName(e.target.value)}
                  placeholder="Nome da filial"
                  className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-1.5 text-xs dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                />
                <input
                  type="text"
                  required
                  value={branchCity}
                  onChange={(e) => setBranchCity(e.target.value)}
                  placeholder="Cidade / UF"
                  className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-1.5 text-xs dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                />
                <input
                  type="text"
                  value={branchCnpj}
                  onChange={(e) => setBranchCnpj(e.target.value)}
                  placeholder="CNPJ"
                  className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-1.5 text-xs dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                />
              </div>
              <button
                type="submit"
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3.5 py-1.5 text-xs font-semibold text-[#FFFDF7] cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" />
                Adicionar Filial
              </button>
            </form>
          </div>

          <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 space-y-4 dark:border-[#323A27] dark:bg-[#1D2218]">
            <h2 className="flex items-center gap-2 text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
              <ArrowLeftRight className="h-4 w-4 text-[#3D4C20] dark:text-[#A9BD78]" />
              Transferência de Estoque &amp; Lotes entre Unidades
            </h2>

            {otherStores.length === 0 ? (
              <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                Cadastre uma segunda filial ao lado para transferir mercadorias e lotes FEFO entre lojas.
              </p>
            ) : (
              <form onSubmit={handleTransfer} className="space-y-2.5">
                <div className="grid gap-2 sm:grid-cols-3">
                  <select
                    required
                    value={transferTargetId}
                    onChange={(e) => setTransferTargetId(e.target.value)}
                    className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-1.5 text-xs dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                  >
                    <option value="">Filial destino...</option>
                    {otherStores.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                  <select
                    required
                    value={transferVariantId}
                    onChange={(e) => setTransferVariantId(e.target.value)}
                    className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-1.5 text-xs dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                  >
                    {variants.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.productName} ({v.label}) · {v.stockQty}
                      </option>
                    ))}
                  </select>
                  <input
                    type="number"
                    min="0.1"
                    step="0.1"
                    value={transferQty}
                    onChange={(e) => setTransferQty(e.target.value)}
                    className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-1.5 text-xs tabular-nums dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                  />
                </div>
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded-lg bg-[#3D4C20] px-4 py-1.5 text-xs font-semibold text-[#FFFDF7] cursor-pointer"
                >
                  Transferir Estoque (FEFO)
                </button>
              </form>
            )}

            {stockTransfers.length > 0 && (
              <div className="space-y-1.5 border-t border-[#DFD6BE] pt-3 text-xs dark:border-[#323A27]">
                <p className="font-semibold text-[#4E5C2E] dark:text-[#B4BEA3]">
                  Últimas transferências:
                </p>
                {stockTransfers.slice(0, 5).map((t) => (
                  <p key={t.id} className="text-[#2C3618] dark:text-[#F4F1E6]">
                    {t.quantity}x {t.productName} · {t.sourceStoreName} → {t.targetStoreName}
                  </p>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Auditoria Tributaria NCM / Monofasico */}
      {hasTaxAudit && (
        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 space-y-3 dark:border-[#323A27] dark:bg-[#1D2218]">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="flex items-center gap-2 text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                <ShieldAlert className="h-4 w-4 text-[#964427] dark:text-[#F0997B]" />
                Auditoria Tributária (NCM, CEST, CFOP &amp; PIS/COFINS Monofásico)
              </h2>
              <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                Identifica produtos veterinários e rações elegíveis à redução de PIS/COFINS ou com divergência fiscal.
              </p>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRunTaxAudit()}
              className="rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
            >
              {busy ? 'Auditando catálogo...' : 'Executar Auditoria Fiscal'}
            </button>
          </div>

          {auditResult && (
            <div className="space-y-2 border-t border-[#DFD6BE] pt-3 text-xs dark:border-[#323A27]">
              <p className="font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                {auditResult.auditedProductsCount} itens analisados ·{' '}
                {auditResult.monofasicoCount} itens elegíveis ao regime Monofásico PIS/COFINS.
              </p>
              <div className="space-y-1.5">
                {auditResult.findings.map((f, idx) => (
                  <div
                    key={`${f.productId}-${idx}`}
                    className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 dark:border-[#323A27] dark:bg-[#141710]"
                  >
                    <span
                      className={`font-bold ${
                        f.severity === 'alerta'
                          ? 'text-[#964427] dark:text-[#F0997B]'
                          : 'text-[#3D4C20] dark:text-[#A9BD78]'
                      }`}
                    >
                      [{f.severity.toUpperCase()}] {f.productName} (NCM {f.ncm || '—'})
                    </span>
                    <p className="text-[#4E5C2E] dark:text-[#B4BEA3]">{f.finding}</p>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Curva ABC, Margem e Perdas */}
      {hasAdvancedReports && (
        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 space-y-3 dark:border-[#323A27] dark:bg-[#1D2218]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
              <TrendingUp className="h-4 w-4 text-[#3D4C20] dark:text-[#A9BD78]" />
              Relatórios Gerenciais: Curva ABC &amp; Perdas por Validade
            </h2>
            <span className="text-xs font-semibold text-[#964427] dark:text-[#F0997B] tabular-nums">
              Perdas vencidas em estoque: {formatBRL(expiryLosses)}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[#DFD6BE] text-[#4E5C2E] dark:border-[#323A27] dark:text-[#B4BEA3]">
                  <th className="py-2 pr-3 font-semibold">Classe</th>
                  <th className="py-2 pr-3 font-semibold">Produto</th>
                  <th className="py-2 pr-3 font-semibold">Saldo</th>
                  <th className="py-2 pr-3 font-semibold">Capital Imobilizado</th>
                  <th className="py-2 font-semibold">Participação</th>
                </tr>
              </thead>
              <tbody>
                {abcRows.map((r) => (
                  <tr
                    key={r.variantId}
                    className="border-b border-[#DFD6BE]/60 dark:border-[#323A27]/60"
                  >
                    <td className="py-2 pr-3 font-bold text-[#3D4C20] dark:text-[#A9BD78]">
                      Curva {r.abcClass}
                    </td>
                    <td className="py-2 pr-3 font-medium text-[#2C3618] dark:text-[#F4F1E6]">
                      {r.productName} ({r.label})
                    </td>
                    <td className="py-2 pr-3 tabular-nums text-[#4E5C2E] dark:text-[#B4BEA3]">
                      {r.stockQty}
                    </td>
                    <td className="py-2 pr-3 tabular-nums font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                      {formatBRL(r.stockValue)}
                    </td>
                    <td className="py-2 tabular-nums text-[#4E5C2E] dark:text-[#B4BEA3]">
                      {r.sharePercent}%
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* API Keys & Webhooks */}
      {hasApiWebhooks && (
        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 space-y-3 dark:border-[#323A27] dark:bg-[#1D2218]">
          <h2 className="flex items-center gap-2 text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
            <KeyRound className="h-4 w-4 text-[#3D4C20] dark:text-[#A9BD78]" />
            API de Integração &amp; Webhooks (ERP / Contabilidade)
          </h2>

          {newRawKey && (
            <div className="rounded-lg border border-[#3D4C20]/35 bg-[#EBF0DB] p-3 text-xs dark:border-[#6A8339]/45 dark:bg-[#242C1B]">
              <p className="font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                Chave gerada (salve agora, não será exibida novamente):
              </p>
              <code className="mt-1 block break-all font-mono text-[11px] text-[#3D4C20] dark:text-[#A9BD78]">
                {newRawKey}
              </code>
            </div>
          )}

          <form onSubmit={handleCreateApiKey} className="grid gap-2 sm:grid-cols-3">
            <input
              type="text"
              required
              value={apiLabel}
              onChange={(e) => setApiLabel(e.target.value)}
              placeholder="Rótulo da integração"
              className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
            />
            <input
              type="url"
              value={webhookUrl}
              onChange={(e) => setWebhookUrl(e.target.value)}
              placeholder="https://erp.suacontabilidade.com.br/webhook"
              className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
            />
            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-semibold text-[#FFFDF7] cursor-pointer"
            >
              Gerar Chave API
            </button>
          </form>

          {(overview?.apiKeys || []).length > 0 && (
            <div className="space-y-1 text-xs">
              {(overview?.apiKeys || []).map((k) => (
                <div
                  key={k.id}
                  className="flex items-center justify-between rounded border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-1.5 dark:border-[#323A27] dark:bg-[#141710]"
                >
                  <span className="font-medium text-[#2C3618] dark:text-[#F4F1E6]">
                    {k.label} · <code>{k.prefix}...</code>
                  </span>
                  <span className="text-[#4E5C2E] dark:text-[#B4BEA3]">
                    {k.webhookUrl || 'Sem webhook'}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
