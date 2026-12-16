import React, { useState } from 'react';
import {
  doc,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import {
  Building2,
  CheckCircle2,
  MailPlus,
  PauseCircle,
  Pencil,
  PlayCircle,
  Plus,
  Presentation,
  Search,
  ShieldCheck,
  ShoppingBag,
  Store,
  Users,
  X,
} from 'lucide-react';
import { db, handleFirestoreError, OperationType } from '../lib/firebase.ts';
import { makeSafeId, normalizeEmail } from '../lib/utils.ts';
import {
  DEMO_STORE_ID,
  ROLE_LABELS,
  STORE_PLAN_LABELS,
  STORE_STATUS_LABELS,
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
  actorUid: string;
  onRefresh: () => Promise<void>;
  onOpenDemoStore: () => Promise<void>;
  onOpenCustomerDemo: () => Promise<void>;
  openingDemo: boolean;
}

type SuperTab = 'stores' | 'access';

const EMPTY_STORE_FORM = {
  name: '',
  cityUf: '',
  status: 'active' as StoreStatus,
  plan: 'pro' as StorePlan,
  ownerName: '',
  ownerEmail: '',
  contactPhone: '',
  maxUsers: 10,
  autoInviteOwner: true,
};

export const SuperAdminView: React.FC<SuperAdminViewProps> = ({
  stores,
  invites,
  usersList,
  actorUid,
  onRefresh,
  onOpenDemoStore,
  onOpenCustomerDemo,
  openingDemo,
}) => {
  const [activeTab, setActiveTab] = useState<SuperTab>('stores');
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | StoreStatus>('ALL');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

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
  const [inviteRole, setInviteRole] = useState<'admin' | 'manager' | 'cashier' | 'customer'>('admin');

  const storeUsers = usersList.filter((u) => u.role !== 'super_admin');
  const activeStoresCount = realStores.filter((s) => s.status === 'active').length;
  const trialOrSuspendedCount = realStores.filter((s) => s.status !== 'active').length;
  const activeInvitesCount = invites.filter((i) => i.active).length;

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
      cityUf: store.cityUf,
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
    const cityUf = storeForm.cityUf.trim().slice(0, 80);
    const ownerName = storeForm.ownerName.trim().slice(0, 120);
    const ownerEmail = normalizeEmail(storeForm.ownerEmail).slice(0, 160);
    const contactPhone = storeForm.contactPhone.trim().slice(0, 30);
    const maxUsers = Math.min(500, Math.max(1, Number(storeForm.maxUsers) || 10));

    if (name.length < 2 || cityUf.length < 2) {
      setErrorMsg('Informe o nome da loja e a cidade/UF.');
      return;
    }
    if (ownerName.length < 2 || !ownerEmail.includes('@')) {
      setErrorMsg('Informe o nome e o e-mail Google válido do responsável pela loja.');
      return;
    }

    setSaving(true);
    try {
      if (editingStore) {
        await updateDoc(doc(db, 'stores', editingStore.id), {
          name,
          cityUf,
          status: storeForm.status,
          plan: storeForm.plan,
          ownerName,
          ownerEmail,
          contactPhone,
          maxUsers,
          updatedAt: serverTimestamp(),
        });
        setFeedback(`Unidade "${name}" atualizada com sucesso.`);
      } else {
        const storeId = makeSafeId('loja');
        await setDoc(doc(db, 'stores', storeId), {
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

        if (storeForm.autoInviteOwner) {
          const inviteId = makeSafeId('inv');
          await setDoc(doc(db, 'storeInvites', inviteId), {
            email: ownerEmail,
            storeId,
            storeName: name,
            role: 'admin',
            active: true,
            createdByUid: actorUid,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }

        setInviteStoreId(storeId);
        setFeedback(
          storeForm.autoInviteOwner
            ? `Loja "${name}" criada e convite de Administrador enviado para ${ownerEmail}.`
            : `Loja "${name}" criada com sucesso.`,
        );
      }

      setShowStoreModal(false);
      await onRefresh();
    } catch (err) {
      handleFirestoreError(
        err,
        editingStore ? OperationType.UPDATE : OperationType.CREATE,
        'stores',
      );
    } finally {
      setSaving(false);
    }
  };

  const handleToggleStoreStatus = async (store: StoreTenant) => {
    setFeedback(null);
    const nextStatus: StoreStatus =
      store.status === 'suspended' ? 'active' : 'suspended';
    setSaving(true);
    try {
      await updateDoc(doc(db, 'stores', store.id), {
        status: nextStatus,
        updatedAt: serverTimestamp(),
      });
      setFeedback(
        nextStatus === 'suspended'
          ? `Unidade "${store.name}" suspensa.`
          : `Unidade "${store.name}" reativada.`,
      );
      await onRefresh();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `stores/${store.id}`);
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
      const inviteId = makeSafeId('inv');
      await setDoc(doc(db, 'storeInvites', inviteId), {
        email,
        storeId: targetStore.id,
        storeName: targetStore.name,
        role: inviteRole,
        active: true,
        createdByUid: actorUid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      setInviteEmail('');
      setFeedback(
        `Convite criado para ${email} acessar "${targetStore.name}" como ${ROLE_LABELS[inviteRole]}.`,
      );
      await onRefresh();
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'storeInvites');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleInviteActive = async (inv: StoreInvite) => {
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

  const handleUpdateUserStoreOrRole = async (
    targetUser: UserProfile,
    updates: Partial<Pick<UserProfile, 'storeId' | 'role' | 'active'>>,
  ) => {
    if (targetUser.role === 'super_admin') return;
    setSaving(true);
    setFeedback(null);
    try {
      await updateDoc(doc(db, 'users', targetUser.id), {
        role: updates.role ?? targetUser.role,
        storeId: updates.storeId ?? targetUser.storeId,
        active: updates.active ?? targetUser.active,
        updatedAt: serverTimestamp(),
      });
      setFeedback(`Acesso de ${targetUser.displayName} atualizado.`);
      await onRefresh();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${targetUser.id}`);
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

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-[#2C3618]">
            Gestão das Lojas CampoPet
          </h1>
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
            Isolamento fiscal e operacional garantido
          </p>
          <p className="mt-0.5 text-[#4E5C2E]">
            O perfil de Administrador Geral gerencia exclusivamente o cadastro e o status das lojas usuárias. Dados fiscais (CNPJ, regime tributário, NF-e/NFC-e, chaves de API), estoque, lotes FEFO, clientes e vendas permanecem restritos e independentes dentro de cada unidade.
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
            {realStores.length}
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E]">Unidades assinantes</p>
        </div>

        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          <p className="text-xs font-medium text-[#4E5C2E]">Lojas ativas</p>
          <p className="mt-2 text-2xl font-bold text-[#3D4C20] tabular-nums">
            {activeStoresCount}
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E]">Operando normalmente</p>
        </div>

        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          <p className="text-xs font-medium text-[#4E5C2E]">Em teste ou suspensas</p>
          <p className="mt-2 text-2xl font-bold text-[#2C3618] tabular-nums">
            {trialOrSuspendedCount}
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E]">Acompanhamento comercial</p>
        </div>

        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          <p className="text-xs font-medium text-[#4E5C2E]">Usuários e convites</p>
          <p className="mt-2 text-2xl font-bold text-[#2C3618] tabular-nums">
            {storeUsers.length}
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E] tabular-nums">
            {activeInvitesCount} convites ativos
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
          Lojas usuárias ({realStores.length})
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

          {filteredStores.length === 0 ? (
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
                            {store.ownerEmail}
                          </p>
                        </div>
                        <div>
                          <p className="text-[#687745]">Contato &amp; Equipe</p>
                          <p className="font-medium text-[#2C3618]">
                            {store.contactPhone || 'Sem telefone'}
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
                    setInviteRole(
                      e.target.value as 'admin' | 'manager' | 'cashier' | 'customer',
                    )
                  }
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-sm text-[#2C3618]"
                >
                  <option value="admin">Administrador da Loja</option>
                  <option value="manager">Gerente</option>
                  <option value="cashier">Vendedor / Caixa</option>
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
              Convites por e-mail ({invites.length})
            </h2>
            {invites.length === 0 ? (
              <p className="mt-3 text-xs text-[#4E5C2E]">
                Nenhum convite criado até o momento.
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
                          {inv.email}
                        </td>
                        <td className="py-2.5 pr-3 text-[#4E5C2E]">
                          {inv.storeName}
                        </td>
                        <td className="py-2.5 pr-3 text-[#2C3618]">
                          {ROLE_LABELS[inv.role]}
                        </td>
                        <td className="py-2.5 text-right">
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => handleToggleInviteActive(inv)}
                            className="rounded-md border border-[#DFD6BE] px-2.5 py-1 font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
                          >
                            {inv.active ? 'Ativo' : 'Revogado'}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Contas já registradas */}
          <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
            <h2 className="text-base font-semibold text-[#2C3618]">
              Usuários vinculados ({storeUsers.length})
            </h2>
            {storeUsers.length === 0 ? (
              <p className="mt-3 text-xs text-[#4E5C2E]">
                Nenhum usuário de loja entrou no sistema ainda.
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
                          <p className="text-[#4E5C2E]">{u.email}</p>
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
                            <option value="admin">Administrador da Loja</option>
                            <option value="manager">Gerente</option>
                            <option value="cashier">Vendedor / Caixa</option>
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
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Cidade / UF
                  </label>
                  <input
                    type="text"
                    required
                    value={storeForm.cityUf}
                    onChange={(e) =>
                      setStoreForm({ ...storeForm, cityUf: e.target.value })
                    }
                    placeholder="Ribeirão Preto / SP"
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm text-[#2C3618]"
                  />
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
                    value={storeForm.plan}
                    onChange={(e) =>
                      setStoreForm({
                        ...storeForm,
                        plan: e.target.value as StorePlan,
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-sm text-[#2C3618]"
                  >
                    <option value="starter">Essencial</option>
                    <option value="pro">Profissional</option>
                    <option value="enterprise">Multiunidade</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Status
                  </label>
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
                    <option value="active">Ativa</option>
                    <option value="trial">Em teste</option>
                    <option value="suspended">Suspensa</option>
                  </select>
                </div>

                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Limite de usuários da unidade
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    value={storeForm.maxUsers}
                    onChange={(e) =>
                      setStoreForm({
                        ...storeForm,
                        maxUsers: Number(e.target.value),
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm text-[#2C3618] tabular-nums"
                  />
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
                    Liberar automaticamente o e-mail do responsável como <strong>Administrador da Loja</strong> (ele preencherá CNPJ, regime tributário e chaves fiscais dentro da própria unidade).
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
