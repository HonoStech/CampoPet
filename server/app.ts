import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { FieldValue } from 'firebase-admin/firestore';
import { isValidCpfOrCnpj, normalizeCpfOrCnpj } from '../src/lib/fiscalIdentifiers.ts';
import { computeEffectiveQuotas } from '../src/lib/entitlements.ts';
import { allocateBatchesFEFO, roundQty3, sellableQty } from '../src/lib/fefoEngine.ts';
import {
  canTransitionOrderStatus,
  isCounterSale,
  normalizeAndValidateOrderItems,
  OrderValidationError,
  resolveStoreDiscounts,
  type RequestedOrderItemInput,
  parseOrderLineItems,
} from '../src/lib/orderDomain.ts';
import { maskApiKey } from '../src/lib/masking.ts';
import { clampDiscount } from '../src/lib/pdvCart.ts';
import { can, maxDiscountPercent } from '../src/lib/permissions.ts';
import { sanitizePublicStoreCatalog } from '../src/lib/storeLink.ts';
import { addDaysIsoDate, formatBRL, formatDateBR, formatQty, isRealIsoDate, lineTotalBrl, roundBrl, sortNewestOrders, todayIsoDate } from '../src/lib/utils.ts';
import type {
  AddonId,
  BillingCycle,
  BillingInvoice,
  CatalogCategory,
  FinancialEntry,
  FiscalDocument,
  OrderLineItem,
  OrderStatus,
  PlanId,
  Product,
  ProductBatch,
  ProductVariant,
  RecurringSubscription,
  RegisterCashMovement,
  RegisterSession,
  StockTransfer,
  StoreMainSettings,
  StoreOrder,
  StoreTenant,
  UserProfile,
} from '../src/types/domain.ts';
import {
  assertEntitlementForStore,
  assertQuotaInTx,
  ensureOrganizationStateForStore,
  EntitlementError,
  invalidateOrganizationEntitlementCache,
} from './entitlementGuard.ts';
import { flushAccessLogs, recordAccess } from './accessLog.ts';
import { moveRegisterCash, pickRegister, prepareCounterUndo, readCustomerCredit, readOpenRegisters, withMovement } from './counterSale.ts';
import { listContracts } from './contracting.ts';
import {
  adminDb,
  detectGoogleCredentialsStatus,
  FIREBASE_PROJECT_ID,
  FIRESTORE_DATABASE_ID,
  verifyBearerToken,
} from './firebaseAdmin.ts';
import { fiscalJobRef, type FiscalJob } from './fiscalJobs.ts';
import { hasOpenNote } from './fiscalProvider.ts';
import { startServerClock } from './serverClock.ts';
import {
  issueQueuedSale,
  loadIssueSettings,
  modelForOrder,
  needsNote,
  queueSaleIssue,
  settleCanceledOrder,
  triggerForStatus,
} from './fiscalSales.ts';
import { logHttpRequest, logStructured, newCorrelationId } from './logger.ts';
import { canWithdraw, withdrawalDeadline } from './planCancellation.ts';
import { staffRole } from './pushNotifications.ts';
import { createBoundedRateLimiter } from './rateLimiter.ts';
import { readPublicCatalogLists } from './publicCatalogLists.ts';
import { registerContractRoutes } from './routes/contractRoutes.ts';
import { registerFiscalRoutes } from './routes/fiscalRoutes.ts';
import { registerPaymentRoutes } from './routes/paymentRoutes.ts';
import { registerPurchaseRoutes } from './routes/purchaseRoutes.ts';
import { registerTaxRoutes } from './routes/taxRoutes.ts';
import { registerCreditRoutes } from './routes/creditRoutes.ts';
import { registerTeamRoutes } from './routes/teamRoutes.ts';
import { registerPushRoutes } from './routes/pushRoutes.ts';
import type { CallerAccessResult, RouteContext } from './routes/routeContext.ts';
import {
  confirmSimulatedInvoice,
  refreshOpenInvoices,
} from './saasBilling.ts';
import { activateDemoPlan, processSaasWebhook } from './saasSettlement.ts';
import { verifySaasMercadoPagoWebhookSignature } from './mercadoPagoSaas.ts';
import { cityUfLabel, requireMunicipio } from './municipios.ts';
import { readDeliveryAddress } from './recipientAddress.ts';
import { findSecretProblems } from './secretCheck.ts';
import { receiveCspReports, useProductionHeaders } from './securityHeaders.ts';
import { makeServerId } from './serverIds.ts';
import { recordPlatformAction } from './platformAudit.ts';
import { assertSecondFactor, hasSecondFactor, isSecondFactorRequired, saveSecondFactorRequired } from './platformSecurity.ts';
import { sendPage, servePublicPages } from './publicPages.ts';
import { blockSuspiciousRequests, clientKey, limitRequestRate, rejectUnsafeBody } from './requestGuard.ts';
import { isStaticFilePath, serveImages, setImageCache } from './staticImages.ts';
import { transferStock } from './stockTransfer.ts';
import { categoriesRef, toCategories, writeCategories } from './storeCategories.ts';
import { countSeats, readTeam } from './storeTeam.ts';

function extractRequestOrigin(req: Request): string {
  const rawProto = String(req.header('x-forwarded-proto') || req.protocol || 'http')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const proto = rawProto === 'https' ? 'https' : 'http';
  const rawHost = String(req.header('x-forwarded-host') || req.get('host') || '')
    .split(',')[0]
    .trim();
  if (/^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(rawHost)) {
    return `${proto}://${rawHost}`;
  }
  return 'http://localhost:3000';
}

interface RequestWithCorrelation extends Request {
  correlationId?: string;
  rawBody?: Buffer;
}

const VALID_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const VALID_IDEMPOTENCY_RE = /^[a-zA-Z0-9_-]{8,128}$/;

/** Quem recebe os contatos da página de planos. Só o administrador geral vê; vazio quando não foi configurado. */
const contactDestination = () => (process.env.CAMPOPET_CONTACT_EMAIL || '').trim().toLowerCase();

/** O que o cliente vê do próprio pedido: lote, conferência e dados da nota são da loja. */
function orderForCustomer(id: string, order: Omit<StoreOrder, 'id'>): StoreOrder {
  const items = parseOrderLineItems(order.itemsPayload).map(({ variantId, productId, productName, label, qty, unitPrice, isBulk }) => ({
    variantId, productId, productName, label, qty, unitPrice, isBulk,
  }));
  return {
    id,
    orderNumber: order.orderNumber,
    customerUid: order.customerUid,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    fulfillmentType: order.fulfillmentType,
    deliveryAddress: order.deliveryAddress,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    mpCheckoutUrl: order.mpCheckoutUrl,
    mpQrCode: order.mpQrCode,
    mpQrCodeBase64: order.mpQrCodeBase64,
    status: order.status,
    itemsSummary: order.itemsSummary,
    itemsPayload: JSON.stringify(items),
    itemCount: order.itemCount,
    subtotalBrl: order.subtotalBrl,
    discountBrl: order.discountBrl,
    totalBrl: order.totalBrl,
    isRecurring: order.isRecurring,
    frequencyDays: order.frequencyDays,
    isDemoShowcase: order.isDemoShowcase,
    orderDate: order.orderDate,
  };
}

/** Sem índice composto, a consulta não vem em ordem: lê bastante e mostra os mais novos. */
const MY_ORDERS_READ = 300;
const MY_ORDERS_SHOWN = 30;

/** Número de venda com data: quatro dígitos aleatórios sozinhos se repetiam em poucas centenas de vendas. */
function makeOrderNumber(prefix: 'PDV' | 'PED', isoDate: string): string {
  const suffix = crypto.randomInt(0, 36 ** 4).toString(36).toUpperCase().padStart(4, '0');
  return `${prefix}-${isoDate.slice(2).replace(/-/g, '')}-${suffix}`;
}

/** Valor em reais vindo do cliente; `null` quando não é um número utilizável. */
function parseMoneyInput(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) && Math.abs(value) <= 10_000_000 ? roundBrl(value) : null;
}

/** Venda guardada sem internet vale com a data do cupom por este prazo. */
const OFFLINE_SALE_DAYS = 30;

/** Quando a venda aconteceu, se foi feita sem internet. O relógio do aparelho pode estar adiantado. */
function offlineSaleTime(raw: unknown): Date | null {
  const time = typeof raw === 'string' ? Date.parse(raw) : NaN;
  if (Number.isNaN(time)) return null;
  const now = Date.now();
  return new Date(now - time > OFFLINE_SALE_DAYS * 86_400_000 ? now : Math.min(time, now));
}

const PDV_PAYMENT_METHODS = ['dinheiro', 'pix', 'debito', 'credito', 'crediario'] as const;
const FINANCIAL_PAYMENT_METHODS = [...PDV_PAYMENT_METHODS, 'boleto'] as const;
const SETTLE_PAYMENT_LABELS = { dinheiro: 'dinheiro', pix: 'Pix', debito: 'débito', credito: 'crédito', boleto: 'boleto' };
const SETTLE_PAYMENT_METHODS = Object.keys(SETTLE_PAYMENT_LABELS) as Array<keyof typeof SETTLE_PAYMENT_LABELS>;
const ONLINE_PAYMENT_METHODS = ['pix', 'cartao', 'dinheiro', 'debito', 'boleto'] as const;

function sendErrorResponse(
  res: Response,
  err: unknown,
  fallbackCode: string,
  fallbackMessage: string,
  correlationId: string,
) {
  if (err instanceof EntitlementError) {
    res.status(403).json({
      error: err.code,
      message: err.message,
      upgradePlanId: err.details.upgradePlanId,
      addonId: err.details.addonId,
      current: err.details.current,
      limit: err.details.limit,
      correlationId,
    });
    return;
  }
  if (err instanceof OrderValidationError) {
    res.status(err.statusCode).json({
      error: err.code,
      message: err.message,
      correlationId,
    });
    return;
  }
  const typedErr = err as Error & {
    statusCode?: number;
    code?: string | number;
    sefazCode?: string;
    recoverable?: boolean;
    document?: unknown;
  };
  const statusCode =
    typeof typedErr?.statusCode === 'number' && typedErr.statusCode >= 400 && typedErr.statusCode <= 599
      ? typedErr.statusCode
      : 500;
  // Os erros do próprio sistema têm um código como FISCAL_NOTE_UNANSWERED e dizem à loja o que fazer.
  const ownCode = typeof typedErr?.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(typedErr.code) ? typedErr.code : '';
  const isInternal = statusCode >= 500 && !(ownCode && typedErr.statusCode);
  if (statusCode >= 500) {
    logStructured('error', 'api.error_5xx', correlationId, {
      statusCode,
      fallbackCode,
      errorName: err instanceof Error ? err.name : typeof err,
      errorCode: typedErr?.code === undefined ? undefined : String(typedErr.code),
      errorMessage: err instanceof Error ? err.message : String(err || fallbackMessage),
      ...(typedErr?.sefazCode ? { sefazCode: typedErr.sefazCode } : {}),
    });
  }
  if (isInternal) {
    // O texto de uma falha interna vem do Google ou do próprio Node: fica no registro, não na tela.
    res.status(statusCode).json({ error: fallbackCode, message: fallbackMessage, correlationId });
    return;
  }
  res.status(statusCode).json({
    error: typedErr.code || (statusCode === 401 || statusCode === 403 ? 'FORBIDDEN' : fallbackCode),
    message: err instanceof Error ? err.message : fallbackMessage,
    ...(typedErr.sefazCode ? { sefazCode: typedErr.sefazCode } : {}),
    ...(typedErr.recoverable !== undefined ? { recoverable: typedErr.recoverable } : {}),
    ...(typedErr.document ? { document: typedErr.document } : {}),
    correlationId,
  });
}

function accessError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode });
}

/** Quem entrou, na loja pedida. `role` fica vazio para quem não é da equipe. */
async function identifyCaller(caller: DecodedIdToken, storeId: string, allowSuspended: boolean) {
  if (!caller.email_verified) throw accessError(403, 'E-mail não verificado.');

  const [storeSnap, userSnap] = await Promise.all([
    adminDb.doc(`stores/${storeId}`).get(),
    adminDb.doc(`users/${caller.uid}`).get(),
  ]);
  if (!storeSnap.exists) throw accessError(404, 'Loja não encontrada.');

  const store = { ...(storeSnap.data() as Omit<StoreTenant, 'id'>), id: storeSnap.id };
  if (store.status === 'suspended' && !allowSuspended) {
    throw accessError(403, 'Loja temporariamente suspensa.');
  }

  const profile = userSnap.exists ? (userSnap.data() as Partial<UserProfile>) : null;
  const email = (caller.email || '').trim().toLowerCase();
  const isDemoStore =
    store.isDemo === true &&
    (storeId === 'demo_campopet' || store.organizationId === 'org_demo_campopet');
  const isPlatformAdmin = isSuperAdmin(caller, profile);
  if (isPlatformAdmin && !isDemoStore) {
    throw accessError(403, 'Administrador Geral não tem acesso operacional a lojas assinantes.');
  }
  if (isPlatformAdmin) await assertSecondFactor(caller);

  const role = isPlatformAdmin ? 'admin' : await staffRole(profile, store);
  const guestName = isPlatformAdmin ? 'Apresentação CampoPet' : role ? 'Usuário CampoPet' : '';
  return {
    store,
    role,
    isDemoStore,
    email,
    displayName: profile?.displayName || (role ? email || guestName : ''),
  };
}

/**
 * A permissão vem do token da conta ou do cadastro ativo de administrador geral. Nenhum e-mail fixo dá acesso.
 * O token vale até 1 hora depois de o acesso ser tirado: o cadastro inativo recusa antes.
 */
function isSuperAdmin(caller: DecodedIdToken, profile: Partial<UserProfile> | null): boolean {
  if (profile?.active === false) return false;
  return caller.super_admin === true || (profile?.active === true && profile.role === 'super_admin');
}

async function resolveCallerAccess(
  caller: DecodedIdToken,
  storeId: string,
  options: { allowSuspended?: boolean } = {},
): Promise<CallerAccessResult> {
  const { store, role, isDemoStore, displayName, email } = await identifyCaller(caller, storeId, options.allowSuspended === true);
  if (role) return { effectiveRole: role, displayName, store };
  if (isDemoStore) {
    return { effectiveRole: 'customer', displayName: displayName || email || 'Cliente Demonstração', store };
  }
  throw accessError(403, 'Usuário sem vínculo ativo com esta loja.');
}

/**
 * Permite que qualquer cliente autenticado (e-mail verificado) faça pedidos,
 * consulte seus próprios pedidos e gere pagamento em uma loja pública ativa.
 * Mantém o isolamento operacional (super_admin não opera lojas assinantes).
 */
async function resolveStorefrontCustomerAccess(caller: DecodedIdToken, storeId: string): Promise<CallerAccessResult> {
  const { store, role, displayName, email } = await identifyCaller(caller, storeId, false);
  return {
    effectiveRole: role || 'customer',
    displayName: displayName || email.split('@')[0] || 'Cliente CampoPet',
    store,
  };
}

async function restoreOrderStockInTx(
  tx: FirebaseFirestore.Transaction,
  storeId: string,
  orderId: string,
  order: StoreOrder,
  actorUid: string,
  actorName: string,
  reason: string,
): Promise<void> {
  if (order.stockRestored) return;
  const lineItems = parseOrderLineItems(order.itemsPayload);
  if (lineItems.length === 0) {
    if (isCounterSale(order)) {
      throw new OrderValidationError(
        'SALE_ITEMS_UNREADABLE',
        'Não deu para ler os itens desta venda, e o estoque não voltaria. Nada foi desfeito: acerte o saldo em Estoque & Lotes e registre a devolução do dinheiro no caixa.',
        409,
      );
    }
    // Pedidos antigos com muitos itens foram gravados cortados: o estorno precisa ser manual.
    logStructured('error', 'orders.stock_restore_failed', newCorrelationId(), { storeId, orderId });
    return;
  }

  const variantRefs = lineItems.map((l) =>
    adminDb.doc(`stores/${storeId}/productVariants/${l.variantId}`),
  );
  const lots = lineItems.flatMap((line) => line.lots ?? []);
  const [variantSnaps, lotSnaps] = await Promise.all([
    tx.getAll(...variantRefs),
    lots.length > 0 ? tx.getAll(...lots.map((lot) => adminDb.doc(`stores/${storeId}/batches/${lot.batchId}`))) : [],
  ]);
  lotSnaps.forEach((snap, idx) => {
    if (!snap.exists) return;
    const lot = snap.data() as ProductBatch;
    tx.update(snap.ref, {
      quantity: roundQty3(Number(lot.quantity || 0) + lots[idx].qty),
      status: lot.status === 'esgotado' ? 'ativo' : lot.status,
      updatedAt: FieldValue.serverTimestamp(),
    });
  });

  variantSnaps.forEach((snap, idx) => {
    if (!snap.exists) return;
    const line = lineItems[idx];
    const current = snap.data() as ProductVariant;
    const previousQty = Number(current.stockQty || 0);
    const returnedQty = Number(line.stockTaken ?? line.qty ?? 0);
    const newQty = roundQty3(previousQty + returnedQty);
    tx.update(snap.ref, {
      stockQty: newQty,
      updatedAt: FieldValue.serverTimestamp(),
    });
    const movRef = adminDb.doc(
      `stores/${storeId}/stockMovements/${makeServerId('mov')}`,
    );
    tx.set(movRef, {
      variantId: line.variantId,
      productId: line.productId,
      productName: line.productName,
      variantLabel: line.label,
      batchId: '',
      batchCode: '',
      movementType: 'estorno_cancelamento',
      quantityDelta: returnedQty,
      previousQty,
      newQty,
      reason: `${reason} (${order.orderNumber})`.slice(0, 240),
      nfeKey: '',
      actorUid,
      actorName: actorName.slice(0, 120),
      createdAt: FieldValue.serverTimestamp(),
    });
  });

  tx.update(adminDb.doc(`stores/${storeId}/orders/${orderId}`), {
    stockRestored: true,
  });
}

