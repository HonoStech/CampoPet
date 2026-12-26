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
  MailPlus,
  ShieldAlert,
  ShieldCheck,
  Store,
  Users,
} from 'lucide-react';
import { Eye, EyeOff } from 'lucide-react';
import { invalidateStoreCatalogCache } from '../lib/catalogCache.ts';
import { db, handleFirestoreError, OperationType } from '../lib/firebase.ts';
import { maskCnpj } from '../lib/masking.ts';
import { trackedGetDoc } from '../lib/queryMetrics.ts';
import { PaymentGatewaySelectorPanel } from './PaymentGatewaySelectorPanel.tsx';
import { StorefrontLinkCard } from './StorefrontLinkCard.tsx';
import { makeSafeId, normalizeEmail } from '../lib/utils.ts';
import {
  ROLE_LABELS,
  type AuditLog,
  type IntegrationSettings,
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
  maxUsersQuota?: number; // -1 = ilimitado
  actorUid: string;
  actorEmail: string;
  onNavigate?: (section: 'fiscal' | 'billing') => void;
  onRefresh: () => Promise<void>;
}

type SettingsTab = 'store' | 'team' | 'integrations' | 'audit';

export const SettingsAccessView: React.FC<SettingsAccessViewProps> = ({
  storeId,
  storeName,
  currentStore,
  mainSettings,
  usersList,
  storeInvites,
  auditLogs,
  effectiveRole,
  maxUsersQuota = 5,
  actorUid,
  actorEmail,
  onNavigate,
  onRefresh,
}) => {
  const [activeTab, setActiveTab] = useState<SettingsTab>('store');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [teamInviteEmail, setTeamInviteEmail] = useState('');
  const [teamInviteRole, setTeamInviteRole] = useState<
    'admin' | 'manager' | 'cashier' | 'stockist'
  >('cashier');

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

  const [storeForm, setStoreForm] = useState<
    Omit<StoreMainSettings, 'updatedByUid' | 'createdAt' | 'updatedAt'>
  >({
    storeName:
      mainSettings?.storeName || currentStore?.name || 'CampoPet — Agropecuária e Pet Shop',
    cityUf: mainSettings?.cityUf || currentStore?.cityUf || 'Ribeirão Preto / SP',
    cnpj: mainSettings?.cnpj || currentStore?.cnpj || '',
    stateRegistration: mainSettings?.stateRegistration || currentStore?.stateRegistration || '',
    taxRegime: mainSettings?.taxRegime || currentStore?.taxRegime || 'simples_nacional',
    inactivityActiveDays: mainSettings?.inactivityActiveDays ?? 30,
    inactivityAttentionDays: mainSettings?.inactivityAttentionDays ?? 60,
    inactivityInactiveDays: mainSettings?.inactivityInactiveDays ?? 120,
    feedAlertDaysBefore: mainSettings?.feedAlertDaysBefore ?? 5,
    marketingCooldownDays: mainSettings?.marketingCooldownDays ?? 15,
    ibsCbsRegularStart: mainSettings?.ibsCbsRegularStart || '2026-08-03',
    ibsCbsSimplesStart: mainSettings?.ibsCbsSimplesStart || '2027-03-01',
    ibsRatePercent: mainSettings?.ibsRatePercent ?? 0.1,
    cbsRatePercent: mainSettings?.cbsRatePercent ?? 0.9,
  });

  const [integForm, setIntegForm] = useState<
    Omit<IntegrationSettings, 'updatedByUid' | 'createdAt' | 'updatedAt'>
  >({
    fiscalProvider: 'notaas',
    fiscalEnvironment: 'simulator',
    fiscalTokenHint: 'Provisionado no servidor da plataforma (Notaas SaaS)',
    nfceSerie: '001',
    nfceNextNumber: 1,
    nfeSerie: '001',
    nfeNextNumber: 1,
    cscId: '000001',
    whatsappEnvironment: 'simulator',
    whatsappPhoneId: '',
    whatsappWabaId: '',
    whatsappMonthlyLimitBrl: 350,
  });

  useEffect(() => {
    if (mainSettings) {
      setStoreForm({
        storeName: mainSettings.storeName,
        cityUf: mainSettings.cityUf,
        cnpj: mainSettings.cnpj,
        stateRegistration: mainSettings.stateRegistration,
        taxRegime: mainSettings.taxRegime,
        inactivityActiveDays: mainSettings.inactivityActiveDays,
        inactivityAttentionDays: mainSettings.inactivityAttentionDays,
        inactivityInactiveDays: mainSettings.inactivityInactiveDays,
        feedAlertDaysBefore: mainSettings.feedAlertDaysBefore,
        marketingCooldownDays: mainSettings.marketingCooldownDays,
        ibsCbsRegularStart: mainSettings.ibsCbsRegularStart,
        ibsCbsSimplesStart: mainSettings.ibsCbsSimplesStart,
        ibsRatePercent: mainSettings.ibsRatePercent,
        cbsRatePercent: mainSettings.cbsRatePercent,
      });
    }
  }, [mainSettings]);

  useEffect(() => {
    if (!isAdmin || !storeId) return;
    let cancelled = false;
    trackedGetDoc(doc(db, 'stores', storeId, 'settings', 'integrations'), {
      module: 'SettingsAccessView',
      logicalPath: 'stores/{storeId}/settings/integrations',
    })
      .then((snap) => {
        if (cancelled) return;
        if (snap.exists()) {
          const d = snap.data() as IntegrationSettings;
          setIntegForm({
            fiscalProvider: d.fiscalProvider || 'notaas',
            fiscalEnvironment: d.fiscalEnvironment || 'simulator',
            fiscalTokenHint: d.fiscalTokenHint || '',
            nfceSerie: d.nfceSerie || '001',
            nfceNextNumber: d.nfceNextNumber ?? 1,
            nfeSerie: d.nfeSerie || '001',
            nfeNextNumber: d.nfeNextNumber ?? 1,
            cscId: d.cscId || '000001',
            whatsappEnvironment: d.whatsappEnvironment || 'simulator',
            whatsappPhoneId: d.whatsappPhoneId || '',
            whatsappWabaId: d.whatsappWabaId || '',
            whatsappMonthlyLimitBrl: d.whatsappMonthlyLimitBrl ?? 350,
          });
        }
      })
      .catch(() => {
        // Ignora quando em preview
      });
    return () => {
      cancelled = true;
    };
  }, [isAdmin, storeId]);

  const handleSaveStoreSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEditStore) return;
    setSaving(true);
    setFeedback(null);
    setErrorBanner(null);
    try {
      const settingsRef = doc(db, 'stores', storeId, 'settings', 'main');
      const existing = await trackedGetDoc(settingsRef, {
        module: 'SettingsAccessView',
        logicalPath: 'stores/{storeId}/settings/main',
      });
      const payload = {
        storeName: storeForm.storeName,
        cityUf: storeForm.cityUf,
        cnpj: storeForm.cnpj,
        stateRegistration: storeForm.stateRegistration,
        taxRegime: storeForm.taxRegime,
        inactivityActiveDays: Number(storeForm.inactivityActiveDays),
        inactivityAttentionDays: Number(storeForm.inactivityAttentionDays),
        inactivityInactiveDays: Number(storeForm.inactivityInactiveDays),
        feedAlertDaysBefore: Number(storeForm.feedAlertDaysBefore),
        marketingCooldownDays: Number(storeForm.marketingCooldownDays),
        ibsCbsRegularStart: storeForm.ibsCbsRegularStart,
        ibsCbsSimplesStart: storeForm.ibsCbsSimplesStart,
        ibsRatePercent: Number(storeForm.ibsRatePercent),
        cbsRatePercent: Number(storeForm.cbsRatePercent),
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
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      await setDoc(doc(db, 'stores', storeId, 'auditLogs', makeSafeId('audit')), {
        action: 'UPDATE_STORE_SETTINGS',
        entityType: 'storeSettings',
        entityId: 'main',
        summary: `Parâmetros cadastrais e de recorrência da loja atualizados.`,
        actorUid,
        actorEmail,
        actorRole: effectiveRole,
        createdAt: serverTimestamp(),
      });
      invalidateStoreCatalogCache(storeId);
      setFeedback('Configurações da unidade salvas com sucesso.');
      await onRefresh();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `stores/${storeId}/settings/main`);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveIntegrations = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin) return;
    setSaving(true);
    setFeedback(null);
    setErrorBanner(null);
    try {
      const integRef = doc(db, 'stores', storeId, 'settings', 'integrations');
      const existing = await trackedGetDoc(integRef, {
        module: 'SettingsAccessView',
        logicalPath: 'stores/{storeId}/settings/integrations',
      });
      const payload = {
        fiscalProvider: integForm.fiscalProvider,
        fiscalEnvironment: integForm.fiscalEnvironment,
        fiscalTokenHint: integForm.fiscalTokenHint,
        nfceSerie: integForm.nfceSerie,
        nfceNextNumber: Number(integForm.nfceNextNumber),
        nfeSerie: integForm.nfeSerie || '001',
        nfeNextNumber: Number(integForm.nfeNextNumber || 1),
        cscId: integForm.cscId || '000001',
        whatsappEnvironment: integForm.whatsappEnvironment,
        whatsappPhoneId: integForm.whatsappPhoneId,
        whatsappWabaId: integForm.whatsappWabaId,
        whatsappMonthlyLimitBrl: Number(integForm.whatsappMonthlyLimitBrl),
        updatedByUid: actorUid,
      };
      if (existing.exists()) {
        await updateDoc(integRef, {
          ...payload,
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(integRef, {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      await setDoc(doc(db, 'stores', storeId, 'auditLogs', makeSafeId('audit')), {
        action: 'UPDATE_INTEGRATIONS',
        entityType: 'storeSettings',
        entityId: 'integrations',
        summary: `Parâmetros Notaas (${integForm.fiscalEnvironment}) e WhatsApp atualizados.`,
        actorUid,
        actorEmail,
        actorRole: effectiveRole,
        createdAt: serverTimestamp(),
      });
      setFeedback('Parâmetros fiscais e WhatsApp salvos.');
    } catch (err) {
      handleFirestoreError(
        err,
        OperationType.WRITE,
        `stores/${storeId}/settings/integrations`,
      );
    } finally {
      setSaving(false);
    }
  };

  const handleChangeUserRole = async (
    targetUser: UserProfile,
    newRole: UserRole,
  ) => {
    if (!isAdmin || newRole === 'super_admin') return;
    try {
      await updateDoc(doc(db, 'users', targetUser.id), {
        role: newRole,
        updatedAt: serverTimestamp(),
      });
      await setDoc(doc(db, 'stores', storeId, 'auditLogs', makeSafeId('audit')), {
        action: 'CHANGE_USER_ROLE',
        entityType: 'users',
        entityId: targetUser.id,
        summary: `Perfil alterado para ${ROLE_LABELS[newRole]}.`,
        actorUid,
        actorEmail,
        actorRole: effectiveRole,
        createdAt: serverTimestamp(),
      });
      setFeedback(`Perfil de ${targetUser.displayName} atualizado.`);
      await onRefresh();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${targetUser.id}`);
    }
  };

  const handleToggleUserActive = async (targetUser: UserProfile) => {
    if (!isAdmin || targetUser.uid === actorUid) return;
    try {
      await updateDoc(doc(db, 'users', targetUser.id), {
        active: !targetUser.active,
        updatedAt: serverTimestamp(),
      });
      await onRefresh();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${targetUser.id}`);
    }
  };

  const activeUsersCount = usersList.filter((u) => u.active).length;

  const handleInviteTeamMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin) return;
    setErrorBanner(null);
    setFeedback(null);

    if (maxUsersQuota !== -1 && activeUsersCount >= maxUsersQuota) {
      setErrorBanner(
        `Limite de usuários do plano atingido (${activeUsersCount}/${maxUsersQuota}). Faça upgrade em "Meu Plano e Faturamento" para adicionar mais membros.`,
      );
      return;
    }

    const email = normalizeEmail(teamInviteEmail).slice(0, 160);
    if (!email.includes('@') || email.length < 5) return;
    setSaving(true);
    try {
      const inviteId = makeSafeId('inv');
      await setDoc(doc(db, 'storeInvites', inviteId), {
        email,
        organizationId: currentStore?.organizationId || '',
        storeId,
        storeName: storeName || mainSettings?.storeName || 'Unidade CampoPet',
        role: teamInviteRole,
        active: true,
        createdByUid: actorUid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await setDoc(doc(db, 'stores', storeId, 'auditLogs', makeSafeId('audit')), {
        action: 'CREATE_TEAM_INVITE',
        entityType: 'storeInvites',
        entityId: inviteId,
        summary: `Convite criado para colaborador (${ROLE_LABELS[teamInviteRole]}).`,
        actorUid,
        actorEmail,
        actorRole: effectiveRole,
        createdAt: serverTimestamp(),
      });
      setTeamInviteEmail('');
      setFeedback(`Convite criado para ${email}.`);
      await onRefresh();
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'storeInvites');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleInvite = async (inv: StoreInvite) => {
    if (!isAdmin) return;
    setSaving(true);
    try {
      await updateDoc(doc(db, 'storeInvites', inv.id), {
        active: !inv.active,
        updatedAt: serverTimestamp(),
      });
      await onRefresh();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `storeInvites/${inv.id}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-[#2C3618] dark:text-[#F4F1E6]">
            Configurações, Equipe &amp; Parâmetros
          </h1>
          <p className="mt-1 text-sm text-[#4E5C2E] dark:text-[#B4BEA3]">
            Dados da unidade, matriz de permissões RBAC e parâmetros Notaas / Pagamentos.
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
              Hub Fiscal Notaas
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
          { id: 'team', label: 'Equipe & RBAC', icon: Users },
          { id: 'integrations', label: 'Parâmetros Notaas & Pagamentos', icon: FileSpreadsheet },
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
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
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
              <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                Cidade / UF
              </label>
              <input
                type="text"
                disabled={!canEditStore}
                value={storeForm.cityUf}
                onChange={(e) =>
                  setStoreForm({ ...storeForm, cityUf: e.target.value })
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
                <option value="regime_regular">Regime Regular</option>
              </select>
              <p className="mt-1 text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                Se o Hub Fiscal já foi configurado, as notas usam o regime definido lá.
              </p>
            </div>
          </div>

          <div className="border-t border-[#DFD6BE] dark:border-[#323A27] pt-4">
            <h2 className="text-sm font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
              Parâmetros de recorrência e inatividade (dias)
            </h2>
            <div className="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-5">
              <div>
                <label className="block text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">Ativo até</label>
                <input
                  type="number"
                  disabled={!canEditStore}
                  value={storeForm.inactivityActiveDays}
                  onChange={(e) =>
                    setStoreForm({
                      ...storeForm,
                      inactivityActiveDays: Number(e.target.value),
                    })
                  }
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6] tabular-nums"
                />
              </div>
              <div>
                <label className="block text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">Atenção até</label>
                <input
                  type="number"
                  disabled={!canEditStore}
                  value={storeForm.inactivityAttentionDays}
                  onChange={(e) =>
                    setStoreForm({
                      ...storeForm,
                      inactivityAttentionDays: Number(e.target.value),
                    })
                  }
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6] tabular-nums"
                />
              </div>
              <div>
                <label className="block text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">Inativo até</label>
                <input
                  type="number"
                  disabled={!canEditStore}
                  value={storeForm.inactivityInactiveDays}
                  onChange={(e) =>
                    setStoreForm({
                      ...storeForm,
                      inactivityInactiveDays: Number(e.target.value),
                    })
                  }
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6] tabular-nums"
                />
              </div>
              <div>
                <label className="block text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">Aviso ração (antes)</label>
                <input
                  type="number"
                  disabled={!canEditStore}
                  value={storeForm.feedAlertDaysBefore}
                  onChange={(e) =>
                    setStoreForm({
                      ...storeForm,
                      feedAlertDaysBefore: Number(e.target.value),
                    })
                  }
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6] tabular-nums"
                />
              </div>
              <div>
                <label className="block text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">Intervalo mkt (dias)</label>
                <input
                  type="number"
                  disabled={!canEditStore}
                  value={storeForm.marketingCooldownDays}
                  onChange={(e) =>
                    setStoreForm({
                      ...storeForm,
                      marketingCooldownDays: Number(e.target.value),
                    })
                  }
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6] tabular-nums"
                />
              </div>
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

      {/* ABA 2: Equipe e Matriz RBAC */}
      {activeTab === 'team' && (
        <div className="space-y-6">
          <div className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-6 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                  Equipe, Convites &amp; Perfis RBAC
                </h2>
                <p className="mt-0.5 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                  O plano Essential e Pro liberam controle granular com 4 perfis operacionais (Proprietário, Gerente, Operador de Caixa e Estoquista).
                </p>
              </div>
              <span className="font-mono text-xs font-semibold text-[#3D4C20] dark:text-[#A9C27B] tabular-nums">
                Usuários ativos: {activeUsersCount} /{' '}
                {maxUsersQuota === -1 ? 'Ilimitado' : maxUsersQuota}
              </span>
            </div>

            {/* Matriz RBAC resumida */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-4 text-xs">
              {[
                {
                  role: 'Proprietário / Admin',
                  scope: 'PDV, Estoque, Fiscal, Financeiro, Plano & Equipe',
                },
                {
                  role: 'Gerente',
                  scope: 'PDV, Estoque, Fiscal, Financeiro & Transferências',
                },
                {
                  role: 'Operador de Caixa',
                  scope: 'PDV Balcão, Abertura/Fechamento de Caixa & Pedidos',
                },
                {
                  role: 'Estoquista',
                  scope: 'Catálogo, XML Fornecedor, Lotes FEFO & Granel',
                },
              ].map((item) => (
                <div
                  key={item.role}
                  className="rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FAF6EC] dark:bg-[#161A12] p-3"
                >
                  <p className="font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                    {item.role}
                  </p>
                  <p className="mt-1 text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                    {item.scope}
                  </p>
                </div>
              ))}
            </div>

            {isAdmin && (
              <form
                onSubmit={handleInviteTeamMember}
                className="grid grid-cols-1 gap-3 rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FAF6EC] dark:bg-[#161A12] p-4 sm:grid-cols-4"
              >
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                    Convidar membro por e-mail Google
                  </label>
                  <input
                    type="email"
                    required
                    value={teamInviteEmail}
                    onChange={(e) => setTeamInviteEmail(e.target.value)}
                    placeholder="colaborador@exemplo.com.br"
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                    Perfil na loja
                  </label>
                  <select
                    value={teamInviteRole}
                    onChange={(e) =>
                      setTeamInviteRole(
                        e.target.value as 'admin' | 'manager' | 'cashier' | 'stockist',
                      )
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                  >
                    <option value="cashier">Operador de Caixa</option>
                    <option value="stockist">Estoquista</option>
                    <option value="manager">Gerente</option>
                    <option value="admin">Proprietário / Admin</option>
                  </select>
                </div>
                <div className="flex items-end">
                  <button
                    type="submit"
                    disabled={saving}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#3D4C20] px-3 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
                  >
                    <MailPlus className="h-3.5 w-3.5" />
                    Enviar convite
                  </button>
                </div>
              </form>
            )}

            {!canEditStore ? (
              <div className="flex items-center gap-2 rounded-lg bg-[#F8E9DF] dark:bg-[#341E17] p-4 text-xs text-[#964427] dark:text-[#F2A990]">
                <Lock className="h-4 w-4 shrink-0" />
                Seu perfil ({ROLE_LABELS[effectiveRole]}) não possui permissão para gerenciar a equipe.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#DFD6BE] dark:border-[#323A27] text-[#4E5C2E] dark:text-[#B4BEA3]">
                    <tr>
                      <th className="py-2.5 pr-3">Nome / E-mail</th>
                      <th className="py-2.5 pr-3">Perfil</th>
                      <th className="py-2.5 text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#DFD6BE] dark:divide-[#323A27]">
                    {usersList.map((u) => (
                      <tr key={u.id}>
                        <td className="py-3 pr-3">
                          <p className="font-medium text-[#2C3618] dark:text-[#F4F1E6]">
                            {u.displayName}
                          </p>
                          <p className="text-[#4E5C2E] dark:text-[#B4BEA3]">{u.email}</p>
                        </td>
                        <td className="py-3 pr-3">
                          <select
                            disabled={!isAdmin}
                            value={u.role}
                            onChange={(e) =>
                              handleChangeUserRole(u, e.target.value as UserRole)
                            }
                            className="rounded-md border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-1.5 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                          >
                            <option value="admin">Proprietário / Admin</option>
                            <option value="manager">Gerente</option>
                            <option value="cashier">Operador de Caixa</option>
                            <option value="stockist">Estoquista</option>
                            <option value="customer">Cliente</option>
                          </select>
                        </td>
                        <td className="py-3 text-right">
                          <button
                            type="button"
                            disabled={!isAdmin || u.uid === actorUid}
                            onClick={() => handleToggleUserActive(u)}
                            className="rounded-md border border-[#DFD6BE] dark:border-[#323A27] px-2.5 py-1 text-xs font-medium text-[#2C3618] dark:text-[#F4F1E6] disabled:opacity-50 cursor-pointer"
                          >
                            {u.active ? 'Ativo' : 'Inativo'}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {isAdmin && storeInvites.length > 0 && (
              <div className="border-t border-[#DFD6BE] dark:border-[#323A27] pt-4">
                <h3 className="text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                  Convites desta unidade ({storeInvites.length})
                </h3>
                <div className="mt-2 divide-y divide-[#DFD6BE] dark:divide-[#323A27] text-xs">
                  {storeInvites.map((inv) => (
                    <div
                      key={inv.id}
                      className="flex items-center justify-between gap-3 py-2"
                    >
                      <div>
                        <span className="font-medium text-[#2C3618] dark:text-[#F4F1E6]">
                          {inv.email}
                        </span>
                        <span className="ml-2 text-[#4E5C2E] dark:text-[#B4BEA3]">
                          · {ROLE_LABELS[inv.role]}
                        </span>
                      </div>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => handleToggleInvite(inv)}
                        className="rounded-md border border-[#DFD6BE] dark:border-[#323A27] px-2 py-1 text-xs text-[#2C3618] dark:text-[#F4F1E6] cursor-pointer"
                      >
                        {inv.active ? 'Ativo' : 'Revogado'}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ABA 3: Integracoes Notaas & Pagamentos */}
      {activeTab === 'integrations' && (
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
            <>
              <PaymentGatewaySelectorPanel
                storeId={storeId}
                isAdmin={isAdmin}
                onChanged={onRefresh}
              />

              <form
                onSubmit={handleSaveIntegrations}
                className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-6 space-y-5"
              >
              <div className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] p-4 space-y-3 max-w-xl">
                <p className="flex items-center gap-2 text-sm font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                  <FileSpreadsheet className="h-4 w-4 text-[#3D4C20] dark:text-[#A9C27B]" />
                  Provedor Fiscal Multi-CNPJ (Notaas & NNotas)
                </p>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <select
                    value={integForm.fiscalProvider}
                    onChange={(e) =>
                      setIntegForm({
                        ...integForm,
                        fiscalProvider: e.target
                          .value as IntegrationSettings['fiscalProvider'],
                      })
                    }
                    className="w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                  >
                    <option value="notaas">Notaas</option>
                    <option value="nnotas">NNotas</option>
                    <option value="none">Desativado</option>
                  </select>
                  <select
                    value={integForm.fiscalEnvironment}
                    onChange={(e) =>
                      setIntegForm({
                        ...integForm,
                        fiscalEnvironment: e.target
                          .value as IntegrationSettings['fiscalEnvironment'],
                      })
                    }
                    className="w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
                  >
                    <option value="simulator">Homologação Local (Sandbox)</option>
                    <option value="homologation">SEFAZ Homologação</option>
                    <option value="production">SEFAZ Produção</option>
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">Série NFC-e</label>
                    <input
                      type="text"
                      value={integForm.nfceSerie}
                      onChange={(e) =>
                        setIntegForm({ ...integForm, nfceSerie: e.target.value })
                      }
                      className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-1.5 text-xs font-mono text-[#2C3618] dark:text-[#F4F1E6]"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">Próx. nº NFC-e</label>
                    <input
                      type="number"
                      value={integForm.nfceNextNumber}
                      onChange={(e) =>
                        setIntegForm({
                          ...integForm,
                          nfceNextNumber: Number(e.target.value),
                        })
                      }
                      className="mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-1.5 text-xs font-mono text-[#2C3618] dark:text-[#F4F1E6] tabular-nums"
                    />
                  </div>
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg bg-[#3D4C20] px-5 py-2.5 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
                >
                  {saving ? 'Salvando...' : 'Salvar parâmetros de integração'}
                </button>
              </div>
            </form>
            </>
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
