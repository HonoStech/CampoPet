import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  Boxes,
  CalendarClock,
  CheckCheck,
  CheckCircle2,
  CreditCard,
  FileSpreadsheet,
  PackageCheck,
  PackagePlus,
  RefreshCw,
  ShoppingBag,
  Store,
  Users,
  Zap,
} from 'lucide-react';
import {
  autoIntegrateInboundDfeViaServer,
  fetchStoreNotificationsViaServer,
  markAllStoreNotificationsReadViaServer,
  markStoreNotificationReadViaServer,
  updateStoreInboundAcceptanceModeViaServer,
} from '../lib/apiClient.ts';
import {
  daysUntil,
  formatBRL,
  formatDateBR,
  formatKg,
  isBatchExpired,
} from '../lib/utils.ts';
import type {
  Customer,
  InboundAcceptanceMode,
  Product,
  ProductBatch,
  ProductVariant,
  StockMovement,
  StoreNotification,
} from '../types/domain.ts';
import { StorefrontLinkCard } from './StorefrontLinkCard.tsx';

export type AdminSection =
  | 'dashboard'
  | 'pdv'
  | 'orders'
  | 'customers'
  | 'catalog'
  | 'stock'
  | 'controlled'
  | 'fiscal'
  | 'financial'
  | 'pro'
  | 'billing'
  | 'settings';

interface DashboardHomeProps {
  storeId?: string;
  storeName?: string;
  customers: Customer[];
  products: Product[];
  variants: ProductVariant[];
  batches: ProductBatch[];
  movements: StockMovement[];
  pendingOrdersCount?: number;
  hasFiscalFeature?: boolean;
  canManageAcceptanceMode?: boolean;
  readOnly?: boolean;
  onStockUpdated?: () => Promise<void> | void;
  onNavigate: (section: AdminSection, subTab?: string) => void;
}

// Evita múltiplas chamadas automáticas repetidas ao navegar entre abas na mesma sessão
const autoSyncedStoresInSession = new Set<string>();

