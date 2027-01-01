import { useEffect, useMemo, useRef, useState } from 'react';
import { HERO_IMAGE_ASSET, PRODUCT_IMAGE_ASSETS, resolveProductImage } from '../lib/imageAssets.ts';
import { OptimizedImage } from './OptimizedImage.tsx';
import {
  ArrowLeft,
  CalendarClock,
  CheckCircle2,
  Copy,
  CreditCard,
  ExternalLink,
  LogIn,
  MapPin,
  Minus,
  Package,
  PauseCircle,
  PawPrint,
  PlayCircle,
  Plus,
  Presentation,
  QrCode,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShoppingBag,
  Store,
  Trash2,
  Truck,
  User,
  X,
  XCircle,
} from 'lucide-react';
import {
  createOrderViaServer,
  updateMyStoreSubscription,
  updateOrderStatusViaServer,
} from '../lib/apiClient.ts';
import { useDynamicCheckout } from '../hooks/useDynamicCheckout.ts';
import { DynamicCheckoutModal } from './DynamicCheckoutModal.tsx';
import { PAYMENT_METHOD_LABELS } from '../lib/paymentProvidersCatalog.ts';
import { isValidCpfOrCnpj } from '../lib/fiscalIdentifiers.ts';
import { maskEmail } from '../lib/masking.ts';
import { currentCheckoutKey, renewCheckoutKey } from '../lib/checkoutKey.ts';
import { orderTotals, resolveOnlineDiscountPercent, resolveStoreDiscounts, reviewCart } from '../lib/orderDomain.ts';
import {
  clearGuestCartSnapshots,
  loadGuestCartSnapshots,
  saveGuestCartSnapshots,
} from '../lib/storeLink.ts';
import { AddressFields, EMPTY_ADDRESS, formatAddress } from './AddressFields.tsx';
import { BrandLogo } from './BrandLogo.tsx';
import { LIST_STEP, ShowMore } from './ShowMore.tsx';
import { needsRecipe } from '../lib/controlledSale.ts';
import { AppOperationalError, classifyError } from '../lib/errorHandling.ts';
import {
  addDaysIsoDate,
  formatBRL,
  formatDateBR,
  formatDateTimeBR,
  formatKg,
  lineTotalBrl,
  makeSafeId,
  textFilter,
  todayIsoDate,
} from '../lib/utils.ts';
import {
  DEMO_STORE_ID,
  ORDER_STATUS_LABELS,
  type CatalogCategory,
  type CustomerAnimal,
  type DeliveryFiscalAddress,
  type OrderLineItem,
  type PaymentMethodKey,
  type Product,
  type ProductVariant,
  type RecurringSubscription,
  type StoreOrder,
} from '../types/domain.ts';

export type CustomerSection = 'catalog' | 'orders' | 'subscriptions' | 'account';

interface CartItem {
  variant: ProductVariant;
  product: Product;
  qty: number;
}

const DEMO_ADDRESS: DeliveryFiscalAddress = {
  logradouro: 'Av. Professor João Fiúsa',
  numero: '840',
  bairro: 'Alto da Boa Vista',
  codigoMunicipio: '3543402',
  cidade: 'Ribeirão Preto',
  uf: 'SP',
  cep: '14025-310',
};

interface CustomerStorefrontViewProps {
  storeId: string;
  storeTitle: string;
  cityUf: string;
  storePhone?: string;
  categories: CatalogCategory[];
  products: Product[];
  variants: ProductVariant[];
  orders: StoreOrder[];
  subscriptions: RecurringSubscription[];
  /** Se os pedidos e as recorrentes do cliente já chegaram. */
  ownRecordsStatus?: 'loading' | 'ready' | 'failed';
  demoAnimals: CustomerAnimal[];
  actorUid: string;
  actorName: string;
  actorEmail: string;
  isPresenter: boolean;
  publicDemo?: boolean;
  livePublicStore?: boolean;
  requireAuthOnCheckout?: boolean;
  persistGuestCart?: boolean;
  authLoading?: boolean;
  onRequestAuthForCheckout?: () => Promise<boolean>;
  resettingDemo: boolean;
  onRefresh: () => Promise<void>;
  onResetDemo?: () => Promise<void>;
  onSwitchToMerchant?: () => Promise<void>;
  onExit: () => Promise<void> | void;
}