export interface ServerPublicCatalogCache<T> {
  getOrLoad(
    storeId: string,
    loader: () => Promise<T>,
    options?: { resolveTtlMs?: (value: T) => number | undefined },
  ): Promise<{ value: T; cacheStatus: 'HIT' | 'MISS' | 'COALESCED' }>;
  invalidate(storeId?: string): void;
  size(): number;
}

export function createPublicCatalogCache<T>(options?: {
  baseTtlMs?: number;
  jitterRatio?: number;
  maxEntries?: number;
}): ServerPublicCatalogCache<T> {
  const baseTtlMs = options?.baseTtlMs ?? 30_000;
  const jitterRatio = options?.jitterRatio ?? 0.2;
  const maxEntries = options?.maxEntries ?? 250;

  const entries = new Map<string, { value: T; expiresAt: number; version: number }>();
  const inFlight = new Map<string, Promise<T>>();
  const versions = new Map<string, number>();

  const nextVersion = (storeId: string) => versions.get(storeId) ?? 0;
  const computeTtl = (overrideMs?: number) => {
    const base = overrideMs ?? baseTtlMs;
    const spread = base * jitterRatio;
    return Math.max(1_000, Math.round(base + (Math.random() * 2 - 1) * spread));
  };

  return {
    async getOrLoad(
      storeId: string,
      loader: () => Promise<T>,
      loadOptions?: { resolveTtlMs?: (value: T) => number | undefined },
    ) {
      const now = Date.now();
      const cached = entries.get(storeId);
      if (cached && cached.expiresAt > now) {
        entries.delete(storeId);
        entries.set(storeId, cached);
        return { value: cached.value, cacheStatus: 'HIT' };
      }
      if (cached) {
        entries.delete(storeId);
      }

      const active = inFlight.get(storeId);
      if (active) {
        const value = await active;
        return { value, cacheStatus: 'COALESCED' };
      }

      const startVersion = nextVersion(storeId);
      const flightRef: { current: Promise<T> | null } = { current: null };
      const promise = (async () => {
        try {
          const loaded = await loader();
          // Only store if no write invalidated this store while loading.
          if (nextVersion(storeId) === startVersion) {
            if (entries.size >= maxEntries && !entries.has(storeId)) {
              const oldest = entries.keys().next().value;
              if (oldest !== undefined) entries.delete(oldest);
            }
            const customTtl = loadOptions?.resolveTtlMs?.(loaded);
            entries.set(storeId, {
              value: loaded,
              expiresAt: Date.now() + computeTtl(customTtl),
              version: startVersion,
            });
          }
          return loaded;
        } finally {
          if (flightRef.current && inFlight.get(storeId) === flightRef.current) {
            inFlight.delete(storeId);
          }
        }
      })();
      flightRef.current = promise;

      inFlight.set(storeId, promise);
      const value = await promise;
      return { value, cacheStatus: 'MISS' };
    },
    invalidate(storeId?: string) {
      if (!storeId) {
        entries.clear();
        inFlight.clear();
        for (const [k, v] of versions.entries()) {
          versions.set(k, v + 1);
        }
        return;
      }
      entries.delete(storeId);
      versions.set(storeId, nextVersion(storeId) + 1);
      inFlight.delete(storeId);
    },
    size() {
      return entries.size;
    },
  };
}

interface CachedPublicCatalogEntry {
  kind: 'ok';
  jsonBuf: Buffer;
  gzipBuf: Buffer;
  etag: string;
}

type PublicCatalogCacheItem =
  | CachedPublicCatalogEntry
  | { kind: 'not_found' }
  | { kind: 'suspended' };

