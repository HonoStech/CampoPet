import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import express, { type NextFunction, type Request, type Response } from 'express';
import { FieldValue, type Transaction } from 'firebase-admin/firestore';
import { isValidCpfOrCnpj, normalizeCpfOrCnpj } from '../src/lib/fiscalIdentifiers.ts';
import { computeEffectiveQuotas } from '../src/lib/entitlements.ts';
import { allocateBatchesFEFO, roundQty3 } from '../src/lib/fefoEngine.ts';
import {
  canTransitionOrderStatus,
  normalizeAndValidateOrderItems,
  OrderValidationError,
  resolveStoreDiscounts,
  roundBrl,
  roundQty,
  type RequestedOrderItemInput,
  parseOrderLineItems,
} from '../src/lib/orderDomain.ts';
import { sanitizePublicStoreCatalog } from '../src/lib/storeLink.ts';
import { formatBRL } from '../src/lib/utils.ts';
import type {
  AddonId,
  BillingCycle,
  BillingInvoice,
  CatalogCategory,
  Customer,
  FinancialEntry,
  FiscalDocument,
  OrderLineItem,
  OrderStatus,
  OrganizationApiKey,
  PlanId,
  Product,
  ProductBatch,
  ProductVariant,
  RegisterCashMovement,
  RegisterSession,
  StockTransfer,
  StoreMainSettings,
  StoreOrder,
  StoreTenant,
  TaxRegime,
  UserProfile,
  UserRole,
} from '../src/types/domain.ts';
import {
  assertEntitlementForStore,
  ensureOrganizationStateForStore,
  EntitlementError,
  invalidateOrganizationEntitlementCache,
} from './entitlementGuard.ts';
import {
  adminDb,
  FIREBASE_PROJECT_ID,
  FIRESTORE_DATABASE_ID,
  verifyBearerToken,
} from './firebaseAdmin.ts';
import { fiscalJobRef, type FiscalJob } from './fiscalJobs.ts';
import { hasOpenNote } from './fiscalProvider.ts';
import { startFiscalClock } from './fiscalQueue.ts';
import {
  hasNoteToCancel,
  issueQueuedSale,
  loadIssueSettings,
  modelForOrder,
  needsNote,
  queueSaleIssue,
  settleCanceledOrder,
  triggerForStatus,
} from './fiscalSales.ts';
import { logHttpRequest, logStructured, newCorrelationId } from './logger.ts';
import { staffRole } from './pushNotifications.ts';
import { registerFiscalRoutes } from './routes/fiscalRoutes.ts';
import { registerPaymentRoutes } from './routes/paymentRoutes.ts';
import { registerPushRoutes } from './routes/pushRoutes.ts';
import type { RouteContext } from './routes/routeContext.ts';
import {
  activateOrganizationSubscription,
  confirmSimulatedInvoice,
  createSaasCheckoutSession,
  processSaasWebhook,
  changeSubscriptionAddon,
  verifySaasMercadoPagoWebhookSignature,
} from './saasBilling.ts';
import { cityUfLabel, requireMunicipio } from './municipios.ts';
import { readDeliveryAddress } from './recipientAddress.ts';
import { makeServerId } from './serverIds.ts';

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
const BOOTSTRAP_SUPER_ADMIN_EMAIL = 'aourui098@gmail.com';
const DEFAULT_CONTACT_EMAIL = 'erik.honorato_rod@outlook.com';

function todayIsoSaoPaulo(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + days));
  return dt.toISOString().slice(0, 10);
}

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

/** Cliente e soma do que ele ainda deve no crediário. Só lê, para poder ser chamada antes das gravações da transação. */
async function readCustomerCredit(tx: Transaction, storeId: string, customerId: string) {
  const customerRef = adminDb.doc(`stores/${storeId}/customers/${customerId}`);
  const [customerSnap, entriesSnap] = await Promise.all([
    tx.get(customerRef),
    tx.get(adminDb.collection(`stores/${storeId}/financialEntries`).where('customerId', '==', customerId)),
  ]);
  const openBrl = entriesSnap.docs
    .map((d) => d.data() as FinancialEntry)
    .filter((e) => e.type === 'crediario' && e.status !== 'pago')
    .reduce((sum, e) => roundBrl(sum + Number(e.amountBrl || 0)), 0);
  return {
    customerRef,
    customer: customerSnap.exists ? (customerSnap.data() as Partial<Customer>) : null,
    openBrl,
  };
}

const PDV_PAYMENT_METHODS = ['dinheiro', 'pix', 'debito', 'credito', 'crediario'] as const;
const FINANCIAL_PAYMENT_METHODS = [...PDV_PAYMENT_METHODS, 'boleto'] as const;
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
    code?: string;
    sefazCode?: string;
    recoverable?: boolean;
    document?: unknown;
  };
  const statusCode = typedErr.statusCode || 500;
  res.status(statusCode).json({
    error: typedErr.code || (statusCode === 401 || statusCode === 403 ? 'FORBIDDEN' : fallbackCode),
    message: err instanceof Error ? err.message : fallbackMessage,
    ...(typedErr.sefazCode ? { sefazCode: typedErr.sefazCode } : {}),
    ...(typedErr.recoverable !== undefined ? { recoverable: typedErr.recoverable } : {}),
    ...(typedErr.document ? { document: typedErr.document } : {}),
    correlationId,
  });
}

async function resolveCallerAccess(
  uid: string,
  email: string | undefined,
  emailVerified: boolean | undefined,
  storeId: string,
): Promise<{
  effectiveRole: UserRole;
  displayName: string;
  store: StoreTenant;
}> {
  if (!emailVerified) {
    const err = new Error('E-mail não verificado.');
    (err as Error & { statusCode?: number }).statusCode = 403;
    throw err;
  }

  const [storeSnap, userSnap] = await Promise.all([
    adminDb.doc(`stores/${storeId}`).get(),
    adminDb.doc(`users/${uid}`).get(),
  ]);

  if (!storeSnap.exists) {
    const err = new Error('Loja não encontrada.');
    (err as Error & { statusCode?: number }).statusCode = 404;
    throw err;
  }

  const store = { id: storeSnap.id, ...(storeSnap.data() as Omit<StoreTenant, 'id'>) };
  if (store.status === 'suspended') {
    const err = new Error('Loja temporariamente suspensa.');
    (err as Error & { statusCode?: number }).statusCode = 403;
    throw err;
  }

  const userProfile = userSnap.exists ? (userSnap.data() as Partial<UserProfile>) : null;
  const emailLower = (email || '').trim().toLowerCase();
  const isBootstrapSuper = emailLower === BOOTSTRAP_SUPER_ADMIN_EMAIL;
  const isSuper =
    isBootstrapSuper ||
    (userProfile?.active === true && userProfile?.role === 'super_admin');
  const isDemoStore =
    store.isDemo === true &&
    (storeId === 'demo_campopet' || store.organizationId === 'org_demo_campopet');

  if (isSuper) {
    if (!isDemoStore) {
      const err = new Error(
        'Administrador Geral não tem acesso operacional a lojas assinantes.',
      );
      (err as Error & { statusCode?: number }).statusCode = 403;
      throw err;
    }
    return {
      effectiveRole: 'admin',
      displayName: userProfile?.displayName || emailLower || 'Apresentação CampoPet',
      store,
    };
  }

  const role = await staffRole(userProfile, store);
  if (role) {
    return {
      effectiveRole: role,
      displayName: userProfile?.displayName || emailLower || 'Usuário CampoPet',
      store,
    };
  }

  if (isDemoStore) {
    return {
      effectiveRole: 'customer',
      displayName: userProfile?.displayName || emailLower || 'Cliente Demonstração',
      store,
    };
  }

  const err = new Error('Usuário sem vínculo ativo com esta loja.');
  (err as Error & { statusCode?: number }).statusCode = 403;
  throw err;
}

