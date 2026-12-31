import React, { useEffect, useState } from 'react';
import { doc, getDoc, serverTimestamp, writeBatch, type WriteBatch } from 'firebase/firestore';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  CreditCard,
  Eye,
  EyeOff,
  Inbox,
  KeyRound,
  MailPlus,
  PauseCircle,
  Pencil,
  Phone,
  PlayCircle,
  Plus,
  Presentation,
  RefreshCw,
  Search,
  ShieldCheck,
  ShoppingBag,
  Store,
  Users,
  X,
} from 'lucide-react';
import {
  fetchPlatformSecurity,
  fetchSuperAdminLeads,
  resetAllApiKeysViaServer,
  updateSuperAdminLeadStatus,
  type PlatformContactLead,
} from '../lib/apiClient.ts';
import { CityPicker, EMPTY_CITY, cityLabel } from './CityPicker.tsx';
import { ContractingAdminPanel } from './contracting/ContractingAdminPanel.tsx';
import { classifyError } from '../lib/errorHandling.ts';
import { db } from '../lib/firebase.ts';
import { countLabel } from '../lib/pagedList.ts';
import { statusAfterReactivation, statusFromForm } from '../lib/storeStatus.ts';
import type { PlatformList, usePlatformLists } from '../hooks/usePlatformLists.ts';
import { formatCnpj } from '../lib/fiscalIdentifiers.ts';
import { maskEmail, maskPhone } from '../lib/masking.ts';
import { usePrivacy } from './Privacy.tsx';
import { addPlatformAudit } from '../lib/platformAudit.ts';
import { PLAN_CATALOG } from '../lib/plans.ts';
import { BrandLogo } from './BrandLogo.tsx';
import { PlatformSecurityPanel } from './PlatformSecurityPanel.tsx';
import { formatBRL, makeSafeId, normalizeEmail } from '../lib/utils.ts';
import {
  DEMO_STORE_ID,
  ROLE_LABELS,
  STORE_PLAN_LABELS,
  STORE_STATUS_LABELS,
  type OrganizationSubscription,
  type StoreInvite,
  type StorePlan,
  type StoreStatus,
  type StoreTenant,
  type UserProfile,
  type UserRole,
} from '../types/domain.ts';

interface SuperAdminViewProps {
  stores: StoreTenant[];
  invites: StoreInvite[];
  usersList: UserProfile[];
  /** O que falta carregar das listas, e por que falhou. */
  paging?: Pick<ReturnType<typeof usePlatformLists>, 'hasMore' | 'loadingMore' | 'loadMore' | 'error'>;
  actorUid: string;
  onRefresh: () => Promise<void>;
  onOpenDemoStore: () => Promise<void>;
  onOpenCustomerDemo: () => Promise<void>;
  openingDemo: boolean;
}

type SuperTab = 'stores' | 'access' | 'contracting' | 'campopet' | 'security';

const ALL_LOADED: NonNullable<SuperAdminViewProps['paging']> = {
  hasMore: { stores: false, invites: false, users: false },
  loadingMore: null,
  loadMore: async () => undefined,
  error: null,
};

const EMPTY_STORE_FORM = {
  name: '',
  city: EMPTY_CITY,
  status: 'trial' as StoreStatus,
  plan: 'essential' as StorePlan,
  ownerName: '',
  ownerEmail: '',
  contactPhone: '',
  maxUsers: 5,
  autoInviteOwner: true,
};

