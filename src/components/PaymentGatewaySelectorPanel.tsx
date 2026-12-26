import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Building2,
  CheckCircle2,
  Copy,
  CreditCard,
  KeyRound,
  Landmark,
  Lock,
  QrCode,
  ShieldCheck,
  Wallet,
} from 'lucide-react';
import {
  fetchStorePaymentProviders,
  saveStorePaymentConfigViaServer,
  registerPaymentWebhookViaServer,
  testStorePaymentConnectionViaServer,
} from '../lib/apiClient.ts';
import {
  filterSupportedMethodsForProvider,
  getPaymentProviderSpec,
  PAYMENT_CATEGORY_LABELS,
  PAYMENT_METHOD_LABELS,
  PAYMENT_PROVIDERS_LIST,
  type PaymentProviderSpec,
} from '../lib/paymentProvidersCatalog.ts';
import type {
  PaymentMethodKey,
  PaymentProviderCategory,
  PaymentProviderId,
  SanitizedPaymentConfigDTO,
} from '../types/domain.ts';

interface PaymentGatewaySelectorPanelProps {
  storeId: string;
  isAdmin: boolean;
  onChanged?: () => Promise<void> | void;
}

const CATEGORY_ORDER: PaymentProviderCategory[] = ['acquirer', 'gateway', 'bank', 'manual'];

