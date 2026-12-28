/**
 * Serviço fiscal do CampoPet: numeração, emissão, eventos e notas recebidas.
 * A conversa com os órgãos fica em `server/sefaz`; o cadastro da loja, em `fiscalContext.ts`.
 */
import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import type {
  FiscalDocument,
  FiscalDocumentItem,
  FiscalDocumentStatus,
  FiscalEnvironment,
  FiscalReturnSource,
  InboundDfeDocument,
  InboundItemTaxAdjustment,
  OrderLineItem,
  Product,
  ProductVariant,
  SanitizedFiscalConfigDTO,
  StoreMainSettings,
  StoreOrder,
  TaxAreaRule,
  TaxRegime,
} from '../src/types/domain.ts';
import { TAX_REGIME_LABELS } from '../src/types/domain.ts';
import {
  canTransitionFiscalStatus,
  computeInboundItemTaxAdjustment,
  computeRegularRegimeIbsCbs,
  crtForRegime,
  filterFiscalEligibleItems,
  getDateSaoPaulo,
  getMonthlyXmlAvailability,
  getYearMonthSaoPaulo,
  inferUfFromAccessKey,
  isUnansweredLegacyNote,
  apportionFiscalAdjustments,
  mergeTaxAreaRules,
  resolveIcmsSituationCode,
  resolveOutboundSaleCfop,
  resolveStoreTaxRegime,
  TAX_AREA_LABELS,
  validateAndNormalizeFiscalTotals,
  type InboundItemTaxOverrideInput,
  getCalendarDateSaoPaulo,
} from '../src/lib/fiscalAutomation.ts';
import {
  formatCnpj,
  isValidCnpj,
  isValidCpfOrCnpj,
  isValidNfeAccessKey,
  normalizeCnpj,
  normalizeCpfOrCnpj,
  normalizeNfeAccessKey,
} from '../src/lib/fiscalIdentifiers.ts';
import { resolveTaxDate } from '../src/lib/ibsCbsRates.ts';
import { maskDocument } from '../src/lib/masking.ts';
import { parseNfeSupplierXml } from '../src/lib/nfeXmlParser.ts';
import { NO_EXPIRY_DATE } from '../src/lib/utils.ts';
import { assertEntitlementForStore, EntitlementError } from './entitlementGuard.ts';
import { adminDb } from './firebaseAdmin.ts';
import {
  automationScope,
  isInboundAutomatic,
  loadFiscalContext,
  normalizeFiscalEnvironment,
  removeCertificate,
  saveCertificate,
  toFiscalConfigDTO,
  type FiscalContext,
  type StoredFiscalSettings,
  type StoredInutilizedRange,
  type StoreFiscalAddress,
  type InboundQueue,
} from './fiscalContext.ts';
import { FiscalError } from './fiscalErrors.ts';
import { cancelJobRef, closeJobOf, fiscalJobRef, queueNoteToCancel, syncJobWithDocument, type FiscalJob } from './fiscalJobs.ts';
import type {
  ContingencyType,
  FiscalEmissionInput,
  FiscalEmissionItem,
  FiscalEventResult,
  FiscalRecipientAddress,
  InboundPage,
  ManifestEvent,
  PreparedNote,
  RemoteNote,
} from './fiscalTypes.ts';
import { announceInbound, captureScope, listAwaitingAcknowledgement, listOpenInbound, remindUnanswered, scheduleCapture } from './inboundNotices.ts';
import { openInboundQueue, saveInboundQueue } from './inboundQueue.ts';
import { logStructured } from './logger.ts';
import { cityUfLabel, requireMunicipio } from './municipios.ts';
import { listServiceInvoiceXmls } from './nfse.ts';
import { assertCertificateBelongsToStore, assertCertificateInForce, readA1Certificate, type A1Certificate } from './sefaz/certificate.ts';
import { renderDanfe } from './sefaz/danfe.ts';
import { FINAL_ACKNOWLEDGE_CODES, mapSefazRejection, SefazRejection, SPENT_NUMBER_CODES } from './sefaz/rejections.ts';
import { isOrdinaryPurchase } from './sefaz/inboundXml.ts';
import { GovConnectionError } from './sefaz/transport.ts';
import { stripUndefined } from './stripUndefined.ts';
import { buildZipBuffer } from './zipBuilder.ts';

/**
 * Módulo fiscal no plano, exigido para configurar, emitir e buscar. Nota já emitida é da loja: ver, baixar, cancelar e
 * concluir o envio valem mesmo com o plano vencido.
 */
export async function assertStoreEntitlement(
  storeId: string,
  _scope: 'fiscal',
  options?: { checkQuota?: boolean },
): Promise<void> {
  if (storeId.startsWith('demo_')) return;
  await assertEntitlementForStore(storeId, {
    feature: 'fiscal_nfce_nfe',
    ...(options?.checkQuota ? { quota: 'fiscalDocuments' as const, incrementBy: 1 } : {}),
  });
}

export interface FiscalSearchFilters {
  model?: '55' | '65';
  status?: FiscalDocumentStatus;
  startDate?: string;
  endDate?: string;
  number?: string;
  chaveAcesso?: string;
  recipientDoc?: string;
  query?: string;
  page?: number;
  pageSize?: number;
  refresh?: boolean;
}

export interface FiscalSefazStatusResult {
  ok: boolean;
  environment: FiscalEnvironment;
  uf: string;
  sefazStatus: 'online' | 'unstable' | 'offline' | 'unconfigured';
  cStat: string;
  message: string;
  latencyMs: number;
  checkedAt: string;
  mode: 'live' | 'demo';
}

export interface FiscalBinaryPayload {
  contentType: string;
  filename: string;
  buffer: Buffer;
}

export interface EmitDocumentInput {
  storeId: string;
  organizationId: string;
  model: '65' | '55';
  orderOrSaleId: string;
  clientTransactionId?: string;
  customerName: string;
  customerDocument?: string;
  customerStateRegistration?: string;
  customerUf?: string;
  /** Mercadoria levada até a casa do cliente. */
  isDelivery?: boolean;
  paymentMethod: string;
  discountBrl?: number;
  freightBrl?: number;
  additionsBrl?: number;
  totalBrl?: number;
  operationNature?: string;
  isReturn?: boolean;
  referenceAccessKey?: string;
  customerAddress?: FiscalRecipientAddress;
  /** O operador conferiu que o envio sem resposta do serviço antigo não gerou nota. */
  confirmResend?: boolean;
  items: FiscalEmissionItem[];
  actorUid: string;
  correlationId: string;
  /** CNPJ, município e ambiente para os quais o envio foi liberado. Se a loja mudar no meio, nada novo sai. */
  expectedScope?: string;
  /** Ambiente da nota que já saiu para esta venda e continua sem resposta. */
  sentIn?: FiscalEnvironment;
  /** Vez da fila que pediu esta emissão. */
  claimId?: string;
}

/** O que a nota gravada diz da venda, menos o que só a SEFAZ responde. */
type BuiltEmission = Awaited<ReturnType<FiscalService['buildEmission']>>;
type EmissionContent = BuiltEmission['content'];
/** Nota enviada, com o conteúdo daquele momento: o cadastro ou os itens podem mudar antes da resposta. */
type SentNote = PreparedNote & { content?: EmissionContent };

/** Trava de emissão: uma por venda, modelo e ambiente. */
interface StoredEmissionLock {
  state: 'in_flight' | 'completed' | 'failed_recoverable';
  externalRef: string;
  /** Pedido da nota. A devolução não tem: ela não depende da situação do pedido. */
  orderId?: string;
  model: '55' | '65';
  environment?: FiscalEnvironment;
  serie: string;
  allocatedNumber: number;
  /** O número acima não serve para outra nota: já foi usado, é de outra série ou voltou para o contador. */
  needsNumber?: boolean;
  docId: string;
  status?: FiscalDocumentStatus;
  lastPayloadHash: string;
  attemptCount: number;
  startedAtMs: number;
  lastError?: string;
  /** Notas assinadas que saíram para a SEFAZ e ainda não têm resposta. Ausente nas travas do serviço antigo. */
  sentNotes?: SentNote[];
  /** Serviço antigo: nota transmitida que não pôde ser gravada. */
  transmitted?: FiscalDocument;
}

/** Nota sem mais nada a responder: sai das consultas de prazo. */
const NO_DEADLINES = { acknowledgeBy: FieldValue.delete(), answerBy: FieldValue.delete() };
const MAX_INBOUND_PAGES = 10;
/** A SEFAZ aceita até 20 consultas por hora de um documento só. */
const MAX_MISSED_PER_SEARCH = 15;
/** Depois de uma consulta que pode ter sido contada pela SEFAZ e não foi aproveitada. */
const INBOUND_RETRY_MS = 15 * 60_000;
/** Passado esse tempo, a nota que a SEFAZ não conhece pode dar lugar a outra. */
const LOST_NOTE_MS = 5 * 60_000;
/** Sem outra para pôr no lugar, ela segue sendo conferida por mais tempo antes de ser dada como não recebida. */
const GIVE_UP_MS = 24 * 3_600_000;
/** Se o servidor cair durante o envio de uma manifestação, a nota fica livre depois disso. */
const MANIFEST_HOLD_MS = 2 * 60_000;

const isReplaceable = (note: SentNote) => Date.now() - Date.parse(note.issuedAt) >= LOST_NOTE_MS;

/** Há um envio em andamento ou uma nota que saiu e não teve resposta. */
function isOpenEmission(lock: StoredEmissionLock | undefined): boolean {
  if (!lock) return false;
  if (lock.sentNotes?.length || (lock.transmitted && lock.state !== 'completed')) return true;
  return lock.state === 'in_flight' && Date.now() - Number(lock.startedAtMs || 0) < IN_FLIGHT_MS;
}

/** Envio do serviço antigo que ficou no meio do caminho. */
const isOldEmission = (lock: StoredEmissionLock | undefined) => Boolean(lock && lock.state !== 'completed' && !lock.sentNotes);

/** A venda tem nota a caminho em algum modelo ou ambiente, mesmo que ela não tenha sido gravada. `isReal`: só em produção. */
export async function hasOpenNote(
  tx: FirebaseFirestore.Transaction | null,
  storeId: string,
  orderId: string,
  { isReal = false } = {},
): Promise<boolean> {
  const query = adminDb.collection(`stores/${storeId}/fiscalEmissionLocks`).where('orderId', '==', orderId);
  const { docs } = await (tx ? tx.get(query) : query.get());
  return docs.some((d) => {
    const lock = d.data() as StoredEmissionLock;
    return isOpenEmission(lock) && !(isReal && lock.environment === 'homologacao');
  });
}

/** Ambiente da nota que saiu para esta venda e ficou sem resposta: ela precisa ser concluída lá, seja qual for a configuração de agora. */
export async function findSentEnvironment(
  storeId: string,
  sale: { orderId: string; isReturn?: boolean; fiscalDocId?: string },
): Promise<FiscalEnvironment | undefined> {
  const locks = adminDb.collection(`stores/${storeId}/fiscalEmissionLocks`);
  let found: FirebaseFirestore.DocumentSnapshot[] = [];
  if (!sale.isReturn) {
    found = (await locks.where('orderId', '==', sale.orderId).get()).docs;
  } else if (sale.fiscalDocId) {
    // A trava da devolução não leva o pedido: quem a indica é a própria nota.
    const note = (await adminDb.doc(`stores/${storeId}/fiscalDocuments/${sale.fiscalDocId}`).get()).data() as FiscalDocument | undefined;
    if (note?.emissionLockId) found = [await locks.doc(note.emissionLockId).get()];
  }
  // A tentativa seguinte pode já ter sido recusada: o envio anterior continua sem resposta.
  const sent = found.map((d) => d.data() as StoredEmissionLock | undefined).filter((lock) => lock?.sentNotes?.length);
  // Havendo nas duas, a de produção é a que vale para o Fisco.
  return sent.some((lock) => lock?.environment === 'producao') ? 'producao' : sent[0]?.environment;
}

type EmissionDecision =
  | { action: 'return_existing'; document: FiscalDocument }
  | { action: 'wait' }
  | {
      action: 'run';
      docId: string;
      serie: string;
      number: number;
      attempt: number;
      isNewNumber: boolean;
      /** O número é o do envio anterior: se outra nota for mesmo sair, ela precisa de um novo. */
      needsNumber: boolean;
      sentNotes: SentNote[];
      previousDoc?: FiscalDocument;
    };

/** Por que a venda não pode ter outra nota enquanto a primeira está sem resposta. */
const REFUSAL_REASONS: Record<string, string> = {
  FISCAL_ORDER_CANCELED: 'O pedido foi cancelado',
  FISCAL_STORE_SUSPENDED: 'A loja está suspensa',
  FISCAL_STORE_CHANGED: 'A loja mudou depois do envio',
  FISCAL_EMISSION_PAUSED: 'A emissão de notas está pausada',
};

const unansweredError = (reason: string) =>
  new FiscalError(503, 'FISCAL_NOTE_UNANSWERED', `${reason}. O sistema confere de novo sozinho.`, { recoverable: true });

/** Quem perdeu a vez para outra tentativa da mesma venda não envia. */
function assertOwnAttempt(lock: StoredEmissionLock | undefined, attempt: number): asserts lock is StoredEmissionLock {
  if (lock?.attemptCount !== attempt) {
    throw new FiscalError(409, 'FISCAL_EMISSION_IN_PROGRESS', 'Outra tentativa desta venda já está em andamento.');
  }
}

const numberFields = (model: '55' | '65') =>
  model === '65' ? (['nfceSerie', 'nfceNextNumber'] as const) : (['nfeSerie', 'nfeNextNumber'] as const);

const noteLabel = (doc: Pick<FiscalDocument, 'model' | 'number' | 'serie'>) =>
  `${doc.model === '65' ? 'NFC-e' : 'NF-e'} #${doc.number} Série ${doc.serie}`;

/** Depois disso, a emissão parada é retomada por quem pedir. */
const IN_FLIGHT_MS = 60_000;
const STATUS_CACHE_MS = 3 * 60_000;
const statusCache = new Map<string, { at: number; result: FiscalSefazStatusResult }>();

