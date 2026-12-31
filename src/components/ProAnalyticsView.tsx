import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  Building2,
  CheckCircle2,
  Lock,
  Plus,
  ShieldAlert,
  TrendingUp,
} from 'lucide-react';
import {
  ApiEntitlementError,
  createProBranchStoreViaServer,
  createStockTransferViaServer,
  fetchProTaxAuditViaServer,
  type OrgBillingOverviewResponse,
} from '../lib/apiClient.ts';
import { CityPicker, EMPTY_CITY } from './CityPicker.tsx';
import { SearchPicker, VARIANT_SEARCH } from './SearchPicker.tsx';
import { refreshProblem } from '../lib/afterSave.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { expiredStockCostBrl } from '../lib/packaging.ts';
import { calculateAbcCurve, formatBRL, formatQty, makeSafeId, parseDecimalInput, todayIsoDate } from '../lib/utils.ts';
import { formatCnpj } from '../lib/fiscalIdentifiers.ts';
import type { ProductBatch, ProductVariant, StockTransfer, TaxAudit } from '../types/domain.ts';
import { LIST_STEP, ShowMore } from './ShowMore.tsx';

interface ProAnalyticsViewProps {
  storeId: string;
  overview: OrgBillingOverviewResponse | null;
  variants: ProductVariant[];
  batches: ProductBatch[];
  stockTransfers: StockTransfer[];
  hasProMultiStore: boolean;
  hasTaxAudit: boolean;
  hasAdvancedReports: boolean;
  onUpgradeClick?: () => void;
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
  onUpgradeClick,
  onEntitlementError,
  onSelectStore,
  onRefresh,
}) => {
  const [branchName, setBranchName] = useState('');
  const [branchCity, setBranchCity] = useState(EMPTY_CITY);
  const [branchCnpj, setBranchCnpj] = useState('');

  const [transferTargetId, setTransferTargetId] = useState('');
  const [transferVariantId, setTransferVariantId] = useState('');
  const [transferQty, setTransferQty] = useState('');
  /** A chave dura até dar certo ou os dados mudarem: repetir depois de uma queda da internet não move o estoque de novo. */
  const transferAttempt = useRef({ data: '', key: '' });

  const [auditResult, setAuditResult] = useState<TaxAudit | null>(null);
  const [shownFindings, setShownFindings] = useState(LIST_STEP);

  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const abcRows = useMemo(() => calculateAbcCurve(variants, batches).slice(0, 12), [variants, batches]);

  const expiryLosses = useMemo(() => expiredStockCostBrl(variants, batches, todayIsoDate()), [variants, batches]);

  const stores = overview?.stores || [];
  const otherStores = overview?.transferTargets || [];

  if (!hasProMultiStore && !hasTaxAudit && !hasAdvancedReports) {
    return (
      <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center dark:border-[#323A27] dark:bg-[#1D2218]">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-[#964427]/35 bg-[#F8E9DF] text-[#964427] dark:border-[#964427]/50 dark:bg-[#2F1D17] dark:text-[#F0997B]">
          <Lock className="h-5 w-5" />
        </div>
        <h1 className="mt-4 text-lg font-bold text-[#2C3618] dark:text-[#F4F1E6]">
          Várias lojas, conferência fiscal e Curva ABC (plano Pro)
        </h1>
        <p className="mx-auto mt-2 max-w-lg text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
          Cuide de mais de uma loja na mesma conta, transfira saldo de estoque entre elas, confira o cadastro fiscal dos produtos e veja a Curva ABC.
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
        cityCode: branchCity.code,
        cnpj: branchCnpj.trim(),
      });
      setBranchName('');
      setBranchCity(EMPTY_CITY);
      setBranchCnpj('');
      setFeedback(`Filial "${res.store.name}" criada. Para entrar nela, escolha a loja no alto da tela.`);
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
    const quantity = parseDecimalInput(transferQty);
    if (!quantity) {
      setErrorMsg('Informe a quantidade que vai para a outra loja.');
      return;
    }
    const data = [storeId, transferTargetId, transferVariantId, quantity].join('|');
    if (transferAttempt.current.data !== data) transferAttempt.current = { data, key: makeSafeId('tent') };
    setBusy(true);
    setErrorMsg(null);
    try {
      await createStockTransferViaServer({
        transferKey: transferAttempt.current.key,
        sourceStoreId: storeId,
        targetStoreId: transferTargetId,
        variantId: transferVariantId,
        quantity,
      });
      transferAttempt.current = { data: '', key: '' };
      setTransferQty('');
      setFeedback(`Transferência de saldo entre as lojas concluída.${await refreshProblem(onRefresh)}`);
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
      setAuditResult(await fetchProTaxAuditViaServer(storeId));
      setShownFindings(LIST_STEP);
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
          Lojas, conferência fiscal e Curva ABC
        </h1>
        <p className="mt-0.5 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
          {stores.length} {stores.length === 1 ? 'loja nesta conta' : 'lojas nesta conta'}.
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
                      {st.cityUf} {st.cnpj ? `· CNPJ ${formatCnpj(st.cnpj)}` : ''}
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
              <div className="grid gap-2 sm:grid-cols-2">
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
                  value={branchCnpj}
                  onChange={(e) => setBranchCnpj(e.target.value)}
                  placeholder="CNPJ"
                  className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-1.5 text-xs dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                />
              </div>
              <CityPicker value={branchCity} onChange={setBranchCity} required />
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
              Transferência de saldo entre lojas
            </h2>

            {otherStores.length === 0 ? (
              <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                Cadastre outra loja ao lado para transferir mercadorias entre elas.
              </p>
            ) : (
              <form onSubmit={handleTransfer} className="space-y-2.5">
                <SearchPicker
                  {...VARIANT_SEARCH}
                  label="Produto"
                  items={variants}
                  value={transferVariantId}
                  onChange={setTransferVariantId}
                />
                <div className="grid gap-2 sm:grid-cols-2">
                  <select
                    required
                    aria-label="Loja de destino"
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
                  <input
                    type="text"
                    inputMode="decimal"
                    placeholder="Quantidade"
                    required
                    aria-label="Quantidade"
                    value={transferQty}
                    onChange={(e) => setTransferQty(e.target.value)}
                    className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-1.5 text-xs tabular-nums dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                  />
                </div>
                <button
                  type="submit"
                  disabled={busy || !transferVariantId}
                  className="rounded-lg bg-[#3D4C20] px-4 py-1.5 text-xs font-semibold text-[#FFFDF7] disabled:opacity-50 cursor-pointer"
                >
                  Transferir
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
                    {formatQty(t.quantity)}x {t.productName} · {t.sourceStoreName} → {t.targetStoreName}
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
                Conferência dos impostos do catálogo
              </h2>
              <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                Mostra o que impede a nota de cada produto e o que vale perguntar ao contador. Não substitui o contador.
              </p>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRunTaxAudit()}
              className="rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
            >
              {busy ? 'Conferindo...' : 'Conferir impostos'}
            </button>
          </div>

          {auditResult && (
            <div className="space-y-2 border-t border-[#DFD6BE] pt-3 text-xs dark:border-[#323A27]">
              <p className="font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                {auditResult.auditedProductsCount} produtos conferidos, {auditResult.monofasicoCount} com PIS e COFINS já pagos na indústria (monofásico).
                {auditResult.findings.length === 0 && !auditResult.problem && ' Nenhum problema encontrado.'}
              </p>
              {auditResult.problem && (
                <p role="alert" className="font-semibold text-[#964427] dark:text-[#F0997B]">
                  {auditResult.problem}
                </p>
              )}
              <div className="space-y-1.5">
                {auditResult.findings.slice(0, shownFindings).map((f) => (
                  <div
                    key={`${f.productId}:${f.finding}`}
                    className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 dark:border-[#323A27] dark:bg-[#141710]"
                  >
                    <span
                      className={`font-bold ${
                        f.severity === 'alerta'
                          ? 'text-[#964427] dark:text-[#F0997B]'
                          : 'text-[#3D4C20] dark:text-[#A9BD78]'
                      }`}
                    >
                      {f.severity === 'alerta' ? 'Corrigir' : 'Conferir'}: {f.productName} ({f.ncm ? `NCM ${f.ncm}` : 'sem NCM'})
                    </span>
                    <p className="text-[#4E5C2E] dark:text-[#B4BEA3]">{f.finding}</p>
                  </div>
                ))}
              </div>
              <ShowMore total={auditResult.findings.length} shown={shownFindings} onMore={setShownFindings} />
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
    </div>
  );
};