export const PaymentGatewaySelectorPanel: React.FC<PaymentGatewaySelectorPanelProps> = ({
  storeId,
  isAdmin,
  onChanged,
}) => {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedWebhook, setCopiedWebhook] = useState(false);
  const [registeringWebhook, setRegisteringWebhook] = useState(false);
  const [webhookConflict, setWebhookConflict] = useState<string | null>(null);

  const [providers, setProviders] = useState<PaymentProviderSpec[]>(PAYMENT_PROVIDERS_LIST);
  const [config, setConfig] = useState<SanitizedPaymentConfigDTO | null>(null);

  // Estado do formulário
  const [activeProvider, setActiveProvider] = useState<PaymentProviderId>('mercadopago');
  const [environment, setEnvironment] = useState<'sandbox' | 'production'>('sandbox');
  const [enabledMethods, setEnabledMethods] = useState<PaymentMethodKey[]>(['pix', 'credit_card', 'pay_on_delivery']);
  const [allowPayOnDelivery, setAllowPayOnDelivery] = useState(true);
  const [maxInstallments, setMaxInstallments] = useState(6);
  const [pixDiscountPercent, setPixDiscountPercent] = useState(5);
  const [recurringDiscountPercent, setRecurringDiscountPercent] = useState(5);
  const [pixExpirationMinutes, setPixExpirationMinutes] = useState(30);
  const [boletoDaysToExpire, setBoletoDaysToExpire] = useState(3);

  // Credenciais dinâmicas (campos não-secretos + campos secretos somente quando substituídos)
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [replacingSecrets, setReplacingSecrets] = useState<Record<string, boolean>>({});

  const selectedSpec = useMemo(() => getPaymentProviderSpec(activeProvider), [activeProvider]);

  const hydrateFromConfig = useCallback((cfg: SanitizedPaymentConfigDTO) => {
    setConfig(cfg);
    setActiveProvider(cfg.activeProvider);
    setEnvironment(cfg.environment);
    setEnabledMethods(cfg.enabledMethods);
    setAllowPayOnDelivery(cfg.allowPayOnDelivery);
    setMaxInstallments(cfg.maxInstallments);
    setPixDiscountPercent(cfg.pixDiscountPercent);
    setRecurringDiscountPercent(cfg.recurringDiscountPercent);
    setPixExpirationMinutes(cfg.pixExpirationMinutes);
    setBoletoDaysToExpire(cfg.boletoDaysToExpire);
    setFieldValues({
      ...(cfg.accountMetadata || {}),
      publicKey: cfg.publicKey || cfg.accountMetadata?.publicKey || '',
      pixKey: cfg.pixKey || cfg.accountMetadata?.pixKey || '',
      pixBeneficiaryName: cfg.pixBeneficiaryName || '',
      pixCity: cfg.pixCity || '',
    });
    setReplacingSecrets({});
  }, []);

  const loadProviders = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetchStorePaymentProviders(storeId);
      if (Array.isArray(res.providers) && res.providers.length > 0) {
        setProviders(res.providers);
      }
      hydrateFromConfig(res.config);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao carregar agências pagadoras.');
    } finally {
      setLoading(false);
    }
  }, [storeId, hydrateFromConfig]);

  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  const handleSelectProvider = (id: PaymentProviderId) => {
    // Clicar na agência já escolhida não pode apagar o que foi digitado.
    if (id === activeProvider) return;
    setActiveProvider(id);
    const spec = getPaymentProviderSpec(id);
    setEnabledMethods((prev) =>
      filterSupportedMethodsForProvider(id, prev.length > 0 ? prev : spec.supportedMethods, allowPayOnDelivery),
    );
    setReplacingSecrets({});
    // Client ID, handle e segredos digitados pertencem à agência anterior.
    setFieldValues((prev) => ({
      pixKey: prev.pixKey || '',
      pixBeneficiaryName: prev.pixBeneficiaryName || '',
      pixCity: prev.pixCity || '',
      ...(config?.activeProvider === id ? { ...config.accountMetadata, publicKey: config.publicKey } : {}),
    }));
  };

  const toggleMethod = (method: PaymentMethodKey) => {
    setEnabledMethods((prev) => {
      const exists = prev.includes(method);
      const next = exists ? prev.filter((m) => m !== method) : [...prev, method];
      return filterSupportedMethodsForProvider(activeProvider, next, allowPayOnDelivery);
    });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin) return;
    setSaving(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const credentials: Record<string, string> = {};
      const accountMetadata: Record<string, string> = {};

      for (const field of selectedSpec.credentialFields) {
        const val = (fieldValues[field.key] || '').trim();
        if (field.secret) {
          const alreadyConfigured = Boolean(
            config?.activeProvider === activeProvider && config.configuredSecrets[field.key]?.configured,
          );
          if (!alreadyConfigured || replacingSecrets[field.key]) {
            if (val) credentials[field.key] = val;
          }
        } else {
          accountMetadata[field.key] = val;
          credentials[field.key] = val;
        }
      }

      const res = await saveStorePaymentConfigViaServer(storeId, {
        activeProvider,
        environment,
        enabledMethods: filterSupportedMethodsForProvider(activeProvider, enabledMethods, allowPayOnDelivery),
        allowPayOnDelivery,
        maxInstallments,
        pixDiscountPercent,
        recurringDiscountPercent,
        pixExpirationMinutes,
        boletoDaysToExpire,
        publicKey: fieldValues.publicKey || '',
        pixKey: fieldValues.pixKey || '',
        pixBeneficiaryName: fieldValues.pixBeneficiaryName || '',
        pixCity: fieldValues.pixCity || '',
        accountMetadata,
        credentials,
      });

      hydrateFromConfig(res.config);
      setFeedback(
        `Agência "${selectedSpec.name}" ativada para o checkout da loja! Credenciais salvas criptografadas no cofre privado.`,
      );
      if (onChanged) await onChanged();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao salvar configuração de pagamentos.');
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await testStorePaymentConnectionViaServer(storeId);
      if (res.ok) {
        setFeedback(`Teste de conexão OK (${res.latencyMs}ms): ${res.message}`);
      } else {
        setErrorMsg(`Falha no teste de conexão: ${res.message}`);
      }
      await loadProviders();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao testar conexão com a agência.');
    } finally {
      setTesting(false);
    }
  };

  const handleRegisterWebhook = async () => {
    const replace = webhookConflict !== null;
    setRegisteringWebhook(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await registerPaymentWebhookViaServer(storeId, replace);
      setWebhookConflict(res.status === 'conflict' ? res.currentUrl || '' : null);
      if (res.ok) setFeedback('Aviso automático ativado na Efí. Os pagamentos Pix dão baixa mesmo com a tela do cliente fechada.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao ativar o aviso de pagamento.');
    } finally {
      setRegisteringWebhook(false);
    }
  };

  const handleCopyWebhook = async () => {
    if (!config?.webhookUrl) return;
    try {
      await navigator.clipboard.writeText(config.webhookUrl);
      setCopiedWebhook(true);
      setTimeout(() => setCopiedWebhook(false), 2000);
    } catch {
      // fallback silencioso
    }
  };

  const groupedProviders = useMemo(() => {
    return CATEGORY_ORDER.map((cat) => ({
      category: cat,
      label: PAYMENT_CATEGORY_LABELS[cat],
      items: providers.filter((p) => p.category === cat),
    }));
  }, [providers]);

  const categoryIcon = (cat: PaymentProviderCategory) => {
    if (cat === 'acquirer') return CreditCard;
    if (cat === 'gateway') return Wallet;
    if (cat === 'bank') return Landmark;
    return QrCode;
  };

  if (loading) {
    return (
      <div className="rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-6 text-xs text-[#5B673D] dark:text-[#A7B293]">
        Carregando catálogo de agências pagadoras da loja...
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-6 space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Building2 className="h-5 w-5 text-[#3D4C20] dark:text-[#A9C27B]" />
            <h2 className="text-base font-bold text-[#2C3618] dark:text-[#F4F1E6]">
              Agência Pagadora das Vendas da Loja (Vitrine & PDV)
            </h2>
          </div>
          <p className="mt-1 text-xs text-[#5B673D] dark:text-[#A7B293]">
            Escolha livremente em qual adquirente, gateway ou banco brasileiro você deseja receber as vendas dos seus clientes. O checkout da vitrine se adapta automaticamente.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={testing || saving}
            onClick={handleTest}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] px-3 py-2 text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] cursor-pointer"
          >
            <Activity className="h-3.5 w-3.5 text-[#3D4C20] dark:text-[#A9C27B]" />
            {testing ? 'Testando...' : 'Testar Conexão'}
          </button>
        </div>
      </div>

      {feedback && (
        <div className="rounded-xl border border-emerald-300 bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-950/40 px-4 py-2.5 text-xs text-emerald-900 dark:text-emerald-200 flex items-center gap-2">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{feedback}</span>
        </div>
      )}
      {errorMsg && (
        <div className="rounded-xl border border-rose-300 bg-rose-50 dark:border-rose-800 dark:bg-rose-950/40 px-4 py-2.5 text-xs text-rose-900 dark:text-rose-200">
          {errorMsg}
        </div>
      )}

      {/* Grade das 15 agências agrupadas por categoria */}
      <div className="space-y-4">
        {groupedProviders.map((group) => {
          const Icon = categoryIcon(group.category);
          return (
            <div key={group.category} className="space-y-2">
              <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-[#4E5C2E] dark:text-[#A7B293]">
                <Icon className="h-3.5 w-3.5" />
                {group.label}
              </p>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {group.items.map((p) => {
                  const isSelected = activeProvider === p.id;
                  const isSavedActive = config?.activeProvider === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      disabled={!isAdmin}
                      onClick={() => handleSelectProvider(p.id)}
                      className={`text-left rounded-xl border p-3 transition cursor-pointer ${
                        isSelected
                          ? 'border-[#3D4C20] bg-[#EEF4E0] dark:border-[#9CC062] dark:bg-[#232D19]'
                          : 'border-[#DFD6BE] dark:border-[#323A27] bg-[#FCF9F0] dark:bg-[#161A12] hover:border-[#8D9F66]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                          {p.name}
                        </span>
                        {isSavedActive && (
                          <span className="rounded bg-[#3D4C20] px-1.5 py-0.5 text-[10px] font-semibold text-white">
                            Ativa
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-[11px] text-[#5B673D] dark:text-[#A7B293] line-clamp-2">
                        {p.description}
                      </p>
                      <div className="mt-2 flex flex-wrap gap-1">
                        {p.supportedMethods.map((m) => (
                          <span
                            key={m}
                            className="rounded bg-white/80 dark:bg-[#1D2218] px-1.5 py-0.5 text-[10px] font-medium text-[#4E5C2E] dark:text-[#B4BEA3] border border-[#DFD6BE]/70 dark:border-[#323A27]"
                          >
                            {m === 'pix' ? 'Pix' : m === 'credit_card' ? 'Crédito' : m === 'debit_card' ? 'Débito' : m === 'boleto' ? 'Boleto' : 'Entrega'}
                          </span>
                        ))}
                        {p.requiresMtls && (
                          <span className="rounded bg-amber-100 dark:bg-amber-950/50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-200">
                            mTLS
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {/* Formulário dinâmico da agência selecionada */}
      <form
        onSubmit={handleSave}
        className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FCF9F0] dark:bg-[#161A12] p-5 space-y-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#DFD6BE] dark:border-[#323A27] pb-3">
          <div>
            <h3 className="text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
              Configurar {selectedSpec.name}
            </h3>
            <p className="text-[11px] text-[#5B673D] dark:text-[#A7B293]">{selectedSpec.docsHint}</p>
          </div>
          <select
            value={environment}
            disabled={!isAdmin}
            onChange={(e) => setEnvironment(e.target.value as 'sandbox' | 'production')}
            className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-3 py-1.5 text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6]"
          >
            <option value="sandbox">Ambiente Sandbox / Testes</option>
            <option value="production">Ambiente Produção</option>
          </select>
        </div>

        {/* Credenciais dinâmicas com mascaramento rigoroso */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {selectedSpec.credentialFields.map((field) => {
            const secretMeta =
              config?.activeProvider === activeProvider ? config.configuredSecrets[field.key] : undefined;
            const isConfiguredSecret = Boolean(field.secret && secretMeta?.configured);
            const isReplacing = Boolean(replacingSecrets[field.key]);

            return (
              <div key={field.key} className={field.multiline ? 'sm:col-span-2' : ''}>
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-medium text-[#2C3618] dark:text-[#F4F1E6] flex items-center gap-1">
                    {field.secret && <KeyRound className="h-3 w-3 text-[#3D4C20] dark:text-[#A9C27B]" />}
                    {field.label}
                  </label>
                  {isConfiguredSecret && !isReplacing && (
                    <button
                      type="button"
                      onClick={() => setReplacingSecrets((prev) => ({ ...prev, [field.key]: true }))}
                      className="text-[11px] font-semibold text-[#3D4C20] dark:text-[#A9C27B] underline cursor-pointer"
                    >
                      Substituir
                    </button>
                  )}
                </div>

                {isConfiguredSecret && !isReplacing ? (
                  <div className="mt-1 flex items-center justify-between rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#EFE9D8]/70 dark:bg-[#1D2218] px-3 py-2 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]">
                    <span>Configurado ({secretMeta?.masked || '••••••••'})</span>
                    <Lock className="h-3.5 w-3.5 text-[#5B673D]" />
                  </div>
                ) : field.multiline ? (
                  <textarea
                    rows={3}
                    disabled={!isAdmin}
                    value={fieldValues[field.key] || ''}
                    onChange={(e) => setFieldValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                    placeholder={field.placeholder}
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-2.5 font-mono text-[11px] text-[#2C3618] dark:text-[#F4F1E6]"
                  />
                ) : (
                  <input
                    type={field.secret ? 'password' : 'text'}
                    autoComplete="new-password"
                    disabled={!isAdmin}
                    value={fieldValues[field.key] || ''}
                    onChange={(e) => setFieldValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                    placeholder={field.placeholder}
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                  />
                )}
                {field.helperText && (
                  <p className="mt-1 text-[10px] text-[#5B673D] dark:text-[#98A485]">{field.helperText}</p>
                )}
              </div>
            );
          })}
        </div>

        {/* Formas de pagamento aceitas & regras comerciais */}
        <div className="border-t border-[#DFD6BE] dark:border-[#323A27] pt-4 space-y-3">
          <p className="text-xs font-bold text-[#2C3618] dark:text-[#F4F1E6]">
            Métodos habilitados no Checkout para {selectedSpec.shortName}
          </p>
          <div className="flex flex-wrap gap-2">
            {selectedSpec.supportedMethods.map((method) => {
              const checked = enabledMethods.includes(method);
              return (
                <label
                  key={method}
                  className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium cursor-pointer ${
                    checked
                      ? 'border-[#3D4C20] bg-[#E6EED4] text-[#2C3618] dark:border-[#9CC062] dark:bg-[#232D19] dark:text-[#F4F1E6]'
                      : 'border-[#DFD6BE] dark:border-[#323A27] text-[#5B673D] dark:text-[#A7B293]'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleMethod(method)}
                    className="accent-[#3D4C20]"
                  />
                  {PAYMENT_METHOD_LABELS[method]}
                </label>
              );
            })}
            <label
              className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium cursor-pointer ${
                allowPayOnDelivery
                  ? 'border-[#3D4C20] bg-[#E6EED4] text-[#2C3618] dark:border-[#9CC062] dark:bg-[#232D19] dark:text-[#F4F1E6]'
                  : 'border-[#DFD6BE] dark:border-[#323A27] text-[#5B673D] dark:text-[#A7B293]'
              }`}
            >
              <input
                type="checkbox"
                checked={allowPayOnDelivery}
                onChange={(e) => {
                  const next = e.target.checked;
                  setAllowPayOnDelivery(next);
                  setEnabledMethods((prev) =>
                    filterSupportedMethodsForProvider(
                      activeProvider,
                      next ? [...prev, 'pay_on_delivery'] : prev.filter((m) => m !== 'pay_on_delivery'),
                      next,
                    ),
                  );
                }}
                className="accent-[#3D4C20]"
              />
              {PAYMENT_METHOD_LABELS.pay_on_delivery}
            </label>
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 pt-1">
            <div>
              <label className="block text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">Parcelamento máx.</label>
              <select
                value={maxInstallments}
                onChange={(e) => setMaxInstallments(Number(e.target.value))}
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-2.5 py-1.5 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
              >
                {[1, 2, 3, 4, 6, 10, 12].map((n) => (
                  <option key={n} value={n}>{n}x</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">Desconto Pix (%)</label>
              <input
                type="number"
                min={0}
                max={25}
                step={0.5}
                value={pixDiscountPercent}
                onChange={(e) => setPixDiscountPercent(Number(e.target.value))}
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-2.5 py-1.5 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
              />
            </div>
            <div>
              <label className="block text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">Desconto na compra recorrente (%)</label>
              <input
                type="number"
                min={0}
                max={25}
                step={0.5}
                value={recurringDiscountPercent}
                onChange={(e) => setRecurringDiscountPercent(Number(e.target.value))}
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-2.5 py-1.5 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
              />
            </div>
            <div>
              <label className="block text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">Expiração Pix (min)</label>
              <input
                type="number"
                min={5}
                max={1440}
                value={pixExpirationMinutes}
                onChange={(e) => setPixExpirationMinutes(Number(e.target.value))}
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-2.5 py-1.5 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
              />
            </div>
            <div>
              <label className="block text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">Venc. Boleto (dias)</label>
              <input
                type="number"
                min={1}
                max={30}
                value={boletoDaysToExpire}
                onChange={(e) => setBoletoDaysToExpire(Number(e.target.value))}
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-2.5 py-1.5 font-mono text-xs text-[#2C3618] dark:text-[#F4F1E6]"
              />
            </div>
          </div>
        </div>

        {config?.integrationNotice && config.activeProvider === activeProvider && (
          <p
            role="status"
            className="rounded-lg border border-[#C98A2B] bg-[#FDF4E3] px-3 py-2 text-[11px] text-[#6B4410] dark:bg-[#2A2112] dark:text-[#E9C98F]"
          >
            {config.integrationNotice}
          </p>
        )}

        {/* URL de Webhook */}
        {config?.webhookUrl && (
          <div className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-3 flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="text-[11px] font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                URL de Webhook (baixa automática de pedidos)
              </p>
              <p className="font-mono text-[11px] text-[#5B673D] dark:text-[#A7B293] truncate">
                {config.webhookUrl}
              </p>
            </div>
            <button
              type="button"
              onClick={handleCopyWebhook}
              className="inline-flex items-center gap-1 rounded-md border border-[#DFD6BE] dark:border-[#323A27] px-2.5 py-1.5 text-[11px] font-semibold text-[#2C3618] dark:text-[#F4F1E6] cursor-pointer"
            >
              <Copy className="h-3 w-3" /> {copiedWebhook ? 'Copiado!' : 'Copiar URL'}
            </button>
            {config.activeProvider === 'efi' && config.environment === 'production' && isAdmin && (
              <div className="w-full border-t border-[#DFD6BE] dark:border-[#323A27] pt-2 space-y-2">
                <p className="text-[11px] text-[#5B673D] dark:text-[#A7B293]">
                  {webhookConflict === null
                    ? 'O pagamento é conferido enquanto a tela do Pix está aberta. Ative o aviso para dar baixa também com a tela fechada.'
                    : `Esta chave Pix já avisa outro endereço: ${webhookConflict}. A Efí aceita só um por chave; se trocar, o outro sistema deixa de receber.`}
                </p>
                <button
                  type="button"
                  disabled={registeringWebhook}
                  onClick={handleRegisterWebhook}
                  className="rounded-md border border-[#3D4C20] px-2.5 py-1.5 text-[11px] font-semibold text-[#3D4C20] dark:text-[#A9C27B] disabled:opacity-50 cursor-pointer"
                >
                  {registeringWebhook ? 'Ativando…' : webhookConflict === null ? 'Ativar aviso automático' : 'Trocar para o CampoPet'}
                </button>
              </div>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
          <p className="flex items-center gap-1.5 text-[11px] text-[#5B673D] dark:text-[#A7B293]">
            <ShieldCheck className="h-4 w-4 text-[#3D4C20] dark:text-[#A9C27B]" />
            Segredos criptografados com AES-256-GCM. Assinatura do SaaS CampoPet permanece independente.
          </p>
          <button
            type="submit"
            disabled={!isAdmin || saving}
            className="rounded-xl bg-[#3D4C20] px-5 py-2.5 text-xs font-semibold text-white hover:bg-[#2F3B18] disabled:opacity-50 cursor-pointer"
          >
            {saving ? 'Salvando...' : `Salvar e Ativar ${selectedSpec.shortName}`}
          </button>
        </div>
      </form>
    </div>
  );
};