/**
 * Permite que qualquer cliente autenticado (e-mail verificado) faça pedidos,
 * consulte seus próprios pedidos e gere pagamento em uma loja pública ativa.
 * Mantém o isolamento operacional (super_admin não opera lojas assinantes).
 */
async function resolveStorefrontCustomerAccess(
  uid: string,
  email: string | undefined,
  emailVerified: boolean | undefined,
  storeId: string,
): Promise<{
  effectiveRole: UserRole;
  displayName: string;
  store: StoreTenant;
}> {
  if (!emailVerified) {
    const err = new Error('E-mail não verificado.');
    (err as Error & { statusCode?: number }).statusCode = 403;
    throw err;
  }

  const [storeSnap, userSnap] = await Promise.all([
    adminDb.doc(`stores/${storeId}`).get(),
    adminDb.doc(`users/${uid}`).get(),
  ]);

  if (!storeSnap.exists) {
    const err = new Error('Loja não encontrada.');
    (err as Error & { statusCode?: number }).statusCode = 404;
    throw err;
  }

  const store = { id: storeSnap.id, ...(storeSnap.data() as Omit<StoreTenant, 'id'>) };
  if (store.status === 'suspended') {
    const err = new Error('Loja temporariamente suspensa.');
    (err as Error & { statusCode?: number }).statusCode = 403;
    throw err;
  }

  const userProfile = userSnap.exists ? (userSnap.data() as Partial<UserProfile>) : null;
  const emailLower = (email || '').trim().toLowerCase();
  const isSuper =
    emailLower === BOOTSTRAP_SUPER_ADMIN_EMAIL ||
    (userProfile?.active === true && userProfile?.role === 'super_admin');
  const isDemoStore =
    store.isDemo === true &&
    (storeId === 'demo_campopet' || store.organizationId === 'org_demo_campopet');

  if (isSuper) {
    if (!isDemoStore) {
      const err = new Error(
        'Administrador Geral não pode realizar pedidos em lojas assinantes.',
      );
      (err as Error & { statusCode?: number }).statusCode = 403;
      throw err;
    }
    return {
      effectiveRole: 'admin',
      displayName: userProfile?.displayName || emailLower || 'Apresentação CampoPet',
      store,
    };
  }

  if (
    userProfile &&
    userProfile.active === true &&
    (userProfile.storeId === storeId ||
      ((userProfile.role === 'admin' || userProfile.role === 'manager') &&
        Boolean(userProfile.organizationId) &&
        userProfile.organizationId === store.organizationId))
  ) {
    return {
      effectiveRole: (userProfile.role as UserRole) || 'customer',
      displayName: userProfile.displayName || emailLower || 'Cliente CampoPet',
      store,
    };
  }

  return {
    effectiveRole: 'customer',
    displayName: userProfile?.displayName || emailLower.split('@')[0] || 'Cliente CampoPet',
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
    // Pedidos antigos com muitos itens foram gravados cortados: o estorno precisa ser manual.
    logStructured('error', 'orders.stock_restore_failed', newCorrelationId(), { storeId, orderId });
    return;
  }

  const variantRefs = lineItems.map((l) =>
    adminDb.doc(`stores/${storeId}/productVariants/${l.variantId}`),
  );
  const variantSnaps = await tx.getAll(...variantRefs);

  variantSnaps.forEach((snap, idx) => {
    if (!snap.exists) return;
    const line = lineItems[idx];
    const current = snap.data() as ProductVariant;
    const previousQty = Number(current.stockQty || 0);
    const newQty = roundQty(previousQty + Number(line.qty || 0));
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
      quantityDelta: Number(line.qty || 0),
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

export interface BoundedRateLimiter {
  checkAndRecord(
    key: string,
    now?: number,
  ): { allowed: boolean; remaining: number; retryAfterSec: number };
  size(): number;
}

interface SlidingCounterBucket {
  windowStart: number;
  count: number;
  prevCount: number;
}

export function createBoundedRateLimiter(options: {
  windowMs: number;
  maxPerWindow: number;
  maxKeys?: number;
}): BoundedRateLimiter {
  const { windowMs, maxPerWindow, maxKeys = 5000 } = options;
  const buckets = new Map<string, SlidingCounterBucket>();
  let lastPruneAt = 0;

  const prune = (now: number) => {
    lastPruneAt = now;
    const expireBefore = now - windowMs * 2;
    for (const [k, b] of buckets.entries()) {
      if (b.windowStart < expireBefore) {
        buckets.delete(k);
      }
    }
    while (buckets.size >= maxKeys) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  };

  return {
    checkAndRecord(key: string, now = Date.now()) {
      const safeKey = String(key || 'unknown').slice(0, 64);
      const currentWindowStart = Math.floor(now / windowMs) * windowMs;
      let bucket = buckets.get(safeKey);

      if (!bucket) {
        if (buckets.size >= maxKeys && now - lastPruneAt > 1_000) {
          prune(now);
        } else if (buckets.size >= maxKeys) {
          const oldestKey = buckets.keys().next().value;
          if (oldestKey !== undefined) buckets.delete(oldestKey);
        }
        bucket = { windowStart: currentWindowStart, count: 0, prevCount: 0 };
      } else if (bucket.windowStart !== currentWindowStart) {
        const windowsElapsed = Math.floor((currentWindowStart - bucket.windowStart) / windowMs);
        bucket.prevCount = windowsElapsed === 1 ? bucket.count : 0;
        bucket.count = 0;
        bucket.windowStart = currentWindowStart;
      }

      const elapsedRatio = Math.min(1, Math.max(0, (now - currentWindowStart) / windowMs));
      const weightedCount = bucket.prevCount * (1 - elapsedRatio) + bucket.count;

      if (weightedCount >= maxPerWindow) {
        buckets.delete(safeKey);
        buckets.set(safeKey, bucket);
        const retryAfterSec = Math.max(1, Math.ceil((currentWindowStart + windowMs - now) / 1000));
        return { allowed: false, remaining: 0, retryAfterSec };
      }

      bucket.count += 1;
      buckets.delete(safeKey);
      buckets.set(safeKey, bucket);
      const remaining = Math.max(0, Math.floor(maxPerWindow - (weightedCount + 1)));
      return { allowed: true, remaining, retryAfterSec: 0 };
    },
    size() {
      return buckets.size;
    },
  };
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
  app.set('trust proxy', 1);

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
      await adminDb.doc('test/connection').get();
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
      data?: { id?: string | number };
    };

    const eventType = String(body.type || body.action || req.query.topic || '').toLowerCase();
    const resourceId = String(req.query['data.id'] || body.data?.id || req.query.id || '').trim();

    const isBillingEvent =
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
      const result = await processSaasWebhook({ eventType, resourceId, correlationId });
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
    resolveStorefrontCustomerAccess,
    invalidatePublicCatalogCache: (id?: string) => publicCatalogCache.invalidate(id),
  };
  registerFiscalRoutes(app, routeContext);
  registerPushRoutes(app, routeContext);
  registerPaymentRoutes(app, routeContext);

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

      const { store, effectiveRole } = await resolveCallerAccess(
        decoded.uid,
        decoded.email,
        decoded.email_verified,
        storeId,
      );
      // Cliente da loja virtual não vê nada da empresa. Da equipe, só quem administra vê cobranças e chaves.
      if (effectiveRole === 'customer' && !store.isDemo) {
        res.status(403).json({ error: 'FORBIDDEN', message: 'Só a equipe da loja vê o plano.', correlationId });
        return;
      }
      const canSeeInvoices = store.isDemo || effectiveRole === 'admin' || effectiveRole === 'manager';
      const canSeeKeys = store.isDemo || effectiveRole === 'admin';

      const state = await ensureOrganizationStateForStore(storeId);
      const quotas = computeEffectiveQuotas(state.subscription);
      const orgRef = adminDb.doc(`organizations/${state.organization.id}`);

      const [invoices, storesSnap, apiKeys] = await Promise.all([
        canSeeInvoices
          ? orgRef.collection('invoices').orderBy('issuedAt', 'desc').limit(20).get().then((s) => s.docs)
          : [],
        adminDb
          .collection('stores')
          .where('organizationId', '==', state.organization.id)
          .limit(30)
          .get(),
        canSeeKeys ? orgRef.collection('apiKeys').limit(20).get().then((s) => s.docs) : [],
      ]);

      res.status(200).json({
        organization: state.organization,
        subscription: state.subscription,
        usage: state.usage,
        quotas: {
          ...quotas,
          features: Array.from(quotas.features),
        },
        invoices: invoices.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<BillingInvoice, 'id'>),
        })),
        stores: storesSnap.docs
          .map((d) => ({
            id: d.id,
            ...(d.data() as Omit<StoreTenant, 'id'>),
          }))
          .filter((s) => s.status !== 'suspended'),
        apiKeys: apiKeys.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<OrganizationApiKey, 'id'>),
        })),
        correlationId,
      });
    } catch (err) {
      sendErrorResponse(res, err, 'BILLING_LOAD_ERROR', 'Falha ao carregar plano.', correlationId);
    }
  });

  app.post('/api/billing/checkout', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await verifyBearerToken(req.headers.authorization);
      const body = (req.body || {}) as {
        storeId?: string;
        targetPlanId?: PlanId;
        billingCycle?: BillingCycle;
        paymentMethod?: 'pix' | 'cartao_recorrente';
        addons?: Partial<Record<AddonId, number>>;
      };
      const storeId = String(body.storeId || '').trim();
      if (!VALID_ID_RE.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }

      const access = await resolveCallerAccess(
        decoded.uid,
        decoded.email,
        decoded.email_verified,
        storeId,
      );
      if (access.effectiveRole !== 'admin') {
        res.status(403).json({
          error: 'FORBIDDEN',
          message: 'Apenas o Proprietário / Administrador pode alterar a assinatura.',
          correlationId,
        });
        return;
      }

      const targetPlanId: PlanId =
        body.targetPlanId === 'starter' || body.targetPlanId === 'pro'
          ? body.targetPlanId
          : 'essential';
      const billingCycle: BillingCycle =
        body.billingCycle === 'annual' ? 'annual' : 'monthly';
      const paymentMethod =
        body.paymentMethod === 'cartao_recorrente' ? 'cartao_recorrente' : 'pix';

      const result = await createSaasCheckoutSession({
        storeId,
        store: access.store,
        targetPlanId,
        billingCycle,
        paymentMethod,
        payerEmail: decoded.email || access.store.ownerEmail,
        addons: body.addons,
        correlationId,
      });

      res.status(200).json({ ok: true, ...result, correlationId });
    } catch (err) {
      sendErrorResponse(res, err, 'CHECKOUT_ERROR', 'Erro ao gerar cobrança.', correlationId);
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

      const access = await resolveCallerAccess(
        decoded.uid,
        decoded.email,
        decoded.email_verified,
        storeId,
      );
      if (access.effectiveRole !== 'admin') {
        res.status(403).json({ error: 'FORBIDDEN', correlationId });
        return;
      }

      const subscription = await confirmSimulatedInvoice({ storeId, store: access.store, invoiceId });

      res.status(200).json({ ok: true, subscription, correlationId });
    } catch (err) {
      sendErrorResponse(res, err, 'SANDBOX_CONFIRM_ERROR', 'Falha ao ativar plano.', correlationId);
    }
  });

  app.post('/api/billing/addons', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await verifyBearerToken(req.headers.authorization);
      const body = (req.body || {}) as {
        storeId?: string;
        addonId?: AddonId;
        delta?: number;
      };
      const storeId = String(body.storeId || '').trim();
      if (!VALID_ID_RE.test(storeId) || !body.addonId) {
        res.status(400).json({ error: 'INVALID_INPUT', correlationId });
        return;
      }
      const access = await resolveCallerAccess(
        decoded.uid,
        decoded.email,
        decoded.email_verified,
        storeId,
      );
      if (access.effectiveRole !== 'admin') {
        res.status(403).json({ error: 'FORBIDDEN', correlationId });
        return;
      }

      const result = await changeSubscriptionAddon({
        storeId,
        store: access.store,
        addonId: body.addonId,
        delta: Number(body.delta ?? 1),
        payerEmail: decoded.email || access.store.ownerEmail,
        correlationId,
      });
      res.status(200).json({ ok: true, ...result, correlationId });
    } catch (err) {
      sendErrorResponse(res, err, 'ADDON_ERROR', 'Falha ao atualizar add-on.', correlationId);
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
        const access = await resolveCallerAccess(
          decoded.uid,
          decoded.email,
          decoded.email_verified,
          storeId,
        );
        if (!access.store.isDemo) {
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

        const sub = await activateOrganizationSubscription({
          organizationId: organization.id,
          targetPlanId: planId,
          billingCycle,
          addons: sanitizedAddons,
        });

        const todayIso = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'America/Sao_Paulo',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(new Date());
        const [ty, tm, td] = todayIso.split('-').map(Number);
        const trialEndIso = new Date(Date.UTC(ty, (tm || 1) - 1, (td || 1) + 20))
          .toISOString()
          .slice(0, 10);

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

            const activeStoresSnap = await adminDb
              .collection('stores')
              .where('organizationId', '==', organization.id)
              .where('status', '!=', 'suspended')
              .get();
            await adminDb.doc(`organizations/${organization.id}/usageMeters/current`).set(
              {
                activeStoresCount: Math.max(2, activeStoresSnap.size),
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
            const activeStoresSnap = await adminDb
              .collection('stores')
              .where('organizationId', '==', organization.id)
              .where('status', '!=', 'suspended')
              .get();
            await adminDb.doc(`organizations/${organization.id}/usageMeters/current`).set(
              {
                activeStoresCount: Math.max(1, activeStoresSnap.size),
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

  async function seedDemoSaasWorkspaceOnServer(
    storeId: string,
    orgId: string,
    actorUid: string,
    actorName: string,
    forceReset: boolean,
  ): Promise<void> {
    const todayIso = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    const [ty, tm, td] = todayIso.split('-').map(Number);
    const addDays = (delta: number) =>
      new Date(Date.UTC(ty, (tm || 1) - 1, (td || 1) + delta)).toISOString().slice(0, 10);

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
      const access = await resolveCallerAccess(
        decoded.uid,
        decoded.email,
        decoded.email_verified,
        storeId,
      );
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

      const access = await resolveCallerAccess(
        decoded.uid,
        decoded.email,
        decoded.email_verified,
        storeId,
      );
      if (
        access.effectiveRole !== 'admin' &&
        access.effectiveRole !== 'manager' &&
        access.effectiveRole !== 'cashier'
      ) {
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

      const ent = await assertEntitlementForStore(
        storeId,
        {
          feature: 'register_cash_control',
          quota: 'activeRegisters',
          incrementBy: 1,
        },
        access.store,
      );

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
        const access = await resolveCallerAccess(
          decoded.uid,
          decoded.email,
          decoded.email_verified,
          storeId,
        );
        if (access.effectiveRole === 'customer' || access.effectiveRole === 'stockist') {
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
          const movements = [...(cur.movements || []), movement];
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
        const access = await resolveCallerAccess(
          decoded.uid,
          decoded.email,
          decoded.email_verified,
          storeId,
        );
        if (access.effectiveRole === 'customer' || access.effectiveRole === 'stockist') {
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
          const movements = [...(cur.movements || []), closeMove];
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
        items?: RequestedOrderItemInput[];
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

      const access = await resolveCallerAccess(
        decoded.uid,
        decoded.email,
        decoded.email_verified,
        storeId,
      );
      if (access.effectiveRole === 'customer' || access.effectiveRole === 'stockist') {
        res.status(403).json({
          error: 'FORBIDDEN',
          message: 'Apenas operadores de PDV, gerentes ou administradores finalizam vendas no balcão.',
          correlationId,
        });
        return;
      }

      const ent = await assertEntitlementForStore(storeId, { feature: 'pdv_offline' }, access.store);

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
      const discountPercent = Math.min(30, Math.max(0, requestedDiscount));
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
        await assertEntitlementForStore(storeId, { feature: 'crediario_caderneta' }, access.store);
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

      const today = todayIsoSaoPaulo();
      const idempRef = adminDb.doc(
        `stores/${storeId}/idempotencyKeys/pdv_${clientTransactionId}`,
      );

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

        const credit = paymentMethod === 'crediario' ? await readCustomerCredit(tx, storeId, customerId) : null;
        // Venda feita sem internet já saiu da loja: é gravada mesmo assim, com aviso para o gerente.
        const isOfflineReplay = Boolean(body.createdOfflineAt);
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

        const batchById = new Map(allBatches.map((b) => [b.id, b]));
        const lineItems: OrderLineItem[] = [];
        let subtotalBrl = 0;

        for (const [vid, qty] of qtyMap.entries()) {
          const v = variantsById.get(vid)!;
          if (!v.active) {
            throw new OrderValidationError('VARIANT_INACTIVE', `${v.productName} inativo.`, 422);
          }
          const available = roundQty3(v.stockQty - (v.reservedQty || 0));
          if (qty > available) {
            throw new OrderValidationError(
              'INSUFFICIENT_STOCK',
              `Estoque insuficiente para ${v.productName} (${v.label}): disponível ${available}.`,
              409,
            );
          }

          const fefo = allocateBatchesFEFO(allBatches, vid, qty, today);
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
            quantityDelta: -qty,
            previousQty: v.stockQty,
            newQty: nextStock,
            reason: `Venda PDV (${paymentMethod})${firstAlloc ? ` · Lote FEFO ${firstAlloc.batchCode}` : ''}`.slice(0, 240),
            nfeKey: '',
            actorUid: decoded.uid,
            actorName: access.displayName.slice(0, 120),
            createdAt: FieldValue.serverTimestamp(),
          });

          const unitPrice = roundBrl(v.salePrice);
          subtotalBrl = roundBrl(subtotalBrl + roundBrl(unitPrice * qty));
          lineItems.push({
            variantId: vid,
            productId: v.productId,
            productName: v.productName,
            label: v.label,
            qty,
            unitPrice,
            isBulk: Boolean(v.isBulk),
            excludeFromFiscal: Boolean(v.excludeFromFiscal) || hasManualNonFiscalBatch,
          });
        }

        const discountBrl = roundBrl(subtotalBrl * (discountPercent / 100));
        const totalBrl = roundBrl(Math.max(0, subtotalBrl - discountBrl));
        let creditWarning: string | undefined;
        const creditLimit = Number(credit?.customer?.creditLimit) || 0;
        if (credit && creditLimit > 0 && roundBrl(credit.openBrl + totalBrl) > creditLimit) {
          const available = roundBrl(Math.max(0, creditLimit - credit.openBrl));
          const detail = `limite ${formatBRL(creditLimit)}, em aberto ${formatBRL(credit.openBrl)}, disponível ${formatBRL(available)}`;
          if (!isOfflineReplay) {
            throw new OrderValidationError(
              'CREDIT_LIMIT_EXCEEDED',
              `Venda acima do limite de crédito do cliente (${detail}). Receba parte da dívida, use outra forma de pagamento ou peça ao gerente para rever o limite.`,
              422,
            );
          }
          creditWarning = `Venda feita sem internet passou do limite de crédito do cliente (${detail}, venda ${formatBRL(totalBrl)}).`;
        }
        if (credit?.customer) {
          tx.update(credit.customerRef, {
            creditBalance: roundBrl(credit.openBrl + totalBrl),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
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
          createdAtIso: new Date().toISOString(),
        };
        const expectedCashDelta = paymentMethod === 'dinheiro' ? totalBrl : 0;
        tx.update(regRef, {
          expectedCashBrl: roundBrl((reg.expectedCashBrl || 0) + expectedCashDelta),
          totalSalesBrl: roundBrl((reg.totalSalesBrl || 0) + totalBrl),
          salesCount: Number(reg.salesCount || 0) + 1,
          movements: [...(reg.movements || []).slice(-60), regMov],
          updatedAt: FieldValue.serverTimestamp(),
        });

        if (paymentMethod === 'crediario') {
          const entryId = makeServerId('fin');
          const finEntry: Omit<FinancialEntry, 'createdAt' | 'updatedAt'> = {
            id: entryId,
            organizationId: ent.organization.id,
            storeId,
            type: 'crediario',
            category: 'Venda Crediário PDV',
            description: `Crediário ${orderNumber} · ${itemsSummary}`.slice(0, 160),
            counterpartyName: (body.customerName || 'Cliente Crediário').slice(0, 120),
            customerId,
            saleId: orderId,
            paymentMethod: 'crediario',
            amountBrl: totalBrl,
            dueDate: addDaysIso(today, 30),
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
          creditWarning,
        };
      });

      let fiscalDoc: FiscalDocument | null = null;
      let fiscalWarning = txRes.fiscalNotice || undefined;
      let isFiscalPending = false;

      if (txRes.idempotentReplay && txRes.order?.fiscalDocId) {
        const docSnap = await adminDb
          .doc(`stores/${storeId}/fiscalDocuments/${txRes.order.fiscalDocId}`)
          .get();
        if (docSnap.exists) {
          fiscalDoc = { id: docSnap.id, ...(docSnap.data() as Omit<FiscalDocument, 'id'>) };
        }
      }

      // No reenvio, a emissão é retomada se a primeira tentativa não chegou a gerar a nota.
      if (!fiscalDoc && txRes.order && issueModel) {
        const issued = await issueQueuedSale(storeId, txRes.order.id, correlationId, { isForced: true });
        if (issued === 'pending') {
          isFiscalPending = true;
          fiscalWarning = 'Venda gravada. A SEFAZ está demorando a responder: a nota continua sendo enviada e aparece em Pendências.';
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
        ...(txRes.creditWarning ? { creditWarning: txRes.creditWarning } : {}),
        correlationId,
      });
    } catch (err) {
      sendErrorResponse(res, err, 'PDV_SYNC_ERROR', 'Erro ao sincronizar venda PDV.', correlationId);
    }
  });

  // 5. Pedidos do Catalogo Digital (transacional + idempotente no servidor)
  app.post('/api/orders', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await verifyBearerToken(req.headers.authorization);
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
      const { displayName, store } = await resolveStorefrontCustomerAccess(
        decoded.uid,
        decoded.email,
        decoded.email_verified,
        storeId,
      );

      const deliveryAddress =
        fulfillmentType === 'retirada'
          ? `Retirada na loja · ${store.cityUf}`.slice(0, 240)
          : rawAddress;

      const today = todayIsoSaoPaulo();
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
          const existingIdemp = idempSnap.data() as { orderId: string };
          const existingOrderSnap = await tx.get(
            adminDb.doc(`stores/${storeId}/orders/${existingIdemp.orderId}`),
          );
          if (existingOrderSnap.exists) {
            return {
              idempotentReplay: true,
              order: {
                id: existingOrderSnap.id,
                ...(existingOrderSnap.data() as Omit<StoreOrder, 'id'>),
              },
              subscriptionId: null,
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
          },
        );

        const orderId = makeServerId('ord');
        const orderRef = adminDb.doc(`stores/${storeId}/orders/${orderId}`);

        for (const line of pricing.lineItems) {
          const variant = variantsById.get(line.variantId)!;
          const newQty = roundQty(variant.stockQty - line.qty);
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

        let subscriptionId: string | null = null;
        if (isRecurring && pricing.lineItems[0]) {
          const first = pricing.lineItems[0];
          const requestedPetName =
            typeof body.petName === 'string' ? body.petName.trim().slice(0, 80) : '';
          subscriptionId = makeServerId('sub');
          tx.set(adminDb.doc(`stores/${storeId}/subscriptions/${subscriptionId}`), {
            customerUid: decoded.uid,
            customerName: customerLabel.slice(0, 140),
            petName: requestedPetName || (store.isDemo ? 'Thor' : ''),
            variantId: first.variantId,
            productName: first.productName.slice(0, 140),
            variantLabel: first.label.slice(0, 60),
            quantity: first.qty,
            unitPriceBrl: first.unitPrice,
            discountPercent: recurringDiscountPercent,
            frequencyDays,
            status: 'ativa',
            paymentMethod: paymentMethod === 'pix' ? 'pix_automatico' : 'cartao',
            nextDeliveryDate: addDaysIso(today, frequencyDays),
            isDemoShowcase: false,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }

        tx.set(idempRef, {
          orderId,
          subscriptionId,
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
        order: txResult.order,
        subscriptionId: txResult.subscriptionId,
        correlationId,
      });
    } catch (err) {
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

      const { effectiveRole, displayName, store } = await resolveStorefrontCustomerAccess(
        decoded.uid,
        decoded.email,
        decoded.email_verified,
        storeId,
      );

      const emailLower = (decoded.email || '').toLowerCase();
      const userSnap = await adminDb.doc(`users/${decoded.uid}`).get();
      const isSuperAdminDemo =
        storeId === 'demo_campopet' &&
        (emailLower === BOOTSTRAP_SUPER_ADMIN_EMAIL ||
          (userSnap.exists && userSnap.data()?.role === 'super_admin'));
      const actorRole: UserRole =
        isSuperAdminDemo && body.asStoreStaff === true ? 'admin' : effectiveRole;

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
                ...(order.paymentStatus === 'paid' ? { mpPaymentStatusDetail: 'refund_required' } : {}),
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
        if (nextStatus === 'cancelado') {
          settleCanceledOrder(tx, {
            storeId,
            orderId,
            orderNumber: order.orderNumber,
            note,
            job: jobSnap.data() as FiscalJob | undefined,
            hasOpenNote: isNoteOpen,
          });
        }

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
          fiscalNotice: queued?.notice || '',
        };
      });

      let fiscalMessage = updated.fiscalNotice;
      if (nextStatus === 'cancelado') {
        publicCatalogCache.invalidate(storeId);
        if (actorRole !== 'customer' && (await hasNoteToCancel(storeId, orderId))) {
          fiscalMessage = 'A nota deste pedido continua valendo. Cancele a nota no Hub Fiscal, em Pendências, ou faça a devolução.';
        }
      }
      if (updated.isNoteQueued) {
        const issued = await issueQueuedSale(storeId, orderId, correlationId);
        fiscalMessage =
          issued === 'pending'
            ? 'A nota do pedido está sendo enviada à SEFAZ.'
            : issued?.problem
              ? `A nota do pedido ainda não saiu: ${issued.problem}`
              : issued?.document
                ? `Nota ${issued.document.model === '55' ? 'NF-e' : 'NFC-e'} nº ${issued.document.number} autorizada.`
                : fiscalMessage;
      }

      const { isNoteQueued: _isNoteQueued, fiscalNotice: _fiscalNotice, ...result } = updated;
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
      const access = await resolveCallerAccess(decoded.uid, decoded.email, decoded.email_verified, storeId);
      if (access.effectiveRole === 'customer' || access.effectiveRole === 'stockist') {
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
      const dueDate = String(body.dueDate || todayIsoSaoPaulo()).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || Number.isNaN(Date.parse(dueDate))) {
        res.status(400).json({ error: 'INVALID_DUE_DATE', message: 'Data de vencimento inválida.', correlationId });
        return;
      }
      const entryPaymentMethod = body.paymentMethod || (normalizedType === 'crediario' ? 'crediario' : 'pix');
      if (!FINANCIAL_PAYMENT_METHODS.includes(entryPaymentMethod)) {
        res.status(400).json({ error: 'INVALID_PAYMENT_METHOD', message: 'Forma de pagamento inválida.', correlationId });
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
        ...(body.status === 'pago' ? { paidAt: todayIsoSaoPaulo() } : {}),
        createdByUid: decoded.uid,
      };
      await adminDb.doc(`stores/${storeId}/financialEntries/${entryId}`).set({
        ...entry,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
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
        const access = await resolveCallerAccess(decoded.uid, decoded.email, decoded.email_verified, storeId);
        if (access.effectiveRole === 'customer' || access.effectiveRole === 'stockist') {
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
        await assertEntitlementForStore(
          storeId,
          {
            feature: entryData.type === 'crediario' ? 'crediario_caderneta' : 'financial_module',
          },
          access.store,
        );

        await adminDb.runTransaction(async (tx) => {
          const fresh = (await tx.get(entryRef)).data() as FinancialEntry;
          if (fresh.status === 'pago') return;
          const saleRef =
            fresh.type === 'crediario' && VALID_ID_RE.test(fresh.saleId || '')
              ? adminDb.doc(`stores/${storeId}/orders/${fresh.saleId}`)
              : null;
          const saleSnap = saleRef ? await tx.get(saleRef) : null;
          const credit =
            fresh.type === 'crediario' && VALID_ID_RE.test(fresh.customerId || '')
              ? await readCustomerCredit(tx, storeId, String(fresh.customerId))
              : null;
          tx.update(entryRef, {
            status: 'pago',
            paidAt: todayIsoSaoPaulo(),
            updatedAt: FieldValue.serverTimestamp(),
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
        });
        res.status(200).json({ ok: true, entryId, status: 'pago', correlationId });
      } catch (err) {
        sendErrorResponse(res, err, 'FINANCIAL_SETTLE_ERROR', 'Falha na baixa do título.', correlationId);
      }
    },
  );

  // 8. Recursos Pro: Multi-Loja/Multi-CNPJ, Transferencias, Auditoria Tributaria & API Keys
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
      const access = await resolveCallerAccess(
        decoded.uid,
        decoded.email,
        decoded.email_verified,
        sourceStoreId,
      );
      if (access.effectiveRole !== 'admin') {
        res.status(403).json({ error: 'FORBIDDEN', correlationId });
        return;
      }
      const ent = await assertEntitlementForStore(
        sourceStoreId,
        {
          feature: 'multi_store',
          quota: 'activeStores',
          incrementBy: 1,
        },
        access.store,
      );

      const city = requireMunicipio(body.cityCode);
      const newStoreId = makeServerId('loja');
      const newStore: StoreTenant = {
        id: newStoreId,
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

      await adminDb.runTransaction(async (tx) => {
        tx.set(adminDb.doc(`stores/${newStoreId}`), {
          ...newStore,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        tx.set(adminDb.doc(`stores/${newStoreId}/settings/fiscal`), { uf: city.uf, cityCode: city.code });
        tx.update(adminDb.doc(`organizations/${ent.organization.id}/usageMeters/current`), {
          activeStoresCount: FieldValue.increment(1),
          updatedAt: FieldValue.serverTimestamp(),
        });
      });

      res.status(201).json({ ok: true, store: newStore, correlationId });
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
      };
      const sourceStoreId = String(body.sourceStoreId || '').trim();
      const targetStoreId = String(body.targetStoreId || '').trim();
      const variantId = String(body.variantId || '').trim();
      const qty = roundQty3(Number(body.quantity || 0));

      if (
        !VALID_ID_RE.test(sourceStoreId) ||
        !VALID_ID_RE.test(targetStoreId) ||
        sourceStoreId === targetStoreId ||
        !VALID_ID_RE.test(variantId) ||
        qty <= 0
      ) {
        res.status(400).json({ error: 'INVALID_TRANSFER_INPUT', correlationId });
        return;
      }

      const access = await resolveCallerAccess(
        decoded.uid,
        decoded.email,
        decoded.email_verified,
        sourceStoreId,
      );
      if (access.effectiveRole !== 'admin' && access.effectiveRole !== 'manager') {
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

      const transferId = makeServerId('trf');
      await adminDb.runTransaction(async (tx) => {
        const srcVarRef = adminDb.doc(`stores/${sourceStoreId}/productVariants/${variantId}`);
        const dstVarRef = adminDb.doc(`stores/${targetStoreId}/productVariants/${variantId}`);
        const [srcSnap, dstSnap] = await tx.getAll(srcVarRef, dstVarRef);
        if (!srcSnap.exists) throw new Error('Item não encontrado na unidade de origem.');
        const srcVar = srcSnap.data() as ProductVariant;
        if (srcVar.stockQty < qty) throw new Error('Saldo insuficiente na origem para transferir.');

        const srcNext = roundQty3(srcVar.stockQty - qty);
        tx.update(srcVarRef, { stockQty: srcNext, updatedAt: FieldValue.serverTimestamp() });

        const dstPrev = dstSnap.exists ? Number(dstSnap.data()?.stockQty || 0) : 0;
        const dstNext = roundQty3(dstPrev + qty);
        if (dstSnap.exists) {
          tx.update(dstVarRef, { stockQty: dstNext, updatedAt: FieldValue.serverTimestamp() });
        } else {
          tx.set(dstVarRef, {
            ...srcVar,
            stockQty: dstNext,
            reservedQty: 0,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }

        tx.set(adminDb.doc(`stores/${sourceStoreId}/stockMovements/${makeServerId('mov')}`), {
          variantId,
          productId: srcVar.productId,
          productName: srcVar.productName,
          variantLabel: srcVar.label,
          batchId: '',
          batchCode: '',
          movementType: 'transferencia_saida',
          quantityDelta: -qty,
          previousQty: srcVar.stockQty,
          newQty: srcNext,
          reason: `Transferência para ${targetStore.name}`,
          nfeKey: '',
          actorUid: decoded.uid,
          actorName: access.displayName,
          createdAt: FieldValue.serverTimestamp(),
        });

        tx.set(adminDb.doc(`stores/${targetStoreId}/stockMovements/${makeServerId('mov')}`), {
          variantId,
          productId: srcVar.productId,
          productName: srcVar.productName,
          variantLabel: srcVar.label,
          batchId: '',
          batchCode: '',
          movementType: 'transferencia_entrada',
          quantityDelta: qty,
          previousQty: dstPrev,
          newQty: dstNext,
          reason: `Transferência recebida de ${access.store.name}`,
          nfeKey: '',
          actorUid: decoded.uid,
          actorName: access.displayName,
          createdAt: FieldValue.serverTimestamp(),
        });

        tx.set(adminDb.doc(`organizations/${ent.organization.id}/stockTransfers/${transferId}`), {
          id: transferId,
          organizationId: ent.organization.id,
          sourceStoreId,
          sourceStoreName: access.store.name,
          targetStoreId,
          targetStoreName: targetStore.name,
          variantId,
          productName: srcVar.productName,
          variantLabel: srcVar.label,
          batchCode: '',
          quantity: qty,
          status: 'completed',
          actorUid: decoded.uid,
          actorName: access.displayName,
          createdAtIso: new Date().toISOString(),
        });
      });

      publicCatalogCache.invalidate(sourceStoreId);
      publicCatalogCache.invalidate(targetStoreId);

      res.status(201).json({ ok: true, transferId, correlationId });
    } catch (err) {
      sendErrorResponse(res, err, 'TRANSFER_ERROR', 'Erro ao transferir estoque.', correlationId);
    }
  });

  app.get('/api/pro/tax-audit', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await verifyBearerToken(req.headers.authorization);
      const storeId = String(req.query.storeId || '').trim();
      if (!VALID_ID_RE.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }
      const access = await resolveCallerAccess(decoded.uid, decoded.email, decoded.email_verified, storeId);
      await assertEntitlementForStore(
        storeId,
        { feature: 'tax_audit_intelligence' },
        access.store,
      );

      const prodSnap = await adminDb.collection(`stores/${storeId}/products`).limit(120).get();
      const issues: Array<{
        productId: string;
        productName: string;
        ncm: string;
        cfop: string;
        severity: 'alerta' | 'info';
        finding: string;
        monofasicoEligible: boolean;
      }> = [];

      for (const docSnap of prodSnap.docs) {
        const p = docSnap.data() as Product;
        const cleanNcm = (p.ncm || '').replace(/\D/g, '');
        const monofasicoEligible =
          cleanNcm.startsWith('2309') || cleanNcm.startsWith('3004') || Boolean(p.monofasicoPisCofins);
        if (cleanNcm.length !== 8) {
          issues.push({
            productId: docSnap.id,
            productName: p.name,
            ncm: p.ncm || '-',
            cfop: p.cfop || '-',
            severity: 'alerta',
            finding: 'NCM ausente ou fora do padrão de 8 dígitos para NFC-e/NF-e.',
            monofasicoEligible,
          });
        } else if (monofasicoEligible && !p.monofasicoPisCofins) {
          issues.push({
            productId: docSnap.id,
            productName: p.name,
            ncm: cleanNcm,
            cfop: p.cfop || '5102',
            severity: 'info',
            finding:
              'NCM elegível à segregação PIS/COFINS Monofásico (economia tributária no Simples Nacional).',
            monofasicoEligible: true,
          });
        }
      }

      res.status(200).json({
        ok: true,
        auditedProductsCount: prodSnap.size,
        monofasicoCount: issues.filter((i) => i.monofasicoEligible).length,
        findings: issues,
        correlationId,
      });
    } catch (err) {
      sendErrorResponse(res, err, 'TAX_AUDIT_ERROR', 'Falha na auditoria tributária.', correlationId);
    }
  });

  app.post('/api/pro/api-keys', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const decoded = await verifyBearerToken(req.headers.authorization);
      const body = (req.body || {}) as {
        storeId?: string;
        label?: string;
        webhookUrl?: string;
      };
      const storeId = String(body.storeId || '').trim();
      if (!VALID_ID_RE.test(storeId)) {
        res.status(400).json({ error: 'INVALID_STORE_ID', correlationId });
        return;
      }
      const access = await resolveCallerAccess(decoded.uid, decoded.email, decoded.email_verified, storeId);
      if (access.effectiveRole !== 'admin') {
        res.status(403).json({ error: 'FORBIDDEN', correlationId });
        return;
      }
      const ent = await assertEntitlementForStore(
        storeId,
        { feature: 'api_webhooks' },
        access.store,
      );

      const rawKey = `cp_live_${crypto.randomBytes(20).toString('hex')}`;
      const prefix = rawKey.slice(0, 14);
      const keyId = makeServerId('key');
      const apiKeyDoc: OrganizationApiKey = {
        id: keyId,
        organizationId: ent.organization.id,
        label: String(body.label || 'Integração ERP / Webhook').slice(0, 80),
        prefix,
        scopes: ['orders:read', 'stock:sync', 'fiscal:read'],
        webhookUrl: String(body.webhookUrl || '').slice(0, 200),
        active: true,
        createdByUid: decoded.uid,
      };
      await adminDb.doc(`organizations/${ent.organization.id}/apiKeys/${keyId}`).set({
        ...apiKeyDoc,
        keyHash: crypto.createHash('sha256').update(rawKey).digest('hex'),
        createdAt: FieldValue.serverTimestamp(),
      });

      res.status(201).json({ ok: true, apiKey: apiKeyDoc, rawSecretOnce: rawKey, correlationId });
    } catch (err) {
      sendErrorResponse(res, err, 'API_KEY_ERROR', 'Erro ao gerar chave de API.', correlationId);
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
      const ip = String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 64);
      const rate = publicCatalogRateLimiter.checkAndRecord(ip);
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
          const [storeSnap, mainSnap, catSnap, prodSnap, varSnap] = await Promise.all([
            adminDb.doc(`stores/${storeId}`).get(),
            adminDb.doc(`stores/${storeId}/settings/main`).get(),
            adminDb.collection(`stores/${storeId}/catalogCategories`).orderBy('sortOrder').limit(30).get(),
            adminDb.collection(`stores/${storeId}/products`).orderBy('name').limit(100).get(),
            adminDb.collection(`stores/${storeId}/productVariants`).orderBy('productName').limit(200).get(),
          ]);

          if (!storeSnap.exists) {
            return { kind: 'not_found' as const };
          }

          const store = { id: storeSnap.id, ...(storeSnap.data() as Omit<StoreTenant, 'id'>) };
          if (store.status === 'suspended') {
            return { kind: 'suspended' as const };
          }

          const mainSettings = mainSnap.exists
            ? (mainSnap.data() as Partial<StoreMainSettings>)
            : null;
          const categories = catSnap.docs.map(
            (d) => ({ id: d.id, ...(d.data() as Omit<CatalogCategory, 'id'>) }),
          );
          const products = prodSnap.docs.map(
            (d) => ({ id: d.id, ...(d.data() as Omit<Product, 'id'>) }),
          );
          const variants = varSnap.docs.map(
            (d) => ({ id: d.id, ...(d.data() as Omit<ProductVariant, 'id'>) }),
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
      await resolveStorefrontCustomerAccess(
        decoded.uid,
        decoded.email,
        decoded.email_verified,
        storeId,
      );
      const snap = await adminDb
        .collection(`stores/${storeId}/orders`)
        .where('customerUid', '==', decoded.uid)
        .limit(30)
        .get();
      const orders = snap.docs
        .map((d) => ({ id: d.id, ...(d.data() as Omit<StoreOrder, 'id'>) }))
        .sort(
          (a, b) =>
            (b.orderDate || '').localeCompare(a.orderDate || '') ||
            (b.orderNumber || '').localeCompare(a.orderNumber || ''),
        );
      res.status(200).json({ ok: true, orders, correlationId });
    } catch (err) {
      sendErrorResponse(res, err, 'MY_ORDERS_ERROR', 'Erro ao consultar seus pedidos.', correlationId);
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

  async function requireSuperAdminCaller(authHeader: string | undefined) {
    const decoded = await verifyBearerToken(authHeader);
    if (!decoded.email_verified) {
      const err = new Error('E-mail não verificado.');
      (err as Error & { statusCode?: number }).statusCode = 403;
      throw err;
    }
    const emailLower = (decoded.email || '').trim().toLowerCase();
    const isClaimSuper = decoded.super_admin === true;
    const isBootstrap = emailLower === BOOTSTRAP_SUPER_ADMIN_EMAIL;
    let isDocSuper = false;
    if (!isClaimSuper && !isBootstrap) {
      const userSnap = await adminDb.doc(`users/${decoded.uid}`).get();
      const userData = userSnap.exists ? (userSnap.data() as Partial<UserProfile>) : null;
      isDocSuper = userData?.active === true && userData?.role === 'super_admin';
    }
    if (!isClaimSuper && !isBootstrap && !isDocSuper) {
      const err = new Error('Acesso restrito ao Administrador Geral CampoPet.');
      (err as Error & { statusCode?: number }).statusCode = 403;
      throw err;
    }
    return decoded;
  }

  app.post('/api/public/contact-lead', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const clientIp =
        String(req.header('x-forwarded-for') || '')
          .split(',')[0]
          .trim() ||
        req.ip ||
        'unknown';
      const rate = contactLeadRateLimiter.checkAndRecord(clientIp);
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

      const destinationEmail = (
        process.env.CAMPOPET_CONTACT_EMAIL || DEFAULT_CONTACT_EMAIL
      )
        .trim()
        .toLowerCase();

      // Honeypot anti-spam: responde 200 silenciosamente sem gravar
      if (typeof body.website === 'string' && body.website.trim().length > 0) {
        res.status(200).json({
          ok: true,
          leadId: makeServerId('lead'),
          destinationEmail,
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
          if (parsedUrl.protocol === 'https:' || parsedUrl.protocol === 'http:') {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 6000);
            try {
              const hookRes = await fetch(parsedUrl.toString(), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: controller.signal,
                body: JSON.stringify({
                  to: destinationEmail,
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
        destinationEmail,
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
          destinationEmail: String(d.destinationEmail || DEFAULT_CONTACT_EMAIL),
          emailDelivered: Boolean(d.emailDelivered),
          status: String(d.status || 'novo'),
          createdAtIso,
        };
      });

      res.status(200).json({
        ok: true,
        leads,
        contactEmail: (
          process.env.CAMPOPET_CONTACT_EMAIL || DEFAULT_CONTACT_EMAIL
        )
          .trim()
          .toLowerCase(),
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
      await requireSuperAdminCaller(req.headers.authorization);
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

      logStructured('warn', 'super_admin.api_keys_reset', correlationId, {
        actorUid: decoded.uid,
        clearedSecretsCount,
        resetIntegrationsCount,
        revokedApiKeysCount,
      });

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
  if (isProduction) startFiscalClock();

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
    const distDir = path.resolve(process.cwd(), 'dist');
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
            res.setHeader('Cache-Control', 'public, max-age=604800');
          }
        },
      }),
    );
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.setHeader('Cache-Control', 'no-cache');
        res.sendFile(indexFile);
        return;
      }
      res.status(404).send('Build dist/ não encontrado.');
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
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));

  await new Promise<void>((resolve) => {
    httpServer.listen(port, '0.0.0.0', () => {
      logStructured('info', 'server.started', 'boot', {
        port,
        mode: isProduction ? 'production' : 'development',
        projectId: FIREBASE_PROJECT_ID,
      });
      resolve();
    });
  });
}
