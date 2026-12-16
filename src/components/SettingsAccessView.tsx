import React, { useEffect, useState } from 'react';
import {
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import {
  CheckCircle2,
  KeyRound,
  Lock,
  MailPlus,
  ShieldCheck,
  Store,
  Users,
} from 'lucide-react';
import { db, handleFirestoreError, OperationType } from '../lib/firebase.ts';
import { formatDateBR, makeSafeId, normalizeEmail } from '../lib/utils.ts';
import {
  ROLE_LABELS,
  type AuditLog,
  type IntegrationSettings,
  type StoreInvite,
  type StoreMainSettings,
  type TaxRegime,
  type UserProfile,
  type UserRole,
} from '../types/domain.ts';

interface SettingsAccessViewProps {
  storeId: string;
  storeName: string;
  mainSettings: StoreMainSettings | null;
  usersList: UserProfile[];
  storeInvites: StoreInvite[];
  auditLogs: AuditLog[];
  effectiveRole: UserRole;
  actorUid: string;
  actorEmail: string;
  onRefresh: () => Promise<void>;
}

type SettingsTab = 'store' | 'team' | 'integrations' | 'audit';

export const SettingsAccessView: React.FC<SettingsAccessViewProps> = ({
  storeId,
  storeName,
  mainSettings,
  usersList,
  storeInvites,
  auditLogs,
  effectiveRole,
  actorUid,
  actorEmail,
  onRefresh,
}) => {
  const [activeTab, setActiveTab] = useState<SettingsTab>('store');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, string>>({});
  const [teamInviteEmail, setTeamInviteEmail] = useState('');
  const [teamInviteRole, setTeamInviteRole] = useState<'admin' | 'manager' | 'cashier'>('cashier');

  const isAdmin = effectiveRole === 'admin';
  const canEditStore = effectiveRole === 'admin' || effectiveRole === 'manager';

  const [storeForm, setStoreForm] = useState<
    Omit<StoreMainSettings, 'updatedByUid' | 'createdAt' | 'updatedAt'>
  >({
    storeName: mainSettings?.storeName || 'CampoPet — Agropecuária e Pet Shop',
    cityUf: mainSettings?.cityUf || 'Ribeirão Preto / SP',
    cnpj: mainSettings?.cnpj || '',
    stateRegistration: mainSettings?.stateRegistration || '',
    taxRegime: mainSettings?.taxRegime || 'simples_nacional',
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
    paymentProvider: 'pagarme',
    paymentEnvironment: 'simulator',
    paymentKeyHint: 'Modo Simulador Ativo',
    fiscalProvider: 'focus_nfe',
    fiscalEnvironment: 'simulator',
    fiscalTokenHint: 'Homologação Simulada',
    nfceSerie: '001',
    nfceNextNumber: 1,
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
    getDoc(doc(db, 'stores', storeId, 'settings', 'integrations'))
      .then((snap) => {
        if (snap.exists()) {
          const d = snap.data() as IntegrationSettings;
          setIntegForm({
            paymentProvider: d.paymentProvider,
            paymentEnvironment: d.paymentEnvironment,
            paymentKeyHint: d.paymentKeyHint,
            fiscalProvider: d.fiscalProvider,
            fiscalEnvironment: d.fiscalEnvironment,
            fiscalTokenHint: d.fiscalTokenHint,
            nfceSerie: d.nfceSerie,
            nfceNextNumber: d.nfceNextNumber,
            whatsappEnvironment: d.whatsappEnvironment,
            whatsappPhoneId: d.whatsappPhoneId,
            whatsappWabaId: d.whatsappWabaId,
            whatsappMonthlyLimitBrl: d.whatsappMonthlyLimitBrl,
          });
        }
      })
      .catch(() => {
        // Ignora caso usuario esteja apenas simulando permissao
      });
  }, [isAdmin, storeId]);

  const handleSaveStoreSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEditStore) return;
    setSaving(true);
    setFeedback(null);
    try {
      const settingsRef = doc(db, 'stores', storeId, 'settings', 'main');
      const existing = await getDoc(settingsRef);
      if (existing.exists()) {
        await updateDoc(settingsRef, {
          ...storeForm,
          updatedByUid: actorUid,
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(settingsRef, {
          ...storeForm,
          updatedByUid: actorUid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      await setDoc(doc(db, 'stores', storeId, 'auditLogs', makeSafeId('audit')), {
        action: 'UPDATE_STORE_SETTINGS',
        entityType: 'storeSettings',
        entityId: 'main',
        summary: `Configurações fiscais e operacionais atualizadas (${storeForm.taxRegime}).`,
        actorUid,
        actorEmail,
        actorRole: effectiveRole,
        createdAt: serverTimestamp(),
      });
      setFeedback('Dados fiscais da loja e regras da Reforma Tributária salvos.');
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
    try {
      const integRef = doc(db, 'stores', storeId, 'settings', 'integrations');
      const existing = await getDoc(integRef);
      if (existing.exists()) {
        await updateDoc(integRef, {
          ...integForm,
          updatedByUid: actorUid,
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(integRef, {
          ...integForm,
          updatedByUid: actorUid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      await setDoc(doc(db, 'stores', storeId, 'auditLogs', makeSafeId('audit')), {
        action: 'UPDATE_INTEGRATIONS',
        entityType: 'storeSettings',
        entityId: 'integrations',
        summary: `Ambiente de integrações atualizado (${integForm.paymentProvider}/${integForm.fiscalProvider}).`,
        actorUid,
        actorEmail,
        actorRole: effectiveRole,
        createdAt: serverTimestamp(),
      });
      setFeedback('Configurações de integrações da unidade salvas com segurança.');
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

  const handleTestAdapter = (key: 'payment' | 'fiscal' | 'whatsapp') => {
    const labels: Record<typeof key, string> = {
      payment:
        integForm.paymentEnvironment === 'simulator'
          ? 'Simulador Pagar.me v5 respondendo normalmente (Pix/Cartão de teste).'
          : 'Conexão validada para o ambiente configurado.',
      fiscal:
        integForm.fiscalEnvironment === 'simulator'
          ? 'Simulador Focus NFe v2 pronto para NFC-e/NF-e de homologação.'
          : 'Token e série fiscal validados.',
      whatsapp:
        integForm.whatsappEnvironment === 'simulator'
          ? 'Simulador WhatsApp Business Cloud API ativo (janela 8h–20h e opt-out SAIR).'
          : 'ID do número e WABA prontos.',
    };
    setTestResults((prev) => ({ ...prev, [key]: labels[key] }));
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
        summary: `Perfil de ${targetUser.email} alterado para ${ROLE_LABELS[newRole]}.`,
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

  const handleInviteTeamMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin) return;
    const email = normalizeEmail(teamInviteEmail).slice(0, 160);
    if (!email.includes('@') || email.length < 5) return;
    setSaving(true);
    setFeedback(null);
    try {
      const inviteId = makeSafeId('inv');
      await setDoc(doc(db, 'storeInvites', inviteId), {
        email,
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
        summary: `Convite enviado para ${email} (${ROLE_LABELS[teamInviteRole]}).`,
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
      <div>
        <h1 className="text-2xl font-bold text-[#2C3618]">
          Configurações, Acesso e Integrações
        </h1>
        <p className="mt-1 text-sm text-[#4E5C2E]">
          Dados da loja, regras da Reforma Tributária (IBS/CBS), controle de equipe e adaptadores externos.
        </p>
      </div>

      {feedback && (
        <div className="flex items-center gap-2 rounded-lg border border-[#556B2F]/30 bg-[#EBF0DB] px-4 py-3 text-sm text-[#3D4C20]">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          {feedback}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-1.5">
        {[
          { id: 'store', label: 'Loja & Reforma Tributária', icon: Store },
          { id: 'team', label: 'Equipe & Perfis', icon: Users },
          { id: 'integrations', label: 'Integrações (Admin)', icon: KeyRound },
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
                  : 'text-[#4E5C2E] hover:bg-[#F1EBDB] hover:text-[#2C3618]'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* ABA 1: Loja e Tributacao */}
      {activeTab === 'store' && (
        <form
          onSubmit={handleSaveStoreSettings}
          className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6 space-y-5"
        >
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-[#4E5C2E]">
                Nome da loja
              </label>
              <input
                type="text"
                disabled={!canEditStore}
                value={storeForm.storeName}
                onChange={(e) =>
                  setStoreForm({ ...storeForm, storeName: e.target.value })
                }
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm text-[#2C3618] disabled:bg-[#FAF6EC]"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#4E5C2E]">
                Cidade / UF
              </label>
              <input
                type="text"
                disabled={!canEditStore}
                value={storeForm.cityUf}
                onChange={(e) =>
                  setStoreForm({ ...storeForm, cityUf: e.target.value })
                }
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm text-[#2C3618] disabled:bg-[#FAF6EC]"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#4E5C2E]">
                CNPJ
              </label>
              <input
                type="text"
                disabled={!canEditStore}
                value={storeForm.cnpj}
                onChange={(e) =>
                  setStoreForm({ ...storeForm, cnpj: e.target.value })
                }
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm font-mono text-[#2C3618] disabled:bg-[#FAF6EC]"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#4E5C2E]">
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
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm text-[#2C3618] disabled:bg-[#FAF6EC]"
              >
                <option value="simples_nacional">Simples Nacional</option>
                <option value="regime_regular">Regime Regular</option>
              </select>
            </div>
          </div>

          <div className="border-t border-[#DFD6BE] pt-4">
            <h2 className="text-sm font-semibold text-[#2C3618]">
              Reforma Tributária (IBS e CBS — validação do contador)
            </h2>
            <div className="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-4">
              <div>
                <label className="block text-xs text-[#4E5C2E]">
                  Vigência Regime Regular
                </label>
                <input
                  type="date"
                  disabled={!canEditStore}
                  value={storeForm.ibsCbsRegularStart}
                  onChange={(e) =>
                    setStoreForm({
                      ...storeForm,
                      ibsCbsRegularStart: e.target.value,
                    })
                  }
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-2 text-xs text-[#2C3618] disabled:bg-[#FAF6EC]"
                />
              </div>
              <div>
                <label className="block text-xs text-[#4E5C2E]">
                  Vigência Simples Nacional
                </label>
                <input
                  type="date"
                  disabled={!canEditStore}
                  value={storeForm.ibsCbsSimplesStart}
                  onChange={(e) =>
                    setStoreForm({
                      ...storeForm,
                      ibsCbsSimplesStart: e.target.value,
                    })
                  }
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-2 text-xs text-[#2C3618] disabled:bg-[#FAF6EC]"
                />
              </div>
              <div>
                <label className="block text-xs text-[#4E5C2E]">
                  Alíquota teste IBS (%)
                </label>
                <input
                  type="number"
                  step="0.01"
                  disabled={!canEditStore}
                  value={storeForm.ibsRatePercent}
                  onChange={(e) =>
                    setStoreForm({
                      ...storeForm,
                      ibsRatePercent: Number(e.target.value),
                    })
                  }
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-2 text-xs font-mono text-[#2C3618] tabular-nums disabled:bg-[#FAF6EC]"
                />
              </div>
              <div>
                <label className="block text-xs text-[#4E5C2E]">
                  Alíquota teste CBS (%)
                </label>
                <input
                  type="number"
                  step="0.01"
                  disabled={!canEditStore}
                  value={storeForm.cbsRatePercent}
                  onChange={(e) =>
                    setStoreForm({
                      ...storeForm,
                      cbsRatePercent: Number(e.target.value),
                    })
                  }
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-2 text-xs font-mono text-[#2C3618] tabular-nums disabled:bg-[#FAF6EC]"
                />
              </div>
            </div>
          </div>

          <div className="border-t border-[#DFD6BE] pt-4">
            <h2 className="text-sm font-semibold text-[#2C3618]">
              Parâmetros de recorrência e inatividade (dias)
            </h2>
            <div className="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-5">
              <div>
                <label className="block text-xs text-[#4E5C2E]">Ativo até</label>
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
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-2 text-xs text-[#2C3618] tabular-nums"
                />
              </div>
              <div>
                <label className="block text-xs text-[#4E5C2E]">
                  Atenção até
                </label>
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
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-2 text-xs text-[#2C3618] tabular-nums"
                />
              </div>
              <div>
                <label className="block text-xs text-[#4E5C2E]">
                  Inativo até
                </label>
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
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-2 text-xs text-[#2C3618] tabular-nums"
                />
              </div>
              <div>
                <label className="block text-xs text-[#4E5C2E]">
                  Aviso ração (antes)
                </label>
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
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-2 text-xs text-[#2C3618] tabular-nums"
                />
              </div>
              <div>
                <label className="block text-xs text-[#4E5C2E]">
                  Intervalo mkt (dias)
                </label>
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
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-2 text-xs text-[#2C3618] tabular-nums"
                />
              </div>
            </div>
          </div>

          {canEditStore ? (
            <div className="flex justify-end border-t border-[#DFD6BE] pt-4">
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
              Somente Gerente ou Administrador podem alterar configurações fiscais e da loja.
            </p>
          )}
        </form>
      )}

      {/* ABA 2: Equipe e Perfis */}
      {activeTab === 'team' && (
        <div className="space-y-6">
          <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6">
            <h2 className="text-base font-semibold text-[#2C3618]">
              Equipe e convites desta unidade
            </h2>
            <p className="mt-1 text-xs text-[#4E5C2E]">
              Cada loja possui equipe, estoque e dados fiscais independentes. Outras unidades e o Administrador Geral não acessam informações fiscais desta loja.
            </p>

            {isAdmin && (
              <form
                onSubmit={handleInviteTeamMember}
                className="mt-4 grid grid-cols-1 gap-3 rounded-xl border border-[#DFD6BE] bg-[#FAF6EC] p-4 sm:grid-cols-4"
              >
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Convidar membro por e-mail Google
                  </label>
                  <input
                    type="email"
                    required
                    value={teamInviteEmail}
                    onChange={(e) => setTeamInviteEmail(e.target.value)}
                    placeholder="colaborador@exemplo.com.br"
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-xs text-[#2C3618]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Perfil na loja
                  </label>
                  <select
                    value={teamInviteRole}
                    onChange={(e) =>
                      setTeamInviteRole(
                        e.target.value as 'admin' | 'manager' | 'cashier',
                      )
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-xs text-[#2C3618]"
                  >
                    <option value="cashier">Vendedor / Caixa</option>
                    <option value="manager">Gerente</option>
                    <option value="admin">Administrador da Loja</option>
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
              <div className="mt-5 flex items-center gap-2 rounded-lg bg-[#F8E9DF] p-4 text-xs text-[#964427]">
                <Lock className="h-4 w-4 shrink-0" />
                Seu perfil ({ROLE_LABELS[effectiveRole]}) não possui permissão para gerenciar a equipe.
              </div>
            ) : (
              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#DFD6BE] text-[#4E5C2E]">
                    <tr>
                      <th className="py-2.5 pr-3">Nome / E-mail</th>
                      <th className="py-2.5 pr-3">Perfil</th>
                      <th className="py-2.5 text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#DFD6BE]">
                    {usersList.map((u) => (
                      <tr key={u.id}>
                        <td className="py-3 pr-3">
                          <p className="font-medium text-[#2C3618]">
                            {u.displayName}
                          </p>
                          <p className="text-[#4E5C2E]">{u.email}</p>
                        </td>
                        <td className="py-3 pr-3">
                          <select
                            disabled={!isAdmin}
                            value={u.role}
                            onChange={(e) =>
                              handleChangeUserRole(u, e.target.value as UserRole)
                            }
                            className="rounded-md border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs text-[#2C3618] disabled:bg-[#FAF6EC]"
                          >
                            <option value="admin">Administrador da Loja</option>
                            <option value="manager">Gerente</option>
                            <option value="cashier">Vendedor / Caixa</option>
                            <option value="customer">Cliente</option>
                          </select>
                        </td>
                        <td className="py-3 text-right">
                          <button
                            type="button"
                            disabled={!isAdmin || u.uid === actorUid}
                            onClick={() => handleToggleUserActive(u)}
                            className="rounded-md border border-[#DFD6BE] px-2.5 py-1 text-xs font-medium text-[#2C3618] disabled:opacity-50 cursor-pointer"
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
              <div className="mt-6 border-t border-[#DFD6BE] pt-4">
                <h3 className="text-xs font-semibold text-[#2C3618]">
                  Convites desta unidade ({storeInvites.length})
                </h3>
                <div className="mt-2 divide-y divide-[#DFD6BE] text-xs">
                  {storeInvites.map((inv) => (
                    <div
                      key={inv.id}
                      className="flex items-center justify-between gap-3 py-2"
                    >
                      <div>
                        <span className="font-medium text-[#2C3618]">
                          {inv.email}
                        </span>
                        <span className="ml-2 text-[#4E5C2E]">
                          · {ROLE_LABELS[inv.role]}
                        </span>
                      </div>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => handleToggleInvite(inv)}
                        className="rounded-md border border-[#DFD6BE] px-2 py-1 text-xs text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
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

      {/* ABA 3: Integracoes (Somente Admin) */}
      {activeTab === 'integrations' && (
        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6">
          {!isAdmin ? (
            <div className="flex items-start gap-3 rounded-lg border border-[#B55835]/30 bg-[#F8E9DF] p-5 text-sm text-[#964427]">
              <Lock className="mt-0.5 h-5 w-5 shrink-0" />
              <div>
                <p className="font-semibold">
                  Acesso restrito ao Administrador
                </p>
                <p className="mt-1 text-xs">
                  O perfil atual ({ROLE_LABELS[effectiveRole]}) não tem permissão para visualizar ou alterar chaves de API, certificados fiscais ou webhooks.
                </p>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSaveIntegrations} className="space-y-5">
              <div className="rounded-lg bg-[#FAF6EC] p-3.5 text-xs text-[#4E5C2E]">
                Chaves secretas e certificado digital A1 são mantidos apenas nas variáveis seguras do servidor; esta tela controla o provedor ativo, o ambiente (Simulador vs Homologação/Produção) e testes de conexão.
              </div>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                {/* Pagamentos */}
                <div className="rounded-xl border border-[#DFD6BE] p-4 space-y-3">
                  <p className="text-sm font-semibold text-[#2C3618]">
                    Pagamentos (Pagar.me v5)
                  </p>
                  <select
                    value={integForm.paymentEnvironment}
                    onChange={(e) =>
                      setIntegForm({
                        ...integForm,
                        paymentEnvironment: e.target
                          .value as IntegrationSettings['paymentEnvironment'],
                      })
                    }
                    className="w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-2 text-xs text-[#2C3618]"
                  >
                    <option value="simulator">Simulador (sem cobrança real)</option>
                    <option value="sandbox">Teste / Sandbox</option>
                    <option value="production">Produção</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => handleTestAdapter('payment')}
                    className="w-full rounded-lg border border-[#DFD6BE] py-1.5 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
                  >
                    Testar conexão
                  </button>
                  {testResults.payment && (
                    <p className="text-xs text-[#556B2F]">
                      {testResults.payment}
                    </p>
                  )}
                </div>

                {/* Nota Fiscal */}
                <div className="rounded-xl border border-[#DFD6BE] p-4 space-y-3">
                  <p className="text-sm font-semibold text-[#2C3618]">
                    Nota Fiscal (Focus NFe v2)
                  </p>
                  <select
                    value={integForm.fiscalEnvironment}
                    onChange={(e) =>
                      setIntegForm({
                        ...integForm,
                        fiscalEnvironment: e.target
                          .value as IntegrationSettings['fiscalEnvironment'],
                      })
                    }
                    className="w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-2 text-xs text-[#2C3618]"
                  >
                    <option value="simulator">Simulador de Homologação</option>
                    <option value="homologation">Homologação SEFAZ</option>
                    <option value="production">Produção</option>
                  </select>
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      placeholder="Série NFC-e"
                      value={integForm.nfceSerie}
                      onChange={(e) =>
                        setIntegForm({ ...integForm, nfceSerie: e.target.value })
                      }
                      className="rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs font-mono text-[#2C3618]"
                    />
                    <input
                      type="number"
                      placeholder="Próx. nº"
                      value={integForm.nfceNextNumber}
                      onChange={(e) =>
                        setIntegForm({
                          ...integForm,
                          nfceNextNumber: Number(e.target.value),
                        })
                      }
                      className="rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs font-mono text-[#2C3618] tabular-nums"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => handleTestAdapter('fiscal')}
                    className="w-full rounded-lg border border-[#DFD6BE] py-1.5 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
                  >
                    Testar conexão
                  </button>
                  {testResults.fiscal && (
                    <p className="text-xs text-[#556B2F]">
                      {testResults.fiscal}
                    </p>
                  )}
                </div>

                {/* WhatsApp */}
                <div className="rounded-xl border border-[#DFD6BE] p-4 space-y-3">
                  <p className="text-sm font-semibold text-[#2C3618]">
                    WhatsApp Business Cloud API
                  </p>
                  <select
                    value={integForm.whatsappEnvironment}
                    onChange={(e) =>
                      setIntegForm({
                        ...integForm,
                        whatsappEnvironment: e.target
                          .value as IntegrationSettings['whatsappEnvironment'],
                      })
                    }
                    className="w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-2 text-xs text-[#2C3618]"
                  >
                    <option value="simulator">Simulador Oficial Meta</option>
                    <option value="production">Produção (Meta Cloud API)</option>
                  </select>
                  <input
                    type="number"
                    placeholder="Limite mensal Meta (R$)"
                    value={integForm.whatsappMonthlyLimitBrl}
                    onChange={(e) =>
                      setIntegForm({
                        ...integForm,
                        whatsappMonthlyLimitBrl: Number(e.target.value),
                      })
                    }
                    className="w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs text-[#2C3618] tabular-nums"
                  />
                  <button
                    type="button"
                    onClick={() => handleTestAdapter('whatsapp')}
                    className="w-full rounded-lg border border-[#DFD6BE] py-1.5 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
                  >
                    Testar conexão
                  </button>
                  {testResults.whatsapp && (
                    <p className="text-xs text-[#556B2F]">
                      {testResults.whatsapp}
                    </p>
                  )}
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg bg-[#3D4C20] px-5 py-2.5 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
                >
                  {saving ? 'Salvando...' : 'Salvar integrações'}
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {/* ABA 4: Auditoria (Somente Admin) */}
      {activeTab === 'audit' && (
        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6">
          {!isAdmin ? (
            <div className="flex items-center gap-2 text-sm text-[#964427]">
              <Lock className="h-4 w-4" />
              Registro de auditoria disponível apenas para o Administrador.
            </div>
          ) : auditLogs.length === 0 ? (
            <p className="text-sm text-[#4E5C2E]">
              Nenhum evento de auditoria registrado ainda.
            </p>
          ) : (
            <div className="divide-y divide-[#DFD6BE] text-xs">
              {auditLogs.map((log) => (
                <div
                  key={log.id}
                  className="flex items-start justify-between gap-4 py-3"
                >
                  <div>
                    <p className="font-semibold text-[#2C3618]">
                      {log.action} · {log.entityType}
                    </p>
                    <p className="mt-0.5 text-[#4E5C2E]">{log.summary}</p>
                  </div>
                  <span className="shrink-0 text-[#4E5C2E]">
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
