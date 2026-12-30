import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Barcode,
  Calendar,
  CheckCircle2,
  CloudOff,
  CreditCard,
  FileText,
  HelpCircle,
  Keyboard,
  Lock,
  Minus,
  Monitor,
  Plus,
  Printer,
  ReceiptText,
  RefreshCw,
  Scale,
  Search,
  ShoppingCart,
  Tag,
  Trash2,
  User,
  Wallet,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import {
  ApiEntitlementError,
  closeRegisterSessionViaServer,
  createPdvDynamicPixViaServer,
  downloadFiscalArtifactBlob,
  fetchStoreFiscalConfig,
  pollCheckoutIntentStatusViaServer,
  openRegisterSessionViaServer,
  recordRegisterMovementViaServer,
  syncPdvSaleViaServer,
} from '../lib/apiClient.ts';
import { isValidCpfOrCnpj, normalizeCpfOrCnpj } from '../lib/fiscalIdentifiers.ts';
import { needsRecipe } from '../lib/controlledSale.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { countLabel, saveBlob } from './fiscal/panel.ts';
import { PendingSalesPanel } from './PendingSalesPanel.tsx';
import { SearchPicker, useCustomerSearch } from './SearchPicker.tsx';
import { allocateBatchesFEFO, roundQty3, sellableQty } from '../lib/fefoEngine.ts';
import type { UnifiedCheckoutIntentResponse } from '../types/domain.ts';
import {
  buildOutboxSyncPayload,
  clearSyncedOutbox,
  discardRefusedSale,
  enqueueOfflineTransaction,
  listOfflineOutbox,
  mayHaveBeenRecorded,
  updateOfflineOutboxRecord,
  wasSaleRefused,
  type OutboxTransactionRecord,
} from '../lib/offlineDb.ts';
import { parseScaleBarcodeEan13 } from '../lib/scaleBarcode.ts';
import {
  connectSerialScale,
  connectUsbScale,
  createScaleStabilityTracker,
  detectScaleCapabilities,
  parseManualWeightKg,
  parseScaleFrame,
  SCALE_MIN_WEIGHT_KG,
  SCALE_STABILITY_MS,
  type ParsedScaleReading,
  type ScaleConnectionHandle,
  type ScaleStabilityState,
  type ScaleTransport,
} from '../lib/scaleEngine.ts';
import { describeBatchExpiry, formatBRL, formatKg, formatQty, makeSafeId, parseBrlInput, textFilter, todayIsoDate } from '../lib/utils.ts';
import type {
  Customer,
  FeatureKey,
  FiscalDocument,
  PdvSalePayload,
  Product,
  ProductBatch,
  ProductVariant,
  RegisterSession,
  StoreOrder,
} from '../types/domain.ts';
import { usePrivacy } from './Privacy.tsx';

interface PdvCartLine {
  variant: ProductVariant;
  qty: number;
  unitPrice: number;
  batchHint?: string;
}

interface ReceiptPreviewData {
  orderNumber: string;
  createdAtIso: string;
  customerName: string;
  paymentMethod: string;
  items: Array<{ name: string; label: string; qty: number; unitPrice: number; isBulk: boolean }>;
  subtotalBrl: number;
  discountBrl: number;
  totalBrl: number;
  cashReceivedBrl?: number;
  changeBrl?: number;
  offlinePending?: boolean;
  fiscalDoc?: FiscalDocument | null;
  fiscalWarning?: string;
}

const NOTE_OPTIONS = [
  { id: 'none', label: 'Recibo Balcão' },
  { id: '65', label: 'NFC-e (Mod. 65)' },
  { id: '55', label: 'NF-e (Mod. 55)' },
] as const;

interface PdvPosViewProps {
  storeId: string;
  storeTitle: string;
  storeCnpj?: string;
  storeCityUf?: string;
  variants: ProductVariant[];
  products: Product[];
  batches: ProductBatch[];
  customers: Customer[];
  registerSessions: RegisterSession[];
  effectiveFeatures: FeatureKey[];
  billingStatus?: string;
  actorUid: string;
  actorName: string;
  readOnly?: boolean;
  isDemoPresenter?: boolean;
  publicDemo?: boolean;
  onEntitlementError: (err: ApiEntitlementError) => void;
  /** Falta para quem não cuida do plano. */
  onNavigateToBilling?: () => void;
  onRefresh: () => Promise<void>;
}

const PAYMENT_LABELS: Record<PdvSalePayload['paymentMethod'], string> = {
  dinheiro: 'Dinheiro',
  pix: 'Pix',
  debito: 'Cartão Débito',
  credito: 'Cartão Crédito',
  crediario: 'Crediário / Fiado',
};