export function createApiApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  // Quantos intermediários ficam na frente do servidor. Com Cloudflare ou outro WAF na frente do Cloud Run, são 2.
  app.set('trust proxy', Math.max(1, Number(process.env.TRUSTED_PROXY_HOPS) || 1));
  if (process.env.NODE_ENV === 'production') useProductionHeaders(app);

  const publicCatalogCache = createPublicCatalogCache<PublicCatalogCacheItem>({
    baseTtlMs: 30_000,
    jitterRatio: 0.2,
    maxEntries: 250,
  });

  // Correlation ID + sampled fast-path HTTP logging (zero PII)
  app.use((req: RequestWithCorrelation, res: Response, next: NextFunction) => {
    const incomingCid = req.header('x-correlation-id');
    const correlationId =
      incomingCid && /^[a-zA-Z0-9_-]{6,64}$/.test(incomingCid)
        ? incomingCid
        : newCorrelationId();
    req.correlationId = correlationId;
    res.setHeader('X-Correlation-Id', correlationId);

    const isApi = req.path.startsWith('/api');
    if (isApi && req.method === 'GET' && !req.path.startsWith('/api/public/')) {
      res.setHeader('Cache-Control', 'no-store');
    }

    if (isApi) {
      const start = performance.now();
      res.on('finish', () => {
        logHttpRequest({
          correlationId,
          method: req.method,
          path: req.path,
          statusCode: res.statusCode,
          durationMs: Math.round(performance.now() - start),
        });
      });
    }
    next();
  });

  app.use(blockSuspiciousRequests());
  app.use('/api', limitRequestRate());
  receiveCspReports(app);

  app.use('/api', recordAccess);
  app.use(
    '/api',
    express.json({
      limit: '4mb',
      verify: (req, _res, buf) => {
        // Só a conferência de assinatura dos webhooks usa o corpo original.
        if (/webhook/.test(req.url || '')) (req as RequestWithCorrelation).rawBody = Buffer.from(buf);
      },
    }),
  );

  // Sem isto, corpo quebrado ou grande demais responderia com uma página de erro que as telas não sabem ler.
  app.use((err: Error & { type?: string; status?: number }, req: RequestWithCorrelation, res: Response, next: NextFunction) => {
    if (!err.type?.startsWith('entity.') && !err.type?.startsWith('request.') && !err.type?.startsWith('encoding.')) return next(err);
    const isTooLarge = err.type === 'entity.too.large';
    res.status(err.status || 400).json({
      error: isTooLarge ? 'BODY_TOO_LARGE' : 'INVALID_BODY',
      message: isTooLarge ? 'O arquivo ou texto enviado é grande demais.' : 'O pedido chegou incompleto. Tente de novo.',
      correlationId: req.correlationId || newCorrelationId(),
    });
  });

  app.use('/api', rejectUnsafeBody);

  // 1. Health check explicito
  app.get('/api/health', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    const deep = req.query.deep === 'true';
    const started = performance.now();

    if (!deep) {
      res.status(200).json({
        status: 'ok',
        service: 'campopet-saas-api',
        projectId: FIREBASE_PROJECT_ID,
        databaseId: FIRESTORE_DATABASE_ID,
        billingProvider: 'mercadopago_saas',
        fiscalProvider: 'sefaz',
        uptimeSec: Math.round(process.uptime()),
        correlationId,
      });
      return;
    }

    try {
      let timer: NodeJS.Timeout | undefined;
      const tooLong = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Firestore não respondeu em 5 segundos')), 5_000);
      });
      await Promise.race([adminDb.doc('test/connection').get(), tooLong]).finally(() => clearTimeout(timer));
      res.status(200).json({
        status: 'ok',
        firestore: 'reachable',
        billingProvider: 'mercadopago_saas',
        fiscalProvider: 'sefaz',
        latencyMs: Math.round(performance.now() - started),
        correlationId,
      });
    } catch (err) {
      logStructured('error', 'health.deep_failed', correlationId, {
        errorMessage: err instanceof Error ? err.message : 'unknown',
      });
      res.status(503).json({
        status: 'degraded',
        firestore: 'error',
        latencyMs: Math.round(performance.now() - started),
        correlationId,
      });
    }
  });

  // 2. Webhook Mercado Pago SaaS (Assinaturas e Faturas da plataforma CampoPet)
  app.post('/api/webhooks/mercadopago', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    const body = (req.body || {}) as {
      id?: string | number;
      type?: string;
      action?: string;
      data?: { id?: string | number; payment_id?: string | number };
    };

    const eventType = String(body.type || body.action || req.query.topic || '').toLowerCase();
    const resourceId = String(req.query['data.id'] || body.data?.id || req.query.id || '').trim();

    // Contestação no cartão: o número do aviso é o da contestação, e o do pagamento vem ao lado.
    const isChargeback = eventType.includes('chargeback');
    const isBillingEvent =
      isChargeback ||
      eventType.includes('payment') ||
      eventType.includes('preapproval') ||
      eventType.includes('subscription');

    if (!resourceId || (eventType && !isBillingEvent)) {
      res.status(200).json({
        ok: true,
        ignored: true,
        reason: 'non_billing_event',
        correlationId,
      });
      return;
    }

    const validSig = verifySaasMercadoPagoWebhookSignature({
      xSignature: req.header('x-signature'),
      xRequestId: req.header('x-request-id'),
      dataId: resourceId,
    });
    if (!validSig) {
      res.status(401).json({
        error: 'INVALID_WEBHOOK_SIGNATURE',
        message: 'Assinatura x-signature inválida.',
        correlationId,
      });
      return;
    }

    try {
      const paymentId = String(body.data?.payment_id || '').trim();
      const result = await processSaasWebhook(
        isChargeback ? { eventType: 'payment', resourceId: paymentId || resourceId, correlationId } : { eventType, resourceId, correlationId },
      );
      res.status(200).json({ ok: true, ...result, correlationId });
    } catch (err) {
      logStructured('error', 'saas_webhook.error', correlationId, {
        errorMessage: err instanceof Error ? err.message : 'unknown',
      });
      res.status(500).json({ error: 'WEBHOOK_FAILED', correlationId });
    }
  });

  // 2b. Rotas fiscais e de pagamento, em módulos próprios
  const routeContext: RouteContext = {
    validIdRe: VALID_ID_RE,
    validIdempotencyRe: VALID_IDEMPOTENCY_RE,
    extractRequestOrigin,
    sendErrorResponse,
    resolveCallerAccess,
    requireSuperAdmin: requireSuperAdminCaller,
    resolveStorefrontCustomerAccess,
    invalidatePublicCatalogCache: (id?: string) => publicCatalogCache.invalidate(id),
  };
  registerFiscalRoutes(app, routeContext);
  registerPushRoutes(app, routeContext);
  registerPurchaseRoutes(app, routeContext);
  registerTaxRoutes(app, routeContext);
  registerTeamRoutes(app, routeContext);
  registerCreditRoutes(app, routeContext);
  registerPaymentRoutes(app, routeContext);
  registerContractRoutes(app, routeContext);

  // 3. Organizacao, Assinatura, Quotas & Faturamento SaaS
  app.get('/api/org/billing', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await verifyBearerToken(req.headers.authorization);
      const storeId = String(req.query.storeId || '').trim();
      if (!VALID_ID_RE.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }

      const { store, effectiveRole } = await resolveCallerAccess(decoded, storeId, { allowSuspended: true });
      // A loja suspensa só mostra o plano a quem pode pagar ou cancelar.
      if (store.status === 'suspended' && effectiveRole !== 'admin') {
        res.status(403).json({ error: 'FORBIDDEN', message: 'Loja temporariamente suspensa.', correlationId });
        return;
      }
      // Cliente da loja virtual não vê nada da empresa. Da equipe, só o dono vê cobranças, preço e filiais.
      if (effectiveRole === 'customer' && !store.isDemo) {
        res.status(403).json({ error: 'FORBIDDEN', message: 'Só a equipe da loja vê o plano.', correlationId });
        return;
      }
      const isManaging = store.isDemo || can(effectiveRole, 'ownStore');
      if (req.query.check === '1' && isManaging && store.organizationId) await refreshOpenInvoices(store.organizationId, correlationId);

      const state = await ensureOrganizationStateForStore(storeId);
      const quotas = computeEffectiveQuotas(state.subscription);

      const [invoices, contracts, team, storeDocs] = await Promise.all([
        isManaging
          ? adminDb
              .collection(`organizations/${state.organization.id}/invoices`)
              .orderBy('issuedAt', 'desc')
              .limit(20)
              .get()
              .then((s) => s.docs)
          : [],
        effectiveRole === 'admin' && !store.isDemo ? listContracts(state.organization.id) : [],
        isManaging || can(effectiveRole, 'team') ? readTeam(state.organization.id, storeId) : null,
        isManaging
          ? adminDb
              .collection('stores')
              .where('organizationId', '==', state.organization.id)
              .limit(30)
              .get()
              .then((s) => s.docs)
          : [],
      ]);
      const activeStores = storeDocs
        .map((d) => ({ ...(d.data() as Omit<StoreTenant, 'id'>), id: d.id }))
        .filter((s) => s.status !== 'suspended');
      // O resto da equipe precisa saber se o plano está em dia, e não quanto a empresa paga nem os dados do dono.
      const { id, name, slug, isDemo, pricingMode } = state.organization;
      const {
        monthlyRecurringBrl, addonsBrl, endRequest, replaced, mpPreapprovalId, mpLastPaymentId, preapprovalsToCancel, contractId, chainId,
        ...planOnly
      } = state.subscription;

      res.status(200).json({
        organization: isManaging ? state.organization : { id, name, slug, isDemo, pricingMode },
        // O aviso de vencimento só precisa saber se há cobrança automática no cartão, não qual é.
        subscription: isManaging ? state.subscription : { ...planOnly, mpPreapprovalId: maskApiKey(mpPreapprovalId) },
        usage: team ? { ...state.usage, activeUsersCount: countSeats(team) } : state.usage,
        quotas: {
          ...quotas,
          features: Array.from(quotas.features),
        },
        invoices: invoices.map((d) => {
          const invoice = { ...(d.data() as BillingInvoice), id: d.id };
          return canWithdraw(invoice) ? { ...invoice, withdrawUntil: withdrawalDeadline(String(invoice.paidAt)) } : invoice;
        }),
        contracts,
        isStoreSuspended: store.status === 'suspended',
        suspensionReason: store.status === 'suspended' ? store.suspensionReason || '' : '',
        stores: isManaging ? activeStores : [{ id: storeId, name: store.name }],
        transferTargets: activeStores.filter((s) => s.id !== storeId).map(({ id, name }) => ({ id, name })),
        correlationId,
      });
    } catch (err) {
      sendErrorResponse(res, err, 'BILLING_LOAD_ERROR', 'Falha ao carregar plano.', correlationId);
    }
  });

  app.post('/api/billing/confirm-sandbox', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await verifyBearerToken(req.headers.authorization);
      const body = (req.body || {}) as {
        storeId?: string;
        invoiceId?: string;
      };
      const storeId = String(body.storeId || '').trim();
      const invoiceId = String(body.invoiceId || '').trim();
      if (!VALID_ID_RE.test(storeId) || !VALID_ID_RE.test(invoiceId)) {
        res.status(400).json({ error: 'INVALID_INPUT', correlationId });
        return;
      }

      const access = await resolveCallerAccess(decoded, storeId);
      if (access.effectiveRole !== 'admin') {
        res.status(403).json({ error: 'FORBIDDEN', correlationId });
        return;
      }

      const { organization } = await ensureOrganizationStateForStore(storeId, access.store);
      await confirmSimulatedInvoice({ organizationId: organization.id, store: access.store, invoiceId });
      const { subscription } = await ensureOrganizationStateForStore(storeId, access.store);

      res.status(200).json({ ok: true, subscription, correlationId });
    } catch (err) {
      sendErrorResponse(res, err, 'SANDBOX_CONFIRM_ERROR', 'Falha ao ativar plano.', correlationId);
    }
  });

  app.post(
    '/api/billing/simulate-demo-plan',
    async (req: RequestWithCorrelation, res: Response) => {
      const correlationId = req.correlationId || newCorrelationId();
      try {
        const decoded = await verifyBearerToken(req.headers.authorization);
        const body = (req.body || {}) as {
          storeId?: string;
          planId?: PlanId;
          status?: 'active' | 'trialing';
          billingCycle?: BillingCycle;
          addons?: Partial<Record<AddonId, number>>;
        };
        const storeId = String(body.storeId || '').trim();
        if (!VALID_ID_RE.test(storeId)) {
          res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
          return;
        }
        const access = await resolveCallerAccess(decoded, storeId);
        if (!access.store.isDemo || access.effectiveRole !== 'admin') {
          res.status(403).json({
            error: 'FORBIDDEN',
            message: 'A troca livre de plano existe apenas na loja de demonstração.',
            correlationId,
          });
          return;
        }

        const { organization } = await ensureOrganizationStateForStore(storeId, access.store);
        const planId: PlanId =
          body.planId === 'starter' || body.planId === 'pro' ? body.planId : 'essential';
        const billingCycle: BillingCycle =
          body.billingCycle === 'annual' ? 'annual' : 'monthly';
        const status = body.status === 'trialing' ? 'trialing' : 'active';
        const sanitizedAddons: Partial<Record<AddonId, number>> = {};
        if (body.addons && typeof body.addons === 'object') {
          for (const key of [
            'addon_fiscal',
            'addon_extra_register',
            'addon_extra_store',
          ] as AddonId[]) {
            const rawQty = Number(body.addons[key] || 0);
            if (Number.isFinite(rawQty) && rawQty > 0) {
              sanitizedAddons[key] = Math.min(10, Math.floor(rawQty));
            }
          }
        }

        const sub = await activateDemoPlan({
          organizationId: organization.id,
          targetPlanId: planId,
          billingCycle,
          addons: sanitizedAddons,
        });

        const todayIso = todayIsoDate();
        const trialEndIso = addDaysIsoDate(todayIso, 20);

        if (status === 'trialing') {
          await adminDb.doc(`organizations/${organization.id}/subscriptions/current`).update({
            status: 'trialing',
            effectivePlanId: 'essential',
            trialStartsAt: todayIso,
            trialEndsAt: trialEndIso,
          });
          invalidateOrganizationEntitlementCache(organization.id);
          sub.status = 'trialing';
          sub.effectivePlanId = 'essential';
          sub.trialStartsAt = todayIso;
          sub.trialEndsAt = trialEndIso;
        }

        // Provisiona ou alterna 2a filial demo (CampoPet Filial Sul) quando em Pro ou Add-on Loja
        if (access.store.isDemo) {
          const wantsMultiStore =
            planId === 'pro' || Number(sanitizedAddons.addon_extra_store || 0) > 0;
          const branchId = 'demo_campopet_filial2';
          const branchRef = adminDb.doc(`stores/${branchId}`);
          const branchSnap = await branchRef.get();

          if (wantsMultiStore) {
            if (!branchSnap.exists) {
              await branchRef.set({
                organizationId: organization.id,
                name: 'CampoPet Filial Sul — Demo',
                cityUf: 'Ribeirão Preto / SP',
                status: 'active',
                plan: planId,
                ownerName: access.store.ownerName,
                ownerEmail: access.store.ownerEmail,
                contactPhone: '(16) 99000-0002',
                maxUsers: planId === 'pro' ? 500 : 10,
                cnpj: '12.345.678/0002-71',
                stateRegistration: '582.110.442.208',
                taxRegime: 'simples_nacional',
                hasA1Certificate: false,
                nfceSerie: '002',
                nfceNextNumber: 1,
                nfeSerie: '002',
                nfeNextNumber: 1,
                isDemo: true,
                createdByUid: decoded.uid,
                createdAt: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp(),
              });
            } else {
              await branchRef.update({
                organizationId: organization.id,
                status: 'active',
                plan: planId,
                isDemo: true,
                updatedAt: FieldValue.serverTimestamp(),
              });
            }

            // Garante dados iniciais na Filial Sul para navegação e transferências entre unidades
            const existingBranchProds = await adminDb
              .collection(`stores/${branchId}/products`)
              .limit(1)
              .get();
            if (existingBranchProds.empty) {
              const [srcSettings, srcCats, srcProds, srcVars, srcBatches] = await Promise.all([
                adminDb.doc('stores/demo_campopet/settings/main').get(),
                adminDb.collection('stores/demo_campopet/catalogCategories').limit(20).get(),
                adminDb.collection('stores/demo_campopet/products').limit(25).get(),
                adminDb.collection('stores/demo_campopet/productVariants').limit(50).get(),
                adminDb.collection('stores/demo_campopet/batches').limit(30).get(),
              ]);

              const batchWrite = adminDb.batch();
              batchWrite.set(adminDb.doc(`stores/${branchId}/settings/main`), {
                ...(srcSettings.exists ? srcSettings.data() : {}),
                storeName: 'CampoPet Filial Sul — Demo',
                cityUf: 'Ribeirão Preto / SP',
                cnpj: '12.345.678/0002-71',
                stateRegistration: '582.110.442.208',
                updatedByUid: decoded.uid,
                createdAt: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp(),
              });

              for (const d of srcCats.docs) {
                batchWrite.set(adminDb.doc(`stores/${branchId}/catalogCategories/${d.id}`), d.data());
              }
              for (const d of srcProds.docs) {
                batchWrite.set(adminDb.doc(`stores/${branchId}/products/${d.id}`), d.data());
              }
              for (const d of srcVars.docs) {
                const v = d.data() as ProductVariant;
                const branchQty = v.isBulk ? 12 : Math.max(2, Math.floor((v.stockQty || 6) * 0.4));
                batchWrite.set(adminDb.doc(`stores/${branchId}/productVariants/${d.id}`), {
                  ...v,
                  stockQty: branchQty,
                  reservedQty: 0,
                });
              }
              for (const d of srcBatches.docs) {
                const b = d.data() as ProductBatch;
                batchWrite.set(adminDb.doc(`stores/${branchId}/batches/${d.id}`), {
                  ...b,
                  quantity: Math.max(1, Math.floor((b.quantity || 4) * 0.5)),
                });
              }
              await batchWrite.commit();
            }

            const activeStores = await countActiveStores(organization.id);
            await adminDb.doc(`organizations/${organization.id}/usageMeters/current`).set(
              {
                activeStoresCount: Math.max(2, activeStores),
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
          } else {
            if (branchSnap.exists) {
              await branchRef.update({
                status: 'suspended',
                updatedAt: FieldValue.serverTimestamp(),
              });
            }
            const activeStores = await countActiveStores(organization.id);
            await adminDb.doc(`organizations/${organization.id}/usageMeters/current`).set(
              {
                activeStoresCount: Math.max(1, activeStores),
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
          }
          await seedDemoSaasWorkspaceOnServer(
            storeId,
            organization.id,
            decoded.uid,
            access.displayName,
            false,
          );
        }

        res.status(200).json({ ok: true, subscription: sub, correlationId });
      } catch (err) {
        sendErrorResponse(res, err, 'DEMO_PLAN_ERROR', 'Erro ao alternar plano demo.', correlationId);
      }
    },
  );

  async function countActiveStores(organizationId: string): Promise<number> {
    const { docs } = await adminDb.collection('stores').where('organizationId', '==', organizationId).get();
    return docs.filter((doc) => doc.data().status !== 'suspended').length;
  }

  async function seedDemoSaasWorkspaceOnServer(
    storeId: string,
    orgId: string,
    actorUid: string,
    actorName: string,
    forceReset: boolean,
  ): Promise<void> {
    const todayIso = todayIsoDate();
    const addDays = (delta: number) => addDaysIsoDate(todayIso, delta);

    const [finSnap, fiscSnap, regSnap, trfSnap] = await Promise.all([
      adminDb.collection(`stores/${storeId}/financialEntries`).limit(1).get(),
      adminDb.collection(`stores/${storeId}/fiscalDocuments`).limit(1).get(),
      adminDb
        .collection(`stores/${storeId}/registerSessions`)
        .where('status', '==', 'open')
        .limit(1)
        .get(),
      adminDb.collection(`organizations/${orgId}/stockTransfers`).limit(1).get(),
    ]);

    const writes: Promise<unknown>[] = [];

    if (forceReset || finSnap.empty) {
      const sampleEntries: Array<Omit<FinancialEntry, 'createdAt' | 'updatedAt'>> = [
        {
          id: 'fin_demo_01',
          organizationId: orgId,
          storeId,
          type: 'pagar',
          category: 'Compra de Mercadorias',
          description: 'Boleto NF-e 48291 · NutriCampo Distribuidora',
          counterpartyName: 'NutriCampo Distribuidora',
          paymentMethod: 'boleto',
          amountBrl: 1185.0,
          dueDate: addDays(5),
          status: 'pendente',
          createdByUid: actorUid,
        },
        {
          id: 'fin_demo_02',
          organizationId: orgId,
          storeId,
          type: 'crediario',
          category: 'Crediário / Caderneta',
          description: 'Sal Mineral + Suplemento Vet-Agri (Sítio Esperança)',
          counterpartyName: 'João Batista Ferreira',
          customerId: 'cust_joao_fazenda',
          paymentMethod: 'crediario',
          amountBrl: 480.0,
          dueDate: addDays(10),
          status: 'pendente',
          createdByUid: actorUid,
        },
        {
          id: 'fin_demo_03',
          organizationId: orgId,
          storeId,
          type: 'crediario',
          category: 'Crediário / Caderneta',
          description: 'Ração CampoForte 15kg na Caderneta (Thor)',
          counterpartyName: 'Mariana Almeida Silva',
          customerId: 'cust_mariana_silva',
          paymentMethod: 'crediario',
          amountBrl: 179.9,
          dueDate: addDays(-2),
          paidAt: todayIso,
          status: 'pago',
          createdByUid: actorUid,
        },
        {
          id: 'fin_demo_04',
          organizationId: orgId,
          storeId,
          type: 'receber',
          category: 'Vendas Pix / Balcão',
          description: 'Fechamento PDV Balcão · Turno Manhã',
          counterpartyName: 'Consumidor Final',
          paymentMethod: 'pix',
          amountBrl: 842.9,
          dueDate: todayIso,
          paidAt: todayIso,
          status: 'pago',
          createdByUid: actorUid,
        },
      ];
      for (const entry of sampleEntries) {
        const { id, ...rest } = entry;
        writes.push(
          adminDb.doc(`stores/${storeId}/financialEntries/${id}`).set({
            ...rest,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          }),
        );
      }
    }

    if (forceReset || fiscSnap.empty) {
      const demoFiscalDocs: Array<Omit<FiscalDocument, 'createdAt' | 'updatedAt'>> = [
        {
          id: 'fisc_demo_nfce_11',
          organizationId: orgId,
          storeId,
          orderOrSaleId: 'ord_demo_1041',
          model: '65',
          serie: '001',
          number: 11,
          status: 'authorized',
          customerName: 'Mariana Almeida Silva',
          customerDocument: '389.412.778-20',
          totalBrl: 261.06,
          accessKey: '35261212345678000190650010000000111000000118',
          protocol: '135260004192881',
          provider: 'sefaz',
          externalId: '',
          danfeSummary: 'NFC-e Nº 11 · Série 001 · Mariana Almeida Silva · R$ 261,06 (Autorizada)',
          environment: 'simulator',
          xmlContent:
            '<?xml version="1.0" encoding="UTF-8"?><nfeProc versao="4.00"><NFe><infNFe Id="NFe35261212345678000190650010000000111000000118" versao="4.00"><ide><mod>65</mod><serie>1</serie><nNF>11</nNF></ide><emit><CNPJ>12345678000190</CNPJ><xNome>CampoPet Modelo Demo</xNome></emit><dest><xNome>Mariana Almeida Silva</xNome></dest><total><ICMSTot><vNF>261.06</vNF></ICMSTot></total></infNFe></NFe></nfeProc>',
          issuedAt: addDays(-1),
        },
        {
          id: 'fisc_demo_nfe_03',
          organizationId: orgId,
          storeId,
          orderOrSaleId: 'venda_b2b_boasafra_03',
          model: '55',
          serie: '001',
          number: 3,
          status: 'authorized',
          customerName: 'Agropecuária Boa Safra Ltda',
          customerDocument: '28.419.500/0001-33',
          totalBrl: 1250.0,
          accessKey: '35261212345678000190550010000000031000000034',
          protocol: '135260004192510',
          provider: 'sefaz',
          externalId: '',
          danfeSummary: 'NF-e Nº 3 · Série 001 · Agropecuária Boa Safra Ltda · R$ 1.250,00 (Autorizada)',
          environment: 'simulator',
          xmlContent:
            '<?xml version="1.0" encoding="UTF-8"?><nfeProc versao="4.00"><NFe><infNFe Id="NFe35261212345678000190550010000000031000000034" versao="4.00"><ide><mod>55</mod><serie>1</serie><nNF>3</nNF></ide><emit><CNPJ>12345678000190</CNPJ><xNome>CampoPet Modelo Demo</xNome></emit><dest><xNome>Agropecuaria Boa Safra Ltda</xNome></dest><total><ICMSTot><vNF>1250.00</vNF></ICMSTot></total></infNFe></NFe></nfeProc>',
          issuedAt: addDays(-3),
        },
      ];
      for (const fd of demoFiscalDocs) {
        const { id, ...rest } = fd;
        writes.push(
          adminDb.doc(`stores/${storeId}/fiscalDocuments/${id}`).set({
            ...rest,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          }),
        );
      }
      writes.push(
        adminDb.doc(`organizations/${orgId}/usageMeters/current`).set(
          {
            fiscalDocumentsCount: 2,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        ),
      );
    }

    if (forceReset || regSnap.empty) {
      const regSession: Omit<RegisterSession, 'id'> = {
        organizationId: orgId,
        storeId,
        registerName: 'Caixa 01 · Balcão Principal',
        operatorUid: actorUid,
        operatorName: actorName || 'Operador Demo',
        status: 'open',
        openingFloatBrl: 150,
        expectedCashBrl: 150,
        totalSalesBrl: 0,
        salesCount: 0,
        openedAt: new Date().toISOString(),
        movements: [],
      };
      writes.push(adminDb.doc(`stores/${storeId}/registerSessions/reg_demo_01`).set(regSession));
      writes.push(
        adminDb.doc(`organizations/${orgId}/usageMeters/current`).set(
          {
            activeRegistersCount: 1,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        ),
      );
    }

    if (forceReset || trfSnap.empty) {
      const demoTransfer: StockTransfer = {
        id: 'trf_demo_01',
        organizationId: orgId,
        sourceStoreId: storeId,
        sourceStoreName: 'CampoPet Modelo — Loja Demonstração',
        targetStoreId: 'demo_campopet_filial2',
        targetStoreName: 'CampoPet Filial Sul — Demo',
        variantId: 'var_racao_15kg',
        productName: 'Ração CampoForte Cães Adultos Frango e Arroz',
        variantLabel: 'Saco 15 kg',
        batchCode: 'CF-2026-A1',
        quantity: 4,
        status: 'completed',
        actorUid,
        actorName: actorName || 'Apresentação CampoPet',
        createdAtIso: new Date().toISOString(),
      };
      writes.push(
        adminDb.doc(`organizations/${orgId}/stockTransfers/trf_demo_01`).set(demoTransfer),
      );
    }

    await Promise.all(writes);
  }

  app.post('/api/demo/bootstrap-saas', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await verifyBearerToken(req.headers.authorization);
      const body = (req.body || {}) as { storeId?: string; forceReset?: boolean };
      const storeId = String(body.storeId || 'demo_campopet').trim();
      if (!VALID_ID_RE.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }
      const access = await resolveCallerAccess(decoded, storeId);
      if (!access.store.isDemo || access.effectiveRole !== 'admin') {
        res.status(403).json({ error: 'FORBIDDEN', correlationId });
        return;
      }
      const state = await ensureOrganizationStateForStore(storeId, access.store);
      await seedDemoSaasWorkspaceOnServer(
        storeId,
        state.organization.id,
        decoded.uid,
        access.displayName,
        Boolean(body.forceReset),
      );
      res.status(200).json({ ok: true, correlationId });
    } catch (err) {
      sendErrorResponse(res, err, 'DEMO_BOOTSTRAP_ERROR', 'Erro ao preparar dados SaaS demo.', correlationId);
    }
  });

  // 4. Controle de Caixa Diario & PDV Offline-First Sync (Starter+)
  app.post('/api/registers/open', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await verifyBearerToken(req.headers.authorization);
      const body = (req.body || {}) as {
        storeId?: string;
        registerName?: string;
        openingFloatBrl?: number;
      };
      const storeId = String(body.storeId || '').trim();
      if (!VALID_ID_RE.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }

      const access = await resolveCallerAccess(decoded, storeId);
      if (!can(access.effectiveRole, 'sell')) {
        res.status(403).json({
          error: 'FORBIDDEN',
          message: 'Seu perfil não tem permissão para abrir caixa PDV.',
          correlationId,
        });
        return;
      }

      const openingFloat = parseMoneyInput(body.openingFloatBrl ?? 0);
      if (openingFloat === null || openingFloat < 0) {
        res.status(400).json({ error: 'INVALID_AMOUNT', message: 'Informe um fundo de troco válido.', correlationId });
        return;
      }

      const registerCheck = { feature: 'register_cash_control', quota: 'activeRegisters', incrementBy: 1 } as const;
      const ent = await assertEntitlementForStore(storeId, registerCheck, access.store);

      const openingFloatBrl = openingFloat;
      const sessionId = makeServerId('reg');
      const nowIso = new Date().toISOString();
      const registerName =
        String(body.registerName || '').trim().slice(0, 60) ||
        `Caixa PDV #${ent.usage.activeRegistersCount + 1}`;

      const openMove: RegisterCashMovement = {
        id: makeServerId('rmov'),
        type: 'abertura',
        amountBrl: openingFloatBrl,
        note: `Abertura com fundo de troco de R$ ${openingFloatBrl.toFixed(2)}`,
        actorUid: decoded.uid,
        actorName: access.displayName,
        createdAtIso: nowIso,
      };

      const session: RegisterSession = {
        id: sessionId,
        organizationId: ent.organization.id,
        storeId,
        registerName,
        operatorUid: decoded.uid,
        operatorName: access.displayName,
        status: 'open',
        openingFloatBrl,
        expectedCashBrl: openingFloatBrl,
        totalSalesBrl: 0,
        salesCount: 0,
        movements: [openMove],
        openedAt: nowIso,
      };

      await adminDb.runTransaction(async (tx) => {
        await assertQuotaInTx(tx, ent.organization.id, ent.subscription, registerCheck);
        tx.set(adminDb.doc(`stores/${storeId}/registerSessions/${sessionId}`), {
          ...session,
          updatedAt: FieldValue.serverTimestamp(),
        });
        tx.update(
          adminDb.doc(`organizations/${ent.organization.id}/usageMeters/current`),
          {
            activeRegistersCount: FieldValue.increment(1),
            updatedAt: FieldValue.serverTimestamp(),
          },
        );
      });

      res.status(201).json({ ok: true, session, correlationId });
    } catch (err) {
      sendErrorResponse(res, err, 'OPEN_REGISTER_ERROR', 'Falha ao abrir caixa PDV.', correlationId);
    }
  });

  app.post(
    '/api/registers/:sessionId/movement',
    async (req: RequestWithCorrelation, res: Response) => {
      const correlationId = req.correlationId || newCorrelationId();
      try {
        const decoded = await verifyBearerToken(req.headers.authorization);
        const sessionId = String(req.params.sessionId || '').trim();
        const body = (req.body || {}) as {
          storeId?: string;
          type?: 'sangria' | 'suprimento';
          amountBrl?: number;
          note?: string;
        };
        const storeId = String(body.storeId || '').trim();
        if (!VALID_ID_RE.test(storeId) || !VALID_ID_RE.test(sessionId)) {
          res.status(400).json({ error: 'INVALID_INPUT', correlationId });
          return;
        }
        const access = await resolveCallerAccess(decoded, storeId);
        if (!can(access.effectiveRole, 'sell')) {
          res.status(403).json({ error: 'FORBIDDEN', correlationId });
          return;
        }

        const amountBrl = parseMoneyInput(body.amountBrl);
        if (amountBrl === null || amountBrl <= 0) {
          res.status(400).json({ error: 'INVALID_AMOUNT', message: 'Valor deve ser positivo.', correlationId });
          return;
        }
        const moveType = body.type;
        if (moveType !== 'sangria' && moveType !== 'suprimento') {
          res.status(400).json({ error: 'INVALID_MOVEMENT', message: 'Informe sangria ou suprimento.', correlationId });
          return;
        }

        const updated = await adminDb.runTransaction(async (tx) => {
          const ref = adminDb.doc(`stores/${storeId}/registerSessions/${sessionId}`);
          const snap = await tx.get(ref);
          if (!snap.exists) {
            throw new OrderValidationError('REGISTER_NOT_FOUND', 'Sessão de caixa não encontrada.', 404);
          }
          const cur = snap.data() as RegisterSession;
          if (cur.status !== 'open') {
            throw new OrderValidationError('REGISTER_CLOSED', 'Este caixa já foi fechado.', 409);
          }

          const available = roundBrl(cur.expectedCashBrl || 0);
          if (moveType === 'sangria' && amountBrl > available) {
            throw new OrderValidationError(
              'INSUFFICIENT_CASH',
              `A sangria passa do dinheiro em caixa. Disponível: R$ ${available.toFixed(2).replace('.', ',')}.`,
              409,
            );
          }
          const expectedCashBrl = roundBrl(available + (moveType === 'sangria' ? -amountBrl : amountBrl));
          const movement: RegisterCashMovement = {
            id: makeServerId('rmov'),
            type: moveType,
            amountBrl,
            note: String(body.note || moveType).trim().slice(0, 160),
            actorUid: decoded.uid,
            actorName: access.displayName,
            createdAtIso: new Date().toISOString(),
          };
          const movements = withMovement(cur.movements, movement);
          tx.update(ref, {
            expectedCashBrl,
            movements,
            updatedAt: FieldValue.serverTimestamp(),
          });
          return { ...cur, expectedCashBrl, movements };
        });

        res.status(200).json({ ok: true, session: updated, correlationId });
      } catch (err) {
        sendErrorResponse(res, err, 'REGISTER_MOVEMENT_ERROR', 'Erro no caixa.', correlationId);
      }
    },
  );

  app.post(
    '/api/registers/:sessionId/close',
    async (req: RequestWithCorrelation, res: Response) => {
      const correlationId = req.correlationId || newCorrelationId();
      try {
        const decoded = await verifyBearerToken(req.headers.authorization);
        const sessionId = String(req.params.sessionId || '').trim();
        const body = (req.body || {}) as {
          storeId?: string;
          closingCountedBrl?: number;
          note?: string;
        };
        const storeId = String(body.storeId || '').trim();
        if (!VALID_ID_RE.test(storeId) || !VALID_ID_RE.test(sessionId)) {
          res.status(400).json({ error: 'INVALID_INPUT', correlationId });
          return;
        }
        const access = await resolveCallerAccess(decoded, storeId);
        if (!can(access.effectiveRole, 'sell')) {
          res.status(403).json({ error: 'FORBIDDEN', correlationId });
          return;
        }

        const closingCountedBrl = parseMoneyInput(body.closingCountedBrl);
        if (closingCountedBrl === null || closingCountedBrl < 0) {
          res.status(400).json({ error: 'INVALID_AMOUNT', message: 'Informe o valor contado no caixa.', correlationId });
          return;
        }
        const { organization } = await ensureOrganizationStateForStore(storeId, access.store);

        const closed = await adminDb.runTransaction(async (tx) => {
          const ref = adminDb.doc(`stores/${storeId}/registerSessions/${sessionId}`);
          const usageRef = adminDb.doc(`organizations/${organization.id}/usageMeters/current`);
          const [snap, usageSnap] = await tx.getAll(ref, usageRef);
          if (!snap.exists) {
            throw new OrderValidationError('REGISTER_NOT_FOUND', 'Sessão de caixa não encontrada.', 404);
          }
          const cur = snap.data() as RegisterSession;
          if (cur.status === 'closed') return cur;

          const differenceBrl = roundBrl(closingCountedBrl - (cur.expectedCashBrl || 0));
          const nowIso = new Date().toISOString();
          const closeMove: RegisterCashMovement = {
            id: makeServerId('rmov'),
            type: 'fechamento',
            amountBrl: closingCountedBrl,
            note: String(body.note || `Fechamento · diferença R$ ${differenceBrl.toFixed(2)}`).slice(0, 160),
            actorUid: decoded.uid,
            actorName: access.displayName,
            createdAtIso: nowIso,
          };
          const movements = withMovement(cur.movements, closeMove);
          tx.update(ref, {
            status: 'closed',
            closingCountedBrl,
            differenceBrl,
            movements,
            closedAt: nowIso,
            updatedAt: FieldValue.serverTimestamp(),
          });
          const curActive = Number(usageSnap.data()?.activeRegistersCount || 1);
          tx.update(usageRef, {
            activeRegistersCount: Math.max(0, curActive - 1),
            updatedAt: FieldValue.serverTimestamp(),
          });
          return {
            ...cur,
            status: 'closed' as const,
            closingCountedBrl,
            differenceBrl,
            movements,
            closedAt: nowIso,
          };
        });

        res.status(200).json({ ok: true, session: closed, correlationId });
      } catch (err) {
        sendErrorResponse(res, err, 'CLOSE_REGISTER_ERROR', 'Falha ao fechar caixa.', correlationId);
      }
    },
  );

  // Sincronizacao transacional de venda do PDV Offline-First (FEFO + Caixa + Crediario + NFC-e opcional)
  app.post('/api/pdv/sync-sale', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await verifyBearerToken(req.headers.authorization);
      const body = (req.body || {}) as {
        clientTransactionId?: string;
        storeId?: string;
        registerSessionId?: string;
        customerId?: string;
        customerName?: string;
        customerDocument?: string;
        paymentMethod?: 'dinheiro' | 'pix' | 'debito' | 'credito' | 'crediario';
        discountPercent?: number;
        issueFiscalDoc?: 'none' | '65' | '55';
        items?: Array<RequestedOrderItemInput & { unitPrice?: number }>;
        createdOfflineAt?: string;
      };

      const storeId = String(body.storeId || '').trim();
      const clientTransactionId = String(body.clientTransactionId || '').trim();
      const registerSessionId = String(body.registerSessionId || '').trim();

      if (
        !VALID_ID_RE.test(storeId) ||
        !VALID_IDEMPOTENCY_RE.test(clientTransactionId) ||
        !VALID_ID_RE.test(registerSessionId)
      ) {
        res.status(400).json({ error: 'INVALID_PDV_PAYLOAD', correlationId });
        return;
      }

      const access = await resolveCallerAccess(decoded, storeId);
      if (!can(access.effectiveRole, 'sell')) {
        res.status(403).json({
          error: 'FORBIDDEN',
          message: 'Apenas operadores de PDV, gerentes ou administradores finalizam vendas no balcão.',
          correlationId,
        });
        return;
      }

      const idempRef = adminDb.doc(`stores/${storeId}/idempotencyKeys/pdv_${clientTransactionId}`);
      // A venda que já entrou é confirmada mesmo que o plano tenha mudado depois.
      const isRecorded = (await idempRef.get()).exists;
      if (!isRecorded) await assertEntitlementForStore(storeId, { feature: 'pdv_offline' }, access.store);

      const paymentMethod = body.paymentMethod ?? 'dinheiro';
      if (!PDV_PAYMENT_METHODS.includes(paymentMethod)) {
        res.status(400).json({ error: 'INVALID_PAYMENT_METHOD', message: 'Forma de pagamento inválida.', correlationId });
        return;
      }
      const requestedDiscount = Number(body.discountPercent ?? 0);
      if (!Number.isFinite(requestedDiscount)) {
        res.status(400).json({ error: 'INVALID_DISCOUNT', message: 'Desconto inválido.', correlationId });
        return;
      }
      const discountPercent = clampDiscount(requestedDiscount);
      const discountLimit = maxDiscountPercent(access.effectiveRole);
      const isDiscountAboveLimit = discountPercent > discountLimit;
      const customerId = String(body.customerId || '').trim();
      if (paymentMethod === 'crediario') {
        if (!VALID_ID_RE.test(customerId)) {
          res.status(422).json({
            error: 'CUSTOMER_REQUIRED',
            message: 'Venda no crediário precisa de um cliente cadastrado.',
            correlationId,
          });
          return;
        }
        if (!isRecorded) await assertEntitlementForStore(storeId, { feature: 'crediario_caderneta' }, access.store);
      }

      const noteDocument = normalizeCpfOrCnpj(String(body.customerDocument || ''));
      const registeredDocument =
        noteDocument && VALID_ID_RE.test(customerId)
          ? normalizeCpfOrCnpj(String((await adminDb.doc(`stores/${storeId}/customers/${customerId}`).get()).data()?.document || ''))
          : '';
      // O documento é de outra pessoa: o nome, a inscrição e o endereço do cliente da venda não podem ir na nota.
      const isNoteForOther = registeredDocument !== '' && registeredDocument !== noteDocument;

      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length === 0 || items.length > 80) {
        res.status(400).json({ error: 'INVALID_ITEMS', message: 'Carrinho PDV vazio.', correlationId });
        return;
      }

      const uniqueVariantIds = Array.from(
        new Set(
          items
            .map((i) => (typeof i?.variantId === 'string' ? i.variantId.trim() : ''))
            .filter((id) => VALID_ID_RE.test(id)),
        ),
      );
      if (uniqueVariantIds.length === 0) {
        res.status(400).json({ error: 'INVALID_VARIANTS', correlationId });
        return;
      }

      // No modo automático quem decide é a loja, não a tela do caixa; no manual vale a escolha do operador.
      const issueSettings = await loadIssueSettings(storeId);
      const isAutomaticIssue = Boolean(issueSettings.triggers?.counter);
      const requestedModel = body.issueFiscalDoc === '55' || body.issueFiscalDoc === '65' ? body.issueFiscalDoc : null;
      const issueModel = requestedModel || (isAutomaticIssue ? '65' : null);

      // Venda feita sem internet já saiu da loja: é gravada mesmo assim, com aviso para o gerente.
      const soldAt = offlineSaleTime(body.createdOfflineAt);
      const isOfflineReplay = soldAt !== null;
      if (isDiscountAboveLimit && !isOfflineReplay && !isRecorded) {
        res.status(422).json({
          error: 'DISCOUNT_ABOVE_LIMIT',
          message: `Seu cargo dá até ${discountLimit}% de desconto. Diminua o desconto ou chame o gerente.`,
          correlationId,
        });
        return;
      }
      const today = soldAt ? todayIsoDate(soldAt) : todayIsoDate();

      let priceChanges: Array<{ variantId: string; name: string; salePrice: number }> = [];
      const txRes = await adminDb.runTransaction(async (tx) => {
        const idempSnap = await tx.get(idempRef);
        if (idempSnap.exists) {
          const prev = idempSnap.data() as { orderId: string };
          const prevOrderSnap = await tx.get(adminDb.doc(`stores/${storeId}/orders/${prev.orderId}`));
          const prevOrder = prevOrderSnap.exists
            ? { id: prevOrderSnap.id, ...(prevOrderSnap.data() as Omit<StoreOrder, 'id'>) }
            : null;
          return {
            idempotentReplay: true,
            order: prevOrder,
            fiscalNotice: '',
          };
        }

        const regRef = adminDb.doc(`stores/${storeId}/registerSessions/${registerSessionId}`);
        const variantRefs = uniqueVariantIds.map((vid) =>
          adminDb.doc(`stores/${storeId}/productVariants/${vid}`),
        );
        const [regSnap, ...variantSnaps] = await tx.getAll(regRef, ...variantRefs);
        if (!regSnap.exists) {
          throw new OrderValidationError(
            'REGISTER_NOT_FOUND',
            'Sessão de caixa não encontrada. Abra um caixa PDV antes de vender.',
            409,
          );
        }
        const reg = regSnap.data() as RegisterSession;
        if (reg.status !== 'open') {
          throw new OrderValidationError(
            'REGISTER_CLOSED',
            'Caixa PDV fechado. Abra um novo caixa para registrar vendas.',
            409,
          );
        }

        const credit = paymentMethod === 'crediario' ? await readCustomerCredit(adminDb, tx, storeId, customerId) : null;
        const buyerRef = credit?.customerRef ?? (VALID_ID_RE.test(customerId) ? adminDb.doc(`stores/${storeId}/customers/${customerId}`) : null);
        const buyer = credit ? credit.customer : buyerRef && ((await tx.get(buyerRef)).data() as { lastPurchaseAt?: string } | undefined);
        const reviews: string[] = [];
        if (isDiscountAboveLimit) reviews.push(`Desconto de ${formatQty(discountPercent)}%, acima dos ${discountLimit}% do cargo.`);
        if (credit && !credit.customer && !isOfflineReplay) {
          throw new OrderValidationError('CUSTOMER_NOT_FOUND', 'Cliente do crediário não encontrado no cadastro.', 422);
        }

        const variantsById = new Map<string, ProductVariant>();
        for (const s of variantSnaps) {
          if (s.exists) {
            variantsById.set(s.id, { id: s.id, ...(s.data() as Omit<ProductVariant, 'id'>) });
          }
        }

        // Busca lotes ativos para alocacao FEFO
        const batchSnaps = await Promise.all(
          uniqueVariantIds.map((vid) =>
            tx.get(
              adminDb
                .collection(`stores/${storeId}/batches`)
                .where('variantId', '==', vid),
            ),
          ),
        );
        const allBatches: ProductBatch[] = [];
        for (const bs of batchSnaps) {
          for (const d of bs.docs) {
            allBatches.push({ id: d.id, ...(d.data() as Omit<ProductBatch, 'id'>) });
          }
        }

        // Consolida quantidades por variante
        const qtyMap = new Map<string, number>();
        for (const raw of items) {
          const vid = String(raw.variantId || '').trim();
          const q = roundQty3(Number(raw.qty || 0));
          if (!variantsById.has(vid) || !Number.isFinite(q) || q <= 0) {
            throw new OrderValidationError('INVALID_PDV_ITEM', `Item inválido (${vid}).`, 400);
          }
          const variant = variantsById.get(vid)!;
          if (!variant.isBulk && !Number.isInteger(q)) {
            throw new OrderValidationError(
              'NON_INTEGER_UNIT_QTY',
              `${variant.productName} (${variant.label}) é vendido por unidade inteira.`,
              400,
            );
          }
          qtyMap.set(vid, roundQty3((qtyMap.get(vid) || 0) + q));
        }

        // O cliente viu e pagou o preço da tela. Se ele mudou, o caixa confere o total novo antes de gravar.
        priceChanges = [];
        for (const vid of isOfflineReplay ? [] : qtyMap.keys()) {
          const { productName, label, salePrice } = variantsById.get(vid)!;
          const priceNow = roundBrl(salePrice);
          const isChanged = items.some((item) => {
            const shown = String(item.variantId).trim() === vid ? parseMoneyInput(item.unitPrice) : null;
            return shown !== null && shown !== priceNow;
          });
          if (isChanged) priceChanges.push({ variantId: vid, name: `${productName} (${label})`, salePrice: priceNow });
        }
        if (priceChanges.length > 0) return null;

        const batchById = new Map(allBatches.map((b) => [b.id, b]));
        const lineItems: OrderLineItem[] = [];
        let subtotalBrl = 0;

        for (const [vid, qty] of qtyMap.entries()) {
          const v = variantsById.get(vid)!;
          const name = `${v.productName} (${v.label})`;
          if (!v.active && !isOfflineReplay) {
            throw new OrderValidationError('VARIANT_INACTIVE', `${v.productName} inativo.`, 422);
          }
          const available = roundQty3(v.stockQty - (v.reservedQty || 0));
          const fefo = allocateBatchesFEFO(allBatches, vid, qty, today);
          const sellable = sellableQty(v.stockQty, allBatches.filter((b) => b.variantId === vid), today);
          if (qty > available) {
            if (!isOfflineReplay) {
              throw new OrderValidationError('INSUFFICIENT_STOCK', `Estoque insuficiente para ${name}: disponível ${formatQty(available)}.`, 409);
            }
            reviews.push(`${name}: saíram ${formatQty(qty)} e o sistema só tinha ${formatQty(available)}.`);
          } else if (qty > sellable) {
            if (!isOfflineReplay) {
              throw new OrderValidationError(
                'EXPIRED_STOCK',
                `Só há ${formatQty(sellable)} de ${name} dentro da validade. Dê baixa no lote vencido em Estoque & Lotes.`,
                409,
              );
            }
            reviews.push(`${name}: só havia ${formatQty(sellable)} dentro da validade.`);
          }
          let hasManualNonFiscalBatch = false;
          for (const alloc of fefo.allocations) {
            const allocatedBatch = batchById.get(alloc.batchId);
            if (allocatedBatch?.excludeFromFiscal) {
              hasManualNonFiscalBatch = true;
            }
            const bRef = adminDb.doc(`stores/${storeId}/batches/${alloc.batchId}`);
            tx.update(bRef, {
              quantity: alloc.remainingBatchQty,
              status: alloc.remainingBatchQty <= 0 ? 'esgotado' : 'ativo',
              updatedAt: FieldValue.serverTimestamp(),
            });
          }

          const nextStock = roundQty3(Math.max(0, v.stockQty - qty));
          const stockTaken = Math.max(0, roundQty3(v.stockQty - nextStock));
          tx.update(adminDb.doc(`stores/${storeId}/productVariants/${vid}`), {
            stockQty: nextStock,
            updatedAt: FieldValue.serverTimestamp(),
          });

          const firstAlloc = fefo.allocations[0];
          tx.set(adminDb.doc(`stores/${storeId}/stockMovements/${makeServerId('mov')}`), {
            variantId: vid,
            productId: v.productId,
            productName: v.productName.slice(0, 140),
            variantLabel: v.label.slice(0, 60),
            batchId: firstAlloc?.batchId || '',
            batchCode: firstAlloc?.batchCode || '',
            movementType: 'venda_pdv',
            quantityDelta: roundQty3(nextStock - v.stockQty),
            previousQty: v.stockQty,
            newQty: nextStock,
            reason: `Venda PDV (${paymentMethod})${firstAlloc ? ` · Lote FEFO ${firstAlloc.batchCode}` : ''}${isOfflineReplay ? ` · feita sem internet em ${formatDateBR(today)}` : ''}`.slice(0, 240),
            nfeKey: '',
            actorUid: decoded.uid,
            actorName: access.displayName.slice(0, 120),
            createdAt: FieldValue.serverTimestamp(),
          });

          const priceNow = roundBrl(v.salePrice);
          // O cliente já pagou o preço do cupom.
          const paidPrice = isOfflineReplay ? parseMoneyInput(items.find((item) => String(item.variantId).trim() === vid)?.unitPrice) : null;
          const unitPrice = paidPrice !== null && paidPrice > 0 ? paidPrice : priceNow;
          if (unitPrice !== priceNow) reviews.push(`${name}: cobrado ${formatBRL(unitPrice)}, e o preço no sistema é ${formatBRL(priceNow)}.`);
          subtotalBrl = roundBrl(subtotalBrl + lineTotalBrl(qty, unitPrice));
          lineItems.push({
            variantId: vid,
            productId: v.productId,
            productName: v.productName,
            label: v.label,
            qty,
            unitPrice,
            isBulk: Boolean(v.isBulk),
            excludeFromFiscal: Boolean(v.excludeFromFiscal) || hasManualNonFiscalBatch,
            ...(fefo.allocations.length > 0 ? { lots: fefo.allocations.map((a) => ({ batchId: a.batchId, qty: a.deductedQty })) } : {}),
            ...(stockTaken < qty ? { stockTaken } : {}),
          });
        }

        const discountBrl = roundBrl(subtotalBrl * (discountPercent / 100));
        const totalBrl = roundBrl(Math.max(0, subtotalBrl - discountBrl));
        const creditLimit = Number(credit?.customer?.creditLimit) || 0;
        if (credit && creditLimit > 0 && roundBrl(credit.openBrl + totalBrl) > creditLimit) {
          const available = roundBrl(Math.max(0, creditLimit - credit.openBrl));
          const detail = `limite ${formatBRL(creditLimit)}, em aberto ${formatBRL(credit.openBrl)}, disponível ${formatBRL(available)}`;
          if (!isOfflineReplay) {
            throw new OrderValidationError(
              'CREDIT_LIMIT_EXCEEDED',
              `Venda acima do limite de crédito do cliente (${detail}). Dê baixa em uma conta em aberto dele, use outra forma de pagamento ou peça ao gerente para rever o limite.`,
              422,
            );
          }
          reviews.push(`Passou do limite de crédito do cliente (${detail}, venda ${formatBRL(totalBrl)}).`);
        }
        if (buyerRef && buyer) {
          tx.update(buyerRef, {
            ...(credit ? { creditBalance: roundBrl(credit.openBrl + totalBrl) } : {}),
            ...(today > (buyer.lastPurchaseAt || '') ? { lastPurchaseAt: today } : {}),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
        const reviewNote = reviews.length > 0 ? `Venda feita sem internet. ${reviews.join(' ')}`.slice(0, 900) : '';
        const orderId = makeServerId('pdv');
        const orderNumber = makeOrderNumber('PDV', today);
        const itemsSummary = lineItems
          .map((l) => (l.isBulk ? `${l.qty} kg ${l.productName}` : `${l.qty}x ${l.productName}`))
          .join(' · ')
          .slice(0, 490);

        const orderPayMethod: StoreOrder['paymentMethod'] =
          paymentMethod === 'credito'
            ? 'cartao'
            : paymentMethod === 'crediario'
              ? 'a_prazo'
              : paymentMethod;

        const orderDoc: Omit<StoreOrder, 'id'> = {
          orderNumber,
          customerUid: customerId || decoded.uid,
          customerName: (body.customerName || 'Consumidor Balcão').slice(0, 140),
          customerPhone: '',
          ...(noteDocument ? { customerDocument: noteDocument } : {}),
          ...(isNoteForOther ? { noteRecipientName: 'Consumidor Final' } : {}),
          fulfillmentType: 'retirada',
          deliveryAddress: `PDV Balcão · ${reg.registerName}`,
          registerSessionId,
          ...(reviewNote ? { reviewNote } : {}),
          paymentMethod: orderPayMethod,
          paymentStatus: paymentMethod === 'crediario' ? 'pending' : 'paid',
          idempotencyKey: clientTransactionId,
          stockRestored: false,
          status: 'entregue',
          itemsSummary,
          itemsPayload: JSON.stringify(lineItems),
          itemCount: lineItems.length,
          subtotalBrl,
          discountBrl,
          totalBrl,
          isRecurring: false,
          frequencyDays: 0,
          isDemoShowcase: false,
          orderDate: today,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        };

        tx.set(adminDb.doc(`stores/${storeId}/orders/${orderId}`), orderDoc);

        const regMov: RegisterCashMovement = {
          id: makeServerId('rmov'),
          type: 'venda',
          amountBrl: totalBrl,
          paymentMethod,
          note: `Venda ${orderNumber} (${paymentMethod})`,
          actorUid: decoded.uid,
          actorName: access.displayName,
          createdAtIso: (soldAt ?? new Date()).toISOString(),
        };
        const expectedCashDelta = paymentMethod === 'dinheiro' ? totalBrl : 0;
        tx.update(regRef, {
          expectedCashBrl: roundBrl((reg.expectedCashBrl || 0) + expectedCashDelta),
          totalSalesBrl: roundBrl((reg.totalSalesBrl || 0) + totalBrl),
          salesCount: Number(reg.salesCount || 0) + 1,
          movements: withMovement(reg.movements, regMov),
          updatedAt: FieldValue.serverTimestamp(),
        });

        if (paymentMethod === 'crediario') {
          const entryId = makeServerId('fin');
          const finEntry: Omit<FinancialEntry, 'createdAt' | 'updatedAt'> = {
            id: entryId,
            organizationId: access.store.organizationId || `org_${storeId}`,
            storeId,
            type: 'crediario',
            category: 'Venda Crediário PDV',
            description: `Crediário ${orderNumber} · ${itemsSummary}`.slice(0, 160),
            counterpartyName: (body.customerName || 'Cliente Crediário').slice(0, 120),
            customerId,
            saleId: orderId,
            paymentMethod: 'crediario',
            amountBrl: totalBrl,
            dueDate: addDaysIsoDate(today, 30),
            status: 'pendente',
            createdByUid: decoded.uid,
          };
          tx.set(adminDb.doc(`stores/${storeId}/financialEntries/${entryId}`), {
            ...finEntry,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }

        tx.set(idempRef, {
          orderId,
          uid: decoded.uid,
          totalBrl,
          createdAt: FieldValue.serverTimestamp(),
        });

        if (reviewNote) {
          tx.set(adminDb.doc(`stores/${storeId}/auditLogs/${makeServerId('audit')}`), {
            action: 'OFFLINE_SALE_TO_REVIEW',
            entityType: 'orders',
            entityId: orderId,
            summary: `${orderNumber}: ${reviewNote}`.slice(0, 1000),
            actorUid: decoded.uid,
            actorEmail: (decoded.email || '').slice(0, 160),
            actorRole: access.effectiveRole,
            createdAt: FieldValue.serverTimestamp(),
          });
        }

        const queued = issueModel
          ? queueSaleIssue(tx, {
              storeId,
              organizationId: access.store.organizationId || `org_${storeId}`,
              orderId,
              order: orderDoc,
              trigger: isAutomaticIssue ? 'counter' : 'manual',
              model: issueModel,
              customerId: VALID_ID_RE.test(customerId) && !isNoteForOther ? customerId : undefined,
              customerDocument: noteDocument,
              paymentMethod,
              scope: issueSettings.scope,
              actor: { uid: decoded.uid, email: decoded.email || '', role: access.effectiveRole },
            })
          : null;

        return {
          idempotentReplay: false,
          order: { id: orderId, ...orderDoc },
          fiscalNotice: queued?.notice || '',
        };
      });

      if (!txRes) {
        const list = priceChanges.map((p) => `${p.name} agora custa ${formatBRL(p.salePrice)}`).join('; ');
        res.status(409).json({
          error: 'PRICE_CHANGED',
          message: `O preço mudou: ${list}. A venda não foi gravada. Confira o novo total com o cliente e finalize de novo.`,
          prices: priceChanges.map(({ variantId, salePrice }) => ({ variantId, salePrice })),
          correlationId,
        });
        return;
      }

      let fiscalDoc: FiscalDocument | null = null;
      let fiscalWarning = txRes.fiscalNotice || undefined;
      let isFiscalPending = false;

      if (txRes.idempotentReplay && txRes.order?.fiscalDocId) {
        const docSnap = await adminDb
          .doc(`stores/${storeId}/fiscalDocuments/${txRes.order.fiscalDocId}`)
          .get()
          .catch(() => null);
        if (docSnap?.exists) {
          fiscalDoc = { id: docSnap.id, ...(docSnap.data() as Omit<FiscalDocument, 'id'>) };
        }
      }

      // No reenvio, a emissão é retomada se a primeira tentativa não chegou a gerar a nota.
      if (!fiscalDoc && txRes.order && issueModel) {
        const issued = await issueQueuedSale(storeId, txRes.order.id, correlationId, { isForced: true });
        if (issued === 'pending') {
          isFiscalPending = true;
          fiscalWarning = 'Venda gravada. A nota ainda não ficou pronta: ela continua sendo enviada e aparece em Pendências.';
        } else if (issued) {
          // Nota rejeitada ou em contingência já existe e fica visível no recibo.
          fiscalDoc = issued.document;
          isFiscalPending = Boolean(issued.problem) && !issued.needsAction;
          if (issued.problem) fiscalWarning = `Venda gravada, mas a nota não foi autorizada: ${issued.problem}`.slice(0, 400);
        }
      }

      if (!txRes.idempotentReplay) {
        publicCatalogCache.invalidate(storeId);
      }

      res.status(txRes.idempotentReplay ? 200 : 201).json({
        ok: true,
        idempotentReplay: txRes.idempotentReplay,
        order: txRes.order,
        fiscalDoc,
        fiscalWarning,
        fiscalPending: isFiscalPending,
        ...(txRes.order?.reviewNote ? { saleWarning: txRes.order.reviewNote } : {}),
        correlationId,
      });
    } catch (err) {
      sendErrorResponse(res, err, 'PDV_SYNC_ERROR', 'Erro ao sincronizar venda PDV.', correlationId);
    }
  });

  // 5. Pedidos do Catalogo Digital (transacional + idempotente no servidor)
  // Pedido sem pagamento já separa o estoque, e qualquer conta do Google abre um.
  const ordersPerAccount = createBoundedRateLimiter({ windowMs: 60 * 60 * 1000, maxPerWindow: 30 });

  app.post('/api/orders', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await verifyBearerToken(req.headers.authorization);
      const rate = ordersPerAccount.checkAndRecord(decoded.uid);
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSec));
        res.status(429).json({ error: 'RATE_LIMITED', message: 'Muitos pedidos em pouco tempo. Aguarde alguns minutos e tente de novo.', correlationId });
        return;
      }
      const body = (req.body || {}) as Record<string, unknown>;

      const storeId = typeof body.storeId === 'string' ? body.storeId.trim() : '';
      if (!VALID_ID_RE.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }

      const rawIdempKey =
        (typeof req.header('idempotency-key') === 'string' && req.header('idempotency-key')) ||
        (typeof body.idempotencyKey === 'string' && body.idempotencyKey) ||
        '';
      const idempotencyKey = rawIdempKey.trim();
      if (!VALID_IDEMPOTENCY_RE.test(idempotencyKey)) {
        res.status(400).json({
          error: 'INVALID_IDEMPOTENCY_KEY',
          message: 'Cabeçalho Idempotency-Key obrigatório.',
          correlationId,
        });
        return;
      }

      const fulfillmentType = body.fulfillmentType === 'retirada' ? 'retirada' : 'entrega';
      const paymentMethod = ONLINE_PAYMENT_METHODS.find((m) => m === (body.paymentMethod ?? 'pix'));
      if (!paymentMethod) {
        res.status(400).json({ error: 'INVALID_PAYMENT_METHOD', message: 'Forma de pagamento inválida.', correlationId });
        return;
      }
      const isRecurring = Boolean(body.isRecurring);
      const frequencyDays = [15, 30, 45, 60].includes(Number(body.frequencyDays))
        ? Number(body.frequencyDays)
        : 30;
      const customerPhone =
        typeof body.customerPhone === 'string' ? body.customerPhone.trim().slice(0, 30) : '';
      const rawAddress =
        typeof body.deliveryAddress === 'string' ? body.deliveryAddress.trim().slice(0, 240) : '';

      if (fulfillmentType === 'entrega' && rawAddress.length < 5) {
        res.status(400).json({
          error: 'INVALID_ADDRESS',
          message: 'Informe o endereço completo para entrega.',
          correlationId,
        });
        return;
      }

      const customerDocument = String(body.customerDocument || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();
      if (customerDocument && !isValidCpfOrCnpj(customerDocument)) {
        res.status(400).json({ error: 'INVALID_DOCUMENT', message: 'Confira o CPF ou CNPJ informado.', correlationId });
        return;
      }
      const deliveryFiscalAddress = fulfillmentType === 'entrega' ? readDeliveryAddress(body.deliveryFiscalAddress) : null;

      const requestedItems = Array.isArray(body.items)
        ? (body.items as RequestedOrderItemInput[])
        : [];
      const { displayName, store } = await resolveStorefrontCustomerAccess(decoded, storeId);

      const deliveryAddress =
        fulfillmentType === 'retirada'
          ? `Retirada na loja · ${store.cityUf}`.slice(0, 240)
          : rawAddress;

      const today = todayIsoDate();
      const orderNumber = makeOrderNumber('PED', today);
      const paymentSettings = await adminDb.doc(`stores/${storeId}/settings/payments`).get();
      const { pixDiscountPercent, recurringDiscountPercent } = resolveStoreDiscounts(paymentSettings.data());
      const customerLabel =
        store.isDemo && !displayName.includes('Demo')
          ? `${displayName} (Cliente Demo)`
          : displayName;
      const idempRef = adminDb.doc(
        `stores/${storeId}/idempotencyKeys/${`${decoded.uid}_${idempotencyKey}`.slice(0, 128)}`,
      );

      // O mesmo envio repetido dá o mesmo resumo; com qualquer dado trocado, dá outro.
      const requestHash = crypto
        .createHash('sha256')
        .update(
          JSON.stringify([
            requestedItems.map((i) => `${i?.variantId}:${Number(i?.qty)}`).sort(),
            fulfillmentType,
            fulfillmentType === 'entrega' ? [rawAddress, deliveryFiscalAddress] : null,
            customerDocument,
            customerPhone,
            paymentMethod,
            isRecurring && frequencyDays,
          ]),
        )
        .digest('hex');

      const uniqueVariantIds = Array.from(
        new Set(
          requestedItems
            .map((i) => (typeof i?.variantId === 'string' ? i.variantId.trim() : ''))
            .filter((id) => VALID_ID_RE.test(id)),
        ),
      ).sort();

      if (uniqueVariantIds.length === 0) {
        res.status(400).json({ error: 'EMPTY_CART', correlationId });
        return;
      }

      const txResult = await adminDb.runTransaction(async (tx) => {
        const idempSnap = await tx.get(idempRef);
        if (idempSnap.exists) {
          const existingIdemp = idempSnap.data() as { orderId: string; subscriptionId?: string | null; requestHash?: string };
          const existingOrderSnap = await tx.get(
            adminDb.doc(`stores/${storeId}/orders/${existingIdemp.orderId}`),
          );
          if (existingOrderSnap.exists) {
            if (existingIdemp.requestHash && existingIdemp.requestHash !== requestHash) {
              const { orderNumber: placedNumber } = existingOrderSnap.data() as StoreOrder;
              throw new OrderValidationError(
                'ORDER_ALREADY_PLACED',
                `O pedido ${placedNumber} já foi feito, com os dados de antes da mudança. Confira em Meus Pedidos. Se quiser outro pedido, confirme a sacola de novo.`,
                409,
              );
            }
            return {
              idempotentReplay: true,
              order: {
                id: existingOrderSnap.id,
                ...(existingOrderSnap.data() as Omit<StoreOrder, 'id'>),
              },
              subscriptionId: existingIdemp.subscriptionId ?? null,
            };
          }
        }

        const variantRefs = uniqueVariantIds.map((id) =>
          adminDb.doc(`stores/${storeId}/productVariants/${id}`),
        );
        const variantSnaps = await tx.getAll(...variantRefs);
        const variantsById = new Map<string, ProductVariant>();
        const productIdSet = new Set<string>();

        for (const snap of variantSnaps) {
          if (snap.exists) {
            const v = { id: snap.id, ...(snap.data() as Omit<ProductVariant, 'id'>) };
            variantsById.set(snap.id, v);
            if (v.productId && VALID_ID_RE.test(v.productId)) productIdSet.add(v.productId);
          }
        }

        const productRefs = Array.from(productIdSet).map((pid) =>
          adminDb.doc(`stores/${storeId}/products/${pid}`),
        );
        const productSnaps = productRefs.length ? await tx.getAll(...productRefs) : [];
        const productsById = new Map<string, Product>();
        for (const snap of productSnaps) {
          if (snap.exists) {
            productsById.set(snap.id, { id: snap.id, ...(snap.data() as Omit<Product, 'id'>) });
          }
        }

        const lotSnaps = await Promise.all(
          uniqueVariantIds.map((vid) => tx.get(adminDb.collection(`stores/${storeId}/batches`).where('variantId', '==', vid))),
        );

        const pricing = normalizeAndValidateOrderItems(
          requestedItems,
          variantsById,
          productsById,
          {
            fulfillmentType,
            paymentMethod,
            isRecurring,
            storePixDiscountPercent: pixDiscountPercent,
            storeRecurringDiscountPercent: recurringDiscountPercent,
            // O pedido não baixa lote: a equipe escolhe qual sai na entrega. Aqui só conta o que está na validade.
            lots: lotSnaps.flatMap((snap) => snap.docs.map((d) => ({ ...(d.data() as ProductBatch), id: d.id }))),
            todayIso: today,
          },
        );
        // A tela aberta antes desta conferência não manda o total.
        if (body.expectedTotalBrl !== undefined && Number(body.expectedTotalBrl) !== pricing.totalBrl) {
          throw new OrderValidationError('TOTAL_CHANGED', `O total do pedido agora é ${formatBRL(pricing.totalBrl)}. Confira a sacola e confirme de novo.`, 409);
        }

        const orderId = makeServerId('ord');
        const orderRef = adminDb.doc(`stores/${storeId}/orders/${orderId}`);

        for (const line of pricing.lineItems) {
          const variant = variantsById.get(line.variantId)!;
          const newQty = roundQty3(variant.stockQty - line.qty);
          tx.update(adminDb.doc(`stores/${storeId}/productVariants/${line.variantId}`), {
            stockQty: newQty,
            updatedAt: FieldValue.serverTimestamp(),
          });
          tx.set(adminDb.doc(`stores/${storeId}/stockMovements/${makeServerId('mov')}`), {
            variantId: line.variantId,
            productId: line.productId,
            productName: line.productName.slice(0, 140),
            variantLabel: line.label.slice(0, 60),
            batchId: '',
            batchCode: '',
            movementType: 'venda_pdv',
            quantityDelta: -line.qty,
            previousQty: variant.stockQty,
            newQty,
            reason: `Pedido catálogo ${orderNumber}`.slice(0, 240),
            nfeKey: '',
            actorUid: decoded.uid,
            actorName: customerLabel.slice(0, 120),
            createdAt: FieldValue.serverTimestamp(),
          });
        }

        const orderDoc: Omit<StoreOrder, 'id'> = {
          orderNumber,
          customerUid: decoded.uid,
          customerName: customerLabel.slice(0, 140),
          customerPhone,
          fulfillmentType,
          deliveryAddress,
          ...(customerDocument ? { customerDocument } : {}),
          ...(deliveryFiscalAddress ? { deliveryFiscalAddress } : {}),
          paymentMethod,
          paymentStatus: 'pending',
          idempotencyKey,
          stockRestored: false,
          status: 'aguardando_pagamento',
          itemsSummary: pricing.itemsSummary,
          itemsPayload: JSON.stringify(pricing.lineItems),
          itemCount: pricing.itemCount,
          subtotalBrl: pricing.subtotalBrl,
          discountBrl: pricing.discountBrl,
          totalBrl: pricing.totalBrl,
          isRecurring,
          frequencyDays: isRecurring ? frequencyDays : 0,
          isDemoShowcase: false,
          orderDate: today,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        };
        tx.set(orderRef, orderDoc);

        // Uma por item: o desconto da recorrente vale para a sacola toda.
        const recurringItems = isRecurring ? pricing.lineItems : [];
        const makeSubscriptionId = (index: number) => `sub_${orderId}_${index + 1}`;
        const subscriptionId = recurringItems.length > 0 ? makeSubscriptionId(0) : null;
        const requestedPetName = typeof body.petName === 'string' ? body.petName.trim().slice(0, 80) : '';
        for (const [index, item] of recurringItems.entries()) {
          tx.set(adminDb.doc(`stores/${storeId}/subscriptions/${makeSubscriptionId(index)}`), {
            customerUid: decoded.uid,
            customerName: customerLabel.slice(0, 140),
            petName: requestedPetName || (store.isDemo ? 'Thor' : ''),
            variantId: item.variantId,
            productName: item.productName.slice(0, 140),
            variantLabel: item.label.slice(0, 60),
            quantity: item.qty,
            unitPriceBrl: item.unitPrice,
            discountPercent: recurringDiscountPercent,
            frequencyDays,
            status: 'ativa',
            paymentMethod: paymentMethod === 'pix' ? 'pix_automatico' : 'cartao',
            nextDeliveryDate: addDaysIsoDate(today, frequencyDays),
            isDemoShowcase: false,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }

        tx.set(idempRef, {
          orderId,
          subscriptionId,
          requestHash,
          uid: decoded.uid,
          totalBrl: pricing.totalBrl,
          createdAt: FieldValue.serverTimestamp(),
        });

        return {
          idempotentReplay: false,
          order: { id: orderId, ...orderDoc },
          subscriptionId,
        };
      });

      if (!txResult.idempotentReplay) {
        publicCatalogCache.invalidate(storeId);
      }

      res.status(txResult.idempotentReplay ? 200 : 201).json({
        idempotentReplay: txResult.idempotentReplay,
        order: orderForCustomer(txResult.order.id, txResult.order),
        subscriptionId: txResult.subscriptionId,
        correlationId,
      });
    } catch (err) {
      // O cliente vai reler o catálogo para ver o preço novo: a cópia em memória ainda pode ter o antigo.
      if (err instanceof OrderValidationError && err.code === 'TOTAL_CHANGED') publicCatalogCache.invalidate(String(req.body.storeId).trim());
      sendErrorResponse(res, err, 'ORDER_CREATE_ERROR', 'Erro ao criar pedido.', correlationId);
    }
  });

  app.post('/api/orders/:orderId/status', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await verifyBearerToken(req.headers.authorization);
      const orderId = String(req.params.orderId || '').trim();
      const body = (req.body || {}) as Record<string, unknown>;
      const storeId = typeof body.storeId === 'string' ? body.storeId.trim() : '';
      const nextStatus =
        typeof body.nextStatus === 'string' ? (body.nextStatus as OrderStatus) : null;

      if (!VALID_ID_RE.test(storeId) || !VALID_ID_RE.test(orderId) || !nextStatus) {
        res.status(400).json({ error: 'INVALID_INPUT', correlationId });
        return;
      }

      const { effectiveRole: actorRole, displayName, store } = await resolveStorefrontCustomerAccess(decoded, storeId);

      const issueSettings = ['saiu_entrega', 'entregue'].includes(nextStatus) ? await loadIssueSettings(storeId) : null;

      const updated = await adminDb.runTransaction(async (tx) => {
        const orderRef = adminDb.doc(`stores/${storeId}/orders/${orderId}`);
        const orderSnap = await tx.get(orderRef);
        if (!orderSnap.exists) {
          const err = new Error('Pedido não encontrado.');
          (err as Error & { statusCode?: number }).statusCode = 404;
          throw err;
        }
        const order = orderSnap.data() as StoreOrder;
        const check = canTransitionOrderStatus({
          actorRole,
          isOrderOwner: order.customerUid === decoded.uid,
          currentStatus: order.status,
          nextStatus,
          fulfillmentType: order.fulfillmentType,
          isCounterSale: isCounterSale(order),
        });
        if (!check.allowed) {
          const err = new Error(check.reason || 'Transição de status não permitida.');
          (err as Error & { statusCode?: number }).statusCode = 403;
          throw err;
        }
        const [noteSnap, jobSnap, isNoteOpen] = await Promise.all([
          order.fiscalDocId ? tx.get(adminDb.doc(`stores/${storeId}/fiscalDocuments/${order.fiscalDocId}`)) : null,
          tx.get(fiscalJobRef(adminDb, storeId, orderId)),
          nextStatus === 'cancelado' && hasOpenNote(tx, storeId, orderId),
        ]);
        const note = noteSnap?.exists ? { id: noteSnap.id, ...(noteSnap.data() as Omit<FiscalDocument, 'id'>) } : null;
        const undo =
          nextStatus === 'cancelado' && isCounterSale(order)
            ? await prepareCounterUndo(adminDb, tx, {
                storeId,
                orderId,
                order,
                registerSessionId: typeof body.registerSessionId === 'string' ? body.registerSessionId : undefined,
                actor: { uid: decoded.uid, name: displayName },
              })
            : null;

        if (nextStatus === 'cancelado' && !order.stockRestored) {
          await restoreOrderStockInTx(
            tx,
            storeId,
            orderId,
            order,
            decoded.uid,
            displayName,
            'Estorno por cancelamento de pedido',
          );
        }
        undo?.apply();

        tx.update(orderRef, {
          status: nextStatus,
          // Entrega quita o que ainda estava em aberto; não troca a data de um pagamento nem apaga um estorno.
          ...(nextStatus === 'entregue' && order.paymentStatus !== 'paid' && order.paymentStatus !== 'refunded'
            ? { paymentStatus: 'paid', paidAt: FieldValue.serverTimestamp() }
            : {}),
          ...(nextStatus === 'cancelado'
            ? {
                mpQrCode: '',
                mpQrCodeBase64: '',
                mpCheckoutUrl: '',
                ...(undo?.isRefunded
                  ? { paymentStatus: 'refunded' }
                  : order.paymentStatus === 'paid'
                    ? { mpPaymentStatusDetail: 'refund_required' }
                    : {}),
              }
            : {}),
          updatedAt: FieldValue.serverTimestamp(),
        });

        const trigger = triggerForStatus(order, nextStatus);
        const queued =
          trigger && trigger !== 'manual' && issueSettings?.triggers?.[trigger] && needsNote(order, note, issueSettings.isProduction)
            ? queueSaleIssue(tx, {
                storeId,
                organizationId: store.organizationId || `org_${storeId}`,
                orderId,
                order,
                trigger,
                model: modelForOrder(order, issueSettings.uf),
                customerId: order.customerUid,
                scope: issueSettings.scope,
                actor: { uid: decoded.uid, email: decoded.email || '', role: actorRole },
              })
            : null;
        const isNoteStillValid =
          nextStatus === 'cancelado' &&
          settleCanceledOrder(tx, {
            storeId,
            orderId,
            orderNumber: order.orderNumber,
            note,
            job: jobSnap.data() as FiscalJob | undefined,
            hasOpenNote: isNoteOpen,
          });

        if (actorRole !== 'customer') {
          tx.set(adminDb.doc(`stores/${storeId}/auditLogs/${makeServerId('audit')}`), {
            action: 'UPDATE_ORDER_STATUS',
            entityType: 'orders',
            entityId: orderId,
            summary: `Pedido ${order.orderNumber} alterado de ${order.status} para ${nextStatus}.`,
            actorUid: decoded.uid,
            actorEmail: (decoded.email || '').slice(0, 160),
            actorRole,
            createdAt: FieldValue.serverTimestamp(),
          });
        }

        return {
          orderNumber: order.orderNumber,
          previousStatus: order.status,
          status: nextStatus,
          isNoteQueued: Boolean(queued?.isQueued),
          isNoteStillValid,
          fiscalNotice: queued?.notice || '',
          ...(undo ? { moneyMessage: undo.message } : {}),
        };
      });

      let fiscalMessage = updated.fiscalNotice;
      if (nextStatus === 'cancelado') {
        publicCatalogCache.invalidate(storeId);
        if (actorRole !== 'customer' && updated.isNoteStillValid) {
          fiscalMessage = 'A nota deste pedido continua valendo. Cancele a nota no Hub Fiscal, em Pendências, ou faça a devolução.';
        }
      }
      if (updated.isNoteQueued) {
        const issued = await issueQueuedSale(storeId, orderId, correlationId);
        fiscalMessage =
          issued === 'pending'
            ? 'A nota do pedido ainda não ficou pronta: ela continua sendo enviada e aparece em Pendências.'
            : issued?.problem
              ? `A nota do pedido ainda não saiu: ${issued.problem}`
              : issued?.document
                ? `Nota ${issued.document.model === '55' ? 'NF-e' : 'NFC-e'} nº ${issued.document.number} autorizada.`
                : fiscalMessage;
      }

      const { isNoteQueued: _isNoteQueued, isNoteStillValid: _isNoteStillValid, fiscalNotice: _fiscalNotice, ...result } = updated;
      res.status(200).json({ ok: true, ...result, ...(fiscalMessage ? { fiscalMessage } : {}), correlationId });
    } catch (err) {
      sendErrorResponse(res, err, 'ORDER_STATUS_ERROR', 'Erro ao atualizar pedido.', correlationId);
    }
  });

  // 6. Módulo fiscal: server/routes/fiscalRoutes.ts

  // 7. Modulo Financeiro AP/AR & Crediario (Essential+)
  app.post('/api/financial/entries', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await verifyBearerToken(req.headers.authorization);
      const body = (req.body || {}) as Partial<FinancialEntry>;
      const storeId = String(body.storeId || '').trim();
      if (!VALID_ID_RE.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }
      const access = await resolveCallerAccess(decoded, storeId);
      if (!can(access.effectiveRole, 'finance')) {
        res.status(403).json({ error: 'FORBIDDEN', correlationId });
        return;
      }
      const normalizedType =
        body.type === 'pagar' ? 'pagar' : body.type === 'crediario' ? 'crediario' : 'receber';
      const ent = await assertEntitlementForStore(
        storeId,
        {
          feature: normalizedType === 'crediario' ? 'crediario_caderneta' : 'financial_module',
        },
        access.store,
      );

      const amountBrl = parseMoneyInput(body.amountBrl);
      if (amountBrl === null || amountBrl <= 0) {
        res.status(400).json({ error: 'INVALID_AMOUNT', message: 'Informe um valor maior que zero.', correlationId });
        return;
      }
      const dueDate = String(body.dueDate || todayIsoDate()).slice(0, 10);
      if (!isRealIsoDate(dueDate)) {
        res.status(400).json({ error: 'INVALID_DUE_DATE', message: 'Data de vencimento inválida.', correlationId });
        return;
      }
      const entryPaymentMethod = body.paymentMethod || (normalizedType === 'crediario' ? 'crediario' : 'pix');
      if (!FINANCIAL_PAYMENT_METHODS.includes(entryPaymentMethod)) {
        res.status(400).json({ error: 'INVALID_PAYMENT_METHOD', message: 'Forma de pagamento inválida.', correlationId });
        return;
      }

      if (body.customerId && !VALID_ID_RE.test(String(body.customerId))) {
        res.status(400).json({ error: 'INVALID_CUSTOMER', message: 'Cliente inválido.', correlationId });
        return;
      }
      const entryId = makeServerId('fin');
      const entry: FinancialEntry = {
        id: entryId,
        organizationId: ent.organization.id,
        storeId,
        type: normalizedType,
        category: String(
          body.category || (normalizedType === 'crediario' ? 'Caderneta / Crediário' : 'Operacional'),
        ).slice(0, 80),
        description: String(body.description || 'Lançamento financeiro').slice(0, 160),
        counterpartyName: String(body.counterpartyName || 'Fornecedor / Cliente').slice(0, 120),
        ...(body.customerId ? { customerId: String(body.customerId).slice(0, 128) } : {}),
        paymentMethod: entryPaymentMethod,
        amountBrl,
        dueDate,
        status: body.status === 'pago' ? 'pago' : 'pendente',
        ...(body.status === 'pago' ? { paidAt: todayIsoDate() } : {}),
        createdByUid: decoded.uid,
      };
      await adminDb.runTransaction(async (tx) => {
        const credit = entry.type === 'crediario' && entry.customerId ? await readCustomerCredit(adminDb, tx, storeId, entry.customerId) : null;
        if (credit && !credit.customer) {
          throw new OrderValidationError('CUSTOMER_NOT_FOUND', 'Cliente não encontrado no cadastro.', 422);
        }
        if (credit && entry.status !== 'pago') {
          tx.update(credit.customerRef, { creditBalance: roundBrl(credit.openBrl + entry.amountBrl), updatedAt: FieldValue.serverTimestamp() });
        }
        tx.set(adminDb.doc(`stores/${storeId}/financialEntries/${entryId}`), {
          ...entry,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      });
      res.status(201).json({ ok: true, entry, correlationId });
    } catch (err) {
      sendErrorResponse(res, err, 'FINANCIAL_CREATE_ERROR', 'Falha ao lançar conta.', correlationId);
    }
  });

  app.post(
    '/api/financial/entries/:entryId/settle',
    async (req: RequestWithCorrelation, res: Response) => {
      const correlationId = req.correlationId || newCorrelationId();
      try {
        const decoded = await verifyBearerToken(req.headers.authorization);
        const entryId = String(req.params.entryId || '').trim();
        const storeId = String(req.body?.storeId || '').trim();
        if (!VALID_ID_RE.test(storeId) || !VALID_ID_RE.test(entryId)) {
          res.status(400).json({ error: 'INVALID_INPUT', correlationId });
          return;
        }
        const paidWith = SETTLE_PAYMENT_METHODS.find((method) => method === req.body?.paymentMethod);
        if (!paidWith) {
          res.status(400).json({ error: 'INVALID_PAYMENT_METHOD', message: 'Informe como a conta foi paga.', correlationId });
          return;
        }
        const isOutsideRegister = req.body?.isOutsideRegister === true;
        const access = await resolveCallerAccess(decoded, storeId);
        if (!can(access.effectiveRole, 'settleCredit')) {
          res.status(403).json({ error: 'FORBIDDEN', correlationId });
          return;
        }
        const entryRef = adminDb.doc(`stores/${storeId}/financialEntries/${entryId}`);
        const entrySnap = await entryRef.get();
        if (!entrySnap.exists) {
          res.status(404).json({ error: 'ENTRY_NOT_FOUND', correlationId });
          return;
        }
        const entryData = entrySnap.data() as FinancialEntry;
        // O caixa recebe o fiado do cliente. Conta da loja, a pagar ou a receber, é com a gerência.
        if (entryData.type !== 'crediario' && !can(access.effectiveRole, 'finance')) {
          res.status(403).json({ error: 'FORBIDDEN', message: 'O caixa dá baixa só no fiado.', correlationId });
          return;
        }
        await assertEntitlementForStore(
          storeId,
          {
            feature: entryData.type === 'crediario' ? 'crediario_caderneta' : 'financial_module',
          },
          access.store,
        );

        const alreadyPaid = await adminDb.runTransaction(async (tx) => {
          const fresh = (await tx.get(entryRef)).data() as FinancialEntry | undefined;
          // A venda no fiado pode ter sido desfeita agora há pouco, e a conta sai junto.
          if (!fresh) throw new OrderValidationError('ENTRY_NOT_FOUND', 'Esta conta não existe mais. Atualize a lista.', 404);
          if (fresh.status === 'pago') return true;
          const saleRef =
            fresh.type === 'crediario' && VALID_ID_RE.test(fresh.saleId || '')
              ? adminDb.doc(`stores/${storeId}/orders/${fresh.saleId}`)
              : null;
          const saleSnap = saleRef ? await tx.get(saleRef) : null;
          const credit =
            fresh.type === 'crediario' && VALID_ID_RE.test(fresh.customerId || '')
              ? await readCustomerCredit(adminDb, tx, storeId, String(fresh.customerId))
              : null;
          // Dinheiro recebido entra na gaveta; o que a loja paga pode ter saído de outro lugar, e a retirada é a sangria.
          const isIntoRegister = paidWith === 'dinheiro' && fresh.type !== 'pagar' && !isOutsideRegister;
          const register = isIntoRegister ? pickRegister(await readOpenRegisters(adminDb, tx, storeId), [String(req.body?.registerSessionId || '')]) : null;
          if (register) {
            moveRegisterCash(tx, register, {
              type: 'recebimento',
              amountBrl: roundBrl(fresh.amountBrl),
              paymentMethod: 'dinheiro',
              note: `Recebido de ${fresh.counterpartyName}: ${fresh.description}`,
              actor: { uid: decoded.uid, name: access.displayName },
            });
          }
          tx.update(entryRef, {
            status: 'pago',
            paymentMethod: paidWith,
            paidAt: todayIsoDate(),
            updatedAt: FieldValue.serverTimestamp(),
          });
          // O caixa também dá baixa, e Pix ou cartão não passam pela gaveta: sem isto não se sabia quem recebeu.
          tx.set(adminDb.doc(`stores/${storeId}/auditLogs/${makeServerId('audit')}`), {
            action: 'financial.settle',
            entityType: 'financialEntries',
            entityId: entryId,
            summary: `Baixa de R$ ${Number(fresh.amountBrl || 0).toFixed(2).replace('.', ',')} (${SETTLE_PAYMENT_LABELS[paidWith]}${isOutsideRegister ? ', fora do caixa' : ''}): ${fresh.description}`.slice(0, 240),
            actorUid: decoded.uid,
            actorEmail: (decoded.email || '').slice(0, 160),
            actorRole: access.effectiveRole,
            createdAt: FieldValue.serverTimestamp(),
          });
          if (credit?.customer) {
            tx.update(credit.customerRef, {
              creditBalance: roundBrl(Math.max(0, credit.openBrl - Number(fresh.amountBrl || 0))),
              updatedAt: FieldValue.serverTimestamp(),
            });
          }
          // Sem isto a venda no crediário ficava "pendente" para sempre, mesmo quitada.
          if (saleRef && saleSnap?.exists) {
            tx.update(saleRef, {
              paymentStatus: 'paid',
              paidAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            });
          }
          return false;
        });
        res.status(200).json({ ok: true, entryId, status: 'pago', alreadyPaid, correlationId });
      } catch (err) {
        sendErrorResponse(res, err, 'FINANCIAL_SETTLE_ERROR', 'Falha na baixa do título.', correlationId);
      }
    },
  );

  // 8. Plano Pro: filiais e transferência de estoque entre elas
  app.post('/api/pro/stores', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await verifyBearerToken(req.headers.authorization);
      const body = (req.body || {}) as {
        sourceStoreId?: string;
        name?: string;
        cityCode?: string;
        cnpj?: string;
        contactPhone?: string;
      };
      const sourceStoreId = String(body.sourceStoreId || '').trim();
      if (!VALID_ID_RE.test(sourceStoreId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }
      const access = await resolveCallerAccess(decoded, sourceStoreId);
      if (access.effectiveRole !== 'admin') {
        res.status(403).json({ error: 'FORBIDDEN', correlationId });
        return;
      }
      const branchCheck = { feature: 'multi_store', quota: 'activeStores', incrementBy: 1 } as const;
      const ent = await assertEntitlementForStore(sourceStoreId, branchCheck, access.store);

      const city = requireMunicipio(body.cityCode);
      const newStoreId = makeServerId('loja');
      const newStore: Omit<StoreTenant, 'id'> = {
        organizationId: ent.organization.id,
        name: String(body.name || 'Nova Filial CampoPet').trim().slice(0, 120),
        cityUf: cityUfLabel(city),
        status: 'active',
        plan: ent.subscription.planId,
        ownerName: access.store.ownerName,
        ownerEmail: access.store.ownerEmail,
        contactPhone: String(body.contactPhone || access.store.contactPhone || '').slice(0, 30),
        maxUsers: ent.quotas.maxUsers === -1 ? 500 : ent.quotas.maxUsers,
        cnpj: String(body.cnpj || '').slice(0, 20),
        ...(access.store.isDemo ? { isDemo: true } : {}),
        createdByUid: decoded.uid,
      };

      const categories = toCategories((await categoriesRef(adminDb, sourceStoreId).get()).docs);
      await adminDb.runTransaction(async (tx) => {
        await assertQuotaInTx(tx, ent.organization.id, ent.subscription, branchCheck);
        tx.set(adminDb.doc(`stores/${newStoreId}`), {
          ...newStore,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        tx.set(adminDb.doc(`stores/${newStoreId}/settings/fiscal`), { uf: city.uf, cityCode: city.code });
        writeCategories(adminDb, tx, newStoreId, categories);
        tx.update(adminDb.doc(`organizations/${ent.organization.id}/usageMeters/current`), {
          activeStoresCount: FieldValue.increment(1),
          updatedAt: FieldValue.serverTimestamp(),
        });
      });

      res.status(201).json({ ok: true, store: { ...newStore, id: newStoreId }, correlationId });
    } catch (err) {
      sendErrorResponse(res, err, 'CREATE_BRANCH_ERROR', 'Erro ao adicionar filial.', correlationId);
    }
  });

  app.post('/api/pro/stock-transfer', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await verifyBearerToken(req.headers.authorization);
      const body = (req.body || {}) as {
        sourceStoreId?: string;
        targetStoreId?: string;
        variantId?: string;
        quantity?: number;
        transferKey?: string;
      };
      const sourceStoreId = String(body.sourceStoreId || '').trim();
      const targetStoreId = String(body.targetStoreId || '').trim();
      const variantId = String(body.variantId || '').trim();
      const transferKey = String(body.transferKey || '').trim();
      const qty = roundQty3(Number(body.quantity || 0));

      if (
        !VALID_ID_RE.test(sourceStoreId) ||
        !VALID_ID_RE.test(targetStoreId) ||
        sourceStoreId === targetStoreId ||
        !VALID_ID_RE.test(variantId) ||
        (transferKey && !VALID_ID_RE.test(transferKey)) ||
        !(qty > 0)
      ) {
        res.status(400).json({ error: 'INVALID_TRANSFER_INPUT', message: 'Informe o produto, a loja de destino e a quantidade.', correlationId });
        return;
      }

      const access = await resolveCallerAccess(decoded, sourceStoreId);
      if (!can(access.effectiveRole, 'ownStore')) {
        res.status(403).json({ error: 'FORBIDDEN', correlationId });
        return;
      }
      const ent = await assertEntitlementForStore(
        sourceStoreId,
        { feature: 'multi_store' },
        access.store,
      );

      const targetSnap = await adminDb.doc(`stores/${targetStoreId}`).get();
      if (!targetSnap.exists || targetSnap.data()?.organizationId !== ent.organization.id) {
        res.status(403).json({
          error: 'CROSS_ORG_FORBIDDEN',
          message: 'A filial de destino precisa pertencer à mesma organização.',
          correlationId,
        });
        return;
      }
      const targetStore = { id: targetSnap.id, ...(targetSnap.data() as Omit<StoreTenant, 'id'>) };

      const transferId = await transferStock(adminDb, {
        organizationId: ent.organization.id,
        source: access.store,
        target: targetStore,
        variantId,
        quantity: qty,
        actor: { uid: decoded.uid, name: access.displayName },
        transferKey,
      });
      publicCatalogCache.invalidate(sourceStoreId);
      publicCatalogCache.invalidate(targetStoreId);

      res.status(201).json({ ok: true, transferId, correlationId });
    } catch (err) {
      sendErrorResponse(res, err, 'TRANSFER_ERROR', 'Erro ao transferir estoque.', correlationId);
    }
  });

  // 10. Pagamentos Multi-Provedor por Loja (15 agências) extraido para server/routes/paymentRoutes.ts

  // Catálogo público somente-leitura por loja (sem custo, margem, fornecedor, fiscal ou PII)
  // Cache single-flight com TTL de 30s (+-20% jitter) + rate limit com memória limitada
  const publicCatalogRateLimiter = createBoundedRateLimiter({
    windowMs: 60 * 1000,
    maxPerWindow: 60,
    maxKeys: 5000,
  });

  app.get('/api/public/stores/:storeId/catalog', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const rate = publicCatalogRateLimiter.checkAndRecord(clientKey(req.ip));
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSec));
        res.status(429).json({
          error: 'RATE_LIMITED',
          message: 'Muitas requisições. Aguarde alguns segundos e tente novamente.',
          correlationId,
        });
        return;
      }

      const storeId = String(req.params.storeId || '').trim();
      if (!VALID_ID_RE.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', message: 'Identificador de loja inválido.', correlationId });
        return;
      }

      const { value: cachedResult, cacheStatus } = await publicCatalogCache.getOrLoad(
        storeId,
        async () => {
          const storeSnap = await adminDb.doc(`stores/${storeId}`).get();
          if (!storeSnap.exists) {
            return { kind: 'not_found' as const };
          }

          const store = { ...(storeSnap.data() as Omit<StoreTenant, 'id'>), id: storeSnap.id };
          if (store.status === 'suspended') {
            return { kind: 'suspended' as const };
          }
          const [mainSnap, catSnap, { products, variants }] = await Promise.all([
            adminDb.doc(`stores/${storeId}/settings/main`).get(),
            adminDb.collection(`stores/${storeId}/catalogCategories`).orderBy('sortOrder').get(),
            readPublicCatalogLists(storeId),
          ]);

          const mainSettings = mainSnap.exists
            ? (mainSnap.data() as Partial<StoreMainSettings>)
            : null;
          const categories = catSnap.docs.map(
            (d) => ({ id: d.id, ...(d.data() as Omit<CatalogCategory, 'id'>) }),
          );

          const payload = sanitizePublicStoreCatalog({
            store,
            mainSettings,
            categories,
            products,
            variants,
          });
          const jsonBuf = Buffer.from(JSON.stringify({ ok: true, ...payload }), 'utf8');
          const gzipBuf = zlib.gzipSync(jsonBuf, { level: 4 });
          const etag = `"cp-${crypto.createHash('sha1').update(jsonBuf).digest('hex').slice(0, 16)}"`;

          return {
            kind: 'ok' as const,
            jsonBuf,
            gzipBuf,
            etag,
          };
        },
        {
          resolveTtlMs(value) {
            if (value.kind === 'not_found') return 5_000;
            if (value.kind === 'suspended') return 10_000;
            return undefined;
          },
        },
      );

      res.setHeader('X-Cache', cacheStatus);

      if (cachedResult.kind === 'not_found') {
        res.status(404).json({ error: 'STORE_NOT_FOUND', message: 'Loja não encontrada.', correlationId });
        return;
      }

      if (cachedResult.kind === 'suspended') {
        res.status(403).json({
          error: 'STORE_SUSPENDED',
          message: 'Esta loja está temporariamente indisponível para pedidos on-line.',
          correlationId,
        });
        return;
      }

      res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
      res.setHeader('ETag', cachedResult.etag);
      res.setHeader('Vary', 'Accept-Encoding');

      const ifNoneMatch = req.header('if-none-match');
      if (ifNoneMatch && ifNoneMatch === cachedResult.etag) {
        res.status(304).end();
        return;
      }

      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      const acceptEncoding = String(req.header('accept-encoding') || '');
      if (acceptEncoding.includes('gzip') && cachedResult.jsonBuf.length >= 1024) {
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Length', String(cachedResult.gzipBuf.length));
        res.status(200).end(cachedResult.gzipBuf);
        return;
      }

      res.setHeader('Content-Length', String(cachedResult.jsonBuf.length));
      res.status(200).end(cachedResult.jsonBuf);
    } catch (err) {
      sendErrorResponse(
        res,
        err,
        'PUBLIC_CATALOG_ERROR',
        'Não foi possível carregar o catálogo desta loja.',
        correlationId,
      );
    }
  });

  // Pedidos do próprio cliente autenticado em uma loja pública
  app.get('/api/stores/:storeId/my-orders', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await verifyBearerToken(req.headers.authorization);
      const storeId = String(req.params.storeId || '').trim();
      if (!VALID_ID_RE.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }
      await resolveStorefrontCustomerAccess(decoded, storeId);
      const snap = await adminDb
        .collection(`stores/${storeId}/orders`)
        .where('customerUid', '==', decoded.uid)
        .limit(MY_ORDERS_READ)
        .get();
      const orders = sortNewestOrders(
        snap.docs
          .map((d) => ({ id: d.id, ...(d.data() as Omit<StoreOrder, 'id'>) }))
          // A venda do balcão sem cliente leva a conta de quem estava no caixa.
          .filter((order) => !isCounterSale(order)),
      )
        .slice(0, MY_ORDERS_SHOWN)
        .map(({ id, ...order }) => orderForCustomer(id, order));
      res.status(200).json({ ok: true, orders, correlationId });
    } catch (err) {
      sendErrorResponse(res, err, 'MY_ORDERS_ERROR', 'Erro ao consultar seus pedidos.', correlationId);
    }
  });

  /** O que o cliente vê da própria compra recorrente. */
  const subscriptionForCustomer = ({ customerUid: _uid, createdAt: _createdAt, updatedAt: _updatedAt, ...sub }: RecurringSubscription) => sub;

  // As regras do banco não deixam o cliente da loja virtual ler nem mudar as recorrentes: ele passa por aqui.
  app.get('/api/stores/:storeId/my-subscriptions', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await verifyBearerToken(req.headers.authorization);
      const storeId = String(req.params.storeId || '').trim();
      if (!VALID_ID_RE.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }
      await resolveStorefrontCustomerAccess(decoded, storeId);
      const snap = await adminDb.collection(`stores/${storeId}/subscriptions`).where('customerUid', '==', decoded.uid).get();
      const subscriptions = snap.docs
        .map((d) => subscriptionForCustomer({ ...(d.data() as RecurringSubscription), id: d.id }))
        .sort((a, b) => Number(a.status === 'cancelada') - Number(b.status === 'cancelada') || a.nextDeliveryDate.localeCompare(b.nextDeliveryDate));
      res.status(200).json({ ok: true, subscriptions, correlationId });
    } catch (err) {
      sendErrorResponse(res, err, 'MY_SUBSCRIPTIONS_ERROR', 'Erro ao consultar suas compras recorrentes.', correlationId);
    }
  });

  app.post('/api/stores/:storeId/my-subscriptions/:subscriptionId', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await verifyBearerToken(req.headers.authorization);
      const storeId = String(req.params.storeId || '').trim();
      const subscriptionId = String(req.params.subscriptionId || '').trim();
      const { status, frequencyDays, nextDeliveryDate, ...unknown } = (req.body || {}) as Record<string, unknown>;
      const today = todayIsoDate();
      const isDateOk =
        typeof nextDeliveryDate === 'string' &&
        isRealIsoDate(nextDeliveryDate) &&
        nextDeliveryDate >= today &&
        nextDeliveryDate <= addDaysIsoDate(today, 180);
      const changes = {
        ...(status !== undefined ? { status } : {}),
        ...(frequencyDays !== undefined ? { frequencyDays } : {}),
        ...(nextDeliveryDate !== undefined ? { nextDeliveryDate } : {}),
      };
      if (
        !VALID_ID_RE.test(storeId) ||
        !VALID_ID_RE.test(subscriptionId) ||
        Object.keys(unknown).length > 0 ||
        Object.keys(changes).length === 0 ||
        (status !== undefined && !['ativa', 'pausada', 'cancelada'].includes(String(status))) ||
        (frequencyDays !== undefined && ![15, 30, 45, 60].includes(frequencyDays as number)) ||
        (nextDeliveryDate !== undefined && !isDateOk)
      ) {
        res.status(400).json({ error: 'INVALID_INPUT', message: 'Confira a mudança pedida na compra recorrente.', correlationId });
        return;
      }
      await resolveStorefrontCustomerAccess(decoded, storeId);

      const ref = adminDb.doc(`stores/${storeId}/subscriptions/${subscriptionId}`);
      await adminDb.runTransaction(async (tx) => {
        const current = (await tx.get(ref)).data() as RecurringSubscription | undefined;
        if (!current || current.customerUid !== decoded.uid) {
          throw new OrderValidationError('SUBSCRIPTION_NOT_FOUND', 'Compra recorrente não encontrada.', 404);
        }
        if (current.status === 'cancelada') {
          throw new OrderValidationError('SUBSCRIPTION_CANCELLED', 'Esta compra recorrente foi cancelada. Para voltar, marque a opção na sacola em um novo pedido.', 409);
        }
        tx.update(ref, { ...changes, updatedAt: FieldValue.serverTimestamp() });
      });
      res.status(200).json({ ok: true, correlationId });
    } catch (err) {
      sendErrorResponse(res, err, 'SUBSCRIPTION_UPDATE_ERROR', 'Erro ao mudar a compra recorrente.', correlationId);
    }
  });

  // Rate limit em memória limitada para formulário comercial público (máx. 5 envios / 15 min por IP)
  const contactLeadRateLimiter = createBoundedRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxPerWindow: 5,
    maxKeys: 5000,
  });
  const ALLOWED_LEAD_PLANS = new Set(['starter', 'essential', 'pro', 'indeciso']);
  const ALLOWED_LEAD_STATUSES = new Set(['novo', 'contatado', 'fechado']);

  async function identifySuperAdmin(authHeader: string | undefined) {
    const decoded = await verifyBearerToken(authHeader);
    if (!decoded.email_verified) throw accessError(403, 'E-mail não verificado.');
    const profile = (await adminDb.doc(`users/${decoded.uid}`).get()).data() as Partial<UserProfile> | undefined;
    if (!isSuperAdmin(decoded, profile || null)) {
      throw accessError(403, 'Acesso restrito ao Administrador Geral CampoPet.');
    }
    return decoded;
  }

  async function requireSuperAdminCaller(authHeader: string | undefined) {
    const decoded = await identifySuperAdmin(authHeader);
    await assertSecondFactor(decoded);
    return decoded;
  }

  // Sem exigir o código: é aqui que o administrador descobre que precisa ligá-lo.
  app.get('/api/super-admin/security', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await identifySuperAdmin(req.headers.authorization);
      res.status(200).json({ isRequired: await isSecondFactorRequired(), hasSecondFactor: hasSecondFactor(decoded), correlationId });
    } catch (err) {
      sendErrorResponse(res, err, 'SECURITY_READ_ERROR', 'Não consegui ler a configuração de segurança.', correlationId);
    }
  });

  app.put('/api/super-admin/security', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await requireSuperAdminCaller(req.headers.authorization);
      const isRequired = (req.body || {}).isRequired;
      if (typeof isRequired !== 'boolean') {
        res.status(400).json({ error: 'INVALID_INPUT', message: 'Informe se o código passa a ser obrigatório.', correlationId });
        return;
      }
      // Quem não entrou com o código ficaria trancado do lado de fora ao ligar a exigência.
      if (isRequired && !hasSecondFactor(decoded)) {
        res.status(409).json({
          error: 'SECOND_FACTOR_MISSING',
          message: 'Ligue o código na sua conta, saia e entre de novo com ele. Depois torne o código obrigatório.',
          correlationId,
        });
        return;
      }
      await saveSecondFactorRequired(isRequired, decoded.uid);
      await recordPlatformAction(decoded, {
        action: 'platform.second_factor',
        entityType: 'platformSettings',
        entityId: 'security',
        summary: isRequired ? 'Código de verificação passou a ser obrigatório para administradores gerais' : 'Código de verificação deixou de ser obrigatório',
      });
      res.status(200).json({ isRequired, hasSecondFactor: hasSecondFactor(decoded), correlationId });
    } catch (err) {
      sendErrorResponse(res, err, 'SECURITY_SAVE_ERROR', 'Não consegui guardar a configuração de segurança.', correlationId);
    }
  });

  app.post('/api/public/contact-lead', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const rate = contactLeadRateLimiter.checkAndRecord(clientKey(req.ip));
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSec));
        res.status(429).json({
          error: 'RATE_LIMITED',
          message: 'Muitos envios recentes. Aguarde alguns minutos e tente novamente.',
          correlationId,
        });
        return;
      }

      const body = (req.body || {}) as {
        fullName?: unknown;
        phone?: unknown;
        interestedPlan?: unknown;
        website?: unknown;
      };

      const destinationEmail = contactDestination();

      // Honeypot anti-spam: responde 200 silenciosamente sem gravar
      if (typeof body.website === 'string' && body.website.trim().length > 0) {
        res.status(200).json({
          ok: true,
          leadId: makeServerId('lead'),
          emailDelivered: false,
          correlationId,
        });
        return;
      }

      const fullName = String(body.fullName || '').trim().replace(/\s+/g, ' ');
      const phoneDigits = String(body.phone || '').replace(/\D/g, '');
      const rawPlan = String(body.interestedPlan || 'indeciso').trim().toLowerCase();
      const interestedPlan = ALLOWED_LEAD_PLANS.has(rawPlan) ? rawPlan : 'indeciso';

      if (fullName.length < 3 || fullName.length > 140) {
        res.status(400).json({
          error: 'INVALID_NAME',
          message: 'Informe seu nome completo (entre 3 e 140 caracteres).',
          correlationId,
        });
        return;
      }
      if (phoneDigits.length < 10 || phoneDigits.length > 13) {
        res.status(400).json({
          error: 'INVALID_PHONE',
          message: 'Informe um telefone/WhatsApp válido com DDD.',
          correlationId,
        });
        return;
      }

      const leadId = makeServerId('lead');
      let emailDelivered = false;
      const webhookUrlRaw = String(process.env.CONTACT_EMAIL_WEBHOOK_URL || '').trim();
      if (webhookUrlRaw) {
        try {
          const parsedUrl = new URL(webhookUrlRaw);
          // Nome e telefone de quem pediu contato não saem em conexão aberta.
          if (parsedUrl.protocol === 'https:') {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 6000);
            try {
              const hookRes = await fetch(parsedUrl.toString(), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: controller.signal,
                body: JSON.stringify({
                  ...(destinationEmail ? { to: destinationEmail } : {}),
                  subject: `Novo interesse CampoPet — Plano ${interestedPlan.toUpperCase()}`,
                  leadId,
                  fullName,
                  phone: phoneDigits,
                  interestedPlan,
                  createdAtIso: new Date().toISOString(),
                }),
              });
              emailDelivered = hookRes.ok;
            } finally {
              clearTimeout(timer);
            }
          }
        } catch {
          emailDelivered = false;
        }
      }

      await adminDb.doc(`platformLeads/${leadId}`).set({
        fullName,
        phone: phoneDigits,
        interestedPlan,
        destinationEmail,
        emailDelivered,
        status: 'novo',
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });

      logStructured('info', 'platform.contact_lead.created', correlationId, {
        leadId,
        interestedPlan,
        emailDelivered,
      });

      res.status(200).json({
        ok: true,
        leadId,
        emailDelivered,
        correlationId,
      });
    } catch (err) {
      sendErrorResponse(
        res,
        err,
        'CONTACT_LEAD_ERROR',
        'Não foi possível registrar sua solicitação de contato.',
        correlationId,
      );
    }
  });

  app.get('/api/super-admin/leads', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      await requireSuperAdminCaller(req.headers.authorization);
      const snap = await adminDb
        .collection('platformLeads')
        .orderBy('createdAt', 'desc')
        .limit(100)
        .get();

      const leads = snap.docs.map((docSnap) => {
        const d = docSnap.data() as Record<string, unknown>;
        const rawCreated = d.createdAt as { toDate?: () => Date } | undefined;
        const createdAtIso =
          rawCreated && typeof rawCreated.toDate === 'function'
            ? rawCreated.toDate().toISOString()
            : '';
        return {
          id: docSnap.id,
          fullName: String(d.fullName || ''),
          phone: String(d.phone || ''),
          interestedPlan: String(d.interestedPlan || 'indeciso'),
          destinationEmail: String(d.destinationEmail || ''),
          emailDelivered: Boolean(d.emailDelivered),
          status: String(d.status || 'novo'),
          createdAtIso,
        };
      });

      res.status(200).json({
        ok: true,
        leads,
        contactEmail: contactDestination(),
        correlationId,
      });
    } catch (err) {
      sendErrorResponse(
        res,
        err,
        'SUPER_ADMIN_LEADS_ERROR',
        'Erro ao carregar contatos comerciais.',
        correlationId,
      );
    }
  });

  app.patch('/api/super-admin/leads/:leadId', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await requireSuperAdminCaller(req.headers.authorization);
      const leadId = String(req.params.leadId || '').trim();
      const status = String((req.body || {}).status || '').trim();
      if (!VALID_ID_RE.test(leadId) || !ALLOWED_LEAD_STATUSES.has(status)) {
        res.status(400).json({
          error: 'INVALID_INPUT',
          message: 'Identificador ou status inválido.',
          correlationId,
        });
        return;
      }

      const ref = adminDb.doc(`platformLeads/${leadId}`);
      const snap = await ref.get();
      if (!snap.exists) {
        res.status(404).json({
          error: 'NOT_FOUND',
          message: 'Contato não encontrado.',
          correlationId,
        });
        return;
      }

      await ref.update({
        status,
        updatedAt: FieldValue.serverTimestamp(),
      });
      await recordPlatformAction(decoded, { action: 'lead.status', entityType: 'lead', entityId: leadId, summary: `Contato marcado como ${status}` });

      res.status(200).json({ ok: true, correlationId });
    } catch (err) {
      sendErrorResponse(
        res,
        err,
        'SUPER_ADMIN_LEAD_UPDATE_ERROR',
        'Erro ao atualizar status do contato.',
        correlationId,
      );
    }
  });

  app.post('/api/super-admin/reset-api-keys', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await requireSuperAdminCaller(req.headers.authorization);
      const confirmReset = String((req.body || {}).confirmReset || '').trim();
      if (confirmReset !== 'RESET_ALL_KEYS') {
        res.status(400).json({
          error: 'CONFIRMATION_REQUIRED',
          message: 'Confirmação explícita obrigatória para resetar todas as chaves de API.',
          correlationId,
        });
        return;
      }

      let clearedSecretsCount = 0;
      let resetIntegrationsCount = 0;
      let revokedApiKeysCount = 0;

      let isComplete = false;
      try {
        const storesSnap = await adminDb.collection('stores').get();
        for (const storeDoc of storesSnap.docs) {
          const secretPaths = [
            `stores/${storeDoc.id}/secrets/mercadopago`,
            `stores/${storeDoc.id}/private_secrets/payments`,
          ];
          // Chaves do emissor de notas antigo. O certificado A1 da loja não é chave de API e fica guardado.
          const legacyFiscal = adminDb.doc(`stores/${storeDoc.id}/private_secrets/fiscal`);
          if ((await legacyFiscal.get()).exists) {
            const legacyFields = ['apiKeyEncrypted', 'apiSecretEncrypted', 'cscEncrypted', 'cscTokenEncrypted'];
            await legacyFiscal.update(Object.fromEntries(legacyFields.map((field) => [field, FieldValue.delete()])));
          }
          for (const sp of secretPaths) {
            const ref = adminDb.doc(sp);
            const snap = await ref.get();
            if (snap.exists) {
              await ref.delete();
              clearedSecretsCount += 1;
            }
          }

          const integRef = adminDb.doc(`stores/${storeDoc.id}/settings/integrations`);
          const integSnap = await integRef.get();
          if (integSnap.exists) {
            await integRef.update({
              mpConnected: false,
              mpPublicKey: '',
              mpMaskedAccessToken: '',
              updatedAt: FieldValue.serverTimestamp(),
            });
            resetIntegrationsCount += 1;
          }
        }

        const orgsSnap = await adminDb.collection('organizations').get();
        for (const orgDoc of orgsSnap.docs) {
          const keysSnap = await adminDb
            .collection(`organizations/${orgDoc.id}/apiKeys`)
            .where('active', '==', true)
            .get();
          for (const keyDoc of keysSnap.docs) {
            await keyDoc.ref.update({
              active: false,
              revokedAt: FieldValue.serverTimestamp(),
              revokedByUid: decoded.uid,
            });
            revokedApiKeysCount += 1;
          }
        }
        isComplete = true;
      } finally {
        // O que já foi apagado fica na trilha, mesmo quando a limpeza para no meio.
        logStructured('warn', 'super_admin.api_keys_reset', correlationId, {
          actorUid: decoded.uid,
          isComplete,
          clearedSecretsCount,
          resetIntegrationsCount,
          revokedApiKeysCount,
        });
        await recordPlatformAction(decoded, {
          action: 'platform.api_keys_reset',
          entityType: 'platform',
          entityId: 'api_keys',
          summary: `${isComplete ? '' : 'Interrompido por falha. '}Chaves apagadas: ${clearedSecretsCount} cofres de pagamento, ${resetIntegrationsCount} integrações e ${revokedApiKeysCount} chaves de API`,
        });
      }

      res.status(200).json({
        ok: true,
        clearedSecretsCount,
        resetIntegrationsCount,
        revokedApiKeysCount,
        correlationId,
      });
    } catch (err) {
      sendErrorResponse(
        res,
        err,
        'API_KEY_RESET_ERROR',
        'Erro ao resetar chaves de API armazenadas.',
        correlationId,
      );
    }
  });

  return app;
}

