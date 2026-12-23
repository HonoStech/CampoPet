import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  CloudOff,
  CreditCard,
  FileText,
  Lock,
  Minus,
  Plus,
  Printer,
  RefreshCw,
  Scale,
  Search,
  ShoppingCart,
  Trash2,
  Wallet,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import {
  ApiEntitlementError,
  closeRegisterSessionViaServer,
  createPdvDynamicPixViaServer,
  openRegisterSessionViaServer,
  recordRegisterMovementViaServer,
  syncPdvSaleViaServer,
} from '../lib/apiClient.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { allocateBatchesFEFO, roundQty3 } from '../lib/fefoEngine.ts';
import { maskDocument } from '../lib/masking.ts';
import type { UnifiedCheckoutIntentResponse } from '../types/domain.ts';
import {
  clearSyncedOutbox,
  enqueueOfflineTransaction,
  listOfflineOutbox,
  updateOfflineOutboxRecord,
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
import { formatBRL, formatDateBR, formatKg, makeSafeId, todayIsoDate } from '../lib/utils.ts';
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
  onNavigateToBilling: () => void;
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
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [simulatedOffline, setSimulatedOffline] = useState(false);
  const effectiveOnline = isOnline && !simulatedOffline;
  const [outbox, setOutbox] = useState<OutboxTransactionRecord[]>([]);
  const [syncingOutbox, setSyncingOutbox] = useState(false);
  const [selectedRegisterId, setSelectedRegisterId] = useState<string>('');

  const [searchInput, setSearchInput] = useState('');
  const [scaleBanner, setScaleBanner] = useState<string | null>(null);
  const [cart, setCart] = useState<PdvCartLine[]>([]);
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>('');
  const [paymentMethod, setPaymentMethod] =
    useState<PdvSalePayload['paymentMethod']>('pix');
  const [pdvPixIntent, setPdvPixIntent] = useState<UnifiedCheckoutIntentResponse | null>(null);
  const [pdvPixBusy, setPdvPixBusy] = useState(false);
  const [pdvPixCopied, setPdvPixCopied] = useState(false);
  const [discountPercent, setDiscountPercent] = useState<number>(0);
  const [cashReceived, setCashReceived] = useState<string>('');
  const [fiscalMode, setFiscalMode] = useState<'none' | '65' | '55'>('none');

  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<ReceiptPreviewData | null>(null);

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
  const customerSelectRef = useRef<HTMLSelectElement | null>(null);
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

  const loadOutbox = useCallback(async () => {
    if (!storeId || publicDemo) return;
    const list = await listOfflineOutbox(storeId);
    setOutbox(list.filter((r) => r.status !== 'synced'));
  }, [publicDemo, storeId]);

  const syncOutboxNow = useCallback(async () => {
    if (!storeId || readOnly || publicDemo || !navigator.onLine || simulatedOffline) return;
    const list = await listOfflineOutbox(storeId);
    const pending = list.filter((r) => r.status === 'pending' || r.status === 'error');
    if (pending.length === 0) return;

    setSyncingOutbox(true);
    let syncedCount = 0;
    for (const rec of pending) {
      try {
        await updateOfflineOutboxRecord(rec.clientTransactionId, { status: 'syncing' });
        await syncPdvSaleViaServer(rec.payload);
        await updateOfflineOutboxRecord(rec.clientTransactionId, {
          status: 'synced',
          syncedAtIso: new Date().toISOString(),
          lastError: undefined,
        });
        syncedCount += 1;
      } catch (err) {
        await updateOfflineOutboxRecord(rec.clientTransactionId, {
          status: 'error',
          lastError: err instanceof Error ? err.message : 'Falha na sincronização',
        });
      }
    }
    await clearSyncedOutbox(storeId);
    await loadOutbox();
    setSyncingOutbox(false);
    if (syncedCount > 0) {
      setFeedback(
        `${syncedCount} venda(s) offline sincronizada(s) com o servidor e estoque FEFO atualizado.`,
      );
      await onRefresh();
    }
  }, [loadOutbox, onRefresh, readOnly, simulatedOffline, storeId]);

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

  const addVariantToCart = useCallback(
    (variant: ProductVariant, customQty?: number) => {
      setErrorMsg(null);
      const step = customQty ?? (variant.isBulk ? 0.5 : 1);
      const fefo = allocateBatchesFEFO(batches, variant.id, step, today);
      if (fefo.allocatedQty <= 0 && fefo.expiredBlockedQty > 0) {
        setErrorMsg(
          `Lotes disponíveis de ${variant.productName} estão vencidos e bloqueados pelo controle FEFO.`,
        );
        return;
      }
      const firstBatch = fefo.allocations[0];
      const hint = firstBatch
        ? `Lote ${firstBatch.batchCode} · val. ${formatDateBR(firstBatch.expiresAt)}`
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
    [batches, today],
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

  const filteredVariants = useMemo(() => {
    const q = searchInput.trim().toLowerCase();
    const active = variants.filter((v) => v.active);
    if (!q) return active.slice(0, 24);
    return active
      .filter(
        (v) =>
          v.productName.toLowerCase().includes(q) ||
          v.label.toLowerCase().includes(q) ||
          v.sku.toLowerCase().includes(q) ||
          (v.barcode || '').toLowerCase().includes(q),
      )
      .slice(0, 24);
  }, [searchInput, variants]);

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

  const cashReceivedNum = Number(cashReceived.replace(',', '.')) || 0;
  const changeBrl =
    paymentMethod === 'dinheiro' && cashReceivedNum > totals.totalBrl
      ? Math.round((cashReceivedNum - totals.totalBrl + Number.EPSILON) * 100) / 100
      : 0;

  const selectedCustomer = useMemo(
    () => customers.find((c) => c.id === selectedCustomerId) || null,
    [customers, selectedCustomerId],
  );

  const handleCycleFiscalMode = useCallback(() => {
    setFiscalMode((prev) => {
      if (prev === 'none') {
        if (!hasFiscalFeature) {
          onEntitlementError(
            new ApiEntitlementError({
              code: 'FEATURE_NOT_INCLUDED',
              message:
                'Emissão de NFC-e (65) / NF-e (55) no PDV requer o plano Essential ou o Add-on Fiscal.',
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
  }, [hasFiscalFeature, onEntitlementError]);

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
      customerDocument: selectedCustomer?.document || undefined,
      paymentMethod,
      discountPercent: Math.max(0, Math.min(30, Number(discountPercent || 0))),
      issueFiscalDoc: effectiveOnline ? fiscalMode : 'none',
      items: cart.map((l) => ({ variantId: l.variant.id, qty: l.qty })),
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
      fiscalDoc: fiscalDoc || null,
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
      setCart([]);
      setCashReceived('');
      setDiscountPercent(0);
      setFeedback(
        'Sem conexão no momento: venda salva com segurança no cache local (IndexedDB) e será sincronizada ao reconectar.',
      );
    };

    if (publicDemo) {
      setReceipt(buildLocalReceipt(undefined, null, 'Cupom gerado em modo demonstração local.', false));
      setCart([]);
      setCashReceived('');
      setDiscountPercent(0);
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
      setCart([]);
      setCashReceived('');
      setDiscountPercent(0);
      setFeedback(
        `Venda ${res.order.orderNumber} finalizada (${formatBRL(res.order.totalBrl)}) com baixa FEFO automática.`,
      );
      await onRefresh();
    } catch (err) {
      if (err instanceof ApiEntitlementError) {
        onEntitlementError(err);
      } else {
        const classified = classifyError(err);
        if (classified.category === 'network' || classified.category === 'timeout') {
          await queueOfflineFallback(classified.userMessage);
        } else {
          setErrorMsg(classified.userMessage);
        }
      }
    } finally {
      setSubmitting(false);
    }
  }, [
    activeSession,
    cart,
    cashReceivedNum,
    changeBrl,
    discountPercent,
    effectiveOnline,
    fiscalMode,
    loadOutbox,
    onEntitlementError,
    onRefresh,
    paymentMethod,
    publicDemo,
    readOnly,
    selectedCustomer,
    storeId,
    totals,
  ]);

  // Atalhos de teclado rapidos no balcao (F1, F3, F4, F6, F9, F10)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'F1') {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === 'F3') {
        e.preventDefault();
        customerSelectRef.current?.focus();
      } else if (e.key === 'F4') {
        e.preventDefault();
        discountInputRef.current?.focus();
      } else if (e.key === 'F6') {
        e.preventDefault();
        setCashModalTab(activeSession ? 'movement' : 'open');
        setCashModalOpen(true);
      } else if (e.key === 'F9') {
        e.preventDefault();
        if (!submitting && cart.length > 0) {
          void handleFinalizeSale();
        }
      } else if (e.key === 'F10') {
        e.preventDefault();
        handleCycleFiscalMode();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeSession, cart.length, handleCycleFiscalMode, handleFinalizeSale, submitting]);

  const handleOpenRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setCashBusy(true);
    setErrorMsg(null);
    try {
      const openingFloatBrl = Math.max(0, Number(openingFloatStr.replace(',', '.')) || 0);
      await openRegisterSessionViaServer({
        storeId,
        registerName: registerNameInput.trim() || 'Caixa 01 · Balcão',
        openingFloatBrl,
      });
      setCashModalOpen(false);
      setFeedback('Caixa aberto com sucesso.');
      await onRefresh();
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
      const amountBrl = Math.max(0.01, Number(movementAmountStr.replace(',', '.')) || 0);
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
      const counted = Math.max(0, Number(closingCountedStr.replace(',', '.')) || 0);
      await closeRegisterSessionViaServer(activeSession.id, {
        storeId,
        closingCountedBrl: counted,
        note: `Conferência de fechamento por ${actorName}`,
      });
      setCashModalOpen(false);
      setFeedback('Turno de caixa fechado e conferido.');
      await onRefresh();
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setCashBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Barra de status operacional + atalhos */}
      <div className="flex flex-col gap-3 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-4 sm:flex-row sm:items-center sm:justify-between dark:border-[#323A27] dark:bg-[#1D2218]">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-lg font-bold text-[#2C3618] dark:text-[#F4F1E6]">
              PDV Balcão Offline-First
            </h1>
            <span
              className={`inline-flex items-center gap-1 text-xs font-semibold ${
                effectiveOnline
                  ? 'text-[#3D4C20] dark:text-[#A9BD78]'
                  : 'text-[#964427] dark:text-[#F0997B]'
              }`}
            >
              {effectiveOnline ? <Wifi className="h-3.5 w-3.5" /> : <WifiOff className="h-3.5 w-3.5" />}
              {effectiveOnline
                ? 'Online · Sincronização ativa'
                : simulatedOffline
                  ? 'Offline (Simulação Demo) · Salvando em IndexedDB'
                  : 'Offline · Operando em cache local'}
            </span>
            {isDemoPresenter && (
              <button
                type="button"
                onClick={() => setSimulatedOffline((prev) => !prev)}
                className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold cursor-pointer ${
                  simulatedOffline
                    ? 'border-[#3D4C20] bg-[#EBF0DB] text-[#3D4C20] dark:border-[#A9BD78] dark:bg-[#242C1B] dark:text-[#A9BD78]'
                    : 'border-[#964427]/35 bg-[#F8E9DF] text-[#964427] dark:border-[#964427]/50 dark:bg-[#2F1D17] dark:text-[#F0997B]'
                }`}
              >
                {simulatedOffline ? 'Reconectar PDV (Sincronizar)' : 'Simular Queda de Internet'}
              </button>
            )}
          </div>
          <p className="mt-1 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
            Atalhos: F1 Busca/Balança · F3 Cliente · F4 Desconto · F6 Caixa · F9 Finalizar · F10 Fiscal
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {outbox.length > 0 && (
            <button
              type="button"
              disabled={!effectiveOnline || syncingOutbox}
              onClick={() => void syncOutboxNow()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#964427]/40 bg-[#F8E9DF] px-3 py-1.5 text-xs font-semibold text-[#964427] disabled:opacity-60 dark:border-[#964427]/60 dark:bg-[#2F1D17] dark:text-[#F0997B] cursor-pointer"
            >
              {syncingOutbox ? (
                <RefreshCw className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <CloudOff className="h-3.5 w-3.5" />
              )}
              Sincronizar fila ({outbox.length})
            </button>
          )}

          {openSessions.length > 1 && (
            <select
              value={activeSession?.id || ''}
              onChange={(e) => setSelectedRegisterId(e.target.value)}
              aria-label="Selecionar caixa ativo"
              className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-1.5 text-xs font-semibold text-[#2C3618] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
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
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-1.5 text-xs font-semibold text-[#2C3618] hover:bg-[#F1EBDB] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6] cursor-pointer"
              >
                <Wallet className="h-3.5 w-3.5 text-[#3D4C20] dark:text-[#A9BD78]" />
                {activeSession.registerName} · Gaveta{' '}
                <span className="tabular-nums">{formatBRL(activeSession.expectedCashBrl)}</span>
              </button>
              <button
                type="button"
                disabled={readOnly || !effectiveOnline}
                onClick={() => {
                  setRegisterNameInput(`Caixa 0${openSessions.length + 1} · Balcão`);
                  setCashModalTab('open');
                  setCashModalOpen(true);
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-[#3D4C20]/30 bg-[#FFFDF7] px-2.5 py-1.5 text-xs font-semibold text-[#3D4C20] hover:bg-[#EBF0DB] disabled:opacity-50 dark:border-[#6A8339]/40 dark:bg-[#1D2218] dark:text-[#A9BD78] cursor-pointer"
                title="Abrir caixa simultâneo adicional (testa limite por plano)"
              >
                <Plus className="h-3.5 w-3.5" />
                Novo Caixa ({openSessions.length})
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => {
                setCashModalTab('open');
                setCashModalOpen(true);
              }}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3.5 py-1.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
            >
              <Wallet className="h-3.5 w-3.5" />
              Abrir Caixa (F6)
            </button>
          )}
        </div>
      </div>

      {feedback && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-[#556B2F]/35 bg-[#EBF0DB] px-4 py-2.5 text-xs font-medium text-[#2C3618] dark:border-[#6A8339]/45 dark:bg-[#242C1B] dark:text-[#F4F1E6]">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 text-[#3D4C20] dark:text-[#A9BD78]" />
            {feedback}
          </span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="p-1 opacity-70 hover:opacity-100 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {errorMsg && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-[#964427]/40 bg-[#F8E9DF] px-4 py-2.5 text-xs font-medium text-[#964427] dark:border-[#964427]/60 dark:bg-[#2F1D17] dark:text-[#F0997B]">
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="p-1 opacity-70 hover:opacity-100 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {scaleBanner && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-[#DFD6BE] bg-[#FAF6EC] px-4 py-2 text-xs text-[#2C3618] dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#F4F1E6]">
          <span className="flex items-center gap-2">
            <Scale className="h-3.5 w-3.5 text-[#3D4C20] dark:text-[#A9BD78]" />
            {scaleBanner}
          </span>
          <button
            type="button"
            onClick={() => setScaleBanner(null)}
            className="p-1 opacity-70 hover:opacity-100 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Grid principal: Catalogo rapido esquerda + Carrinho & Pagamento direita */}
      <div className="grid gap-5 lg:grid-cols-12">
        {/* Esquerda: Busca, leitor EAN-13 balanca e grade de variantes */}
        <div className="space-y-4 lg:col-span-7">
          <form
            onSubmit={handleBarcodeOrSearchSubmit}
            className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-4 dark:border-[#323A27] dark:bg-[#1D2218]"
          >
            <label
              htmlFor="pdv-search-input"
              className="block text-xs font-semibold text-[#4E5C2E] dark:text-[#B4BEA3]"
            >
              Código de barras, SKU ou etiqueta EAN-13 de balança (iniciada com 2)
            </label>
            <div className="mt-1.5 flex flex-wrap gap-2">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#4E5C2E] dark:text-[#B4BEA3]" />
                <input
                  id="pdv-search-input"
                  ref={searchRef}
                  type="text"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  placeholder="Bipar EAN-13 (ex.: 2000000025009) ou digitar nome da ração..."
                  className="w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] py-2 pl-9 pr-3 text-sm text-[#2C3618] focus:border-[#3D4C20] focus:outline-none dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                />
              </div>
              <button
                type="submit"
                className="rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer whitespace-nowrap"
              >
                Lançar
              </button>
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
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs font-semibold text-[#2C3618] hover:bg-[#EBF0DB] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6] cursor-pointer whitespace-nowrap"
                title="Testa leitura de etiqueta de balança (2,500 kg)"
              >
                {!hasScaleFeature && <Lock className="h-3 w-3 text-[#964427] dark:text-[#F0997B]" />}
                <Scale className="h-3.5 w-3.5 text-[#3D4C20] dark:text-[#A9BD78]" />
                Balança 2,5 kg
              </button>
            </div>
          </form>

          {/* Painel de Balança Comercial: Serial (RS-232/USB-Serial), USB (HID/WebUSB) e Fallback Manual */}
          <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-4 space-y-3 dark:border-[#323A27] dark:bg-[#1D2218]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Scale className="h-4 w-4 text-[#3D4C20] dark:text-[#A9BD78]" />
                <h2 className="text-xs font-bold uppercase tracking-wide text-[#2C3618] dark:text-[#F4F1E6]">
                  Balança Serial / USB · Auto-inserção (1,5 s)
                </h2>
              </div>
              <div className="inline-flex items-center rounded-xl border border-[#DCE3E6] bg-[#ECF1F2] p-0.5 text-[11px] dark:border-[#323A27] dark:bg-[#141710]">
                <button
                  type="button"
                  disabled={scaleConnecting || readOnly}
                  onClick={() => void handleConnectSerial()}
                  className={`rounded-lg px-2.5 py-1 font-semibold transition-all cursor-pointer disabled:opacity-50 ${
                    scaleTransport === 'serial' && scaleConnectedLabel
                      ? 'bg-white text-[#1E2D24] shadow-xs dark:bg-[#242C1B] dark:text-[#F4F1E6]'
                      : 'text-[#4E605B] hover:text-[#1E2D24] dark:text-[#B4BEA3]'
                  }`}
                >
                  Serial
                </button>
                <button
                  type="button"
                  disabled={scaleConnecting || readOnly}
                  onClick={() => void handleConnectUsb()}
                  className={`rounded-lg px-2.5 py-1 font-semibold transition-all cursor-pointer disabled:opacity-50 ${
                    scaleTransport === 'usb' && scaleConnectedLabel
                      ? 'bg-white text-[#1E2D24] shadow-xs dark:bg-[#242C1B] dark:text-[#F4F1E6]'
                      : 'text-[#4E605B] hover:text-[#1E2D24] dark:text-[#B4BEA3]'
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
                  className={`rounded-lg px-2.5 py-1 font-semibold transition-all cursor-pointer ${
                    scaleTransport === 'manual' && !scaleConnectedLabel
                      ? 'bg-white text-[#1E2D24] shadow-xs dark:bg-[#242C1B] dark:text-[#F4F1E6]'
                      : 'text-[#4E605B] hover:text-[#1E2D24] dark:text-[#B4BEA3]'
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

            {/* Visor de leitura e estabilização de 1,5 s */}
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
                <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-[#DCE3E6] dark:bg-[#242C1B]">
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

            {/* Fallback imediato para lançamento manual do peso */}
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
                  title="Simula leitura oscilante seguida de 1,5 s estável com inserção automática na nota"
                >
                  {scaleSimulating ? 'Estabilizando...' : 'Simular 1,5 s'}
                </button>
              )}
            </form>

            {!scaleCapabilities.anyHardwareApi && (
              <p className="text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                Este navegador não expõe Web Serial/WebHID. Você pode continuar usando o lançamento manual acima ou conectar uma balança USB em modo teclado (wedge) no campo de busca.
              </p>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            {filteredVariants.map((variant) => {
              const parentProduct = productMap.get(variant.productId);
              const isOut = variant.stockQty <= 0;
              return (
                <div
                  key={variant.id}
                  className="flex flex-col justify-between rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-3.5 dark:border-[#323A27] dark:bg-[#1D2218]"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <p className="text-sm font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                        {variant.productName}
                      </p>
                      <span className="tabular-nums text-sm font-bold text-[#3D4C20] dark:text-[#A9BD78] whitespace-nowrap">
                        {formatBRL(variant.salePrice)}
                        {variant.isBulk ? '/kg' : ''}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                      {variant.label} · SKU {variant.sku}
                      {parentProduct?.ncm ? ` · NCM ${parentProduct.ncm}` : ''}
                    </p>
                    <p
                      className={`mt-1 text-[11px] tabular-nums ${
                        isOut
                          ? 'font-semibold text-[#964427] dark:text-[#F0997B]'
                          : 'text-[#4E5C2E] dark:text-[#B4BEA3]'
                      }`}
                    >
                      Disponível:{' '}
                      {variant.isBulk ? formatKg(variant.stockQty) : `${variant.stockQty} un.`}
                    </p>
                  </div>

                  {variant.isBulk ? (
                    <div className="mt-3 flex flex-wrap gap-1.5">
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
                      className="mt-3 inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#3D4C20]/30 bg-[#FAF6EC] py-1.5 text-xs font-semibold text-[#3D4C20] hover:bg-[#EBF0DB] disabled:opacity-45 dark:border-[#6A8339]/40 dark:bg-[#141710] dark:text-[#A9BD78] dark:hover:bg-[#242C1B] cursor-pointer"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Adicionar ao cupom
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Direita: Cupom da venda, cliente, pagamento e documento fiscal */}
        <div className="space-y-4 lg:col-span-5">
          <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-4 dark:border-[#323A27] dark:bg-[#1D2218]">
            <div className="flex items-center justify-between border-b border-[#DFD6BE] pb-3 dark:border-[#323A27]">
              <h2 className="flex items-center gap-2 text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                <ShoppingCart className="h-4 w-4 text-[#3D4C20] dark:text-[#A9BD78]" />
                Cupom Atual ({cart.length})
              </h2>
              {cart.length > 0 && (
                <button
                  type="button"
                  onClick={() => setCart([])}
                  className="text-xs font-medium text-[#964427] hover:underline dark:text-[#F0997B] cursor-pointer"
                >
                  Limpar cupom
                </button>
              )}
            </div>

            {cart.length === 0 ? (
              <p className="py-8 text-center text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                Nenhum item lançado. Clique em um produto ou leia um código de barras.
              </p>
            ) : (
              <div className="mt-3 max-h-72 space-y-2.5 overflow-y-auto pr-1">
                {cart.map((line) => (
                  <div
                    key={line.variant.id}
                    className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-2.5 dark:border-[#323A27] dark:bg-[#141710]"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6]">
                          {line.variant.productName} ({line.variant.label})
                        </p>
                        {line.batchHint && (
                          <p className="text-[10px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                            FEFO: {line.batchHint}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setCart((prev) =>
                            prev.filter((i) => i.variant.id !== line.variant.id),
                          )
                        }
                        aria-label="Remover item"
                        className="text-[#964427] hover:opacity-80 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    <div className="mt-2 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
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
                          className="rounded border border-[#DFD6BE] p-1 text-[#2C3618] dark:border-[#323A27] dark:text-[#F4F1E6] cursor-pointer"
                        >
                          <Minus className="h-3 w-3" />
                        </button>
                        <input
                          type="number"
                          step={line.variant.isBulk ? '0.05' : '1'}
                          min={line.variant.isBulk ? '0.05' : '1'}
                          value={line.qty}
                          onChange={(e) => {
                            const val = Math.max(
                              line.variant.isBulk ? 0.05 : 1,
                              Number(e.target.value) || 0,
                            );
                            setCart((prev) =>
                              prev.map((i) =>
                                i.variant.id === line.variant.id
                                  ? { ...i, qty: roundQty3(val) }
                                  : i,
                              ),
                            );
                          }}
                          className="w-16 rounded border border-[#DFD6BE] bg-[#FFFDF7] px-1.5 py-0.5 text-center text-xs tabular-nums text-[#2C3618] dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#F4F1E6]"
                        />
                        <button
                          type="button"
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
                          className="rounded border border-[#DFD6BE] p-1 text-[#2C3618] dark:border-[#323A27] dark:text-[#F4F1E6] cursor-pointer"
                        >
                          <Plus className="h-3 w-3" />
                        </button>
                        <span className="text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                          {line.variant.isBulk ? 'kg' : 'un'}
                        </span>
                      </div>

                      <span className="tabular-nums text-xs font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                        {formatBRL(line.qty * line.unitPrice)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Cliente, Desconto e Pagamento */}
            <div className="mt-4 space-y-3 border-t border-[#DFD6BE] pt-3 dark:border-[#323A27]">
              <div className="grid gap-2.5 sm:grid-cols-2">
                <div>
                  <label className="block text-[11px] font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                    Cliente / CPF na nota (F3)
                  </label>
                  <select
                    ref={customerSelectRef}
                    value={selectedCustomerId}
                    onChange={(e) => setSelectedCustomerId(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-1.5 text-xs text-[#2C3618] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                  >
                    <option value="">Consumidor Final (sem cadastro)</option>
                    {customers.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} {c.document ? `(${maskDocument(c.document)})` : ''}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                    Desconto % (F4 · máx. 30%)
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
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-1.5 text-xs tabular-nums text-[#2C3618] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
                  />
                </div>
              </div>

              <div>
                <span className="block text-[11px] font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                  Forma de pagamento
                </span>
                <div className="mt-1.5 grid grid-cols-3 gap-1.5 sm:grid-cols-5">
                  {(['dinheiro', 'pix', 'debito', 'credito', 'crediario'] as const).map(
                    (method) => {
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
                          className={`rounded-lg border px-2 py-1.5 text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-40 ${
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
                    },
                  )}
                </div>
              </div>

              {paymentMethod === 'pix' && (
                <div className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-2.5 dark:border-[#323A27] dark:bg-[#141710] space-y-2">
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
                        try {
                          const res = await createPdvDynamicPixViaServer(storeId, {
                            amountBrl: totals.totalBrl,
                            reference: `PDV${Date.now().toString().slice(-6)}`,
                            customerName: selectedCustomer?.name || 'Consumidor Balcão',
                          });
                          setPdvPixIntent(res.intent);
                        } catch (err) {
                          setErrorMsg(err instanceof Error ? err.message : 'Erro ao gerar Pix dinâmico no PDV.');
                        } finally {
                          setPdvPixBusy(false);
                        }
                      }}
                      className="rounded-md bg-[#3D4C20] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#2F3B18] disabled:opacity-40 cursor-pointer"
                    >
                      {pdvPixBusy ? 'Gerando...' : 'Gerar QR Pix'}
                    </button>
                  </div>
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
                <div className="grid grid-cols-2 gap-2.5 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-2.5 dark:border-[#323A27] dark:bg-[#141710]">
                  <div>
                    <label className="block text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                      Valor recebido (R$)
                    </label>
                    <input
                      type="text"
                      value={cashReceived}
                      onChange={(e) => setCashReceived(e.target.value)}
                      placeholder={totals.totalBrl.toFixed(2)}
                      className="mt-1 w-full rounded border border-[#DFD6BE] bg-[#FFFDF7] px-2 py-1 text-xs tabular-nums dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#F4F1E6]"
                    />
                  </div>
                  <div className="flex flex-col justify-center text-right">
                    <span className="text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                      Troco
                    </span>
                    <span className="tabular-nums text-sm font-bold text-[#3D4C20] dark:text-[#A9BD78]">
                      {formatBRL(changeBrl)}
                    </span>
                  </div>
                </div>
              )}

              {/* Documento Fiscal no Balcao (F10) */}
              <div>
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-[#4E5C2E] dark:text-[#B4BEA3]">
                    Emissão Fiscal no fechamento (F10)
                  </span>
                  {!hasFiscalFeature && (
                    <button
                      type="button"
                      onClick={onNavigateToBilling}
                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#964427] hover:underline dark:text-[#F0997B] cursor-pointer"
                    >
                      <Lock className="h-3 w-3" />
                      Liberar NFC-e / NF-e
                    </button>
                  )}
                </div>
                <div className="mt-1.5 grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { id: 'none', label: 'Recibo Balcão' },
                      { id: '65', label: 'NFC-e (Mod. 65)' },
                      { id: '55', label: 'NF-e (Mod. 55)' },
                    ] as const
                  ).map((opt) => {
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
                                  'Emissão fiscal NFC-e/NF-e no PDV está disponível no plano Essential ou com o Add-on Fiscal no Starter.',
                                correlationId: 'pdv_fiscal_btn',
                                upgradePlanId: 'essential',
                                addonId: 'addon_fiscal',
                              }),
                            );
                            return;
                          }
                          setFiscalMode(opt.id);
                        }}
                        className={`inline-flex items-center justify-center gap-1 rounded-lg border px-2 py-1.5 text-[11px] font-semibold cursor-pointer ${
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
              </div>

              {/* Resumo de valores */}
              <div className="space-y-1 border-t border-[#DFD6BE] pt-3 text-xs dark:border-[#323A27]">
                <div className="flex justify-between text-[#4E5C2E] dark:text-[#B4BEA3]">
                  <span>Subtotal</span>
                  <span className="tabular-nums">{formatBRL(totals.subtotalBrl)}</span>
                </div>
                {totals.discountBrl > 0 && (
                  <div className="flex justify-between text-[#964427] dark:text-[#F0997B]">
                    <span>Desconto ({discountPercent}%)</span>
                    <span className="tabular-nums">-{formatBRL(totals.discountBrl)}</span>
                  </div>
                )}
                <div className="flex justify-between text-base font-bold text-[#2C3618] dark:text-[#F4F1E6]">
                  <span>Total a receber</span>
                  <span className="tabular-nums">{formatBRL(totals.totalBrl)}</span>
                </div>
              </div>

              <button
                type="button"
                disabled={submitting || cart.length === 0 || readOnly}
                onClick={() => void handleFinalizeSale()}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[#3D4C20] py-3 text-sm font-bold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-50 cursor-pointer"
              >
                <CreditCard className="h-4 w-4" />
                {submitting
                  ? 'Finalizando venda...'
                  : isOnline
                    ? `Finalizar Venda (F9) · ${formatBRL(totals.totalBrl)}`
                    : `Salvar Venda Offline (F9) · ${formatBRL(totals.totalBrl)}`}
              </button>
            </div>
          </div>
        </div>
      </div>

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
                <p className="mt-1 font-bold">
                  {receipt.fiscalDoc
                    ? `DANFE ${receipt.fiscalDoc.model === '65' ? 'NFC-e' : 'NF-e'} Nº ${receipt.fiscalDoc.number}`
                    : `COMPROVANTE PDV · ${receipt.orderNumber}`}
                </p>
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
                <p>Cliente: {receipt.customerName}</p>
                {receipt.fiscalDoc && (
                  <p className="mt-1 break-all">
                    Chave: {receipt.fiscalDoc.accessKey} · Prot: {receipt.fiscalDoc.protocol}
                  </p>
                )}
                {receipt.fiscalWarning && (
                  <p className="mt-1 text-[10px] text-amber-800">
                    Aviso fiscal: {receipt.fiscalWarning}
                  </p>
                )}
              </div>
            </div>

            <div className="mt-4 flex items-center justify-end gap-2 border-t border-gray-200 pt-3">
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#4B5D28] cursor-pointer"
              >
                <Printer className="h-3.5 w-3.5" />
                Imprimir 58/80mm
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