export const PdvPosView: React.FC<PdvPosViewProps> = ({
  storeId,
  storeTitle,
  storeCnpj,
  storeCityUf,
  variants,
  products,
  batches,
  customers,
  registerSessions,
  effectiveFeatures,
  actorName,
  readOnly,
  isDemoPresenter,
  publicDemo = false,
  onEntitlementError,
  onNavigateToBilling,
  onRefresh,
}) => {
  const privacy = usePrivacy();
  const customerSearch = useCustomerSearch();
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [simulatedOffline, setSimulatedOffline] = useState(false);
  const effectiveOnline = isOnline && !simulatedOffline;
  const [outbox, setOutbox] = useState<OutboxTransactionRecord[]>([]);
  const [syncingOutbox, setSyncingOutbox] = useState(false);
  const [isOutboxOpen, setIsOutboxOpen] = useState(false);
  const [selectedRegisterId, setSelectedRegisterId] = useState<string>('');

  const [searchInput, setSearchInput] = useState('');
  const [scaleBanner, setScaleBanner] = useState<string | null>(null);
  const [cart, setCart] = useState<PdvCartLine[]>([]);
  const cartRef = useRef(cart);
  cartRef.current = cart;
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>('');
  const [paymentMethod, setPaymentMethod] =
    useState<PdvSalePayload['paymentMethod']>('pix');
  const [pdvPixIntent, setPdvPixIntent] = useState<UnifiedCheckoutIntentResponse | null>(null);
  const [pdvPixBusy, setPdvPixBusy] = useState(false);
  const [pdvPixCopied, setPdvPixCopied] = useState(false);
  const pdvPixIntentId = pdvPixIntent?.intentId;
  const pdvPixStatus = pdvPixIntent?.status;
  const [discountPercent, setDiscountPercent] = useState<number>(0);
  const [cashReceived, setCashReceived] = useState<string>('');
  const [fiscalMode, setFiscalMode] = useState<'none' | '65' | '55'>('none');
  /** CPF na nota pedido no caixa; vazio usa o do cliente cadastrado. */
  const [noteDocument, setNoteDocument] = useState('');
  /** A loja deu ciência e a nota sai em toda venda do caixa. */
  const [isNoteAutomatic, setIsNoteAutomatic] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<ReceiptPreviewData | null>(null);

  // Estados de interface do Balcão Frente de Caixa (não interferem na emissão fiscal)
  const [selectedCartVariantId, setSelectedCartVariantId] = useState<string | null>(null);
  const [workspaceTab, setWorkspaceTab] = useState<'balcao' | 'balanca'>('balcao');
  const [priceCheckMode, setPriceCheckMode] = useState(false);
  const [paymentModalOpen, setPaymentModalOpen] = useState(false);
  const [helpModalOpen, setHelpModalOpen] = useState(false);
  const [keypadOpen, setKeypadOpen] = useState(false);
  const [qtyModalOpen, setQtyModalOpen] = useState(false);
  const [qtyModalValue, setQtyModalValue] = useState('1');
  const [clockText, setClockText] = useState(() => {
    const now = new Date();
    const dd = String(now.getDate()).padStart(2, '0');
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const yyyy = now.getFullYear();
    const hh = String(now.getHours()).padStart(2, '0');
    const mi = String(now.getMinutes()).padStart(2, '0');
    return `${dd}/${mm}/${yyyy} - ${hh}:${mi}`;
  });

  useEffect(() => {
    const formatClock = () => {
      const now = new Date();
      const dd = String(now.getDate()).padStart(2, '0');
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      const yyyy = now.getFullYear();
      const hh = String(now.getHours()).padStart(2, '0');
      const mi = String(now.getMinutes()).padStart(2, '0');
      setClockText(`${dd}/${mm}/${yyyy} - ${hh}:${mi}`);
    };
    const timer = window.setInterval(formatClock, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // Modal de Caixa (Abertura, Sangria, Suprimento, Fechamento)
  const [cashModalOpen, setCashModalOpen] = useState(false);
  const [cashModalTab, setCashModalTab] = useState<'open' | 'movement' | 'close'>('open');
  const [openingFloatStr, setOpeningFloatStr] = useState('150.00');
  const [registerNameInput, setRegisterNameInput] = useState('Caixa 01 · Balcão');
  const [movementType, setMovementType] = useState<'sangria' | 'suprimento'>('sangria');
  const [movementAmountStr, setMovementAmountStr] = useState('50.00');
  const [movementNote, setMovementNote] = useState('');
  const [closingCountedStr, setClosingCountedStr] = useState('0.00');
  const [cashBusy, setCashBusy] = useState(false);

  const searchRef = useRef<HTMLInputElement | null>(null);
  const discountInputRef = useRef<HTMLInputElement | null>(null);
  const manualWeightRef = useRef<HTMLInputElement | null>(null);
  const lastAddedVariantRef = useRef<string | null>(null);

  // Estado da Balança Serial / USB / Manual (auto-inserção após 1,5 s estável)
  const bulkVariants = useMemo(
    () => variants.filter((v) => v.active && v.isBulk),
    [variants],
  );
  const [selectedBulkVariantId, setSelectedBulkVariantId] = useState<string>('');
  const selectedBulkVariant = useMemo(
    () =>
      bulkVariants.find((v) => v.id === selectedBulkVariantId) ||
      bulkVariants[0] ||
      null,
    [bulkVariants, selectedBulkVariantId],
  );
  const [scaleTransport, setScaleTransport] = useState<ScaleTransport>('manual');
  const [scaleBaudRate, setScaleBaudRate] = useState<number>(9600);
  const [scaleConnecting, setScaleConnecting] = useState(false);
  const [scaleConnectedLabel, setScaleConnectedLabel] = useState<string | null>(null);
  const [scaleError, setScaleError] = useState<string | null>(null);
  const [manualWeightInput, setManualWeightInput] = useState('');
  const [scaleAutoInsertEnabled, setScaleAutoInsertEnabled] = useState(true);
  const [scaleSimulating, setScaleSimulating] = useState(false);
  const [scaleState, setScaleState] = useState<ScaleStabilityState>({
    status: 'idle',
    weightKg: 0,
    anchorWeightKg: null,
    elapsedMs: 0,
    progress: 0,
    isStable: false,
    committed: false,
    shouldCommit: false,
    committedWeightKg: null,
  });
  const scaleCapabilities = useMemo(() => detectScaleCapabilities(), []);
  const scaleConnectionRef = useRef<ScaleConnectionHandle | null>(null);
  const scaleTrackerRef = useRef(
    createScaleStabilityTracker({
      stabilityMs: SCALE_STABILITY_MS,
      minWeightKg: SCALE_MIN_WEIGHT_KG,
    }),
  );
  const scaleSimTimerRef = useRef<number | null>(null);
  const selectedBulkVariantRef = useRef<ProductVariant | null>(null);
  const scaleAutoInsertRef = useRef<boolean>(true);
  const latestReadingRef = useRef<{ weightKg: number; stableFlag: boolean } | null>(null);

  useEffect(() => {
    selectedBulkVariantRef.current = selectedBulkVariant;
  }, [selectedBulkVariant]);

  useEffect(() => {
    scaleAutoInsertRef.current = scaleAutoInsertEnabled;
  }, [scaleAutoInsertEnabled]);

  useEffect(() => {
    if (!selectedBulkVariantId && bulkVariants.length > 0) {
      setSelectedBulkVariantId(bulkVariants[0].id);
    }
  }, [bulkVariants, selectedBulkVariantId]);

  useEffect(() => {
    return () => {
      if (scaleSimTimerRef.current !== null) {
        window.clearInterval(scaleSimTimerRef.current);
      }
      if (scaleConnectionRef.current) {
        void scaleConnectionRef.current.disconnect();
        scaleConnectionRef.current = null;
      }
    };
  }, []);

  const hasFiscalFeature = publicDemo || effectiveFeatures.includes('fiscal_nfce_nfe');
  const hasScaleFeature = publicDemo || effectiveFeatures.includes('peripherals_scale_thermal');
  const hasFinancialFeature = publicDemo || effectiveFeatures.includes('financial_module');
  const hasCrediarioFeature =
    effectiveFeatures.includes('crediario_caderneta') || hasFinancialFeature;

  useEffect(() => {
    if (!hasFiscalFeature && fiscalMode !== 'none') {
      setFiscalMode('none');
    }
  }, [hasFiscalFeature, fiscalMode]);

  const openSessions = useMemo(
    () => registerSessions.filter((s) => s.status === 'open'),
    [registerSessions],
  );

  const activeSession = useMemo(
    () =>
      openSessions.find((s) => s.id === selectedRegisterId) ||
      openSessions[0] ||
      null,
    [openSessions, selectedRegisterId],
  );

  const productMap = useMemo(() => {
    const map = new Map<string, Product>();
    for (const p of products) map.set(p.id, p);
    return map;
  }, [products]);

  const recipeItems = cart.flatMap((line) => {
    const product = productMap.get(line.variant.productId);
    return product && needsRecipe(product.restrictionType) ? [product.name] : [];
  });

  const loadOutbox = useCallback(async () => {
    if (!storeId || publicDemo) return;
    const list = await listOfflineOutbox(storeId);
    setOutbox(list.filter((r) => r.status !== 'synced'));
  }, [publicDemo, storeId]);

  const outboxSyncRunningRef = useRef(false);
  const syncOutboxNow = useCallback(async () => {
    if (!storeId || readOnly || publicDemo || !navigator.onLine || simulatedOffline) return;
    if (outboxSyncRunningRef.current) return;
    outboxSyncRunningRef.current = true;
    const list = await listOfflineOutbox(storeId);
    // "syncing" aqui é envio interrompido (aba fechada no meio); o servidor ignora repetição.
    const pending = list.filter((r) => r.status !== 'synced');
    if (pending.length === 0) {
      outboxSyncRunningRef.current = false;
      return;
    }

    setSyncingOutbox(true);
    let syncedCount = 0;
    const syncWarnings: string[] = [];
    for (const rec of pending) {
      const payload = buildOutboxSyncPayload(
        rec,
        openSessions.map((s) => s.id),
        activeSession?.id,
      );
      if (!payload) {
        await updateOfflineOutboxRecord(rec.clientTransactionId, {
          status: 'pending',
          lastError: 'Abra um caixa para enviar esta venda.',
        });
        continue;
      }
      try {
        // Alguém pode ter tirado a venda da lista enquanto as outras eram enviadas.
        if (!(await updateOfflineOutboxRecord(rec.clientTransactionId, { status: 'syncing' }))) continue;
        const synced = await syncPdvSaleViaServer(payload);
        for (const warning of [synced.fiscalWarning, synced.saleWarning]) {
          if (warning) syncWarnings.push(`${synced.order.orderNumber}: ${warning}`);
        }
        await updateOfflineOutboxRecord(rec.clientTransactionId, {
          status: 'synced',
          syncedAtIso: new Date().toISOString(),
          lastError: undefined,
        });
        syncedCount += 1;
      } catch (err) {
        await updateOfflineOutboxRecord(rec.clientTransactionId, {
          status: wasSaleRefused(err) ? 'error' : 'pending',
          lastError: classifyError(err).userMessage,
        });
      }
    }
    await clearSyncedOutbox(storeId);
    await loadOutbox();
    outboxSyncRunningRef.current = false;
    setSyncingOutbox(false);
    if (syncedCount > 0) {
      setFeedback(
        `${countLabel(syncedCount, 'venda enviada', 'vendas enviadas')}: estoque e caixa atualizados.`,
      );
      if (syncWarnings.length > 0) setErrorMsg(syncWarnings.join(' '));
      await onRefresh();
    }
  }, [activeSession?.id, loadOutbox, onRefresh, openSessions, publicDemo, readOnly, simulatedOffline, storeId]);

  useEffect(() => {
    void loadOutbox();
  }, [loadOutbox]);

  useEffect(() => {
    if (effectiveOnline) {
      void syncOutboxNow();
    }
  }, [effectiveOnline, syncOutboxNow]);

  useEffect(() => {
    const onOnline = () => {
      setIsOnline(true);
      void syncOutboxNow();
    };
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [syncOutboxNow]);

  const today = todayIsoDate();

  /** Lote vencido não sai pelo caixa. O servidor confere de novo. */
  const expiryProblem = useCallback(
    (variant: ProductVariant, qty: number): string | null => {
      const lots = batches.filter((b) => b.variantId === variant.id);
      const sellable = sellableQty(variant.stockQty, lots, today);
      if (qty <= sellable || qty > variant.stockQty) return null;
      return `Só há ${formatQty(sellable)} de ${variant.productName} dentro da validade. Dê baixa no lote vencido em Estoque & Lotes.`;
    },
    [batches, today],
  );

  const addVariantToCart = useCallback(
    (variant: ProductVariant, customQty?: number) => {
      setErrorMsg(null);
      const step = customQty ?? (variant.isBulk ? 0.5 : 1);
      const fefo = allocateBatchesFEFO(batches, variant.id, step, today);
      // O leitor da balança guarda esta função ao conectar: o cupom vem da referência, que está sempre atual.
      const inCart = cartRef.current.find((l) => l.variant.id === variant.id)?.qty ?? 0;
      const expiry = expiryProblem(variant, roundQty3(inCart + step));
      if (expiry) {
        setErrorMsg(expiry);
        return;
      }
      const firstBatch = fefo.allocations[0];
      const hint = firstBatch
        ? `Lote ${firstBatch.batchCode} · ${describeBatchExpiry(firstBatch.expiresAt)}`
        : undefined;

      setCart((prev) => {
        const existing = prev.find((l) => l.variant.id === variant.id);
        if (existing) {
          return prev.map((l) =>
            l.variant.id === variant.id
              ? { ...l, qty: roundQty3(l.qty + step), batchHint: hint || l.batchHint }
              : l,
          );
        }
        return [
          ...prev,
          {
            variant,
            qty: roundQty3(step),
            unitPrice: variant.salePrice,
            batchHint: hint,
          },
        ];
      });
      lastAddedVariantRef.current = variant.id;
    },
    [batches, expiryProblem, today],
  );

  const handleScaleReading = useCallback(
    (reading: ParsedScaleReading) => {
      latestReadingRef.current = {
        weightKg: reading.weightKg,
        stableFlag: reading.stableFlag,
      };
      const next = scaleTrackerRef.current.update({
        weightKg: reading.weightKg,
        stableFlag: reading.stableFlag,
        nowMs: Date.now(),
      });
      setScaleState(next);

      if (next.shouldCommit && scaleAutoInsertRef.current) {
        const target = selectedBulkVariantRef.current;
        if (target && next.committedWeightKg && next.committedWeightKg > 0) {
          addVariantToCart(target, next.committedWeightKg);
          const subtotal =
            Math.round(next.committedWeightKg * target.salePrice * 100) / 100;
          setScaleBanner(
            `Peso estabilizado por 1,5 s: ${target.productName} · ${formatKg(next.committedWeightKg)} (${formatBRL(subtotal)}) inserido automaticamente na nota.`,
          );
          setScaleError(null);
        }
      }
    },
    [addVariantToCart],
  );

  // Atualiza barra de progresso continuamente mesmo se a balança enviar poucos pacotes por segundo
  useEffect(() => {
    if (!scaleConnectedLabel && !scaleSimulating) return;
    const interval = window.setInterval(() => {
      const latest = latestReadingRef.current;
      if (!latest || latest.weightKg < SCALE_MIN_WEIGHT_KG) return;
      const next = scaleTrackerRef.current.update({
        weightKg: latest.weightKg,
        stableFlag: latest.stableFlag,
        nowMs: Date.now(),
      });
      setScaleState(next);
      if (next.shouldCommit && scaleAutoInsertRef.current) {
        const target = selectedBulkVariantRef.current;
        if (target && next.committedWeightKg && next.committedWeightKg > 0) {
          addVariantToCart(target, next.committedWeightKg);
          const subtotal =
            Math.round(next.committedWeightKg * target.salePrice * 100) / 100;
          setScaleBanner(
            `Peso estabilizado por 1,5 s: ${target.productName} · ${formatKg(next.committedWeightKg)} (${formatBRL(subtotal)}) inserido automaticamente na nota.`,
          );
          setScaleError(null);
        }
      }
    }, 100);
    return () => window.clearInterval(interval);
  }, [addVariantToCart, scaleConnectedLabel, scaleSimulating]);

  const stopScaleSimulation = useCallback(() => {
    if (scaleSimTimerRef.current !== null) {
      window.clearInterval(scaleSimTimerRef.current);
      scaleSimTimerRef.current = null;
    }
    setScaleSimulating(false);
  }, []);

  const disconnectCurrentScale = useCallback(async () => {
    stopScaleSimulation();
    if (scaleConnectionRef.current) {
      await scaleConnectionRef.current.disconnect();
      scaleConnectionRef.current = null;
    }
    setScaleConnectedLabel(null);
    latestReadingRef.current = null;
    scaleTrackerRef.current.reset();
    setScaleState({
      status: 'idle',
      weightKg: 0,
      anchorWeightKg: null,
      elapsedMs: 0,
      progress: 0,
      isStable: false,
      committed: false,
      shouldCommit: false,
      committedWeightKg: null,
    });
  }, [stopScaleSimulation]);

  const fallbackToManualWithError = useCallback((message: string) => {
    setScaleConnectedLabel(null);
    setScaleTransport('manual');
    setScaleError(message);
    latestReadingRef.current = null;
    scaleTrackerRef.current.reset();
    setScaleState({
      status: 'idle',
      weightKg: 0,
      anchorWeightKg: null,
      elapsedMs: 0,
      progress: 0,
      isStable: false,
      committed: false,
      shouldCommit: false,
      committedWeightKg: null,
    });
    window.setTimeout(() => manualWeightRef.current?.focus(), 60);
  }, []);

  const handleConnectSerial = async () => {
    if (!hasScaleFeature) {
      onEntitlementError(
        new ApiEntitlementError({
          code: 'FEATURE_NOT_INCLUDED',
          message:
            'Integração direta com balança Serial está disponível a partir do plano Essential.',
          correlationId: 'pdv_scale_serial',
          upgradePlanId: 'essential',
        }),
      );
      return;
    }
    setScaleConnecting(true);
    setScaleError(null);
    await disconnectCurrentScale();
    try {
      const handle = await connectSerialScale({
        baudRate: scaleBaudRate,
        onReading: handleScaleReading,
        onError: (msg) => fallbackToManualWithError(msg),
      });
      scaleConnectionRef.current = handle;
      setScaleTransport('serial');
      setScaleConnectedLabel(handle.label);
      setScaleBanner(
        `${handle.label} conectada. Coloque o produto na balança — após 1,5 s estável, o item entra automaticamente na nota.`,
      );
    } catch (err) {
      fallbackToManualWithError(
        err instanceof Error
          ? err.message
          : 'Falha ao conectar na balança Serial. Use o lançamento manual.',
      );
    } finally {
      setScaleConnecting(false);
    }
  };

  const handleConnectUsb = async () => {
    if (!hasScaleFeature) {
      onEntitlementError(
        new ApiEntitlementError({
          code: 'FEATURE_NOT_INCLUDED',
          message:
            'Integração direta com balança USB está disponível a partir do plano Essential.',
          correlationId: 'pdv_scale_usb',
          upgradePlanId: 'essential',
        }),
      );
      return;
    }
    setScaleConnecting(true);
    setScaleError(null);
    await disconnectCurrentScale();
    try {
      const handle = await connectUsbScale({
        onReading: handleScaleReading,
        onError: (msg) => fallbackToManualWithError(msg),
      });
      scaleConnectionRef.current = handle;
      setScaleTransport('usb');
      setScaleConnectedLabel(handle.label);
      setScaleBanner(
        `${handle.label} conectada. Coloque o produto na balança — após 1,5 s estável, o item entra automaticamente na nota.`,
      );
    } catch (err) {
      fallbackToManualWithError(
        err instanceof Error
          ? err.message
          : 'Falha ao conectar na balança USB. Use o lançamento manual.',
      );
    } finally {
      setScaleConnecting(false);
    }
  };

  const handleManualWeightInsert = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!selectedBulkVariant) {
      setScaleError('Nenhum produto a granel disponível para lançar peso.');
      return;
    }
    const kg = parseManualWeightKg(manualWeightInput);
    if (kg === null) {
      setScaleError('Informe um peso válido em kg (ex.: 1,250 ou 0.750).');
      manualWeightRef.current?.focus();
      return;
    }
    setScaleError(null);
    addVariantToCart(selectedBulkVariant, kg);
    const subtotal = Math.round(kg * selectedBulkVariant.salePrice * 100) / 100;
    setScaleBanner(
      `Peso manual lançado na nota: ${selectedBulkVariant.productName} · ${formatKg(kg)} (${formatBRL(subtotal)}).`,
    );
    setManualWeightInput('');
    manualWeightRef.current?.focus();
  };

  const handleSimulateScaleStabilization = () => {
    if (!selectedBulkVariant) {
      setScaleError('Nenhum produto a granel disponível nesta unidade.');
      return;
    }
    stopScaleSimulation();
    setScaleError(null);
    latestReadingRef.current = null;
    scaleTrackerRef.current.reset();
    setScaleSimulating(true);

    // Simula oscilação rápida inicial e depois 1,5 s estável em 1,250 kg
    let tick = 0;
    const targetKg = 1.25;
    handleScaleReading({
      weightKg: 1.21,
      unit: 'kg',
      stableFlag: false,
      raw: 'US,GS,+001.210kg',
    });

    scaleSimTimerRef.current = window.setInterval(() => {
      tick += 1;
      if (tick === 1) {
        handleScaleReading({
          weightKg: targetKg,
          unit: 'kg',
          stableFlag: true,
          raw: 'ST,GS,+001.250kg',
        });
      } else if (tick < 20) {
        handleScaleReading({
          weightKg: targetKg,
          unit: 'kg',
          stableFlag: true,
          raw: 'ST,GS,+001.250kg',
        });
      } else {
        stopScaleSimulation();
      }
    }, 110);
  };

  const handleBarcodeOrSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = searchInput.trim();
    if (!raw) return;

    const scaleParsed = parseScaleBarcodeEan13(raw, variants);
    if (scaleParsed && scaleParsed.matchedVariant) {
      if (!hasScaleFeature) {
        onEntitlementError(
          new ApiEntitlementError({
            code: 'FEATURE_NOT_INCLUDED',
            message:
              'Leitura automática de etiquetas EAN-13 de balança está disponível a partir do plano Essential.',
            correlationId: 'pdv_scale_barcode',
            upgradePlanId: 'essential',
          }),
        );
        return;
      }
      addVariantToCart(scaleParsed.matchedVariant, scaleParsed.weightKg);
      setScaleBanner(
        `Etiqueta EAN-13 de balança lida: ${scaleParsed.matchedVariant.productName} · ${formatKg(scaleParsed.weightKg)}`,
      );
      setSearchInput('');
      return;
    }
    if (scaleParsed && !scaleParsed.matchedVariant) {
      setScaleBanner(
        `Etiqueta EAN-13 de balança detectada (cód. ${scaleParsed.itemCode}, ${formatKg(scaleParsed.weightKg)}), mas nenhum produto a granel com esse SKU/código foi encontrado.`,
      );
    }

    // Suporta também balanças USB em modo "Keyboard Wedge" que digitam ex.: "ST,GS,+001.250kg" + Enter
    if (!scaleParsed && selectedBulkVariant && /[0-9].*(kg|g)\b/i.test(raw)) {
      const wedge = parseScaleFrame(raw);
      if (wedge && wedge.weightKg >= SCALE_MIN_WEIGHT_KG) {
        addVariantToCart(selectedBulkVariant, wedge.weightKg);
        const subtotal =
          Math.round(wedge.weightKg * selectedBulkVariant.salePrice * 100) / 100;
        setScaleBanner(
          `Balança USB (teclado): ${selectedBulkVariant.productName} · ${formatKg(wedge.weightKg)} (${formatBRL(subtotal)}) inserido na nota.`,
        );
        setSearchInput('');
        return;
      }
    }

    const exact = variants.find(
      (v) =>
        v.active &&
        (v.barcode === raw || v.sku.toLowerCase() === raw.toLowerCase()),
    );
    if (exact) {
      addVariantToCart(exact);
      setSearchInput('');
    }
  };

  const { filteredVariants, offSaleVariant } = useMemo(() => {
    const matches = textFilter(searchInput);
    const found = variants.filter((v) => matches(v.productName, v.label, v.sku, v.barcode || ''));
    const onSale = found.filter((v) => v.active);
    return { filteredVariants: onSale.slice(0, 24), offSaleVariant: onSale.length === 0 ? found[0] : undefined };
  }, [searchInput, variants]);

  const nonFiscalVariantIds = useMemo(() => {
    const set = new Set<string>();
    for (const v of variants) {
      if (v.excludeFromFiscal) set.add(v.id);
    }
    for (const b of batches) {
      if (b.excludeFromFiscal && b.quantity > 0 && b.status === 'ativo') {
        set.add(b.variantId);
      }
    }
    return set;
  }, [variants, batches]);

  const nonFiscalCartCount = useMemo(
    () => cart.filter((line) => nonFiscalVariantIds.has(line.variant.id)).length,
    [cart, nonFiscalVariantIds],
  );

  const totals = useMemo(() => {
    const subtotal = cart.reduce((sum, l) => sum + l.qty * l.unitPrice, 0);
    const pct = Math.max(0, Math.min(30, Number(discountPercent || 0)));
    const discountBrl = Math.round(((subtotal * pct) / 100 + Number.EPSILON) * 100) / 100;
    const totalBrl = Math.max(
      0,
      Math.round((subtotal - discountBrl + Number.EPSILON) * 100) / 100,
    );
    return {
      subtotalBrl: Math.round((subtotal + Number.EPSILON) * 100) / 100,
      discountBrl,
      totalBrl,
    };
  }, [cart, discountPercent]);

  // O QR Code vale só para a loja e o total em que foi gerado: mudou o carrinho, o código some, mesmo o que ainda está chegando.
  const pdvPixRequestRef = useRef(0);
  useEffect(() => {
    pdvPixRequestRef.current += 1;
    setPdvPixIntent(null);
  }, [storeId, totals.totalBrl, paymentMethod]);

  useEffect(() => {
    if (!pdvPixIntentId || pdvPixStatus !== 'pending') return undefined;
    const timer = window.setInterval(() => {
      void pollCheckoutIntentStatusViaServer(storeId, pdvPixIntentId)
        .then((res) => {
          if (res.status !== 'pending') {
            setPdvPixIntent((prev) =>
              prev && prev.intentId === pdvPixIntentId ? { ...prev, status: res.status } : prev,
            );
          }
        })
        .catch(() => {
          // Falha de rede pontual: a próxima consulta tenta de novo.
        });
    }, 4000);
    return () => window.clearInterval(timer);
  }, [pdvPixIntentId, pdvPixStatus, storeId]);

  const cashReceivedNum = parseBrlInput(cashReceived) ?? 0;
  const cashReceivedInvalid =
    paymentMethod === 'dinheiro' && cashReceived.trim() !== '' && parseBrlInput(cashReceived) === null;
  const changeBrl =
    paymentMethod === 'dinheiro' && cashReceivedNum > totals.totalBrl
      ? Math.round((cashReceivedNum - totals.totalBrl + Number.EPSILON) * 100) / 100
      : 0;

  const selectedCustomer = useMemo(
    () => customers.find((c) => c.id === selectedCustomerId) || null,
    [customers, selectedCustomerId],
  );
  // O campo só aparece com nota escolhida: escondido, o que ficou digitado não vale.
  const typedDocument = fiscalMode === 'none' ? '' : normalizeCpfOrCnpj(noteDocument);
  const isNoteForOther = Boolean(typedDocument && selectedCustomer?.document) && typedDocument !== normalizeCpfOrCnpj(selectedCustomer?.document);

  // O CPF digitado é da venda em andamento: sem itens, a próxima começa em branco.
  useEffect(() => {
    if (cart.length === 0) setNoteDocument('');
  }, [cart.length]);

  useEffect(() => {
    if (!hasFiscalFeature || publicDemo) return;
    let isStale = false;
    // Sem resposta, vale a escolha feita na tela: quem decide a automática é o servidor.
    fetchStoreFiscalConfig(storeId)
      .then(({ config }) => {
        if (isStale) return;
        const { issue } = config.automation;
        const isAutomatic = issue.enabled && issue.triggers.counter;
        setIsNoteAutomatic(isAutomatic);
        if (isAutomatic) setFiscalMode((prev) => (prev === 'none' ? '65' : prev));
      })
      .catch(() => undefined);
    return () => {
      isStale = true;
    };
  }, [hasFiscalFeature, publicDemo, storeId]);

  const handleCycleFiscalMode = useCallback(() => {
    if (isNoteAutomatic) {
      setFiscalMode((prev) => (prev === '65' ? '55' : '65'));
      return;
    }
    setFiscalMode((prev) => {
      if (prev === 'none') {
        if (!hasFiscalFeature) {
          onEntitlementError(
            new ApiEntitlementError({
              code: 'FEATURE_NOT_INCLUDED',
              message:
                'A emissão de notas no caixa faz parte do plano Essential ou do adicional fiscal.',
              correlationId: 'pdv_cli',
              upgradePlanId: 'essential',
              addonId: 'addon_fiscal',
            }),
          );
          return 'none';
        }
        return '65';
      }
      if (prev === '65') return '55';
      return 'none';
    });
  }, [hasFiscalFeature, isNoteAutomatic, onEntitlementError]);

  const openDanfe = async (note: FiscalDocument) => {
    // A aba abre no clique; depois da espera, o navegador bloquearia.
    const tab = window.open('', '_blank');
    try {
      const { blob, filename } = await downloadFiscalArtifactBlob(storeId, note.id, 'pdf');
      if (!tab) return saveBlob(blob, filename);
      tab.location.href = URL.createObjectURL(blob);
    } catch (err) {
      tab?.close();
      setReceipt((current) => current && { ...current, fiscalWarning: err instanceof Error ? err.message : 'Falha ao abrir o DANFE.' });
    }
  };

  /** A próxima venda começa sem nada desta: cliente, desconto, pagamento e nota. */
  const startNextSale = useCallback(() => {
    setCart([]);
    setSelectedCustomerId('');
    setPaymentMethod('pix');
    setDiscountPercent(0);
    setCashReceived('');
    setFiscalMode(isNoteAutomatic ? '65' : 'none');
  }, [isNoteAutomatic]);

  const handleFinalizeSale = useCallback(async () => {
    if (readOnly) {
      setErrorMsg('Modo demonstração somente leitura: vendas no PDV desabilitadas.');
      return;
    }
    if (cart.length === 0) {
      setErrorMsg('Adicione ao menos 1 item ao carrinho do PDV.');
      return;
    }
    if (!activeSession && effectiveOnline && !publicDemo) {
      setCashModalTab('open');
      setCashModalOpen(true);
      setErrorMsg('Abra um turno de caixa (F6) antes de registrar vendas online.');
      return;
    }
    if (paymentMethod === 'crediario' && !selectedCustomer) {
      setErrorMsg('Selecione um cliente cadastrado para lançar no Crediário / Fiado.');
      return;
    }
    if (cashReceivedInvalid) {
      setErrorMsg('Valor recebido inválido. Digite como 1.250,00.');
      return;
    }

    if (typedDocument && !isValidCpfOrCnpj(typedDocument)) {
      setErrorMsg('CPF ou CNPJ da nota inválido. Corrija ou deixe em branco.');
      return;
    }
    if (isNoteForOther && fiscalMode === '55') {
      setErrorMsg(`A NF-e leva o nome e o endereço do dono do CPF ou CNPJ, e o número digitado não é de ${privacy.name(selectedCustomer?.name)}. Selecione o cliente certo ou use a NFC-e.`);
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    setFeedback(null);

    const clientTxId = makeSafeId('pdv');
    const payload: PdvSalePayload = {
      clientTransactionId: clientTxId,
      storeId,
      registerSessionId: activeSession?.id || 'offline_local_session',
      customerId: selectedCustomer?.id || undefined,
      customerName: selectedCustomer?.name || 'Consumidor Final',
      customerDocument: typedDocument || selectedCustomer?.document || undefined,
      paymentMethod,
      discountPercent: Math.max(0, Math.min(30, Number(discountPercent || 0))),
      issueFiscalDoc: effectiveOnline ? fiscalMode : 'none',
      items: cart.map((l) => ({ variantId: l.variant.id, qty: l.qty, unitPrice: l.unitPrice })),
      createdOfflineAt: !effectiveOnline ? new Date().toISOString() : undefined,
    };

    const previewItems = cart.map((l) => ({
      name: l.variant.productName,
      label: l.variant.label,
      qty: l.qty,
      unitPrice: l.unitPrice,
      isBulk: l.variant.isBulk,
    }));

    const buildLocalReceipt = (
      orderObj?: StoreOrder,
      fiscalDoc?: FiscalDocument | null,
      fiscalWarning?: string,
      offlinePending = false,
    ): ReceiptPreviewData => ({
      orderNumber: orderObj?.orderNumber || `OFF-${clientTxId.slice(-6).toUpperCase()}`,
      createdAtIso: new Date().toISOString(),
      customerName: selectedCustomer?.name || 'Consumidor Final',
      paymentMethod: PAYMENT_LABELS[paymentMethod],
      items: previewItems,
      subtotalBrl: orderObj?.subtotalBrl ?? totals.subtotalBrl,
      discountBrl: orderObj?.discountBrl ?? totals.discountBrl,
      totalBrl: orderObj?.totalBrl ?? totals.totalBrl,
      cashReceivedBrl: paymentMethod === 'dinheiro' ? cashReceivedNum : undefined,
      changeBrl: paymentMethod === 'dinheiro' ? changeBrl : undefined,
      offlinePending,
      // Nota sem autorização nem contingência ainda não existe para o cliente.
      fiscalDoc: fiscalDoc?.status === 'authorized' || fiscalDoc?.contingency === 9 ? fiscalDoc : null,
      fiscalWarning,
    });

    const queueOfflineFallback = async (reasonNote?: string) => {
      await enqueueOfflineTransaction({
        clientTransactionId: clientTxId,
        storeId,
        payload,
        totalBrl: totals.totalBrl,
        itemsCount: cart.length,
        contingencyFiscalModel: fiscalMode,
        status: 'pending',
        lastError: reasonNote,
        createdAtIso: new Date().toISOString(),
      });
      await loadOutbox();
      setReceipt(buildLocalReceipt(undefined, null, undefined, true));
      startNextSale();
      setFeedback(
        reasonNote
          ? 'O sistema não respondeu: a venda ficou guardada neste aparelho e será enviada de novo. Não faça outra.'
          : 'Sem internet: a venda ficou guardada neste aparelho e será enviada quando a conexão voltar.',
      );
    };

    if (publicDemo) {
      setReceipt(buildLocalReceipt(undefined, null, 'Cupom gerado em modo demonstração local.', false));
      startNextSale();
      setFeedback(
        `Venda demonstrativa finalizada (${formatBRL(totals.totalBrl)}). Crie sua conta para emitir NFC-e e gravar no estoque real.`,
      );
      setSubmitting(false);
      return;
    }

    if (!effectiveOnline) {
      await queueOfflineFallback();
      setSubmitting(false);
      return;
    }

    try {
      const res = await syncPdvSaleViaServer(payload);
      setReceipt(
        buildLocalReceipt(res.order, res.fiscalDoc, res.fiscalWarning, false),
      );
      startNextSale();
      setFeedback(
        `Venda ${res.order.orderNumber} finalizada (${formatBRL(res.order.totalBrl)}) com baixa automática no lote que vence primeiro.`,
      );
      await onRefresh();
    } catch (err) {
      if (err instanceof ApiEntitlementError) {
        onEntitlementError(err);
      } else {
        const { userMessage } = classifyError(err);
        // A venda pode ter entrado: refazer com outro código a gravaria duas vezes.
        if (mayHaveBeenRecorded(err)) await queueOfflineFallback(userMessage);
        else setErrorMsg(userMessage);
      }
    } finally {
      setSubmitting(false);
    }
  }, [
    activeSession,
    cart,
    cashReceivedInvalid,
    cashReceivedNum,
    changeBrl,
    discountPercent,
    effectiveOnline,
    fiscalMode,
    isNoteForOther,
    loadOutbox,
    onEntitlementError,
    onRefresh,
    paymentMethod,
    publicDemo,
    readOnly,
    selectedCustomer,
    startNextSale,
    storeId,
    totals,
    typedDocument,
  ]);

  const selectedCartLine = useMemo(() => {
    if (cart.length === 0) return null;
    if (selectedCartVariantId) {
      const found = cart.find((l) => l.variant.id === selectedCartVariantId);
      if (found) return found;
    }
    return cart[cart.length - 1];
  }, [cart, selectedCartVariantId]);

  const handleCancelSelectedItem = useCallback(() => {
    if (cart.length === 0) {
      setErrorMsg('Nenhum item no cupom para cancelar.');
      return;
    }
    const target = selectedCartLine || cart[cart.length - 1];
    setCart((prev) => prev.filter((l) => l.variant.id !== target.variant.id));
    setSelectedCartVariantId(null);
    setFeedback(`Item "${target.variant.productName}" removido do cupom.`);
  }, [cart, selectedCartLine]);

  const handleOpenQtyModal = useCallback(() => {
    if (cart.length === 0) {
      setErrorMsg('Adicione um produto antes de ajustar a quantidade (F4).');
      return;
    }
    const target = selectedCartLine || cart[cart.length - 1];
    setSelectedCartVariantId(target.variant.id);
    setQtyModalValue(String(target.qty).replace('.', ','));
    setQtyModalOpen(true);
  }, [cart, selectedCartLine]);

  const handleApplyQtyModal = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCartLine) {
      setQtyModalOpen(false);
      return;
    }
    const parsed = Number(qtyModalValue.replace(',', '.'));
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setErrorMsg('Informe uma quantidade válida maior que zero.');
      return;
    }
    const normalized = selectedCartLine.variant.isBulk
      ? Math.max(0.05, roundQty3(parsed))
      : Math.max(1, Math.round(parsed));
    const expiry = expiryProblem(selectedCartLine.variant, normalized);
    if (expiry) {
      setErrorMsg(expiry);
      return;
    }
    setCart((prev) =>
      prev.map((l) =>
        l.variant.id === selectedCartLine.variant.id ? { ...l, qty: normalized } : l,
      ),
    );
    setQtyModalOpen(false);
  };

  // Atalhos de teclado rapidos da Frente de Caixa (F1, F2, F3, F4, F6, F7, F9, F10, F12)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'F1') {
        e.preventDefault();
        setHelpModalOpen((prev) => !prev);
      } else if (e.key === 'F2') {
        e.preventDefault();
        setWorkspaceTab('balcao');
        setPriceCheckMode((prev) => !prev);
        searchRef.current?.focus();
      } else if (e.key === 'F3') {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (e.key === 'F4') {
        e.preventDefault();
        handleOpenQtyModal();
      } else if (e.key === 'F6') {
        e.preventDefault();
        setCashModalTab(activeSession ? 'movement' : 'open');
        setCashModalOpen(true);
      } else if (e.key === 'F7') {
        e.preventDefault();
        handleCancelSelectedItem();
      } else if (e.key === 'F9') {
        e.preventDefault();
        setPaymentModalOpen((prev) => !prev);
      } else if (e.key === 'F10') {
        e.preventDefault();
        if (!submitting && cart.length > 0) {
          if (!cashReceivedInvalid) setPaymentModalOpen(false);
          void handleFinalizeSale();
        }
      } else if (e.key === 'F12') {
        e.preventDefault();
        setKeypadOpen((prev) => !prev);
      } else if (e.key === 'Escape') {
        setHelpModalOpen(false);
        setKeypadOpen(false);
        setQtyModalOpen(false);
        setPaymentModalOpen(false);
        setPriceCheckMode(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    activeSession,
    cart.length,
    cashReceivedInvalid,
    handleCancelSelectedItem,
    handleFinalizeSale,
    handleOpenQtyModal,
    submitting,
  ]);

  const handleOpenRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setCashBusy(true);
    setErrorMsg(null);
    try {
      const openingFloatBrl = parseBrlInput(openingFloatStr || '0');
      if (openingFloatBrl === null) {
        setErrorMsg('Fundo de troco inválido. Use o formato 1.250,00.');
        return;
      }
      await openRegisterSessionViaServer({
        storeId,
        registerName: registerNameInput.trim() || 'Caixa 01 · Balcão',
        openingFloatBrl,
      });
      // Só dá para vender quando a tela recebe o turno novo. Até lá, a janela mostra que está abrindo.
      await onRefresh().finally(() => setCashModalOpen(false));
      setFeedback('Caixa aberto com sucesso.');
    } catch (err) {
      if (err instanceof ApiEntitlementError) {
        setCashModalOpen(false);
        onEntitlementError(err);
      } else {
        setErrorMsg(classifyError(err).userMessage);
      }
    } finally {
      setCashBusy(false);
    }
  };

  const handleRecordMovement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSession) return;
    setCashBusy(true);
    setErrorMsg(null);
    try {
      const amountBrl = parseBrlInput(movementAmountStr);
      if (!amountBrl) {
        setErrorMsg('Informe um valor maior que zero, no formato 1.250,00.');
        return;
      }
      await recordRegisterMovementViaServer(activeSession.id, {
        storeId,
        type: movementType,
        amountBrl,
        note: movementNote.trim() || (movementType === 'sangria' ? 'Sangria de caixa' : 'Suprimento de troco'),
      });
      setMovementNote('');
      setCashModalOpen(false);
      setFeedback(
        `${movementType === 'sangria' ? 'Sangria' : 'Suprimento'} de ${formatBRL(amountBrl)} registrado.`,
      );
      await onRefresh();
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setCashBusy(false);
    }
  };

  const handleCloseRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSession) return;
    setCashBusy(true);
    setErrorMsg(null);
    try {
      const counted = parseBrlInput(closingCountedStr);
      if (counted === null) {
        setErrorMsg('Valor contado inválido. Use o formato 1.250,00.');
        return;
      }
      const { session } = await closeRegisterSessionViaServer(activeSession.id, {
        storeId,
        closingCountedBrl: counted,
        note: `Conferência de fechamento por ${actorName}`,
      });
      setCashModalOpen(false);
      const difference = session.differenceBrl ?? 0;
      setFeedback(
        difference === 0
          ? 'Caixa fechado: o valor contado bateu.'
          : `Caixa fechado: ${difference < 0 ? 'faltaram' : 'sobraram'} ${formatBRL(Math.abs(difference))}. Esperado ${formatBRL(session.expectedCashBrl)}, contado ${formatBRL(counted)}.`,
      );
      await onRefresh();
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setCashBusy(false);
    }
  };

  const nextSaleSeq = String((activeSession?.salesCount ?? 0) + 1).padStart(4, '0');
  const activeFiscalLabel = NOTE_OPTIONS.find((opt) => opt.id === fiscalMode)?.label;

  return (
    <div className="space-y-3">
      {/* Frame principal Frente de Caixa · PDV (Paleta CampoPet) */}
      <div className="overflow-hidden rounded-2xl border border-[#DFD6BE] bg-[#FFFDF7] shadow-sm dark:border-[#323A27] dark:bg-[#1D2218]">
        <div className="grid grid-cols-1 lg:grid-cols-12 lg:min-h-[680px]">
          {/* COLUNA ESQUERDA: Cabeçalho Escuro CampoPet + Área Central de Balcão + Barra Inferior de Pesquisa [F3] */}
          <div className="flex flex-col justify-between bg-[#FAF6EC] dark:bg-[#141710] lg:col-span-8">
            {/* Cabeçalho Frente de Caixa (Verde Oliva Profundo CampoPet) */}
            <div className="bg-[#2C3618] px-4 py-3.5 text-[#FFFDF7] sm:px-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-3">
                  <h1 className="font-display text-base font-bold tracking-wide text-[#FFFDF7] sm:text-lg">
                    FRENTE DE CAIXA · PDV
                  </h1>
                  <span
                    className={`inline-flex items-center gap-1 text-[11px] font-semibold ${
                      effectiveOnline ? 'text-[#C9DA9E]' : 'text-[#F0997B]'
                    }`}
                  >
                    {effectiveOnline ? (
                      <Wifi className="h-3.5 w-3.5" />
                    ) : (
                      <WifiOff className="h-3.5 w-3.5" />
                    )}
                    {effectiveOnline
                      ? 'Online'
                      : simulatedOffline
                        ? 'Offline (Demo)'
                        : 'Offline'}
                  </span>
                </div>

                {/* Controles operacionais de caixa e fila offline */}
                <div className="flex flex-wrap items-center gap-1.5">
                  {isDemoPresenter && (
                    <button
                      type="button"
                      onClick={() => setSimulatedOffline((prev) => !prev)}
                      className="rounded-md border border-[#FFFDF7]/25 bg-[#3D4C20] px-2 py-1 text-[11px] font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer whitespace-nowrap"
                    >
                      {simulatedOffline ? 'Reconectar PDV' : 'Simular Offline'}
                    </button>
                  )}

                  {outbox.length > 0 && (
                    <button
                      type="button"
                      aria-expanded={isOutboxOpen}
                      onClick={() => setIsOutboxOpen((prev) => !prev)}
                      className="inline-flex items-center gap-1 rounded-md border border-[#F0997B]/50 bg-[#964427] px-2.5 py-1 text-[11px] font-semibold text-[#FFFDF7] cursor-pointer whitespace-nowrap"
                    >
                      {syncingOutbox ? (
                        <RefreshCw className="h-3 w-3 animate-spin" />
                      ) : (
                        <CloudOff className="h-3 w-3" />
                      )}
                      Vendas a enviar ({outbox.length})
                    </button>
                  )}

                  {openSessions.length > 1 && (
                    <select
                      value={activeSession?.id || ''}
                      onChange={(e) => setSelectedRegisterId(e.target.value)}
                      aria-label="Selecionar caixa ativo"
                      className="rounded-md border border-[#FFFDF7]/25 bg-[#3D4C20] px-2 py-1 text-[11px] font-semibold text-[#FFFDF7]"
                    >
                      {openSessions.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.registerName}
                        </option>
                      ))}
                    </select>
                  )}

                  {activeSession ? (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setClosingCountedStr(activeSession.expectedCashBrl.toFixed(2));
                          setCashModalTab('movement');
                          setCashModalOpen(true);
                        }}
                        className="inline-flex items-center gap-1 rounded-md border border-[#FFFDF7]/25 bg-[#3D4C20] px-2.5 py-1 text-[11px] font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer whitespace-nowrap"
                      >
                        <Wallet className="h-3 w-3 text-[#C9DA9E]" />
                        Gaveta{' '}
                        <span className="tabular-nums">
                          {formatBRL(activeSession.expectedCashBrl)}
                        </span>
                      </button>
                      <button
                        type="button"
                        disabled={readOnly || !effectiveOnline}
                        onClick={() => {
                          setRegisterNameInput(`Caixa 0${openSessions.length + 1} · Balcão`);
                          setCashModalTab('open');
                          setCashModalOpen(true);
                        }}
                        className="inline-flex items-center gap-1 rounded-md border border-[#FFFDF7]/20 bg-transparent px-2 py-1 text-[11px] font-semibold text-[#EBF0DB] hover:bg-[#3D4C20] disabled:opacity-45 cursor-pointer whitespace-nowrap"
                        title="Abrir caixa simultâneo adicional"
                      >
                        <Plus className="h-3 w-3" />
                        Caixa
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setCashModalTab('open');
                        setCashModalOpen(true);
                      }}
                      className="inline-flex items-center gap-1 rounded-md bg-[#B55835] px-2.5 py-1 text-[11px] font-semibold text-[#FFFDF7] hover:bg-[#964427] cursor-pointer whitespace-nowrap"
                    >
                      <Wallet className="h-3 w-3" />
                      Abrir Caixa [F6]
                    </button>
                  )}
                </div>
              </div>

              {/* Faixa de Metadados da Venda (estilo Frente de Caixa) */}
              <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-[#DCE6C5]">
                <button
                  type="button"
                  onClick={() => {
                    setCashModalTab(activeSession ? 'movement' : 'open');
                    setCashModalOpen(true);
                  }}
                  className="inline-flex items-center gap-1 hover:text-white cursor-pointer"
                >
                  <Monitor className="h-3 w-3 text-[#A9BD78]" />
                  <span className="opacity-75">CAIXA:</span>
                  <strong className="font-semibold text-[#FFFDF7]">
                    {activeSession ? activeSession.registerName : '01 (Fechado)'}
                  </strong>
                </button>

                <span className="inline-flex items-center gap-1">
                  <User className="h-3 w-3 text-[#A9BD78]" />
                  <span className="opacity-75">OPERADOR:</span>
                  <strong className="font-semibold text-[#FFFDF7]">{actorName}</strong>
                </span>

                <button
                  type="button"
                  onClick={() => setPaymentModalOpen(true)}
                  className="inline-flex items-center gap-1 hover:text-white cursor-pointer"
                >
                  <User className="h-3 w-3 text-[#A9BD78]" />
                  <span className="opacity-75">CLIENTE:</span>
                  <strong className="font-semibold text-[#FFFDF7]">
                    {selectedCustomer ? privacy.name(selectedCustomer.name) : 'Consumidor Final'}
                  </strong>
                </button>

                <span className="inline-flex items-center gap-1 tabular-nums">
                  <ShoppingCart className="h-3 w-3 text-[#A9BD78]" />
                  <span className="opacity-75">VENDA:</span>
                  <strong className="font-semibold text-[#FFFDF7]">#{nextSaleSeq}</strong>
                </span>

                <span className="inline-flex items-center gap-1 tabular-nums">
                  <Calendar className="h-3 w-3 text-[#A9BD78]" />
                  <span>{clockText}</span>
                </span>
              </div>
            </div>

            {isOutboxOpen && outbox.length > 0 && (
              <PendingSalesPanel
                sales={outbox}
                canSend={effectiveOnline}
                isSending={syncingOutbox}
                onSend={() => void syncOutboxNow()}
                onDiscard={(id) => void discardRefusedSale(id).then(loadOutbox)}
              />
            )}

            {/* Área Central do Balcão */}
            <div className="flex-1 flex flex-col gap-3 p-4 sm:p-5 overflow-y-auto max-h-[540px]">
              {/* Alertas e retornos rápidos */}
              {feedback && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-[#556B2F]/35 bg-[#EBF0DB] px-3.5 py-2 text-xs font-medium text-[#2C3618] dark:border-[#6A8339]/45 dark:bg-[#242C1B] dark:text-[#F4F1E6]">
                  <span className="flex items-center gap-2">
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-[#3D4C20] dark:text-[#A9BD78]" />
                    {feedback}
                  </span>
                  <button
                    type="button"
                    onClick={() => setFeedback(null)}
                    className="p-0.5 opacity-70 hover:opacity-100 cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {errorMsg && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-[#964427]/40 bg-[#F8E9DF] px-3.5 py-2 text-xs font-medium text-[#964427] dark:border-[#964427]/60 dark:bg-[#2F1D17] dark:text-[#F0997B]">
                  <span>{errorMsg}</span>
                  <button
                    type="button"
                    onClick={() => setErrorMsg(null)}
                    className="p-0.5 opacity-70 hover:opacity-100 cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {scaleBanner && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3.5 py-2 text-xs text-[#2C3618] dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#F4F1E6]">
                  <span className="flex items-center gap-2">
                    <Scale className="h-3.5 w-3.5 shrink-0 text-[#3D4C20] dark:text-[#A9BD78]" />
                    {scaleBanner}
                  </span>
                  <button
                    type="button"
                    onClick={() => setScaleBanner(null)}
                    className="p-0.5 opacity-70 hover:opacity-100 cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {/* Barra compacta de abas do balcão + atalho de Balança e Documento Fiscal */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#DFD6BE] pb-2.5 dark:border-[#323A27]">
                <div className="inline-flex items-center rounded-lg bg-[#F1EBDB] p-0.5 dark:bg-[#1D2218]">
                  <button
                    type="button"
                    onClick={() => {
                      setWorkspaceTab('balcao');
                      setPriceCheckMode(false);
                    }}
                    className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                      workspaceTab === 'balcao' && !priceCheckMode
                        ? 'bg-[#FFFDF7] text-[#2C3618] shadow-xs dark:bg-[#2C3618] dark:text-[#FFFDF7]'
                        : 'text-[#4E5C2E] hover:text-[#2C3618] dark:text-[#B4BEA3]'
                    }`}
                  >
                    Catálogo Rápido
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setWorkspaceTab('balanca');
                      setPriceCheckMode(false);
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                      workspaceTab === 'balanca'
                        ? 'bg-[#FFFDF7] text-[#2C3618] shadow-xs dark:bg-[#2C3618] dark:text-[#FFFDF7]'
                        : 'text-[#4E5C2E] hover:text-[#2C3618] dark:text-[#B4BEA3]'
                    }`}
                  >
                    <Scale className="h-3.5 w-3.5" />
                    Balança Serial/USB
                    {scaleConnectedLabel && (
                      <span className="font-mono text-[10px] text-[#3D4C20] dark:text-[#A9BD78]">
                        ({scaleState.weightKg.toFixed(3).replace('.', ',')} kg)
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setWorkspaceTab('balcao');
                      setPriceCheckMode((prev) => !prev);
                      searchRef.current?.focus();
                    }}
                    className={`inline-flex items-center gap-1 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                      priceCheckMode
                        ? 'bg-[#FFFDF7] text-[#2C3618] shadow-xs dark:bg-[#2C3618] dark:text-[#FFFDF7]'
                        : 'text-[#4E5C2E] hover:text-[#2C3618] dark:text-[#B4BEA3]'
                    }`}
                  >
                    <Tag className="h-3.5 w-3.5" />
                    Consultar Preço [F2]
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={handleCycleFiscalMode}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-[11px] font-semibold text-[#2C3618] hover:bg-[#EBF0DB] dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#F4F1E6] cursor-pointer whitespace-nowrap"
                    title={isNoteAutomatic ? 'Emissão automática: trocar entre NFC-e e NF-e' : 'Trocar entre recibo, NFC-e e NF-e'}
                  >
                    {!hasFiscalFeature && (
                      <Lock className="h-3 w-3 text-[#964427] dark:text-[#F0997B]" />
                    )}
                    <FileText className="h-3.5 w-3.5 text-[#3D4C20] dark:text-[#A9BD78]" />
                    Nota: {activeFiscalLabel}
                  </button>

                  {(isDemoPresenter || publicDemo) && (
                    <button
                      type="button"
                      disabled={readOnly}
                      onClick={() => {
                        if (!hasScaleFeature) {
                          onEntitlementError(
                            new ApiEntitlementError({
                              code: 'FEATURE_NOT_INCLUDED',
                              message:
                                'Integração com etiquetas EAN-13 de balanças etiquetadoras está inclusa a partir do plano Essential.',
                              correlationId: 'pdv_scale_demo_btn',
                              upgradePlanId: 'essential',
                            }),
                          );
                          return;
                        }
                        const scaleCode = '2000000025009';
                        const parsed = parseScaleBarcodeEan13(scaleCode, variants);
                        if (parsed?.matchedVariant) {
                          addVariantToCart(parsed.matchedVariant, parsed.weightKg);
                          setScaleBanner(
                            `Etiqueta EAN-13 (${scaleCode}) lida: ${parsed.matchedVariant.productName} · ${formatKg(parsed.weightKg)}`,
                          );
                        } else {
                          setScaleBanner(
                            'Nenhum item a granel com código de balança encontrado nesta unidade.',
                          );
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-[11px] font-semibold text-[#2C3618] hover:bg-[#EBF0DB] dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#F4F1E6] cursor-pointer whitespace-nowrap"
                      title="Testa leitura de etiqueta EAN-13 de balança (2,500 kg)"
                    >
                      <Scale className="h-3.5 w-3.5 text-[#3D4C20] dark:text-[#A9BD78]" />
                      EAN-13 2,5 kg
                    </button>
                  )}
                </div>
              </div>

              {/* Faixa ao vivo da balança quando ativa no modo Catálogo */}
              {workspaceTab === 'balcao' &&
                (scaleConnectedLabel || scaleSimulating || scaleState.weightKg > 0) && (
                  <div className="rounded-lg border border-[#3D4C20]/30 bg-[#FFFDF7] px-3.5 py-2.5 dark:border-[#6A8339]/40 dark:bg-[#1D2218]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-3">
                        <Scale className="h-4 w-4 text-[#3D4C20] dark:text-[#A9BD78]" />
                        <span className="text-base font-bold tabular-nums text-[#2C3618] dark:text-[#F4F1E6]">
                          {scaleState.weightKg.toFixed(3).replace('.', ',')} kg
                        </span>
                        {selectedBulkVariant && (
                          <span className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                            {selectedBulkVariant.productName} ·{' '}
                            <strong className="tabular-nums text-[#3D4C20] dark:text-[#A9BD78]">
                              {formatBRL(scaleState.weightKg * selectedBulkVariant.salePrice)}
                            </strong>
                          </span>
                        )}
                      </div>
                      <span className="text-[11px] font-semibold text-[#3D4C20] dark:text-[#A9BD78]">
                        {scaleState.status === 'committed'
                          ? 'Estabilizado · inserido na nota'
                          : scaleState.status === 'stabilizing'
                            ? `Estabilizando ${(scaleState.elapsedMs / 1000).toFixed(1).replace('.', ',')}s / 1,5s`
                            : 'Balança ativa'}
                      </span>
                    </div>
                    <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[#F1EBDB] dark:bg-[#242C1B]">
                      <div
                        className="h-full bg-[#3D4C20] transition-all duration-100"
                        style={{ width: `${Math.round(scaleState.progress * 100)}%` }}
                      />
                    </div>
                  </div>
                )}

              {/* Modo Consulta de Preço [F2] */}
              {priceCheckMode && (
                <div className="rounded-xl border border-[#3D4C20]/35 bg-[#FFFDF7] p-5 dark:border-[#6A8339]/45 dark:bg-[#1D2218]">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold uppercase tracking-wide text-[#4E5C2E] dark:text-[#A9BD78]">
                      Consulta Rápida de Preço [F2]
                    </span>
                    <button
                      type="button"
                      onClick={() => setPriceCheckMode(false)}
                      className="text-xs font-medium text-[#4E5C2E] hover:underline dark:text-[#B4BEA3] cursor-pointer"
                    >
                      Voltar ao catálogo
                    </button>
                  </div>
                  {filteredVariants[0] ? (
                    <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                      <div>
                        <p className="text-lg font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                          {filteredVariants[0].productName}
                        </p>
                        <p className="text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                          {filteredVariants[0].label} · SKU {filteredVariants[0].sku}
                          {filteredVariants[0].barcode
                            ? ` · EAN ${filteredVariants[0].barcode}`
                            : ''}
                          {' · '}Estoque:{' '}
                          {filteredVariants[0].isBulk
                            ? formatKg(filteredVariants[0].stockQty)
                            : `${filteredVariants[0].stockQty} un.`}
                        </p>
                      </div>
                      <div className="flex items-center gap-4">
                        <div className="text-right">
                          <span className="block text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                            Preço de Balcão
                          </span>
                          <span className="text-2xl font-extrabold tabular-nums text-[#3D4C20] dark:text-[#A9BD78]">
                            {formatBRL(filteredVariants[0].salePrice)}
                            {filteredVariants[0].isBulk ? '/kg' : ''}
                          </span>
                        </div>
                        <button
                          type="button"
                          disabled={filteredVariants[0].stockQty <= 0 || readOnly}
                          onClick={() => {
                            addVariantToCart(
                              filteredVariants[0],
                              filteredVariants[0].isBulk ? 0.5 : 1,
                            );
                            setPriceCheckMode(false);
                          }}
                          className="rounded-lg bg-[#3D4C20] px-4 py-2.5 text-xs font-bold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-45 cursor-pointer whitespace-nowrap"
                        >
                          Adicionar ao Cupom
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p className="mt-3 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                      Digite o nome, SKU ou bipe o código de barras na pesquisa abaixo para consultar o preço.
                    </p>
                  )}
                </div>
              )}

              {/* Conteúdo principal: Catálogo Rápido OU Painel Completo de Balança */}
              {workspaceTab === 'balanca' ? (
                <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-4 space-y-3 dark:border-[#323A27] dark:bg-[#1D2218]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Scale className="h-4 w-4 text-[#3D4C20] dark:text-[#A9BD78]" />
                      <h2 className="text-xs font-bold uppercase tracking-wide text-[#2C3618] dark:text-[#F4F1E6]">
                        Balança Serial / USB · Auto-inserção (1,5 s)
                      </h2>
                    </div>
                    <div className="inline-flex items-center rounded-lg border border-[#DFD6BE] bg-[#F1EBDB] p-0.5 text-[11px] dark:border-[#323A27] dark:bg-[#141710]">
                      <button
                        type="button"
                        disabled={scaleConnecting || readOnly}
                        onClick={() => void handleConnectSerial()}
                        className={`rounded-md px-2.5 py-1 font-semibold transition-all cursor-pointer disabled:opacity-50 ${
                          scaleTransport === 'serial' && scaleConnectedLabel
                            ? 'bg-[#FFFDF7] text-[#2C3618] shadow-xs dark:bg-[#242C1B] dark:text-[#F4F1E6]'
                            : 'text-[#4E5C2E] hover:text-[#2C3618] dark:text-[#B4BEA3]'
                        }`}
                      >
                        Serial
                      </button>
                      <button
                        type="button"
                        disabled={scaleConnecting || readOnly}
                        onClick={() => void handleConnectUsb()}
                        className={`rounded-md px-2.5 py-1 font-semibold transition-all cursor-pointer disabled:opacity-50 ${
                          scaleTransport === 'usb' && scaleConnectedLabel
                            ? 'bg-[#FFFDF7] text-[#2C3618] shadow-xs dark:bg-[#242C1B] dark:text-[#F4F1E6]'
                            : 'text-[#4E5C2E] hover:text-[#2C3618] dark:text-[#B4BEA3]'
                        }`}
                      >
                        USB
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          void disconnectCurrentScale();
                          setScaleTransport('manual');
                          setScaleError(null);
                          window.setTimeout(() => manualWeightRef.current?.focus(), 40);
                        }}
                        className={`rounded-md px-2.5 py-1 font-semibold transition-all cursor-pointer ${
                          scaleTransport === 'manual' && !scaleConnectedLabel
                            ? 'bg-[#FFFDF7] text-[#2C3618] shadow-xs dark:bg-[#242C1B] dark:text-[#F4F1E6]'
                            : 'text-[#4E5C2E] hover:text-[#2C3618] dark:text-[#B4BEA3]'
                        }`}
                      >
                        Manual
                      </button>
                    </div>
                  </div>

                  <div className="grid gap-2.5 sm:grid-cols-12">
                    <div className="sm:col-span-6">
                      <label
                        htmlFor="scale-bulk-variant"
                        className="block text-[11px] font-medium text-[#4E5C2E] dark:text-[#B4BEA3]"
                      >
                        Produto a granel alvo da balança
                      </label>
                      <select
                        id="scale-bulk-variant"
                        value={selectedBulkVariant?.id || ''}
                        onChange={(e) => setSelectedBulkVariantId(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-2 text-xs text-[#2C3618] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                      >
                        {bulkVariants.length === 0 ? (
                          <option value="">Nenhum item a granel cadastrado</option>
                        ) : (
                          bulkVariants.map((v) => (
                            <option key={v.id} value={v.id}>
                              {v.productName} ({formatBRL(v.salePrice)}/kg)
                            </option>
                          ))
                        )}
                      </select>
                    </div>

                    <div className="sm:col-span-3">
                      <label
                        htmlFor="scale-baud-rate"
                        className="block text-[11px] font-medium text-[#4E5C2E] dark:text-[#B4BEA3]"
                      >
                        Baud Serial
                      </label>
                      <select
                        id="scale-baud-rate"
                        value={scaleBaudRate}
                        onChange={(e) => setScaleBaudRate(Number(e.target.value))}
                        disabled={Boolean(scaleConnectedLabel && scaleTransport === 'serial')}
                        className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-2 text-xs tabular-nums text-[#2C3618] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                      >
                        <option value={9600}>9600 bps</option>
                        <option value={4800}>4800 bps</option>
                        <option value={19200}>19200 bps</option>
                        <option value={115200}>115200 bps</option>
                      </select>
                    </div>

                    <div className="flex items-end sm:col-span-3">
                      <label className="flex w-full items-center gap-2 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-2 text-[11px] font-medium text-[#2C3618] cursor-pointer dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]">
                        <input
                          type="checkbox"
                          checked={scaleAutoInsertEnabled}
                          onChange={(e) => setScaleAutoInsertEnabled(e.target.checked)}
                          className="accent-[#3D4C20]"
                        />
                        Auto 1,5 s
                      </label>
                    </div>
                  </div>

                  {(scaleConnectedLabel || scaleSimulating || scaleState.weightKg > 0) && (
                    <div className="rounded-xl border border-[#3D4C20]/25 bg-[#FAF6EC] p-3 dark:border-[#6A8339]/40 dark:bg-[#141710]">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <p className="text-[11px] font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                            {scaleSimulating
                              ? 'Simulação de pesagem (estabilização em 1,5 s)'
                              : scaleConnectedLabel || 'Balança conectada'}
                          </p>
                          <p className="mt-0.5 text-2xl font-bold tabular-nums text-[#2C3618] dark:text-[#F4F1E6]">
                            {scaleState.weightKg.toFixed(3).replace('.', ',')} kg
                            {selectedBulkVariant && scaleState.weightKg > 0 && (
                              <span className="ml-2 text-sm font-semibold text-[#3D4C20] dark:text-[#A9BD78]">
                                · {formatBRL(scaleState.weightKg * selectedBulkVariant.salePrice)}
                              </span>
                            )}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <span
                            className={`text-[11px] font-semibold ${
                              scaleState.status === 'committed'
                                ? 'text-[#3D4C20] dark:text-[#A9BD78]'
                                : scaleState.status === 'stabilizing'
                                  ? 'text-[#556B2F] dark:text-[#C4D39B]'
                                  : scaleState.status === 'unstable'
                                    ? 'text-[#964427] dark:text-[#F0997B]'
                                    : 'text-[#4E5C2E] dark:text-[#B4BEA3]'
                            }`}
                          >
                            {scaleState.status === 'committed'
                              ? 'Estabilizado · inserido na nota'
                              : scaleState.status === 'stabilizing'
                                ? `Estabilizando... ${(scaleState.elapsedMs / 1000).toFixed(1).replace('.', ',')} s / 1,5 s`
                                : scaleState.status === 'unstable'
                                  ? 'Oscilando — aguardando estabilizar'
                                  : 'Aguardando produto no prato'}
                          </span>
                          {scaleConnectedLabel && (
                            <button
                              type="button"
                              onClick={() => void disconnectCurrentScale()}
                              className="rounded-md border border-[#DFD6BE] px-2 py-1 text-[11px] font-semibold text-[#964427] hover:bg-[#F8E9DF] cursor-pointer dark:border-[#323A27] dark:text-[#F0997B]"
                            >
                              Desconectar
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-[#DFD6BE] dark:bg-[#242C1B]">
                        <div
                          className={`h-full transition-all duration-100 ${
                            scaleState.status === 'committed'
                              ? 'bg-[#3D4C20]'
                              : scaleState.status === 'unstable'
                                ? 'bg-[#B55835]'
                                : 'bg-[#556B2F]'
                          }`}
                          style={{ width: `${Math.round(scaleState.progress * 100)}%` }}
                        />
                      </div>
                    </div>
                  )}

                  {scaleError && (
                    <div
                      role="alert"
                      className="rounded-lg border border-[#964427]/35 bg-[#F8E9DF] px-3 py-2 text-xs text-[#964427] dark:border-[#964427]/60 dark:bg-[#2F1D17] dark:text-[#F0997B]"
                    >
                      {scaleError}
                    </div>
                  )}

                  <form
                    onSubmit={handleManualWeightInsert}
                    className="flex flex-wrap items-end gap-2 border-t border-[#DFD6BE]/80 pt-3 dark:border-[#323A27]"
                  >
                    <div className="flex-1 min-w-[160px]">
                      <label
                        htmlFor="pdv-manual-weight-input"
                        className="block text-[11px] font-medium text-[#4E5C2E] dark:text-[#B4BEA3]"
                      >
                        Lançamento manual do peso (kg) — fallback se houver falha de comunicação
                      </label>
                      <input
                        id="pdv-manual-weight-input"
                        ref={manualWeightRef}
                        type="text"
                        inputMode="decimal"
                        value={manualWeightInput}
                        onChange={(e) => setManualWeightInput(e.target.value)}
                        placeholder="Ex.: 1,250"
                        className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs tabular-nums text-[#2C3618] focus:border-[#3D4C20] focus:outline-none dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={readOnly || !selectedBulkVariant}
                      className="rounded-lg bg-[#3D4C20] px-3.5 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                    >
                      Inserir peso na nota
                    </button>
                    {(isDemoPresenter || publicDemo) && (
                      <button
                        type="button"
                        disabled={readOnly || scaleSimulating || !selectedBulkVariant}
                        onClick={handleSimulateScaleStabilization}
                        className="rounded-lg border border-[#3D4C20]/35 bg-[#EBF0DB] px-3 py-2 text-xs font-semibold text-[#2C3618] hover:bg-[#DFE8C6] disabled:opacity-50 cursor-pointer whitespace-nowrap dark:border-[#6A8339]/40 dark:bg-[#242C1B] dark:text-[#F4F1E6]"
                      >
                        {scaleSimulating ? 'Estabilizando...' : 'Simular 1,5 s'}
                      </button>
                    )}
                  </form>

                  {!scaleCapabilities.anyHardwareApi && (
                    <p className="text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                      Este navegador não expõe Web Serial/WebHID. Use o lançamento manual acima ou conecte uma balança USB em modo teclado (wedge) na busca abaixo.
                    </p>
                  )}
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
                  {filteredVariants.length === 0 ? (
                    <div className="col-span-full rounded-xl border border-dashed border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center text-xs text-[#4E5C2E] dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#B4BEA3]">
                      {offSaleVariant
                        ? `${offSaleVariant.productName} está fora da venda${offSaleVariant.salePrice > 0 ? '' : ', porque ainda não tem preço'}. O gerente ou o proprietário resolve em Catálogo.`
                        : `Nenhum produto encontrado para “${searchInput}”. Limpe a busca ou tente outro código.`}
                    </div>
                  ) : (
                    filteredVariants.map((variant) => {
                      const parentProduct = productMap.get(variant.productId);
                      const isOut = variant.stockQty <= 0;
                      return (
                        <div
                          key={variant.id}
                          className="flex flex-col justify-between rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-3 transition-colors hover:border-[#556B2F]/60 dark:border-[#323A27] dark:bg-[#1D2218]"
                        >
                          <div>
                            <div className="flex items-start justify-between gap-2">
                              <p className="text-xs font-bold leading-snug text-[#2C3618] dark:text-[#F4F1E6]">
                                {variant.productName}
                              </p>
                              <span className="tabular-nums text-xs font-extrabold text-[#3D4C20] dark:text-[#A9BD78] whitespace-nowrap">
                                {formatBRL(variant.salePrice)}
                                {variant.isBulk ? '/kg' : ''}
                              </span>
                            </div>
                            <p className="mt-0.5 text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                              {variant.label} · {variant.sku}
                              {parentProduct?.ncm ? ` · NCM ${parentProduct.ncm}` : ''}
                            </p>
                            <p
                              className={`mt-1 text-[11px] tabular-nums ${
                                isOut
                                  ? 'font-semibold text-[#964427] dark:text-[#F0997B]'
                                  : 'text-[#687745] dark:text-[#B4BEA3]'
                              }`}
                            >
                              Estoque:{' '}
                              {variant.isBulk
                                ? formatKg(variant.stockQty)
                                : `${variant.stockQty} un.`}
                              {nonFiscalVariantIds.has(variant.id) && (
                                <span className="ml-1.5 font-semibold text-[#964427] dark:text-[#F0997B]">
                                  · Manual (Sem NF)
                                </span>
                              )}
                            </p>
                          </div>

                          {variant.isBulk ? (
                            <div className="mt-2.5 flex flex-wrap gap-1">
                              {[0.25, 0.5, 1, 2].map((kg) => (
                                <button
                                  key={kg}
                                  type="button"
                                  disabled={isOut || readOnly}
                                  onClick={() => addVariantToCart(variant, kg)}
                                  className="rounded-md border border-[#DFD6BE] bg-[#FAF6EC] px-2 py-1 text-[11px] font-semibold text-[#2C3618] hover:bg-[#EBF0DB] disabled:opacity-45 dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6] dark:hover:bg-[#242C1B] cursor-pointer tabular-nums"
                                >
                                  +{kg} kg
                                </button>
                              ))}
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={isOut || readOnly}
                              onClick={() => addVariantToCart(variant, 1)}
                              className="mt-2.5 inline-flex w-full items-center justify-center gap-1 rounded-lg border border-[#3D4C20]/30 bg-[#FAF6EC] py-1.5 text-[11px] font-semibold text-[#3D4C20] hover:bg-[#EBF0DB] disabled:opacity-45 dark:border-[#6A8339]/40 dark:bg-[#141710] dark:text-[#A9BD78] dark:hover:bg-[#242C1B] cursor-pointer"
                            >
                              <Plus className="h-3.5 w-3.5" />
                              Adicionar
                            </button>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </div>

            {/* Barra Inferior de Pesquisa de Produtos [F3] + Legenda de Atalhos (igual à referência) */}
            <div className="border-t border-[#DFD6BE] bg-[#FFFDF7] px-4 py-3 sm:px-5 dark:border-[#323A27] dark:bg-[#1D2218]">
              <form onSubmit={handleBarcodeOrSearchSubmit} className="space-y-2">
                <label
                  htmlFor="pdv-search-input"
                  className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wide text-[#2C3618] dark:text-[#F4F1E6]"
                >
                  <Search className="h-3.5 w-3.5 text-[#3D4C20] dark:text-[#A9BD78]" />
                  PESQUISA DE PRODUTOS [F3]
                </label>

                <div className="flex flex-wrap items-stretch gap-2">
                  <div className="relative flex-1 min-w-[220px]">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#687745] dark:text-[#B4BEA3]" />
                    <input
                      id="pdv-search-input"
                      ref={searchRef}
                      type="text"
                      value={searchInput}
                      onChange={(e) => setSearchInput(e.target.value)}
                      placeholder="Pesquisar produto por nome, código ou código de barras..."
                      className="w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] py-2.5 pl-9 pr-9 text-sm text-[#2C3618] placeholder:text-[#687745] focus:border-[#3D4C20] focus:outline-none dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                    />
                    <Barcode className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#687745] dark:text-[#B4BEA3]" />
                  </div>

                  <button
                    type="submit"
                    className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3.5 py-2 text-xs font-bold tracking-wide text-[#2C3618] hover:bg-[#EBF0DB] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6] dark:hover:bg-[#242C1B] cursor-pointer whitespace-nowrap"
                  >
                    [ENTER] BUSCAR
                  </button>

                  <button
                    type="button"
                    onClick={() => setKeypadOpen((prev) => !prev)}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-3.5 py-2 text-xs font-bold tracking-wide cursor-pointer whitespace-nowrap ${
                      keypadOpen
                        ? 'border-[#3D4C20] bg-[#3D4C20] text-[#FFFDF7]'
                        : 'border-[#DFD6BE] bg-[#FAF6EC] text-[#2C3618] hover:bg-[#EBF0DB] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]'
                    }`}
                  >
                    <Keyboard className="h-3.5 w-3.5" />
                    TECLADO [F12]
                  </button>
                </div>

                {/* Rodapé de atalhos clicáveis */}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                  <button
                    type="button"
                    onClick={() => setHelpModalOpen(true)}
                    className="hover:text-[#2C3618] dark:hover:text-[#F4F1E6] cursor-pointer"
                  >
                    <strong className="font-mono text-[#2C3618] dark:text-[#EBF0DB]">F1</strong> Ajuda
                  </button>
                  <span aria-hidden="true">·</span>
                  <button
                    type="button"
                    onClick={() => {
                      setWorkspaceTab('balcao');
                      setPriceCheckMode((prev) => !prev);
                      searchRef.current?.focus();
                    }}
                    className="hover:text-[#2C3618] dark:hover:text-[#F4F1E6] cursor-pointer"
                  >
                    <strong className="font-mono text-[#2C3618] dark:text-[#EBF0DB]">F2</strong> Consultar Preço
                  </button>
                  <span aria-hidden="true">·</span>
                  <button
                    type="button"
                    onClick={() => searchRef.current?.focus()}
                    className="hover:text-[#2C3618] dark:hover:text-[#F4F1E6] cursor-pointer"
                  >
                    <strong className="font-mono text-[#2C3618] dark:text-[#EBF0DB]">F3</strong> Pesquisar
                  </button>
                  <span aria-hidden="true">·</span>
                  <button
                    type="button"
                    onClick={handleOpenQtyModal}
                    className="hover:text-[#2C3618] dark:hover:text-[#F4F1E6] cursor-pointer"
                  >
                    <strong className="font-mono text-[#2C3618] dark:text-[#EBF0DB]">F4</strong> Quantidade
                  </button>
                  <span aria-hidden="true">·</span>
                  <button
                    type="button"
                    onClick={() => {
                      setCashModalTab(activeSession ? 'movement' : 'open');
                      setCashModalOpen(true);
                    }}
                    className="hover:text-[#2C3618] dark:hover:text-[#F4F1E6] cursor-pointer"
                  >
                    <strong className="font-mono text-[#2C3618] dark:text-[#EBF0DB]">F6</strong> Caixa
                  </button>
                </div>
              </form>
            </div>
          </div>

          {/* COLUNA DIREITA: ITENS ADICIONADOS + Totais + Finalizar [F10] / Pagamento [F9] / Cancelar Item [F7] */}
          <div className="flex flex-col justify-between border-t border-[#DFD6BE] bg-[#FFFDF7] dark:border-[#323A27] dark:bg-[#1D2218] lg:col-span-4 lg:border-t-0 lg:border-l">
            {/* Topo do Cupom */}
            <div className="flex items-center justify-between border-b border-[#DFD6BE] px-4 py-3.5 dark:border-[#323A27]">
              <h2 className="flex items-center gap-2 text-xs font-bold uppercase tracking-wide text-[#2C3618] dark:text-[#F4F1E6]">
                <ReceiptText className="h-4 w-4 text-[#3D4C20] dark:text-[#A9BD78]" />
                ITENS ADICIONADOS
              </h2>
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs font-bold tabular-nums text-[#4E5C2E] dark:text-[#C9DA9E]">
                  {String(cart.length).padStart(2, '0')} {cart.length === 1 ? 'ITEM' : 'ITENS'}
                </span>
                {cart.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setCart([]);
                      setSelectedCartVariantId(null);
                    }}
                    className="text-[11px] font-semibold text-[#964427] hover:underline dark:text-[#F0997B] cursor-pointer"
                  >
                    Limpar
                  </button>
                )}
              </div>
            </div>

            {recipeItems.length > 0 && (
              <p
                role="status"
                className="border-b border-[#B55835]/30 bg-[#F8E9DF] px-3 py-2 text-xs text-[#964427] dark:border-[#964427]/60 dark:bg-[#2F1D17] dark:text-[#F0997B]"
              >
                <strong>Exige receita:</strong> {[...new Set(recipeItems)].join(', ')}. Confira a receita antes de vender. Depois,
                o gerente ou o proprietário registra a venda em Controle Especial.
              </p>
            )}

            {/* Tabela de Itens no estilo Cupom Frente de Caixa */}
            <div className="flex-1 overflow-y-auto min-h-[260px] max-h-[420px]">
              <div className="sticky top-0 z-10 grid grid-cols-12 border-b border-[#DFD6BE] bg-[#F1EBDB] px-3 py-2 text-[10px] font-bold uppercase tracking-wider text-[#4E5C2E] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#B4BEA3]">
                <span className="col-span-1">ITEM</span>
                <span className="col-span-5 pl-1">DESCRIÇÃO</span>
                <span className="col-span-2 text-center">QTD</span>
                <span className="col-span-2 text-right">VL. UNIT</span>
                <span className="col-span-2 text-right">TOTAL</span>
              </div>

              {cart.length === 0 ? (
                <div className="flex flex-col items-center justify-center px-6 py-14 text-center">
                  <ReceiptText className="h-8 w-8 text-[#DFD6BE] dark:text-[#323A27]" />
                  <p className="mt-2.5 text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                    Nenhum item lançado no cupom.
                  </p>
                  <p className="mt-1 text-[11px] text-[#687745] dark:text-[#8E9B79]">
                    Selecione um produto ao lado ou pesquise pelo código [F3].
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-[#DFD6BE]/70 dark:divide-[#323A27]">
                  {cart.map((line, idx) => {
                    const isSelected = selectedCartLine?.variant.id === line.variant.id;
                    return (
                      <div
                        key={line.variant.id}
                        onClick={() => setSelectedCartVariantId(line.variant.id)}
                        className={`grid grid-cols-12 items-center px-3 py-2.5 text-xs transition-colors cursor-pointer ${
                          isSelected
                            ? 'bg-[#EBF0DB]/80 dark:bg-[#242C1B]/80'
                            : 'hover:bg-[#FAF6EC] dark:hover:bg-[#141710]/60'
                        }`}
                      >
                        <span className="col-span-1 font-mono text-[11px] font-semibold tabular-nums text-[#687745] dark:text-[#B4BEA3]">
                          {String(idx + 1).padStart(2, '0')}
                        </span>

                        <div className="col-span-5 min-w-0 pl-1 pr-1">
                          <p className="truncate font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                            {line.variant.productName}
                          </p>
                          <p className="truncate text-[10px] text-[#687745] dark:text-[#B4BEA3]">
                            {line.variant.label}
                            {line.batchHint ? ` · ${line.batchHint}` : ''}
                            {nonFiscalVariantIds.has(line.variant.id) && (
                              <span className="ml-1 font-semibold text-[#964427] dark:text-[#F0997B]">
                                · Sem NF
                              </span>
                            )}
                          </p>
                        </div>

                        <div
                          className="col-span-2 flex items-center justify-center gap-0.5"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            aria-label="Diminuir quantidade"
                            onClick={() => {
                              const dec = line.variant.isBulk ? 0.25 : 1;
                              const nextQty = roundQty3(line.qty - dec);
                              if (nextQty <= 0) {
                                setCart((prev) =>
                                  prev.filter((i) => i.variant.id !== line.variant.id),
                                );
                              } else {
                                setCart((prev) =>
                                  prev.map((i) =>
                                    i.variant.id === line.variant.id
                                      ? { ...i, qty: nextQty }
                                      : i,
                                  ),
                                );
                              }
                            }}
                            className="rounded p-0.5 text-[#4E5C2E] hover:bg-[#DFD6BE]/60 dark:text-[#B4BEA3] cursor-pointer"
                          >
                            <Minus className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedCartVariantId(line.variant.id);
                              setQtyModalValue(String(line.qty).replace('.', ','));
                              setQtyModalOpen(true);
                            }}
                            className="min-w-[26px] text-center font-mono text-[11px] font-bold tabular-nums text-[#2C3618] hover:underline dark:text-[#F4F1E6] cursor-pointer"
                            title="Clique para editar quantidade (F4)"
                          >
                            {line.variant.isBulk ? line.qty.toFixed(2).replace('.', ',') : line.qty}
                          </button>
                          <button
                            type="button"
                            aria-label="Aumentar quantidade"
                            onClick={() => {
                              const inc = line.variant.isBulk ? 0.25 : 1;
                              setCart((prev) =>
                                prev.map((i) =>
                                  i.variant.id === line.variant.id
                                    ? { ...i, qty: roundQty3(i.qty + inc) }
                                    : i,
                                ),
                              );
                            }}
                            className="rounded p-0.5 text-[#4E5C2E] hover:bg-[#DFD6BE]/60 dark:text-[#B4BEA3] cursor-pointer"
                          >
                            <Plus className="h-3 w-3" />
                          </button>
                        </div>

                        <span className="col-span-2 text-right font-mono text-[11px] tabular-nums text-[#4E5C2E] dark:text-[#B4BEA3]">
                          {formatBRL(line.unitPrice)}
                        </span>

                        <span className="col-span-2 text-right font-mono text-[11px] font-bold tabular-nums text-[#2C3618] dark:text-[#F4F1E6]">
                          {formatBRL(line.qty * line.unitPrice)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Rodapé do Cupom: Resumo, Caixa de TOTAL em destaque e Botões F10 / F9 / F7 */}
            <div className="border-t border-[#DFD6BE] bg-[#FFFDF7] px-4 py-3.5 space-y-3 dark:border-[#323A27] dark:bg-[#1D2218]">
              {/* Subtotal e Descontos */}
              <div className="space-y-1 text-xs">
                <div className="flex items-center justify-between text-[#4E5C2E] dark:text-[#B4BEA3]">
                  <span>Subtotal:</span>
                  <span className="font-mono font-semibold tabular-nums text-[#2C3618] dark:text-[#F4F1E6]">
                    {formatBRL(totals.subtotalBrl)}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[#4E5C2E] dark:text-[#B4BEA3]">
                  <button
                    type="button"
                    onClick={() => setPaymentModalOpen(true)}
                    className="hover:underline cursor-pointer"
                  >
                    Descontos{discountPercent > 0 ? ` (${discountPercent}%)` : ''}:
                  </button>
                  <span
                    className={`font-mono font-semibold tabular-nums ${
                      totals.discountBrl > 0
                        ? 'text-[#964427] dark:text-[#F0997B]'
                        : 'text-[#2C3618] dark:text-[#F4F1E6]'
                    }`}
                  >
                    {totals.discountBrl > 0 ? `-${formatBRL(totals.discountBrl)}` : formatBRL(0)}
                  </span>
                </div>
                <div className="flex items-center justify-between pt-0.5 text-[11px] text-[#687745] dark:text-[#B4BEA3]">
                  <span>
                    {PAYMENT_LABELS[paymentMethod]} · {activeFiscalLabel}
                  </span>
                  <button
                    type="button"
                    onClick={() => setPaymentModalOpen(true)}
                    className="font-semibold text-[#3D4C20] hover:underline dark:text-[#A9BD78] cursor-pointer"
                  >
                    Configurar
                  </button>
                </div>
                {nonFiscalCartCount > 0 && fiscalMode !== 'none' && (
                  <p className="pt-0.5 text-[11px] font-medium text-[#964427] dark:text-[#F0997B]">
                    {nonFiscalCartCount} item(ns) manual(is) marcado(s) como Sem NF não serão lançados na nota fiscal.
                  </p>
                )}
              </div>

              {/* Caixa TOTAL em destaque (Paleta CampoPet Olive Suave) */}
              <div className="flex items-center justify-between rounded-lg border border-[#3D4C20]/35 bg-[#EBF0DB] px-3.5 py-2.5 dark:border-[#6A8339]/50 dark:bg-[#242C1B]">
                <div>
                  <span className="block text-xs font-extrabold uppercase tracking-wide text-[#2C3618] dark:text-[#F4F1E6]">
                    TOTAL:
                  </span>
                  <span className="block text-[10px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                    Valor a Pagar
                  </span>
                </div>
                <span className="font-display text-2xl font-extrabold tabular-nums text-[#2C3618] dark:text-[#F4F1E6]">
                  {formatBRL(totals.totalBrl)}
                </span>
              </div>

              {/* Botão Principal: FINALIZAR VENDA [F10] */}
              <button
                type="button"
                disabled={submitting || cart.length === 0 || readOnly}
                onClick={() => void handleFinalizeSale()}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[#3D4C20] py-3 text-sm font-extrabold uppercase tracking-wide text-[#FFFDF7] transition-colors hover:bg-[#4B5D28] disabled:opacity-50 cursor-pointer"
              >
                {submitting
                  ? 'FINALIZANDO VENDA...'
                  : effectiveOnline
                    ? 'FINALIZAR VENDA [F10]'
                    : 'SALVAR OFFLINE [F10]'}
              </button>

              {/* Botões Secundários: PAGAMENTO [F9] e CANCELAR ITEM [F7] */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setPaymentModalOpen(true)}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#556B2F] px-3 py-2.5 text-xs font-bold uppercase tracking-wide text-[#FFFDF7] transition-colors hover:bg-[#4B5D28] cursor-pointer whitespace-nowrap"
                >
                  <CreditCard className="h-3.5 w-3.5" />
                  PAGAMENTO [F9]
                </button>
                <button
                  type="button"
                  disabled={cart.length === 0 || readOnly}
                  onClick={handleCancelSelectedItem}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#B55835] bg-[#FFFDF7] px-3 py-2.5 text-xs font-bold uppercase tracking-wide text-[#964427] transition-colors hover:bg-[#F8E9DF] disabled:opacity-45 dark:bg-[#1D2218] dark:text-[#F0997B] dark:hover:bg-[#2F1D17] cursor-pointer whitespace-nowrap"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  CANCELAR ITEM [F7]
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Modal PAGAMENTO [F9]: Cliente, Desconto, Forma de Pagamento, Pix Dinâmico, Troco e Emissão Fiscal */}
      {paymentModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg rounded-2xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 shadow-2xl dark:border-[#323A27] dark:bg-[#1D2218] max-h-[90vh] overflow-y-auto space-y-4">
            <div className="flex items-center justify-between border-b border-[#DFD6BE] pb-3 dark:border-[#323A27]">
              <div>
                <h3 className="text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                  Pagamento, Cliente e Nota Fiscal [F9]
                </h3>
                <p className="text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                  Total atual do cupom:{' '}
                  <strong className="tabular-nums text-[#2C3618] dark:text-[#F4F1E6]">
                    {formatBRL(totals.totalBrl)}
                  </strong>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPaymentModalOpen(false)}
                className="p-1 text-[#4E5C2E] hover:text-[#2C3618] dark:text-[#B4BEA3] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <SearchPicker
                  {...customerSearch}
                  label="Cliente / CPF na nota"
                  items={customers}
                  value={selectedCustomerId}
                  onChange={setSelectedCustomerId}
                  emptyText="Consumidor Final (sem cadastro)"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-[#4E5C2E] dark:text-[#B4BEA3]">
                  Desconto % (máx. 30%)
                </label>
                <input
                  ref={discountInputRef}
                  type="number"
                  min={0}
                  max={30}
                  step="0.5"
                  value={discountPercent}
                  onChange={(e) =>
                    setDiscountPercent(Math.max(0, Math.min(30, Number(e.target.value) || 0)))
                  }
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-2 text-xs tabular-nums text-[#2C3618] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                />
              </div>
            </div>

            <div>
              <span className="block text-[11px] font-semibold text-[#4E5C2E] dark:text-[#B4BEA3]">
                Forma de pagamento
              </span>
              <div className="mt-1.5 grid grid-cols-3 gap-1.5 sm:grid-cols-5">
                {(['dinheiro', 'pix', 'debito', 'credito', 'crediario'] as const).map((method) => {
                  const blockedCrediario =
                    method === 'crediario' && (!selectedCustomer || !hasCrediarioFeature);
                  const active = paymentMethod === method;
                  return (
                    <button
                      key={method}
                      type="button"
                      disabled={blockedCrediario}
                      onClick={() => setPaymentMethod(method)}
                      title={
                        blockedCrediario
                          ? 'Crediário / Caderneta requer um cliente cadastrado selecionado'
                          : undefined
                      }
                      className={`rounded-lg border px-2 py-2 text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-40 ${
                        active
                          ? 'border-[#3D4C20] bg-[#3D4C20] text-[#FFFDF7]'
                          : 'border-[#DFD6BE] bg-[#FAF6EC] text-[#2C3618] hover:bg-[#F1EBDB] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]'
                      }`}
                    >
                      {method === 'dinheiro'
                        ? 'Dinheiro'
                        : method === 'pix'
                          ? 'Pix'
                          : method === 'debito'
                            ? 'Débito'
                            : method === 'credito'
                              ? 'Crédito'
                              : 'Crediário'}
                    </button>
                  );
                })}
              </div>
            </div>

            {paymentMethod === 'pix' && (
              <div className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3 dark:border-[#323A27] dark:bg-[#141710] space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                    Pix Dinâmico (Agência ativa da loja)
                  </span>
                  <button
                    type="button"
                    disabled={pdvPixBusy || totals.totalBrl <= 0}
                    onClick={async () => {
                      setPdvPixBusy(true);
                      setErrorMsg(null);
                      const requestId = ++pdvPixRequestRef.current;
                      try {
                        const res = await createPdvDynamicPixViaServer(storeId, {
                          amountBrl: totals.totalBrl,
                          reference: `PDV${Date.now().toString().slice(-6)}`,
                          customerName: selectedCustomer?.name || 'Consumidor Balcão',
                          customerDocument: selectedCustomer?.document || undefined,
                        });
                        if (pdvPixRequestRef.current === requestId) setPdvPixIntent(res.intent);
                      } catch (err) {
                        if (pdvPixRequestRef.current === requestId) {
                          setErrorMsg(err instanceof Error ? err.message : 'Erro ao gerar Pix dinâmico no PDV.');
                        }
                      } finally {
                        setPdvPixBusy(false);
                      }
                    }}
                    className="rounded-md bg-[#3D4C20] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#4B5D28] disabled:opacity-40 cursor-pointer"
                  >
                    {pdvPixBusy ? 'Gerando...' : 'Gerar QR Pix'}
                  </button>
                </div>
                {pdvPixIntent && (
                  <p
                    role="status"
                    className={`rounded px-2 py-1 text-[11px] font-semibold ${
                      pdvPixIntent.status === 'paid'
                        ? 'bg-[#DDE8C4] text-[#2F3B18]'
                        : 'bg-[#F6E7CF] text-[#6B4410]'
                    }`}
                  >
                    {pdvPixIntent.status === 'paid'
                      ? 'Pix recebido. Pode finalizar a venda.'
                      : pdvPixIntent.status !== 'pending'
                        ? 'Este Pix não vale mais. Gere outro QR Code.'
                        : pdvPixIntent.pix?.isManual
                          ? 'Confira o recebimento no aplicativo do banco antes de finalizar.'
                          : 'Aguardando a confirmação do pagamento...'}
                  </p>
                )}
                {pdvPixIntent && !pdvPixIntent.pix && pdvPixIntent.redirectUrl && (
                  <a
                    href={pdvPixIntent.redirectUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="block w-full rounded-md border border-[#DFD6BE] py-1 text-center text-[11px] font-semibold text-[#2C3618] dark:border-[#323A27] dark:text-[#F4F1E6]"
                  >
                    Abrir cobrança em {pdvPixIntent.providerName}
                  </a>
                )}
                {pdvPixIntent?.pix && (
                  <div className="space-y-1.5 border-t border-[#DFD6BE] dark:border-[#323A27] pt-2">
                    <p className="text-[10px] font-semibold text-[#4E5C2E] dark:text-[#A7B293]">
                      {pdvPixIntent.providerName} · {formatBRL(pdvPixIntent.amountBrl)}
                    </p>
                    <div className="rounded bg-white dark:bg-[#1D2218] p-2 font-mono text-[10px] break-all text-[#2C3618] dark:text-[#F4F1E6] max-h-16 overflow-y-auto">
                      {pdvPixIntent.pix.qrCodeText}
                    </div>
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(pdvPixIntent.pix!.qrCodeText);
                          setPdvPixCopied(true);
                          setTimeout(() => setPdvPixCopied(false), 2000);
                        } catch {
                          // fallback silencioso
                        }
                      }}
                      className="w-full rounded-md border border-[#DFD6BE] dark:border-[#323A27] py-1 text-[11px] font-semibold text-[#2C3618] dark:text-[#F4F1E6] cursor-pointer"
                    >
                      {pdvPixCopied ? 'Copiado!' : 'Copiar Pix Copia e Cola'}
                    </button>
                  </div>
                )}
              </div>
            )}

            {paymentMethod === 'dinheiro' && (
              <div className="grid grid-cols-2 gap-2.5 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3 dark:border-[#323A27] dark:bg-[#141710]">
                <div>
                  <label className="block text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                    Valor recebido (R$)
                  </label>
                  <input
                    type="text"
                    value={cashReceived}
                    onChange={(e) => setCashReceived(e.target.value)}
                    placeholder={totals.totalBrl.toFixed(2)}
                    aria-label="Valor recebido (R$)"
                    aria-invalid={cashReceivedInvalid}
                    className="mt-1 w-full rounded border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs tabular-nums dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#F4F1E6]"
                  />
                </div>
                <div className="flex flex-col justify-center text-right">
                  <span className="text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">Troco</span>
                  <span className="tabular-nums text-base font-bold text-[#3D4C20] dark:text-[#A9BD78]">
                    {cashReceivedInvalid ? '—' : formatBRL(changeBrl)}
                  </span>
                </div>
                {cashReceivedInvalid && (
                  <p role="alert" className="col-span-2 text-[11px] text-[#964427] dark:text-[#F0997B]">
                    Valor recebido inválido. Digite como 1.250,00.
                  </p>
                )}
              </div>
            )}

            <div>
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-[#4E5C2E] dark:text-[#B4BEA3]">
                  {isNoteAutomatic ? 'Nota fiscal (sai sozinha ao finalizar)' : 'Nota fiscal'}
                </span>
                {!hasFiscalFeature && onNavigateToBilling && (
                  <button
                    type="button"
                    onClick={() => {
                      setPaymentModalOpen(false);
                      onNavigateToBilling();
                    }}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#964427] hover:underline dark:text-[#F0997B] cursor-pointer"
                  >
                    <Lock className="h-3 w-3" />
                    Liberar NFC-e / NF-e
                  </button>
                )}
              </div>
              <div className="mt-1.5 grid grid-cols-3 gap-1.5">
                {NOTE_OPTIONS.filter((opt) => !isNoteAutomatic || opt.id !== 'none').map((opt) => {
                  const needsUpgrade = opt.id !== 'none' && !hasFiscalFeature;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        if (needsUpgrade) {
                          onEntitlementError(
                            new ApiEntitlementError({
                              code: 'FEATURE_NOT_INCLUDED',
                              message:
                                'A emissão de notas no caixa faz parte do plano Essential ou do adicional fiscal.',
                              correlationId: 'pdv_fiscal_btn',
                              upgradePlanId: 'essential',
                              addonId: 'addon_fiscal',
                            }),
                          );
                          return;
                        }
                        setFiscalMode(opt.id);
                      }}
                      className={`inline-flex items-center justify-center gap-1 rounded-lg border px-2 py-2 text-[11px] font-semibold cursor-pointer ${
                        fiscalMode === opt.id
                          ? 'border-[#3D4C20] bg-[#3D4C20] text-[#FFFDF7]'
                          : 'border-[#DFD6BE] bg-[#FAF6EC] text-[#2C3618] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]'
                      }`}
                    >
                      {needsUpgrade && <Lock className="h-3 w-3 opacity-70" />}
                      {opt.label}
                    </button>
                  );
                })}
              </div>
              {fiscalMode !== 'none' && (
                <input
                  type="text"
                  inputMode="numeric"
                  value={noteDocument}
                  onChange={(e) => setNoteDocument(e.target.value)}
                  placeholder={selectedCustomer?.document ? 'CPF na nota: o do cadastro do cliente' : 'CPF ou CNPJ na nota (opcional)'}
                  aria-label="CPF ou CNPJ na nota"
                  className="mt-1.5 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs text-[#2C3618] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                />
              )}
              {isNoteForOther && isValidCpfOrCnpj(typedDocument) && (
                <p role="status" className="mt-1 text-[11px] text-[#5B673D] dark:text-[#A7B293]">
                  Este número não é o de {privacy.name(selectedCustomer?.name)}: a nota sai com ele e sem o nome do cliente.
                </p>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-[#DFD6BE] pt-3 dark:border-[#323A27]">
              <button
                type="button"
                onClick={() => setPaymentModalOpen(false)}
                className="rounded-lg border border-[#DFD6BE] px-4 py-2 text-xs font-semibold text-[#2C3618] hover:bg-[#FAF6EC] dark:border-[#323A27] dark:text-[#F4F1E6] cursor-pointer"
              >
                Voltar ao Balcão
              </button>
              <button
                type="button"
                disabled={submitting || cart.length === 0 || readOnly}
                onClick={() => {
                  if (!cashReceivedInvalid) setPaymentModalOpen(false);
                  void handleFinalizeSale();
                }}
                className="rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-bold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-50 cursor-pointer"
              >
                Finalizar Venda · {formatBRL(totals.totalBrl)}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal QUANTIDADE [F4] */}
      {qtyModalOpen && selectedCartLine && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={handleApplyQtyModal}
            className="w-full max-w-xs rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 shadow-xl dark:border-[#323A27] dark:bg-[#1D2218] space-y-3"
          >
            <div className="flex items-center justify-between border-b border-[#DFD6BE] pb-2.5 dark:border-[#323A27]">
              <h3 className="text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                Ajustar Quantidade [F4]
              </h3>
              <button
                type="button"
                onClick={() => setQtyModalOpen(false)}
                className="p-1 text-[#4E5C2E] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
              {selectedCartLine.variant.productName} ({selectedCartLine.variant.label})
            </p>
            <div>
              <label className="block text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                Nova quantidade ({selectedCartLine.variant.isBulk ? 'kg' : 'unidades'})
              </label>
              <input
                type="text"
                inputMode="decimal"
                autoFocus
                value={qtyModalValue}
                onChange={(e) => setQtyModalValue(e.target.value)}
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-base font-bold tabular-nums text-[#2C3618] focus:border-[#3D4C20] focus:outline-none dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setQtyModalOpen(false)}
                className="rounded-lg border border-[#DFD6BE] px-3 py-1.5 text-xs font-semibold text-[#2C3618] dark:border-[#323A27] dark:text-[#F4F1E6] cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                className="rounded-lg bg-[#3D4C20] px-4 py-1.5 text-xs font-bold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
              >
                Aplicar
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Modal TECLADO VIRTUAL [F12] */}
      {keypadOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-xs rounded-2xl border border-[#DFD6BE] bg-[#FFFDF7] p-4 shadow-2xl dark:border-[#323A27] dark:bg-[#1D2218] space-y-3">
            <div className="flex items-center justify-between border-b border-[#DFD6BE] pb-2 dark:border-[#323A27]">
              <span className="flex items-center gap-1.5 text-xs font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                <Keyboard className="h-4 w-4 text-[#3D4C20] dark:text-[#A9BD78]" />
                Teclado Numérico [F12]
              </span>
              <button
                type="button"
                onClick={() => setKeypadOpen(false)}
                className="p-1 text-[#4E5C2E] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 font-mono text-base font-bold tabular-nums text-[#2C3618] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6] min-h-[40px] flex items-center justify-between">
              <span className="truncate">{searchInput || 'Digite código...'}</span>
              {searchInput && (
                <button
                  type="button"
                  onClick={() => setSearchInput('')}
                  className="text-[11px] font-sans font-semibold text-[#964427] cursor-pointer"
                >
                  Limpar
                </button>
              )}
            </div>

            <div className="grid grid-cols-3 gap-2">
              {['7', '8', '9', '4', '5', '6', '1', '2', '3', '0', ',', '⌫'].map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => {
                    if (key === '⌫') {
                      setSearchInput((prev) => prev.slice(0, -1));
                    } else {
                      setSearchInput((prev) => `${prev}${key}`);
                    }
                  }}
                  className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] py-3 font-mono text-sm font-bold text-[#2C3618] hover:bg-[#EBF0DB] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6] cursor-pointer"
                >
                  {key}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => {
                const fakeEvent = { preventDefault: () => {} } as React.FormEvent;
                handleBarcodeOrSearchSubmit(fakeEvent);
                setKeypadOpen(false);
              }}
              className="w-full rounded-lg bg-[#3D4C20] py-2.5 text-xs font-bold uppercase tracking-wide text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
            >
              [ENTER] Buscar / Lançar
            </button>
          </div>
        </div>
      )}

      {/* Modal AJUDA [F1] */}
      {helpModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-2xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 shadow-2xl dark:border-[#323A27] dark:bg-[#1D2218] space-y-3">
            <div className="flex items-center justify-between border-b border-[#DFD6BE] pb-2.5 dark:border-[#323A27]">
              <h3 className="flex items-center gap-2 text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                <HelpCircle className="h-4 w-4 text-[#3D4C20] dark:text-[#A9BD78]" />
                Atalhos da Frente de Caixa [F1]
              </h3>
              <button
                type="button"
                onClick={() => setHelpModalOpen(false)}
                className="p-1 text-[#4E5C2E] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="divide-y divide-[#DFD6BE]/70 text-xs dark:divide-[#323A27]">
              {[
                ['F1', 'Abrir / fechar esta tela de ajuda'],
                ['F2', 'Consultar preço de um produto pelo código ou nome'],
                ['F3', 'Focar na barra de pesquisa / leitor de código de barras'],
                ['F4', 'Editar quantidade (unidades ou kg) do item selecionado'],
                ['F6', 'Controle de Caixa (abertura, sangria, suprimento e fechamento)'],
                ['F7', 'Cancelar / remover item selecionado no cupom'],
                ['F9', 'Abrir pagamento, cliente, desconto, Pix dinâmico e nota fiscal'],
                ['F10', 'Finalizar venda e gerar cupom / NFC-e / NF-e'],
                ['F12', 'Abrir teclado numérico virtual para telas touch'],
              ].map(([shortcut, desc]) => (
                <div key={shortcut} className="flex items-center justify-between gap-3 py-2">
                  <span className="font-mono font-bold text-[#3D4C20] dark:text-[#A9BD78]">
                    {shortcut}
                  </span>
                  <span className="text-right text-[#4E5C2E] dark:text-[#B4BEA3]">{desc}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Modal Controle de Caixa (F6) */}
      {cashModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 shadow-xl dark:border-[#323A27] dark:bg-[#1D2218]">
            <div className="flex items-center justify-between border-b border-[#DFD6BE] pb-3 dark:border-[#323A27]">
              <h3 className="text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                Controle Diário de Caixa (F6)
              </h3>
              <button
                type="button"
                onClick={() => setCashModalOpen(false)}
                className="p-1 text-[#4E5C2E] dark:text-[#B4BEA3] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {activeSession && (
              <div className="mt-3 flex gap-2 border-b border-[#DFD6BE] pb-3 dark:border-[#323A27]">
                <button
                  type="button"
                  onClick={() => setCashModalTab('movement')}
                  className={`flex-1 rounded-lg py-1.5 text-xs font-semibold cursor-pointer ${
                    cashModalTab === 'movement'
                      ? 'bg-[#3D4C20] text-[#FFFDF7]'
                      : 'border border-[#DFD6BE] text-[#2C3618] dark:border-[#323A27] dark:text-[#F4F1E6]'
                  }`}
                >
                  Sangria / Suprimento
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setClosingCountedStr(activeSession.expectedCashBrl.toFixed(2));
                    setCashModalTab('close');
                  }}
                  className={`flex-1 rounded-lg py-1.5 text-xs font-semibold cursor-pointer ${
                    cashModalTab === 'close'
                      ? 'bg-[#964427] text-[#FFFDF7]'
                      : 'border border-[#DFD6BE] text-[#2C3618] dark:border-[#323A27] dark:text-[#F4F1E6]'
                  }`}
                >
                  Fechar Caixa
                </button>
              </div>
            )}

            {cashModalTab === 'open' && !activeSession && (
              <form onSubmit={handleOpenRegister} className="mt-4 space-y-3">
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                    Identificação do Caixa
                  </label>
                  <input
                    type="text"
                    required
                    value={registerNameInput}
                    onChange={(e) => setRegisterNameInput(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs text-[#2C3618] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                    Fundo de troco inicial (R$)
                  </label>
                  <input
                    type="text"
                    required
                    value={openingFloatStr}
                    onChange={(e) => setOpeningFloatStr(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs tabular-nums text-[#2C3618] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                  />
                </div>
                <button
                  type="submit"
                  disabled={cashBusy}
                  className="w-full rounded-lg bg-[#3D4C20] py-2.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 cursor-pointer"
                >
                  {cashBusy ? 'Abrindo...' : 'Confirmar abertura de caixa'}
                </button>
              </form>
            )}

            {cashModalTab === 'movement' && activeSession && (
              <form onSubmit={handleRecordMovement} className="mt-4 space-y-3">
                <div className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3 text-xs dark:border-[#323A27] dark:bg-[#141710]">
                  <div className="flex justify-between">
                    <span className="text-[#4E5C2E] dark:text-[#B4BEA3]">Esperado em gaveta:</span>
                    <span className="tabular-nums font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                      {formatBRL(activeSession.expectedCashBrl)}
                    </span>
                  </div>
                  <div className="mt-1 flex justify-between">
                    <span className="text-[#4E5C2E] dark:text-[#B4BEA3]">Vendas no turno:</span>
                    <span className="tabular-nums font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                      {activeSession.salesCount} ({formatBRL(activeSession.totalSalesBrl)})
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setMovementType('sangria')}
                    className={`rounded-lg border py-2 text-xs font-semibold cursor-pointer ${
                      movementType === 'sangria'
                        ? 'border-[#964427] bg-[#F8E9DF] text-[#964427] dark:bg-[#2F1D17] dark:text-[#F0997B]'
                        : 'border-[#DFD6BE] text-[#2C3618] dark:border-[#323A27] dark:text-[#F4F1E6]'
                    }`}
                  >
                    Sangria (Retirada)
                  </button>
                  <button
                    type="button"
                    onClick={() => setMovementType('suprimento')}
                    className={`rounded-lg border py-2 text-xs font-semibold cursor-pointer ${
                      movementType === 'suprimento'
                        ? 'border-[#3D4C20] bg-[#EBF0DB] text-[#3D4C20] dark:bg-[#242C1B] dark:text-[#A9BD78]'
                        : 'border-[#DFD6BE] text-[#2C3618] dark:border-[#323A27] dark:text-[#F4F1E6]'
                    }`}
                  >
                    Suprimento (Reforço)
                  </button>
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                    Valor (R$)
                  </label>
                  <input
                    type="text"
                    required
                    value={movementAmountStr}
                    onChange={(e) => setMovementAmountStr(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs tabular-nums dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                    Motivo / Observação
                  </label>
                  <input
                    type="text"
                    value={movementNote}
                    onChange={(e) => setMovementNote(e.target.value)}
                    placeholder="Ex.: Pagamento frete ou reforço troco"
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                  />
                </div>
                <button
                  type="submit"
                  disabled={cashBusy}
                  className="w-full rounded-lg bg-[#3D4C20] py-2.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 cursor-pointer"
                >
                  {cashBusy ? 'Registrando...' : 'Confirmar movimentação'}
                </button>
              </form>
            )}

            {cashModalTab === 'close' && activeSession && (
              <form onSubmit={handleCloseRegister} className="mt-4 space-y-3">
                <div className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3 text-xs dark:border-[#323A27] dark:bg-[#141710]">
                  <p className="font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                    Esperado em dinheiro: {formatBRL(activeSession.expectedCashBrl)}
                  </p>
                  <p className="mt-1 text-[#4E5C2E] dark:text-[#B4BEA3]">
                    Total vendido no turno: {formatBRL(activeSession.totalSalesBrl)} ({activeSession.salesCount} vendas)
                  </p>
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                    Valor contado na gaveta (R$)
                  </label>
                  <input
                    type="text"
                    required
                    value={closingCountedStr}
                    onChange={(e) => setClosingCountedStr(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs tabular-nums dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                  />
                </div>
                <button
                  type="submit"
                  disabled={cashBusy}
                  className="w-full rounded-lg bg-[#964427] py-2.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#7D381F] disabled:opacity-60 cursor-pointer"
                >
                  {cashBusy ? 'Fechando...' : 'Confirmar fechamento do caixa'}
                </button>
              </form>
            )}
          </div>
        </div>
      )}

      {/* Modal Cupom Térmico 58/80mm */}
      {receipt && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-sm rounded-xl border border-[#DFD6BE] bg-white p-5 text-[#111] shadow-2xl">
            <div className="print-thermal space-y-2 font-mono text-xs">
              <div className="border-b border-dashed border-gray-400 pb-2 text-center">
                <p className="text-sm font-bold">{storeTitle}</p>
                {storeCnpj && <p className="text-[11px]">CNPJ: {storeCnpj}</p>}
                {storeCityUf && <p className="text-[11px]">{storeCityUf}</p>}
                <p className="mt-1 font-bold">COMPROVANTE DE VENDA · {receipt.orderNumber}</p>
                {receipt.offlinePending && (
                  <p className="text-[10px] font-bold">
                    *** EMITIDO EM MODO OFFLINE (AGUARDANDO SYNC) ***
                  </p>
                )}
              </div>

              <div className="space-y-1 border-b border-dashed border-gray-400 pb-2">
                {receipt.items.map((item, idx) => (
                  <div key={`${item.name}-${idx}`} className="flex justify-between gap-2">
                    <span className="truncate">
                      {item.isBulk ? formatKg(item.qty) : `${item.qty}x`} {item.name}
                    </span>
                    <span className="tabular-nums shrink-0">
                      {formatBRL(item.qty * item.unitPrice)}
                    </span>
                  </div>
                ))}
              </div>

              <div className="space-y-0.5 border-b border-dashed border-gray-400 pb-2">
                <div className="flex justify-between">
                  <span>SUBTOTAL</span>
                  <span className="tabular-nums">{formatBRL(receipt.subtotalBrl)}</span>
                </div>
                {receipt.discountBrl > 0 && (
                  <div className="flex justify-between">
                    <span>DESCONTO</span>
                    <span className="tabular-nums">-{formatBRL(receipt.discountBrl)}</span>
                  </div>
                )}
                <div className="flex justify-between text-sm font-bold">
                  <span>TOTAL</span>
                  <span className="tabular-nums">{formatBRL(receipt.totalBrl)}</span>
                </div>
                <div className="flex justify-between text-[11px]">
                  <span>PAGAMENTO ({receipt.paymentMethod})</span>
                  <span>{formatBRL(receipt.cashReceivedBrl || receipt.totalBrl)}</span>
                </div>
                {receipt.changeBrl !== undefined && receipt.changeBrl > 0 && (
                  <div className="flex justify-between text-[11px]">
                    <span>TROCO</span>
                    <span>{formatBRL(receipt.changeBrl)}</span>
                  </div>
                )}
              </div>

              <div className="text-[11px]">
                <p>Cliente: {privacy.name(receipt.customerName)}</p>
                {receipt.fiscalDoc && (
                  <p className="mt-1 break-all">
                    {receipt.fiscalDoc.model === '65' ? 'NFC-e' : 'NF-e'} nº {receipt.fiscalDoc.number}
                    {receipt.fiscalDoc.status !== 'authorized' && ' (emitida em contingência)'} · Chave: {receipt.fiscalDoc.accessKey}
                  </p>
                )}
                {receipt.fiscalWarning && (
                  <p className="mt-1 text-[10px] text-amber-800">
                    Aviso fiscal: {receipt.fiscalWarning}
                  </p>
                )}
              </div>
            </div>

            {receipt.fiscalDoc && (
              <p className="mt-3 text-[11px] text-gray-700">Entregue ao cliente o DANFE: é ele que traz o QR Code da nota. Este comprovante não o substitui.</p>
            )}
            <div className="mt-4 flex flex-wrap items-center justify-end gap-2 border-t border-gray-200 pt-3">
              {receipt.fiscalDoc && receipt.fiscalDoc.environment !== 'simulator' && (
                <button
                  type="button"
                  onClick={() => receipt.fiscalDoc && void openDanfe(receipt.fiscalDoc)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#4B5D28] cursor-pointer"
                >
                  <FileText className="h-3.5 w-3.5" />
                  Abrir o DANFE para imprimir
                </button>
              )}
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 px-3 py-2 text-xs font-medium text-gray-800 hover:bg-gray-100 cursor-pointer"
              >
                <Printer className="h-3.5 w-3.5" />
                Imprimir comprovante
              </button>
              <button
                type="button"
                onClick={() => setReceipt(null)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 px-3 py-2 text-xs font-medium text-gray-800 hover:bg-gray-100 cursor-pointer"
              >
                <FileText className="h-3.5 w-3.5" />
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