export async function startServer(): Promise<void> {
  const app = createApiApp();
  const httpServer = http.createServer(app);
  const port = Number(process.env.PORT || 3000);
  const isProduction = process.env.NODE_ENV === 'production';
  if (isProduction) startServerClock();

  const distDir = path.resolve(process.cwd(), 'dist');
  serveImages(app, { distDir, isProduction });

  if (!isProduction) {
    const hmrDisabled =
      process.env.DISABLE_HMR === 'true' ||
      Boolean(process.env.CONTROL_PLANE_PORT) ||
      Boolean(process.env.K_SERVICE);
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: { server: httpServer },
        ...(hmrDisabled ? { hmr: false, watch: null } : {}),
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    servePublicPages(app, distDir);
    app.use(
      express.static(distDir, {
        maxAge: '7d',
        setHeaders(res, filePath) {
          if (
            filePath.endsWith('.html') ||
            filePath.endsWith('sw.js') ||
            filePath.endsWith('registerSW.js') ||
            filePath.endsWith('manifest.webmanifest')
          ) {
            res.setHeader('Cache-Control', 'no-cache');
            return;
          }
          if (filePath.includes(`${path.sep}assets${path.sep}`) && !filePath.includes(`${path.sep}aistudio${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            return;
          }
          if (/\.(?:webp|jpg|jpeg|png|svg|ico|woff2?)$/i.test(filePath)) {
            setImageCache(res);
          }
        },
      }),
    );
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      if (isStaticFilePath(req.path)) {
        res.status(404).end();
        return;
      }
      sendPage(res, distDir);
    });
  }

  // Keep-alive alinhado ao Load Balancer / Cloud Run (60s idle)
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logStructured('info', 'server.shutdown_started', 'boot', { signal });
    const forceTimer = setTimeout(() => process.exit(0), 10_000);
    forceTimer.unref();
    httpServer.close(() => {
      void flushAccessLogs(3_000).finally(() => {
        clearTimeout(forceTimer);
        process.exit(0);
      });
    });
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));

  const credentials = detectGoogleCredentialsStatus();
  if (!credentials.configured) {
    logStructured('warn', 'firebase.adc_missing', 'boot', {
      source: credentials.source,
      message: credentials.message,
      projectId: FIREBASE_PROJECT_ID,
    });
  }

  if (isProduction) {
    for (const problem of findSecretProblems()) logStructured('warn', 'security.secret_problem', 'boot', { ...problem });
  }

  await new Promise<void>((resolve) => {
    httpServer.listen(port, '0.0.0.0', () => {
      logStructured('info', 'server.started', 'boot', {
        port,
        mode: isProduction ? 'production' : 'development',
        projectId: FIREBASE_PROJECT_ID,
        googleCredentialsSource: credentials.source,
      });
      resolve();
    });
  });
}
