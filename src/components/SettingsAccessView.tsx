import React, { useEffect, useState } from 'react';
import {
  doc,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import {
  CheckCircle2,
  CreditCard,
  FileSpreadsheet,
  Lock,
  ShieldAlert,
  ShieldCheck,
  Store,
  Users,
} from 'lucide-react';
import { Eye, EyeOff } from 'lucide-react';
import { fetchStoreFiscalConfig, updateStoreFiscalConfig } from '../lib/apiClient.ts';
import { invalidateStoreCatalogCache } from '../lib/catalogCache.ts';
import { db } from '../lib/firebase.ts';
import { maskCnpj } from '../lib/masking.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { trackedGetDoc } from '../lib/queryMetrics.ts';
import { CityPicker, EMPTY_CITY } from './CityPicker.tsx';
import { PaymentGatewaySelectorPanel } from './PaymentGatewaySelectorPanel.tsx';
import { StorefrontLinkCard } from './StorefrontLinkCard.tsx';
import { TeamPanel } from './TeamPanel.tsx';
import { makeSafeId } from '../lib/utils.ts';
import {
  ROLE_LABELS,
  type AuditLog,
  type SanitizedFiscalConfigDTO,
  type StoreInvite,
  type StoreMainSettings,
  type StoreTenant,
  type TaxRegime,
  type UserProfile,
  type UserRole,
} from '../types/domain.ts';

interface SettingsAccessViewProps {
  storeId: string;
  storeName: string;
  currentStore: StoreTenant | null;
  mainSettings: StoreMainSettings | null;
  usersList: UserProfile[];
  storeInvites: StoreInvite[];
  auditLogs: AuditLog[];
  effectiveRole: UserRole;
  /** Pessoas com acesso e convites em aberto de todas as lojas da empresa. */
  seats?: { used: number; limit: number };
  actorUid: string;
  actorEmail: string;
  onNavigate?: (section: 'fiscal' | 'billing') => void;
  onRefresh: () => Promise<void>;
}

type SettingsTab = 'store' | 'team' | 'payments' | 'audit';

/** Campos que a regra do banco exige no cadastro e que nenhuma tela mostra. */
const HIDDEN_SETTINGS = {
  inactivityActiveDays: 30,
  inactivityAttentionDays: 60,
  inactivityInactiveDays: 120,
  feedAlertDaysBefore: 5,
  marketingCooldownDays: 15,
  ibsCbsRegularStart: '2026-08-03',
  ibsCbsSimplesStart: '2027-03-01',
  ibsRatePercent: 0.1,
  cbsRatePercent: 0.9,
};

export const SettingsAccessView: React.FC<SettingsAccessViewProps> = ({
  storeId,
  storeName,
  currentStore,
  mainSettings,
  usersList,
  storeInvites,
  auditLogs,
  effectiveRole,
  seats,
  actorUid,
  actorEmail,
  onNavigate,
  onRefresh,
}) => {
  const [activeTab, setActiveTab] = useState<SettingsTab>('store');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const isAdmin = effectiveRole === 'admin';
  const canEditStore = effectiveRole === 'admin' || effectiveRole === 'manager';
  const [revealCnpj, setRevealCnpj] = useState(false);

  const handleRevealCnpjTemporarily = async () => {
    if (!isAdmin) return;
    if (revealCnpj) {
      setRevealCnpj(false);
      return;
    }
    setRevealCnpj(true);
    try {
      await setDoc(doc(db, 'stores', storeId, 'auditLogs', makeSafeId('aud')), {
        action: 'pii.reveal.cnpj',
        entityType: 'store',
        entityId: storeId,
        summary: 'Revelação temporária (10s) do CNPJ da loja em Configurações.',
        actorUid,
        actorEmail,
        actorRole: effectiveRole,
        createdAt: serverTimestamp(),
      });
    } catch {
      // Não bloqueia visualização caso offline
    }
    window.setTimeout(() => setRevealCnpj(false), 10_000);
  };

  const [storeForm, setStoreForm] = useState<Pick<StoreMainSettings, 'storeName' | 'cityUf' | 'cnpj' | 'stateRegistration' | 'taxRegime'>>({
    storeName:
      mainSettings?.storeName || currentStore?.name || 'CampoPet — Agropecuária e Pet Shop',
    cityUf: mainSettings?.cityUf || currentStore?.cityUf || '',
    cnpj: mainSettings?.cnpj || currentStore?.cnpj || '',
    stateRegistration: mainSettings?.stateRegistration || currentStore?.stateRegistration || '',
    taxRegime: mainSettings?.taxRegime || currentStore?.taxRegime || 'simples_nacional',
  });

  const [city, setCity] = useState(EMPTY_CITY);
  /** Cadastro fiscal como estava quando a tela abriu: só o que mudar aqui é enviado. */
  const [openedFiscal, setOpenedFiscal] = useState<SanitizedFiscalConfigDTO | null>(null);
  const isCityLoaded = openedFiscal !== null;
  const [cityError, setCityError] = useState('');
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    if (mainSettings) {
      setStoreForm({
        storeName: mainSettings.storeName,
        cityUf: mainSettings.cityUf,
        cnpj: mainSettings.cnpj,
        stateRegistration: mainSettings.stateRegistration,
        taxRegime: mainSettings.taxRegime,
      });
    }
  }, [mainSettings]);

  /** A tela e a base de comparação mudam juntas: senão um valor antigo na tela pareceria uma alteração da pessoa. */
  const showFiscal = (config: SanitizedFiscalConfigDTO) => {
    setCity({ uf: config.uf, code: config.cityCode, name: config.cityName });
    setStoreForm((form) => ({ ...form, taxRegime: config.taxRegime, stateRegistration: config.stateRegistration }));
    setOpenedFiscal(config);
  };

  useEffect(() => {
    let isStale = false;
    fetchStoreFiscalConfig(storeId)
      .then(({ config }) => {
        if (isStale) return;
        showFiscal(config);
        setCityError('');
      })
      .catch((err: unknown) => {
        if (!isStale) setCityError(classifyError(err).userMessage);
      });
    return () => {
      isStale = true;
    };
  }, [storeId, loadAttempt]);

  const handleSaveStoreSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEditStore) return;
    setFeedback(null);
    setErrorBanner(null);
    if (!city.code) {
      setErrorBanner('Escolha o estado e o município da loja.');
      return;
    }
    setSaving(true);
    try {
      // CNPJ, inscrição, regime e município são gravados pelo servidor, que confere e usa os mesmos dados na nota.
      const { config } = await updateStoreFiscalConfig(storeId, {
        cnpj: storeForm.cnpj,
        ...(city.code !== openedFiscal?.cityCode ? { uf: city.uf, cityCode: city.code } : {}),
        ...(storeForm.stateRegistration !== openedFiscal?.stateRegistration ? { stateRegistration: storeForm.stateRegistration } : {}),
        ...(storeForm.taxRegime !== openedFiscal?.taxRegime ? { taxRegime: storeForm.taxRegime } : {}),
      });
      showFiscal(config);
      const settingsRef = doc(db, 'stores', storeId, 'settings', 'main');
      const existing = await trackedGetDoc(settingsRef, {
        module: 'SettingsAccessView',
        logicalPath: 'stores/{storeId}/settings/main',
      });
      const saved = existing.data();
      const payload = {
        ...Object.fromEntries(Object.entries(HIDDEN_SETTINGS).filter(([field]) => saved?.[field] === undefined)),
        storeName: storeForm.storeName,
        updatedByUid: actorUid,
      };

      if (existing.exists()) {
        await updateDoc(settingsRef, {
          ...payload,
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(settingsRef, {
          ...payload,
          cityUf: config.cityUf,
          cnpj: storeForm.cnpj,
          stateRegistration: config.stateRegistration,
          taxRegime: config.taxRegime,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      await setDoc(doc(db, 'stores', storeId, 'auditLogs', makeSafeId('audit')), {
        action: 'UPDATE_STORE_SETTINGS',
        entityType: 'storeSettings',
        entityId: 'main',
        summary: 'Dados cadastrais da loja atualizados.',
        actorUid,
        actorEmail,
        actorRole: effectiveRole,
        createdAt: serverTimestamp(),
      });
      invalidateStoreCatalogCache(storeId);
      const { suspendedReason } = config.automation.issue;
      setFeedback(
        suspendedReason
          ? `Configurações salvas. Atenção: a emissão automática de notas parou. ${suspendedReason}`
          : 'Configurações da unidade salvas com sucesso.',
      );
      await onRefresh();
    } catch (err) {
      setErrorBanner(classifyError(err).userMessage);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-[#2C3618] dark:text-[#F4F1E6]">
            Configurações e equipe
          </h1>
          <p className="mt-1 text-sm text-[#4E5C2E] dark:text-[#B4BEA3]">
            Dados da unidade, equipe e formas de pagamento.
          </p>
        </div>

        {onNavigate && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onNavigate('fiscal')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-3.5 py-2 text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#F1EBDB] dark:hover:bg-[#272E20] cursor-pointer whitespace-nowrap"
            >
              <FileSpreadsheet className="h-3.5 w-3.5 text-[#3D4C20] dark:text-[#A9C27B]" />
              Hub Fiscal
            </button>
            <button
              type="button"
              onClick={() => onNavigate('billing')}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3.5 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer whitespace-nowrap"
            >
              <CreditCard className="h-3.5 w-3.5" />
              Meu Plano e Faturamento
            </button>
          </div>
        )}
      </div>

      {feedback && (
        <div className="flex items-center gap-2 rounded-lg border border-[#556B2F]/30 bg-[#EBF0DB] dark:bg-[#232D1B] px-4 py-3 text-sm text-[#3D4C20] dark:text-[#C8DDA2]">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          {feedback}
        </div>
      )}

      {errorBanner && (
        <div className="flex items-center gap-2 rounded-lg border border-[#B55835]/30 bg-[#F8E9DF] dark:bg-[#341E17] px-4 py-3 text-sm text-[#964427] dark:text-[#F2A990]">
          <ShieldAlert className="h-4 w-4 shrink-0" />
          {errorBanner}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1 rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-1.5">
        {[
          { id: 'store', label: 'Dados da Loja & Tributação', icon: Store },
          { id: 'team', label: 'Equipe', icon: Users },
          { id: 'payments', label: 'Pagamentos', icon: CreditCard },
          { id: 'audit', label: 'Auditoria (Admin)', icon: ShieldCheck },
        ].map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id as SettingsTab)}
              className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                active
                  ? 'bg-[#3D4C20] text-[#FFFDF7]'
                  : 'text-[#4E5C2E] dark:text-[#B4BEA3] hover:bg-[#F1EBDB] dark:hover:bg-[#272E20]'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* ABA 1: Dados da Loja */}
      {activeTab === 'store' && (
        <div className="space-y-5">
          <StorefrontLinkCard
            storeId={storeId}
            storeName={storeForm.storeName || storeName}
          />
          <form
            onSubmit={handleSaveStoreSettings}
            className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-6 space-y-5"
          >
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                Nome da loja
              </label>
              <input
                type="text"
                disabled={!canEditStore}
                value={storeForm.storeName}
                onChange={(e) =>
                  setStoreForm({ ...storeForm, storeName: e.target.value })
                }
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-sm text-[#2C3618] dark:text-[#F4F1E6] disabled:opacity-60"
              />
            </div>
            <div>
              <div className="flex items-center justify-between gap-2">
                <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                  CNPJ
                </label>
                {isAdmin && storeForm.cnpj && (
                  <button
                    type="button"
                    onClick={handleRevealCnpjTemporarily}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#3D4C20] dark:text-[#A9C27B] hover:underline cursor-pointer"
                  >
                    {revealCnpj ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                    {revealCnpj ? 'Ocultar' : 'Revelar por 10s'}
                  </button>
                )}
              </div>
              {storeForm.cnpj && !revealCnpj ? (
                <div className="mt-1 flex items-center justify-between rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#F5F0E3] dark:bg-[#161A12] px-3 py-2 text-sm font-mono text-[#2C3618] dark:text-[#F4F1E6]">
                  <span>{maskCnpj(storeForm.cnpj)}</span>
                  <Lock className="h-3.5 w-3.5 text-[#5B673D]" />
                </div>
              ) : (
                <input
                  type="text"
                  disabled={!canEditStore}
                  value={storeForm.cnpj}
                  onChange={(e) =>
                    setStoreForm({ ...storeForm, cnpj: e.target.value })
                  }
                  placeholder="00.000.000/0001-00"
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-sm font-mono text-[#2C3618] dark:text-[#F4F1E6] disabled:opacity-60"
                />
              )}
            </div>
          </div>

          <div className="border-t border-[#DFD6BE] dark:border-[#323A27] pt-4">
            <CityPicker value={city} onChange={setCity} disabled={!canEditStore || !isCityLoaded} />
            <p className="mt-1 text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
              O estado define a SEFAZ e o ICMS das notas de produto. O município define o ISS e as regras da nota de serviço.
            </p>
            {cityError && (
              <p role="alert" className="mt-1 text-xs font-medium text-[#964427] dark:text-[#F2A990]">
                Não foi possível carregar o município da loja. {cityError}{' '}
                <button type="button" onClick={() => setLoadAttempt((n) => n + 1)} className="font-semibold underline cursor-pointer">
                  Tentar de novo
                </button>
              </p>
            )}
            {isCityLoaded && !city.code && (
              <p role="alert" className="mt-1 text-xs font-medium text-[#964427] dark:text-[#F2A990]">
                Escolha o município da loja. O cadastro atual{storeForm.cityUf ? ` ("${storeForm.cityUf}")` : ''} não aponta para um município da lista.
              </p>
            )}
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 border-t border-[#DFD6BE] dark:border-[#323A27] pt-4">
            <div>
              <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                Inscrição Estadual
              </label>
              <input
                type="text"
                disabled={!canEditStore}
                value={storeForm.stateRegistration}
                onChange={(e) =>
                  setStoreForm({
                    ...storeForm,
                    stateRegistration: e.target.value,
                  })
                }
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-xs font-mono text-[#2C3618] dark:text-[#F4F1E6]"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                Regime tributário
              </label>
              <select
                disabled={!canEditStore}
                value={storeForm.taxRegime}
                onChange={(e) =>
                  setStoreForm({
                    ...storeForm,
                    taxRegime: e.target.value as TaxRegime,
                  })
                }
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
              >
                <option value="simples_nacional">Simples Nacional</option>
                <option value="mei">MEI</option>
                <option value="regime_regular">Regime regular (Lucro Presumido ou Real)</option>
              </select>
              <p className="mt-1 text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                É o mesmo dado do Hub Fiscal e precisa ser igual ao cadastro na Receita Federal.
              </p>
            </div>
          </div>

          {canEditStore ? (
            <div className="flex justify-end border-t border-[#DFD6BE] dark:border-[#323A27] pt-4">
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg bg-[#3D4C20] px-5 py-2.5 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
              >
                {saving ? 'Salvando...' : 'Salvar configurações'}
              </button>
            </div>
          ) : (
            <p className="text-xs text-[#964427]">
              Somente Gerente ou Administrador podem alterar configurações da loja.
            </p>
          )}
          </form>
        </div>
      )}

      {activeTab === 'team' && (
        <TeamPanel
          storeId={storeId}
          members={usersList}
          invites={storeInvites}
          role={effectiveRole}
          actorUid={actorUid}
          seats={seats}
          onRefresh={onRefresh}
        />
      )}

      {/* ABA 3: Pagamentos */}
      {activeTab === 'payments' && (
        <div className="space-y-6">
          {!isAdmin ? (
            <div className="flex items-start gap-3 rounded-lg border border-[#B55835]/30 bg-[#F8E9DF] dark:bg-[#341E17] p-5 text-sm text-[#964427] dark:text-[#F2A990]">
              <Lock className="mt-0.5 h-5 w-5 shrink-0" />
              <div>
                <p className="font-semibold">Acesso restrito ao Proprietário / Admin</p>
                <p className="mt-1 text-xs">
                  O perfil atual ({ROLE_LABELS[effectiveRole]}) não tem permissão para alterar parâmetros de integração.
                </p>
              </div>
            </div>
          ) : (
            <PaymentGatewaySelectorPanel
              storeId={storeId}
              isAdmin={isAdmin}
              onChanged={onRefresh}
            />
          )}
        </div>
      )}

      {/* ABA 4: Auditoria */}
      {activeTab === 'audit' && (
        <div className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-6">
          {!isAdmin ? (
            <div className="flex items-center gap-2 text-sm text-[#964427]">
              <Lock className="h-4 w-4" />
              Registro de auditoria disponível apenas para o Administrador.
            </div>
          ) : auditLogs.length === 0 ? (
            <p className="text-sm text-[#4E5C2E] dark:text-[#B4BEA3]">
              Nenhum evento de auditoria registrado ainda.
            </p>
          ) : (
            <div className="divide-y divide-[#DFD6BE] dark:divide-[#323A27] text-xs">
              {auditLogs.map((log) => (
                <div
                  key={log.id}
                  className="flex items-start justify-between gap-4 py-3"
                >
                  <div>
                    <p className="font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                      {log.action} · {log.entityType}
                    </p>
                    <p className="mt-0.5 text-[#4E5C2E] dark:text-[#B4BEA3]">{log.summary}</p>
                  </div>
                  <span className="shrink-0 text-[#4E5C2E] dark:text-[#B4BEA3]">
                    {ROLE_LABELS[(log.actorRole as UserRole) || 'admin']}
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