export const SuperAdminView: React.FC<SuperAdminViewProps> = ({
  stores,
  invites,
  usersList,
  paging = ALL_LOADED,
  actorUid,
  onRefresh,
  onOpenDemoStore,
  onOpenCustomerDemo,
  openingDemo,
}) => {
  const { hasMore } = paging;
  const privacy = usePrivacy();
  const [activeTab, setActiveTab] = useState<SuperTab>('stores');
  // Sem o código obrigatório, o banco não entrega as lojas: a pessoa cai na aba em que resolve isso.
  useEffect(() => {
    fetchPlatformSecurity()
      .then(({ isRequired, hasSecondFactor }) => {
        if (isRequired && !hasSecondFactor) setActiveTab('security');
      })
      .catch(() => undefined);
  }, []);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | StoreStatus>('ALL');
  const [saving, setSaving] = useState(false);
  const [revealedStoreId, setRevealedStoreId] = useState<string | null>(null);

  const handleRevealStorePii = (targetStoreId: string) => {
    if (revealedStoreId === targetStoreId) {
      setRevealedStoreId(null);
      return;
    }
    setRevealedStoreId(targetStoreId);
    window.setTimeout(() => {
      setRevealedStoreId((curr) => (curr === targetStoreId ? null : curr));
    }, 10_000);
  };
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Aba CampoPet: contatos comerciais + reset de chaves de API
  const [leads, setLeads] = useState<PlatformContactLead[]>([]);
  const [contactEmail, setContactEmail] = useState('');
  const [loadingLeads, setLoadingLeads] = useState(false);
  const [leadsLoaded, setLeadsLoaded] = useState(false);
  const [updatingLeadId, setUpdatingLeadId] = useState<string | null>(null);
  const [confirmResetStep, setConfirmResetStep] = useState(false);
  const [resettingKeys, setResettingKeys] = useState(false);

  // Modal de criacao / edicao de loja
  const [showStoreModal, setShowStoreModal] = useState(false);
  const [editingStore, setEditingStore] = useState<StoreTenant | null>(null);
  const [storeForm, setStoreForm] = useState(EMPTY_STORE_FORM);

  const demoStore = stores.find((s) => s.id === DEMO_STORE_ID || s.isDemo);
  const realStores = stores.filter((s) => s.id !== DEMO_STORE_ID && !s.isDemo);

  // Formulario de convite de administrador / membro da loja
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteStoreId, setInviteStoreId] = useState(
    realStores[0]?.id || stores[0]?.id || '',
  );
  const [inviteRole, setInviteRole] = useState<StoreInvite['role']>('admin');

  const storeUsers = usersList.filter((u) => u.role !== 'super_admin');
  const activeStoresCount = realStores.filter((s) => s.status === 'active').length;
  const trialOrSuspendedCount = realStores.filter((s) => s.status !== 'active').length;
  const isUsedInvite = (invite: StoreInvite) => Boolean(invite.acceptedByUid) || usersList.some((u) => u.inviteId === invite.id);
  const activeInvitesCount = invites.filter((i) => i.active && !isUsedInvite(i)).length;

  const filteredStores = realStores.filter((s) => {
    if (statusFilter !== 'ALL' && s.status !== statusFilter) return false;
    const q = searchTerm.trim().toLowerCase();
    if (!q) return true;
    return (
      s.name.toLowerCase().includes(q) ||
      s.cityUf.toLowerCase().includes(q) ||
      s.ownerName.toLowerCase().includes(q) ||
      s.ownerEmail.toLowerCase().includes(q)
    );
  });

  /** Aviso de lista cortada, com o botão que traz o resto. */
  const moreButton = (list: PlatformList, count: number, noun: string, note = '') =>
    hasMore[list] && (
      <div className="mt-3 flex flex-wrap items-center justify-center gap-3 text-xs text-[#4E5C2E]">
        <span>
          Só {count} {noun} na tela. Há mais.{note}
        </span>
        <button
          type="button"
          disabled={paging.loadingMore !== null}
          onClick={() => void paging.loadMore(list)}
          className="rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-1.5 font-medium text-[#2C3618] hover:bg-[#F1EBDB] disabled:opacity-60 cursor-pointer"
        >
          {paging.loadingMore === list ? 'Carregando...' : 'Carregar mais'}
        </button>
      </div>
    );

  const openNewStoreModal = () => {
    setEditingStore(null);
    setStoreForm(EMPTY_STORE_FORM);
    setErrorMsg(null);
    setShowStoreModal(true);
  };

  const openEditStoreModal = (store: StoreTenant) => {
    setEditingStore(store);
    setStoreForm({
      name: store.name,
      city: EMPTY_CITY,
      status: store.status,
      plan: store.plan,
      ownerName: store.ownerName,
      ownerEmail: store.ownerEmail,
      contactPhone: store.contactPhone,
      maxUsers: store.maxUsers,
      autoInviteOwner: false,
    });
    setErrorMsg(null);
    setShowStoreModal(true);
  };

  const handleSaveStore = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setFeedback(null);

    const name = storeForm.name.trim().slice(0, 120);
    // Depois de criada, quem troca o município é a própria loja: ele muda as regras da nota.
    const cityUf = editingStore ? editingStore.cityUf : cityLabel(storeForm.city);
    const ownerName = storeForm.ownerName.trim().slice(0, 120);
    const ownerEmail = normalizeEmail(storeForm.ownerEmail).slice(0, 160);
    const contactPhone = storeForm.contactPhone.trim().slice(0, 30);
    const maxUsers = Math.min(500, Math.max(1, Number(storeForm.maxUsers) || 5));

    if (name.length < 2 || cityUf.length < 2) {
      setErrorMsg('Informe o nome da loja e escolha o município.');
      return;
    }
    if (ownerName.length < 2 || !ownerEmail.includes('@')) {
      setErrorMsg('Informe o nome e o e-mail Google válido do responsável pela loja.');
      return;
    }

    setSaving(true);
    try {
      if (editingStore) {
        const batch = writeBatch(db);
        const changedStatus = statusFromForm(editingStore.status, storeForm.status);
        batch.update(doc(db, 'stores', editingStore.id), {
          name,
          ...changedStatus,
          ownerName,
          ownerEmail,
          contactPhone,
          updatedAt: serverTimestamp(),
        });
        addPlatformAudit(batch, {
          action: 'store.update',
          entityType: 'store',
          entityId: editingStore.id,
          summary: `Cadastro de "${name}" alterado, situação ${STORE_STATUS_LABELS[changedStatus.status ?? editingStore.status]}`,
        });
        await batch.commit();
        setFeedback(`Unidade "${name}" atualizada com sucesso.`);
      } else {
        const storeId = makeSafeId('loja');
        const batch = writeBatch(db);
        batch.set(doc(db, 'stores', storeId), {
          name,
          cityUf,
          status: storeForm.status,
          plan: storeForm.plan,
          ownerName,
          ownerEmail,
          contactPhone,
          maxUsers,
          createdByUid: actorUid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        addPlatformAudit(batch, {
          action: 'store.create',
          entityType: 'store',
          entityId: storeId,
          summary: `Loja "${name}" criada no plano ${STORE_PLAN_LABELS[storeForm.plan]}`,
        });
        if (storeForm.autoInviteOwner) addInvite(batch, ownerEmail, { id: storeId, name }, 'admin');
        await batch.commit();

        setInviteStoreId(storeId);
        setFeedback(
          storeForm.autoInviteOwner
            ? `Loja "${name}" criada, com o convite de administrador para ${ownerEmail}. O sistema não envia e-mail: avise a pessoa.`
            : `Loja "${name}" criada com sucesso.`,
        );
      }

      setShowStoreModal(false);
      await onRefresh();
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setSaving(false);
    }
  };

  /** Na loja nova, entra no lote que a cria: uma falha no meio não deixa a loja sem o convite do dono. */
  const addInvite = (batch: WriteBatch, email: string, store: Pick<StoreTenant, 'id' | 'name'>, role: StoreInvite['role']) => {
    const inviteId = makeSafeId('inv');
    batch.set(doc(db, 'storeInvites', inviteId), {
      email,
      storeId: store.id,
      storeName: store.name,
      role,
      active: true,
      createdByUid: actorUid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    addPlatformAudit(batch, {
      action: 'invite.create',
      entityType: 'storeInvite',
      entityId: inviteId,
      summary: `Convite de ${ROLE_LABELS[role]} em "${store.name}" para ${email}`,
    });
  };

  const readStatusToRestore = async (store: StoreTenant): Promise<StoreStatus> => {
    if (!store.organizationId) return statusAfterReactivation(undefined);
    const subscription = await getDoc(doc(db, 'organizations', store.organizationId, 'subscriptions', 'current'));
    return statusAfterReactivation(subscription.data() as OrganizationSubscription | undefined);
  };

  const handleToggleStoreStatus = async (store: StoreTenant) => {
    setErrorMsg(null);
    setFeedback(null);
    const isSuspending = store.status !== 'suspended';
    // O contrato promete explicar o motivo e dar prazo (cláusula 19.2).
    const reason =
      isSuspending
        ? (window.prompt(`Por que suspender "${store.name}"? Escreva o motivo e o prazo para corrigir. O proprietário lê este texto.`) ?? '').trim()
        : '';
    if (isSuspending && reason.length < 10) {
      setErrorMsg('A loja não foi suspensa. Escreva o motivo e o prazo para corrigir.');
      return;
    }
    setSaving(true);
    try {
      const nextStatus = isSuspending ? 'suspended' : await readStatusToRestore(store);
      const reactivated = `reativada, com a situação "${STORE_STATUS_LABELS[nextStatus]}"`;
      const batch = writeBatch(db);
      batch.update(doc(db, 'stores', store.id), {
        status: nextStatus,
        suspensionReason: reason.slice(0, 500),
        updatedAt: serverTimestamp(),
      });
      addPlatformAudit(batch, {
        action: 'store.status',
        entityType: 'store',
        entityId: store.id,
        summary: isSuspending ? `Loja "${store.name}" suspensa: ${reason}` : `Loja "${store.name}" ${reactivated}`,
      });
      await batch.commit();
      setFeedback(
        isSuspending
          ? `Unidade "${store.name}" suspensa.`
          : `Unidade "${store.name}" ${reactivated}.`,
      );
      await onRefresh();
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setSaving(false);
    }
  };

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setFeedback(null);

    const email = normalizeEmail(inviteEmail).slice(0, 160);
    const targetStore = stores.find((s) => s.id === (inviteStoreId || stores[0]?.id));
    if (!targetStore) {
      setErrorMsg('Cadastre e selecione uma loja antes de enviar o convite.');
      return;
    }
    if (!email.includes('@') || email.length < 5) {
      setErrorMsg('Informe um e-mail Google válido para o convite.');
      return;
    }

    setSaving(true);
    try {
      const batch = writeBatch(db);
      addInvite(batch, email, targetStore, inviteRole);
      await batch.commit();
      setInviteEmail('');
      setFeedback(
        `Convite criado para ${privacy.email(email)} acessar "${targetStore.name}" como ${ROLE_LABELS[inviteRole]}.`,
      );
      await onRefresh();
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setSaving(false);
    }
  };

  const handleToggleInviteActive = async (inv: StoreInvite) => {
    setErrorMsg(null);
    setFeedback(null);
    setSaving(true);
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'storeInvites', inv.id), { active: !inv.active, updatedAt: serverTimestamp() });
      addPlatformAudit(batch, {
        action: 'invite.status',
        entityType: 'storeInvite',
        entityId: inv.id,
        summary: `Convite de ${inv.email} em "${inv.storeName}" ${inv.active ? 'cancelado' : 'reaberto'}`,
      });
      await batch.commit();
      await onRefresh();
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateUserStoreOrRole = async (
    targetUser: UserProfile,
    updates: Partial<Pick<UserProfile, 'storeId' | 'role' | 'active'>>,
  ) => {
    if (targetUser.role === 'super_admin') return;
    setSaving(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const next = {
        role: updates.role ?? targetUser.role,
        storeId: updates.storeId ?? targetUser.storeId,
        active: updates.active ?? targetUser.active,
      };
      const batch = writeBatch(db);
      batch.update(doc(db, 'users', targetUser.id), { ...next, updatedAt: serverTimestamp() });
      addPlatformAudit(batch, {
        action: 'user.access',
        entityType: 'user',
        entityId: targetUser.id,
        summary: `Acesso de ${targetUser.email}: ${ROLE_LABELS[next.role]}, loja ${next.storeId || 'nenhuma'}, ${next.active ? 'ativo' : 'bloqueado'}`,
      });
      await batch.commit();
      setFeedback(`Acesso de ${targetUser.displayName} atualizado.`);
      await onRefresh();
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setSaving(false);
    }
  };

  const openQuickInviteForStore = (store: StoreTenant) => {
    setInviteStoreId(store.id);
    setInviteEmail(store.ownerEmail || '');
    setInviteRole('admin');
    setActiveTab('access');
  };

  const loadLeads = async () => {
    setLoadingLeads(true);
    setErrorMsg(null);
    try {
      const res = await fetchSuperAdminLeads();
      setLeads(res.leads);
      setContactEmail(res.contactEmail);
      setLeadsLoaded(true);
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Não foi possível carregar os contatos comerciais CampoPet.',
      );
    } finally {
      setLoadingLeads(false);
    }
  };

  const handleOpenCampoPetTab = () => {
    setActiveTab('campopet');
    if (!leadsLoaded) {
      void loadLeads();
    }
  };

  const handleLeadStatusChange = async (
    leadId: string,
    status: 'novo' | 'contatado' | 'fechado',
  ) => {
    setUpdatingLeadId(leadId);
    setErrorMsg(null);
    try {
      await updateSuperAdminLeadStatus(leadId, status);
      setLeads((prev) =>
        prev.map((lead) => (lead.id === leadId ? { ...lead, status } : lead)),
      );
      setFeedback('Status do contato atualizado.');
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Erro ao atualizar status do contato.',
      );
    } finally {
      setUpdatingLeadId(null);
    }
  };

  const handleResetAllApiKeys = async () => {
    setResettingKeys(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const result = await resetAllApiKeysViaServer();
      setConfirmResetStep(false);
      setFeedback(
        `Chaves resetadas com sucesso: ${result.clearedSecretsCount} credencial(is) Mercado Pago removida(s), ${result.resetIntegrationsCount} configuração(ões) limpa(s) e ${result.revokedApiKeysCount} chave(s) de API revogada(s).`,
      );
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Não foi possível resetar as chaves de API.',
      );
    } finally {
      setResettingKeys(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-3">
            <BrandLogo size="sm" />
            <h1 className="text-2xl font-bold text-[#2C3618]">
              Gestão das Lojas
            </h1>
          </div>
          <p className="mt-1 text-sm text-[#4E5C2E]">
            Administração central de unidades assinantes e liberação de administradores de loja.
          </p>
        </div>

        <button
          type="button"
          onClick={openNewStoreModal}
          className="inline-flex items-center gap-2 rounded-lg bg-[#3D4C20] px-4 py-2.5 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus className="h-4 w-4" />
          Nova loja
        </button>
      </div>

      {/* Aviso permanente de isolamento fiscal e de estoque */}
      <div className="flex items-start gap-3 rounded-xl border border-[#556B2F]/30 bg-[#EBF0DB] p-4 text-xs text-[#2C3618]">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#3D4C20]" />
        <div>
          <p className="font-semibold text-[#3D4C20]">
            Isolamento operacional e de assinaturas garantido
          </p>
          <p className="mt-0.5 text-[#4E5C2E]">
            O perfil de Administrador Geral gerencia exclusivamente o cadastro e o status das lojas usuárias. Faturamento SaaS da plataforma, emissão fiscal por CNPJ, estoque, lotes FEFO, clientes e vendas permanecem isolados dentro de cada organização e unidade.
          </p>
        </div>
      </div>

      {feedback && (
        <div className="flex items-center gap-2 rounded-lg border border-[#556B2F]/30 bg-[#EBF0DB] px-4 py-3 text-sm text-[#3D4C20]">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          {feedback}
        </div>
      )}

      {errorMsg && (
        <div className="rounded-lg border border-[#B55835]/30 bg-[#F8E9DF] px-4 py-3 text-sm text-[#964427]">
          {errorMsg}
        </div>
      )}

      {/* Na aba Segurança a pessoa resolve a falta do código, que é o motivo mais comum desta falha. */}
      {paging.error && activeTab !== 'security' && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#B55835]/30 bg-[#F8E9DF] px-4 py-3 text-sm text-[#964427]">
          <span>Não foi possível carregar as listas. {paging.error}</span>
          <button type="button" onClick={() => void onRefresh()} className="font-semibold underline cursor-pointer">
            Tentar de novo
          </button>
        </div>
      )}

      {/* Loja Demonstracao para apresentacao comercial */}
      <div className="flex flex-col gap-4 rounded-xl border border-[#556B2F]/40 bg-[#FFFDF7] p-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm font-bold text-[#3D4C20]">
            <Presentation className="h-4 w-4 shrink-0" />
            <span>Loja Demonstração (Apresentação aos Lojistas)</span>
          </div>
          <p className="text-xs text-[#4E5C2E] max-w-2xl">
            Ambiente fictício isolado ({DEMO_STORE_ID}) com catálogo completo, venda a granel por quilo, lotes FEFO, importação XML, clientes/pets/propriedade rural e receita SIPEAGRO.{' '}
            {demoStore
              ? 'Pronta para demonstração imediata e reinicialização a qualquer momento.'
              : 'Será criada automaticamente ao abrir pela primeira vez.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {demoStore && (
            <button
              type="button"
              onClick={() => openQuickInviteForStore(demoStore)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer whitespace-nowrap"
            >
              <MailPlus className="h-3.5 w-3.5" />
              Convidar para testar
            </button>
          )}
          <button
            type="button"
            disabled={openingDemo}
            onClick={() => onOpenCustomerDemo()}
            className="inline-flex items-center gap-2 rounded-lg border border-[#3D4C20] bg-[#FAF6EC] px-4 py-2.5 text-xs font-semibold text-[#3D4C20] hover:bg-[#EBF0DB] disabled:opacity-60 transition-colors cursor-pointer whitespace-nowrap"
          >
            <ShoppingBag className="h-4 w-4" />
            Abrir Cliente Demonstração
          </button>
          <button
            type="button"
            disabled={openingDemo}
            onClick={() => onOpenDemoStore()}
            className="inline-flex items-center gap-2 rounded-lg bg-[#964427] px-4 py-2.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#7D381F] disabled:opacity-60 transition-colors cursor-pointer whitespace-nowrap"
          >
            <Presentation className="h-4 w-4" />
            {openingDemo ? 'Preparando demonstração...' : 'Abrir Loja Demonstração'}
          </button>
        </div>
      </div>

      {/* KPIs da plataforma (apenas lojas assinantes reais) */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          <p className="text-xs font-medium text-[#4E5C2E]">Lojas cadastradas</p>
          <p className="mt-2 text-2xl font-bold text-[#2C3618] tabular-nums">
            {countLabel(realStores.length, hasMore.stores)}
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E]">Unidades assinantes</p>
        </div>

        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          <p className="text-xs font-medium text-[#4E5C2E]">Lojas ativas</p>
          <p className="mt-2 text-2xl font-bold text-[#3D4C20] tabular-nums">
            {countLabel(activeStoresCount, hasMore.stores)}
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E]">Operando normalmente</p>
        </div>

        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          <p className="text-xs font-medium text-[#4E5C2E]">Em teste ou suspensas</p>
          <p className="mt-2 text-2xl font-bold text-[#2C3618] tabular-nums">
            {countLabel(trialOrSuspendedCount, hasMore.stores)}
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E]">Acompanhamento comercial</p>
        </div>

        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          <p className="text-xs font-medium text-[#4E5C2E]">Usuários e convites</p>
          <p className="mt-2 text-2xl font-bold text-[#2C3618] tabular-nums">
            {countLabel(storeUsers.length, hasMore.users)}
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E] tabular-nums">
            {countLabel(activeInvitesCount, hasMore.invites)} convites ativos
          </p>
        </div>
      </div>

      {/* Navegacao interna */}
      <div className="flex flex-wrap items-center gap-1 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-1.5">
        <button
          type="button"
          onClick={() => setActiveTab('stores')}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
            activeTab === 'stores'
              ? 'bg-[#3D4C20] text-[#FFFDF7]'
              : 'text-[#4E5C2E] hover:bg-[#F1EBDB] hover:text-[#2C3618]'
          }`}
        >
          <Building2 className="h-3.5 w-3.5" />
          Lojas usuárias ({countLabel(realStores.length, hasMore.stores)})
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('access')}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
            activeTab === 'access'
              ? 'bg-[#3D4C20] text-[#FFFDF7]'
              : 'text-[#4E5C2E] hover:bg-[#F1EBDB] hover:text-[#2C3618]'
          }`}
        >
          <Users className="h-3.5 w-3.5" />
          Administradores &amp; Convites
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('contracting')}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
            activeTab === 'contracting'
              ? 'bg-[#3D4C20] text-[#FFFDF7]'
              : 'text-[#4E5C2E] hover:bg-[#F1EBDB] hover:text-[#2C3618]'
          }`}
        >
          <CreditCard className="h-3.5 w-3.5" />
          Contratação e cobrança
        </button>
        <button
          type="button"
          onClick={handleOpenCampoPetTab}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
            activeTab === 'campopet'
              ? 'bg-[#3D4C20] text-[#FFFDF7]'
              : 'text-[#4E5C2E] hover:bg-[#F1EBDB] hover:text-[#2C3618]'
          }`}
        >
          <Inbox className="h-3.5 w-3.5" />
          CampoPet{leads.length > 0 ? ` (${leads.length})` : ''}
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('security')}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
            activeTab === 'security'
              ? 'bg-[#3D4C20] text-[#FFFDF7]'
              : 'text-[#4E5C2E] hover:bg-[#F1EBDB] hover:text-[#2C3618]'
          }`}
        >
          <KeyRound className="h-3.5 w-3.5" />
          Segurança
        </button>
      </div>

      {/* ABA 1: Lojas usuarias */}
      {activeTab === 'stores' && (
        <div className="space-y-4">
          <div className="flex flex-col gap-3 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#687745]" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Buscar por nome da loja, cidade/UF, responsável ou e-mail..."
                className="w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] py-2 pl-9 pr-3 text-sm text-[#2C3618] placeholder:text-[#687745]"
              />
            </div>
            <select
              value={statusFilter}
              onChange={(e) =>
                setStatusFilter(e.target.value as 'ALL' | StoreStatus)
              }
              className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-sm text-[#2C3618]"
            >
              <option value="ALL">Todos os status</option>
              <option value="active">Ativas</option>
              <option value="trial">Em teste</option>
              <option value="suspended">Suspensas</option>
            </select>
          </div>

          {filteredStores.length === 0 && (paging.error || realStores.length > 0 || hasMore.stores) ? (
            <p className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center text-sm text-[#4E5C2E]">
              {paging.error ? 'As lojas não carregaram.' : 'Nenhuma loja encontrada com essa busca.'}
            </p>
          ) : filteredStores.length === 0 ? (
            <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center">
              <Store className="mx-auto h-8 w-8 text-[#687745]" />
              <p className="mt-2 text-sm font-semibold text-[#2C3618]">
                Nenhuma loja cadastrada ainda
              </p>
              <p className="mt-1 text-xs text-[#4E5C2E]">
                Clique em &ldquo;Nova loja&rdquo; para criar a primeira unidade com estoque e dados fiscais independentes.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {filteredStores.map((store) => {
                const linkedUsers = storeUsers.filter(
                  (u) => u.storeId === store.id,
                ).length;
                const isSuspended = store.status === 'suspended';

                return (
                  <div
                    key={store.id}
                    className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 flex flex-col justify-between gap-4"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <h2 className="truncate text-base font-bold text-[#2C3618]">
                            {store.name}
                          </h2>
                          <p className="text-xs text-[#4E5C2E]">
                            {store.cityUf} · Plano {STORE_PLAN_LABELS[store.plan]}
                          </p>
                        </div>
                        <span
                          className={`shrink-0 text-xs font-semibold ${
                            isSuspended
                              ? 'text-[#964427]'
                              : store.status === 'trial'
                                ? 'text-[#8C5310]'
                                : 'text-[#556B2F]'
                          }`}
                        >
                          {STORE_STATUS_LABELS[store.status]}
                        </span>
                      </div>

                      <div className="mt-4 grid grid-cols-2 gap-3 border-t border-[#DFD6BE] pt-3 text-xs">
                        <div>
                          <p className="text-[#687745]">Responsável</p>
                          <p className="font-medium text-[#2C3618]">
                            {store.ownerName}
                          </p>
                          <p className="truncate text-[#4E5C2E]">
                            {revealedStoreId === store.id ? store.ownerEmail : maskEmail(store.ownerEmail)}
                          </p>
                          {store.cnpj && (
                            <p className="mt-0.5 font-mono text-[11px] text-[#4E5C2E]">
                              CNPJ: {formatCnpj(store.cnpj) || '—'}
                            </p>
                          )}
                        </div>
                        <div>
                          <div className="flex items-center justify-between gap-1">
                            <p className="text-[#687745]">Contato &amp; Equipe</p>
                            <button
                              type="button"
                              onClick={() => handleRevealStorePii(store.id)}
                              className="inline-flex items-center gap-1 text-[10px] font-semibold text-[#3D4C20] hover:underline cursor-pointer"
                            >
                              {revealedStoreId === store.id ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                              {revealedStoreId === store.id ? 'Ocultar' : 'Revelar 10s'}
                            </button>
                          </div>
                          <p className="font-medium text-[#2C3618]">
                            {store.contactPhone
                              ? revealedStoreId === store.id
                                ? store.contactPhone
                                : maskPhone(store.contactPhone)
                              : 'Sem telefone'}
                          </p>
                          <p className="text-[#4E5C2E] tabular-nums">
                            {linkedUsers} / {store.maxUsers} usuários
                          </p>
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#DFD6BE] pt-3">
                      <span className="font-mono text-[11px] text-[#687745]">
                        ID: {store.id}
                      </span>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => openQuickInviteForStore(store)}
                          className="inline-flex items-center gap-1 rounded-lg border border-[#DFD6BE] px-2.5 py-1.5 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
                        >
                          <MailPlus className="h-3.5 w-3.5" />
                          Convidar admin
                        </button>
                        <button
                          type="button"
                          onClick={() => openEditStoreModal(store)}
                          className="inline-flex items-center gap-1 rounded-lg border border-[#DFD6BE] px-2.5 py-1.5 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                          Editar
                        </button>
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => handleToggleStoreStatus(store)}
                          className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium cursor-pointer ${
                            isSuspended
                              ? 'border-[#556B2F]/40 bg-[#EBF0DB] text-[#3D4C20]'
                              : 'border-[#B55835]/30 bg-[#F8E9DF] text-[#964427]'
                          }`}
                        >
                          {isSuspended ? (
                            <>
                              <PlayCircle className="h-3.5 w-3.5" />
                              Reativar
                            </>
                          ) : (
                            <>
                              <PauseCircle className="h-3.5 w-3.5" />
                              Suspender
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {moreButton('stores', stores.length, 'lojas', ' A busca só olha as que estão na tela.')}
        </div>
      )}

      {/* ABA 2: Administradores e Convites */}
      {activeTab === 'access' && (
        <div className="space-y-6">
          <form
            onSubmit={handleCreateInvite}
            className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 space-y-4"
          >
            <div>
              <h2 className="text-base font-semibold text-[#2C3618]">
                Convidar Administrador ou membro para uma loja
              </h2>
              <p className="mt-0.5 text-xs text-[#4E5C2E]">
                Quando o usuário entrar com o e-mail Google convidado, o sistema vinculará a conta automaticamente apenas à loja selecionada.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
              <div className="sm:col-span-1">
                <label className="block text-xs font-medium text-[#4E5C2E]">
                  Loja de destino
                </label>
                <select
                  value={inviteStoreId || stores[0]?.id || ''}
                  onChange={(e) => setInviteStoreId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-sm text-[#2C3618]"
                >
                  {stores.length === 0 ? (
                    <option value="">Cadastre uma loja primeiro</option>
                  ) : (
                    stores.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))
                  )}
                </select>
              </div>

              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-[#4E5C2E]">
                  E-mail Google do usuário
                </label>
                <input
                  type="email"
                  required
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder="responsavel@loja.com.br"
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm text-[#2C3618]"
                />
              </div>

              <div className="sm:col-span-1">
                <label className="block text-xs font-medium text-[#4E5C2E]">
                  Perfil na loja
                </label>
                <select
                  value={inviteRole}
                  onChange={(e) =>
                    setInviteRole(e.target.value as StoreInvite['role'])
                  }
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-sm text-[#2C3618]"
                >
                  <option value="admin">Proprietário / Admin</option>
                  <option value="manager">Gerente</option>
                  <option value="cashier">Operador de Caixa</option>
                  <option value="stockist">Estoquista</option>
                  <option value="customer">Cliente (Loja On-line)</option>
                </select>
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={saving || stores.length === 0}
                className="inline-flex items-center gap-2 rounded-lg bg-[#3D4C20] px-4 py-2 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-50 cursor-pointer"
              >
                <MailPlus className="h-4 w-4" />
                {saving ? 'Salvando...' : 'Gerar convite de acesso'}
              </button>
            </div>
          </form>

          {/* Convites emitidos */}
          <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
            <h2 className="text-base font-semibold text-[#2C3618]">
              Convites por e-mail ({countLabel(invites.length, hasMore.invites)})
            </h2>
            {invites.length === 0 ? (
              <p className="mt-3 text-xs text-[#4E5C2E]">
                {paging.error ? 'Os convites não carregaram.' : 'Nenhum convite criado até o momento.'}
              </p>
            ) : (
              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#DFD6BE] text-[#4E5C2E]">
                    <tr>
                      <th className="py-2 pr-3">E-mail</th>
                      <th className="py-2 pr-3">Loja</th>
                      <th className="py-2 pr-3">Perfil</th>
                      <th className="py-2 text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#DFD6BE]">
                    {invites.map((inv) => (
                      <tr key={inv.id}>
                        <td className="py-2.5 pr-3 font-medium text-[#2C3618]">
                          {privacy.email(inv.email)}
                        </td>
                        <td className="py-2.5 pr-3 text-[#4E5C2E]">
                          {inv.storeName}
                        </td>
                        <td className="py-2.5 pr-3 text-[#2C3618]">
                          {ROLE_LABELS[inv.role]}
                        </td>
                        <td className="py-2.5 text-right">
                          {isUsedInvite(inv) ? (
                            <span className="text-[#4E5C2E]">Usado</span>
                          ) : (
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => handleToggleInviteActive(inv)}
                              className="rounded-md border border-[#DFD6BE] px-2.5 py-1 font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
                            >
                              {inv.active ? 'Ativo' : 'Revogado'}
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {moreButton('invites', invites.length, 'convites')}
          </div>

          {/* Contas já registradas */}
          <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
            <h2 className="text-base font-semibold text-[#2C3618]">
              Usuários vinculados ({countLabel(storeUsers.length, hasMore.users)})
            </h2>
            {storeUsers.length === 0 ? (
              <p className="mt-3 text-xs text-[#4E5C2E]">
                {paging.error ? 'Os usuários não carregaram.' : 'Nenhum usuário de loja nesta lista.'}
              </p>
            ) : (
              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#DFD6BE] text-[#4E5C2E]">
                    <tr>
                      <th className="py-2 pr-3">Usuário</th>
                      <th className="py-2 pr-3">Loja</th>
                      <th className="py-2 pr-3">Perfil</th>
                      <th className="py-2 text-right">Acesso</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#DFD6BE]">
                    {storeUsers.map((u) => (
                      <tr key={u.id}>
                        <td className="py-2.5 pr-3">
                          <p className="font-medium text-[#2C3618]">
                            {u.displayName}
                          </p>
                          <p className="text-[#4E5C2E]">{privacy.email(u.email)}</p>
                        </td>
                        <td className="py-2.5 pr-3">
                          <select
                            disabled={saving}
                            value={u.storeId}
                            onChange={(e) =>
                              handleUpdateUserStoreOrRole(u, {
                                storeId: e.target.value,
                              })
                            }
                            className="rounded-md border border-[#DFD6BE] bg-[#FAF6EC] px-2 py-1 text-xs text-[#2C3618]"
                          >
                            <option value="">Sem loja vinculada</option>
                            {stores.map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.name}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="py-2.5 pr-3">
                          <select
                            disabled={saving}
                            value={u.role}
                            onChange={(e) =>
                              handleUpdateUserStoreOrRole(u, {
                                role: e.target.value as UserRole,
                              })
                            }
                            className="rounded-md border border-[#DFD6BE] bg-[#FAF6EC] px-2 py-1 text-xs text-[#2C3618]"
                          >
                            <option value="admin">Proprietário / Admin</option>
                            <option value="manager">Gerente</option>
                            <option value="cashier">Operador de Caixa</option>
                            <option value="stockist">Estoquista</option>
                            <option value="customer">Cliente</option>
                          </select>
                        </td>
                        <td className="py-2.5 text-right">
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() =>
                              handleUpdateUserStoreOrRole(u, {
                                active: !u.active,
                              })
                            }
                            className="rounded-md border border-[#DFD6BE] px-2.5 py-1 font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
                          >
                            {u.active ? 'Ativo' : 'Bloqueado'}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {moreButton('users', usersList.length, 'contas')}
          </div>
        </div>
      )}

      {activeTab === 'contracting' && <ContractingAdminPanel />}

      {activeTab === 'security' && <PlatformSecurityPanel />}

      {/* ABA 3: CampoPet (exclusiva da plataforma: contatos comerciais e reset de chaves de API) */}
      {activeTab === 'campopet' && (
        <div className="space-y-6">
          <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 space-y-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-base font-bold text-[#2C3618]">
                  Solicitações de Contato &amp; Interesse nos Planos
                </h2>
                <p className="mt-0.5 text-xs text-[#4E5C2E]">
                  Contatos enviados pela página &ldquo;Saiba mais&rdquo; da tela de login.{' '}
                  {contactEmail ? (
                    <>
                      E-mail de destino: <strong className="text-[#2C3618]">{contactEmail}</strong>.
                    </>
                  ) : (
                    'Nenhum e-mail de destino configurado: os contatos ficam só nesta lista.'
                  )}
                </p>
              </div>
              <button
                type="button"
                disabled={loadingLeads}
                onClick={() => void loadLeads()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs font-semibold text-[#2C3618] hover:bg-[#F1EBDB] disabled:opacity-60 cursor-pointer self-start sm:self-auto"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingLeads ? 'animate-spin' : ''}`} />
                Atualizar
              </button>
            </div>

            {loadingLeads && !leadsLoaded ? (
              <p className="py-8 text-center text-xs text-[#4E5C2E]">
                Carregando contatos comerciais...
              </p>
            ) : leads.length === 0 ? (
              <div className="rounded-lg border border-dashed border-[#DFD6BE] bg-[#FAF6EC] p-8 text-center">
                <Inbox className="mx-auto h-7 w-7 text-[#687745]" />
                <p className="mt-2 text-sm font-semibold text-[#2C3618]">
                  Nenhum contato recebido ainda
                </p>
                <p className="mt-1 text-xs text-[#4E5C2E]">
                  Quando visitantes preencherem nome e telefone na área &ldquo;Saiba mais&rdquo;, eles aparecerão aqui.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#DFD6BE] text-[#4E5C2E]">
                    <tr>
                      <th className="py-2 pr-3">Nome completo</th>
                      <th className="py-2 pr-3">Telefone / WhatsApp</th>
                      <th className="py-2 pr-3">Plano</th>
                      <th className="py-2 pr-3">Recebido em</th>
                      <th className="py-2 pr-3">E-mail</th>
                      <th className="py-2 text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#DFD6BE]">
                    {leads.map((lead) => {
                      const planLabel =
                        lead.interestedPlan === 'starter'
                          ? 'Starter'
                          : lead.interestedPlan === 'essential'
                            ? 'Essential'
                            : lead.interestedPlan === 'pro'
                              ? 'Pro'
                              : 'Indeciso';
                      const createdLabel = lead.createdAtIso
                        ? new Date(lead.createdAtIso).toLocaleString('pt-BR', {
                            dateStyle: 'short',
                            timeStyle: 'short',
                          })
                        : '—';
                      return (
                        <tr key={lead.id}>
                          <td className="py-2.5 pr-3 font-medium text-[#2C3618]">
                            {lead.fullName}
                          </td>
                          <td className="py-2.5 pr-3 text-[#2C3618] tabular-nums whitespace-nowrap">
                            <span className="inline-flex items-center gap-1">
                              <Phone className="h-3 w-3 text-[#556B2F]" />
                              {privacy.phone(lead.phone)}
                            </span>
                          </td>
                          <td className="py-2.5 pr-3 text-[#4E5C2E]">{planLabel}</td>
                          <td className="py-2.5 pr-3 text-[#4E5C2E] whitespace-nowrap">
                            {createdLabel}
                          </td>
                          <td className="py-2.5 pr-3 text-[#4E5C2E]">
                            {lead.emailDelivered ? 'Encaminhado' : 'Salvo no painel'}
                          </td>
                          <td className="py-2.5 text-right">
                            <div className="inline-flex items-center gap-1">
                              {(['novo', 'contatado', 'fechado'] as const).map((st) => {
                                const active = lead.status === st;
                                const label =
                                  st === 'novo'
                                    ? 'Novo'
                                    : st === 'contatado'
                                      ? 'Contatado'
                                      : 'Fechado';
                                return (
                                  <button
                                    key={st}
                                    type="button"
                                    disabled={updatingLeadId === lead.id}
                                    onClick={() => void handleLeadStatusChange(lead.id, st)}
                                    className={`rounded-md border px-2 py-1 text-[11px] font-medium cursor-pointer disabled:opacity-50 ${
                                      active
                                        ? st === 'fechado'
                                          ? 'border-[#3D4C20] bg-[#3D4C20] text-[#FFFDF7]'
                                          : st === 'contatado'
                                            ? 'border-[#556B2F] bg-[#EBF0DB] text-[#3D4C20]'
                                            : 'border-[#964427] bg-[#F8E9DF] text-[#964427]'
                                        : 'border-[#DFD6BE] bg-[#FFFDF7] text-[#4E5C2E] hover:bg-[#F1EBDB]'
                                    }`}
                                  >
                                    {label}
                                  </button>
                                );
                              })}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="rounded-xl border border-[#B55835]/35 bg-[#FFFDF7] p-5 space-y-4">
            <div className="flex items-start gap-3">
              <KeyRound className="mt-0.5 h-5 w-5 shrink-0 text-[#964427]" />
              <div className="space-y-1">
                <h2 className="text-base font-bold text-[#964427]">
                  Resetar Todas as Chaves de API
                </h2>
                <p className="text-xs text-[#4E5C2E] leading-relaxed">
                  Remove imediatamente todas as credenciais Mercado Pago salvas nas lojas, limpa tokens/chaves públicas em{' '}
                  <code className="rounded bg-[#FAF6EC] px-1 py-0.5 font-mono text-[11px]">
                    settings/integrations
                  </code>{' '}
                  e revoga todas as chaves de API ativas das organizações para que você informe novas chaves de acesso.
                </p>
                <p className="text-[11px] text-[#687745]">
                  Importante: após o reset interno, rotacione também os segredos externos nos painéis AI Studio Secrets e Mercado Pago. O certificado A1 das lojas não é apagado.
                </p>
              </div>
            </div>

            {!confirmResetStep ? (
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => setConfirmResetStep(true)}
                  className="inline-flex items-center gap-2 rounded-lg border border-[#B55835]/40 bg-[#F8E9DF] px-4 py-2 text-xs font-semibold text-[#964427] hover:bg-[#F2DAC9] cursor-pointer"
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  Resetar chaves de API
                </button>
              </div>
            ) : (
              <div className="flex flex-col gap-3 rounded-lg border border-[#B55835]/40 bg-[#F8E9DF] p-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-start gap-2 text-xs text-[#964427]">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <p>
                    <strong>Confirmação final:</strong> esta ação desconecta todos os meios de pagamento e revoga todas as chaves de API armazenadas no banco agora.
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={resettingKeys}
                    onClick={() => setConfirmResetStep(false)}
                    className="rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-1.5 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    disabled={resettingKeys}
                    onClick={() => void handleResetAllApiKeys()}
                    className="rounded-lg bg-[#964427] px-3.5 py-1.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#7D381F] disabled:opacity-60 cursor-pointer"
                  >
                    {resettingKeys ? 'Resetando...' : 'Confirmar reset total'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Modal Criar / Editar Loja (Sem campos fiscais) */}
      {showStoreModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4">
          <div className="w-full max-w-lg rounded-2xl border border-[#DFD6BE] bg-[#FFFDF7] p-6">
            <div className="flex items-center justify-between border-b border-[#DFD6BE] pb-3">
              <h2 className="text-lg font-bold text-[#2C3618]">
                {editingStore ? 'Editar loja' : 'Cadastrar nova loja'}
              </h2>
              <button
                type="button"
                onClick={() => setShowStoreModal(false)}
                className="rounded-lg p-1 text-[#4E5C2E] hover:bg-[#F1EBDB]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleSaveStore} className="mt-4 space-y-4">
              {errorMsg && (
                <div className="rounded-lg border border-[#B55835]/30 bg-[#F8E9DF] px-3 py-2 text-xs text-[#964427]">
                  {errorMsg}
                </div>
              )}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Nome da loja / unidade
                  </label>
                  <input
                    type="text"
                    required
                    value={storeForm.name}
                    onChange={(e) =>
                      setStoreForm({ ...storeForm, name: e.target.value })
                    }
                    placeholder="Ex.: CampoPet — Unidade Centro"
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm text-[#2C3618]"
                  />
                </div>

                <div>
                  {editingStore ? (
                    <p className="text-xs text-[#4E5C2E]">
                      <span className="block font-medium">Município</span>
                      <span className="mt-2 block text-sm text-[#2C3618]">{editingStore.cityUf}</span>
                      <span className="mt-1 block text-[11px]">A própria loja troca em Configurações.</span>
                    </p>
                  ) : (
                    <CityPicker value={storeForm.city} onChange={(city) => setStoreForm({ ...storeForm, city })} required />
                  )}
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Telefone / WhatsApp comercial
                  </label>
                  <input
                    type="text"
                    value={storeForm.contactPhone}
                    onChange={(e) =>
                      setStoreForm({
                        ...storeForm,
                        contactPhone: e.target.value,
                      })
                    }
                    placeholder="(16) 99123-4567"
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm text-[#2C3618]"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Nome do responsável
                  </label>
                  <input
                    type="text"
                    required
                    value={storeForm.ownerName}
                    onChange={(e) =>
                      setStoreForm({ ...storeForm, ownerName: e.target.value })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm text-[#2C3618]"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    E-mail Google do responsável
                  </label>
                  <input
                    type="email"
                    required
                    value={storeForm.ownerEmail}
                    onChange={(e) =>
                      setStoreForm({ ...storeForm, ownerEmail: e.target.value })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm text-[#2C3618]"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Plano
                  </label>
                  <select
                    disabled={editingStore !== null}
                    value={storeForm.plan}
                    onChange={(e) =>
                      setStoreForm({
                        ...storeForm,
                        plan: e.target.value as StorePlan,
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-sm text-[#2C3618]"
                  >
                    <option value="starter">
                      Starter · {formatBRL(PLAN_CATALOG.starter.monthlyPriceBrl)}/mês
                    </option>
                    <option value="essential">
                      Essential · {formatBRL(PLAN_CATALOG.essential.monthlyPriceBrl)}/mês
                    </option>
                    <option value="pro">
                      Pro · {formatBRL(PLAN_CATALOG.pro.monthlyPriceBrl)}/mês
                    </option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Status
                  </label>
                  {editingStore?.status === 'suspended' ? (
                    <span className="mt-2 block text-sm text-[#2C3618]">Suspensa. Para voltar, use o botão Reativar.</span>
                  ) : (
                  <select
                    value={storeForm.status}
                    onChange={(e) =>
                      setStoreForm({
                        ...storeForm,
                        status: e.target.value as StoreStatus,
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-sm text-[#2C3618]"
                  >
                    <option value="trial">Em teste (20 dias Essential)</option>
                    <option value="active">Ativa</option>
                  </select>
                  )}
                </div>

                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Limite de usuários da unidade
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    disabled={editingStore !== null}
                    value={storeForm.maxUsers}
                    onChange={(e) =>
                      setStoreForm({
                        ...storeForm,
                        maxUsers: Number(e.target.value),
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm text-[#2C3618] tabular-nums disabled:opacity-60"
                  />
                  {editingStore && (
                    <p className="mt-1 text-xs text-[#4E5C2E]">
                      O plano e o limite de usuários vêm da assinatura. Para mudar, o proprietário usa a tela Meu Plano.
                    </p>
                  )}
                </div>
              </div>

              {!editingStore && (
                <label className="flex items-start gap-2.5 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3 text-xs text-[#2C3618] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={storeForm.autoInviteOwner}
                    onChange={(e) =>
                      setStoreForm({
                        ...storeForm,
                        autoInviteOwner: e.target.checked,
                      })
                    }
                    className="mt-0.5 rounded border-[#DFD6BE]"
                  />
                  <span>
                    Liberar automaticamente o e-mail do responsável como <strong>Proprietário / Admin</strong> com teste grátis de 20 dias (recursos Essential liberados sem cartão).
                  </span>
                </label>
              )}

              <div className="flex justify-end gap-2 border-t border-[#DFD6BE] pt-4">
                <button
                  type="button"
                  onClick={() => setShowStoreModal(false)}
                  className="rounded-lg border border-[#DFD6BE] px-4 py-2 text-sm font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg bg-[#3D4C20] px-4 py-2 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-50 cursor-pointer"
                >
                  {saving
                    ? 'Salvando...'
                    : editingStore
                      ? 'Salvar alterações'
                      : 'Cadastrar loja'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