const newDocumentId = () => `fdoc_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;

function attemptEntry(attempt: number, doc: FiscalDocument) {
  return stripUndefined({
    attempt,
    number: doc.number,
    status: doc.status,
    sefazCode: doc.sefazCode,
    sefazMessage: doc.sefazMessage,
    at: doc.issuedAt,
  });
}

/** A nota não terminou, mas nada se perdeu: a próxima tentativa continua de onde parou. */
function pendingError(message: string, document?: FiscalDocument, cause?: unknown): FiscalError {
  const { code, sefazCode } = cause instanceof FiscalError ? cause : { code: 'FISCAL_SEFAZ_UNAVAILABLE', sefazCode: undefined };
  const err = new FiscalError(503, code, message, { recoverable: true, sefazCode });
  return document ? Object.assign(err, { document }) : err;
}

/** Junta a resposta da SEFAZ ao conteúdo da nota. Sem resposta, é a NFC-e emitida sem conexão. */
function applyRemote(base: FiscalDocument, note: PreparedNote, remote: RemoteNote | null): FiscalDocument {
  if (!remote) {
    return {
      ...base,
      accessKey: note.accessKey,
      xmlContent: note.signedXml,
      status: 'pending_contingency',
      danfeSummary: `${noteLabel(base)} · Emitida sem conexão; falta transmitir`,
    };
  }
  return {
    ...base,
    accessKey: note.accessKey,
    protocol: remote.protocol,
    status: remote.status,
    sefazCode: remote.sefazCode,
    sefazMessage: remote.sefazMessage,
    // Em processamento, o XML assinado fica guardado: sem ele não há como montar a nota autorizada depois.
    xmlContent: remote.xmlContent || (remote.status === 'processing' ? note.signedXml : ''),
    danfeSummary: `${noteLabel(base)} · ${remote.status === 'authorized' ? note.accessKey : remote.sefazMessage}`,
    ...(remote.status === 'rejected' ? { friendlyError: mapSefazRejection(remote.sefazCode, remote.sefazMessage) } : {}),
  };
}

const REFUSED_MANIFEST = new Set<InboundDfeDocument['manifestStatus']>(['desconhecimento', 'nao_realizada']);

/** Fornecedor e itens de uma compra, com os tributos que a devolução precisa repetir. */
function parsePurchaseForReturn(xml: string): {
  party: Omit<FiscalReturnSource, 'kind' | 'accessKey' | 'items'>;
  items: FiscalDocumentItem[];
} {
  const parsed = parseNfeSupplierXml(xml);
  const tag = (block: string, name: string) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(block)?.[1]?.trim() || '';
  const rate = (block: string, name: string) => (tag(block, name) ? Number(tag(block, name)) : undefined);
  const emit = /<emit>([\s\S]*?)<\/emit>/.exec(xml)?.[1] || '';
  const details = [...xml.matchAll(/<det\b[^>]*>([\s\S]*?)<\/det>/g)].map((m) => m[1]);
  return {
    party: {
      number: parsed.nfeNumber,
      partyName: parsed.supplierName,
      partyDocument: parsed.supplierCnpj,
      partyStateRegistration: tag(emit, 'IE'),
      partyAddress: {
        logradouro: tag(emit, 'xLgr'),
        numero: tag(emit, 'nro'),
        bairro: tag(emit, 'xBairro'),
        codigoMunicipio: tag(emit, 'cMun'),
        cidade: tag(emit, 'xMun'),
        uf: tag(emit, 'UF'),
        cep: tag(emit, 'CEP'),
      },
    },
    items: parsed.items.map((it, idx) =>
      stripUndefined({
        itemNumber: Number(it.itemNumber) || idx + 1,
        name: it.name,
        ncm: it.ncm,
        unit: it.unit,
        qty: it.quantity,
        unitPrice: rate(details[idx] || '', 'vUnCom') ?? it.unitCost,
        discountBrl: it.discountBrl,
        icmsPercent: rate(details[idx] || '', 'pICMS'),
        pisPercent: rate(details[idx] || '', 'pPIS'),
        cofinsPercent: rate(details[idx] || '', 'pCOFINS'),
        ibsCbsClass: tag(details[idx] || '', 'cClassTrib') || undefined,
      }),
    ),
  };
}

/** `pedido` → `pedido-r2` → `pedido-r3`. */
function nextReissueRef(ref: string): string {
  const match = /^(.*)-r(\d+)$/.exec(ref);
  return match ? `${match[1]}-r${Number(match[2]) + 1}` : `${ref}-r2`;
}

function normalizeSerieKey(serie: string | number | undefined): string {
  const digits = String(serie ?? '1').replace(/\D/g, '');
  return String(Number(digits || '1'));
}

function sameEnvironment(range: StoredInutilizedRange, environment: FiscalEnvironment): boolean {
  return !range.environment || range.environment === environment;
}

function documentEnvironmentLabel(environment: FiscalEnvironment, isDemo: boolean): FiscalDocument['environment'] {
  if (isDemo) return 'simulator';
  return environment === 'producao' ? 'production' : 'homologation';
}

/** Situação em que o número já está comprometido na SEFAZ (ou pode estar). */
function holdsFiscalNumber(status: FiscalDocumentStatus): boolean {
  return status !== 'rejected' && status !== 'inutilized';
}

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart <= bEnd && bStart <= aEnd;
}

function nextAvailableFiscalNumber(
  candidate: number,
  model: '55' | '65',
  serie: string,
  ranges: StoredInutilizedRange[] | undefined,
  environment: FiscalEnvironment,
): number {
  let num = Math.max(1, Math.floor(candidate));
  if (!Array.isArray(ranges) || ranges.length === 0) return num;
  const serieKey = normalizeSerieKey(serie);
  const matching = ranges
    .filter((r) => r && r.model === model && normalizeSerieKey(r.serie) === serieKey && sameEnvironment(r, environment))
    .sort((a, b) => a.startNumber - b.startNumber);
  let shifted = true;
  while (shifted) {
    shifted = false;
    for (const r of matching) {
      if (num >= r.startNumber && num <= r.endNumber) {
        num = r.endNumber + 1;
        shifted = true;
      }
    }
  }
  return num;
}

/** Pedido on-line com entrega: a nota leva o CPF e o endereço que o cliente informou na compra. */
function withOrderRecipient(request: EmitDocumentInput, order: Record<string, unknown> | null): EmitDocumentInput {
  if (order?.fulfillmentType !== 'entrega') return request;
  const { customerDocument, deliveryFiscalAddress } = order as Partial<StoreOrder>;
  const customerAddress = request.customerAddress || deliveryFiscalAddress;
  return {
    ...request,
    isDelivery: true,
    customerDocument: request.customerDocument || customerDocument || '',
    customerAddress,
    // Mercadoria entregue em outro estado é operação interestadual, mesmo para consumidor final.
    customerUf: customerAddress?.uf || request.customerUf,
  };
}

export class FiscalService {
  /**
   * F09: contabiliza a cota fiscal mensal uma única vez por documento efetivamente autorizado,
   * de forma atômica via ledger de idempotência + contador mensal em usageMeters/current.
   */
  async recordFiscalQuotaOnce(
    organizationId: string,
    docId: string,
    issuedAtIso?: string,
  ): Promise<{ incremented: boolean; fiscalDocumentsCount?: number }> {
    if (!organizationId || !docId || organizationId.startsWith('org_demo_')) {
      return { incremented: false };
    }
    const safeDocId = docId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const periodKey = getYearMonthSaoPaulo(issuedAtIso || new Date()) || getYearMonthSaoPaulo(new Date());
    const ledgerRef = adminDb.doc(`organizations/${organizationId}/fiscalQuotaLedger/${safeDocId}`);
    const usageRef = adminDb.doc(`organizations/${organizationId}/usageMeters/current`);

    return adminDb.runTransaction(async (tx) => {
      const [ledgerSnap, usageSnap] = await Promise.all([tx.get(ledgerRef), tx.get(usageRef)]);
      if (ledgerSnap.exists) {
        const existingCount = usageSnap.exists ? Number(usageSnap.data()?.fiscalDocumentsCount || 0) : 0;
        return { incremented: false, fiscalDocumentsCount: existingCount };
      }

      const usageData = usageSnap.exists ? (usageSnap.data() as Record<string, unknown>) : {};
      const existingPeriod = String(usageData.periodKey || '');
      const existingCount = Math.max(0, Number(usageData.fiscalDocumentsCount || 0));

      tx.set(ledgerRef, {
        docId,
        periodKey,
        countedAt: FieldValue.serverTimestamp(),
      });

      // Não regride nem zera o contador do mês atual se chegar evento tardio de competência anterior
      if (existingPeriod && periodKey < existingPeriod) {
        return { incremented: true, fiscalDocumentsCount: existingCount };
      }

      const samePeriod = existingPeriod === periodKey;
      const baseCount = samePeriod ? existingCount : 0;
      const nextCount = baseCount + 1;

      tx.set(
        usageRef,
        stripUndefined({
          id: 'current',
          organizationId,
          periodKey,
          fiscalDocumentsCount: nextCount,
          whatsappMessagesCount: samePeriod ? Number(usageData.whatsappMessagesCount || 0) : 0,
          activeRegistersCount: Number(usageData.activeRegistersCount || 0),
          activeUsersCount: Math.max(1, Number(usageData.activeUsersCount || 1)),
          activeStoresCount: Math.max(1, Number(usageData.activeStoresCount || 1)),
          updatedAt: FieldValue.serverTimestamp(),
        }),
        { merge: true },
      );

      return { incremented: true, fiscalDocumentsCount: nextCount };
    });
  }

  /** Nota de teste não gasta a cota do mês. */
  async countInQuota(organizationId: string, note: Pick<FiscalDocument, 'id' | 'environment' | 'issuedAt'>): Promise<void> {
    if (note.environment === 'production') await this.recordFiscalQuotaOnce(organizationId, note.id, note.issuedAt);
  }

  loadStoreFiscalContext(storeId: string): Promise<FiscalContext> {
    return loadFiscalContext(adminDb, storeId);
  }

  async getSanitizedConfig(storeId: string): Promise<SanitizedFiscalConfigDTO> {
    return toFiscalConfigDTO(await this.loadStoreFiscalContext(storeId));
  }

  async updateConfig(input: {
    storeId: string;
    environment?: string;
    cnpj?: string;
    razaoSocial?: string;
    nomeFantasia?: string;
    stateRegistration?: string;
    municipalRegistration?: string;
    phone?: string;
    address?: StoreFiscalAddress;
    uf?: string;
    cityCode?: string;
    taxRegime?: TaxRegime;
    simplesRates?: { ibs: number; cbs: number };
    nfceSerie?: string;
    nfceNextNumber?: number;
    nfeSerie?: string;
    nfeNextNumber?: number;
    emissionPaused?: boolean;
    actorUid: string;
    /** Proprietário da loja; só ele põe a loja em produção. */
    isOwner?: boolean;
    correlationId: string;
  }): Promise<SanitizedFiscalConfigDTO> {
    // Município e dados da empresa valem para qualquer plano: também saem no recibo, na vitrine e no Pix.
    const ctx = await this.loadStoreFiscalContext(input.storeId);
    const { settings: loaded, storeData } = ctx;
    const environment = normalizeFiscalEnvironment(input.environment || ctx.environment);
    if (environment === 'producao' && ctx.environment !== 'producao' && !input.isOwner) {
      throw new FiscalError(403, 'FISCAL_PRODUCTION_OWNER_ONLY', 'Só o proprietário da loja pode passar para produção: a partir daí as notas têm valor fiscal.');
    }
    const taxRegime = resolveStoreTaxRegime({ taxRegime: input.taxRegime }, { taxRegime: ctx.taxRegime });
    if (input.uf && !input.cityCode && input.uf.trim().toUpperCase() !== ctx.city?.uf) {
      throw new FiscalError(422, 'INVALID_CITY', 'Escolha também o município da loja.');
    }
    const city = input.cityCode ? requireMunicipio(input.cityCode, input.uf) : ctx.city;

    // F26: valida CNPJ numérico e alfanumérico (IN RFB nº 2.229/2024)
    const cnpj = normalizeCnpj(input.cnpj || '');
    if (cnpj && !ctx.isDemo && !isValidCnpj(cnpj)) {
      throw new FiscalError(400, 'INVALID_CNPJ', 'CNPJ inválido. Confira os 14 caracteres.');
    }

    const environmentLabel = documentEnvironmentLabel(environment, ctx.isDemo);
    const nfceSerie = (input.nfceSerie || loaded.nfceSerie || String(storeData.nfceSerie || '001')).trim();
    const nfeSerie = (input.nfeSerie || loaded.nfeSerie || String(storeData.nfeSerie || '001')).trim();
    for (const serie of [nfceSerie, nfeSerie]) {
      if (!/^\d{1,3}$/.test(serie)) throw new FiscalError(400, 'FISCAL_SERIE_INVALID', 'A série vai de 0 a 999, só com números.');
    }
    // Só há risco de repetir número quando muda a série ou o ambiente, ou quando o operador volta a contagem.
    const needsHistory = (serie: string, loadedSerie: string | undefined, asked: number | undefined, current: number | undefined) =>
      environment !== ctx.environment ||
      normalizeSerieKey(serie) !== normalizeSerieKey(loadedSerie || '001') ||
      (asked !== undefined && asked < Number(current || 1));
    const [highestNfce, highestNfe] = await Promise.all([
      needsHistory(nfceSerie, loaded.nfceSerie, input.nfceNextNumber, loaded.nfceNextNumber)
        ? this.highestIssuedNumber(input.storeId, '65', nfceSerie, environmentLabel)
        : 0,
      needsHistory(nfeSerie, loaded.nfeSerie, input.nfeNextNumber, loaded.nfeNextNumber)
        ? this.highestIssuedNumber(input.storeId, '55', nfeSerie, environmentLabel)
        : 0,
    ]);
    // Cada ambiente e cada CNPJ têm a própria fila de notas recebidas: a busca começa já na nova.
    const switchesInbound = environment !== ctx.environment || Boolean(cnpj && cnpj !== ctx.issuer.cnpj);

    const settingsRef = adminDb.doc(`stores/${input.storeId}/settings/fiscal`);
    await adminDb.runTransaction(async (tx) => {
      // Relê dentro da transação: uma venda pode ter avançado a numeração enquanto o formulário estava aberto.
      const mainRef = adminDb.doc(`stores/${input.storeId}/settings/main`);
      const paymentsRef = adminDb.doc(`stores/${input.storeId}/settings/payments`);
      const [freshSnap, mainSnap, paymentsSnap] = await tx.getAll(settingsRef, mainRef, paymentsRef);
      const fresh = (freshSnap.data() || {}) as StoredFiscalSettings;
      // O que não veio no pedido é completado com o que foi lido antes: se mudou no meio, a gravação desfaria a outra.
      const completed = ['environment', 'cityCode', 'taxRegime', 'nfceSerie', 'nfeSerie'] as const;
      if (completed.some((field) => input[field] === undefined && fresh[field] !== loaded[field])) {
        throw new FiscalError(409, 'FISCAL_CONFIG_CHANGED', 'O cadastro fiscal foi alterado por outra pessoa agora há pouco. Confira os dados e salve de novo.');
      }
      const nextNumber = (
        requested: number | undefined,
        shown: number | undefined,
        current: number | undefined,
        storeFallback: unknown,
        highest: number,
      ) => {
        const live = Math.max(1, Number(current || storeFallback || 1));
        const asked = Math.floor(Number(requested));
        const wanted = Number.isFinite(asked) && asked >= 1 && asked !== Number(shown || 0) ? asked : live;
        return Math.max(wanted, highest + 1);
      };
      const text = (value: string | undefined, fallback: unknown) => (value !== undefined ? value.trim() : String(fallback || ''));

      const settings: StoredFiscalSettings = {
        environment,
        razaoSocial: text(input.razaoSocial, fresh.razaoSocial || storeData.name),
        nomeFantasia: text(input.nomeFantasia, fresh.nomeFantasia || storeData.name),
        stateRegistration: text(input.stateRegistration, fresh.stateRegistration || storeData.stateRegistration),
        municipalRegistration: text(input.municipalRegistration, fresh.municipalRegistration),
        phone: text(input.phone, fresh.phone),
        address: { ...fresh.address, ...stripUndefined(input.address || {}) },
        uf: city?.uf || (input.uf || ctx.uf).trim().toUpperCase().slice(0, 2),
        cityCode: city?.code || '',
        taxRegime,
        crt: crtForRegime(taxRegime),
        ...(input.simplesRates ? { simplesRates: input.simplesRates } : {}),
        nfceSerie,
        nfceNextNumber: nextNumber(input.nfceNextNumber, loaded.nfceNextNumber, fresh.nfceNextNumber, storeData.nfceNextNumber, highestNfce),
        nfeSerie,
        nfeNextNumber: nextNumber(input.nfeNextNumber, loaded.nfeNextNumber, fresh.nfeNextNumber, storeData.nfeNextNumber, highestNfe),
        emissionPaused: input.emissionPaused ?? fresh.emissionPaused ?? false,
        updatedAtIso: new Date().toISOString(),
      };
      const storePatch = {
        stateRegistration: settings.stateRegistration,
        taxRegime,
        ...(city ? { cityUf: cityUfLabel(city) } : {}),
        ...(cnpj ? { cnpj: formatCnpj(cnpj) } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      };
      tx.set(settingsRef, { ...settings, updatedByUid: input.actorUid, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      tx.set(
        adminDb.doc(`stores/${input.storeId}`),
        {
          ...storePatch,
          nfceSerie,
          nfceNextNumber: settings.nfceNextNumber,
          nfeSerie,
          nfeNextNumber: settings.nfeNextNumber,
          notaasCompanyId: FieldValue.delete(), // Cadastro do serviço antigo.
        },
        { merge: true },
      );
      // A cidade do Pix acompanha a da loja, a menos que alguém tenha escrito outra na tela de pagamentos.
      const pixCity = paymentsSnap.data()?.pixCity;
      if (city && ctx.city && city.code !== ctx.city.code && String(pixCity || '').trim() === ctx.city.name.slice(0, 15).trim()) {
        tx.update(paymentsRef, { pixCity: city.name.slice(0, 15).trim() });
      }
      // Sem os demais campos o documento ficaria incompleto; quem o cria é a tela de Configurações.
      if (mainSnap.exists) {
        // A numeração gravada aqui pela versão anterior impedia o navegador de salvar os dados da loja.
        const numbering = ['nfceSerie', 'nfceNextNumber', 'nfeSerie', 'nfeNextNumber'];
        tx.update(mainRef, { ...storePatch, ...Object.fromEntries(numbering.map((field) => [field, FieldValue.delete()])) });
      }
    });

    if (switchesInbound && ctx.certificate) await scheduleCapture(input.storeId);

    await this.writeAudit(input.storeId, input.actorUid, {
      action: 'fiscal.config.update',
      entityType: 'fiscalSettings',
      entityId: 'fiscal',
      summary: `Configuração fiscal salva: ${environment}, ${city ? cityUfLabel(city) : 'município não escolhido'}, ${TAX_REGIME_LABELS[taxRegime]}.`,
    });
    logStructured('info', 'fiscal.config.updated', input.correlationId, { storeId: input.storeId, environment });
    return this.getSanitizedConfig(input.storeId);
  }

  /** Maior número já comprometido na série, no ambiente informado. */
  private async highestIssuedNumber(
    storeId: string,
    model: '55' | '65',
    serie: string,
    environment: FiscalDocument['environment'],
  ): Promise<number> {
    const snap = await adminDb
      .collection(`stores/${storeId}/fiscalDocuments`)
      .where('model', '==', model)
      .select('serie', 'number', 'status', 'environment')
      .get();
    return snap.docs
      .map((d) => d.data() as FiscalDocument)
      .filter((d) => d.environment === environment && normalizeSerieKey(d.serie) === normalizeSerieKey(serie) && holdsFiscalNumber(d.status))
      .reduce((max, d) => Math.max(max, Number(d.number) || 0), 0);
  }

  async writeAudit(
    storeId: string,
    actorUid: string,
    entry: { action: string; entityType: string; entityId: string; summary: string },
  ): Promise<void> {
    await adminDb.doc(`stores/${storeId}/auditLogs/aud_${crypto.randomUUID().slice(0, 12)}`).set({
      ...entry,
      summary: entry.summary.slice(0, 240),
      actorUid,
      actorEmail: '',
      actorRole: 'staff',
      createdAt: FieldValue.serverTimestamp(),
    });
  }

  /** Titular e validade são lidos do próprio arquivo; a senha é usada só para abri-lo. */
  async uploadCertificate(input: {
    storeId: string;
    pfxBase64: string;
    password: string;
    actorUid: string;
    correlationId: string;
  }): Promise<SanitizedFiscalConfigDTO['certificate']> {
    await assertStoreEntitlement(input.storeId, 'fiscal');
    if (!input.pfxBase64 || !input.password) {
      throw new FiscalError(400, 'FISCAL_CERTIFICATE_REQUIRED', 'Envie o arquivo do certificado A1 (.pfx ou .p12) e a senha.');
    }
    const ctx = await this.loadStoreFiscalContext(input.storeId);
    if (ctx.isDemo) {
      throw new FiscalError(400, 'FISCAL_DEMO_CERTIFICATE', 'A loja de demonstração não usa certificado. Instale o seu na loja real.');
    }
    if (!isValidCnpj(ctx.issuer.cnpj)) {
      throw new FiscalError(400, 'INVALID_CNPJ', 'Preencha o CNPJ da loja antes de instalar o certificado.');
    }
    const certificate = readA1Certificate(Buffer.from(input.pfxBase64, 'base64'), input.password);
    assertCertificateBelongsToStore(certificate, ctx.issuer.cnpj);
    assertCertificateInForce(certificate);
    await saveCertificate(adminDb, input.storeId, certificate, input.actorUid);
    await this.flagCertificate(input.storeId, certificate);
    await scheduleCapture(input.storeId);
    await this.writeAudit(input.storeId, input.actorUid, {
      action: 'fiscal.certificate.install',
      entityType: 'fiscalSettings',
      entityId: 'certificate',
      summary: `Certificado A1 instalado: ${certificate.holderName}, válido até ${certificate.validUntil.toISOString().slice(0, 10)}.`,
    });
    logStructured('info', 'fiscal.certificate.uploaded', input.correlationId, {
      storeId: input.storeId,
      thumbprint: certificate.thumbprint,
      validUntil: certificate.validUntil.toISOString(),
    });
    return (await this.getSanitizedConfig(input.storeId)).certificate;
  }

  async removeCertificate(storeId: string, actorUid: string): Promise<void> {
    await removeCertificate(adminDb, storeId);
    await this.flagCertificate(storeId, null);
    await this.writeAudit(storeId, actorUid, {
      action: 'fiscal.certificate.remove',
      entityType: 'fiscalSettings',
      entityId: 'certificate',
      summary: 'Certificado A1 removido. A loja não emite notas até instalar outro.',
    });
  }

  /** Resumo que a tela de lojas mostra; o certificado em si nunca sai de private_secrets. */
  private async flagCertificate(storeId: string, certificate: A1Certificate | null): Promise<void> {
    await adminDb.doc(`stores/${storeId}`).set(
      {
        hasA1Certificate: Boolean(certificate),
        a1CertSubject: certificate?.holderName.slice(0, 160) || '',
        a1CertExpiresAt: certificate?.validUntil.toISOString().slice(0, 10) || '',
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
  }

  /** Pergunta à SEFAZ se o serviço está no ar. O resultado vale por 3 minutos: consultas repetidas são bloqueadas. */
  async testConnection(storeId: string, correlationId: string): Promise<FiscalSefazStatusResult> {
    await assertStoreEntitlement(storeId, 'fiscal');
    const ctx = await this.loadStoreFiscalContext(storeId);
    const cacheKey = `${storeId}|${ctx.environment}|${ctx.uf}|${ctx.certificate?.thumbprint || ''}`;
    const cached = statusCache.get(cacheKey);
    if (cached && Date.now() - cached.at < STATUS_CACHE_MS) return cached.result;

    const startedAt = Date.now();
    const base = { environment: ctx.environment, uf: ctx.uf, mode: ctx.isDemo ? ('demo' as const) : ('live' as const) };
    let result: FiscalSefazStatusResult;
    try {
      ctx.gateway.assertReady();
      const status = await ctx.gateway.serviceStatus('65');
      result = {
        ...base,
        ok: status.online,
        sefazStatus: status.online ? 'online' : 'unstable',
        cStat: status.code,
        message: status.message,
        latencyMs: Date.now() - startedAt,
        checkedAt: new Date().toISOString(),
      };
      statusCache.set(cacheKey, { at: Date.now(), result });
    } catch (err) {
      if (!(err instanceof FiscalError)) throw err;
      result = {
        ...base,
        ok: false,
        sefazStatus: err instanceof GovConnectionError ? 'offline' : err.statusCode === 400 ? 'unconfigured' : 'unstable',
        cStat: err.sefazCode || '',
        message: err.message,
        latencyMs: Date.now() - startedAt,
        checkedAt: new Date().toISOString(),
      };
    }
    logStructured('info', 'fiscal.connection.tested', correlationId, { storeId, ok: result.ok, sefazStatus: result.sefazStatus });
    return result;
  }

  /** Itens e valores gravados no pedido, usados quando a emissão é pedida só pelo número dele. */
  private readOrderForEmission(
    order: Record<string, unknown>,
  ): { items: FiscalEmissionItem[]; discountBrl: number; freightBrl: number; additionsBrl: number } {
    let lines: Array<Partial<OrderLineItem>> = [];
    if (Array.isArray(order.items)) {
      lines = order.items as Array<Partial<OrderLineItem>>;
    } else {
      try {
        const parsed: unknown = JSON.parse(String(order.itemsPayload || '[]'));
        if (Array.isArray(parsed)) lines = parsed as Array<Partial<OrderLineItem>>;
      } catch {
        lines = [];
      }
    }
    const allItems = lines.map((it) => ({
      productId: it.productId,
      variantId: it.variantId,
      productName: it.productName,
      label: it.label,
      name: `${it.productName || ''} ${it.label || ''}`.trim(),
      ncm: '',
      cfop: '',
      unit: it.isBulk ? 'KG' : '',
      qty: Number(it.qty || 1),
      unitPrice: Number(it.unitPrice || 0),
      excludeFromFiscal: Boolean(it.excludeFromFiscal),
    }));
    const adjustments = apportionFiscalAdjustments({ allItems, discountBrl: Number(order.discountBrl || 0) });
    return { items: filterFiscalEligibleItems(allItems).fiscalItems, ...adjustments };
  }

  /** Lê o pedido e devolve como gravar nele qual é a nota dele, qualquer que seja a tela de onde ela foi emitida. */
  private async prepareOrderLink(
    tx: FirebaseFirestore.Transaction,
    orderRef: FirebaseFirestore.DocumentReference | null,
    note: Pick<FiscalDocument, 'id' | 'storeId' | 'environment'>,
    recipient: Pick<EmitDocumentInput, 'customerDocument' | 'customerAddress'> = {},
  ): Promise<(doc: FiscalDocument) => void> {
    if (!orderRef) return () => undefined;
    const order = (await tx.get(orderRef)).data() as StoreOrder | undefined;
    // Uma nota de teste que chega atrasada não toma o lugar da de verdade.
    if (note.environment === 'homologation' && order?.fiscalDocId && order.fiscalDocId !== note.id) {
      const linked = (await tx.get(adminDb.doc(`stores/${note.storeId}/fiscalDocuments/${order.fiscalDocId}`))).data() as FiscalDocument | undefined;
      if (linked?.environment === 'production') return () => undefined;
    }
    const { customerDocument, customerAddress } = recipient;
    return (doc) => {
      tx.set(
        orderRef,
        {
          fiscalDocId: doc.id,
          fiscalDocStatus: doc.status,
          fiscalDocModel: doc.model,
          // O que o operador completou fica no pedido: uma nova tentativa não pede de novo.
          ...(customerDocument ? { customerDocument: normalizeCpfOrCnpj(customerDocument) } : {}),
          ...(customerAddress && order?.fulfillmentType === 'entrega' ? { deliveryFiscalAddress: stripUndefined(customerAddress) } : {}),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      this.warnCanceledOrder(tx, order, doc);
    };
  }

  private async linkOrderToDocument(orderRef: FirebaseFirestore.DocumentReference | null, doc: FiscalDocument): Promise<void> {
    await adminDb.runTransaction(async (tx) => (await this.prepareOrderLink(tx, orderRef, doc))(doc));
  }

  /** O pedido foi cancelado enquanto a nota estava a caminho: ela vale, e a loja precisa decidir o que fazer. */
  private warnCanceledOrder(tx: FirebaseFirestore.Transaction, order: Partial<StoreOrder> | undefined, doc: FiscalDocument): void {
    if (order?.status !== 'cancelado' || doc.status !== 'authorized') return;
    queueNoteToCancel(adminDb, tx, {
      storeId: doc.storeId,
      orderId: doc.orderOrSaleId,
      orderNumber: order.orderNumber || '',
      fiscalDocId: doc.id,
    });
  }

  /** Consulta ou cancelamento mudou a nota: a lista de pedidos mostra a mesma situação. */
  private async syncOrderNoteStatus(storeId: string, doc: FiscalDocument): Promise<void> {
    if (doc.isReturn || !doc.orderOrSaleId || doc.orderOrSaleId.includes('/')) return;
    const orderRef = adminDb.doc(`stores/${storeId}/orders/${doc.orderOrSaleId}`);
    await adminDb.runTransaction(async (tx) => {
      const order = (await tx.get(orderRef)).data() as StoreOrder | undefined;
      if (order?.fiscalDocId === doc.id && order.fiscalDocStatus !== doc.status) {
        tx.update(orderRef, { fiscalDocStatus: doc.status, updatedAt: FieldValue.serverTimestamp() });
        this.warnCanceledOrder(tx, order, doc);
      }
    });
  }

  /**
   * F05: resolve itens completos a partir de produto/variante ou pedido armazenado,
   * valida campos obrigatórios (descrição, NCM 8 dígitos) e aplica CFOP de saída (F04).
   */
  private async resolveAndValidateEmissionItems(params: {
    storeId: string;
    rawItems: FiscalEmissionItem[];
    model: '55' | '65';
    storeUf: string;
    customerUf?: string;
    taxRegime: TaxRegime;
    isReturn?: boolean;
    isEntry?: boolean;
  }): Promise<FiscalEmissionItem[]> {
    const sourceItems = params.rawItems.filter((it) => !it.excludeFromFiscal);

    if (sourceItems.length === 0) {
      const err = new Error('A emissão fiscal exige ao menos um item elegível.');
      (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
      (err as Error & { code?: string }).code = 'FISCAL_EMPTY_ITEMS';
      throw err;
    }

    // Coleta IDs de variantes e produtos necessários para enriquecimento fiscal
    const variantIds = new Set<string>();
    const productIds = new Set<string>();
    for (const item of sourceItems) {
      if (item.variantId) variantIds.add(item.variantId);
      if (item.productId) productIds.add(item.productId);
    }

    const variantsMap = new Map<string, ProductVariant>();
    if (variantIds.size > 0) {
      await Promise.all(
        Array.from(variantIds).map(async (vid) => {
          const snap = await adminDb.doc(`stores/${params.storeId}/productVariants/${vid}`).get();
          if (snap.exists) {
            const v = { id: snap.id, ...(snap.data() as Omit<ProductVariant, 'id'>) };
            variantsMap.set(vid, v);
            if (v.productId) productIds.add(v.productId);
          }
        }),
      );
    }

    const productsMap = new Map<string, Product>();
    if (productIds.size > 0) {
      await Promise.all(
        Array.from(productIds).map(async (pid) => {
          const snap = await adminDb.doc(`stores/${params.storeId}/products/${pid}`).get();
          if (snap.exists) {
            productsMap.set(pid, { id: snap.id, ...(snap.data() as Omit<Product, 'id'>) });
          }
        }),
      );
    }

    const resolved: FiscalEmissionItem[] = [];
    for (let i = 0; i < sourceItems.length; i += 1) {
      const raw = sourceItems[i];
      const variant = raw.variantId ? variantsMap.get(raw.variantId) : undefined;
      const resolvedProductId = raw.productId || variant?.productId;
      const product = resolvedProductId ? productsMap.get(resolvedProductId) : undefined;

      const fallbackProductName = raw.productName || variant?.productName || product?.name || '';
      const fallbackLabel = raw.label || variant?.label || '';
      const name = String(
        raw.name ||
          (fallbackProductName && fallbackLabel
            ? `${fallbackProductName} ${fallbackLabel}`
            : fallbackProductName),
      ).trim();

      if (!name) {
        const err = new Error(`Descrição obrigatória ausente no item #${i + 1}.`);
        (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
        (err as Error & { code?: string }).code = 'FISCAL_INVALID_ITEM_NAME';
        throw err;
      }

      const cleanNcm = String(raw.ncm || product?.ncm || '').replace(/\D/g, '');
      if (cleanNcm.length !== 8) {
        const err = new Error(
          `NCM inválido ou ausente no item #${i + 1} (${name}). Informe um NCM válido de 8 dígitos.`,
        );
        (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
        (err as Error & { code?: string }).code = 'FISCAL_INVALID_ITEM_NCM';
        throw err;
      }

      const csosn = resolveIcmsSituationCode(raw.csosn || product?.csosn, params.taxRegime);
      const rawCfop = String(raw.cfop || product?.cfop || '').replace(/\D/g, '');

      // F04: sempre calcula CFOP de saída adequado (nunca reutiliza CFOP de entrada 1xxx/2xxx/3xxx)
      const outboundCfop = resolveOutboundSaleCfop({
        rawCfop,
        csosn,
        icmsSt: raw.icmsSt,
        model: params.model,
        storeUf: params.storeUf,
        customerUf: params.customerUf,
        isReturn: params.isReturn,
        isEntry: params.isEntry,
      });

      const unit = String(raw.unit || product?.unit || 'UN').trim().toUpperCase().slice(0, 10) || 'UN';

      resolved.push({
        productId: resolvedProductId,
        variantId: raw.variantId,
        sku: raw.sku || variant?.sku || product?.sku,
        name,
        ncm: cleanNcm,
        cfop: outboundCfop,
        csosn,
        cest: raw.cest || product?.cest || undefined,
        origin: raw.origin || product?.origin,
        gtin: raw.gtin || variant?.barcode,
        unit,
        qty: Number(raw.qty),
        unitPrice: Number(raw.unitPrice),
        discountBrl: raw.discountBrl,
        originalItemNumber: raw.originalItemNumber,
        icmsSt: raw.icmsSt,
        icmsPercent: raw.icmsPercent ?? product?.icmsPercent,
        pisPercent: raw.pisPercent ?? product?.pisPercent,
        cofinsPercent: raw.cofinsPercent ?? product?.cofinsPercent,
        monofasicoPisCofins: raw.monofasicoPisCofins ?? product?.monofasicoPisCofins,
        ibsPercent: raw.ibsPercent !== undefined ? raw.ibsPercent : product?.ibsPercent,
        cbsPercent: raw.cbsPercent !== undefined ? raw.cbsPercent : product?.cbsPercent,
        ibsCbsClass: raw.ibsCbsClass || product?.ibsCbsClass,
      });
    }

    return resolved;
  }

  /** Nota que será devolvida, com o que ainda resta devolver de cada item. */
  async getReturnSource(storeId: string, idOrKey: string, ignoreExternalRef?: string): Promise<FiscalReturnSource> {
    const found = await this.findDocumentRef(storeId, idOrKey);
    const key = normalizeNfeAccessKey(found?.doc.accessKey || idOrKey);
    let source: Omit<FiscalReturnSource, 'items'>;
    let items: FiscalDocumentItem[];
    if (found) {
      if (found.doc.status !== 'authorized' || found.doc.isReturn) {
        throw new FiscalError(
          409,
          'FISCAL_RETURN_NOT_ALLOWED',
          found.doc.isReturn ? 'Esta nota já é uma devolução.' : 'Só uma nota autorizada pode ser devolvida.',
        );
      }
      items = found.doc.items?.length ? found.doc.items : await this.readItemsFromOrder(storeId, found.doc);
      const order = found.doc.orderOrSaleId.includes('/')
        ? null
        : await adminDb.doc(`stores/${storeId}/orders/${found.doc.orderOrSaleId}`).get();
      source = {
        kind: 'sale',
        accessKey: key,
        number: String(found.doc.number),
        partyName: found.doc.customerName,
        // A nota guarda o documento mascarado; o pedido pode ter o número completo.
        partyDocument: normalizeCpfOrCnpj(String(order?.data()?.customerDocument || '')),
        partyStateRegistration: '',
        partyAddress: null,
      };
    } else {
      const snap = await adminDb.collection(`stores/${storeId}/fiscalInbound`).where('accessKey', '==', key).limit(1).get();
      const note = snap.empty ? null : (snap.docs[0].data() as InboundDfeDocument);
      if (!note) throw new FiscalError(404, 'FISCAL_RETURN_SOURCE_NOT_FOUND', 'Nota original não encontrada nesta loja.');
      if (!note.xmlContent) {
        throw new FiscalError(409, 'FISCAL_RETURN_XML_REQUIRED', 'O XML desta compra ainda não foi liberado. Registre a ciência e consulte de novo.');
      }
      const parsed = parsePurchaseForReturn(note.xmlContent);
      items = parsed.items;
      source = { kind: 'purchase', accessKey: key, ...parsed.party };
    }

    const returns = await adminDb.collection(`stores/${storeId}/fiscalDocuments`).where('referenceAccessKey', '==', key).get();
    const returned = new Map<number, number>();
    for (const snap of returns.docs) {
      const doc = snap.data() as FiscalDocument;
      if (!doc.isReturn || doc.externalRef === ignoreExternalRef) continue;
      if (!['authorized', 'processing', 'pending_contingency'].includes(doc.status)) continue;
      for (const it of doc.items || []) {
        if (it.originalItemNumber) returned.set(it.originalItemNumber, (returned.get(it.originalItemNumber) || 0) + it.qty);
      }
    }
    return {
      ...source,
      items: items.map((it) => ({
        ...it,
        availableQty: Math.max(0, Math.round((it.qty - (returned.get(it.itemNumber) || 0)) * 10_000) / 10_000),
      })),
    };
  }

  /** Notas emitidas antes de os itens serem guardados no documento. */
  private async readItemsFromOrder(storeId: string, doc: FiscalDocument): Promise<FiscalDocumentItem[]> {
    if (!doc.orderOrSaleId || doc.orderOrSaleId.includes('/')) return [];
    const snap = await adminDb.doc(`stores/${storeId}/orders/${doc.orderOrSaleId}`).get();
    if (!snap.exists) return [];
    const order = this.readOrderForEmission(snap.data() as Record<string, unknown>);
    const ctx = await this.loadStoreFiscalContext(storeId);
    const items = await this.resolveAndValidateEmissionItems({
      storeId,
      rawItems: order.items,
      model: doc.model,
      storeUf: ctx.uf,
      taxRegime: ctx.taxRegime,
    });
    const totals = validateAndNormalizeFiscalTotals({ items, discountBrl: order.discountBrl });
    return items.map((it, idx) =>
      stripUndefined({
        itemNumber: idx + 1,
        productId: it.productId,
        variantId: it.variantId,
        name: it.name,
        ncm: it.ncm,
        unit: it.unit,
        qty: it.qty,
        unitPrice: it.unitPrice,
        discountBrl: totals.items[idx].itemDiscountBrl,
      }),
    );
  }

  /** A SEFAZ aceita devolver mais do que foi vendido; quem precisa barrar é o sistema. */
  private async assertReturnWithinBalance(
    storeId: string,
    accessKey: string,
    externalRef: string,
    items: FiscalEmissionItem[],
  ): Promise<void> {
    let source: FiscalReturnSource;
    try {
      source = await this.getReturnSource(storeId, accessKey, externalRef);
    } catch (err) {
      const code = (err as { code?: string }).code;
      // Nota emitida em outro sistema: não há saldo para conferir.
      if (code === 'FISCAL_RETURN_SOURCE_NOT_FOUND' || code === 'FISCAL_RETURN_XML_REQUIRED') return;
      throw err;
    }
    if (source.items.length === 0) return;
    const requested = new Map<number, number>();
    for (const it of items) {
      const itemNumber = Number(it.originalItemNumber);
      requested.set(itemNumber, (requested.get(itemNumber) || 0) + Number(it.qty));
    }
    for (const [itemNumber, qty] of requested) {
      const original = source.items.find((it) => it.itemNumber === itemNumber);
      if (!original) {
        throw new FiscalError(400, 'FISCAL_RETURN_ITEM_REQUIRED', 'Informe a qual item da nota original corresponde cada item devolvido.');
      }
      if (qty > original.availableQty + 0.00005) {
        throw new FiscalError(
          409,
          'FISCAL_RETURN_EXCEEDS_BALANCE',
          `${original.name}: restam ${original.availableQty} ${original.unit} para devolver desta nota.`,
        );
      }
    }
  }

  /** Pedido, nota já ligada a ele e referência única da venda. */
  private async resolveSale(input: EmitDocumentInput, ctx: FiscalContext) {
    // O caixa e a tela de Pedidos precisam chegar à mesma referência: a do pedido. Devolução é outra nota.
    const orderRef =
      !input.isReturn && input.orderOrSaleId && !input.orderOrSaleId.includes('/')
        ? adminDb.doc(`stores/${input.storeId}/orders/${input.orderOrSaleId}`)
        : null;
    const orderSnap = orderRef ? await orderRef.get() : null;
    const order = orderSnap?.exists ? (orderSnap.data() as Record<string, unknown>) : null;
    const found =
      typeof order?.fiscalDocId === 'string' && order.fiscalDocId
        ? await this.findDocumentRef(input.storeId, order.fiscalDocId)
        : null;
    // Nota de teste não vale como a nota da venda quando a loja passa para produção.
    const linked = found && !(ctx.environment === 'producao' && found.doc.environment === 'homologation') ? found.doc : null;
    // Nota cancelada ou número inutilizado são definitivos: a nova emissão do pedido usa outra referência e outro número.
    const isVoid = linked?.status === 'canceled' || linked?.status === 'inutilized';
    const externalRef = (
      (isVoid ? nextReissueRef(linked.externalRef || input.orderOrSaleId) : linked?.externalRef) ||
      (order ? input.orderOrSaleId : input.clientTransactionId || input.orderOrSaleId) ||
      `ref_${crypto.randomUUID()}`
    ).trim();
    return { orderRef: order ? orderRef : null, order, linked: isVoid ? null : linked, externalRef };
  }

  private emissionLockRef(storeId: string, model: '55' | '65', environment: FiscalEnvironment, externalRef: string) {
    const suffix = environment === 'producao' ? '' : '::homologacao';
    const key = crypto.createHash('sha256').update(`${storeId}::${model}::${externalRef}${suffix}`).digest('hex').slice(0, 32);
    return adminDb.doc(`stores/${storeId}/fiscalEmissionLocks/${key}`);
  }

  /**
   * Envio da mesma venda no outro modelo que ainda não teve resposta: é ele que precisa ser concluído. Quando a tentativa
   * seguinte já foi recusada, só a consulta diz se o primeiro envio existe. `canReplace`: a venda pode ter outra nota agora.
   */
  private async hasOpenEmission(ctx: FiscalContext, lockRef: FirebaseFirestore.DocumentReference, canReplace: boolean): Promise<boolean> {
    const lock = (await lockRef.get()).data() as StoredEmissionLock | undefined;
    if (!isOpenEmission(lock) || lock?.state !== 'completed' || !canReplace) return isOpenEmission(lock);
    for (const note of lock.sentNotes || []) {
      if (await ctx.gateway.query(note.accessKey, note.signedXml)) return true;
      if (!isReplaceable(note)) {
        const label = lock.model === '65' ? 'NFC-e' : 'NF-e';
        throw new FiscalError(
          409,
          'FISCAL_EMISSION_IN_PROGRESS',
          `Uma ${label} desta venda foi enviada há pouco, sem resposta, e ainda pode ser autorizada. Espere ${LOST_NOTE_MS / 60_000} minutos antes de trocar o tipo da nota, para não sair em dobro.`,
        );
      }
    }
    return false;
  }

  /** Confere tudo o que dá para conferir sem a SEFAZ e monta o conteúdo da nota. */
  private async buildEmission(
    input: EmitDocumentInput,
    ctx: FiscalContext,
    sale: { order: Record<string, unknown> | null; externalRef: string },
  ) {
    if (!ctx.uf) {
      throw new FiscalError(400, 'FISCAL_UF_NOT_CONFIGURED', 'Escolha o estado e o município da loja no Hub Fiscal antes de emitir notas.');
    }
    const { taxRegime } = ctx;
    const recipientDocument = String(input.customerDocument || '').trim();

    // F10: NF-e (Modelo 55) exige CPF/CNPJ válido do destinatário; NFC-e (65) permite consumidor não identificado, mas rejeita documento inválido
    if (!ctx.isDemo) {
      if (input.model === '55' && !isValidCpfOrCnpj(recipientDocument)) {
        throw new FiscalError(400, 'INVALID_RECIPIENT_DOCUMENT', 'NF-e (Modelo 55) exige CPF ou CNPJ válido do destinatário antes da transmissão.');
      }
      if (recipientDocument && !isValidCpfOrCnpj(recipientDocument)) {
        throw new FiscalError(400, 'INVALID_RECIPIENT_DOCUMENT', 'CPF ou CNPJ do destinatário informado na NFC-e é inválido.');
      }
    }

    const referenceAccessKey = input.referenceAccessKey ? normalizeNfeAccessKey(input.referenceAccessKey) : undefined;
    if (input.isReturn && input.model !== '55') {
      throw new FiscalError(400, 'FISCAL_RETURN_REQUIRES_NFE', 'Devolução é emitida em NF-e (Modelo 55), não em NFC-e.');
    }
    if (input.isReturn && !referenceAccessKey) {
      throw new FiscalError(400, 'FISCAL_REFERENCE_KEY_REQUIRED', 'Informe a chave de acesso (44 dígitos) da nota original para emitir a devolução.');
    }
    if (referenceAccessKey && !isValidNfeAccessKey(referenceAccessKey, { strictDv: true })) {
      throw new FiscalError(400, 'FISCAL_REFERENCE_KEY_INVALID', 'A chave de acesso da nota original é inválida. Confira os 44 dígitos.');
    }

    // Posições 7 a 20 da chave: quem emitiu a nota original. Se foi a loja, a mercadoria está voltando para ela.
    const isEntry = Boolean(input.isReturn) && normalizeCnpj(referenceAccessKey?.slice(6, 20) || '') === ctx.issuer.cnpj;
    const requestedItems = Array.isArray(input.items) ? input.items : [];
    if (input.isReturn && referenceAccessKey) {
      await this.assertReturnWithinBalance(input.storeId, referenceAccessKey, sale.externalRef, requestedItems);
    }
    const order = requestedItems.length === 0 && sale.order ? this.readOrderForEmission(sale.order) : null;

    // F04 + F05: resolve itens completos (descrição, NCM, CFOP de saída)
    const resolvedItems = await this.resolveAndValidateEmissionItems({
      storeId: input.storeId,
      rawItems: order?.items ?? requestedItems,
      model: input.model,
      storeUf: ctx.uf,
      customerUf: input.customerUf,
      taxRegime,
      isReturn: input.isReturn,
      isEntry,
    });

    // F03: validação contábil rigorosa em centavos inteiros
    const accounting = validateAndNormalizeFiscalTotals({
      items: resolvedItems.map(({ name, qty, unitPrice, discountBrl }) => ({ name, qty, unitPrice, discountBrl })),
      declaredTotalBrl: input.totalBrl,
      discountBrl: input.discountBrl ?? order?.discountBrl,
      freightBrl: input.freightBrl,
      additionsBrl: input.additionsBrl,
    });

    // F11: IBS/CBS exclusivamente no Regime Regular, com a alíquota oficial da vigência (sem inventar alíquotas)
    const taxDate = resolveTaxDate(getCalendarDateSaoPaulo(), input.isReturn ? referenceAccessKey : undefined);
    let storeRates: Partial<StoreMainSettings> = {};
    if (taxRegime === 'regime_regular') {
      storeRates = ((await adminDb.doc(`stores/${input.storeId}/settings/main`).get()).data() || {}) as Partial<StoreMainSettings>;
    }
    const items: FiscalEmissionItem[] = resolvedItems.map((it, idx) => {
      const norm = accounting.items[idx];
      const ibsCbs = computeRegularRegimeIbsCbs({
        taxRegime,
        itemNetCents: norm.itemNetCents,
        itemIbsPercent: it.ibsPercent,
        itemCbsPercent: it.cbsPercent,
        storeIbsPercent: typeof storeRates.ibsRatePercent === 'number' ? storeRates.ibsRatePercent : undefined,
        storeCbsPercent: typeof storeRates.cbsRatePercent === 'number' ? storeRates.cbsRatePercent : undefined,
        ibsCbsClass: it.ibsCbsClass,
        taxDate,
      });
      return { ...it, itemTotalBrl: norm.itemTotalBrl, discountBrl: norm.itemDiscountBrl, ...(ibsCbs ? { ibsCbs } : {}) };
    });

    const emission: Omit<FiscalEmissionInput, 'serie' | 'number'> = {
      externalRef: sale.externalRef,
      model: input.model,
      customerName: input.customerName || 'CONSUMIDOR FINAL',
      customerDocument: recipientDocument,
      customerStateRegistration: input.customerStateRegistration,
      customerUf: input.customerUf,
      customerAddress: input.customerAddress,
      isDelivery: input.isDelivery,
      paymentMethod: input.paymentMethod,
      subtotalBrl: accounting.subtotalBrl,
      discountBrl: accounting.discountBrl,
      freightBrl: accounting.freightBrl,
      additionsBrl: accounting.additionsBrl,
      totalBrl: accounting.totalBrl,
      taxRegime,
      simplesRates: ctx.settings.simplesRates,
      operationNature: input.operationNature,
      isReturn: input.isReturn,
      isEntry,
      referenceAccessKey,
      items,
    };
    // Todo dado fiscal conta como correção: ajustar só o tributo ou o cadastro da loja já permite reenviar uma nota rejeitada.
    const payloadHash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ emission, issuer: ctx.issuer }))
      .digest('hex');
    const content = stripUndefined({
      organizationId: input.organizationId,
      storeId: input.storeId,
      model: input.model,
      environment: documentEnvironmentLabel(ctx.environment, ctx.isDemo),
      provider: 'sefaz' as const,
      externalId: sale.externalRef,
      externalRef: sale.externalRef,
      orderOrSaleId: input.orderOrSaleId,
      customerName: emission.customerName,
      customerDocument: recipientDocument ? maskDocument(recipientDocument) : '',
      discountBrl: accounting.discountBrl,
      freightBrl: accounting.freightBrl,
      additionsBrl: accounting.additionsBrl,
      totalBrl: accounting.totalBrl,
      isReturn: input.isReturn || undefined,
      referenceAccessKey,
      items: items.map((it, idx) => ({
        itemNumber: idx + 1,
        originalItemNumber: it.originalItemNumber,
        productId: it.productId,
        variantId: it.variantId,
        name: it.name,
        ncm: it.ncm,
        unit: it.unit,
        qty: it.qty,
        unitPrice: it.unitPrice,
        discountBrl: it.discountBrl,
        csosn: it.csosn,
        icmsPercent: it.icmsPercent,
        pisPercent: it.pisPercent,
        cofinsPercent: it.cofinsPercent,
        monofasicoPisCofins: it.monofasicoPisCofins,
        ibsPercent: it.ibsPercent,
        cbsPercent: it.cbsPercent,
        ibsCbsClass: it.ibsCbsClass,
      })),
    });
    return { emission, payloadHash, content };
  }

  /** Tira o próximo número. Série e contador vêm da mesma leitura: a troca de série no meio da emissão não pode misturar os dois. */
  private takeNumber(
    tx: FirebaseFirestore.Transaction,
    ctx: FiscalContext,
    settingsSnap: FirebaseFirestore.DocumentSnapshot,
    model: '55' | '65',
  ): { serie: string; number: number } {
    const settings = (settingsSnap.data() || {}) as StoredFiscalSettings;
    const [serieField, numberField] = numberFields(model);
    const serie = String(settings[serieField] || ctx.storeData[serieField] || '001');
    const counter = Number(settings[numberField] || ctx.storeData[numberField] || 1);
    const number = nextAvailableFiscalNumber(counter, model, serie, settings.inutilizedRanges, ctx.environment);
    tx.set(settingsSnap.ref, { [numberField]: number + 1, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    return { serie, number };
  }

  /** Número da nota que substitui um envio sem resposta. Só sai do contador quando ela vai ser enviada, para não deixar buraco. */
  private async renewNumber(
    ctx: FiscalContext,
    lockRef: FirebaseFirestore.DocumentReference,
    run: Extract<EmissionDecision, { action: 'run' }>,
  ): Promise<void> {
    const taken = await adminDb.runTransaction(async (tx) => {
      const [lockSnap, settingsSnap] = await Promise.all([tx.get(lockRef), tx.get(adminDb.doc(`stores/${ctx.storeId}/settings/fiscal`))]);
      const lock = lockSnap.data() as StoredEmissionLock | undefined;
      assertOwnAttempt(lock, run.attempt);
      const next = this.takeNumber(tx, ctx, settingsSnap, lock.model);
      tx.update(lockRef, { serie: next.serie, allocatedNumber: next.number, needsNumber: false });
      return next;
    });
    Object.assign(run, taken, { isNewNumber: true, needsNumber: false });
  }

  /** Reserva a venda e o número na mesma transação: duas emissões da mesma venda nunca saem juntas. */
  private acquireEmission(
    ctx: FiscalContext,
    lockRef: FirebaseFirestore.DocumentReference,
    params: {
      model: '55' | '65';
      externalRef: string;
      orderId?: string;
      payloadHash: string;
      otherLockRef: FirebaseFirestore.DocumentReference;
    },
  ): Promise<EmissionDecision> {
    const { model, externalRef, orderId, payloadHash, otherLockRef } = params;
    const settingsRef = adminDb.doc(`stores/${ctx.storeId}/settings/fiscal`);

    return adminDb.runTransaction(async (tx) => {
      const [lockSnap, settingsSnap, otherSnap] = await Promise.all([tx.get(lockRef), tx.get(settingsRef), tx.get(otherLockRef)]);
      const other = otherSnap.data() as StoredEmissionLock | undefined;
      // A do outro modelo que a SEFAZ não conhece, conferida em `hasOpenEmission`, dá lugar a esta.
      const isOtherReplaceable = other?.state === 'completed' && (other.sentNotes || []).every(isReplaceable);
      if (isOpenEmission(other) && !isOtherReplaceable) {
        throw new FiscalError(409, 'FISCAL_EMISSION_IN_PROGRESS', 'A nota desta venda já está sendo emitida em outro modelo. Aguarde alguns segundos e consulte a situação.');
      }
      const otherDocSnap = other?.docId ? await tx.get(adminDb.doc(`stores/${ctx.storeId}/fiscalDocuments/${other.docId}`)) : null;
      if (otherDocSnap?.data()?.status === 'authorized') {
        return { action: 'return_existing' as const, document: { ...(otherDocSnap.data() as Omit<FiscalDocument, 'id'>), id: otherDocSnap.id } };
      }
      const settings = (settingsSnap.data() || {}) as StoredFiscalSettings;
      const stored = lockSnap.data() as StoredEmissionLock | undefined;
      const docSnap = stored?.docId ? await tx.get(adminDb.doc(`stores/${ctx.storeId}/fiscalDocuments/${stored.docId}`)) : null;
      const doc = docSnap?.exists ? { ...(docSnap.data() as Omit<FiscalDocument, 'id'>), id: docSnap.id } : undefined;
      // Travas antigas não separavam os ambientes: a de um teste não vale para a venda real.
      const isTestLock = ctx.environment === 'producao' && !stored?.environment && doc?.environment === 'homologation';
      const lock = isTestLock ? undefined : stored;

      const reserve = (canReuse: boolean, docId: string, attempt: number, previousDoc?: FiscalDocument) => {
        // Com um envio ainda sem resposta, o número dele fica até se saber se outra nota vai mesmo sair.
        const isKept = lock && (canReuse || Boolean(lock.sentNotes?.length));
        const { serie, number } = isKept ? { serie: lock.serie, number: lock.allocatedNumber } : this.takeNumber(tx, ctx, settingsSnap, model);
        const needsNumber = Boolean(isKept && !canReuse);
        if (other?.sentNotes?.length) tx.update(otherLockRef, { sentNotes: [] });
        const next: StoredEmissionLock = {
          state: 'in_flight',
          externalRef,
          ...(orderId ? { orderId } : {}),
          model,
          environment: ctx.environment,
          serie,
          allocatedNumber: number,
          needsNumber,
          docId,
          lastPayloadHash: payloadHash,
          attemptCount: attempt,
          startedAtMs: Date.now(),
          sentNotes: lock?.sentNotes || [],
        };
        tx.set(lockRef, { ...next, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
        return {
          action: 'run' as const,
          docId,
          serie,
          number,
          attempt,
          isNewNumber: !isKept,
          needsNumber,
          sentNotes: next.sentNotes || [],
          ...(previousDoc ? { previousDoc } : {}),
        };
      };

      if (!lock) return reserve(false, newDocumentId(), 1);
      const attempt = (lock.attemptCount || 1) + 1;

      if (lock.state === 'completed' && doc) {
        if (doc.status !== 'rejected') return { action: 'return_existing' as const, document: doc };
        // F07: após rejeição, exige correção antes de nova tentativa
        if (lock.lastPayloadHash === payloadHash && !lock.sentNotes?.length) {
          const err = new FiscalError(
            409,
            'FISCAL_CORRECTION_REQUIRED',
            'A tentativa anterior foi rejeitada pela SEFAZ. Corrija os dados fiscais antes de reenviar esta venda.',
          );
          throw Object.assign(err, { document: doc });
        }
        // Rejeição comum não gasta o número; pular um a cada erro deixaria buracos na numeração.
        const [serieField] = numberFields(model);
        const currentSerie = String(settings[serieField] || ctx.storeData[serieField] || '001');
        const canReuse =
          !lock.needsNumber &&
          doc.provider === 'sefaz' &&
          !SPENT_NUMBER_CODES.has(doc.sefazCode || '') &&
          normalizeSerieKey(lock.serie) === normalizeSerieKey(currentSerie) &&
          nextAvailableFiscalNumber(lock.allocatedNumber, model, lock.serie, settings.inutilizedRanges, ctx.environment) ===
            lock.allocatedNumber;
        return reserve(canReuse, doc.id, attempt, doc);
      }

      if (lock.state === 'in_flight' && Date.now() - Number(lock.startedAtMs || 0) < IN_FLIGHT_MS) return { action: 'wait' as const };
      // O número foi reservado na série daquela tentativa, mesmo que a loja tenha trocado de série depois.
      return reserve(!lock.needsNumber, lock.docId || newDocumentId(), attempt);
    });
  }

  /** F06: a segunda requisição aguarda a emissão em andamento e devolve o mesmo documento. */
  private async waitForEmission(storeId: string, lockRef: FirebaseFirestore.DocumentReference): Promise<FiscalDocument> {
    for (let attempt = 0; attempt < 160; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const lock = (await lockRef.get()).data() as StoredEmissionLock | undefined;
      if (!lock) break;
      if (lock.state === 'in_flight') continue;
      const docSnap = await adminDb.doc(`stores/${storeId}/fiscalDocuments/${lock.docId}`).get();
      const document = docSnap.exists ? { ...(docSnap.data() as Omit<FiscalDocument, 'id'>), id: docSnap.id } : undefined;
      if (document && (lock.state === 'completed' || document.status === 'processing')) return document;
      throw pendingError(lock.lastError || 'A nota ainda não foi concluída. Tente de novo em instantes.', document);
    }
    throw new FiscalError(
      409,
      'FISCAL_EMISSION_IN_PROGRESS',
      'A nota desta venda já está sendo emitida. Aguarde alguns segundos e consulte a situação.',
    );
  }

  /** Guarda a nota assinada antes do envio. */
  private rememberNote(lockRef: FirebaseFirestore.DocumentReference, attempt: number, notes: SentNote[]): Promise<void> {
    return adminDb.runTransaction(async (tx) => {
      assertOwnAttempt((await tx.get(lockRef)).data() as StoredEmissionLock | undefined, attempt);
      tx.set(lockRef, { sentNotes: notes.map((n) => stripUndefined(n)), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    });
  }

  /**
   * Conversa com a SEFAZ até haver uma resposta. `pending` guarda as notas que saíram e continuam sem resposta:
   * enquanto uma delas existir, só a consulta pela chave diz se a venda já tem nota.
   */
  private async transmit(
    ctx: FiscalContext,
    lockRef: FirebaseFirestore.DocumentReference,
    run: { attempt: number; sentNotes: SentNote[] },
    build: () => Promise<{ emission: FiscalEmissionInput; content: EmissionContent }>,
    pending: SentNote[],
  ): Promise<{ note: SentNote; remote: RemoteNote | null }> {
    const { gateway } = ctx;
    pending.push(...run.sentNotes);
    const settle = (note: SentNote, remote: RemoteNote) => {
      if (remote.status !== 'processing' && pending.includes(note)) pending.splice(pending.indexOf(note), 1);
      return { note, remote };
    };
    for (const note of [...run.sentNotes].reverse()) {
      const known = await gateway.query(note.accessKey, note.signedXml);
      if (known) return settle(note, known);
      // A nota emitida sem conexão já está com o cliente: é ela que precisa ser transmitida, sem mudar nada.
      if (note.contingency === 9) return settle(note, await gateway.send(note));
    }

    // Só a nota nova depende do cadastro de agora.
    const { emission, content } = await build();
    // Com outra saindo no lugar, a que a SEFAZ não conhece deixa de contar.
    for (const note of run.sentNotes.filter(isReplaceable)) pending.splice(pending.indexOf(note), 1);
    const attemptSend = async (contingency?: { type: ContingencyType; reason: string }) => {
      const note: SentNote = { ...(await gateway.prepare(emission, contingency)), content };
      pending.push(note);
      await this.rememberNote(lockRef, run.attempt, pending);
      if (contingency?.type === 9) return { note, remote: null };
      const remote = await gateway.send(note);
      // 539: o número já foi usado. Se foi por esta mesma venda, a nota que vale é a que chegou primeiro.
      const usedKey = remote.sefazCode === '539' ? remote.sefazMessage.match(/[0-9A-Z]{44}/)?.[0] : undefined;
      const earlier = [...run.sentNotes, ...pending].find((n) => n.accessKey === usedKey && n !== note);
      if (!earlier) return settle(note, remote);
      pending.splice(0, pending.length, earlier);
      const adopted = await gateway.query(earlier.accessKey, earlier.signedXml).catch(() => null);
      if (!adopted) throw unansweredError('A SEFAZ já tem uma nota desta venda, mas a consulta ainda não a mostra');
      return settle(earlier, adopted);
    };

    try {
      return await attemptSend();
    } catch (err) {
      if (!(err instanceof GovConnectionError) || err.sent) throw err;
      // Nada chegou à SEFAZ: a nota que não saiu não deixa dúvida e pode dar lugar à de contingência.
      pending.pop();
      const type = pending.length === 0 ? await gateway.contingencyFor(emission.model) : null;
      if (!type) throw err;
      return attemptSend({ type, reason: 'Sem comunicação com a SEFAZ no momento da emissão' });
    }
  }

  /** Grava a nota e conclui a venda juntas, sem desfazer o que outra tentativa já confirmou. */
  private async storeOutcome(params: {
    lockRef: FirebaseFirestore.DocumentReference;
    attempt: number;
    document: FiscalDocument;
    pending: SentNote[];
    payloadHash: string;
    lastError?: string;
    orderRef: FirebaseFirestore.DocumentReference | null;
    recipient?: Pick<EmitDocumentInput, 'customerDocument' | 'customerAddress'>;
  }): Promise<FiscalDocument> {
    const { lockRef, attempt, document, pending } = params;
    const docRef = adminDb.doc(`stores/${document.storeId}/fiscalDocuments/${document.id}`);
    return adminDb.runTransaction(async (tx) => {
      const [lockSnap, existingSnap, linkOrder] = await Promise.all([
        tx.get(lockRef),
        tx.get(docRef),
        this.prepareOrderLink(tx, params.orderRef, document, params.recipient),
      ]);
      const existing = existingSnap.data() as (FiscalDocument & { createdAt?: unknown }) | undefined;
      // Se a venda já está em outra tentativa, a trava é dela: esta só pode acrescentar uma autorização.
      const isCurrent = (lockSnap.data() as StoredEmissionLock | undefined)?.attemptCount === attempt;
      // Em processamento, a próxima tentativa ainda precisa perguntar à SEFAZ pela mesma nota.
      const isDone = document.status !== 'pending_contingency' && document.status !== 'processing';
      if (isCurrent) {
        tx.set(
          lockRef,
          {
            state: isDone ? 'completed' : 'failed_recoverable',
            serie: document.serie,
            allocatedNumber: document.number,
            docId: document.id,
            status: document.status,
            lastPayloadHash: params.payloadHash,
            lastError: params.lastError || '',
            sentNotes: isDone && document.status !== 'rejected' ? [] : pending.map((n) => stripUndefined(n)),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      }
      // Nota já autorizada ou cancelada não volta atrás.
      const isSettled = existing && !['rejected', 'pending_contingency', 'processing'].includes(existing.status);
      const isLate = !isCurrent && document.status !== 'authorized';
      if (existing && (isSettled || isLate)) {
        const kept = { ...existing, id: document.id };
        linkOrder(kept);
        return kept;
      }
      if (isLate) return document;
      // Substitui o documento inteiro: o erro de uma tentativa rejeitada some junto.
      tx.set(docRef, {
        ...stripUndefined(document),
        createdAt: existing?.createdAt || FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      linkOrder(document);
      return document;
    });
  }

  async emitDocument(request: EmitDocumentInput): Promise<FiscalDocument> {
    const ctx = await loadFiscalContext(adminDb, request.storeId, request.sentIn);
    const scope = request.expectedScope || automationScope(ctx);
    const isSameStore = scope === automationScope(ctx) && ctx.environment === normalizeFiscalEnvironment(ctx.settings.environment);
    const changedError = isSameStore
      ? undefined
      : new FiscalError(409, 'FISCAL_STORE_CHANGED', 'O cadastro fiscal da loja mudou durante o envio. Nada foi emitido; tente de novo.', { recoverable: true });
    const sale = await this.resolveSale(request, ctx);
    const { linked, order, orderRef, externalRef } = sale;
    if (linked) {
      // Uma venda tem uma nota só, qualquer que seja a tela ou o modelo pedido agora.
      if (linked.status === 'authorized') {
        // A consulta pode ter gravado a nota e parado antes de avisar o pedido.
        if (order?.fiscalDocStatus !== linked.status) await this.syncOrderNoteStatus(request.storeId, linked);
        await closeJobOf(adminDb, request, linked, request.claimId);
        return linked;
      }
      if (ctx.environment !== 'producao' && linked.environment === 'production') return linked;
    }
    // Vale também para a nota que substituiria um envio perdido.
    const refusal = await this.findEmissionRefusal(ctx, order, changedError);
    const otherModel = request.model === '55' ? '65' : '55';
    const isOtherModelOpen =
      linked?.status === 'processing' || linked?.status === 'pending_contingency'
        ? linked.model === otherModel
        : await this.hasOpenEmission(ctx, this.emissionLockRef(request.storeId, otherModel, ctx.environment, externalRef), !refusal);
    // O pedido da nota guarda o CPF e o endereço que a tela de agora pode não ter.
    const job = order
      ? ((await fiscalJobRef(adminDb, request.storeId, request.orderOrSaleId, request.isReturn).get()).data() as FiscalJob | undefined)
      : undefined;
    if (job && !request.expectedScope && job.scope !== automationScope(ctx)) {
      throw new FiscalError(
        409,
        'FISCAL_JOB_SCOPE_CHANGED',
        'O ambiente, o município ou o CNPJ da loja mudou depois desta venda. Emita pelo Hub Fiscal, em Pendências: lá aparece para onde a nota vai.',
      );
    }
    const queued = job?.request;
    const input: EmitDocumentInput = {
      ...withOrderRecipient(
        {
          ...request,
          customerDocument: request.customerDocument || queued?.customerDocument,
          customerAddress: request.customerAddress || queued?.customerAddress,
        },
        order,
      ),
      ...(isOtherModelOpen ? { model: otherModel } : {}),
    };
    const lockRef = this.emissionLockRef(input.storeId, input.model, ctx.environment, externalRef);
    const otherLockRef = this.emissionLockRef(input.storeId, input.model === '55' ? '65' : '55', ctx.environment, externalRef);
    const lock = (await lockRef.get()).data() as StoredEmissionLock | undefined;
    // Nota que já saiu só precisa ser concluída, mesmo que a tentativa seguinte tenha sido recusada: plano, cota, pausa,
    // pedido, cadastro e mudança da loja valem para nota nova.
    const isResuming = Boolean(lock?.sentNotes?.length);
    if (!isResuming && changedError) throw changedError;
    const legacy = await this.settleLegacyEmission(input, linked, lock, lockRef);
    if (legacy) {
      await this.linkOrderToDocument(orderRef, legacy);
      return legacy;
    }

    if (!isResuming && refusal) throw refusal;
    ctx.gateway.assertReady();
    let built: BuiltEmission | undefined;
    let buildError: unknown;
    try {
      built = await this.buildEmission(input, ctx, { order, externalRef });
    } catch (err) {
      // O cadastro pode ter mudado depois do envio: isso não impede de buscar o resultado da nota que já saiu.
      if (!isResuming || !lock?.sentNotes?.every((n) => n.content)) throw err;
      buildError = err;
    }
    const payloadHash = built?.payloadHash ?? lock?.lastPayloadHash ?? '';

    const decision = await this.acquireEmission(ctx, lockRef, {
      model: input.model,
      externalRef,
      orderId: input.isReturn ? undefined : input.orderOrSaleId,
      payloadHash,
      otherLockRef,
    });
    if (decision.action === 'return_existing') {
      // O servidor pode ter caído entre gravar a nota e ligá-la ao pedido.
      if (order?.fiscalDocId !== decision.document.id) await this.linkOrderToDocument(orderRef, decision.document);
      return decision.document;
    }
    if (decision.action === 'wait') return this.waitForEmission(input.storeId, lockRef);

    const { docId, attempt, previousDoc } = decision;
    const history = [...(previousDoc?.attemptsHistory || [])];
    if (previousDoc && history[history.length - 1]?.attempt !== attempt - 1) {
      history.push(attemptEntry(attempt - 1, previousDoc));
    }
    const describe = (note?: SentNote): FiscalDocument => {
      // A nota recuperada vale pelo número dela, que pode não ser o reservado agora.
      const own = note && { serie: note.accessKey.slice(22, 25), number: Number(note.accessKey.slice(25, 34)) };
      const isReserved = !own || (own.number === decision.number && normalizeSerieKey(own.serie) === normalizeSerieKey(decision.serie));
      const { serie, number } = isReserved ? decision : own;
      return {
        ...(note?.content ?? (built as BuiltEmission).content),
        id: docId,
        serie,
        number,
        accessKey: note?.accessKey || '',
        protocol: '',
        status: 'pending_contingency',
        xmlContent: '',
        danfeSummary: `${noteLabel({ model: input.model, serie, number })} · Pendente`,
        sefazCode: '',
        sefazMessage: '',
        cceHistory: previousDoc?.cceHistory || [],
        emissionLockId: lockRef.id,
        ...(history.length > 0 ? { attemptsHistory: history } : {}),
        issuedAt: note?.issuedAt || new Date().toISOString(),
      };
    };
    const pending: SentNote[] = [];
    const haveWaited = (ms: number) => decision.sentNotes.every((note) => Date.now() - Date.parse(note.issuedAt) >= ms);
    /** Monta a nota nova. Só é chamada depois de a SEFAZ dizer que não conhece nenhuma das enviadas antes. */
    const build = async () => {
      // A loja que mudou já pode confirmar o novo destino. Nos outros casos, a nota enviada continua sendo conferida.
      const isRefusalFinal = haveWaited(refusal === changedError ? LOST_NOTE_MS : GIVE_UP_MS);
      if (refusal && !isRefusalFinal) {
        const reason = REFUSAL_REASONS[refusal.code] || 'O plano da loja não permite outra nota agora';
        throw unansweredError(`${reason}, e a SEFAZ ainda não reconhece a nota que já foi enviada`);
      }
      if (refusal || !built) throw refusal || buildError;
      if (decision.needsNumber) {
        // Com o mesmo número, a SEFAZ recusa a segunda nota da venda. Com outro, ela aceitaria as duas.
        if (!haveWaited(LOST_NOTE_MS)) throw unansweredError('O número desta nota já foi usado, e a SEFAZ ainda não reconhece a que foi enviada antes');
        await this.renewNumber(ctx, lockRef, decision);
      }
      return { emission: { ...built.emission, serie: decision.serie, number: decision.number }, content: built.content };
    };

    let document: FiscalDocument;
    let failure: FiscalError | null = null;
    try {
      const { note, remote } = await this.transmit(ctx, lockRef, decision, build, pending);
      document = applyRemote({ ...describe(note), contingency: note.contingency }, note, remote);
      if (history.length > 0) document.attemptsHistory = [...history, attemptEntry(attempt, document)];
    } catch (err) {
      const isRecoverable = err instanceof FiscalError && err !== refusal && (err.recoverable || err instanceof GovConnectionError);
      if (!isRecoverable && (pending.length === 0 || err === buildError || err === refusal)) {
        await this.releaseEmission(ctx, lockRef, decision, decision.sentNotes.length > 0 && haveWaited(GIVE_UP_MS));
        throw err;
      }
      // F08: a nota fica pendente com o número reservado; a próxima tentativa começa perguntando à SEFAZ.
      failure = pendingError(err instanceof Error ? err.message : 'A SEFAZ não respondeu.', undefined, err);
      document = { ...describe(pending[pending.length - 1]), friendlyError: failure.message };
    }

    let saved: FiscalDocument;
    try {
      saved = await this.storeOutcome({
        lockRef,
        attempt,
        document,
        pending,
        payloadHash,
        lastError: failure?.message,
        orderRef,
        recipient: request,
      });
    } catch (err) {
      saved = await this.recoverStoreFailure(lockRef, attempt, document, input.correlationId, err);
    }

    await this.writeAudit(input.storeId, input.actorUid, {
      action: input.model === '65' ? 'fiscal.nfce.emit' : 'fiscal.nfe.emit',
      entityType: 'fiscalDocument',
      entityId: saved.id,
      summary: `${noteLabel(saved)} · ${saved.status}${saved.sefazCode ? ` (SEFAZ ${saved.sefazCode})` : ''}`,
    });
    const { correlationId: _correlationId, expectedScope: _expectedScope, sentIn: _sentIn, claimId, ...jobRequest } = request;
    // A pendência guarda o que foi mesmo enviado, com o modelo e o destinatário completos.
    const { model, customerDocument, customerAddress } = input;
    await syncJobWithDocument(adminDb, request, scope, saved, {
      request: { ...jobRequest, model, customerDocument, customerAddress },
      claimId,
      problem: failure || undefined,
    });
    // F09: contabiliza cota mensal atomicamente apenas para documentos efetivamente autorizados
    if (saved.status === 'authorized') await this.countInQuota(input.organizationId, saved);
    logStructured('info', 'fiscal.document.emitted', input.correlationId, {
      storeId: input.storeId,
      model: input.model,
      number: saved.number,
      status: saved.status,
      sefazCode: saved.sefazCode,
    });
    if (failure && saved.status === 'pending_contingency') throw Object.assign(failure, { document: saved });
    return saved;
  }

  /** O que impede uma nota nova para esta venda. */
  private async findEmissionRefusal(
    ctx: FiscalContext,
    order: Record<string, unknown> | null,
    changedError: FiscalError | undefined,
  ): Promise<FiscalError | EntitlementError | undefined> {
    if (order?.status === 'cancelado') {
      return new FiscalError(409, 'FISCAL_ORDER_CANCELED', 'Este pedido está cancelado. Reabra ou refaça a venda antes de emitir a nota.');
    }
    if (ctx.isSuspended) return new FiscalError(403, 'FISCAL_STORE_SUSPENDED', 'A loja está suspensa. A nota sai quando ela for reativada.');
    if (changedError) return changedError;
    if (ctx.settings.emissionPaused) return new FiscalError(409, 'FISCAL_EMISSION_PAUSED', 'A emissão de notas está pausada no Hub Fiscal.');
    try {
      await assertStoreEntitlement(ctx.storeId, 'fiscal', { checkQuota: true });
    } catch (err) {
      if (err instanceof EntitlementError) return err;
      throw err;
    }
    return undefined;
  }

  /** Envio feito pelo serviço antigo que ficou no meio do caminho: só a chave ou o lojista sabem se há nota. */
  private async settleLegacyEmission(
    input: EmitDocumentInput,
    linked: FiscalDocument | null,
    lock: StoredEmissionLock | undefined,
    lockRef: FirebaseFirestore.DocumentReference,
  ): Promise<FiscalDocument | null> {
    if (lock?.transmitted && lock.state !== 'completed') {
      return this.storeOutcome({
        lockRef,
        attempt: lock.attemptCount || 1,
        document: lock.transmitted,
        pending: [],
        payloadHash: lock.lastPayloadHash,
        orderRef: null,
      });
    }
    const isOldNote = linked && isUnansweredLegacyNote(linked);
    if ((!isOldNote && !isOldEmission(lock)) || input.confirmResend) return null;
    if (isOldNote && linked.accessKey) {
      const known = await this.getDocumentDetail(input.storeId, linked.id, true, input.correlationId);
      if (known.status !== linked.status) return known;
    }
    throw new FiscalError(
      409,
      'FISCAL_RESEND_CONFIRMATION_REQUIRED',
      'O envio desta nota pelo serviço antigo ficou sem resposta, e ela pode ter sido emitida. Confira no painel dele. Se ela existir, informe a chave na lista de notas do Hub Fiscal; se não existir, confirme o reenvio.',
    );
  }

  /** Nada novo foi enviado: libera a venda para outra tentativa. `isGivenUp`: a nota enviada antes não chegou à SEFAZ. */
  private async releaseEmission(
    ctx: FiscalContext,
    lockRef: FirebaseFirestore.DocumentReference,
    run: Extract<EmissionDecision, { action: 'run' }>,
    isGivenUp: boolean,
  ): Promise<void> {
    const settingsRef = adminDb.doc(`stores/${ctx.storeId}/settings/fiscal`);
    const docRef = adminDb.doc(`stores/${ctx.storeId}/fiscalDocuments/${run.docId}`);
    const lost = await adminDb.runTransaction(async (tx) => {
      const [settingsSnap, lockSnap, docSnap] = await Promise.all([tx.get(settingsRef), tx.get(lockRef), tx.get(docRef)]);
      const settings = (settingsSnap.data() || {}) as StoredFiscalSettings;
      const lock = lockSnap.data() as StoredEmissionLock | undefined;
      if (!lock || lock.attemptCount !== run.attempt) return null;
      if (isGivenUp) {
        // O número continua reservado para esta venda: ele não foi usado.
        tx.set(lockRef, { state: 'completed', status: 'rejected', lastPayloadHash: '', sentNotes: [] }, { merge: true });
        const doc = docSnap.data() as FiscalDocument | undefined;
        if (!doc || !['processing', 'pending_contingency'].includes(doc.status)) return null;
        const outcome = {
          status: 'rejected' as const,
          friendlyError: 'A SEFAZ não recebeu esta nota. Ela não vale e pode ser emitida de novo.',
          // Se ela ainda aparecer, a consulta pela chave monta a nota autorizada a partir do que foi assinado.
          xmlContent: lock.sentNotes?.find((note) => note.accessKey === doc.accessKey)?.signedXml || '',
        };
        tx.update(docRef, { ...outcome, updatedAt: FieldValue.serverTimestamp() });
        return { ...doc, id: run.docId, ...outcome };
      }
      const [serieField, numberField] = numberFields(lock.model);
      const isSameSerie = normalizeSerieKey(settings[serieField] || run.serie) === normalizeSerieKey(run.serie);
      const returned = run.isNewNumber && isSameSerie && Number(settings[numberField] || 0) === run.number + 1;
      if (returned) tx.set(settingsRef, { [numberField]: run.number }, { merge: true });
      if (returned && !run.previousDoc && !lock.sentNotes?.length) {
        tx.delete(lockRef);
        return null;
      }
      const state = run.previousDoc ? { state: 'completed', lastPayloadHash: '' } : { state: 'failed_recoverable' };
      // O número devolvido pode sair em outra venda.
      tx.set(lockRef, { ...state, ...(returned ? { needsNumber: true } : {}) }, { merge: true });
      return null;
    });
    if (lost) await this.syncOrderNoteStatus(ctx.storeId, lost);
  }

  /** A SEFAZ respondeu e o banco falhou. A nota assinada continua na trava: a repetição a encontra pela chave. */
  private async recoverStoreFailure(
    lockRef: FirebaseFirestore.DocumentReference,
    attempt: number,
    document: FiscalDocument,
    correlationId: string,
    cause: unknown,
  ): Promise<FiscalDocument> {
    const docRef = adminDb.doc(`stores/${document.storeId}/fiscalDocuments/${document.id}`);
    const stored = await adminDb
      .runTransaction(async (tx) => {
        const [lockSnap, docSnap] = await Promise.all([tx.get(lockRef), tx.get(docRef)]);
        const lock = lockSnap.data() as StoredEmissionLock | undefined;
        // O banco pode ter gravado e respondido com erro: aí a venda segue como gravada.
        if (lock?.state === 'completed' && docSnap.exists) return { ...(docSnap.data() as FiscalDocument), id: document.id };
        if (lock?.attemptCount === attempt) tx.set(lockRef, { state: 'failed_recoverable' }, { merge: true });
        return null;
      })
      .catch(() => null);
    logStructured('error', 'fiscal.document.save_failed', correlationId, {
      storeId: document.storeId,
      docId: document.id,
      number: document.number,
      status: document.status,
      alreadyStored: Boolean(stored),
      error: cause instanceof Error ? cause.message : String(cause),
    });
    if (stored) return stored;
    throw new FiscalError(
      503,
      'FISCAL_SAVE_FAILED',
      'A SEFAZ recebeu a nota, mas ela não pôde ser gravada agora. Tente de novo: a mesma nota será gravada, sem emitir outra.',
      { recoverable: true },
    );
  }

  async listDocuments(storeId: string, filters: FiscalSearchFilters, correlationId: string): Promise<{
    items: FiscalDocument[];
    total: number;
    page: number;
    pageSize: number;
  }> {
    const collection = adminDb.collection(`stores/${storeId}/fiscalDocuments`);

    if (filters.refresh) {
      try {
        const pending = await collection.where('status', 'in', ['processing', 'pending_contingency']).limit(10).get();
        for (const d of pending.docs) await this.getDocumentDetail(storeId, d.id, true, correlationId);
      } catch (err) {
        logStructured('warn', 'fiscal.documents.refresh_failed', correlationId, {
          storeId,
          message: err instanceof Error ? err.message : 'refresh error',
        });
      }
    }

    // Com filtro, a busca percorre o histórico; sem filtro, bastam as notas mais recentes.
    const hasFilter = [
      filters.model, filters.status, filters.startDate, filters.endDate,
      filters.number, filters.chaveAcesso, filters.recipientDoc, filters.query,
    ].some(Boolean);
    const PAGE = 300;
    const maxDocs = hasFilter ? 3_000 : PAGE;
    let items: FiscalDocument[] = [];
    let cursor: FirebaseFirestore.QueryDocumentSnapshot | null = null;
    while (items.length < maxDocs) {
      let q = collection.orderBy('issuedAt', 'desc').limit(PAGE);
      if (cursor) q = q.startAfter(cursor);
      const snap = await q.get();
      for (const d of snap.docs) {
        const data = d.data() as Omit<FiscalDocument, 'id'>;
        items.push({ ...data, id: d.id, customerDocument: data.customerDocument ? maskDocument(data.customerDocument) : '' });
      }
      if (snap.docs.length < PAGE) break;
      cursor = snap.docs[snap.docs.length - 1];
      if (filters.startDate && getDateSaoPaulo(String(cursor.data().issuedAt || '')) < filters.startDate) break;
    }

    if (filters.model) items = items.filter((d) => d.model === filters.model);
    if (filters.status) items = items.filter((d) => d.status === filters.status);
    if (filters.startDate) items = items.filter((d) => getDateSaoPaulo(d.issuedAt) >= filters.startDate!);
    if (filters.endDate) items = items.filter((d) => getDateSaoPaulo(d.issuedAt) <= filters.endDate!);
    if (filters.number) items = items.filter((d) => String(d.number).includes(filters.number!.trim()));
    if (filters.chaveAcesso) {
      const cleanKey = normalizeNfeAccessKey(filters.chaveAcesso);
      items = items.filter((d) => normalizeNfeAccessKey(d.accessKey || '').includes(cleanKey));
    }
    if (filters.recipientDoc) {
      // As notas guardam o documento mascarado: a comparação é entre máscaras.
      const wanted = maskDocument(normalizeCpfOrCnpj(filters.recipientDoc));
      items = items.filter((d) => d.customerDocument === wanted);
    }
    if (filters.query) {
      const q = filters.query.trim().toLowerCase();
      items = items.filter(
        (d) =>
          String(d.number).includes(q) ||
          (d.accessKey || '').toLowerCase().includes(q) ||
          (d.customerName || '').toLowerCase().includes(q) ||
          (d.protocol || '').toLowerCase().includes(q) ||
          (d.orderOrSaleId || '').toLowerCase().includes(q),
      );
    }

    const pageSize = Math.min(50, Math.max(5, Number(filters.pageSize || 20)));
    const page = Math.max(1, Number(filters.page || 1));
    const total = items.length;
    const paged = items.slice((page - 1) * pageSize, page * pageSize);

    return { items: paged, total, page, pageSize };
  }

  async findDocumentRef(storeId: string, idOrKey: string): Promise<{
    ref: FirebaseFirestore.DocumentReference;
    doc: FiscalDocument;
  } | null> {
    if (!idOrKey || idOrKey.includes('/')) return null;
    const directRef = adminDb.doc(`stores/${storeId}/fiscalDocuments/${idOrKey}`);
    const directSnap = await directRef.get();
    if (directSnap.exists) {
      return {
        ref: directRef,
        doc: { id: directSnap.id, ...(directSnap.data() as Omit<FiscalDocument, 'id'>) },
      };
    }
    const normalizedKey = normalizeNfeAccessKey(idOrKey);
    const byKey = await adminDb
      .collection(`stores/${storeId}/fiscalDocuments`)
      .where('accessKey', '==', normalizedKey || idOrKey)
      .limit(1)
      .get();
    if (!byKey.empty) {
      const d = byKey.docs[0];
      return { ref: d.ref, doc: { id: d.id, ...(d.data() as Omit<FiscalDocument, 'id'>) } };
    }
    const byExt = await adminDb
      .collection(`stores/${storeId}/fiscalDocuments`)
      .where('externalId', '==', idOrKey)
      .limit(1)
      .get();
    if (!byExt.empty) {
      const d = byExt.docs[0];
      return { ref: d.ref, doc: { id: d.id, ...(d.data() as Omit<FiscalDocument, 'id'>) } };
    }
    const byRef = await adminDb
      .collection(`stores/${storeId}/fiscalDocuments`)
      .where('externalRef', '==', idOrKey)
      .limit(1)
      .get();
    if (!byRef.empty) {
      const d = byRef.docs[0];
      return { ref: d.ref, doc: { id: d.id, ...(d.data() as Omit<FiscalDocument, 'id'>) } };
    }
    return null;
  }

  async getDocumentDetail(storeId: string, idOrKey: string, refresh: boolean, correlationId: string): Promise<FiscalDocument> {
    const found = await this.findDocumentRef(storeId, idOrKey);
    if (!found) throw new FiscalError(404, 'FISCAL_DOCUMENT_NOT_FOUND', 'Documento fiscal não encontrado.');
    const document = refresh ? await this.refreshFromSefaz(storeId, found, correlationId) : found.doc;
    return { ...document, customerDocument: document.customerDocument ? maskDocument(document.customerDocument) : '' };
  }

  /**
   * Encerra uma nota que o serviço antigo recebeu e não respondeu. Com a chave copiada do painel dele, a SEFAZ diz a
   * situação; se ela não existe lá, a venda volta a poder ser emitida.
   */
  async settleLegacyNote(input: {
    storeId: string;
    idOrKey: string;
    accessKey: string;
    isNotIssued: boolean;
    actorUid: string;
    correlationId: string;
  }): Promise<FiscalDocument> {
    const { storeId, correlationId } = input;
    await assertStoreEntitlement(storeId, 'fiscal');
    const found = await this.findDocumentRef(storeId, input.idOrKey);
    if (!found) throw new FiscalError(404, 'FISCAL_DOCUMENT_NOT_FOUND', 'Documento fiscal não encontrado.');
    const { ref } = found;
    const assertUnanswered = (doc: FiscalDocument) => {
      if (!isUnansweredLegacyNote(doc)) {
        throw new FiscalError(409, 'FISCAL_LEGACY_SETTLED', 'Esta nota não está mais sem resposta. Atualize a lista.');
      }
    };
    assertUnanswered(found.doc);

    let document: FiscalDocument;
    if (input.isNotIssued) {
      document = await adminDb.runTransaction(async (tx) => {
        const [snap, locks] = await Promise.all([
          tx.get(ref),
          tx.get(adminDb.collection(`stores/${storeId}/fiscalEmissionLocks`).where('docId', '==', ref.id)),
        ]);
        const current = { ...snap.data(), id: ref.id } as FiscalDocument;
        assertUnanswered(current);
        // A trava do serviço antigo pediria de novo a confirmação que a loja acabou de dar.
        for (const lock of locks.docs) {
          if (isOldEmission(lock.data() as StoredEmissionLock)) tx.update(lock.ref, { state: 'failed_recoverable', sentNotes: [] });
        }
        const outcome = {
          status: 'rejected' as const,
          friendlyError: 'A loja conferiu no painel do serviço antigo que esta nota não foi emitida. A venda pode ser emitida de novo.',
        };
        tx.update(ref, { ...outcome, updatedAt: FieldValue.serverTimestamp() });
        return { ...current, ...outcome };
      });
      await this.syncOrderNoteStatus(storeId, document);
    } else {
      const accessKey = await this.checkLegacyKey(storeId, found.doc, input.accessKey);
      // O serviço recebeu a nota: ela deixou de ser uma pendência local, e a SEFAZ pode responder até que foi cancelada.
      if (found.doc.status === 'pending_contingency') await ref.update({ status: 'processing' });
      document = await this.refreshFromSefaz(
        storeId,
        {
          ref,
          doc: { ...found.doc, status: 'processing', accessKey, serie: accessKey.slice(22, 25), number: Number(accessKey.slice(25, 34)) },
        },
        correlationId,
      );
      if (document.status === 'processing') {
        throw new FiscalError(409, 'FISCAL_LEGACY_NOT_FOUND', 'A SEFAZ não encontrou uma nota com esta chave. Confira a chave no painel do serviço antigo.');
      }
    }
    await this.writeAudit(storeId, input.actorUid, {
      action: 'fiscal.document.legacy_settled',
      entityType: 'fiscalDocument',
      entityId: ref.id,
      summary: input.isNotIssued
        ? 'Nota do serviço antigo sem resposta: a loja informou que ela não foi emitida.'
        : `Nota do serviço antigo encerrada pela chave ${document.accessKey}: ${document.status}.`,
    });
    return { ...document, customerDocument: document.customerDocument ? maskDocument(document.customerDocument) : '' };
  }

  /** A chave digitada precisa ser desta loja, do mesmo modelo e de uma nota que ainda não está no sistema. */
  private async checkLegacyKey(storeId: string, doc: FiscalDocument, typed: string): Promise<string> {
    const key = normalizeNfeAccessKey(typed);
    if (!isValidNfeAccessKey(key, { strictDv: true })) {
      throw new FiscalError(422, 'FISCAL_ACCESS_KEY_INVALID', 'Chave de acesso inválida. Copie os 44 números do painel do serviço antigo.');
    }
    const ctx = await this.loadStoreFiscalContext(storeId);
    if (key.slice(6, 20) !== ctx.issuer.cnpj) {
      throw new FiscalError(422, 'FISCAL_ACCESS_KEY_OTHER_COMPANY', 'Esta chave é de uma nota emitida por outro CNPJ.');
    }
    if (key.slice(20, 22) !== doc.model) {
      throw new FiscalError(422, 'FISCAL_ACCESS_KEY_OTHER_MODEL', `Esta chave é de uma ${doc.model === '65' ? 'NF-e, e a nota pendente é uma NFC-e' : 'NFC-e, e a nota pendente é uma NF-e'}.`);
    }
    if (documentEnvironmentLabel(ctx.environment, false) !== doc.environment) {
      const label = doc.environment === 'production' ? 'produção' : 'homologação';
      throw new FiscalError(409, 'FISCAL_ENVIRONMENT_MISMATCH', `Esta nota é de ${label}. Troque o ambiente da loja para ${label} e confira de novo.`);
    }
    // A SEFAZ não diz de qual venda é a nota. O que dá para conferir aqui é a data: a nota não sai antes da venda.
    // Um dia de folga: na virada do mês, o fuso da loja pode dar outra data.
    const sentAt = Date.parse(doc.issuedAt) - 24 * 60 * 60_000;
    const saleMonth = Number.isFinite(sentAt) ? getCalendarDateSaoPaulo(new Date(sentAt)).slice(0, 7) : '';
    const noteMonth = `20${key.slice(2, 4)}-${key.slice(4, 6)}`;
    if (noteMonth < saleMonth) {
      const show = (month: string) => month.split('-').reverse().join('/');
      throw new FiscalError(422, 'FISCAL_ACCESS_KEY_OTHER_SALE', `Esta chave é de uma nota de ${show(noteMonth)}, e a venda é de ${show(saleMonth)}. Procure a nota desta venda no painel.`);
    }
    await this.assertKeyIsFree(null, storeId, doc.id, key);
    return key;
  }

  /** Uma chave é de uma nota só. */
  private async assertKeyIsFree(tx: FirebaseFirestore.Transaction | null, storeId: string, docId: string, accessKey: string): Promise<void> {
    const query = adminDb.collection(`stores/${storeId}/fiscalDocuments`).where('accessKey', '==', accessKey).limit(2);
    const { docs } = await (tx ? tx.get(query) : query.get());
    if (docs.some((other) => other.id !== docId)) {
      throw new FiscalError(409, 'FISCAL_ACCESS_KEY_IN_USE', 'Esta chave já é de outra nota da loja.');
    }
  }

  /** Pergunta à SEFAZ, pela chave, qual é a situação da nota. Serve também para as notas do serviço antigo. */
  private async refreshFromSefaz(
    storeId: string,
    found: { ref: FirebaseFirestore.DocumentReference; doc: FiscalDocument },
    correlationId: string,
  ): Promise<FiscalDocument> {
    const { ref, doc } = found;
    if (!isValidNfeAccessKey(doc.accessKey) || doc.status === 'inutilized') return doc;
    const ctx = await this.loadStoreFiscalContext(storeId);
    if (ctx.isDemo || documentEnvironmentLabel(ctx.environment, false) !== doc.environment) return doc;

    const lockRef = doc.emissionLockId ? adminDb.doc(`stores/${storeId}/fiscalEmissionLocks/${doc.emissionLockId}`) : null;
    const lock = lockRef ? ((await lockRef.get()).data() as StoredEmissionLock | undefined) : undefined;
    const note = lock?.sentNotes?.find((n) => n.accessKey === doc.accessKey);
    const signedXml = note?.signedXml || (doc.xmlContent?.includes('<protNFe') ? undefined : doc.xmlContent || undefined);
    const remote = await ctx.gateway.query(doc.accessKey, signedXml);
    // A nota dada como não recebida que aparece autorizada vale: quem responde pela chave é a própria SEFAZ.
    const canChange = (status: string) =>
      canTransitionFiscalStatus(status, remote?.status, { allowRetryFromRejected: remote?.status === 'authorized' });
    if (!remote || !canChange(doc.status)) return doc;

    const settled: FiscalDocument = {
      ...doc,
      status: remote.status,
      // O protocolo de autorização não é trocado pelo do cancelamento.
      protocol: (remote.status === 'canceled' && doc.protocol) || remote.protocol || doc.protocol,
      sefazCode: remote.sefazCode || doc.sefazCode,
      sefazMessage: remote.sefazMessage || doc.sefazMessage,
      xmlContent: remote.xmlContent || doc.xmlContent,
    };
    if (remote.status === 'rejected') settled.friendlyError = mapSefazRejection(remote.sefazCode, remote.sefazMessage);
    else delete settled.friendlyError;
    const { id, ...stored } = settled;
    // Outra resposta pode ter chegado durante a consulta: pedido, fila e tela seguem o que ficou gravado.
    const saved = await adminDb.runTransaction(async (tx) => {
      const current = (await tx.get(ref)).data() as FiscalDocument | undefined;
      if (!current) return null;
      if (!canChange(current.status)) return { ...current, id };
      // Chave informada agora pela loja: outra venda pode ter recebido a mesma durante a consulta.
      if (current.accessKey !== doc.accessKey) await this.assertKeyIsFree(tx, storeId, id, doc.accessKey);
      tx.set(
        ref,
        {
          ...stripUndefined(stored),
          ...(settled.friendlyError ? {} : { friendlyError: FieldValue.delete() }),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      if (lockRef && lock?.state !== 'completed') {
        tx.set(lockRef, { state: 'completed', status: settled.status, sentNotes: [], updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      }
      return settled;
    });
    if (!saved) return doc;
    // F09: contabiliza cota atomicamente quando um documento em processamento transita para autorizado
    if (doc.status !== 'authorized' && saved.status === 'authorized') {
      await this.countInQuota(doc.organizationId || String(ctx.storeData.organizationId || `org_${storeId}`), saved);
    }
    await this.syncOrderNoteStatus(storeId, saved);
    await closeJobOf(adminDb, { ...doc, storeId }, saved);
    logStructured('info', 'fiscal.document.refreshed', correlationId, { storeId, docId: id, status: saved.status });
    return saved;
  }

  async downloadXml(storeId: string, idOrKey: string): Promise<FiscalBinaryPayload> {
    const doc = (await this.findDocumentRef(storeId, idOrKey))?.doc;
    if (!doc || !['authorized', 'canceled'].includes(doc.status)) {
      throw new FiscalError(404, 'FISCAL_XML_UNAVAILABLE', 'XML autorizado disponível apenas para documentos fiscais autorizados ou cancelados.');
    }
    if (!doc.xmlContent) {
      throw new FiscalError(
        404,
        'FISCAL_XML_UNAVAILABLE',
        doc.provider === 'sefaz'
          ? 'O XML desta nota não está gravado no sistema.'
          : 'Esta nota foi emitida pelo serviço antigo e o XML não foi gravado aqui. Baixe-o no painel daquele serviço.',
      );
    }
    return {
      contentType: 'application/xml; charset=utf-8',
      filename: `${doc.accessKey || doc.id}.xml`,
      buffer: Buffer.from(doc.xmlContent, 'utf8'),
    };
  }

  async downloadPdf(storeId: string, idOrKey: string): Promise<FiscalBinaryPayload> {
    const doc = (await this.findDocumentRef(storeId, idOrKey))?.doc;
    // A NFC-e emitida sem conexão é entregue ao cliente antes da autorização.
    const isPrintable = doc && (['authorized', 'canceled'].includes(doc.status) || doc.contingency === 9);
    if (!isPrintable) throw new FiscalError(404, 'FISCAL_PDF_UNAVAILABLE', 'O DANFE só existe para notas autorizadas ou canceladas.');
    if (!doc.xmlContent?.includes('<infNFe')) {
      throw new FiscalError(
        404,
        'FISCAL_PDF_UNAVAILABLE',
        'O XML desta nota não está gravado no sistema, e o DANFE é feito a partir dele. Consulte a nota no portal da SEFAZ pela chave de acesso.',
      );
    }
    return {
      contentType: 'application/pdf',
      filename: `danfe_${doc.accessKey || doc.id}.pdf`,
      buffer: await renderDanfe(doc.xmlContent, doc.status === 'canceled'),
    };
  }

  private async requireAuthorizedDocument(storeId: string, idOrKey: string, purpose: string) {
    const found = await this.findDocumentRef(storeId, idOrKey);
    if (!found) throw new FiscalError(404, 'FISCAL_DOCUMENT_NOT_FOUND', 'Documento fiscal não encontrado.');
    const ctx = await this.loadStoreFiscalContext(storeId);
    if (found.doc.environment !== documentEnvironmentLabel(ctx.environment, ctx.isDemo)) {
      throw new FiscalError(
        409,
        'FISCAL_ENVIRONMENT_MISMATCH',
        `Esta nota é de ${found.doc.environment === 'production' ? 'produção' : 'teste'}, e a loja está no outro ambiente. ${purpose} só é possível no ambiente da nota.`,
      );
    }
    return { ...found, ctx };
  }

  async cancelDocument(input: {
    storeId: string;
    idOrKey: string;
    reason: string;
    actorUid: string;
    correlationId: string;
  }) {
    const reason = input.reason.trim();
    if (reason.length < 15) {
      throw new FiscalError(400, 'FISCAL_CANCEL_REASON_TOO_SHORT', 'A justificativa de cancelamento SEFAZ exige no mínimo 15 caracteres.');
    }
    if (reason.length > 255) {
      throw new FiscalError(400, 'FISCAL_CANCEL_REASON_TOO_LONG', 'A justificativa de cancelamento aceita no máximo 255 caracteres.');
    }
    const { ref, doc, ctx } = await this.requireAuthorizedDocument(input.storeId, input.idOrKey, 'O cancelamento');
    if (doc.status === 'canceled') {
      throw new FiscalError(400, 'FISCAL_ALREADY_CANCELED', 'Este documento fiscal já se encontra cancelado.');
    }
    if (doc.status !== 'authorized') {
      throw new FiscalError(
        400,
        'FISCAL_INVALID_STATE_FOR_CANCEL',
        `Somente documentos fiscais autorizados podem ser cancelados na SEFAZ (status atual: ${doc.status}).`,
      );
    }

    let result: FiscalEventResult;
    try {
      const protocol = doc.protocol || (await ctx.gateway.query(doc.accessKey))?.protocol || '';
      result = await ctx.gateway.cancel({ accessKey: doc.accessKey, protocol }, reason);
    } catch (err) {
      if (err instanceof SefazRejection) {
        await ref.set(
          { lastCancellationError: err.message, lastCancellationCode: err.sefazCode || '', updatedAt: FieldValue.serverTimestamp() },
          { merge: true },
        );
        logStructured('warn', 'fiscal.document.cancel_rejected', input.correlationId, {
          storeId: input.storeId,
          docId: doc.id,
          sefazCode: err.sefazCode,
        });
        throw new FiscalError(422, 'FISCAL_CANCEL_REJECTED', err.message, { sefazCode: err.sefazCode, sefazMessage: err.sefazMessage });
      }
      throw err;
    }

    await ref.set(
      {
        status: 'canceled',
        cancellationReason: reason,
        cancellationProtocol: result.protocol,
        sefazCode: result.sefazCode,
        sefazMessage: result.message,
        ...(result.xml ? { cancellationXml: result.xml } : {}),
        lastCancellationError: FieldValue.delete(),
        lastCancellationCode: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    await this.writeAudit(input.storeId, input.actorUid, {
      action: 'fiscal.cancel',
      entityType: 'fiscalDocument',
      entityId: doc.id,
      summary: `Nota #${doc.number} cancelada na SEFAZ. Motivo: ${reason}`,
    });
    await this.syncOrderNoteStatus(input.storeId, { ...doc, status: 'canceled' });
    await cancelJobRef(adminDb, input.storeId, doc.orderOrSaleId).delete();
    logStructured('info', 'fiscal.document.canceled', input.correlationId, { storeId: input.storeId, docId: doc.id });
    return {
      docId: doc.id,
      approved: true,
      status: 'canceled' as const,
      protocol: result.protocol,
      sefazCode: result.sefazCode,
      message: `Nota #${doc.number} cancelada na SEFAZ.`,
    };
  }

  async sendCorrectionLetter(input: {
    storeId: string;
    idOrKey: string;
    text: string;
    actorUid: string;
    correlationId: string;
  }) {
    await assertStoreEntitlement(input.storeId, 'fiscal');
    const text = input.text.trim();
    if (text.length < 15) {
      throw new FiscalError(400, 'FISCAL_CCE_TOO_SHORT', 'O texto da Carta de Correção (CC-e) exige no mínimo 15 caracteres.');
    }
    if (text.length > 1000) {
      throw new FiscalError(400, 'FISCAL_CCE_TOO_LONG', 'O texto da Carta de Correção (CC-e) aceita no máximo 1000 caracteres.');
    }
    const { ref, doc, ctx } = await this.requireAuthorizedDocument(input.storeId, input.idOrKey, 'A carta de correção');
    if (doc.model !== '55') {
      throw new FiscalError(400, 'FISCAL_CCE_ONLY_NFE', 'Carta de Correção (CC-e) só é permitida pela SEFAZ para NF-e (Modelo 55).');
    }
    if (doc.status !== 'authorized') {
      throw new FiscalError(400, 'FISCAL_CCE_NOT_AUTHORIZED', 'Carta de Correção (CC-e) só pode ser emitida para NF-e autorizada.');
    }

    // A sequência é reservada antes do envio: se a resposta se perder, a repetição usa a mesma e não cria outra carta.
    const { seq, isRetry } = await adminDb.runTransaction(async (tx) => {
      const current = (await tx.get(ref)).data() as FiscalDocument;
      const waiting = current.pendingCorrections || [];
      const same = waiting.find((c) => c.text === text);
      if (same) return { seq: same.seq, isRetry: true };
      // Uma carta sem resposta pode ter sido registrada: a sequência dela não é usada de novo.
      const next = Math.max(0, ...[...(current.cceHistory || []), ...waiting].map((c) => c.seq)) + 1;
      if (next > 20) throw new FiscalError(409, 'FISCAL_CCE_LIMIT', 'A SEFAZ aceita no máximo 20 cartas de correção por nota.');
      tx.set(ref, { pendingCorrections: FieldValue.arrayUnion({ seq: next, text }) }, { merge: true });
      return { seq: next, isRetry: false };
    });
    const answered = { pendingCorrections: FieldValue.arrayRemove({ seq, text }) };
    let result: FiscalEventResult;
    try {
      result = await ctx.gateway.correct(doc.accessKey, text, seq);
    } catch (err) {
      if (!(err instanceof SefazRejection)) throw err;
      if (!isRetry || err.sefazCode !== '573') {
        await ref.set(answered, { merge: true });
        throw new FiscalError(422, 'FISCAL_CCE_REJECTED', err.message, { sefazCode: err.sefazCode, sefazMessage: err.sefazMessage });
      }
      result = { protocol: '', sefazCode: '573', message: 'Carta já registrada na SEFAZ.', xml: '' };
    }
    await ref.set(
      {
        cceHistory: FieldValue.arrayUnion({
          seq,
          text,
          protocol: result.protocol,
          createdAt: new Date().toISOString(),
          ...(result.xml ? { xml: result.xml } : {}),
        }),
        ...answered,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    await this.writeAudit(input.storeId, input.actorUid, {
      action: 'fiscal.cce',
      entityType: 'fiscalDocument',
      entityId: doc.id,
      summary: `Carta de Correção #${seq} da NF-e #${doc.number}: ${text}`,
    });
    return { docId: doc.id, seq, protocol: result.protocol, message: `Carta de Correção #${seq} registrada na SEFAZ.` };
  }

  async inutilizeRange(input: {
    storeId: string;
    organizationId: string;
    model: '55' | '65';
    serie: string;
    startNumber: number;
    endNumber: number;
    reason: string;
    actorUid: string;
    correlationId: string;
  }) {
    await assertStoreEntitlement(input.storeId, 'fiscal');
    const reason = input.reason.trim();
    if (reason.length < 15) {
      const err = new Error('Justificativa de inutilização exige no mínimo 15 caracteres.');
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }
    if (reason.length > 255) {
      throw new FiscalError(400, 'FISCAL_INUTILIZE_REASON_TOO_LONG', 'A justificativa de inutilização aceita no máximo 255 caracteres.');
    }
    if (
      !Number.isInteger(input.startNumber) ||
      !Number.isInteger(input.endNumber) ||
      input.startNumber < 1 ||
      input.endNumber < input.startNumber
    ) {
      const err = new Error('Faixa numérica inválida para inutilização.');
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const ctx = await this.loadStoreFiscalContext(input.storeId);
    const serieKey = normalizeSerieKey(input.serie);

    // F13: verifica sobreposição com faixas já inutilizadas ou documentos emitidos na mesma série/modelo
    const existingRanges = Array.isArray(ctx.settings.inutilizedRanges) ? ctx.settings.inutilizedRanges : [];
    const overlappingRange = existingRanges.find(
      (r) =>
        r.model === input.model &&
        normalizeSerieKey(r.serie) === serieKey &&
        sameEnvironment(r, ctx.environment) &&
        rangesOverlap(r.startNumber, r.endNumber, input.startNumber, input.endNumber),
    );
    if (overlappingRange) {
      const err = new Error(
        `A faixa ${input.startNumber}–${input.endNumber} sobrepõe uma faixa já inutilizada (${overlappingRange.startNumber}–${overlappingRange.endNumber}).`,
      );
      (err as Error & { statusCode?: number; code?: string }).statusCode = 409;
      (err as Error & { code?: string }).code = 'FISCAL_NUMBER_RANGE_OVERLAP';
      throw err;
    }

    const environmentLabel = documentEnvironmentLabel(ctx.environment, ctx.isDemo);
    const existingDocsSnap = await adminDb
      .collection(`stores/${input.storeId}/fiscalDocuments`)
      .where('model', '==', input.model)
      .get();
    const conflictingDoc = existingDocsSnap.docs
      .map((d) => d.data() as FiscalDocument)
      .find(
        (d) =>
          normalizeSerieKey(d.serie) === serieKey &&
          d.environment === environmentLabel &&
          d.status !== 'rejected' &&
          d.number >= input.startNumber &&
          d.number <= input.endNumber,
      );
    if (conflictingDoc) {
      const err = new Error(
        `Não é possível inutilizar a faixa ${input.startNumber}–${input.endNumber}: o número #${conflictingDoc.number} já possui documento (${conflictingDoc.status}).`,
      );
      (err as Error & { statusCode?: number; code?: string }).statusCode = 409;
      (err as Error & { code?: string }).code = 'FISCAL_NUMBER_RANGE_OVERLAP';
      throw err;
    }

    const reserved = await this.findReservedNumber(input.storeId, ctx, input);
    if (reserved) {
      throw new FiscalError(
        409,
        'FISCAL_NUMBER_RANGE_OVERLAP',
        `O número ${reserved} está reservado para uma venda com nota pendente. Conclua essa nota antes de inutilizar a faixa.`,
      );
    }

    const res = await ctx.gateway.inutilize({
      model: input.model,
      serie: input.serie,
      startNumber: input.startNumber,
      endNumber: input.endNumber,
      reason,
    });

    const docId = `inut_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const nowIso = new Date().toISOString();
    const newRange: StoredInutilizedRange = {
      model: input.model,
      serie: input.serie,
      startNumber: input.startNumber,
      endNumber: input.endNumber,
      protocol: res.protocol,
      reason,
      createdAt: nowIso,
      environment: ctx.environment,
    };

    // F13: grava a faixa inutilizada e avança nfceNextNumber/nfeNextNumber de forma transacional
    await adminDb.runTransaction(async (tx) => {
      const settingsRef = adminDb.doc(`stores/${input.storeId}/settings/fiscal`);
      const settingsSnap = await tx.get(settingsRef);
      const settingsData = (settingsSnap.exists ? (settingsSnap.data() as StoredFiscalSettings) : {}) || {};
      const currentRanges = Array.isArray(settingsData.inutilizedRanges) ? [...settingsData.inutilizedRanges] : [];
      const concurrentOverlap = currentRanges.find(
        (r) =>
          r.model === input.model &&
          normalizeSerieKey(r.serie) === serieKey &&
          sameEnvironment(r, ctx.environment) &&
          rangesOverlap(r.startNumber, r.endNumber, input.startNumber, input.endNumber),
      );
      if (concurrentOverlap) {
        const err = new Error('Faixa numérica já inutilizada por outra operação concorrente.');
        (err as Error & { statusCode?: number; code?: string }).statusCode = 409;
        (err as Error & { code?: string }).code = 'FISCAL_NUMBER_RANGE_OVERLAP';
        throw err;
      }
      currentRanges.push(newRange);

      const numberField = input.model === '65' ? 'nfceNextNumber' : 'nfeNextNumber';
      const activeSerie =
        input.model === '65'
          ? settingsData.nfceSerie || String(ctx.storeData.nfceSerie || '001')
          : settingsData.nfeSerie || String(ctx.storeData.nfeSerie || '001');
      const currentNext = Math.max(1, Number(settingsData[numberField] || 1));
      const updatedNext =
        normalizeSerieKey(activeSerie) === serieKey
          ? nextAvailableFiscalNumber(currentNext, input.model, activeSerie, currentRanges, ctx.environment)
          : currentNext;

      tx.set(
        settingsRef,
        stripUndefined({
          inutilizedRanges: currentRanges,
          [numberField]: updatedNext,
          updatedByUid: input.actorUid,
          updatedAt: FieldValue.serverTimestamp(),
        }),
        { merge: true },
      );
      tx.set(
        adminDb.doc(`stores/${input.storeId}`),
        stripUndefined({
          [numberField]: updatedNext,
          updatedAt: FieldValue.serverTimestamp(),
        }),
        { merge: true },
      );

      tx.set(
        adminDb.doc(`stores/${input.storeId}/fiscalDocuments/${docId}`),
        stripUndefined({
          id: docId,
          organizationId: input.organizationId,
          storeId: input.storeId,
          model: input.model,
          serie: input.serie,
          number: input.startNumber,
          accessKey: `INUT-${input.model}-${input.serie}-${input.startNumber}-${input.endNumber}`,
          protocol: res.protocol,
          status: 'inutilized',
          environment: environmentLabel,
          provider: 'sefaz',
          externalId: docId,
          externalRef: docId,
          orderOrSaleId: `inutilizacao_${input.startNumber}_${input.endNumber}`,
          customerName: 'INUTILIZAÇÃO DE NUMERAÇÃO',
          customerDocument: '',
          totalBrl: 0,
          xmlContent: res.xml,
          danfeSummary: `Faixa ${input.startNumber}–${input.endNumber} inutilizada · ${reason}`,
          cancellationReason: reason,
          sefazCode: res.sefazCode || '102',
          issuedAt: nowIso,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        }),
      );
    });

    await this.writeAudit(input.storeId, input.actorUid, {
      action: 'fiscal.inutilize',
      entityType: 'fiscalDocument',
      entityId: docId,
      summary: `Faixa ${input.startNumber}–${input.endNumber} (modelo ${input.model}, série ${input.serie}) inutilizada. Motivo: ${reason}`,
    });
    return { docId, protocol: res.protocol, sefazCode: res.sefazCode, message: res.message };
  }

  /** Número da faixa preso a uma venda cuja nota ainda não terminou. */
  private async findReservedNumber(
    storeId: string,
    ctx: FiscalContext,
    range: { model: '55' | '65'; serie: string; startNumber: number; endNumber: number },
  ): Promise<number | null> {
    const open = await adminDb
      .collection(`stores/${storeId}/fiscalEmissionLocks`)
      .where('state', 'in', ['in_flight', 'failed_recoverable'])
      .get();
    const lock = open.docs
      .map((d) => d.data() as StoredEmissionLock)
      .find(
        (l) =>
          l.model === range.model &&
          (l.environment || ctx.environment) === ctx.environment &&
          normalizeSerieKey(l.serie) === normalizeSerieKey(range.serie) &&
          l.allocatedNumber >= range.startNumber &&
          l.allocatedNumber <= range.endNumber,
      );
    return lock?.allocatedNumber ?? null;
  }

  /**
   * Notas emitidas contra o CNPJ da loja, direto do Ambiente Nacional. A SEFAZ bloqueia quem pergunta de novo em
   * menos de uma hora sem haver novidade; dentro desse prazo, vale o que já está guardado.
   */
  async searchInboundDfe(storeId: string, correlationId: string) {
    await assertStoreEntitlement(storeId, 'fiscal');
    const ctx = await this.loadStoreFiscalContext(storeId);
    const { nextSearchAtMs } = await this.captureInbound(ctx, correlationId);
    return {
      nextSearchAt: nextSearchAtMs ? new Date(nextSearchAtMs).toISOString() : '',
      documents: await this.listStoredInbound(ctx),
    };
  }

  /** Busca o que houver de novo, dá a ciência ou avisa a loja, e marca a próxima busca. */
  private async captureInbound(ctx: FiscalContext, correlationId: string): Promise<{ nextSearchAtMs: number; startDate: string }> {
    const { queue, canSearch, waitUntilMs } = await openInboundQueue(ctx);
    const { arrived, nextSearchAtMs } = canSearch
      ? await this.readInboundQueue(ctx, queue, correlationId)
      : { arrived: [], nextSearchAtMs: waitUntilMs };

    let hasMoreToAcknowledge = false;
    if (isInboundAutomatic(ctx)) hasMoreToAcknowledge = await this.acknowledgeInbound(ctx, correlationId);
    else {
      const awaiting = new Set((arrived.length > 0 ? await listAwaitingAcknowledgement(ctx) : []).map((n) => n.id));
      announceInbound(ctx, 'awaiting', arrived.filter((n) => awaiting.has(n.id)), correlationId);
    }
    if (canSearch) await remindUnanswered(ctx, correlationId);
    const soonest = Date.now() + 60_000;
    if (!ctx.isDemo) await scheduleCapture(ctx.storeId, hasMoreToAcknowledge ? soonest : Math.max(nextSearchAtMs, soonest));
    return { nextSearchAtMs, startDate: queue.inboundStartDate };
  }

  /** Lê a fila da SEFAZ página a página. O que já foi gravado fica, mesmo que a página seguinte falhe. */
  private async readInboundQueue(ctx: FiscalContext, queue: InboundQueue, correlationId: string) {
    const arrived = new Map<string, InboundDfeDocument>();
    const store = async (page: InboundPage) => (await this.storeInboundPage(ctx, page)).forEach((doc) => arrived.set(doc.id, doc));
    let cursor = queue.lastInboundNsu;
    let missed = queue.inboundMissed;
    let nextSearchAtMs = 0;
    let isBlocked = false;
    let hasPage = false;
    try {
      for (let count = 0; count < MAX_INBOUND_PAGES; count += 1) {
        const page = await ctx.gateway.searchInbound(cursor);
        await store(page);
        const patch: Partial<InboundQueue> = { lastInboundNsu: page.lastNsu, inboundNextAllowedAtMs: page.nextAllowedAtMs, inboundBlockedNsu: '' };
        isBlocked = page.blockedNsu !== '';
        if (isBlocked) {
          patch.inboundBlockedNsu = cursor;
          // Outro sistema (o do contador, por exemplo) consultou o mesmo CNPJ e foi mais longe. Se nem depois de uma
          // hora a SEFAZ aceita a posição da loja, segue da dela e busca o trecho que ficou para trás nota a nota.
          if (queue.inboundBlockedNsu === cursor && BigInt(page.blockedNsu) > BigInt(cursor)) {
            missed = { from: missed?.from ?? String(BigInt(cursor) + 1n), to: page.blockedNsu };
            Object.assign(patch, { lastInboundNsu: page.blockedNsu, inboundBlockedNsu: '', inboundMissed: missed });
          }
        }
        await saveInboundQueue(ctx, patch, page.hasMore);
        logStructured(isBlocked ? 'warn' : 'info', 'fiscal.inbound.searched', correlationId, {
          storeId: ctx.storeId,
          received: page.documents.length,
          canceled: page.canceledKeys.length,
          lastNsu: page.lastNsu,
          isBlocked,
        });
        hasPage = true;
        cursor = page.lastNsu;
        nextSearchAtMs = page.nextAllowedAtMs;
        if (!page.hasMore) break;
      }
      for (let count = 0; missed && !isBlocked && nextSearchAtMs > 0 && count < MAX_MISSED_PER_SEARCH; count += 1) {
        const page = await ctx.gateway.fetchInbound(missed.from);
        if (page.blockedNsu) break;
        await store(page);
        const next = BigInt(missed.from) + 1n;
        missed = next > BigInt(missed.to) ? null : { ...missed, from: String(next) };
        await saveInboundQueue(ctx, { inboundMissed: missed }, false);
      }
    } catch (err) {
      // Sem resposta ou sem conseguir gravar, a SEFAZ pode ter contado a consulta: repetir em seguida viraria bloqueio.
      const mayHaveCounted = err instanceof GovConnectionError ? err.sent : !(err instanceof FiscalError);
      if (nextSearchAtMs === 0) {
        nextSearchAtMs = Date.now() + INBOUND_RETRY_MS;
        await saveInboundQueue(ctx, mayHaveCounted ? { inboundNextAllowedAtMs: nextSearchAtMs } : {}, false);
      }
      if (!hasPage) throw err;
      logStructured('warn', 'fiscal.inbound.search_interrupted', correlationId, {
        storeId: ctx.storeId,
        message: err instanceof Error ? err.message : 'erro',
      });
    }
    return { arrived: [...arrived.values()], nextSearchAtMs };
  }

  /** Grava as notas recebidas e devolve as que a loja ainda não tinha. */
  private async storeInboundPage(ctx: FiscalContext, page: InboundPage): Promise<InboundDfeDocument[]> {
    const collection = adminDb.collection(`stores/${ctx.storeId}/fiscalInbound`);
    // As primeiras versões usavam só o fim da chave no endereço, e duas notas podiam cair no mesmo.
    const locate = async ({ id, accessKey }: InboundDfeDocument) => {
      const old = await collection.doc(`dfe_${accessKey.slice(-12)}`).get();
      return old.data()?.accessKey === accessKey ? old : collection.doc(id).get();
    };
    const known = await Promise.all(page.documents.map(locate));
    const batch = adminDb.batch();
    page.documents.forEach((doc, idx) => {
      const { importedToStock, xmlAvailable, acknowledgeBy, answerBy, ...received } = doc;
      const previous = (known[idx].data() || {}) as Partial<InboundDfeDocument>;
      const manifestStatus = previous.manifestStatus || doc.manifestStatus;
      const isOpen = !previous.canceledBySupplier;
      // F19 + Regra 5: remove quaisquer propriedades undefined (ex.: documento-resumo sem xmlContent)
      batch.set(
        known[idx].ref,
        stripUndefined({
          ...received,
          id: known[idx].id,
          // O que a loja já fez com a nota (importar, manifestar) não é desfeito por uma nova consulta, nem se
          // acontecer durante ela: o que já está gravado não é reescrito.
          importedToStock: previous.importedToStock === undefined ? importedToStock : undefined,
          manifestStatus: previous.manifestStatus ? undefined : manifestStatus,
          acknowledgeBy: isOpen && manifestStatus === 'pendente' && !previous.acknowledgeProblem ? acknowledgeBy : undefined,
          answerBy: isOpen && ['pendente', 'ciencia'].includes(manifestStatus) ? answerBy : undefined,
          xmlAvailable: Boolean(xmlAvailable || previous.xmlContent),
          stockQueued: xmlAvailable && !previous.importedToStock && previous.stockQueued === undefined ? true : undefined,
          captureScope: captureScope(ctx),
          updatedAt: FieldValue.serverTimestamp(),
        }),
        { merge: true },
      );
    });
    await batch.commit();
    for (const accessKey of page.canceledKeys) {
      const match = await collection.where('accessKey', '==', accessKey).limit(1).get();
      if (!match.empty) await match.docs[0].ref.update({ canceledBySupplier: true, ...NO_DEADLINES, updatedAt: FieldValue.serverTimestamp() });
    }
    // O resumo e o XML da mesma nota podem vir juntos.
    return [...new Map(page.documents.filter((_, i) => !known[i].exists).map((doc) => [doc.id, doc])).values()];
  }

  /**
   * As mais recentes e todas as que pedem algo da loja, mesmo antigas. Fora as que chegaram em outro ambiente ou para
   * outro CNPJ.
   */
  private async listStoredInbound(ctx: FiscalContext): Promise<InboundDfeDocument[]> {
    const [recent, open] = await Promise.all([
      adminDb.collection(`stores/${ctx.storeId}/fiscalInbound`).orderBy('issuedAt', 'desc').limit(150).get(),
      listOpenInbound(ctx),
    ]);
    const notes = recent.docs
      .map((d) => ({ ...(d.data() as Omit<InboundDfeDocument, 'id'>), id: d.id }))
      .filter((n) => !n.captureScope || n.captureScope === captureScope(ctx))
      .slice(0, 50);
    const listed = new Set(notes.map((n) => n.id));
    return [...notes, ...open.filter((n) => !listed.has(n.id))].sort((a, b) => b.issuedAt.localeCompare(a.issuedAt));
  }

  /** A nota pedida ou, sem pedido, as recentes e todas cujo XML chegou e ainda não foi tratado. */
  private async listStockCandidates(ctx: FiscalContext, accessKey: string): Promise<InboundDfeDocument[]> {
    const collection = adminDb.collection(`stores/${ctx.storeId}/fiscalInbound`);
    const snap = await (accessKey ? collection.where('accessKey', '==', accessKey).limit(1) : collection.where('stockQueued', '==', true).limit(100)).get();
    const found = snap.docs
      .map((d) => ({ ...(d.data() as Omit<InboundDfeDocument, 'id'>), id: d.id }))
      .filter((n) => !n.captureScope || n.captureScope === captureScope(ctx));
    if (accessKey) return found;
    return [...new Map([...(await this.listStoredInbound(ctx)), ...found].map((n) => [n.id, n])).values()];
  }

  async manifestInboundDfe(input: {
    storeId: string;
    chave: string;
    eventType: ManifestEvent;
    justification?: string;
    actorUid: string;
    correlationId: string;
  }) {
    await assertStoreEntitlement(input.storeId, 'fiscal');
    const ctx = await this.loadStoreFiscalContext(input.storeId);
    // A loja pode ter sido suspensa, ou a rotina desligada, enquanto a SEFAZ respondia à busca.
    if (ctx.isSuspended) throw new FiscalError(403, 'FISCAL_STORE_SUSPENDED', 'A loja está suspensa. A resposta à nota volta a sair quando ela for reativada.');
    if (input.actorUid === 'system' && !isInboundAutomatic(ctx)) {
      throw new FiscalError(409, 'FISCAL_CONSENT_REQUIRED', 'A ciência automática está desligada nesta loja.');
    }
    const justification = String(input.justification || '').trim();
    if (input.eventType === 'nao_realizada' && (justification.length < 15 || justification.length > 255)) {
      throw new FiscalError(
        400,
        'FISCAL_MANIFEST_JUSTIFICATION_REQUIRED',
        'Operação não realizada exige justificativa de 15 a 255 caracteres.',
      );
    }
    const normalizedChave = normalizeNfeAccessKey(input.chave) || input.chave;
    const snap = await adminDb
      .collection(`stores/${input.storeId}/fiscalInbound`)
      .where('accessKey', '==', normalizedChave)
      .limit(1)
      .get();
    const note = snap.docs[0]?.data() as InboundDfeDocument | undefined;
    if (note?.captureScope && note.captureScope !== captureScope(ctx)) {
      throw new FiscalError(409, 'FISCAL_ENVIRONMENT_MISMATCH', 'Esta nota chegou em outro ambiente ou para outro CNPJ. Volte a loja para ele antes de manifestar.');
    }
    const ref = snap.docs[0]?.ref;
    const isAcknowledge = input.eventType === 'ciencia';
    // Hub, janela e relógio podem agir juntos: só um envia cada resposta. A ciência em andamento não segura a recusa.
    const holdField = isAcknowledge ? 'acknowledgingUntilMs' : 'answeringUntilMs';
    if (ref) {
      const answered = await adminDb.runTransaction(async (tx) => {
        const fresh = (await tx.get(ref)).data() as InboundDfeDocument;
        // Ciência depois de outra resposta não acrescenta nada e apagaria a que vale.
        if (isAcknowledge && fresh.manifestStatus !== 'pendente') return fresh.manifestStatus;
        if (Number(fresh[holdField] || 0) > Date.now()) {
          throw new FiscalError(409, 'FISCAL_MANIFEST_IN_PROGRESS', 'A resposta desta nota já está sendo registrada. Aguarde alguns segundos.');
        }
        tx.update(ref, { [holdField]: Date.now() + MANIFEST_HOLD_MS });
        return null;
      });
      if (answered) return { status: answered, protocol: '', message: 'Esta nota já tinha resposta registrada.', isNew: false };
    }
    const release = { [holdField]: FieldValue.delete() };
    let res;
    try {
      res = await ctx.gateway.manifest(normalizedChave, input.eventType, justification || undefined);
      // A SEFAZ guarda uma resposta de cada tipo: repetir a antiga não desfaz a atual.
      if (res.sefazCode === '573' && note && !isAcknowledge && !['pendente', 'ciencia', input.eventType].includes(note.manifestStatus)) {
        throw new FiscalError(409, 'FISCAL_MANIFEST_ALREADY_CHANGED', 'A SEFAZ já tinha recebido esta resposta antes da atual e não muda de novo por aqui. Fale com o seu contador.');
      }
    } catch (err) {
      const code = err instanceof SefazRejection ? err.sefazCode || '' : '';
      const isFinal = isAcknowledge && FINAL_ACKNOWLEDGE_CODES.has(code);
      await ref?.update({
        ...release,
        ...(isFinal
          ? {
              acknowledgeProblem: (err as Error).message.slice(0, 300),
              ...(code === '650' ? { canceledBySupplier: true } : {}),
              // Só o prazo da ciência acabou (596): a compra ainda pode ser confirmada ou recusada.
              ...(code === '596' ? { acknowledgeBy: FieldValue.delete() } : NO_DEADLINES),
              updatedAt: FieldValue.serverTimestamp(),
            }
          : {}),
      });
      throw err;
    }

    const kept = ref
      ? await adminDb.runTransaction(async (tx) => {
          const fresh = (await tx.get(ref)).data() as InboundDfeDocument;
          // A loja confirmou ou recusou enquanto a ciência era registrada: vale a resposta dela.
          if (isAcknowledge && fresh.manifestStatus !== 'pendente') {
            tx.update(ref, release);
            return fresh.manifestStatus;
          }
          tx.update(ref, {
            ...release,
            manifestStatus: input.eventType,
            manifestProtocol: res.protocol,
            manifestedByUid: input.actorUid,
            manifestedAt: new Date().toISOString(),
            noticePending: input.actorUid === 'system',
            ...(isAcknowledge ? { acknowledgeBy: FieldValue.delete() } : { ...NO_DEADLINES, stockReview: false }),
            updatedAt: FieldValue.serverTimestamp(),
          });
          return null;
        })
      : null;
    await this.writeAudit(input.storeId, input.actorUid, {
      action: 'fiscal.manifest',
      entityType: 'fiscalInbound',
      entityId: normalizedChave,
      summary: `Manifestação "${input.eventType}" registrada para a nota ${normalizedChave}.`,
    });
    return { status: kept ?? input.eventType, protocol: res.protocol, message: res.message, isNew: kept === null };
  }

  /**
   * Ciência automática, só com o aceite do lojista. Sem ela a SEFAZ entrega apenas o resumo da nota; o XML completo
   * chega na consulta seguinte. Devolve se ainda há notas para a próxima passagem.
   */
  private async acknowledgeInbound(ctx: FiscalContext, correlationId: string): Promise<boolean> {
    const { storeId } = ctx;
    const waiting = await listAwaitingAcknowledgement(ctx);
    const done: InboundDfeDocument[] = [];
    let isStopped = false;
    for (const note of waiting.slice(0, 20)) {
      try {
        const { isNew } = await this.manifestInboundDfe({ storeId, chave: note.accessKey, eventType: 'ciencia', actorUid: 'system', correlationId });
        if (isNew) done.push(note);
      } catch (err) {
        logStructured('warn', 'fiscal.inbound.acknowledge_failed', correlationId, {
          storeId,
          message: err instanceof Error ? err.message : 'erro',
        });
        // SEFAZ fora do ar, certificado vencido ou recusado, rotina desligada ou loja suspensa no meio: insistir nas outras daria no mesmo.
        isStopped =
          err instanceof GovConnectionError ||
          (err instanceof FiscalError && (/^28\d$/.test(err.sefazCode || '') || /^FISCAL_(CERTIFICATE|CONSENT|STORE_SUSPENDED)/.test(err.code)));
        if (isStopped) break;
      }
    }
    announceInbound(ctx, 'acknowledged', done, correlationId);
    // Sem nenhum avanço, repetir em seguida só cansaria a SEFAZ.
    return done.length > 0 && !isStopped && waiting.length > 20;
  }

  async updateTaxAreaRules(input: {
    storeId: string;
    taxAreaRules?: Partial<TaxAreaRule>[];
    actorUid: string;
    correlationId: string;
  }): Promise<SanitizedFiscalConfigDTO> {
    await assertStoreEntitlement(input.storeId, 'fiscal');
    const ctx = await this.loadStoreFiscalContext(input.storeId);
    const mergedRules = input.taxAreaRules
      ? mergeTaxAreaRules(input.taxAreaRules)
      : mergeTaxAreaRules(ctx.settings.taxAreaRules);

    await adminDb.doc(`stores/${input.storeId}/settings/fiscal`).set(
      stripUndefined({
        taxAreaRules: mergedRules,
        updatedByUid: input.actorUid,
        updatedAtIso: new Date().toISOString(),
        updatedAt: FieldValue.serverTimestamp(),
      }),
      { merge: true },
    );

    logStructured('info', 'fiscal.tax_areas.updated', input.correlationId, {
      storeId: input.storeId,
      rulesCount: mergedRules.length,
    });

    return this.getSanitizedConfig(input.storeId);
  }

  async downloadMonthlyXmlZip(
    storeId: string,
    targetMonth: string,
    correlationId: string,
  ): Promise<FiscalBinaryPayload & { count: number; targetMonth: string }> {
    let availability;
    try {
      availability = getMonthlyXmlAvailability(targetMonth);
    } catch (err) {
      const e = new Error(err instanceof Error ? err.message : 'Competência inválida.');
      (e as Error & { statusCode?: number }).statusCode = 400;
      throw e;
    }

    if (!availability.isAvailable) {
      const err = new Error(availability.reason);
      (err as Error & { statusCode?: number; code?: string }).statusCode = 403;
      (err as Error & { statusCode?: number; code?: string }).code = 'MONTHLY_XML_LOCKED';
      throw err;
    }

    const ctx = await this.loadStoreFiscalContext(storeId);

    // F23: paginação completa sem truncar em 500 documentos
    const PAGE_SIZE = 300;
    const allMonthDocs: FiscalDocument[] = [];
    let lastDocSnap: FirebaseFirestore.QueryDocumentSnapshot | null = null;
    while (true) {
      let q = adminDb
        .collection(`stores/${storeId}/fiscalDocuments`)
        .orderBy('issuedAt', 'desc')
        .limit(PAGE_SIZE);
      if (lastDocSnap) {
        q = q.startAfter(lastDocSnap);
      }
      const pageSnap = await q.get();
      if (pageSnap.empty) break;

      for (const d of pageSnap.docs) {
        const doc = { id: d.id, ...(d.data() as Omit<FiscalDocument, 'id'>) };
        // F22: competência calculada em America/Sao_Paulo (evita deslocamento na virada da meia-noite UTC)
        if (getYearMonthSaoPaulo(doc.issuedAt) === availability.targetMonth) {
          allMonthDocs.push(doc);
        }
      }

      if (pageSnap.docs.length < PAGE_SIZE) break;
      lastDocSnap = pageSnap.docs[pageSnap.docs.length - 1];
    }

    // F24: inclui apenas documentos fiscalmente legítimos (autorizados ou cancelados); jamais fabrica XML
    const eligibleDocs = allMonthDocs.filter(
      (doc) => doc.status === 'authorized' || doc.status === 'canceled',
    );
    const skippedStatusDocs = allMonthDocs.filter(
      (doc) => doc.status !== 'authorized' && doc.status !== 'canceled',
    );

    const entries: Array<{ name: string; content: string | Buffer }> = [];
    const exportedDocs: FiscalDocument[] = [];
    const missingXmlDocs: Array<{
      id: string;
      model: string;
      serie: string;
      number: number;
      status: string;
      accessKey: string;
      motivo: string;
    }> = [];

    for (const doc of eligibleDocs) {
      const xml = String(doc.xmlContent || '').trim();

      if (!xml) {
        missingXmlDocs.push({
          id: doc.id,
          model: doc.model,
          serie: doc.serie,
          number: doc.number,
          status: doc.status,
          accessKey: doc.accessKey || '',
          motivo:
            doc.provider === 'sefaz'
              ? 'XML não gravado no sistema'
              : 'Nota emitida pelo serviço antigo: baixe o XML no painel dele',
        });
        continue;
      }

      exportedDocs.push(doc);
      const safeKey = String(doc.accessKey || doc.id).replace(/[^a-zA-Z0-9_-]/g, '');
      const filename = `mod${doc.model}_serie${String(doc.serie || '001').replace(/\D/g, '')}_num${doc.number}_${safeKey}.xml`;
      entries.push({ name: filename, content: xml });
      // Cancelamento e carta de correção são arquivos próprios, que o contador também precisa guardar.
      const base = filename.slice(0, -'.xml'.length);
      if (doc.cancellationXml) entries.push({ name: `${base}_cancelamento.xml`, content: doc.cancellationXml });
      for (const cce of doc.cceHistory || []) {
        if (cce.xml) entries.push({ name: `${base}_carta-correcao-${cce.seq}.xml`, content: cce.xml });
      }
    }

    const serviceXmls = await listServiceInvoiceXmls(adminDb, storeId, (issuedAt) => getYearMonthSaoPaulo(issuedAt) === availability.targetMonth);
    entries.push(...serviceXmls);

    const manifest = {
      totalArquivosNotaDeServico: serviceXmls.length,
      storeId,
      competencia: availability.targetMonth,
      fusoHorario: 'America/Sao_Paulo',
      liberadoEm: availability.availableFromIso,
      geradoEm: new Date().toISOString(),
      totalDocumentos: exportedDocs.length,
      totalElegiveis: eligibleDocs.length,
      totalAusentes: missingXmlDocs.length,
      totalIgnoradosPorStatus: skippedStatusDocs.length,
      documentos: exportedDocs.map((d) => ({
        id: d.id,
        model: d.model,
        serie: d.serie,
        number: d.number,
        status: d.status,
        accessKey: d.accessKey,
        issuedAt: d.issuedAt,
        totalBrl: d.totalBrl,
      })),
      ausentes: missingXmlDocs,
    };
    entries.push({
      name: `resumo_${availability.targetMonth}.json`,
      content: JSON.stringify(manifest, null, 2),
    });

    const buffer = buildZipBuffer(entries);
    logStructured('info', 'fiscal.monthly_xml.exported', correlationId, {
      storeId,
      targetMonth: availability.targetMonth,
      count: exportedDocs.length,
      missingCount: missingXmlDocs.length,
      skippedCount: skippedStatusDocs.length,
    });

    return {
      contentType: 'application/zip',
      filename: `xmls_emitidos_${availability.targetMonth}.zip`,
      buffer,
      count: exportedDocs.length,
      targetMonth: availability.targetMonth,
    };
  }

  async autoIntegrateInboundNfe(input: {
    storeId: string;
    targetAccessKey?: string;
    reapplyTaxOnly?: boolean;
    itemOverrides?: InboundItemTaxOverrideInput[];
    actorUid: string;
    actorName?: string;
    correlationId: string;
  }): Promise<{
    integratedNotesCount: number;
    /** Notas anteriores ao início da captura, devoluções e remessas, à espera de lançamento manual. */
    waitingManualCount: number;
    waitingXmlCount: number;
    /** Resposta da loja a caminho da SEFAZ: a nota entra depois, se não for uma recusa. */
    beingAnsweredCount: number;
    skippedAlreadyIntegratedCount: number;
    updatedTaxNotesCount: number;
    totalItemsIntegrated: number;
    notes: InboundDfeDocument[];
  }> {
    await assertStoreEntitlement(input.storeId, 'fiscal');
    const ctx = await this.loadStoreFiscalContext(input.storeId);
    const storeCnpj = normalizeCnpj(String(ctx.storeData.cnpj || ''));
    const storeUf = ctx.uf;
    const taxRegime = ctx.taxRegime;
    const areaRules = mergeTaxAreaRules(ctx.settings.taxAreaRules);

    const [mainSettingsSnap, categoriesSnap, variantsSnap] = await Promise.all([
      adminDb.doc(`stores/${input.storeId}/settings/main`).get(),
      adminDb.collection(`stores/${input.storeId}/catalogCategories`).limit(20).get(),
      adminDb.collection(`stores/${input.storeId}/productVariants`).limit(500).get(),
    ]);

    const mainSettings = mainSettingsSnap.exists
      ? (mainSettingsSnap.data() as Partial<StoreMainSettings>)
      : {};
    const storeIbsPercent =
      typeof mainSettings.ibsRatePercent === 'number' ? mainSettings.ibsRatePercent : undefined;
    const storeCbsPercent =
      typeof mainSettings.cbsRatePercent === 'number' ? mainSettings.cbsRatePercent : undefined;

    const defaultCategoryDoc = categoriesSnap.docs[0];
    const defaultCategoryId = defaultCategoryDoc?.id || 'cat_racao';
    const defaultCategoryName = String(defaultCategoryDoc?.data()?.name || 'Geral / Entrada NF-e').slice(0, 60);

    const variantsList: ProductVariant[] = variantsSnap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<ProductVariant, 'id'>),
    }));

    const { startDate: captureStart } = await this.captureInbound(ctx, input.correlationId);
    const targetKeyNorm = input.targetAccessKey ? normalizeNfeAccessKey(input.targetAccessKey) : '';
    const candidateNotes = await this.listStockCandidates(ctx, targetKeyNorm);
    let integratedNotesCount = 0;
    let waitingManualCount = 0;
    let waitingXmlCount = 0;
    let beingAnsweredCount = 0;
    let skippedAlreadyIntegratedCount = 0;
    let updatedTaxNotesCount = 0;
    let totalItemsIntegrated = 0;

    const leftToStore: InboundDfeDocument[] = [];
    const leaveToStore = async (note: InboundDfeDocument, needsReview: boolean) => {
      if (!note.stockQueued) return;
      await adminDb.doc(`stores/${input.storeId}/fiscalInbound/${note.id}`).update({ stockQueued: false, stockReview: needsReview });
      if (needsReview) leftToStore.push(note);
    };
    const overridesList = Array.isArray(input.itemOverrides) ? input.itemOverrides : [];
    const actorName = String(input.actorName || 'Integração Automática NF-e').slice(0, 120);

    for (const note of candidateNotes) {
      // Nota que a loja recusou não é compra dela.
      if (REFUSED_MANIFEST.has(note.manifestStatus) || (note.canceledBySupplier && !note.importedToStock)) continue;
      // F19: tolera documento-resumo (resNFe) sem XML sem derrubar a integração
      if (!note.xmlContent || !String(note.xmlContent).trim()) {
        if (!note.importedToStock) waitingXmlCount += 1;
        continue;
      }
      // Compra anterior à captura já deve estar no estoque, e devolução ou remessa não é compra: só entram a pedido.
      if (!targetKeyNorm && !note.importedToStock && (note.issuedAt < captureStart || !isOrdinaryPurchase(note.xmlContent))) {
        waitingManualCount += 1;
        // Compra com item bonificado ou outra operação: a loja é avisada, uma vez, para conferir e lançar.
        await leaveToStore(note, note.issuedAt >= captureStart);
        continue;
      }

      let parsed;
      try {
        parsed = parseNfeSupplierXml(note.xmlContent);
      } catch {
        await leaveToStore(note, true);
        continue;
      }

      // F25: comparação de CNPJ compatível com formato numérico e alfanumérico
      const destCnpj = normalizeCnpj(parsed.destinationCnpj || note.destinationCnpj || '');
      if (!ctx.isDemo && storeCnpj.length === 14 && destCnpj.length === 14 && destCnpj !== storeCnpj) {
        await leaveToStore(note, false);
        continue;
      }

      const normalizedAccessKey = normalizeNfeAccessKey(parsed.nfeKey || note.accessKey);
      const lockAccessKeyId = (normalizedAccessKey || note.id || crypto.randomUUID()).replace(/[^a-zA-Z0-9_-]/g, '_');

      const alreadyImported = Boolean(note.importedToStock);
      if (alreadyImported && !input.reapplyTaxOnly) {
        skippedAlreadyIntegratedCount += 1;
        continue;
      }

      const emitterUf = parsed.supplierUf || inferUfFromAccessKey(parsed.nfeKey) || storeUf;
      const taxAdjustments: InboundItemTaxAdjustment[] = [];

      const preparedItems = parsed.items.map((item, idx) => {
        const override = overridesList.find(
          (ov) =>
            (ov.itemIndex !== undefined && ov.itemIndex === idx) ||
            (ov.gtin && item.gtin && ov.gtin === item.gtin),
        );
        const taxAdj = computeInboundItemTaxAdjustment({
          itemNumber: idx + 1,
          productName: item.name,
          ncm: item.ncm,
          gtin: item.gtin,
          xmlCfop: item.cfop,
          storeUf,
          emitterUf,
          taxRegime,
          storeIbsPercent,
          storeCbsPercent,
          areaRules,
          itemOverride: override,
        });
        taxAdjustments.push(taxAdj);

        // F04: grava no cadastro do produto o CFOP de SAÍDA adequado (mantendo o CFOP de entrada em taxAdjustments)
        const outboundSaleCfop = resolveOutboundSaleCfop({
          rawCfop: taxAdj.cfop,
          csosn: taxAdj.csosn,
          icmsSt: taxAdj.csosn === '500' || taxAdj.csosn === '60',
          model: '65',
          storeUf,
        });

        const normItemName = item.name.trim().toLowerCase();
        const matchedVariant = variantsList.find(
          (v) =>
            (item.gtin && v.barcode && v.barcode === item.gtin) ||
            (item.supplierCode && v.sku && v.sku.toLowerCase() === item.supplierCode.toLowerCase()) ||
            v.productName.trim().toLowerCase() === normItemName,
        );

        return { item, taxAdj, outboundSaleCfop, matchedVariant, itemIndex: idx };
      });

      const inboundDocId = (note.id || `dfe_${lockAccessKeyId.slice(-16)}`).replace(/[^a-zA-Z0-9_-]/g, '_');
      const inboundRef = adminDb.doc(`stores/${input.storeId}/fiscalInbound/${inboundDocId}`);
      // F20: trava atômica por chave de acesso impede duplicação mesmo se note.id variar ou houver concorrência
      const integrationLockRef = adminDb.doc(`stores/${input.storeId}/fiscalInboundIntegrations/${lockAccessKeyId}`);

      const txOutcome = await adminDb.runTransaction(async (tx) => {
        const [freshInboundSnap, integrationLockSnap] = await Promise.all([
          tx.get(inboundRef),
          tx.get(integrationLockRef),
        ]);
        const freshInboundData = freshInboundSnap.exists
          ? (freshInboundSnap.data() as Partial<InboundDfeDocument>)
          : {};
        const isAlreadyImportedInDb = Boolean(freshInboundData.importedToStock || integrationLockSnap.exists);

        // A loja pode ter recusado a compra, ou o fornecedor cancelado a nota, enquanto a entrada era preparada.
        const isRefused = freshInboundData.manifestStatus && REFUSED_MANIFEST.has(freshInboundData.manifestStatus);
        if (isAlreadyImportedInDb ? !input.reapplyTaxOnly : isRefused || freshInboundData.canceledBySupplier) {
          return { status: 'skipped' as const, itemsCount: 0 };
        }
        // Pode ser uma recusa: a nota fica para a próxima passagem.
        if (!isAlreadyImportedInDb && Number(freshInboundData.answeringUntilMs || 0) > Date.now()) {
          return { status: 'being_answered' as const, itemsCount: 0 };
        }

        // Pre-read all matched variants inside transaction
        const matchedVariantSnaps = new Map<string, ProductVariant>();
        for (const entry of preparedItems) {
          if (entry.matchedVariant && !matchedVariantSnaps.has(entry.matchedVariant.id)) {
            const vRef = adminDb.doc(`stores/${input.storeId}/productVariants/${entry.matchedVariant.id}`);
            const vSnap = await tx.get(vRef);
            if (vSnap.exists) {
              matchedVariantSnaps.set(entry.matchedVariant.id, {
                id: vSnap.id,
                ...(vSnap.data() as Omit<ProductVariant, 'id'>),
              });
            }
          }
        }

        const runningQty = new Map<string, number>();
        for (const [vid, v] of matchedVariantSnaps.entries()) {
          runningQty.set(vid, Number(v.stockQty) || 0);
        }

        // Se só estiver reaplicando ajuste de alíquotas por item/área, atualiza produtos sem duplicar estoque
        if (isAlreadyImportedInDb && input.reapplyTaxOnly) {
          for (const { matchedVariant, taxAdj, outboundSaleCfop } of preparedItems) {
            if (!matchedVariant) continue;
            const prodRef = adminDb.doc(`stores/${input.storeId}/products/${matchedVariant.productId}`);
            tx.set(
              prodRef,
              stripUndefined({
                ...(taxAdj.ncm ? { ncm: taxAdj.ncm } : {}),
                cfop: outboundSaleCfop,
                csosn: taxAdj.csosn,
                monofasicoPisCofins: taxAdj.monofasicoPisCofins,
                taxArea: taxAdj.taxArea,
                icmsPercent: taxAdj.icmsPercent,
                pisPercent: taxAdj.pisPercent,
                cofinsPercent: taxAdj.cofinsPercent,
                ibsPercent: taxAdj.ibsPercent,
                cbsPercent: taxAdj.cbsPercent,
                updatedAt: FieldValue.serverTimestamp(),
              }),
              { merge: true },
            );
          }

          tx.set(
            inboundRef,
            stripUndefined({
              taxAdjustments,
              updatedAt: FieldValue.serverTimestamp(),
            }),
            { merge: true },
          );
          return { status: 'tax_updated' as const, itemsCount: preparedItems.length };
        }

        // Integração automática completa (produtos + alíquotas ajustadas + lotes FEFO multi-<rastro> + estoque + movimentação)
        for (const { item, taxAdj, outboundSaleCfop, matchedVariant, itemIndex } of preparedItems) {
          const qty = Math.max(0.001, Math.round((Number(item.quantity) || 1) * 1000) / 1000);
          const unitCost = Math.max(0, Math.round((Number(item.unitCost) || 0) * 100) / 100);
          let targetProductId = matchedVariant?.productId || '';
          let targetVariantId = matchedVariant?.id || '';
          let targetProductName = matchedVariant?.productName || item.name.slice(0, 140);
          let targetVariantLabel = matchedVariant?.label || (item.unit || 'UN').slice(0, 60);

          if (matchedVariant && matchedVariantSnaps.has(matchedVariant.id)) {
            const prodRef = adminDb.doc(`stores/${input.storeId}/products/${matchedVariant.productId}`);
            tx.set(
              prodRef,
              stripUndefined({
                ...(taxAdj.ncm ? { ncm: taxAdj.ncm } : {}),
                cfop: outboundSaleCfop,
                csosn: taxAdj.csosn,
                monofasicoPisCofins: taxAdj.monofasicoPisCofins,
                taxArea: taxAdj.taxArea,
                icmsPercent: taxAdj.icmsPercent,
                pisPercent: taxAdj.pisPercent,
                cofinsPercent: taxAdj.cofinsPercent,
                ibsPercent: taxAdj.ibsPercent,
                cbsPercent: taxAdj.cbsPercent,
                updatedAt: FieldValue.serverTimestamp(),
              }),
              { merge: true },
            );
          } else {
            const safeSuffix = crypto
              .createHash('sha256')
              .update(`${lockAccessKeyId}:${itemIndex}:${item.gtin || item.supplierCode || item.name}`)
              .digest('hex')
              .slice(0, 10);
            targetProductId = `prd_nfe_${safeSuffix}`;
            targetVariantId = `var_nfe_${safeSuffix}`;
            const sku = (item.supplierCode || `NFE-${parsed.nfeNumber || safeSuffix}`).slice(0, 40);
            const salePrice = Math.round(unitCost * 1.35 * 100) / 100 || 1;
            const marginPercent = salePrice > 0 ? Math.round(((salePrice - unitCost) / salePrice) * 10000) / 100 : 0;

            tx.set(
              adminDb.doc(`stores/${input.storeId}/products/${targetProductId}`),
              stripUndefined({
                name: targetProductName,
                sku,
                categoryId: defaultCategoryId,
                categoryName: defaultCategoryName,
                subdivision: TAX_AREA_LABELS[taxAdj.taxArea].slice(0, 60),
                productType: 'Entrada NF-e Automática',
                brand: parsed.supplierName.slice(0, 80),
                supplier: parsed.supplierName.slice(0, 120),
                description: `Integrado automaticamente via NF-e #${parsed.nfeNumber} (${taxAdj.adjustmentNote})`.slice(0, 1000),
                indication: '',
                imageUrl: '',
                restrictionType: 'livre',
                ncm: taxAdj.ncm.slice(0, 12),
                cest: '',
                cfop: outboundSaleCfop.slice(0, 8),
                csosn: taxAdj.csosn.slice(0, 8),
                origin: '0',
                unit: (item.unit || 'UN').slice(0, 10),
                gtin: (item.gtin || '').slice(0, 20),
                ibsCbsClass: '',
                monofasicoPisCofins: taxAdj.monofasicoPisCofins,
                taxArea: taxAdj.taxArea,
                icmsPercent: taxAdj.icmsPercent,
                pisPercent: taxAdj.pisPercent,
                cofinsPercent: taxAdj.cofinsPercent,
                ibsPercent: taxAdj.ibsPercent,
                cbsPercent: taxAdj.cbsPercent,
                active: true,
                createdAt: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp(),
              }),
            );

            tx.set(
              adminDb.doc(`stores/${input.storeId}/productVariants/${targetVariantId}`),
              stripUndefined({
                productId: targetProductId,
                productName: targetProductName,
                label: targetVariantLabel,
                sku: sku.slice(0, 50),
                barcode: (item.gtin || '').slice(0, 30),
                packWeightKg: 0,
                isBulk: false,
                bulkSourceVariantId: '',
                costPrice: unitCost,
                salePrice,
                marginPercent,
                stockQty: qty,
                minStock: 2,
                reservedQty: 0,
                manualEntry: false,
                excludeFromFiscal: false,
                active: true,
                createdAt: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp(),
              }),
            );
            runningQty.set(targetVariantId, qty);
          }

          const prevQty =
            matchedVariant && matchedVariantSnaps.has(matchedVariant.id)
              ? (runningQty.get(targetVariantId) ?? 0)
              : 0;
          const nextQty =
            matchedVariant && matchedVariantSnaps.has(matchedVariant.id)
              ? Math.round((prevQty + qty) * 1000) / 1000
              : qty;

          if (matchedVariant && matchedVariantSnaps.has(matchedVariant.id)) {
            runningQty.set(targetVariantId, nextQty);
            tx.update(
              adminDb.doc(`stores/${input.storeId}/productVariants/${targetVariantId}`),
              stripUndefined({
                stockQty: nextQty,
                ...(unitCost > 0 ? { costPrice: unitCost } : {}),
                updatedAt: FieldValue.serverTimestamp(),
              }),
            );
          }

          // F21: gera um lote FEFO para cada elemento <rastro> do item, validando quantidade e validade
          const rastroBatches =
            Array.isArray(item.batches) && item.batches.length > 0
              ? item.batches.map((b) => ({
                  batchCode: (b.batchCode || `NFE-${parsed.nfeNumber || 'AUTO'}`).slice(0, 60),
                  quantity: Math.max(0.001, Math.round((Number(b.quantity) || 0) * 1000) / 1000),
                  expiresAt: /^\d{4}-\d{2}-\d{2}$/.test(b.expiresAt || '') ? b.expiresAt : NO_EXPIRY_DATE,
                }))
              : [
                  {
                    batchCode: (item.batchCode || `NFE-${parsed.nfeNumber || 'AUTO'}`).slice(0, 60),
                    quantity: qty,
                    expiresAt: /^\d{4}-\d{2}-\d{2}$/.test(item.expiresAt || '') ? item.expiresAt : NO_EXPIRY_DATE,
                  },
                ];

          let rollingMovementQty = prevQty;
          for (let rIdx = 0; rIdx < rastroBatches.length; rIdx += 1) {
            const rb = rastroBatches[rIdx];
            const batchId = `lot_dfe_${lockAccessKeyId.slice(-16)}_i${itemIndex}_r${rIdx}`;
            const movId = `mov_dfe_${lockAccessKeyId.slice(-16)}_i${itemIndex}_r${rIdx}`;
            const afterBatchQty = Math.round((rollingMovementQty + rb.quantity) * 1000) / 1000;

            tx.set(
              adminDb.doc(`stores/${input.storeId}/batches/${batchId}`),
              stripUndefined({
                variantId: targetVariantId,
                productId: targetProductId,
                productName: targetProductName,
                variantLabel: targetVariantLabel,
                batchCode: rb.batchCode,
                expiresAt: rb.expiresAt,
                quantity: rb.quantity,
                initialQty: rb.quantity,
                costPrice: unitCost,
                supplierName: parsed.supplierName.slice(0, 120),
                nfeNumber: (parsed.nfeNumber || note.number || '').slice(0, 30),
                nfeKey: (normalizedAccessKey || note.accessKey).slice(0, 60),
                manualEntry: false,
                excludeFromFiscal: false,
                status: 'ativo',
                createdAt: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp(),
              }),
            );

            tx.set(
              adminDb.doc(`stores/${input.storeId}/stockMovements/${movId}`),
              stripUndefined({
                variantId: targetVariantId,
                productId: targetProductId,
                productName: targetProductName,
                variantLabel: targetVariantLabel,
                batchId,
                batchCode: rb.batchCode,
                movementType: 'entrada_xml',
                quantityDelta: rb.quantity,
                previousQty: rollingMovementQty,
                newQty: afterBatchQty,
                reason: `Integração auto NF-e #${parsed.nfeNumber || note.number} (${taxAdj.taxAreaLabel} · ICMS ${taxAdj.icmsPercent}% · CFOP ${taxAdj.cfop})`.slice(0, 240),
                nfeKey: (normalizedAccessKey || note.accessKey).slice(0, 60),
                actorUid: input.actorUid,
                actorName,
                createdAt: FieldValue.serverTimestamp(),
              }),
            );
            rollingMovementQty = afterBatchQty;
          }
        }

        const integratedAtIso = new Date().toISOString();
        tx.set(
          integrationLockRef,
          stripUndefined({
            accessKey: normalizedAccessKey || note.accessKey,
            inboundDocId,
            integratedItemsCount: preparedItems.length,
            integratedAt: integratedAtIso,
            actorUid: input.actorUid,
            createdAt: FieldValue.serverTimestamp(),
          }),
        );

        tx.set(
          inboundRef,
          stripUndefined({
            importedToStock: true,
            stockQueued: false,
            stockReview: false,
            integratedItemsCount: preparedItems.length,
            autoIntegratedAt: integratedAtIso,
            destinationCnpj: destCnpj || storeCnpj,
            taxAdjustments,
            updatedAt: FieldValue.serverTimestamp(),
          }),
          { merge: true },
        );

        return { status: 'integrated' as const, itemsCount: preparedItems.length };
      });

      if (txOutcome.status === 'integrated') {
        integratedNotesCount += 1;
        totalItemsIntegrated += txOutcome.itemsCount;
      } else if (txOutcome.status === 'tax_updated') {
        updatedTaxNotesCount += 1;
      } else if (txOutcome.status === 'being_answered') {
        beingAnsweredCount += 1;
      } else {
        skippedAlreadyIntegratedCount += 1;
      }
    }

    announceInbound(ctx, 'review', leftToStore, input.correlationId);
    const notes = await this.listStoredInbound(ctx);

    logStructured('info', 'fiscal.inbound.auto_integrated', input.correlationId, {
      storeId: input.storeId,
      integratedNotesCount,
      waitingManualCount,
      updatedTaxNotesCount,
      skippedAlreadyIntegratedCount,
      totalItemsIntegrated,
    });

    return {
      integratedNotesCount,
      waitingManualCount,
      waitingXmlCount,
      beingAnsweredCount,
      skippedAlreadyIntegratedCount,
      updatedTaxNotesCount,
      totalItemsIntegrated,
      notes,
    };
  }
}

export const fiscalService = new FiscalService();