export const CustomerStorefrontView: React.FC<CustomerStorefrontViewProps> = ({
  storeId,
  storeTitle,
  cityUf,
  storePhone = '',
  categories,
  products,
  variants,
  orders,
  subscriptions,
  ownRecordsStatus = 'ready',
  demoAnimals,
  actorUid,
  actorName,
  actorEmail,
  isPresenter,
  publicDemo = false,
  livePublicStore = false,
  requireAuthOnCheckout = false,
  persistGuestCart = false,
  authLoading = false,
  onRequestAuthForCheckout,
  resettingDemo,
  onRefresh,
  onResetDemo,
  onSwitchToMerchant,
  onExit,
}) => {
  const [section, setSection] = useState<CustomerSection>('catalog');
  const [searchTerm, setSearchTerm] = useState('');
  const [shownCount, setShownCount] = useState(LIST_STEP);
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('ALL');
  const [selectedSpecies, setSelectedSpecies] = useState<string>('ALL');

  const [selectedVariantByProduct, setSelectedVariantByProduct] = useState<
    Record<string, string>
  >({});
  const [qtyByProduct, setQtyByProduct] = useState<Record<string, number>>({});

  const [chosenItems, setCart] = useState<CartItem[]>([]);
  const { cart, changes: cartChanges } = useMemo(() => reviewCart(chosenItems, products, variants), [chosenItems, products, variants]);
  const [cartOpen, setCartOpen] = useState(false);
  const [fulfillmentType, setFulfillmentType] = useState<'entrega' | 'retirada'>('entrega');
  const [address, setAddress] = useState(() => (livePublicStore ? EMPTY_ADDRESS : DEMO_ADDRESS));
  const [addressComplement, setAddressComplement] = useState('');
  const [customerPhone, setCustomerPhone] = useState(() =>
    livePublicStore ? '' : '(16) 99182-4410',
  );
  const restoredCartStoreRef = useRef<string | null>(null);
  const [paymentMethod, setPaymentMethod] = useState<'pix' | 'cartao' | 'dinheiro' | 'debito' | 'boleto'>('pix');
  const dynamicCheckout = useDynamicCheckout(storeId);
  const {
    options: checkoutOptions,
    optionsFailed: checkoutOptionsFailed,
    reloadOptions: reloadCheckoutOptions,
    selectedMethod: dynamicMethod,
    setSelectedMethod: setDynamicMethod,
    installments: dynamicInstallments,
    setInstallments: setDynamicInstallments,
    activeIntent: dynamicIntent,
    creatingIntent: dynamicBusy,
    pollingStatus: dynamicPolling,
    checkoutError: dynamicError,
    createIntent: createDynamicIntent,
    simulateSandboxPaid: simulateDynamicPaid,
    closeIntent: closeDynamicIntent,
  } = dynamicCheckout;

  // Mantém paymentMethod legado sincronizado com o método dinâmico da agência da loja
  useEffect(() => {
    if (dynamicMethod === 'pix') setPaymentMethod('pix');
    else if (dynamicMethod === 'pay_on_delivery') setPaymentMethod('dinheiro');
    else if (dynamicMethod === 'debit_card') setPaymentMethod('debito');
    else if (dynamicMethod === 'boleto') setPaymentMethod('boleto');
    else setPaymentMethod('cartao');
  }, [dynamicMethod]);
  const [makeRecurring, setMakeRecurring] = useState(false);
  const [recurringDays, setRecurringDays] = useState(30);

  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [consultationProduct, setConsultationProduct] = useState<Product | null>(null);
  const [trackedOrderId, setTrackedOrderId] = useState<string | null>(null);
  const [localDemoOrders, setLocalDemoOrders] = useState<StoreOrder[]>([]);
  const displayedOrders = useMemo(
    () => (publicDemo ? [...localDemoOrders, ...orders] : orders),
    [localDemoOrders, orders, publicDemo],
  );
  const [localSubOverrides, setLocalSubOverrides] = useState<
    Record<string, Partial<RecurringSubscription>>
  >({});
  const [payerDocument, setPayerDocument] = useState('');
  const [isDocumentChecked, setIsDocumentChecked] = useState(false);
  const documentRef = useRef<HTMLInputElement>(null);
  const [copiedOrderPixId, setCopiedOrderPixId] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const pathname = window.location.pathname.toLowerCase();
    const pathStatus = pathname.endsWith('/pagamento/sucesso')
      ? 'approved'
      : pathname.endsWith('/pagamento/pendente')
        ? 'pending'
        : pathname.endsWith('/pagamento/falha')
          ? 'failure'
          : '';
    const mpStatus =
      pathStatus ||
      params.get('mp_status') ||
      params.get('collection_status') ||
      params.get('status');
    const extRef = params.get('external_reference') || '';
    const extOrderId = extRef.includes('--')
      ? extRef.split('--').pop() || ''
      : extRef.includes('::')
        ? extRef.split('::').pop() || ''
        : '';
    const returnedOrderId = params.get('pedido') || params.get('order_id') || extOrderId;
    if (mpStatus || returnedOrderId) {
      setSection('orders');
      if (returnedOrderId) setTrackedOrderId(returnedOrderId);
      setFeedback(
        !mpStatus
          ? 'Você voltou do pagamento. Assim que ele for confirmado, o pedido avança sozinho. Se você não pagou, gere a cobrança de novo em Meus Pedidos.'
          : mpStatus === 'approved'
            ? 'Pagamento enviado! Assim que a agência confirmar, o pedido avança automaticamente.'
            : mpStatus === 'pending' || mpStatus === 'in_process'
              ? 'Pagamento em processamento. Assim que compensar, o pedido avançará automaticamente.'
              : 'Pagamento não concluído. Você pode tentar novamente abaixo.',
      );
      const storeParam = params.get('loja') || params.get('store');
      const cleanUrl = storeParam
        ? `/?loja=${encodeURIComponent(storeParam)}`
        : '/';
      window.history.replaceState(window.history.state, '', cleanUrl);
    }
  }, []);

  useEffect(() => {
    if (!persistGuestCart || !storeId) return;
    if (restoredCartStoreRef.current === storeId) return;
    if (products.length === 0 || variants.length === 0) return;

    const saved = loadGuestCartSnapshots(storeId);
    if (saved.length > 0) {
      const rebuilt: CartItem[] = [];
      for (const snap of saved) {
        const product = products.find((p) => p.id === snap.productId && p.active);
        const variant = variants.find(
          (v) => v.id === snap.variantId && v.productId === snap.productId && v.active,
        );
        if (product && variant && variant.stockQty > 0) {
          rebuilt.push({
            product,
            variant,
            qty: Math.min(snap.qty, Math.max(variant.isBulk ? 0.5 : 1, variant.stockQty)),
          });
        }
      }
      if (rebuilt.length > 0) {
        setCart(rebuilt);
      }
    }
    restoredCartStoreRef.current = storeId;
  }, [persistGuestCart, storeId, products, variants]);

  useEffect(() => {
    if (!persistGuestCart || !storeId) return;
    if (restoredCartStoreRef.current !== storeId) return;
    saveGuestCartSnapshots(
      storeId,
      cart.map((item) => ({
        variantId: item.variant.id,
        productId: item.product.id,
        qty: item.qty,
      })),
    );
  }, [persistGuestCart, storeId, cart]);

  const activeCategories = useMemo(
    () => categories.filter((c) => c.active).sort((a, b) => a.sortOrder - b.sortOrder),
    [categories],
  );

  const speciesOptions = useMemo(() => {
    const set = new Set<string>();
    for (const p of products) {
      if (p.active && p.subdivision) set.add(p.subdivision);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [products]);

  const filteredProducts = useMemo(() => {
    const matches = textFilter(searchTerm);
    return products.filter((p) => {
      if (!p.active) return false;
      if (selectedCategoryId !== 'ALL' && p.categoryId !== selectedCategoryId) {
        return false;
      }
      if (selectedSpecies !== 'ALL' && p.subdivision !== selectedSpecies) {
        return false;
      }
      return matches(p.name, p.brand, p.subdivision, p.categoryName);
    });
  }, [products, searchTerm, selectedCategoryId, selectedSpecies]);

  const getProductVariants = (productId: string) =>
    variants.filter((v) => v.productId === productId && v.active);

  const getActiveVariant = (productId: string): ProductVariant | undefined => {
    const list = getProductVariants(productId);
    const chosenId = selectedVariantByProduct[productId];
    return list.find((v) => v.id === chosenId) || list[0];
  };

  const getSelectedQty = (productId: string, variant?: ProductVariant) => {
    const raw = qtyByProduct[productId];
    if (typeof raw === 'number' && raw > 0) return raw;
    return variant?.isBulk ? 1 : 1;
  };

  const addToCart = (product: Product, variant: ProductVariant, qty: number) => {
    const safeQty = Math.max(variant.isBulk ? 0.5 : 1, qty);
    setCart((prev) => {
      const idx = prev.findIndex((i) => i.variant.id === variant.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = { ...next[idx], qty: Number((next[idx].qty + safeQty).toFixed(2)) };
        return next;
      }
      return [...prev, { product, variant, qty: safeQty }];
    });
    setFeedback(`"${product.name} (${variant.label})" adicionado à sacola.`);
  };

  const updateCartQty = (variantId: string, delta: number) => {
    setCart((prev) =>
      prev
        .map((item) => {
          if (item.variant.id !== variantId) return item;
          const nextQty = Number((item.qty + delta).toFixed(2));
          return nextQty <= 0 ? null : { ...item, qty: nextQty };
        })
        .filter((x): x is CartItem => x !== null),
    );
  };

  const cartCount = cart.length;
  const onlineDiscountPercent = resolveOnlineDiscountPercent({
    isPix: paymentMethod === 'pix',
    isRecurring: makeRecurring,
    storePixDiscountPercent: checkoutOptions?.pixDiscountPercent,
    storeRecurringDiscountPercent: checkoutOptions?.recurringDiscountPercent,
  });
  const { recurringDiscountPercent } = resolveStoreDiscounts(checkoutOptions);
  const recurringPercentLabel = `${String(recurringDiscountPercent).replace('.', ',')}%`;
  const { subtotalBrl: cartSubtotal, discountBrl: pixOrRecurringDiscount, totalBrl: cartTotal } = orderTotals(
    cart.map((item) => ({ qty: item.qty, unitPrice: item.variant.salePrice })),
    onlineDiscountPercent,
  );

  const checkoutReady = publicDemo || Boolean(checkoutOptions);
  const checkoutUnavailableText = checkoutOptionsFailed
    ? 'Não foi possível carregar as formas de pagamento desta loja. Tente de novo em instantes.'
    : 'Carregando as formas de pagamento...';
  // Documento digitado para outro meio de pagamento e ainda incompleto não vai junto com a cobrança.
  const validPayerDocument = isValidCpfOrCnpj(payerDocument) ? payerDocument : undefined;

  const deliveryAddress = address.logradouro ? formatAddress(address, addressComplement) : '';
  /** Nota automática na entrega: a SEFAZ exige o CPF ou CNPJ de quem recebe. */
  const needsDeliveryDocument = !publicDemo && fulfillmentType === 'entrega' && Boolean(checkoutOptions?.requiresDeliveryDocument);

  const needsPayerDocument = (method: PaymentMethodKey) =>
    !publicDemo && Boolean(checkoutOptions?.methodsRequiringDocument?.includes(method));
  const documentProblem = validPayerDocument
    ? ''
    : needsPayerDocument(dynamicMethod)
      ? 'Informe um CPF ou CNPJ válido para gerar a cobrança.'
      : needsDeliveryDocument
        ? 'Informe um CPF ou CNPJ válido: ele vai na nota fiscal da entrega.'
        : '';

  const documentLabel = needsPayerDocument(dynamicMethod)
    ? 'CPF ou CNPJ de quem paga'
    : needsDeliveryDocument
      ? 'CPF ou CNPJ para a nota fiscal'
      : 'CPF ou CNPJ para a nota fiscal (opcional)';

  const handleTriggerCheckoutAuth = async () => {
    if (!onRequestAuthForCheckout) return;
    setErrorBanner(null);
    setFeedback(null);
    const ok = await onRequestAuthForCheckout();
    if (ok) {
      setFeedback(
        'Conta Google conectada! Sua sacola foi mantida — confira os dados de entrega e confirme o pedido.',
      );
    } else {
      setErrorBanner(
        'Não foi possível concluir o login com Google agora. Sua sacola continua salva.',
      );
    }
  };

  const handlePlaceOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (cart.length === 0) return;

    if (requireAuthOnCheckout) {
      await handleTriggerCheckoutAuth();
      return;
    }

    if (!checkoutReady) {
      setErrorBanner(checkoutUnavailableText);
      return;
    }
    if (!publicDemo && checkoutOptions?.enabledMethods.length === 0) {
      setErrorBanner('Esta loja ainda não configurou uma forma de pagamento. Fale com o lojista para concluir a compra.');
      return;
    }
    if (documentProblem) {
      setErrorBanner(null);
      setIsDocumentChecked(true);
      documentRef.current?.focus();
      return;
    }

    setSaving(true);
    setFeedback(null);
    setErrorBanner(null);

    if (publicDemo) {
      const orderNum = `DEMO-${Math.floor(1000 + Math.random() * 9000)}`;
      const lineItems: OrderLineItem[] = cart.map((item) => ({
        variantId: item.variant.id,
        productId: item.product.id,
        productName: item.product.name,
        label: item.variant.label,
        qty: item.qty,
        unitPrice: item.variant.salePrice,
        isBulk: item.variant.isBulk,
      }));
      const demoOrder: StoreOrder = {
        id: makeSafeId('demo_ord'),
        orderNumber: orderNum,
        customerUid: actorUid,
        customerName: actorName,
        customerPhone: customerPhone.trim() || '(16) 99182-4410',
        fulfillmentType,
        deliveryAddress: fulfillmentType === 'retirada' ? '' : deliveryAddress,
        paymentMethod,
        paymentStatus: 'pending',
        status: 'aguardando_pagamento',
        itemsSummary: lineItems
          .map((l) => `${l.isBulk ? formatKg(l.qty) : `${l.qty}x`} ${l.label} ${l.productName}`)
          .join(', '),
        itemsPayload: JSON.stringify(lineItems),
        itemCount: lineItems.length,
        subtotalBrl: cartSubtotal,
        discountBrl: pixOrRecurringDiscount,
        totalBrl: cartTotal,
        isRecurring: makeRecurring,
        frequencyDays: makeRecurring ? recurringDays : 0,
        isDemoShowcase: true,
        orderDate: todayIsoDate(),
      };
      setLocalDemoOrders((prev) => [demoOrder, ...prev]);
      setCart([]);
      setCartOpen(false);
      setTrackedOrderId(demoOrder.id);
      setSection('orders');
      setFeedback(
        `Pedido demonstrativo ${orderNum} simulado localmente (${formatBRL(cartTotal)}). Crie uma conta para registrar pedidos reais.`,
      );
      setSaving(false);
      return;
    }

    try {
      const result = await createOrderViaServer({
        storeId,
        items: cart.map((item) => ({
          variantId: item.variant.id,
          qty: item.qty,
        })),
        fulfillmentType,
        deliveryAddress: fulfillmentType === 'retirada' ? '' : deliveryAddress,
        deliveryFiscalAddress: fulfillmentType === 'retirada' ? undefined : address,
        customerDocument: validPayerDocument,
        customerPhone: customerPhone.trim(),
        paymentMethod,
        isRecurring: makeRecurring,
        frequencyDays: makeRecurring ? recurringDays : 0,
        idempotencyKey: currentCheckoutKey(storeId),
        expectedTotalBrl: cartTotal,
      });

      if (result.idempotentReplay && result.order.status === 'cancelado') {
        renewCheckoutKey(storeId);
        setErrorBanner(`O pedido ${result.order.orderNumber} desta sacola foi cancelado. Para fazer um novo, confirme de novo.`);
        await onRefresh();
        return;
      }

      let paySuffix = '';
      try {
        const intent = await createDynamicIntent(
          {
            orderId: result.order.id,
            method: dynamicMethod,
            installments: dynamicInstallments,
            payerName: actorName,
            payerDocument: validPayerDocument,
          },
          () => {
            void onRefresh();
          },
        );
        paySuffix =
          intent.method === 'pay_on_delivery'
            ? ' Pagamento na entrega/retirada confirmado.'
            : ` Cobrança gerada via ${intent.providerName}.`;
      } catch (payErr) {
        const payMsg =
          payErr instanceof Error && payErr.message
            ? payErr.message
            : classifyError(payErr).userMessage;
        setErrorBanner(payMsg);
        paySuffix = ' Não foi possível iniciar o pagamento automaticamente — tente novamente em Meus Pedidos.';
      }

      renewCheckoutKey(storeId);
      if (persistGuestCart) clearGuestCartSnapshots(storeId);
      setCart([]);
      setCartOpen(false);
      setTrackedOrderId(result.order.id);
      setSection('orders');
      setFeedback(
        result.idempotentReplay
          ? `Pedido ${result.order.orderNumber} recuperado sem duplicidade (${formatBRL(result.order.totalBrl)}).${paySuffix}`
          : `Pedido ${result.order.orderNumber} registrado com sucesso (${formatBRL(result.order.totalBrl)}).${paySuffix}`,
      );
      await onRefresh();
    } catch (err) {
      const classified = classifyError(err);
      setErrorBanner(
        err instanceof Error && err.message && classified.category === 'validation'
          ? err.message
          : classified.userMessage,
      );
      const code = err instanceof AppOperationalError ? err.code : undefined;
      if (code === 'ORDER_ALREADY_PLACED') {
        renewCheckoutKey(storeId);
        setCartOpen(false);
        setTrackedOrderId(null);
        setSection('orders');
      }
      if (code === 'ORDER_ALREADY_PLACED' || code === 'TOTAL_CHANGED' || code === 'INSUFFICIENT_STOCK') {
        await Promise.all([onRefresh(), reloadCheckoutOptions()]).catch(() => undefined);
      }
    } finally {
      setSaving(false);
    }
  };

  const resolveOrderMethodKey = (ord: StoreOrder): PaymentMethodKey | null => {
    const wanted: PaymentMethodKey =
      ord.paymentMethod === 'cartao'
        ? 'credit_card'
        : ord.paymentMethod === 'debito'
          ? 'debit_card'
          : ord.paymentMethod === 'boleto'
            ? 'boleto'
            : 'pix';
    const available = (checkoutOptions?.enabledMethods || []).filter((m) => m !== 'pay_on_delivery');
    return available.includes(wanted) ? wanted : available[0] || null;
  };

  const handleGenerateOrderPayment = async (ord: StoreOrder) => {
    if (publicDemo) {
      setFeedback(
        `Simulação demonstrativa para o pedido ${ord.orderNumber}. Crie uma conta para pagamentos reais.`,
      );
      return;
    }
    const method = resolveOrderMethodKey(ord);
    setFeedback(null);
    if (!checkoutReady) {
      setErrorBanner(checkoutUnavailableText);
      if (checkoutOptionsFailed) void reloadCheckoutOptions();
      return;
    }
    if (!method) {
      setErrorBanner('Esta loja não está recebendo pagamentos on-line no momento. Fale com o lojista.');
      return;
    }
    if (needsPayerDocument(method) && !isValidCpfOrCnpj(payerDocument)) {
      setErrorBanner('Informe um CPF ou CNPJ válido para gerar a cobrança.');
      return;
    }
    setSaving(true);
    setErrorBanner(null);
    try {
      const intent = await createDynamicIntent(
        {
          orderId: ord.id,
          method,
          installments: dynamicInstallments,
          payerName: actorName,
          payerDocument: validPayerDocument,
        },
        () => {
          void onRefresh();
        },
      );
      setFeedback(`Cobrança pronta via ${intent.providerName} para o pedido ${ord.orderNumber}.`);
      await onRefresh();
    } catch (err) {
      setErrorBanner(
        err instanceof Error && err.message
          ? err.message
          : classifyError(err).userMessage,
      );
    } finally {
      setSaving(false);
    }
  };

  const handleSimulateOrderPaid = async (ord: StoreOrder) => {
    if (publicDemo) {
      setLocalDemoOrders((prev) =>
        prev.map((o) =>
          o.id === ord.id ? { ...o, paymentStatus: 'paid', status: 'em_preparo' } : o,
        ),
      );
      setFeedback(`Pagamento simulado localmente para o pedido ${ord.orderNumber}!`);
      return;
    }
    const method = resolveOrderMethodKey(ord);
    if (!method) return;
    setSaving(true);
    setErrorBanner(null);
    setFeedback(null);
    try {
      const intent = await createDynamicIntent({ orderId: ord.id, method, payerName: actorName });
      const confirmed = await simulateDynamicPaid(() => {
        void onRefresh();
      }, intent);
      if (confirmed) {
        setFeedback(`Pagamento de teste confirmado via ${intent.providerName} para o pedido ${ord.orderNumber}!`);
        await onRefresh();
      }
    } catch (err) {
      setErrorBanner(err instanceof Error && err.message ? err.message : classifyError(err).userMessage);
    } finally {
      setSaving(false);
    }
  };

  const handleCopyOrderPix = async (orderId: string, code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedOrderPixId(orderId);
      setTimeout(() => setCopiedOrderPixId(null), 2200);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleCustomerCancelOrder = async (ord: StoreOrder) => {
    if (publicDemo) {
      setLocalDemoOrders((prev) =>
        prev.map((o) => (o.id === ord.id ? { ...o, status: 'cancelado' } : o)),
      );
      setFeedback(`Pedido demonstrativo ${ord.orderNumber} cancelado na simulação.`);
      return;
    }
    setSaving(true);
    setFeedback(null);
    setErrorBanner(null);
    try {
      await updateOrderStatusViaServer(ord.id, storeId, 'cancelado');
      setFeedback(
        `Pedido ${ord.orderNumber} cancelado.${ord.isRecurring ? ' A compra recorrente continua: se não quiser mais, cancele em Compra Recorrente.' : ''}`,
      );
      await onRefresh();
    } catch (err) {
      const classified = classifyError(err);
      setErrorBanner(classified.userMessage);
    } finally {
      setSaving(false);
    }
  };

  const handleRepeatOrder = (order: StoreOrder) => {
    try {
      const parsed = JSON.parse(order.itemsPayload || '[]') as OrderLineItem[];
      let addedCount = 0;
      for (const line of parsed) {
        const prod = products.find((p) => p.id === line.productId);
        const variant = variants.find((v) => v.id === line.variantId);
        if (prod && variant) {
          addToCart(prod, variant, line.qty);
          addedCount += 1;
        }
      }
      if (addedCount > 0) {
        setCartOpen(true);
      } else {
        setFeedback('Itens deste pedido não estão ativos no catálogo atual.');
      }
    } catch {
      setFeedback('Não foi possível repetir os itens deste pedido.');
    }
  };

  const mergedSubscriptions = useMemo(
    () =>
      subscriptions.map((sub) => ({
        ...sub,
        ...(localSubOverrides[sub.id] || {}),
      })),
    [subscriptions, localSubOverrides],
  );

  const handleUpdateSubscription = async (
    sub: RecurringSubscription,
    updates: Partial<Pick<RecurringSubscription, 'status' | 'frequencyDays' | 'nextDeliveryDate'>>,
  ) => {
    const canSave = livePublicStore || (!publicDemo && (isPresenter || sub.customerUid === actorUid));
    if (!canSave) {
      setLocalSubOverrides((prev) => ({
        ...prev,
        [sub.id]: { ...prev[sub.id], ...updates },
      }));
      setFeedback('Assinatura atualizada na visualização de demonstração.');
      return;
    }

    const nextStatus = updates.status ?? sub.status;
    if (!['ativa', 'pausada', 'cancelada'].includes(nextStatus)) {
      setErrorBanner('Status de assinatura inválido.');
      return;
    }
    const nextFrequency = Number(updates.frequencyDays ?? sub.frequencyDays);
    if (!Number.isFinite(nextFrequency) || nextFrequency < 7 || nextFrequency > 180) {
      setErrorBanner('Frequência da assinatura deve ficar entre 7 e 180 dias.');
      return;
    }
    const nextDate = String(updates.nextDeliveryDate ?? sub.nextDeliveryDate ?? '').trim();
    if (nextDate && !/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
      setErrorBanner('Data da próxima compra inválida (use AAAA-MM-DD).');
      return;
    }

    setSaving(true);
    setErrorBanner(null);
    try {
      if (livePublicStore) {
        await updateMyStoreSubscription(storeId, sub.id, updates);
      } else {
        const { saveSubscription } = await import('../lib/customerSubscription.ts');
        await saveSubscription(storeId, sub.id, {
          status: nextStatus,
          frequencyDays: Math.round(nextFrequency),
          nextDeliveryDate: nextDate,
        });
      }
      setFeedback(`Assinatura de "${sub.productName}" atualizada.`);
      await onRefresh();
    } catch (err) {
      setErrorBanner(classifyError(err).userMessage);
    } finally {
      setSaving(false);
    }
  };

  const primaryPet = demoAnimals[0] || {
    id: 'pet_thor',
    customerId: 'cust_mariana_silva',
    name: 'Thor',
    species: 'Cão',
    breed: 'Golden Retriever',
    size: 'grande',
    weightKg: 31,
    ageText: '3 anos',
    dailyFeedGrams: 420,
    lastVaccineName: 'V10 + Antirrábica',
    nextVaccineDate: addDaysIsoDate(todayIsoDate(), 18),
    lastDewormerName: 'Drontal Plus',
    nextDewormerDate: addDaysIsoDate(todayIsoDate(), 45),
    notes: 'Consome Ração CampoForte Adultos.',
  };

  const feedDaysRemaining =
    primaryPet.dailyFeedGrams > 0
      ? Math.round((15 * 1000) / primaryPet.dailyFeedGrams)
      : 35;

  return (
    <div className="min-h-screen bg-[#FAF6EC] flex flex-col">
      {/* Top Bar Contract: 3 zonas (Marca · 4 links de navegacao · 1 acao principal Sacola) */}
      <header className="sticky top-0 z-30 border-b border-[#DFD6BE] bg-[#FFFDF7] px-4 py-3.5 sm:px-8">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-8">
          <button
            type="button"
            onClick={() => setSection('catalog')}
            aria-label="CampoPet — Início da loja"
            className="shrink-0 cursor-pointer"
          >
            <BrandLogo size="md" />
          </button>

          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-[#4E5C2E]">
            {[
              { id: 'catalog', label: 'Loja' },
              { id: 'orders', label: 'Meus Pedidos' },
              { id: 'subscriptions', label: 'Compra Recorrente' },
              { id: 'account', label: 'Minha Área' },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id as CustomerSection)}
                className={`transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  section === item.id
                    ? 'text-[#2C3618] underline underline-offset-4'
                    : 'hover:text-[#2C3618]'
                }`}
              >
                {item.label}
              </button>
            ))}
          </nav>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setCartOpen(true)}
              className="inline-flex items-center gap-2 rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] transition-colors whitespace-nowrap shrink-0 cursor-pointer tabular-nums"
            >
              <ShoppingBag className="h-3.5 w-3.5" />
              Sacola ({cartCount})
            </button>
          </div>
        </div>

        {/* Navegacao mobile compacta */}
        <div className="mt-2.5 flex items-center gap-2 overflow-x-auto border-t border-[#DFD6BE] pt-2.5 md:hidden">
          {[
            { id: 'catalog', label: 'Loja' },
            { id: 'orders', label: 'Pedidos' },
            { id: 'subscriptions', label: 'Recorrente' },
            { id: 'account', label: 'Minha Área' },
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setSection(item.id as CustomerSection)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                section === item.id
                  ? 'bg-[#3D4C20] text-[#FFFDF7]'
                  : 'bg-[#F1EBDB] text-[#2C3618]'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </header>

      <main className="mx-auto w-full max-w-7xl flex-1 space-y-8 px-4 py-6 sm:px-8">
        {/* Barra contextual: Loja pública do lojista OU Cliente Demonstração */}
        {livePublicStore ? (
          <div className="flex flex-col gap-3 rounded-xl border border-[#3D4C20]/25 bg-[#FFFDF7] px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-2.5 min-w-0">
              <Store className="mt-0.5 h-4 w-4 shrink-0 text-[#3D4C20]" />
              <div className="min-w-0">
                <p className="truncate text-sm font-bold text-[#2C3618]">
                  {storeTitle}
                </p>
                <p className="text-xs text-[#4E5C2E]">
                  {[cityUf, storePhone].filter(Boolean).join(' · ') || 'Catálogo on-line oficial do lojista'}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {requireAuthOnCheckout && onRequestAuthForCheckout ? (
                <button
                  type="button"
                  disabled={authLoading}
                  onClick={() => void handleTriggerCheckoutAuth()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3 py-1.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 cursor-pointer whitespace-nowrap"
                >
                  <LogIn className="h-3.5 w-3.5" />
                  {authLoading ? 'Conectando...' : 'Entrar / Criar conta Google'}
                </button>
              ) : actorEmail ? (
                <span className="text-xs font-medium text-[#3D4C20] truncate max-w-[220px]">
                  {actorEmail}
                </span>
              ) : null}
              <button
                type="button"
                onClick={() => onExit()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-1.5 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer whitespace-nowrap"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                Ir para CampoPet
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3 rounded-xl border border-[#556B2F]/35 bg-[#EBF0DB] px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-2.5">
              <Presentation className="mt-0.5 h-4 w-4 shrink-0 text-[#3D4C20]" />
              <div>
                <p className="text-xs font-bold text-[#3D4C20]">
                  Cliente Demonstração · Loja On-line ({storeTitle})
                </p>
                <p className="text-xs text-[#2C3618]">
                  Navegue como cliente final: compre por embalagem ou a granel (kg), acompanhe pedidos, gerencie a compra recorrente e consulte a carteira do pet ({cityUf}).
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {isPresenter && onSwitchToMerchant && (
                <button
                  type="button"
                  onClick={() => onSwitchToMerchant()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#3D4C20]/30 bg-[#FFFDF7] px-3 py-1.5 text-xs font-medium text-[#3D4C20] hover:bg-[#FAF6EC] cursor-pointer whitespace-nowrap"
                >
                  <Package className="h-3.5 w-3.5" />
                  Ver Painel do Lojista
                </button>
              )}
              {isPresenter && onResetDemo && (
                <button
                  type="button"
                  disabled={resettingDemo}
                  onClick={() => onResetDemo()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#964427]/30 bg-[#FFFDF7] px-3 py-1.5 text-xs font-medium text-[#964427] hover:bg-[#FAF6EC] disabled:opacity-60 cursor-pointer whitespace-nowrap"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  {resettingDemo ? 'Restaurando...' : 'Restaurar dados demo'}
                </button>
              )}
              <button
                type="button"
                onClick={() => onExit()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3 py-1.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer whitespace-nowrap"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                {isPresenter ? 'Voltar ao Administrador Geral' : 'Sair da demonstração'}
              </button>
            </div>
          </div>
        )}

        {feedback && (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-[#556B2F]/30 bg-[#FFFDF7] px-4 py-3 text-sm text-[#3D4C20]">
            <span className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              {feedback}
            </span>
            <button
              type="button"
              onClick={() => setFeedback(null)}
              className="text-xs font-medium text-[#4E5C2E] hover:text-[#2C3618] cursor-pointer"
            >
              Fechar
            </button>
          </div>
        )}

        {errorBanner && !cartOpen && (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-[#964427]/35 bg-[#F8E9DF] px-4 py-3 text-sm text-[#964427]">
            <span className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              {errorBanner}
            </span>
            <button
              type="button"
              onClick={() => setErrorBanner(null)}
              className="text-xs font-medium text-[#964427] cursor-pointer"
            >
              Fechar
            </button>
          </div>
        )}

        {consultationProduct && (
          <div className="flex flex-col gap-3 rounded-xl border border-[#B55835]/35 bg-[#F8E9DF] p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-2.5 text-xs text-[#2C3618]">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[#964427]" />
              <div>
                <p className="font-bold text-[#964427]">
                  Retenção presencial obrigatória · {consultationProduct.name}
                </p>
                <p className="mt-0.5 text-[#4E5C2E]">
                  Item veterinário sob controle especial (Portaria SDA/MAPA nº 837/2025). A venda on-line é bloqueada automaticamente; apresente a receita original ou SIPEAGRO no balcão em {cityUf}.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setConsultationProduct(null)}
              className="self-start rounded-lg border border-[#B55835]/30 bg-[#FFFDF7] px-3 py-1.5 text-xs font-medium text-[#964427] cursor-pointer whitespace-nowrap"
            >
              Entendi
            </button>
          </div>
        )}

        {/* SECAO 1: LOJA ONLINE / CATALOGO */}
        {section === 'catalog' && (
          <div className="space-y-8">
            {/* Hero 2 colunas */}
            <section className="grid grid-cols-1 items-stretch gap-6 rounded-2xl border border-[#DFD6BE] bg-[#FFFDF7] p-6 lg:grid-cols-12 lg:p-8">
              <div className="flex flex-col justify-center lg:col-span-7">
                <p className="text-xs font-medium text-[#556B2F]">
                  {storeTitle} · {cityUf}
                </p>
                <h1 className="mt-2 max-w-xl text-3xl font-bold leading-tight text-[#2C3618] sm:text-4xl">
                  Tudo para seu pet, jardim e criação.
                </h1>
                <p className="mt-3 max-w-xl text-sm leading-relaxed text-[#4E5C2E] sm:text-base">
                  Compre rações em saco fechado ou fracionado por quilo (a granel), acompanhe a validade dos medicamentos veterinários e peça a compra recorrente{recurringDiscountPercent > 0 ? ` com ${recurringPercentLabel} de desconto` : ''}.
                </p>
                <div className="mt-6 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={() => {
                      const el = document.getElementById('catalogo-vitrine');
                      el?.scrollIntoView({ behavior: 'smooth' });
                    }}
                    className="rounded-lg bg-[#3D4C20] px-5 py-2.5 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] transition-colors cursor-pointer whitespace-nowrap"
                  >
                    Explorar catálogo
                  </button>
                  <button
                    type="button"
                    onClick={() => setSection('subscriptions')}
                    className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-4 py-2.5 text-sm font-medium text-[#2C3618] hover:bg-[#F1EBDB] transition-colors cursor-pointer whitespace-nowrap"
                  >
                    {livePublicStore && demoAnimals.length === 0
                      ? `Compra recorrente${recurringDiscountPercent > 0 ? ` (${recurringPercentLabel} off)` : ''}`
                      : `Ver assinatura de ${primaryPet.name}`}
                  </button>
                </div>
              </div>

              <div className="lg:col-span-5">
                <div className="h-56 overflow-hidden rounded-xl border border-[#DFD6BE] bg-[#F1EBDB] lg:h-full lg:min-h-[260px]">
                  <OptimizedImage
                    src={HERO_IMAGE_ASSET.src}
                    fallbackSrc={HERO_IMAGE_ASSET.fallbackSrc}
                    webpSrcSet={HERO_IMAGE_ASSET.webpSrcSet}
                    sizes="(max-width: 1023px) 100vw, 42vw"
                    alt="Loja CampoPet com rações, acessórios e plantas"
                    width={HERO_IMAGE_ASSET.width}
                    height={HERO_IMAGE_ASSET.height}
                    loading="eager"
                    fetchPriority="high"
                    wrapperClassName="block h-full w-full bg-[#F1EBDB]"
                    className="h-full w-full object-cover"
                  />
                </div>
              </div>
            </section>

            {/* Filtros e busca */}
            <section id="catalogo-vitrine" className="space-y-4">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                <div className="relative flex-1 max-w-md">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#687745]" />
                  <input
                    type="text"
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    placeholder="Buscar ração, medicamento, marca ou espécie..."
                    className="w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] py-2.5 pl-9 pr-3 text-sm text-[#2C3618] placeholder:text-[#687745] focus:border-[#3D4C20] focus:outline-none"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={selectedSpecies}
                    onChange={(e) => setSelectedSpecies(e.target.value)}
                    aria-label="Filtrar por espécie ou destino"
                    className="rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-xs font-medium text-[#2C3618]"
                  >
                    <option value="ALL">Todas as espécies</option>
                    {speciesOptions.map((sp) => (
                      <option key={sp} value={sp}>
                        {sp}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Categorias editaveis da loja */}
              <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-1.5">
                <button
                  type="button"
                  onClick={() => setSelectedCategoryId('ALL')}
                  className={`rounded-lg px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    selectedCategoryId === 'ALL'
                      ? 'bg-[#3D4C20] text-[#FFFDF7]'
                      : 'text-[#4E5C2E] hover:bg-[#F1EBDB] hover:text-[#2C3618]'
                  }`}
                >
                  Todas
                </button>
                {activeCategories.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setSelectedCategoryId(cat.id)}
                    className={`rounded-lg px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      selectedCategoryId === cat.id
                        ? 'bg-[#3D4C20] text-[#FFFDF7]'
                        : 'text-[#4E5C2E] hover:bg-[#F1EBDB] hover:text-[#2C3618]'
                    }`}
                  >
                    {cat.name}
                  </button>
                ))}
              </div>

              {/* Grid 3 colunas de produtos */}
              {filteredProducts.length === 0 ? (
                <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-10 text-center text-sm text-[#4E5C2E]">
                  Nenhum produto encontrado com esses filtros.
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
                  {filteredProducts.slice(0, shownCount).map((product, idx) => {
                    const pVariants = getProductVariants(product.id);
                    const activeVariant = getActiveVariant(product.id);
                    const isRestricted = needsRecipe(product.restrictionType);
                    const step = activeVariant?.isBulk ? 0.5 : 1;
                    const chosenQty = getSelectedQty(product.id, activeVariant);
                    const photo = resolveProductImage(product.imageUrl, product);

                    return (
                      <article
                        key={product.id}
                        className="flex flex-col justify-between overflow-hidden rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] transition-transform duration-150 hover:-translate-y-0.5"
                      >
                        <div>
                          <div className="relative aspect-[4/3] w-full overflow-hidden bg-[#F1EBDB]">
                            <OptimizedImage
                              src={photo.src}
                              fallbackSrc={photo.fallbackSrc}
                              webpSrcSet={photo.webpSrcSet}
                              sizes={photo.sizes}
                              alt={product.name}
                              width={photo.width}
                              height={photo.height}
                              loading={idx < 2 ? 'eager' : 'lazy'}
                              fetchPriority={idx === 0 ? 'high' : 'auto'}
                              wrapperClassName="block h-full w-full bg-[#F1EBDB]"
                              className="h-full w-full object-cover"
                            />
                            {photo.key in PRODUCT_IMAGE_ASSETS && (
                              <span className="absolute bottom-2 right-2 rounded-md bg-[#FFFDF7]/90 px-2 py-0.5 text-[10px] font-medium text-[#4E5C2E]">
                                Imagem ilustrativa
                              </span>
                            )}
                          </div>

                          <div className="p-5">
                            <p className="text-xs text-[#4E5C2E]">
                              {[product.categoryName, product.subdivision, product.brand].filter(Boolean).join(' · ')}
                            </p>
                            <h2 className="mt-1.5 text-base font-semibold leading-snug text-[#2C3618]">
                              {product.name}
                            </h2>
                            <p className="mt-2 line-clamp-2 text-xs leading-relaxed text-[#4E5C2E]">
                              {product.description}
                            </p>
                          </div>
                        </div>

                        <div className="border-t border-[#DFD6BE] p-5 pt-4 space-y-3">
                          {pVariants.length > 0 && activeVariant ? (
                            <>
                              {pVariants.length > 1 ? (
                                <select
                                  value={activeVariant.id}
                                  onChange={(e) =>
                                    setSelectedVariantByProduct((prev) => ({
                                      ...prev,
                                      [product.id]: e.target.value,
                                    }))
                                  }
                                  aria-label={`Embalagem de ${product.name}`}
                                  className="w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs font-medium text-[#2C3618]"
                                >
                                  {pVariants.map((v) => (
                                    <option key={v.id} value={v.id}>
                                      {v.label} — {formatBRL(v.salePrice)}
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <p className="text-xs text-[#4E5C2E]">
                                  Apresentação: {activeVariant.label}
                                </p>
                              )}

                              <div className="flex items-baseline justify-between">
                                <span className="text-lg font-bold text-[#2C3618] tabular-nums">
                                  {formatBRL(activeVariant.salePrice)}
                                  {activeVariant.isBulk && (
                                    <span className="text-xs font-normal text-[#4E5C2E]">
                                      {' '}
                                      / kg
                                    </span>
                                  )}
                                </span>
                                <span
                                  className={`text-xs tabular-nums ${
                                    activeVariant.stockQty <= activeVariant.minStock
                                      ? 'text-[#964427]'
                                      : 'text-[#556B2F]'
                                  }`}
                                >
                                  {activeVariant.stockQty <= 0
                                    ? 'Sob consulta'
                                    : activeVariant.isBulk
                                      ? `${formatKg(activeVariant.stockQty)} disponíveis`
                                      : `${activeVariant.stockQty} un disponíveis`}
                                </span>
                              </div>

                              {isRestricted ? (
                                <div className="space-y-2">
                                  <p className="text-xs text-[#964427]">
                                    Venda presencial com retenção de receita
                                  </p>
                                  <button
                                    type="button"
                                    onClick={() => setConsultationProduct(product)}
                                    className="w-full rounded-lg border border-[#B55835]/35 bg-[#F8E9DF] py-2.5 text-xs font-semibold text-[#964427] hover:bg-[#F3DCCE] cursor-pointer"
                                  >
                                    Consultar na loja
                                  </button>
                                </div>
                              ) : (
                                <div className="flex items-center gap-2">
                                  <div className="flex items-center rounded-lg border border-[#DFD6BE] bg-[#FAF6EC]">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setQtyByProduct((prev) => ({
                                          ...prev,
                                          [product.id]: Math.max(
                                            step,
                                            Number((chosenQty - step).toFixed(2)),
                                          ),
                                        }))
                                      }
                                      aria-label="Diminuir quantidade"
                                      className="px-2.5 py-2 text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
                                    >
                                      <Minus className="h-3.5 w-3.5" />
                                    </button>
                                    <span className="min-w-[3.2rem] text-center text-xs font-semibold text-[#2C3618] tabular-nums">
                                      {activeVariant.isBulk
                                        ? `${chosenQty} kg`
                                        : `${chosenQty} un`}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setQtyByProduct((prev) => ({
                                          ...prev,
                                          [product.id]: Number((chosenQty + step).toFixed(2)),
                                        }))
                                      }
                                      aria-label="Aumentar quantidade"
                                      className="px-2.5 py-2 text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
                                    >
                                      <Plus className="h-3.5 w-3.5" />
                                    </button>
                                  </div>

                                  <button
                                    type="button"
                                    disabled={activeVariant.stockQty <= 0}
                                    onClick={() =>
                                      addToCart(product, activeVariant, chosenQty)
                                    }
                                    className="flex-1 rounded-lg bg-[#B55835] px-4 py-2.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#964427] disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap"
                                  >
                                    Adicionar
                                  </button>
                                </div>
                              )}
                            </>
                          ) : (
                            <p className="text-xs text-[#4E5C2E]">
                              Consulte disponibilidade no balcão.
                            </p>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}

              <ShowMore total={filteredProducts.length} shown={shownCount} onMore={setShownCount} />
            </section>
          </div>
        )}

        {/* SECAO 2: MEUS PEDIDOS */}
        {section === 'orders' && (
          <section className="space-y-5">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h1 className="text-2xl font-bold text-[#2C3618]">
                  Meus Pedidos
                </h1>
                <p className="mt-1 text-sm text-[#4E5C2E]">
                  Acompanhe entregas, retiradas no balcão e repita compras anteriores em um clique.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSection('catalog')}
                className="self-start rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-4 py-2 text-xs font-semibold text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer whitespace-nowrap"
              >
                Novo pedido na loja
              </button>
            </div>

            {livePublicStore && requireAuthOnCheckout ? (
              <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center space-y-3">
                <p className="text-sm font-semibold text-[#2C3618]">
                  Entre com sua conta Google para acompanhar seus pedidos nesta loja.
                </p>
                <p className="text-xs text-[#4E5C2E]">
                  Os itens adicionados à sua sacola permanecem salvos enquanto você faz login.
                </p>
                {onRequestAuthForCheckout && (
                  <button
                    type="button"
                    disabled={authLoading}
                    onClick={() => void handleTriggerCheckoutAuth()}
                    className="inline-flex items-center gap-2 rounded-lg bg-[#3D4C20] px-5 py-2.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 cursor-pointer"
                  >
                    <LogIn className="h-3.5 w-3.5" />
                    {authLoading ? 'Conectando...' : 'Entrar com Google'}
                  </button>
                )}
              </div>
            ) : displayedOrders.length === 0 ? (
              <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center text-sm text-[#4E5C2E]">
                {ownRecordsStatus === 'ready'
                  ? 'Nenhum pedido registrado ainda. Adicione itens na aba Loja para fazer um pedido.'
                  : ownRecordsStatus === 'loading'
                    ? 'Carregando seus pedidos...'
                    : 'Seus pedidos não apareceram porque a consulta falhou. Confira antes de comprar de novo.'}
              </div>
            ) : (
              <div className="space-y-4">
                {displayedOrders.map((ord, idx) => {
                  const isTrackingOpen =
                    trackedOrderId === ord.id ||
                    (trackedOrderId === null && idx === 0);

                  const stepIndex =
                    ord.status === 'entregue'
                      ? 4
                      : ord.status === 'saiu_entrega' || ord.status === 'pronto_retirada'
                        ? 3
                        : ord.status === 'em_preparo'
                          ? 2
                          : ord.status === 'aguardando_pagamento'
                            ? 1
                            : 0;

                  const trackingSteps = [
                    {
                      step: 1,
                      title:
                        stepIndex >= 2
                          ? 'Pedido aceito pela loja'
                          : 'Pedido recebido',
                      detail:
                        stepIndex >= 2
                          ? 'Confirmado pelo lojista'
                          : 'Aguardando aceite do lojista',
                    },
                    {
                      step: 2,
                      title: 'Em separação',
                      detail:
                        stepIndex > 2
                          ? 'Separação e pesagem concluídas'
                          : stepIndex === 2
                            ? 'Equipe separando e conferindo os itens'
                            : 'Na fila para separação',
                    },
                    {
                      step: 3,
                      title:
                        ord.fulfillmentType === 'retirada'
                          ? 'Pronto para retirada'
                          : 'Saiu para entrega',
                      detail:
                        ord.fulfillmentType === 'retirada'
                          ? stepIndex >= 3
                            ? 'Disponível no balcão da loja'
                            : 'Será liberado no balcão após separação'
                          : stepIndex >= 3
                            ? 'Entregador a caminho do endereço'
                            : 'Aguardando despacho da loja',
                    },
                    {
                      step: 4,
                      title:
                        ord.fulfillmentType === 'retirada'
                          ? 'Retirado pelo cliente'
                          : 'Entregue',
                      detail:
                        stepIndex >= 4
                          ? 'Pedido finalizado com sucesso'
                          : 'Aguardando confirmação final',
                    },
                  ];

                  return (
                    <div
                      key={ord.id}
                      className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 space-y-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#DFD6BE] pb-3">
                        <div>
                          <p className="text-sm font-bold text-[#2C3618] tabular-nums">
                            {ord.orderNumber} · {formatDateBR(ord.orderDate)}
                          </p>
                          <p className="mt-0.5 text-xs text-[#4E5C2E]">
                            {ord.fulfillmentType === 'retirada'
                              ? 'Retirada na loja'
                              : 'Entrega local'}{' '}
                            · {ord.paymentMethod.toUpperCase()} · {ord.deliveryAddress}
                          </p>
                        </div>
                        <span
                          className={`text-xs font-semibold ${
                            ord.status === 'entregue' ||
                            ord.status === 'pronto_retirada'
                              ? 'text-[#3D4C20]'
                              : ord.status === 'cancelado'
                                ? 'text-[#964427]'
                                : 'text-[#8C5310]'
                          }`}
                        >
                          {ORDER_STATUS_LABELS[ord.status]}
                        </span>
                      </div>

                      <p className="text-sm text-[#2C3618]">{ord.itemsSummary}</p>

                      {ord.status === 'aguardando_pagamento' &&
                        ord.paymentMethod !== 'dinheiro' && ord.paymentMethod !== 'a_prazo' && (() => {
                          const qrCode = ord.mpQrCode;
                          const qrImage = ord.mpQrCodeBase64;
                          const checkoutUrl = /^https:\/\//i.test(ord.mpCheckoutUrl || '') ? ord.mpCheckoutUrl : '';
                          // Loja real nunca mostra simulação ao cliente; o servidor também recusa.
                          const isDemoPayment = publicDemo || Boolean(checkoutOptions?.isDemo);
                          const methodKey = resolveOrderMethodKey(ord);

                          return (
                            <div className="rounded-xl border border-[#3D4C20]/30 bg-[#FAF6EC] p-4 space-y-3">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <p className="text-xs font-bold text-[#2C3618]">
                                  Pagamento via {checkoutOptions?.providerName || 'Agência da Loja'} ({ord.paymentMethod === 'pix' ? 'Pix Instantâneo' : 'Pagamento Online'})
                                </p>
                                <span className="text-[11px] font-medium text-[#4E5C2E]">
                                  {ord.paymentStatus === 'paid'
                                    ? 'Pagamento confirmado'
                                    : isDemoPayment || checkoutOptions?.environment === 'sandbox'
                                      ? 'Ambiente de testes'
                                      : 'Aguardando pagamento'}
                                </span>
                              </div>

                              {ord.payUntil && (
                                <p className="text-xs text-[#2C3618]">
                                  Pague até <strong>{formatDateTimeBR(ord.payUntil)}</strong>. Depois disso o pedido é cancelado e os produtos voltam para a loja.
                                </p>
                              )}

                              {qrCode && (
                                <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                                  {qrImage && (
                                    <img
                                      src={qrImage.startsWith('http') ? qrImage : `data:image/png;base64,${qrImage}`}
                                      alt={`QR Code Pix ${ord.orderNumber}`}
                                      width={112}
                                      height={112}
                                      decoding="async"
                                      className="h-28 w-28 shrink-0 rounded-lg border border-[#DFD6BE] bg-white p-1"
                                    />
                                  )}
                                  <div className="min-w-0 flex-1 space-y-1.5">
                                    <p className="text-[11px] font-medium text-[#4E5C2E]">
                                      Pix Copia e Cola:
                                    </p>
                                    <pre className="overflow-x-auto rounded border border-[#DFD6BE] bg-[#FFFDF7] p-2 text-[11px] text-[#2C3618]">
                                      {qrCode}
                                    </pre>
                                    <button
                                      type="button"
                                      onClick={() => void handleCopyOrderPix(ord.id, qrCode)}
                                      className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-1.5 text-xs font-semibold text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
                                    >
                                      <Copy className="h-3.5 w-3.5" />
                                      {copiedOrderPixId === ord.id ? 'Código Pix copiado' : 'Copiar código Pix'}
                                    </button>
                                  </div>
                                </div>
                              )}

                              <div className="flex flex-wrap items-center gap-2">
                                {methodKey && needsPayerDocument(methodKey) && (
                                  <input
                                    type="text"
                                    inputMode="numeric"
                                    value={payerDocument}
                                    onChange={(e) => setPayerDocument(e.target.value)}
                                    placeholder="CPF ou CNPJ de quem paga"
                                    aria-label="CPF ou CNPJ de quem paga"
                                    className="w-52 rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-xs text-[#2C3618]"
                                  />
                                )}
                                <button
                                  type="button"
                                  disabled={saving}
                                  onClick={() => void handleGenerateOrderPayment(ord)}
                                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3.5 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
                                >
                                  {ord.paymentMethod === 'pix' ? (
                                    <QrCode className="h-3.5 w-3.5" />
                                  ) : (
                                    <CreditCard className="h-3.5 w-3.5" />
                                  )}
                                  {qrCode || checkoutUrl ? 'Abrir cobrança' : 'Gerar cobrança'}
                                </button>

                                {checkoutUrl && (
                                  <a
                                    href={checkoutUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#3D4C20] px-3.5 py-2 text-xs font-semibold text-[#2C3618] hover:bg-[#EBF0DB]"
                                  >
                                    <ExternalLink className="h-3.5 w-3.5" />
                                    Pagar em {checkoutOptions?.providerName || 'página segura'}
                                  </a>
                                )}

                                {isDemoPayment && (
                                  <button
                                    type="button"
                                    disabled={saving}
                                    onClick={() => void handleSimulateOrderPaid(ord)}
                                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#3D4C20] bg-[#EBF0DB] px-3.5 py-2 text-xs font-semibold text-[#2C3618] hover:bg-[#DFE7CA] cursor-pointer"
                                  >
                                    <CheckCircle2 className="h-3.5 w-3.5 text-[#3D4C20]" />
                                    Simular Pagamento Aprovado (Demonstração)
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })()}

                      {isTrackingOpen && (
                        <div className="rounded-xl border border-[#DFD6BE] bg-[#FAF6EC] p-4 space-y-3">
                          <div className="flex items-center justify-between gap-2">
                            <p className="text-xs font-bold text-[#3D4C20]">
                              Acompanhamento do pedido · {ord.orderNumber}
                            </p>
                            <span className="text-xs font-medium text-[#4E5C2E]">
                              {ord.fulfillmentType === 'retirada'
                                ? 'Modalidade: Retirada na loja'
                                : 'Modalidade: Entrega no endereço'}
                            </span>
                          </div>

                          {ord.status === 'cancelado' ? (
                            <p className="text-xs font-medium text-[#964427]">
                              {ord.cancelReason === 'unpaid'
                                ? 'Este pedido foi cancelado porque o pagamento não chegou no prazo. Se ainda quiser os produtos, faça um pedido novo.'
                                : 'Este pedido foi cancelado pela loja ou a seu pedido.'}
                            </p>
                          ) : (
                            <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
                              {trackingSteps.map((s) => {
                                const completed = stepIndex > s.step;
                                const active = stepIndex === s.step;
                                return (
                                  <div
                                    key={s.step}
                                    className={`rounded-lg border p-3 ${
                                      active
                                        ? 'border-[#3D4C20] bg-[#EBF0DB]'
                                        : completed
                                          ? 'border-[#556B2F]/35 bg-[#FFFDF7]'
                                          : 'border-[#DFD6BE] bg-[#FFFDF7]/60 opacity-75'
                                    }`}
                                  >
                                    <div className="flex items-center gap-1.5 text-xs font-bold text-[#2C3618]">
                                      {completed || active ? (
                                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[#3D4C20]" />
                                      ) : (
                                        <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border border-[#687745] text-[10px] text-[#4E5C2E]">
                                          {s.step}
                                        </span>
                                      )}
                                      <span>{s.title}</span>
                                    </div>
                                    <p className="mt-1 text-[11px] leading-snug text-[#4E5C2E]">
                                      {s.detail}
                                    </p>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                        <div className="text-xs text-[#4E5C2E] tabular-nums">
                          {ord.paymentStatus === 'paid' ? 'Total pago' : 'Total'}:{' '}
                          <strong className="text-sm text-[#2C3618]">
                            {formatBRL(ord.totalBrl)}
                          </strong>
                          {ord.discountBrl > 0 &&
                            ` (economia de ${formatBRL(ord.discountBrl)})`}
                          {ord.isRecurring &&
                            ` · Assinatura a cada ${ord.frequencyDays} dias`}
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              setTrackedOrderId(isTrackingOpen ? '' : ord.id)
                            }
                            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold cursor-pointer whitespace-nowrap ${
                              isTrackingOpen
                                ? 'bg-[#3D4C20] text-[#FFFDF7]'
                                : 'border border-[#3D4C20]/30 bg-[#EBF0DB] text-[#3D4C20] hover:bg-[#DFE7CA]'
                            }`}
                          >
                            <Truck className="h-3.5 w-3.5" />
                            {isTrackingOpen
                              ? 'Ocultar rastreio'
                              : 'Acompanhar meu pedido'}
                          </button>

                          <button
                            type="button"
                            onClick={() => handleRepeatOrder(ord)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3.5 py-2 text-xs font-semibold text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer whitespace-nowrap"
                          >
                            <RefreshCw className="h-3.5 w-3.5" />
                            Comprar novamente
                          </button>

                          {ord.status === 'aguardando_pagamento' &&
                            !ord.isDemoShowcase &&
                            ord.customerUid === actorUid && (
                              <button
                                type="button"
                                disabled={saving}
                                onClick={() => handleCustomerCancelOrder(ord)}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-[#B55835]/30 bg-[#F8E9DF] px-3.5 py-2 text-xs font-semibold text-[#964427] hover:bg-[#F3DCCE] cursor-pointer whitespace-nowrap"
                              >
                                <XCircle className="h-3.5 w-3.5" />
                                Cancelar pedido
                              </button>
                            )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* SECAO 3: COMPRA RECORRENTE & PREVISAO DE RACAO */}
        {section === 'subscriptions' && (
          <section className="space-y-6">
            <div>
              <h1 className="text-2xl font-bold text-[#2C3618]">
                Compra Recorrente e Previsão de Consumo
              </h1>
              <p className="mt-1 text-sm text-[#4E5C2E]">
                A loja vê esta lista e combina com você cada nova compra
                {recurringDiscountPercent > 0 ? `, com ${recurringPercentLabel} de desconto` : ''}. Nada é cobrado nem enviado sozinho.
              </p>
            </div>

            {/* Estimativa automatica de consumo do pet */}
            {!(livePublicStore && demoAnimals.length === 0) && (
              <div className="rounded-xl border border-[#556B2F]/30 bg-[#FFFDF7] p-5">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="space-y-1">
                    <p className="text-xs font-semibold text-[#3D4C20]">
                      Estimativa de quando a ração acaba · {primaryPet.name} ({primaryPet.breed})
                    </p>
                    <p className="text-sm text-[#2C3618] tabular-nums">
                      Saco de 15 kg ÷ consumo de {primaryPet.dailyFeedGrams} g/dia = duração estimada de{' '}
                      <strong>{feedDaysRemaining} dias</strong>.
                    </p>
                    <p className="text-xs text-[#4E5C2E]">
                      Programe a próxima compra para uns 5 dias antes de acabar.
                    </p>
                  </div>
                  <CalendarClock className="h-8 w-8 shrink-0 text-[#556B2F]" />
                </div>
              </div>
            )}

            {livePublicStore && requireAuthOnCheckout ? (
              <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center space-y-3">
                <p className="text-sm font-semibold text-[#2C3618]">
                  Entre com sua conta Google para gerenciar compras recorrentes.
                </p>
                {onRequestAuthForCheckout && (
                  <button
                    type="button"
                    disabled={authLoading}
                    onClick={() => void handleTriggerCheckoutAuth()}
                    className="inline-flex items-center gap-2 rounded-lg bg-[#3D4C20] px-5 py-2.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 cursor-pointer"
                  >
                    <LogIn className="h-3.5 w-3.5" />
                    {authLoading ? 'Conectando...' : 'Entrar com Google'}
                  </button>
                )}
              </div>
            ) : mergedSubscriptions.length === 0 ? (
              <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-8 text-center text-sm text-[#4E5C2E]">
                {ownRecordsStatus === 'ready'
                  ? 'Nenhuma compra recorrente ainda. Marque a opção “Compra Recorrente” na sacola para criar uma.'
                  : ownRecordsStatus === 'loading'
                    ? 'Carregando suas compras recorrentes...'
                    : 'Suas compras recorrentes não apareceram porque a consulta falhou.'}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                {mergedSubscriptions.map((sub) => {
                  const isPaused = sub.status === 'pausada';
                  const discountedTotal = orderTotals([{ qty: sub.quantity, unitPrice: sub.unitPriceBrl }], sub.discountPercent).totalBrl;

                  return (
                    <div
                      key={sub.id}
                      className="flex flex-col justify-between gap-4 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5"
                    >
                      <div>
                        <div className="flex items-start justify-between gap-3">
                          <div>
                            <p className="text-xs text-[#4E5C2E]">
                              {(sub.petName || !livePublicStore) && `Pet: ${sub.petName || primaryPet.name} · `}
                              {sub.paymentMethod === 'pix_automatico'
                                ? 'Pix'
                                : 'Cartão'}
                            </p>
                            <h2 className="mt-1 text-base font-bold text-[#2C3618]">
                              {sub.productName}
                            </h2>
                            <p className="text-xs text-[#4E5C2E]">
                              {sub.quantity} × {sub.variantLabel}
                            </p>
                          </div>
                          <span
                            className={`text-xs font-semibold ${
                              sub.status === 'ativa'
                                ? 'text-[#3D4C20]'
                                : sub.status === 'pausada'
                                  ? 'text-[#8C5310]'
                                  : 'text-[#964427]'
                            }`}
                          >
                            {sub.status === 'ativa'
                              ? 'Ativa'
                              : sub.status === 'pausada'
                                ? 'Pausada'
                                : 'Cancelada'}
                          </span>
                        </div>

                        <div className="mt-4 grid grid-cols-2 gap-3 border-t border-[#DFD6BE] pt-3 text-xs tabular-nums">
                          <div>
                            <p className="text-[#4E5C2E]">Próxima compra</p>
                            <p className="font-semibold text-[#2C3618]">
                              {formatDateBR(sub.nextDeliveryDate)}
                            </p>
                          </div>
                          <div>
                            <p className="text-[#4E5C2E]">Valor com {sub.discountPercent}% off</p>
                            <p className="font-semibold text-[#3D4C20]">
                              {formatBRL(discountedTotal)}
                            </p>
                          </div>
                        </div>
                      </div>

                      {sub.status !== 'cancelada' && (
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#DFD6BE] pt-3">
                          <select
                            disabled={saving}
                            value={sub.frequencyDays}
                            onChange={(e) =>
                              handleUpdateSubscription(sub, {
                                frequencyDays: Number(e.target.value),
                                nextDeliveryDate: addDaysIsoDate(
                                  todayIsoDate(),
                                  Number(e.target.value),
                                ),
                              })
                            }
                            aria-label="Frequência da assinatura"
                            className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-2.5 py-1.5 text-xs text-[#2C3618]"
                          >
                            <option value={15}>A cada 15 dias</option>
                            <option value={30}>A cada 30 dias</option>
                            <option value={45}>A cada 45 dias</option>
                            <option value={60}>A cada 60 dias</option>
                          </select>

                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() =>
                                handleUpdateSubscription(sub, {
                                  nextDeliveryDate: addDaysIsoDate(todayIsoDate(), 1),
                                  status: 'ativa',
                                })
                              }
                              className="rounded-lg border border-[#DFD6BE] px-2.5 py-1.5 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer whitespace-nowrap"
                            >
                              Quero antes
                            </button>
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() =>
                                handleUpdateSubscription(sub, {
                                  status: isPaused ? 'ativa' : 'pausada',
                                })
                              }
                              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium cursor-pointer whitespace-nowrap ${
                                isPaused
                                  ? 'bg-[#3D4C20] text-[#FFFDF7]'
                                  : 'border border-[#B55835]/30 bg-[#F8E9DF] text-[#964427]'
                              }`}
                            >
                              {isPaused ? (
                                <>
                                  <PlayCircle className="h-3.5 w-3.5" />
                                  Retomar
                                </>
                              ) : (
                                <>
                                  <PauseCircle className="h-3.5 w-3.5" />
                                  Pausar
                                </>
                              )}
                            </button>
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => {
                                if (window.confirm(`Cancelar a compra recorrente de "${sub.productName}"?`)) {
                                  void handleUpdateSubscription(sub, { status: 'cancelada' });
                                }
                              }}
                              className="rounded-lg border border-[#B55835]/30 px-2.5 py-1.5 text-xs font-medium text-[#964427] hover:bg-[#F8E9DF] cursor-pointer whitespace-nowrap"
                            >
                              Cancelar
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* SECAO 4: MINHA AREA & PETS */}
        {section === 'account' && (
          <section className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            <div className="lg:col-span-6 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6 space-y-4">
              <div className="flex items-center gap-2 text-base font-bold text-[#2C3618]">
                <User className="h-4 w-4 text-[#3D4C20]" />
                {storeId === DEMO_STORE_ID
                  ? 'Meus Dados (Cliente Demonstração)'
                  : 'Meus Dados'}
              </div>

              <div className="space-y-2 text-sm text-[#4E5C2E]">
                {livePublicStore && requireAuthOnCheckout ? (
                  <div className="space-y-3 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-4">
                    <p className="text-xs text-[#2C3618]">
                      Você está navegando como visitante em <strong>{storeTitle}</strong>. Entre ou cadastre-se com sua conta Google para concluir pedidos e salvar seu histórico.
                    </p>
                    {onRequestAuthForCheckout && (
                      <button
                        type="button"
                        disabled={authLoading}
                        onClick={() => void handleTriggerCheckoutAuth()}
                        className="inline-flex items-center gap-2 rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 cursor-pointer"
                      >
                        <LogIn className="h-3.5 w-3.5" />
                        {authLoading ? 'Conectando...' : 'Entrar / Criar conta com Google'}
                      </button>
                    )}
                  </div>
                ) : (
                  <>
                    <p>
                      <strong className="text-[#2C3618]">Nome exibido:</strong>{' '}
                      {actorName || (storeId === DEMO_STORE_ID ? 'Cliente Demonstração' : 'Cliente')}
                      {storeId === DEMO_STORE_ID ? ' (Perfil Demonstração)' : ''}
                    </p>
                    <p>
                      <strong className="text-[#2C3618]">E-mail Google conectado:</strong>{' '}
                      {actorEmail || '—'}
                    </p>
                    <p className="flex items-start gap-1.5">
                      <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-[#3D4C20]" />
                      <span>{deliveryAddress || 'Informe no checkout'}</span>
                    </p>
                  </>
                )}
              </div>
            </div>

            <div className="lg:col-span-6 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6 space-y-4">
              <div className="flex items-center gap-2 text-base font-bold text-[#2C3618]">
                <PawPrint className="h-4 w-4 text-[#3D4C20]" />
                Meus Animais Cadastrados
              </div>

              {livePublicStore && demoAnimals.length === 0 ? (
                <div className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-4 text-xs text-[#4E5C2E]">
                  Nenhum animal vinculado ainda ao seu perfil nesta loja. Depois do primeiro pedido, a loja pode cadastrar os seus pets, com a data da próxima vacina.
                </div>
              ) : (
                <>
                  <div className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-4 space-y-2 text-xs">
                    <div className="flex items-center justify-between">
                      <p className="text-sm font-bold text-[#2C3618]">
                        {primaryPet.name} · {primaryPet.species} ({primaryPet.breed})
                      </p>
                      <span className="font-mono text-[#4E5C2E] tabular-nums">
                        {primaryPet.weightKg} kg
                      </span>
                    </div>
                    <p className="text-[#4E5C2E] tabular-nums">
                      Consumo médio ajustado: <strong>{primaryPet.dailyFeedGrams} g/dia</strong> · Idade:{' '}
                      {primaryPet.ageText}
                    </p>
                    <div className="grid grid-cols-1 gap-2 border-t border-[#DFD6BE] pt-2 sm:grid-cols-2 tabular-nums">
                      <p className="text-[#3D4C20]">
                        Próxima vacina ({primaryPet.lastVaccineName}):{' '}
                        <strong>{formatDateBR(primaryPet.nextVaccineDate)}</strong>
                      </p>
                      <p className="text-[#4E5C2E]">
                        Próximo vermífugo ({primaryPet.lastDewormerName}):{' '}
                        <strong>{formatDateBR(primaryPet.nextDewormerDate)}</strong>
                      </p>
                    </div>
                  </div>

                  <p className="text-xs text-[#4E5C2E]">
                    Confira estas datas para marcar a próxima dose e repor a ração de {primaryPet.name}.
                  </p>
                </>
              )}
            </div>
          </section>
        )}
      </main>

      {/* Drawer lateral da Sacola e Checkout */}
      {cartOpen && (
        <div className="fixed inset-0 z-50 flex justify-end">
          <div
            className="fixed inset-0 bg-black/45"
            onClick={() => setCartOpen(false)}
          />
          <div className="relative z-10 flex h-full w-full max-w-md flex-col border-l border-[#DFD6BE] bg-[#FFFDF7]">
            <div className="flex items-center justify-between border-b border-[#DFD6BE] px-5 py-4">
              <h2 className="text-base font-bold text-[#2C3618]">
                Minha Sacola ({cartCount})
              </h2>
              <button
                type="button"
                onClick={() => setCartOpen(false)}
                aria-label="Fechar sacola"
                className="rounded-lg p-1.5 text-[#4E5C2E] hover:bg-[#F1EBDB] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {cartChanges.length > 0 && (
              <p role="status" className="border-b border-[#DFD6BE] bg-[#FBF1DC] px-5 py-2 text-xs text-[#8C5310]">
                {cartChanges.join(' ')}
              </p>
            )}
            {cart.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
                <ShoppingBag className="h-8 w-8 text-[#687745]" />
                <p className="mt-3 text-sm font-semibold text-[#2C3618]">
                  Sua sacola está vazia
                </p>
                <p className="mt-1 text-xs text-[#4E5C2E]">
                  Adicione rações, acessórios ou itens de jardinagem no catálogo.
                </p>
              </div>
            ) : (
              <form onSubmit={handlePlaceOrder} className="flex flex-1 flex-col overflow-hidden">
                <div className="flex-1 space-y-4 overflow-y-auto p-5">
                  {/* Itens */}
                  <div className="space-y-3">
                    {cart.map((item) => (
                      <div
                        key={item.variant.id}
                        className="flex items-start justify-between gap-3 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-xs font-semibold text-[#2C3618]">
                            {item.product.name}
                          </p>
                          <p className="text-[11px] text-[#4E5C2E]">
                            {item.variant.label} · {formatBRL(item.variant.salePrice)}
                          </p>
                          <div className="mt-2 flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() =>
                                updateCartQty(
                                  item.variant.id,
                                  item.variant.isBulk ? -0.5 : -1,
                                )
                              }
                              aria-label={`Diminuir a quantidade de ${item.product.name}`}
                              className="rounded border border-[#DFD6BE] bg-[#FFFDF7] px-2 py-0.5 text-xs cursor-pointer"
                            >
                              -
                            </button>
                            <span className="text-xs font-semibold text-[#2C3618] tabular-nums">
                              {item.variant.isBulk ? formatKg(item.qty) : `${item.qty} un`}
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                updateCartQty(
                                  item.variant.id,
                                  item.variant.isBulk ? 0.5 : 1,
                                )
                              }
                              aria-label={`Aumentar a quantidade de ${item.product.name}`}
                              className="rounded border border-[#DFD6BE] bg-[#FFFDF7] px-2 py-0.5 text-xs cursor-pointer"
                            >
                              +
                            </button>
                          </div>
                        </div>

                        <div className="text-right shrink-0">
                          <p className="text-xs font-bold text-[#2C3618] tabular-nums">
                            {formatBRL(lineTotalBrl(item.qty, item.variant.salePrice))}
                          </p>
                          <button
                            type="button"
                            onClick={() => updateCartQty(item.variant.id, -9999)}
                            aria-label="Remover item"
                            className="mt-2 p-1 text-[#687745] hover:text-[#964427] cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Entrega ou retirada */}
                  <div className="space-y-2 border-t border-[#DFD6BE] pt-4">
                    <p className="text-xs font-semibold text-[#2C3618]">
                      Como deseja receber?
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setFulfillmentType('entrega')}
                        className={`flex items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium cursor-pointer ${
                          fulfillmentType === 'entrega'
                            ? 'border-[#3D4C20] bg-[#EBF0DB] text-[#3D4C20]'
                            : 'border-[#DFD6BE] text-[#4E5C2E]'
                        }`}
                      >
                        <Truck className="h-3.5 w-3.5" />
                        Entrega local
                      </button>
                      <button
                        type="button"
                        onClick={() => setFulfillmentType('retirada')}
                        className={`flex items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium cursor-pointer ${
                          fulfillmentType === 'retirada'
                            ? 'border-[#3D4C20] bg-[#EBF0DB] text-[#3D4C20]'
                            : 'border-[#DFD6BE] text-[#4E5C2E]'
                        }`}
                      >
                        <MapPin className="h-3.5 w-3.5" />
                        Retirar na loja
                      </button>
                    </div>

                    {fulfillmentType === 'entrega' && (
                      <>
                        <AddressFields
                          value={address}
                          onChange={setAddress}
                          required
                          fieldClassName="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs text-[#2C3618]"
                          labelClassName="block text-[11px] text-[#4E5C2E]"
                        />
                        <input
                          type="text"
                          maxLength={60}
                          value={addressComplement}
                          onChange={(e) => setAddressComplement(e.target.value)}
                          placeholder="Complemento ou ponto de referência"
                          aria-label="Complemento ou ponto de referência"
                          className="w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs text-[#2C3618]"
                        />
                      </>
                    )}
                    <input
                      type="text"
                      value={customerPhone}
                      onChange={(e) => setCustomerPhone(e.target.value)}
                      placeholder="WhatsApp para aviso do pedido"
                      className="w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs text-[#2C3618]"
                    />
                  </div>

                  {/* Pagamento Dinâmico conforme Agência Ativa da Loja */}
                  <div className="space-y-2.5 border-t border-[#DFD6BE] pt-4">
                    <div className="flex items-center justify-between gap-2">
                      <p className="flex items-center gap-1.5 text-xs font-semibold text-[#2C3618]">
                        <CreditCard className="h-3.5 w-3.5 text-[#3D4C20]" />
                        Forma de pagamento
                      </p>
                      {checkoutOptions && (
                        <span className="rounded bg-[#E6EED4] px-2 py-0.5 text-[10px] font-semibold text-[#2C3618]">
                          via {checkoutOptions.providerName}
                        </span>
                      )}
                    </div>
                    {checkoutReady ? (
                      <select
                        value={dynamicMethod}
                        onChange={(e) => setDynamicMethod(e.target.value as typeof dynamicMethod)}
                        className="w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs text-[#2C3618]"
                      >
                        {(checkoutOptions?.enabledMethods || ['pix', 'pay_on_delivery']).map((m) => (
                          <option key={m} value={m}>
                            {PAYMENT_METHOD_LABELS[m]}
                            {m === 'pix' && resolveStoreDiscounts(checkoutOptions).pixDiscountPercent > 0
                              ? ` (${String(resolveStoreDiscounts(checkoutOptions).pixDiscountPercent).replace('.', ',')}% OFF)`
                              : ''}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <div className="flex items-center justify-between gap-2 text-[11px] text-[#964427]" role="status">
                        <span>{checkoutUnavailableText}</span>
                        {checkoutOptionsFailed && (
                          <button
                            type="button"
                            onClick={() => void reloadCheckoutOptions()}
                            className="shrink-0 rounded-md border border-[#964427]/40 px-2 py-1 font-semibold cursor-pointer"
                          >
                            Tentar de novo
                          </button>
                        )}
                      </div>
                    )}
                    {checkoutOptions && checkoutOptions.enabledMethods.length === 0 && (
                      <p className="text-[11px] text-[#964427]">
                        Esta loja ainda não configurou uma forma de pagamento.
                      </p>
                    )}
                    {(needsPayerDocument(dynamicMethod) || fulfillmentType === 'entrega') && (
                      <input
                        ref={documentRef}
                        type="text"
                        inputMode="numeric"
                        required={needsPayerDocument(dynamicMethod) || needsDeliveryDocument}
                        value={payerDocument}
                        onChange={(e) => setPayerDocument(e.target.value)}
                        placeholder={documentLabel}
                        aria-label={documentLabel}
                        aria-invalid={isDocumentChecked && documentProblem !== ''}
                        aria-describedby="documento-do-pedido-erro"
                        className="w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs text-[#2C3618]"
                      />
                    )}
                    <p id="documento-do-pedido-erro" role="alert" className="text-[11px] font-medium text-[#964427] empty:hidden">
                      {isDocumentChecked && documentProblem}
                    </p>
                    {dynamicMethod === 'credit_card' && (checkoutOptions?.maxInstallments || 1) > 1 && (
                      <select
                        value={dynamicInstallments}
                        onChange={(e) => setDynamicInstallments(Number(e.target.value))}
                        className="w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs text-[#2C3618]"
                      >
                        {Array.from({ length: checkoutOptions?.maxInstallments || 1 }, (_, i) => i + 1).map((n) => (
                          <option key={n} value={n}>
                            {n}x de {formatBRL(cartTotal / n)}
                          </option>
                        ))}
                      </select>
                    )}
                    {actorEmail && (
                      <p className="text-[10px] text-[#5B673D]">
                        Comprovante para {maskEmail(actorEmail)}
                      </p>
                    )}
                  </div>

                  {/* Compra recorrente */}
                  <div className="space-y-2 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3">
                    <label className="flex items-start gap-2 text-xs text-[#2C3618] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={makeRecurring}
                        onChange={(e) => setMakeRecurring(e.target.checked)}
                        className="mt-0.5 rounded border-[#DFD6BE]"
                      />
                      <span>
                        Ativar <strong>Compra Recorrente</strong>
                        {recurringDiscountPercent > 0
                          ? ` (${recurringPercentLabel} de desconto, não cumulativo com o desconto Pix)`
                          : ''}
                      </span>
                    </label>
                    {makeRecurring && (
                      <select
                        value={recurringDays}
                        onChange={(e) => setRecurringDays(Number(e.target.value))}
                        className="w-full rounded-md border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs text-[#2C3618]"
                      >
                        <option value={15}>Repetir a cada 15 dias</option>
                        <option value={30}>Repetir a cada 30 dias</option>
                        <option value={45}>Repetir a cada 45 dias</option>
                        <option value={60}>Repetir a cada 60 dias</option>
                      </select>
                    )}
                  </div>
                </div>

                {/* Resumo e botoes finais */}
                <div className="border-t border-[#DFD6BE] bg-[#FAF6EC] p-5 space-y-2.5">
                  {errorBanner && (
                    <p role="alert" className="rounded-lg border border-[#964427]/40 bg-[#F8E9DF] px-3 py-2 text-xs font-medium text-[#964427]">
                      {errorBanner}
                    </p>
                  )}
                  <div className="space-y-1 text-xs tabular-nums">
                    <div className="flex justify-between text-[#4E5C2E]">
                      <span>Subtotal estimado</span>
                      <span>{formatBRL(cartSubtotal)}</span>
                    </div>
                    {pixOrRecurringDiscount > 0 && (
                      <div className="flex justify-between text-[#3D4C20]">
                        <span>
                          {paymentMethod === 'pix' && makeRecurring
                            ? 'Desconto Pix ou compra recorrente'
                            : paymentMethod === 'pix'
                              ? 'Desconto Pix'
                              : 'Desconto compra recorrente'}{' '}
                          ({String(onlineDiscountPercent).replace('.', ',')}%)
                        </span>
                        <span>-{formatBRL(pixOrRecurringDiscount)}</span>
                      </div>
                    )}
                    <div className="flex justify-between text-sm font-bold text-[#2C3618] pt-1">
                      <span>{publicDemo ? 'Total estimado' : 'Total'}</span>
                      <span>{formatBRL(cartTotal)}</span>
                    </div>
                  </div>

                  {requireAuthOnCheckout ? (
                    <div className="space-y-2">
                      <p className="text-[11px] leading-relaxed text-[#4E5C2E]">
                        Sua sacola fica salva. Faça login ou cadastre-se com sua conta Google para concluir a compra em <strong>{storeTitle}</strong>.
                      </p>
                      <button
                        type="button"
                        disabled={authLoading}
                        onClick={() => void handleTriggerCheckoutAuth()}
                        className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[#3D4C20] py-3 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 cursor-pointer"
                      >
                        <LogIn className="h-4 w-4" />
                        {authLoading
                          ? 'Conectando com Google...'
                          : 'Entrar com Google e finalizar pedido'}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="submit"
                      disabled={saving || !checkoutReady}
                      className="w-full rounded-lg bg-[#3D4C20] py-3 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 cursor-pointer"
                    >
                      {saving ? 'Validando estoque e criando pedido...' : 'Confirmar pedido no catálogo'}
                    </button>
                  )}
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      <DynamicCheckoutModal
        intent={dynamicIntent}
        polling={dynamicPolling}
        busy={dynamicBusy}
        errorMsg={dynamicError}
        onSimulatePaid={() => {
          void simulateDynamicPaid(() => {
            void onRefresh();
          });
        }}
        onClose={closeDynamicIntent}
      />
    </div>
  );
};