function formatNotificationTime(iso?: string): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso.slice(0, 10);
  return dt.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const DashboardHome: React.FC<DashboardHomeProps> = ({
  storeId,
  storeName,
  customers,
  products,
  variants,
  batches,
  movements,
  pendingOrdersCount = 0,
  hasFiscalFeature = false,
  canManageAcceptanceMode = false,
  readOnly = false,
  onStockUpdated,
  onNavigate,
}) => {
  const [acceptanceMode, setAcceptanceMode] = useState<InboundAcceptanceMode>('MANUAL');
  const [notifications, setNotifications] = useState<StoreNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loadingNotifications, setLoadingNotifications] = useState(false);
  const [syncingAutoNotes, setSyncingAutoNotes] = useState(false);
  const [savingMode, setSavingMode] = useState(false);
  const [bannerFeedback, setBannerFeedback] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);

  const loadNotifications = useCallback(async () => {
    if (!storeId) return null;
    setLoadingNotifications(true);
    try {
      const res = await fetchStoreNotificationsViaServer(storeId, 15);
      setNotifications(res.notifications);
      setUnreadCount(res.unreadCount);
      setAcceptanceMode(res.inboundAcceptanceMode);
      return res;
    } catch {
      return null;
    } finally {
      setLoadingNotifications(false);
    }
  }, [storeId]);

  const runAutoAcceptanceCheck = useCallback(
    async (forceFeedback = false) => {
      if (!storeId || !hasFiscalFeature || readOnly) return;
      setSyncingAutoNotes(true);
      setBannerError(null);
      try {
        const res = await autoIntegrateInboundDfeViaServer(storeId, {
          triggerSource: 'auto',
        });
        setAcceptanceMode(res.acceptanceMode);
        if (res.integratedNotesCount > 0) {
          setBannerFeedback(
            `Aceite automático (AUTO): ${res.integratedNotesCount} NF-e confirmada(s) para o CNPJ da loja com entrada de ${res.totalItemsIntegrated} item(ns) no estoque.`,
          );
          await loadNotifications();
          await onStockUpdated?.();
        } else if (forceFeedback) {
          setBannerFeedback(
            res.acceptanceMode === 'AUTO'
              ? 'Verificação concluída: nenhuma nova NF-e pendente para o CNPJ da loja.'
              : 'Loja configurada em aceite MANUAL. Alterne para AUTO para automatizar o aceite e entrada de estoque.',
          );
        }
      } catch (err) {
        if (forceFeedback) {
          setBannerError(
            err instanceof Error
              ? err.message
              : 'Não foi possível verificar notas fiscais destinadas ao CNPJ agora.',
          );
        }
      } finally {
        setSyncingAutoNotes(false);
      }
    },
    [storeId, hasFiscalFeature, readOnly, loadNotifications, onStockUpdated],
  );

  useEffect(() => {
    if (!storeId) return;
    let cancelled = false;
    void loadNotifications().then((res) => {
      if (cancelled || !res) return;
      if (
        res.inboundAcceptanceMode === 'AUTO' &&
        hasFiscalFeature &&
        !readOnly &&
        !autoSyncedStoresInSession.has(storeId)
      ) {
        autoSyncedStoresInSession.add(storeId);
        void runAutoAcceptanceCheck(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [storeId, hasFiscalFeature, readOnly, loadNotifications, runAutoAcceptanceCheck]);

  const handleChangeAcceptanceMode = async (nextMode: InboundAcceptanceMode) => {
    if (!storeId || readOnly || !canManageAcceptanceMode || savingMode) return;
    setSavingMode(true);
    setBannerError(null);
    setBannerFeedback(null);
    try {
      const res = await updateStoreInboundAcceptanceModeViaServer(storeId, nextMode);
      setAcceptanceMode(res.mode);
      if (res.mode === 'AUTO') {
        autoSyncedStoresInSession.add(storeId);
        setBannerFeedback(
          'Aceite Automático (AUTO) ativado! Verificando notas destinadas ao CNPJ da loja...',
        );
        await runAutoAcceptanceCheck(true);
      } else {
        setBannerFeedback(
          'Aceite Manual (MANUAL) ativado. Novas notas fiscais aguardarão sua confirmação manual.',
        );
      }
    } catch (err) {
      setBannerError(
        err instanceof Error
          ? err.message
          : 'Erro ao atualizar o modo de aceite de notas fiscais.',
      );
    } finally {
      setSavingMode(false);
    }
  };

  const handleMarkNotificationRead = async (notificationId: string) => {
    if (!storeId || readOnly) return;
    try {
      await markStoreNotificationReadViaServer(storeId, notificationId);
      setNotifications((prev) =>
        prev.map((n) => (n.id === notificationId ? { ...n, read: true } : n)),
      );
      setUnreadCount((prev) => Math.max(0, prev - 1));
    } catch {
      // Silencioso
    }
  };

  const handleMarkAllRead = async () => {
    if (!storeId || readOnly || unreadCount === 0) return;
    try {
      await markAllStoreNotificationsReadViaServer(storeId);
      setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
      setUnreadCount(0);
    } catch {
      // Silencioso
    }
  };

  const activeCustomers = customers.filter((c) => !c.anonymized);
  const activeProducts = products.filter((p) => p.active);

  const totalInventoryCostValue = variants.reduce(
    (sum, v) => sum + Math.max(0, v.stockQty * v.costPrice),
    0,
  );

  const lowStockVariants = variants.filter(
    (v) => v.active && v.stockQty <= v.minStock,
  );

  const expiredBatches = batches.filter(
    (b) => b.quantity > 0 && isBatchExpired(b.expiresAt),
  );

  const expiringSoonBatches = batches
    .filter((b) => {
      if (b.quantity <= 0) return false;
      const d = daysUntil(b.expiresAt);
      return d >= 0 && d <= 30;
    })
    .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));

  const totalReceivable = activeCustomers.reduce(
    (sum, c) => sum + (c.creditBalance || 0),
    0,
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-[#2C3618] dark:text-[#F4F1E6]">
            Painel da Loja
          </h1>
          <p className="mt-1 text-sm text-[#4E5C2E] dark:text-[#B4BEA3]">
            Acompanhamento de PDV, clientes, estoque por lote FEFO, reposição e saúde fiscal/financeira.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => onNavigate('pdv')}
            className="inline-flex items-center gap-2 rounded-lg bg-[#B55835] px-4 py-2 text-sm font-semibold text-[#FFFDF7] hover:bg-[#964427] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Store className="h-4 w-4" />
            Abrir PDV Balcão
          </button>
          <button
            type="button"
            onClick={() => onNavigate('orders')}
            className="inline-flex items-center gap-2 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-4 py-2 text-sm font-medium text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#F1EBDB] dark:hover:bg-[#272E20] transition-colors whitespace-nowrap shrink-0 cursor-pointer tabular-nums"
          >
            <ShoppingBag className="h-4 w-4 text-[#964427] dark:text-[#E5987C]" />
            Pedidos ({pendingOrdersCount} novos)
          </button>
          <button
            type="button"
            onClick={() => onNavigate('billing')}
            className="inline-flex items-center gap-2 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-4 py-2 text-sm font-medium text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#F1EBDB] dark:hover:bg-[#272E20] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <CreditCard className="h-4 w-4 text-[#3D4C20] dark:text-[#A9C27B]" />
            Meu Plano
          </button>
          <button
            type="button"
            onClick={() => onNavigate('stock', 'xml')}
            className="inline-flex items-center gap-2 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] px-4 py-2 text-sm font-medium text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#F1EBDB] dark:hover:bg-[#272E20] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FileSpreadsheet className="h-4 w-4 text-[#3D4C20] dark:text-[#A9C27B]" />
            Importar XML
          </button>
          <button
            type="button"
            onClick={() => onNavigate('catalog')}
            className="inline-flex items-center gap-2 rounded-lg bg-[#3D4C20] px-4 py-2 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <PackagePlus className="h-4 w-4" />
            Novo produto
          </button>
        </div>
      </div>

      {/* Central de Aceite de Notas (MANUAL vs AUTO) + Notificações de Aceite e Entrada de Estoque */}
      {storeId && (
        <section
          aria-label="Aceite de NF-e e notificações de entrada de estoque"
          className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5 space-y-4"
        >
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between border-b border-[#DFD6BE] dark:border-[#323A27] pb-4">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#E6EED4] dark:bg-[#25301A] text-[#3D4C20] dark:text-[#A9C27B]">
                <Bell className="h-4 w-4" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                    Aceite de NF-e &amp; Notificações de Entrada no Estoque
                  </h2>
                  {unreadCount > 0 && (
                    <span className="inline-flex items-center rounded-md bg-[#B55835] px-2 py-0.5 text-[11px] font-bold text-[#FFFDF7] tabular-nums">
                      {unreadCount} nova(s)
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                  {acceptanceMode === 'AUTO'
                    ? 'Modo AUTO ativo: notas emitidas contra o CNPJ da loja são aceitas e integradas ao estoque automaticamente, com notificação imediata aqui.'
                    : 'Modo MANUAL ativo: novas notas recebidas aguardam sua confirmação manual na aba Fiscal antes da entrada no estoque.'}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {canManageAcceptanceMode && hasFiscalFeature && !readOnly ? (
                <div
                  role="group"
                  aria-label="Modo de aceite de notas fiscais"
                  className="inline-flex rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FAF6EC] dark:bg-[#161A12] p-0.5"
                >
                  <button
                    type="button"
                    disabled={savingMode || syncingAutoNotes}
                    onClick={() => void handleChangeAcceptanceMode('MANUAL')}
                    className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                      acceptanceMode === 'MANUAL'
                        ? 'bg-[#3D4C20] text-[#FFFDF7]'
                        : 'text-[#4E5C2E] dark:text-[#B4BEA3] hover:text-[#2C3618] dark:hover:text-[#F4F1E6]'
                    }`}
                  >
                    Aceite Manual (MANUAL)
                  </button>
                  <button
                    type="button"
                    disabled={savingMode || syncingAutoNotes}
                    onClick={() => void handleChangeAcceptanceMode('AUTO')}
                    className={`inline-flex items-center gap-1 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                      acceptanceMode === 'AUTO'
                        ? 'bg-[#3D4C20] text-[#FFFDF7]'
                        : 'text-[#4E5C2E] dark:text-[#B4BEA3] hover:text-[#2C3618] dark:hover:text-[#F4F1E6]'
                    }`}
                  >
                    <Zap className="h-3.5 w-3.5" />
                    Aceite Automático (AUTO)
                  </button>
                </div>
              ) : (
                <span className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FAF6EC] dark:bg-[#161A12] px-3 py-1.5 text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                  {acceptanceMode === 'AUTO' ? (
                    <>
                      <Zap className="h-3.5 w-3.5 text-[#3D4C20] dark:text-[#A9C27B]" />
                      Modo AUTO
                    </>
                  ) : (
                    'Modo MANUAL'
                  )}
                </span>
              )}

              {acceptanceMode === 'AUTO' && hasFiscalFeature && !readOnly && (
                <button
                  type="button"
                  disabled={syncingAutoNotes}
                  onClick={() => void runAutoAcceptanceCheck(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FAF6EC] dark:bg-[#161A12] px-3 py-1.5 text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${syncingAutoNotes ? 'animate-spin' : ''}`} />
                  {syncingAutoNotes ? 'Verificando CNPJ...' : 'Verificar agora'}
                </button>
              )}

              {unreadCount > 0 && !readOnly && (
                <button
                  type="button"
                  onClick={() => void handleMarkAllRead()}
                  className="inline-flex items-center gap-1 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] px-2.5 py-1.5 text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3] hover:bg-[#F1EBDB] dark:hover:bg-[#272E20] cursor-pointer whitespace-nowrap"
                >
                  <CheckCheck className="h-3.5 w-3.5" />
                  Marcar lidas
                </button>
              )}

              <button
                type="button"
                onClick={() => onNavigate('fiscal', 'inbound')}
                className="inline-flex items-center gap-1 text-xs font-semibold text-[#3D4C20] dark:text-[#A9C27B] hover:underline cursor-pointer whitespace-nowrap"
              >
                Abrir Notas de Entrada
                <ArrowUpRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {bannerFeedback && (
            <div className="flex items-center gap-2 rounded-lg border border-[#556B2F]/35 bg-[#EBF0DB] dark:bg-[#232D19] px-3.5 py-2.5 text-xs font-medium text-[#2C3618] dark:text-[#D5E6B1]">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-[#3D4C20] dark:text-[#A9C27B]" />
              <span>{bannerFeedback}</span>
            </div>
          )}

          {bannerError && (
            <div className="flex items-center gap-2 rounded-lg border border-[#B55835]/40 bg-[#FBECE6] dark:bg-[#331B14] px-3.5 py-2.5 text-xs font-medium text-[#964427] dark:text-[#F2B59E]">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{bannerError}</span>
            </div>
          )}

          {loadingNotifications && notifications.length === 0 ? (
            <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
              Carregando notificações fiscais...
            </p>
          ) : notifications.length === 0 ? (
            <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between rounded-lg border border-dashed border-[#DFD6BE] dark:border-[#323A27] bg-[#FAF6EC]/60 dark:bg-[#161A12]/60 px-4 py-3 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
              <span>
                {acceptanceMode === 'AUTO'
                  ? 'Nenhuma nota aceita automaticamente registrada ainda. Assim que uma NF-e destinada ao CNPJ desta loja for recebida, o aceite e a entrada de estoque serão notificados aqui.'
                  : 'Nenhuma notificação de entrada de nota fiscal recente. Para automatizar o aceite de notas destinadas ao seu CNPJ, selecione Aceite Automático (AUTO).'}
              </span>
            </div>
          ) : (
            <div className="divide-y divide-[#DFD6BE] dark:divide-[#323A27]">
              {notifications.slice(0, 5).map((notif) => (
                <div
                  key={notif.id}
                  className={`flex flex-col gap-2.5 py-3 sm:flex-row sm:items-start sm:justify-between ${
                    !notif.read ? 'bg-[#F5F8EC]/70 dark:bg-[#222B18]/50 -mx-2 px-2 rounded-lg' : ''
                  }`}
                >
                  <div className="flex items-start gap-2.5 min-w-0">
                    <div
                      className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                        notif.acceptanceMode === 'AUTO'
                          ? 'bg-[#E6EED4] dark:bg-[#27341B] text-[#3D4C20] dark:text-[#A9C27B]'
                          : 'bg-[#F1EBDB] dark:bg-[#2B2E22] text-[#4E5C2E] dark:text-[#D1C8B0]'
                      }`}
                    >
                      <PackageCheck className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-xs font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                          {notif.title}
                        </p>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide ${
                            notif.acceptanceMode === 'AUTO'
                              ? 'bg-[#3D4C20] text-[#FFFDF7]'
                              : 'bg-[#E6DFCA] dark:bg-[#2B3221] text-[#2C3618] dark:text-[#E0DAC5]'
                          }`}
                        >
                          {notif.acceptanceMode}
                        </span>
                        {!notif.read && (
                          <span className="rounded bg-[#B55835]/15 px-1.5 py-0.5 text-[10px] font-bold text-[#964427] dark:text-[#F2B59E]">
                            Nova
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-xs text-[#4E5C2E] dark:text-[#B4BEA3] leading-relaxed">
                        {notif.message}
                      </p>
                      <p className="mt-1 text-[11px] text-[#5B673D] dark:text-[#98A485] tabular-nums">
                        {notif.supplierName} · {formatBRL(notif.totalBrl)} · {notif.itemsIntegratedCount} item(ns) · {notif.batchesCreatedCount} lote(s) · {formatNotificationTime(notif.createdAtIso)}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => onNavigate('stock', 'batches')}
                      className="rounded-md border border-[#DFD6BE] dark:border-[#323A27] px-2.5 py-1 text-[11px] font-semibold text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] cursor-pointer whitespace-nowrap"
                    >
                      Ver estoque
                    </button>
                    <button
                      type="button"
                      onClick={() => onNavigate('fiscal', 'inbound')}
                      className="rounded-md border border-[#3D4C20]/35 px-2.5 py-1 text-[11px] font-semibold text-[#3D4C20] dark:text-[#A9C27B] hover:bg-[#E6EED4] dark:hover:bg-[#232D19] cursor-pointer whitespace-nowrap"
                    >
                      Ver NF-e
                    </button>
                    {!notif.read && !readOnly && (
                      <button
                        type="button"
                        onClick={() => void handleMarkNotificationRead(notif.id)}
                        className="rounded-md px-2 py-1 text-[11px] font-medium text-[#5B673D] dark:text-[#A7B293] hover:underline cursor-pointer whitespace-nowrap"
                      >
                        Marcar lida
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {storeId && (
        <StorefrontLinkCard
          storeId={storeId}
          storeName={storeName || 'Sua Loja'}
          compact
        />
      )}

      {/* KPIs principais */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5">
          <p className="text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">Valor em estoque (custo)</p>
          <p className="mt-2 text-2xl font-bold text-[#2C3618] dark:text-[#F4F1E6] tabular-nums">
            {formatBRL(totalInventoryCostValue)}
          </p>
          <p className="mt-1.5 text-xs text-[#4E5C2E] dark:text-[#B4BEA3] tabular-nums">
            {activeProducts.length} produtos · {variants.length} variações
          </p>
        </div>

        <div className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5">
          <p className="text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">Estoque abaixo do mínimo</p>
          <p className="mt-2 text-2xl font-bold text-[#2C3618] dark:text-[#F4F1E6] tabular-nums">
            {lowStockVariants.length}
          </p>
          <button
            type="button"
            onClick={() => onNavigate('stock', 'abc')}
            className="mt-1.5 inline-flex items-center gap-1 text-xs font-medium text-[#3D4C20] dark:text-[#A9C27B] hover:underline cursor-pointer"
          >
            Ver sugestão de compra
            <ArrowUpRight className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5">
          <p className="text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">Lotes vencidos ou até 30 dias</p>
          <p className="mt-2 text-2xl font-bold text-[#2C3618] dark:text-[#F4F1E6] tabular-nums">
            {expiredBatches.length + expiringSoonBatches.length}
          </p>
          <p className="mt-1.5 text-xs text-[#4E5C2E] dark:text-[#B4BEA3] tabular-nums">
            {expiredBatches.length} vencidos · {expiringSoonBatches.length} a vencer
          </p>
        </div>

        <div className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5">
          <p className="text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">Clientes &amp; saldo a prazo</p>
          <p className="mt-2 text-2xl font-bold text-[#2C3618] dark:text-[#F4F1E6] tabular-nums">
            {activeCustomers.length}
          </p>
          <p className="mt-1.5 text-xs text-[#4E5C2E] dark:text-[#B4BEA3] tabular-nums">
            Fiado em aberto: {formatBRL(totalReceivable)}
          </p>
        </div>
      </div>

      {/* Blocos operacionais */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5">
          <div className="flex items-center justify-between gap-4 border-b border-[#DFD6BE] dark:border-[#323A27] pb-3.5">
            <div className="flex items-center gap-2">
              <Boxes className="h-4 w-4 text-[#3D4C20] dark:text-[#A9C27B]" />
              <h2 className="text-base font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                Alerta de estoque mínimo
              </h2>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('stock', 'balances')}
              className="text-xs font-medium text-[#3D4C20] dark:text-[#A9C27B] hover:underline cursor-pointer whitespace-nowrap"
            >
              Gerenciar estoque
            </button>
          </div>

          {lowStockVariants.length === 0 ? (
            <p className="py-6 text-sm text-[#4E5C2E] dark:text-[#B4BEA3]">
              Todas as variações estão acima do estoque mínimo configurado.
            </p>
          ) : (
            <div className="divide-y divide-[#DFD6BE] dark:divide-[#323A27]">
              {lowStockVariants.slice(0, 6).map((v) => (
                <div
                  key={v.id}
                  className="flex items-center justify-between gap-4 py-3 text-sm"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium text-[#2C3618] dark:text-[#F4F1E6]">
                      {v.productName}
                    </p>
                    <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                      {v.label} · SKU {v.sku}
                    </p>
                  </div>
                  <div className="text-right shrink-0 tabular-nums">
                    <p className="font-semibold text-[#964427] dark:text-[#E5987C]">
                      {v.isBulk ? formatKg(v.stockQty) : `${v.stockQty} un`}
                    </p>
                    <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                      Mínimo: {v.isBulk ? formatKg(v.minStock) : `${v.minStock} un`}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5">
          <div className="flex items-center justify-between gap-4 border-b border-[#DFD6BE] dark:border-[#323A27] pb-3.5">
            <div className="flex items-center gap-2">
              <CalendarClock className="h-4 w-4 text-[#B55835] dark:text-[#E5987C]" />
              <h2 className="text-base font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                Lotes próximos do vencimento (FEFO)
              </h2>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('stock', 'batches')}
              className="text-xs font-medium text-[#3D4C20] dark:text-[#A9C27B] hover:underline cursor-pointer whitespace-nowrap"
            >
              Ver todos os lotes
            </button>
          </div>

          {expiredBatches.length === 0 && expiringSoonBatches.length === 0 ? (
            <p className="py-6 text-sm text-[#4E5C2E] dark:text-[#B4BEA3]">
              Nenhum lote vencido ou com vencimento nos próximos 30 dias.
            </p>
          ) : (
            <div className="divide-y divide-[#DFD6BE] dark:divide-[#323A27]">
              {[...expiredBatches, ...expiringSoonBatches].slice(0, 6).map((b) => {
                const days = daysUntil(b.expiresAt);
                const expired = days < 0;
                return (
                  <div
                    key={b.id}
                    className="flex items-center justify-between gap-4 py-3 text-sm"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium text-[#2C3618] dark:text-[#F4F1E6]">
                        {b.productName}
                      </p>
                      <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                        Lote {b.batchCode} · {b.variantLabel} · Saldo: {b.quantity}
                      </p>
                    </div>
                    <div className="text-right shrink-0 tabular-nums">
                      <p
                        className={`inline-flex items-center gap-1 text-xs font-semibold ${
                          expired ? 'text-[#964427] dark:text-[#E5987C]' : 'text-[#8C5310] dark:text-[#E3B369]'
                        }`}
                      >
                        <AlertTriangle className="h-3.5 w-3.5" />
                        {expired
                          ? 'Vencido (bloqueado)'
                          : `Vence em ${days} dias`}
                      </p>
                      <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                        {formatDateBR(b.expiresAt)}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* Ultimas movimentacoes e atalho de clientes */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <section className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5 lg:col-span-2">
          <div className="flex items-center justify-between border-b border-[#DFD6BE] dark:border-[#323A27] pb-3.5">
            <h2 className="text-base font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
              Movimentações recentes de estoque
            </h2>
            <button
              type="button"
              onClick={() => onNavigate('stock', 'movements')}
              className="text-xs font-medium text-[#3D4C20] dark:text-[#A9C27B] hover:underline cursor-pointer"
            >
              Histórico completo
            </button>
          </div>

          {movements.length === 0 ? (
            <p className="py-6 text-sm text-[#4E5C2E] dark:text-[#B4BEA3]">
              Nenhuma movimentação registrada ainda. Experimente abrir um saco para granel ou importar um XML.
            </p>
          ) : (
            <div className="divide-y divide-[#DFD6BE] dark:divide-[#323A27]">
              {movements.slice(0, 5).map((m) => (
                <div
                  key={m.id}
                  className="flex items-center justify-between gap-4 py-3 text-sm"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium text-[#2C3618] dark:text-[#F4F1E6]">
                      {m.productName} ({m.variantLabel})
                    </p>
                    <p className="truncate text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                      {m.reason} · por {m.actorName}
                    </p>
                  </div>
                  <span
                    className={`shrink-0 font-mono text-xs font-semibold tabular-nums ${
                      m.quantityDelta >= 0 ? 'text-[#556B2F] dark:text-[#A9C27B]' : 'text-[#964427] dark:text-[#E5987C]'
                    }`}
                  >
                    {m.quantityDelta >= 0 ? `+${m.quantityDelta}` : m.quantityDelta}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5 flex flex-col justify-between">
          <div>
            <div className="flex items-center gap-2">
              <Users className="h-4 w-4 text-[#3D4C20] dark:text-[#A9C27B]" />
              <h2 className="text-base font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                Atendimento &amp; Cadastro
              </h2>
            </div>
            <p className="mt-2 text-sm leading-relaxed text-[#4E5C2E] dark:text-[#B4BEA3]">
              Cadastre tutores e produtores rurais com busca automática por CEP, ficha de animais (vacinas e consumo diário de ração) e consentimento LGPD.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('customers')}
            className="mt-5 w-full rounded-lg bg-[#3D4C20] py-2.5 text-sm font-medium text-[#FFFDF7] hover:bg-[#4B5D28] transition-colors cursor-pointer"
          >
            Abrir cadastro de clientes
          </button>
        </section>
      </div>
    </div>
  );
};
