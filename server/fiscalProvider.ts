/**
 * Arquitetura Dual-Provider Fiscal CampoPet (Adapter Pattern):
 * - NotaasFiscalAdapter (`providerKey: 'notaas'`)
 * - NNotasFiscalAdapter (`providerKey: 'nnotas'`)
 *
 * Segredos (API Key, API Secret, CSC, .pfx + senha) ficam isolados em
 * `stores/{storeId}/private_secrets/fiscal` criptografados com AES-256-GCM.
 */
import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import type {
  FiscalDocument,
  FiscalDocumentItem,
  FiscalDocumentStatus,
  FiscalEnvironment,
  FiscalProviderKey,
  FiscalReturnSource,
  InboundDfeDocument,
  InboundItemTaxAdjustment,
  OrderLineItem,
  Product,
  ProductVariant,
  SanitizedFiscalConfigDTO,
  StoreMainSettings,
  TaxAreaRule,
  TaxRegime,
} from '../src/types/domain.ts';
import {
  canTransitionFiscalStatus,
  computeInboundItemTaxAdjustment,
  computeRegularRegimeIbsCbs,
  crtForRegime,
  filterFiscalEligibleItems,
  fromCents,
  getDateSaoPaulo,
  getMonthlyXmlAvailability,
  getYearMonthSaoPaulo,
  inferUfFromAccessKey,
  mapPaymentMethodToSefazCode,
  apportionFiscalAdjustments,
  mergeTaxAreaRules,
  resolveIcmsSituationCode,
  resolveOutboundSaleCfop,
  resolveStoreTaxRegime,
  resolveStoreUf,
  TAX_AREA_LABELS,
  toCents,
  validateAndNormalizeFiscalTotals,
  type InboundItemTaxOverrideInput,
  type RegularRegimeIbsCbsItem,
  getCalendarDateSaoPaulo,
} from '../src/lib/fiscalAutomation.ts';
import {
  computeNfeAccessKeyDv,
  formatCnpj,
  isValidCnpj,
  isValidCpfOrCnpj,
  isValidNfeAccessKey,
  normalizeCnpj,
  normalizeCpfOrCnpj,
  normalizeNfeAccessKey,
} from '../src/lib/fiscalIdentifiers.ts';
import { maskApiKey, maskCnpj, maskDocument } from '../src/lib/masking.ts';
import { parseNfeSupplierXml } from '../src/lib/nfeXmlParser.ts';
import { NO_EXPIRY_DATE } from '../src/lib/utils.ts';
import { adminDb } from './firebaseAdmin.ts';
import { assertEntitlementForStore } from './entitlementGuard.ts';
import { FiscalError } from './fiscalErrors.ts';
import { logStructured } from './logger.ts';
import { FIRST_FULL_CBS_YEAR, resolveTaxYear } from '../src/lib/ibsCbsRates.ts';
import {
  buildNotaasEmissionBody,
  MANIFEST_EVENT_CODES,
  resolveNotaasTarget,
  toNotaasInboundDocument,
} from './notaasPlatformContract.ts';
import {
  decryptSecret,
  encryptSecret,
  preserveSecretIfMasked,
  readPrivateSecrets,
  writePrivateSecrets,
} from './secretVault.ts';
import { buildZipBuffer } from './zipBuilder.ts';

/**
 * Remove profundamente propriedades com valor `undefined` antes de gravar no Firestore,
 * preservando `null`, `0`, `false`, `""`, `Date`, `Buffer` e sentinels do Firestore (`FieldValue`).
 */
export function stripUndefined<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefined(item)) as unknown as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    // Preserva Date, Buffer, FieldValue.serverTimestamp(), FieldValue.delete(), etc.
    return value;
  }
  const clean: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (val !== undefined) {
      clean[key] = stripUndefined(val);
    }
  }
  return clean as T;
}

function isRecoverableProviderError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { recoverable?: boolean; statusCode?: number; name?: string; code?: string; message?: string };
  if (e.recoverable === true) return true;
  if (e.statusCode === 502 || e.statusCode === 503 || e.statusCode === 504) return true;
  if (e.name === 'AbortError' || e.name === 'TimeoutError') return true;
  if (e.code === 'FISCAL_PROVIDER_TIMEOUT' || e.code === 'FISCAL_PROVIDER_UNAVAILABLE') return true;
  const msg = String(e.message || '').toLowerCase();
  if (msg.includes('timeout') || msg.includes('aborted') || msg.includes('econnrefused') || msg.includes('fetch failed')) {
    return true;
  }
  return false;
}

async function assertStoreEntitlement(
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

export interface EncryptedFiscalSecretPayload {
  ivHex: string;
  authTagHex: string;
  cipherHex: string;
  envelope: string;
}

// Exports retrocompativeis com testes existentes
export function encryptSensitiveFiscalSecret(plaintext: string): EncryptedFiscalSecretPayload {
  const envelope = encryptSecret(plaintext);
  const raw = Buffer.from(envelope, 'base64');
  const ivHex = raw.subarray(0, 12).toString('hex');
  const authTagHex = raw.subarray(12, 28).toString('hex');
  const cipherHex = raw.subarray(28).toString('hex');
  return { ivHex, authTagHex, cipherHex, envelope };
}

export function decryptSensitiveFiscalSecret(
  ciphertext: string | EncryptedFiscalSecretPayload,
): string {
  if (typeof ciphertext === 'string') {
    return decryptSecret(ciphertext);
  }
  if (ciphertext.envelope) {
    return decryptSecret(ciphertext.envelope);
  }
  const combined = Buffer.concat([
    Buffer.from(ciphertext.ivHex, 'hex'),
    Buffer.from(ciphertext.authTagHex, 'hex'),
    Buffer.from(ciphertext.cipherHex, 'hex'),
  ]).toString('base64');
  return decryptSecret(combined);
}

export interface FiscalEndpointMap {
  syncCompany: string;
  uploadCertificate: string;
  testConnection: string;
  emitNfce: string;
  emitNfe: string;
  listDocuments: string;
  getDocument: (idOrKey: string) => string;
  downloadXml: (idOrKey: string) => string;
  downloadPdf: (idOrKey: string) => string;
  cancelDocument: (idOrKey: string) => string;
  sendCce: (idOrKey: string) => string;
  inutilize: string;
  sefazStatus: (uf: string) => string;
  inboundSearch: string;
  inboundManifest: (chave: string) => string;
}

export const NOTAAS_ENDPOINTS: FiscalEndpointMap = {
  syncCompany: '/v1/companies',
  uploadCertificate: '/v1/companies/{companyId}/certificate',
  testConnection: '/v1/sefaz/status',
  emitNfce: '/v1/nfce',
  emitNfe: '/v1/nfe',
  listDocuments: '/v1/documents',
  getDocument: (idOrKey) => `/v1/documents/${encodeURIComponent(idOrKey)}`,
  downloadXml: (idOrKey) => `/v1/documents/${encodeURIComponent(idOrKey)}/xml`,
  downloadPdf: (idOrKey) => `/v1/documents/${encodeURIComponent(idOrKey)}/pdf`,
  cancelDocument: (idOrKey) => `/v1/documents/${encodeURIComponent(idOrKey)}/cancel`,
  sendCce: (idOrKey) => `/v1/nfe/${encodeURIComponent(idOrKey)}/cce`,
  inutilize: '/v1/documents/inutilize',
  sefazStatus: (uf) => `/v1/sefaz/status?uf=${encodeURIComponent(uf)}`,
  inboundSearch: '/v1/dfe/inbound',
  inboundManifest: (chave) => `/v1/dfe/inbound/${encodeURIComponent(chave)}/manifest`,
};

export const NOTAAS_PLATFORM_ENDPOINTS: FiscalEndpointMap = {
  ...NOTAAS_ENDPOINTS,
  emitNfce: '/api/v1/nfe/emitir',
  emitNfe: '/api/v1/nfe/emitir',
  getDocument: (id) => `/api/v1/nfe/invoices/${encodeURIComponent(id)}/status`,
  downloadXml: (id) => `/api/v1/nfe/invoices/${encodeURIComponent(id)}/xml`,
  downloadPdf: (id) => `/api/v1/nfe/invoices/${encodeURIComponent(id)}/danfe`,
  cancelDocument: () => '/api/v1/nfe/cancelar',
  sendCce: (id) => `/api/v1/nfe/invoices/${encodeURIComponent(id)}/correcao`,
  inutilize: '/api/v1/nfe/inutilizar',
};

export const NNOTAS_ENDPOINTS: FiscalEndpointMap = {
  syncCompany: '/api/v2/empresas',
  uploadCertificate: '/api/v2/empresas/{companyId}/certificado-a1',
  testConnection: '/api/v2/sefaz/status',
  emitNfce: '/api/v2/nfce/emitir',
  emitNfe: '/api/v2/nfe/emitir',
  listDocuments: '/api/v2/notas',
  getDocument: (idOrKey) => `/api/v2/notas/${encodeURIComponent(idOrKey)}`,
  downloadXml: (idOrKey) => `/api/v2/notas/${encodeURIComponent(idOrKey)}/xml`,
  downloadPdf: (idOrKey) => `/api/v2/notas/${encodeURIComponent(idOrKey)}/danfe`,
  cancelDocument: (idOrKey) => `/api/v2/notas/${encodeURIComponent(idOrKey)}/cancelar`,
  sendCce: (idOrKey) => `/api/v2/nfe/${encodeURIComponent(idOrKey)}/carta-correcao`,
  inutilize: '/api/v2/notas/inutilizar',
  sefazStatus: (uf) => `/api/v2/sefaz/status/${encodeURIComponent(uf)}`,
  inboundSearch: '/api/v2/distribuicao-dfe/notas',
  inboundManifest: (chave) => `/api/v2/distribuicao-dfe/notas/${encodeURIComponent(chave)}/manifestar`,
};

export interface FiscalAdapterConfig {
  storeId: string;
  provider: FiscalProviderKey;
  environment: FiscalEnvironment;
  companyId?: string;
  apiKey?: string;
  apiSecret?: string;
  uf?: string;
  cnpj?: string;
  isDemo: boolean;
  correlationId?: string;
}

export interface CanonicalFiscalDocument {
  id: string;
  externalId: string;
  externalRef: string;
  provider: FiscalProviderKey;
  environment: 'homologation' | 'production' | 'simulator';
  model: '55' | '65';
  serie: string;
  number: number;
  accessKey: string;
  protocol: string;
  status: FiscalDocumentStatus;
  sefazCode?: string;
  sefazMessage?: string;
  friendlyError?: string;
  xmlContent?: string;
  danfeSummary?: string;
  issuedAt: string;
}

export interface FiscalEmissionItem {
  productId?: string;
  variantId?: string;
  productName?: string;
  label?: string;
  sku?: string;
  name: string;
  ncm: string;
  cfop: string;
  unit: string;
  qty: number;
  unitPrice: number;
  discountBrl?: number;
  itemTotalBrl?: number;
  /** CSOSN (Simples) ou CST (regime regular), já convertido para o regime da loja. */
  csosn?: string;
  cest?: string;
  icmsSt?: boolean;
  icmsPercent?: number;
  pisPercent?: number;
  cofinsPercent?: number;
  monofasicoPisCofins?: boolean;
  ibsPercent?: number;
  cbsPercent?: number;
  ibsCbsClass?: string;
  ibsCbs?: RegularRegimeIbsCbsItem;
  excludeFromFiscal?: boolean;
  /** Na devolução: posição do item na nota original. */
  originalItemNumber?: number;
}

export interface FiscalRecipientAddress {
  logradouro: string;
  numero: string;
  bairro: string;
  /** Código IBGE de 7 dígitos. */
  codigoMunicipio: string;
  cidade: string;
  uf: string;
  cep: string;
}

export interface FiscalEmissionInput {
  externalRef: string;
  model: '55' | '65';
  serie: string;
  number: number;
  customerName: string;
  customerDocument: string;
  customerStateRegistration?: string;
  customerUf?: string;
  customerAddress?: FiscalRecipientAddress;
  paymentMethod: string;
  subtotalBrl?: number;
  discountBrl?: number;
  freightBrl?: number;
  additionsBrl?: number;
  totalBrl: number;
  taxRegime?: TaxRegime;
  ibsCbsTotal?: { vBC: number; vIBS: number; vCBS: number };
  operationNature?: string;
  isReturn?: boolean;
  /** Nota de entrada (tpNF 0): devolução de venda da própria loja. */
  isEntry?: boolean;
  referenceAccessKey?: string;
  items: FiscalEmissionItem[];
}

export interface FiscalEmissionResult {
  document: CanonicalFiscalDocument;
  rawStatus?: string;
}

export interface FiscalSearchFilters {
  provider?: FiscalProviderKey;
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
  provider: FiscalProviderKey;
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

export interface FiscalWebhookNormalizedEvent {
  eventId: string;
  provider: FiscalProviderKey;
  storeId?: string;
  externalId?: string;
  externalRef?: string;
  accessKey?: string;
  status?: FiscalDocumentStatus;
  protocol?: string;
  sefazCode?: string;
  sefazMessage?: string;
  xmlContent?: string;
}

export interface FiscalCancelResult {
  approved: boolean;
  /** Pedido aceito pelo provedor, ainda sem resposta da SEFAZ. */
  pending?: boolean;
  protocol: string;
  status: FiscalDocumentStatus;
  sefazCode?: string;
  sefazMessage?: string;
  message: string;
}

export interface IFiscalProvider {
  readonly providerKey: FiscalProviderKey;
  readonly endpoints: FiscalEndpointMap;
  /** O provedor localiza a nota pela referência da venda (permite recuperar um envio sem resposta). */
  readonly supportsLookupByReference: boolean;
  /** Falha antes de qualquer numeração quando faltam credenciais ou dados que o provedor exige. */
  assertReady(input?: FiscalEmissionInput): void;
  syncCompany(input: {
    cnpj: string;
    razaoSocial: string;
    nomeFantasia: string;
    stateRegistration: string;
    uf: string;
    taxRegime: TaxRegime;
    crt: '1' | '3';
    cscId?: string;
    cscToken?: string;
    nfceSerie: string;
    nfeSerie: string;
  }): Promise<{ companyId: string; status: 'synced' | 'demo'; message: string }>;
  uploadCertificate(input: {
    companyId: string;
    pfxBase64: string;
    password: string;
    subject?: string;
    validUntil?: string;
  }): Promise<{
    thumbprint: string;
    subject: string;
    validUntil: string;
    status: 'valid' | 'expiring_soon' | 'expired';
  }>;
  testConnection(uf: string): Promise<FiscalSefazStatusResult>;
  emitDocument(input: FiscalEmissionInput): Promise<FiscalEmissionResult>;
  searchDocuments(filters: FiscalSearchFilters): Promise<CanonicalFiscalDocument[]>;
  getDocumentStatus(idOrKey: string): Promise<Partial<CanonicalFiscalDocument> | null>;
  downloadXml(idOrKey: string, fallbackXml?: string): Promise<FiscalBinaryPayload>;
  downloadPdf(idOrKey: string, fallbackDoc?: FiscalDocument): Promise<FiscalBinaryPayload>;
  cancelDocument(idOrKey: string, reason: string): Promise<FiscalCancelResult>;
  sendCorrectionLetter(idOrKey: string, text: string, seq: number): Promise<{ protocol: string; message: string }>;
  inutilizeRange(input: {
    model: '55' | '65';
    serie: string;
    startNumber: number;
    endNumber: number;
    reason: string;
  }): Promise<{ approved: boolean; protocol: string; sefazCode?: string; message: string }>;
  searchInboundDfe(input: { lastNsu?: string; cnpj: string }): Promise<{
    lastNsu: string;
    maxNsu: string;
    documents: InboundDfeDocument[];
  }>;
  /** Só nos contratos em que a lista de notas não traz o XML. */
  downloadInboundXml?(accessKey: string): Promise<string>;
  manifestInboundDfe(input: {
    chave: string;
    eventType: 'ciencia' | 'confirmacao' | 'desconhecimento' | 'nao_realizada';
    justification?: string;
  }): Promise<{ protocol: string; status: InboundDfeDocument['manifestStatus']; message: string }>;
  parseWebhookEvent(payload: Record<string, unknown>, deliveryIdHeader?: string): FiscalWebhookNormalizedEvent;
}

/**
 * Mapeamento de rejeições SEFAZ (cStat + xMotivo) em mensagens legíveis para o operador do caixa.
 */
const SEFAZ_REJECTION_MAP: Record<string, string> = {
  '204': 'Numeração duplicada na SEFAZ. Avance o próximo número da série NFC-e/NF-e nas configurações fiscais.',
  '217': 'Nota fiscal não encontrada na base da SEFAZ. Aguarde alguns segundos e consulte novamente.',
  '225': 'Falha na estrutura do XML fiscal. Verifique NCM, CFOP e endereço cadastral da loja.',
  '280': 'Certificado digital A1 expirado ou revogado. Envie um novo arquivo .pfx válido no Hub Fiscal.',
  '283': 'Cadeia do certificado digital A1 inválida. Reenvie o arquivo .pfx com a senha correta.',
  '301': 'Uso denegado pela SEFAZ: irregularidade fiscal do emitente (Inscrição Estadual).',
  '302': 'Uso denegado pela SEFAZ: irregularidade fiscal do destinatário.',
  '502': 'Erro na Chave de Acesso gerada. Confira CNPJ, série e número da nota.',
  '539': 'Nota já autorizada anteriormente com mesma série/número. Verifique o histórico antes de reemitir.',
  '563': 'NCM inválido ou inexistente na tabela vigente. Atualize o NCM do produto no catálogo.',
  '590': 'CFOP incompatível com o regime tributário ou operação (interna vs interestadual).',
  '600': 'CSOSN ou CST incompatível com o CRT configurado para a empresa.',
  '610': 'Total da nota diverge da soma dos itens/descontos. Revise os valores antes de reenviar.',
  '656': 'Consumo indevido na SEFAZ (DistDF-e). Aguarde 1 hora antes de consultar novas notas de entrada.',
  '704': 'NFC-e com data/hora atrasada. Sincronize o relógio do caixa e tente novamente.',
  '706': 'Código CSC (ID Token) da NFC-e inválido ou não cadastrado na SEFAZ da UF.',
  '778': 'NCM inexistente na tabela da Receita Federal. Revise o cadastro fiscal dos itens.',
  '999': 'Instabilidade momentânea na SEFAZ da UF. A venda pode operar em contingência offline.',
};

export function mapSefazRejection(cStat?: string | number | null, xMotivo?: string | null): string {
  const code = String(cStat ?? '').trim();
  const reason = String(xMotivo ?? '').trim();
  if (code && SEFAZ_REJECTION_MAP[code]) {
    return `SEFAZ [${code}]: ${SEFAZ_REJECTION_MAP[code]}${reason ? ` (${reason})` : ''}`;
  }
  if (code && reason) {
    return `Rejeição SEFAZ [${code}]: ${reason}`;
  }
  if (reason) return reason;
  return 'A SEFAZ não autorizou o documento. Revise os dados fiscais da empresa e dos itens.';
}

const STATUS_WORDS: Record<string, FiscalDocumentStatus> = {
  authorized: 'authorized',
  autorizado: 'authorized',
  autorizada: 'authorized',
  issued: 'authorized',
  canceled: 'canceled',
  cancelled: 'canceled',
  cancelado: 'canceled',
  cancelada: 'canceled',
  rejected: 'rejected',
  rejeitado: 'rejected',
  rejeitada: 'rejected',
  denied: 'rejected',
  denegado: 'rejected',
  denegada: 'rejected',
  error: 'rejected',
  inutilized: 'inutilized',
  inutilizado: 'inutilized',
  inutilizada: 'inutilized',
  pending_contingency: 'pending_contingency',
  contingencia: 'pending_contingency',
  contingency: 'pending_contingency',
};

function statusFromSefazCode(code: string): FiscalDocumentStatus | undefined {
  if (!/^\d{3}$/.test(code)) return undefined;
  if (code === '100' || code === '150') return 'authorized';
  if (['101', '151', '155'].includes(code)) return 'canceled';
  // 135/136 = "evento registrado": vale para cancelamento, carta de correção e manifestação. Sozinho não diz a situação.
  if (code === '135' || code === '136') return undefined;
  if (code === '102') return 'inutilized';
  if (code === '110') return 'rejected';
  // 103/105: lote recebido/em processamento; 107/108/109: situação do serviço.
  if (Number(code) < 200) return 'processing';
  return 'rejected';
}

/** A palavra do provedor manda; sem ela (ou enquanto "processando"), vale o cStat da SEFAZ. */
function resolveDocStatus(rawStatus: unknown, cStat?: unknown): FiscalDocumentStatus | undefined {
  const word = String(rawStatus ?? '').trim().toLowerCase();
  if (STATUS_WORDS[word]) return STATUS_WORDS[word];
  const byCode = statusFromSefazCode(String(cStat ?? '').trim()) || statusFromSefazCode(word);
  return byCode || (word ? 'processing' : undefined);
}

function firstText(...values: unknown[]): string {
  for (const v of values) {
    if ((typeof v === 'string' && v.trim()) || typeof v === 'number') return String(v).trim();
  }
  return '';
}

/** Lê uma nota nos formatos aceitos (Notaas oficial, gateway e NNotas). */
function readRemoteDocument(data: Record<string, unknown>) {
  const sefazCode = firstText(data.cStat, data.codigoStatus, data.sefazCode);
  const number = Number(firstText(data.number, data.numero, data.nNf, data.nNF));
  return {
    externalId: firstText(data.invoiceId, data.id, data.externalId, data.nota_id),
    externalRef: firstText(data.externalRef, data.referencia_externa),
    accessKey: normalizeNfeAccessKey(firstText(data.accessKey, data.chaveAcesso, data.chave_acesso, data.chave)),
    protocol: firstText(data.protocol, data.protocolo, data.nProt),
    status: resolveDocStatus(data.status ?? data.situacao, sefazCode),
    sefazCode,
    sefazMessage: firstText(data.xMotivo, data.sefazMessage, data.message, data.errorMessage),
    xmlContent: firstText(data.xml, data.xmlContent),
    number: Number.isInteger(number) && number > 0 ? number : undefined,
  };
}

/** Quem numera pode ser o provedor. A chave de acesso traz a série e o número com que a nota saiu de verdade. */
function readIssuedNumbering(
  remote: { accessKey?: string; number?: number },
  local: { serie: string; number: number },
): { serie: string; number: number } {
  const key = remote.accessKey || '';
  if (!isValidNfeAccessKey(key, { strictDv: true })) return { serie: local.serie, number: remote.number || local.number };
  const serie = key.slice(22, 25);
  return {
    serie: normalizeSerieKey(serie) === normalizeSerieKey(local.serie) ? local.serie : serie,
    number: Number(key.slice(25, 34)),
  };
}

/** A nota em processamento guarda a numeração prevista; a definitiva chega junto com a chave. */
function issuedNumberingPatch(
  remote: { accessKey?: string; number?: number },
  current: Pick<FiscalDocument, 'accessKey' | 'serie' | 'number'>,
): Partial<Pick<FiscalDocument, 'serie' | 'number'>> {
  return remote.accessKey && !current.accessKey ? readIssuedNumbering(remote, current) : {};
}

const REJECTED_EVENT_WORDS = new Set([
  'rejected', 'rejeitado', 'rejeitada', 'denied', 'denegado', 'error', 'failed', 'falha',
]);

/** Resultado de evento da SEFAZ: HTTP 200 não basta, o cStat decide. */
function readEventResult(data: Record<string, unknown>, approvedCodes: string[]) {
  const sefazCode = firstText(data.cStat, data.codigoStatus, data.sefazCode, data.codigo);
  const word = String(data.status ?? data.situacao ?? '').trim().toLowerCase();
  const sefazMessage = firstText(data.xMotivo, data.sefazMessage, data.message, data.error);
  const approvedByCode = approvedCodes.includes(sefazCode);
  const rejected =
    data.ok === false ||
    data.approved === false ||
    data.success === false ||
    REJECTED_EVENT_WORDS.has(word) ||
    (sefazCode !== '' && !approvedByCode);
  return { rejected, approvedByCode, sefazCode, sefazMessage, word, protocol: firstText(data.protocol, data.protocolo, data.nProt) };
}

function assertEventAccepted(
  data: Record<string, unknown>,
  approvedCodes: string[],
  code: string,
  fallback: string,
): ReturnType<typeof readEventResult> {
  const result = readEventResult(data, approvedCodes);
  if (result.rejected) {
    throw new FiscalError(422, code, mapSefazRejection(result.sefazCode, result.sefazMessage || fallback), {
      sefazCode: result.sefazCode || '999',
      sefazMessage: result.sefazMessage,
    });
  }
  return result;
}

function generateSyntheticAccessKey(
  cnpj: string,
  model: '55' | '65',
  serie: string,
  number: number,
  fixed?: { aamm: string; code: string },
): string {
  const cleanCnpj = normalizeCnpj(cnpj || '00000000000191').padEnd(14, '0').slice(0, 14);
  const now = new Date();
  const aamm = fixed?.aamm || `${String(now.getUTCFullYear()).slice(-2)}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const paddedSerie = serie.replace(/\D/g, '').padStart(3, '0').slice(-3);
  const paddedNum = String(number).padStart(9, '0').slice(-9);
  const randomCode = fixed?.code || crypto.randomInt(10000000, 99999999).toString();
  const base43 = `35${aamm}${cleanCnpj}${model}${paddedSerie}${paddedNum}1${randomCode}`.slice(0, 43);
  const dv = computeNfeAccessKeyDv(base43);
  return `${base43}${dv}`;
}

function buildMinimalXml(doc: {
  provider: FiscalProviderKey;
  model: '55' | '65';
  serie: string;
  number: number;
  accessKey: string;
  protocol: string;
  environment: FiscalEnvironment;
  issuerCnpj: string;
  customerName: string;
  customerDocument: string;
  totalBrl: number;
  items: FiscalEmissionItem[];
}): string {
  const tpAmb = doc.environment === 'producao' ? '1' : '2';
  const itemsXml = doc.items
    .map(
      (item, idx) =>
        `<det nItem="${idx + 1}"><prod><xProd>${escapeXml(item.name)}</xProd><NCM>${escapeXml(
          item.ncm.replace(/\D/g, '').padEnd(8, '0').slice(0, 8),
        )}</NCM><CFOP>${escapeXml(item.cfop || '5102')}</CFOP><uCom>${escapeXml(
          item.unit || 'UN',
        )}</uCom><qCom>${item.qty.toFixed(4)}</qCom><vUnCom>${item.unitPrice.toFixed(
          2,
        )}</vUnCom><vProd>${(item.itemTotalBrl ?? item.qty * item.unitPrice).toFixed(2)}</vProd></prod></det>`,
    )
    .join('');

  const cleanDestDoc = normalizeCpfOrCnpj(doc.customerDocument || '');
  const destDocTag =
    cleanDestDoc.length === 14
      ? `<CNPJ>${cleanDestDoc}</CNPJ>`
      : cleanDestDoc.length === 11
        ? `<CPF>${cleanDestDoc}</CPF>`
        : '';

  const issuerCnpjClean = normalizeCnpj(doc.issuerCnpj || '00000000000191');

  return `<?xml version="1.0" encoding="UTF-8"?><nfeProc versao="4.00" xmlns="http://www.portalfiscal.inf.br/nfe"><NFe><infNFe Id="NFe${doc.accessKey}" versao="4.00"><ide><mod>${doc.model}</mod><serie>${Number(
    doc.serie || 1,
  )}</serie><nNF>${doc.number}</nNF><tpAmb>${tpAmb}</tpAmb></ide><emit><CNPJ>${issuerCnpjClean}</CNPJ></emit><dest>${destDocTag}<xNome>${escapeXml(doc.customerName || 'CONSUMIDOR FINAL')}</xNome></dest>${itemsXml}<total><ICMSTot><vNF>${doc.totalBrl.toFixed(
    2,
  )}</vNF></ICMSTot></total></infNFe></NFe><protNFe versao="4.00"><infProt><chNFe>${
    doc.accessKey
  }</chNFe><nProt>${doc.protocol}</nProt><cStat>100</cStat><xMotivo>Autorizado via ${doc.provider.toUpperCase()}</xMotivo></infProt></protNFe></nfeProc>`;
}

function escapeXml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Gera um PDF mínimo com os dados da nota, exclusivamente para a loja de demonstração.
 */
function buildDemoDanfePdf(doc: {
  model: '55' | '65';
  serie: string;
  number: number;
  accessKey: string;
  protocol: string;
  provider: FiscalProviderKey;
  customerName: string;
  totalBrl: number;
  issuedAt: string;
}): Buffer {
  const title = doc.model === '65' ? 'DANFE NFC-e - Documento Auxiliar' : 'DANFE NF-e - Documento Auxiliar';
  const lines = [
    title,
    `Provedor Fiscal: ${doc.provider.toUpperCase()}`,
    `Modelo: ${doc.model} | Serie: ${doc.serie} | Numero: ${doc.number}`,
    `Chave de Acesso: ${doc.accessKey}`,
    `Protocolo SEFAZ: ${doc.protocol || 'Pendente'}`,
    `Destinatario: ${(doc.customerName || 'Consumidor Final').replace(/[()\\]/g, ' ')}`,
    `Valor Total: R$ ${Number(doc.totalBrl || 0).toFixed(2)}`,
    `Emissao: ${doc.issuedAt || new Date().toISOString()}`,
  ];
  const textCommands = lines
    .map((line, idx) => `BT /F1 ${idx === 0 ? 14 : 10} Tf 48 ${760 - idx * 22} Td (${line.replace(/[^\x20-\x7E]/g, ' ')}) Tj ET`)
    .join('\n');
  const stream = `${textCommands}\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}endstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, idx) => {
    const offset = Buffer.byteLength(pdf, 'utf8');
    pdf += `${idx + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xrefAt = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF`;
  return Buffer.from(pdf, 'utf8');
}

function buildDemoInboundNotes(provider: FiscalProviderKey, issuerSeedCnpj: string): InboundDfeDocument[] {
  // Chaves fixas: a mesma nota de exemplo não pode se multiplicar a cada consulta.
  const key1 = generateSyntheticAccessKey('11222333000181', '55', '001', 48219, { aamm: '2601', code: '10048219' });
  const key2 = generateSyntheticAccessKey('44555666000199', '55', '002', 9104, { aamm: '2601', code: '10009104' });
  const xml1 = buildMinimalXml({
    provider,
    model: '55',
    serie: '001',
    number: 48219,
    accessKey: key1,
    protocol: `13526${crypto.randomInt(100000000, 999999999)}`,
    environment: 'homologacao',
    issuerCnpj: '11222333000181',
    customerName: `Loja Destinataria ${maskCnpj(issuerSeedCnpj)}`,
    customerDocument: issuerSeedCnpj,
    totalBrl: 3420.5,
    items: [
      { name: 'Racao Golden Formula Caes Adultos 15kg', ncm: '23091000', cfop: '5102', unit: 'SC', qty: 18, unitPrice: 135.5 },
      { name: 'Antipulgas NexGard 10 a 25kg cx c/ 3', ncm: '30049099', cfop: '5102', unit: 'CX', qty: 10, unitPrice: 98.15 },
    ],
  });
  const cleanDestCnpj = normalizeCnpj(issuerSeedCnpj).padEnd(14, '0').slice(0, 14);
  return [
    {
      id: `dfe_${key1.slice(-12)}`,
      accessKey: key1,
      nsu: '000000000000142',
      issuerName: 'Distribuidora AgroPet Brasil Ltda',
      issuerCnpjMasked: maskCnpj('11222333000181'),
      destinationCnpj: cleanDestCnpj,
      number: '48219',
      serie: '001',
      issuedAt: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
      totalBrl: 3420.5,
      manifestStatus: 'pendente',
      xmlAvailable: true,
      xmlContent: xml1,
      importedToStock: false,
      provider,
    },
    {
      id: `dfe_${key2.slice(-12)}`,
      accessKey: key2,
      nsu: '000000000000143',
      issuerName: 'Nutricao Rural & Sementes S/A',
      issuerCnpjMasked: maskCnpj('44555666000199'),
      destinationCnpj: cleanDestCnpj,
      number: '9104',
      serie: '002',
      issuedAt: new Date(Date.now() - 172_800_000).toISOString().slice(0, 10),
      totalBrl: 1890.0,
      manifestStatus: 'ciencia',
      xmlAvailable: true,
      xmlContent: buildMinimalXml({
        provider,
        model: '55',
        serie: '002',
        number: 9104,
        accessKey: key2,
        protocol: `13526${crypto.randomInt(100000000, 999999999)}`,
        environment: 'homologacao',
        issuerCnpj: '44555666000199',
        customerName: `Loja Destinataria ${maskCnpj(issuerSeedCnpj)}`,
        customerDocument: issuerSeedCnpj,
        totalBrl: 1890.0,
        items: [
          { name: 'Sal Mineral Bovino 30kg', ncm: '23099090', cfop: '5102', unit: 'SC', qty: 30, unitPrice: 63.0 },
        ],
      }),
      importedToStock: false,
      provider,
    },
  ];
}

abstract class BaseHttpFiscalAdapter implements IFiscalProvider {
  abstract readonly providerKey: FiscalProviderKey;
  abstract readonly endpoints: FiscalEndpointMap;
  protected readonly config: FiscalAdapterConfig;

  constructor(config: FiscalAdapterConfig) {
    this.config = config;
  }

  protected abstract resolveBaseUrl(): string;
  protected abstract resolveAuthHeaders(): Record<string, string>;

  get supportsLookupByReference(): boolean {
    return true;
  }

  /** Contrato lido na documentação oficial: separa preço e IBS/CBS (2027) e emite nota de entrada. */
  protected readonly hasConfirmedContract: boolean = false;

  assertReady(input?: FiscalEmissionInput): void {
    if (this.config.isDemo) return;
    this.assertLiveConfigured();
    if (input?.isEntry && !this.hasConfirmedContract) {
      throw new FiscalError(
        422,
        'FISCAL_RETURN_ENTRY_NOT_SUPPORTED',
        `A nota de entrada por devolução de cliente só está disponível pela API oficial da Notaas; o contrato da ${this.providerKey.toUpperCase()} não foi confirmado.`,
      );
    }
    if (
      input?.taxRegime === 'regime_regular' &&
      !this.hasConfirmedContract &&
      resolveTaxYear(getCalendarDateSaoPaulo(), input.isReturn ? input.referenceAccessKey : undefined) >=
        FIRST_FULL_CBS_YEAR
    ) {
      throw new FiscalError(
        422,
        'FISCAL_REGULAR_2027_NOT_SUPPORTED',
        `A partir de ${FIRST_FULL_CBS_YEAR}, a nota do regime regular soma IBS e CBS ao total, e o contrato da ${this.providerKey.toUpperCase()} para isso não foi confirmado. Use a API oficial da Notaas no Hub Fiscal.`,
      );
    }
  }

  /** Chave recusada é problema de configuração da loja, nunca rejeição da SEFAZ. */
  protected authError(status: number): FiscalError {
    return new FiscalError(
      503,
      'FISCAL_PROVIDER_AUTH',
      `A ${this.providerKey.toUpperCase()} recusou a chave de API (HTTP ${status}). Confira a credencial e o ambiente no Hub Fiscal e reenvie.`,
      { recoverable: true },
    );
  }

  protected assertLiveConfigured(): { baseUrl: string; headers: Record<string, string> } {
    const baseUrl = this.resolveBaseUrl().replace(/\/+$/, '');
    const headers = this.resolveAuthHeaders();
    if (!baseUrl) {
      throw new FiscalError(
        400,
        'FISCAL_PROVIDER_URL_INVALID',
        `URL base do provedor ${this.providerKey.toUpperCase()} não configurada para o ambiente ${this.config.environment}.`,
      );
    }
    if (!headers.Authorization && !headers['x-api-key']) {
      throw new FiscalError(
        400,
        'FISCAL_CREDENTIALS_MISSING',
        `Credencial (API Key / Token) do provedor ${this.providerKey.toUpperCase()} não configurada. Informe a chave no Hub Fiscal ou nas variáveis de ambiente.`,
      );
    }
    return { baseUrl, headers };
  }

  protected async requestJson<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<T> {
    const { baseUrl, headers } = this.assertLiveConfigured();
    const url = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const timeoutMs = Math.max(250, Number(process.env.FISCAL_HTTP_TIMEOUT_MS || 20_000));

    let res: globalThis.Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...headers,
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey, 'X-Idempotency-Key': idempotencyKey } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (fetchErr) {
      const err = new Error(
        `Instabilidade ou timeout ao comunicar com ${this.providerKey.toUpperCase()}: ${
          fetchErr instanceof Error ? fetchErr.message : 'falha de rede'
        }`,
      );
      (err as Error & { statusCode?: number; code?: string; recoverable?: boolean; sefazCode?: string }).statusCode = 503;
      (err as Error & { code?: string }).code = 'FISCAL_PROVIDER_TIMEOUT';
      (err as Error & { recoverable?: boolean }).recoverable = true;
      (err as Error & { sefazCode?: string }).sefazCode = '999';
      throw err;
    }

    const rawText = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    } catch {
      parsed = { rawMessage: rawText.slice(0, 240) };
    }

    if (res.status === 401 || res.status === 403) throw this.authError(res.status);

    if (!res.ok) {
      const cStat = parsed.cStat ?? parsed.codigoStatus ?? parsed.sefazCode ?? parsed.code;
      const xMotivo = parsed.xMotivo ?? parsed.message ?? parsed.error ?? parsed.rawMessage ?? rawText.slice(0, 180);
      const isServerError = res.status >= 500 || res.status === 408 || res.status === 429;
      const err = new Error(
        mapSefazRejection(
          typeof cStat === 'string' || typeof cStat === 'number' ? cStat : String(res.status),
          typeof xMotivo === 'string' ? xMotivo : `Erro HTTP ${res.status}`,
        ),
      );
      (err as Error & {
        statusCode?: number;
        sefazCode?: string;
        sefazMessage?: string;
        recoverable?: boolean;
        code?: string;
      }).statusCode = isServerError ? 503 : res.status === 404 ? 404 : 422;
      (err as Error & { sefazCode?: string }).sefazCode = String(cStat || res.status);
      (err as Error & { sefazMessage?: string }).sefazMessage = typeof xMotivo === 'string' ? xMotivo : `Erro HTTP ${res.status}`;
      if (isServerError) {
        (err as Error & { recoverable?: boolean }).recoverable = true;
        (err as Error & { code?: string }).code = 'FISCAL_PROVIDER_UNAVAILABLE';
        // Nestes a falha pode ter vindo depois de a nota ser aceita; 408, 429 e 503 recusam antes de processar.
        (err as Error & { ambiguous?: boolean }).ambiguous = ![408, 429, 503].includes(res.status);
      } else if (res.status === 404) {
        (err as Error & { code?: string }).code = 'FISCAL_PROVIDER_NOT_FOUND';
      }
      throw err;
    }

    return parsed as T;
  }

  protected async requestBinary(path: string, accept: string): Promise<{ buffer: Buffer; contentType: string }> {
    const { baseUrl, headers } = this.assertLiveConfigured();
    const url = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    let res: globalThis.Response;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: { Accept: accept, ...headers },
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new FiscalError(502, 'FISCAL_PROVIDER_TIMEOUT', `A ${this.providerKey.toUpperCase()} não respondeu ao pedido do arquivo fiscal.`);
    }
    if (res.status === 401 || res.status === 403) throw this.authError(res.status);
    if (!res.ok) {
      throw new FiscalError(
        res.status >= 500 ? 502 : 404,
        'FISCAL_FILE_UNAVAILABLE',
        `Não foi possível baixar o arquivo fiscal (${this.providerKey.toUpperCase()} HTTP ${res.status}).`,
      );
    }
    const arr = await res.arrayBuffer();
    return {
      buffer: Buffer.from(arr),
      contentType: res.headers.get('content-type') || accept,
    };
  }

  async syncCompany(input: {
    cnpj: string;
    razaoSocial: string;
    nomeFantasia: string;
    stateRegistration: string;
    uf: string;
    taxRegime: TaxRegime;
    crt: '1' | '3';
    cscId?: string;
    cscToken?: string;
    nfceSerie: string;
    nfeSerie: string;
  }): Promise<{ companyId: string; status: 'synced' | 'demo'; message: string }> {
    if (this.config.isDemo) {
      return {
        companyId: `${this.providerKey}_demo_${this.config.storeId}`,
        status: 'demo',
        message: `Empresa sincronizada em modo demonstração (${this.providerKey.toUpperCase()}).`,
      };
    }

    const normalizedCnpj = normalizeCnpj(input.cnpj);
    const payload =
      this.providerKey === 'nnotas'
        ? {
            cnpj: normalizedCnpj,
            razao_social: input.razaoSocial,
            nome_fantasia: input.nomeFantasia || input.razaoSocial,
            inscricao_estadual: input.stateRegistration,
            uf: input.uf,
            crt: input.crt,
            ...(input.cscId ? { csc_id: input.cscId } : {}),
            ...(input.cscToken ? { csc_token: input.cscToken } : {}),
            serie_nfce: input.nfceSerie,
            serie_nfe: input.nfeSerie,
            ambiente: this.config.environment,
          }
        : {
            cnpj: normalizedCnpj,
            legalName: input.razaoSocial,
            tradeName: input.nomeFantasia || input.razaoSocial,
            stateRegistration: input.stateRegistration,
            uf: input.uf,
            taxRegime: input.taxRegime,
            crt: input.crt,
            ...(input.cscId ? { cscId: input.cscId } : {}),
            ...(input.cscToken ? { cscToken: input.cscToken } : {}),
            nfceSerie: input.nfceSerie,
            nfeSerie: input.nfeSerie,
            environment: this.config.environment === 'producao' ? 'production' : 'homologation',
          };

    const data = await this.requestJson<Record<string, unknown>>('POST', this.endpoints.syncCompany, payload);
    const companyId = String(data.id || data.companyId || data.empresa_id || this.config.companyId || `${this.providerKey}_${this.config.storeId}`);
    return {
      companyId,
      status: 'synced',
      message: `Empresa sincronizada com ${this.providerKey.toUpperCase()} (${this.config.environment}).`,
    };
  }

  async uploadCertificate(input: {
    companyId: string;
    pfxBase64: string;
    password: string;
    subject?: string;
    validUntil?: string;
  }): Promise<{
    thumbprint: string;
    subject: string;
    validUntil: string;
    status: 'valid' | 'expiring_soon' | 'expired';
  }> {
    const cleanB64 = input.pfxBase64.replace(/^data:[^;]+;base64,/, '').trim();
    const rawBuf = Buffer.from(cleanB64, 'base64');
    const thumbprint = crypto.createHash('sha1').update(rawBuf).digest('hex').toUpperCase();
    const subject = input.subject || `Certificado A1 (${this.providerKey.toUpperCase()})`;
    const statusFor = (validUntil: string): 'valid' | 'expiring_soon' | 'expired' => {
      const status = computeCertificateStatus(validUntil, true);
      return status === 'missing' ? 'valid' : status;
    };

    if (this.config.isDemo) {
      const validUntil = input.validUntil || '';
      return { thumbprint, subject, validUntil, status: statusFor(validUntil) };
    }

    const endpoint = this.endpoints.uploadCertificate.replace('{companyId}', encodeURIComponent(input.companyId || this.config.storeId));
    const payload =
      this.providerKey === 'nnotas'
        ? { arquivo_pfx_base64: cleanB64, senha: input.password }
        : { pfxBase64: cleanB64, password: input.password };

    const resp = await this.requestJson<Record<string, unknown>>('POST', endpoint, payload);
    // A validade lida do certificado pelo provedor prevalece sobre a digitada; sem nenhuma, fica em branco.
    const validUntil = firstText(resp.validUntil, resp.valido_ate, input.validUntil).slice(0, 10);
    return {
      thumbprint: String(resp.thumbprint || resp.sha1 || thumbprint),
      subject: String(resp.subject || resp.titular || subject),
      validUntil,
      status: statusFor(validUntil),
    };
  }

  async testConnection(uf: string): Promise<FiscalSefazStatusResult> {
    const started = Date.now();
    const safeUf = (uf || this.config.uf || 'SP').toUpperCase().slice(0, 2);
    if (this.config.isDemo) {
      return {
        ok: true,
        provider: this.providerKey,
        environment: this.config.environment,
        uf: safeUf,
        sefazStatus: 'online',
        cStat: '107',
        message: `Serviço SEFAZ/${safeUf} operacional (Modo Demonstração ${this.providerKey.toUpperCase()}).`,
        latencyMs: Date.now() - started + 18,
        checkedAt: new Date().toISOString(),
        mode: 'demo',
      };
    }

    try {
      const data = await this.requestJson<Record<string, unknown>>('GET', this.endpoints.sefazStatus(safeUf));
      const reported = firstText(data.cStat, data.status_code, data.status);
      const online = reported === '107' || (reported === '' && data.online === true);
      const cStat = /^\d{3}$/.test(reported) ? reported : '';
      const xMotivo = firstText(data.xMotivo, data.message) || (online ? 'Serviço em Operação' : 'O provedor não informou a situação da SEFAZ.');
      return {
        ok: online,
        provider: this.providerKey,
        environment: this.config.environment,
        uf: safeUf,
        sefazStatus: online ? 'online' : 'unstable',
        cStat,
        message: xMotivo,
        latencyMs: Date.now() - started,
        checkedAt: new Date().toISOString(),
        mode: 'live',
      };
    } catch (err) {
      return {
        ok: false,
        provider: this.providerKey,
        environment: this.config.environment,
        uf: safeUf,
        sefazStatus: (err as { code?: string })?.code === 'FISCAL_CREDENTIALS_MISSING' ? 'unconfigured' : 'offline',
        cStat: '',
        message: err instanceof Error ? err.message : 'Falha ao consultar SEFAZ.',
        latencyMs: Date.now() - started,
        checkedAt: new Date().toISOString(),
        mode: 'live',
      };
    }
  }

  async emitDocument(input: FiscalEmissionInput): Promise<FiscalEmissionResult> {
    const envLabel = this.config.isDemo
      ? 'simulator'
      : this.config.environment === 'producao'
        ? 'production'
        : 'homologation';

    if (this.config.isDemo) {
      const accessKey = generateSyntheticAccessKey(
        this.config.cnpj || '00000000000191',
        input.model,
        input.serie,
        input.number,
      );
      const protocol = `13526${crypto.randomInt(100000000, 999999999)}`;
      const xmlContent = buildMinimalXml({
        provider: this.providerKey,
        model: input.model,
        serie: input.serie,
        number: input.number,
        accessKey,
        protocol,
        environment: this.config.environment,
        issuerCnpj: this.config.cnpj || '00000000000191',
        customerName: input.customerName,
        customerDocument: input.customerDocument,
        totalBrl: input.totalBrl,
        items: input.items,
      });
      return {
        document: {
          id: `fdoc_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
          externalId: `${this.providerKey}_demo_${input.externalRef.slice(0, 18)}`,
          externalRef: input.externalRef,
          provider: this.providerKey,
          environment: envLabel,
          model: input.model,
          serie: input.serie,
          number: input.number,
          accessKey,
          protocol,
          status: 'authorized',
          sefazCode: '100',
          sefazMessage: `Autorizado uso da ${input.model === '65' ? 'NFC-e' : 'NF-e'} (Demonstração ${this.providerKey.toUpperCase()})`,
          xmlContent,
          danfeSummary: `${input.model === '65' ? 'NFC-e' : 'NF-e'} #${input.number} Série ${input.serie} · Chave ${accessKey}`,
          issuedAt: new Date().toISOString(),
        },
      };
    }

    const endpoint = input.model === '65' ? this.endpoints.emitNfce : this.endpoints.emitNfe;
    const naturezaOperacao =
      input.operationNature || (input.isReturn ? 'DEVOLUCAO DE MERCADORIA' : 'VENDA DE MERCADORIA');
    const recipientDocNormalized = normalizeCpfOrCnpj(input.customerDocument || '');
    const finalidade = input.isReturn ? 4 : 1;
    // Devolução não tem pagamento: tPag 90 com valor zero.
    const pagamento = input.isReturn
      ? { forma: '90', descricao: 'Sem pagamento', valor: 0 }
      : { forma: mapPaymentMethodToSefazCode(input.paymentMethod), descricao: input.paymentMethod, valor: input.totalBrl };
    const subtotalBrl = input.subtotalBrl ?? input.totalBrl;
    const discountBrl = input.discountBrl ?? 0;
    const freightBrl = input.freightBrl ?? 0;
    const additionsBrl = input.additionsBrl ?? 0;
    const isRegularRegime = input.taxRegime === 'regime_regular';

    const payload =
      this.providerKey === 'nnotas'
        ? stripUndefined({
            referencia_externa: input.externalRef,
            empresa_id: this.config.companyId,
            modelo: input.model,
            serie: input.serie,
            numero: input.number,
            ambiente: this.config.environment,
            natureza_operacao: naturezaOperacao,
            finalidade,
            chave_referenciada: input.referenceAccessKey || undefined,
            destinatario: {
              nome: input.customerName || 'CONSUMIDOR FINAL',
              documento: recipientDocNormalized,
              ie: input.customerStateRegistration || undefined,
              uf: input.customerUf || undefined,
              endereco: input.customerAddress,
            },
            pagamentos: [pagamento],
            valor_produtos: subtotalBrl,
            valor_desconto: discountBrl,
            valor_frete: freightBrl,
            valor_outros: additionsBrl,
            valor_total: input.totalBrl,
            ...(input.ibsCbsTotal ? { totais_ibs_cbs: input.ibsCbsTotal } : {}),
            itens: input.items.map((it, idx) =>
              stripUndefined({
                codigo: it.sku || it.productId || `ITEM-${idx + 1}`,
                descricao: it.name,
                ncm: it.ncm,
                cfop: it.cfop,
                unidade: it.unit,
                quantidade: it.qty,
                valor_unitario: it.unitPrice,
                valor_total: it.itemTotalBrl ?? fromCents(Math.round(it.qty * it.unitPrice * 100)),
                valor_desconto: it.discountBrl || 0,
                ...(isRegularRegime
                  ? { cst: it.csosn || '00', aliquota_icms: it.icmsPercent }
                  : { csosn: it.csosn || '102' }),
                cest: it.cest || undefined,
                ...(it.ibsCbs ? { impostos: { ibsCbs: it.ibsCbs } } : {}),
              }),
            ),
          })
        : stripUndefined({
            externalRef: input.externalRef,
            companyId: this.config.companyId,
            model: input.model,
            serie: input.serie,
            number: input.number,
            environment: this.config.environment === 'producao' ? 'production' : 'homologation',
            naturezaOperacao,
            finalidade,
            chaveReferenciada: input.referenceAccessKey || undefined,
            destinatario: {
              nome: input.customerName || 'CONSUMIDOR FINAL',
              documento: recipientDocNormalized,
              ie: input.customerStateRegistration || undefined,
              uf: input.customerUf || undefined,
              endereco: input.customerAddress,
            },
            pagamentos: [pagamento],
            valorSubtotal: subtotalBrl,
            valorDesconto: discountBrl,
            valorFrete: freightBrl,
            valorOutros: additionsBrl,
            valorTotal: input.totalBrl,
            totais: stripUndefined({
              valorProdutos: subtotalBrl,
              valorDesconto: discountBrl,
              valorFrete: freightBrl,
              valorOutros: additionsBrl,
              valorTotal: input.totalBrl,
              ...(input.ibsCbsTotal ? { ibsCbs: input.ibsCbsTotal } : {}),
            }),
            itens: input.items.map((it, idx) =>
              stripUndefined({
                codigo: it.sku || it.productId || `ITEM-${idx + 1}`,
                descricao: it.name,
                ncm: it.ncm,
                cfop: it.cfop,
                unidade: it.unit,
                quantidade: it.qty,
                valorUnitario: it.unitPrice,
                valorTotal: it.itemTotalBrl ?? fromCents(Math.round(it.qty * it.unitPrice * 100)),
                valorDesconto: it.discountBrl || 0,
                ...(isRegularRegime
                  ? { cst: it.csosn || '00', aliquotaIcms: it.icmsPercent }
                  : { csosn: it.csosn || '102' }),
                cest: it.cest || undefined,
                ...(it.ibsCbs ? { impostos: { ibsCbs: it.ibsCbs } } : {}),
              }),
            ),
          });

    // A chave muda a cada numeração: um reenvio corrigido não pode receber de volta a resposta da nota rejeitada.
    const idempotencyKey = `${input.externalRef}:${input.model}:${input.serie}:${input.number}`;
    const data = await this.requestJson<Record<string, unknown>>('POST', endpoint, payload, idempotencyKey);
    return { document: this.toCanonicalDocument(input, data), rawStatus: firstText(data.status, data.situacao) };
  }

  protected toCanonicalDocument(input: FiscalEmissionInput, data: Record<string, unknown>): CanonicalFiscalDocument {
    const remote = readRemoteDocument(data);
    const status = remote.status || 'processing';
    const { serie, number } = readIssuedNumbering(remote, input);
    return {
      id: `fdoc_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
      externalId: remote.externalId || input.externalRef,
      externalRef: input.externalRef,
      provider: this.providerKey,
      environment: this.config.environment === 'producao' ? 'production' : 'homologation',
      model: input.model,
      serie,
      number,
      accessKey: remote.accessKey,
      protocol: remote.protocol,
      status,
      sefazCode: remote.sefazCode || (status === 'authorized' ? '100' : ''),
      sefazMessage: remote.sefazMessage,
      ...(status === 'rejected' ? { friendlyError: mapSefazRejection(remote.sefazCode, remote.sefazMessage) } : {}),
      xmlContent: remote.xmlContent,
      danfeSummary: `${input.model === '65' ? 'NFC-e' : 'NF-e'} #${number} Série ${serie} · ${remote.accessKey || 'Processando'}`,
      issuedAt: firstText(data.issuedAt, data.data_emissao) || new Date().toISOString(),
    };
  }

  async searchDocuments(filters: FiscalSearchFilters): Promise<CanonicalFiscalDocument[]> {
    if (this.config.isDemo) return [];
    const params = new URLSearchParams();
    if (filters.model) params.set('model', filters.model);
    if (filters.status) params.set('status', filters.status);
    if (filters.startDate) params.set('startDate', filters.startDate);
    if (filters.endDate) params.set('endDate', filters.endDate);
    if (filters.number) params.set('number', filters.number);
    if (filters.chaveAcesso) params.set('accessKey', filters.chaveAcesso);
    if (filters.page) params.set('page', String(filters.page));
    if (filters.pageSize) params.set('pageSize', String(filters.pageSize));
    const qs = params.toString();
    const data = await this.requestJson<Record<string, unknown>>(
      'GET',
      `${this.endpoints.listDocuments}${qs ? `?${qs}` : ''}`,
    );
    const list = Array.isArray(data.items)
      ? data.items
      : Array.isArray(data.data)
        ? data.data
        : Array.isArray(data.notas)
          ? data.notas
          : [];
    return list.map((item) => {
      const r = item as Record<string, unknown>;
      const remote = readRemoteDocument(r);
      return {
        id: remote.externalId || crypto.randomUUID(),
        externalId: remote.externalId,
        externalRef: remote.externalRef,
        provider: this.providerKey,
        environment: this.config.environment === 'producao' ? 'production' : 'homologation',
        model: String(r.model || r.modelo || '65') === '55' ? '55' : '65',
        serie: String(r.serie || '001'),
        number: remote.number || 0,
        accessKey: remote.accessKey,
        protocol: remote.protocol,
        // Sem situação informada a nota não pode ser dada como autorizada.
        status: remote.status || 'processing',
        sefazCode: remote.sefazCode,
        sefazMessage: remote.sefazMessage,
        issuedAt: String(r.issuedAt || r.data_emissao || new Date().toISOString()),
      };
    });
  }

  async getDocumentStatus(idOrKey: string): Promise<Partial<CanonicalFiscalDocument> | null> {
    if (this.config.isDemo) return null;
    try {
      const data = await this.requestJson<Record<string, unknown>>('GET', this.endpoints.getDocument(idOrKey));
      const remote = readRemoteDocument(data);
      const result: Partial<CanonicalFiscalDocument> = {
        externalId: remote.externalId || idOrKey,
        accessKey: remote.accessKey,
        protocol: remote.protocol,
        status: remote.status || 'processing',
        sefazCode: remote.sefazCode,
        sefazMessage: remote.sefazMessage,
      };
      if (result.status === 'rejected') {
        result.friendlyError = mapSefazRejection(remote.sefazCode, remote.sefazMessage);
      }
      if (remote.xmlContent) result.xmlContent = remote.xmlContent;
      if (remote.number) result.number = remote.number;
      return result;
    } catch (err) {
      if (err && typeof err === 'object' && (err as { statusCode?: number }).statusCode === 404) {
        return null;
      }
      throw err;
    }
  }

  async downloadXml(idOrKey: string, fallbackXml?: string): Promise<FiscalBinaryPayload> {
    if (fallbackXml && fallbackXml.trim()) {
      return {
        contentType: 'application/xml; charset=utf-8',
        filename: `nota_${idOrKey.replace(/[^a-zA-Z0-9_-]/g, '')}.xml`,
        buffer: Buffer.from(fallbackXml, 'utf8'),
      };
    }
    if (this.config.isDemo) {
      const xml = `<?xml version="1.0" encoding="UTF-8"?><nota id="${escapeXml(idOrKey)}" />`;
      return {
        contentType: 'application/xml; charset=utf-8',
        filename: `nota_${idOrKey.replace(/[^a-zA-Z0-9_-]/g, '')}.xml`,
        buffer: Buffer.from(xml, 'utf8'),
      };
    }
    const { buffer, contentType } = await this.requestBinary(this.endpoints.downloadXml(idOrKey), 'application/xml');
    if (!buffer || buffer.length === 0) {
      const err = new Error('XML autorizado não disponível no provedor fiscal.');
      (err as Error & { statusCode?: number; code?: string }).statusCode = 404;
      (err as Error & { code?: string }).code = 'FISCAL_XML_UNAVAILABLE';
      throw err;
    }
    return {
      contentType,
      filename: `nota_${idOrKey.replace(/[^a-zA-Z0-9_-]/g, '')}.xml`,
      buffer,
    };
  }

  async downloadPdf(idOrKey: string, fallbackDoc?: FiscalDocument): Promise<FiscalBinaryPayload> {
    if (this.config.isDemo) {
      const pdfBuf = buildDemoDanfePdf({
        model: fallbackDoc?.model || '65',
        serie: fallbackDoc?.serie || '001',
        number: fallbackDoc?.number || 1,
        accessKey: fallbackDoc?.accessKey || idOrKey,
        protocol: fallbackDoc?.protocol || 'DEMO',
        provider: this.providerKey,
        customerName: fallbackDoc?.customerName || 'Consumidor Final',
        totalBrl: fallbackDoc?.totalBrl || 0,
        issuedAt: fallbackDoc?.issuedAt || new Date().toISOString(),
      });
      return {
        contentType: 'application/pdf',
        filename: `danfe_${idOrKey.replace(/[^a-zA-Z0-9_-]/g, '')}.pdf`,
        buffer: pdfBuf,
      };
    }
    const { buffer, contentType } = await this.requestBinary(this.endpoints.downloadPdf(idOrKey), 'application/pdf');
    return {
      contentType,
      filename: `danfe_${idOrKey.replace(/[^a-zA-Z0-9_-]/g, '')}.pdf`,
      buffer,
    };
  }

  async cancelDocument(idOrKey: string, reason: string): Promise<FiscalCancelResult> {
    if (this.config.isDemo) {
      return {
        approved: true,
        protocol: `13526CANC${crypto.randomInt(100000, 999999)}`,
        status: 'canceled',
        sefazCode: '135',
        sefazMessage: 'Evento registrado e vinculado a NF-e',
        message: `Cancelamento homologado em modo demonstração (${this.providerKey.toUpperCase()}).`,
      };
    }
    const payload = this.providerKey === 'nnotas' ? { justificativa: reason } : { reason };
    const data = await this.requestJson<Record<string, unknown>>('POST', this.endpoints.cancelDocument(idOrKey), payload);
    return this.toCancelResult(data);
  }

  protected toCancelResult(data: Record<string, unknown>): FiscalCancelResult {
    const event = readEventResult(data, ['101', '135', '151', '155']);
    const approvedWords = new Set(['canceled', 'cancelled', 'cancelado', 'cancelada', 'authorized', 'autorizado', 'ok', 'success']);
    const approved =
      !event.rejected &&
      (event.approvedByCode ||
        approvedWords.has(event.word) ||
        data.ok === true ||
        data.approved === true ||
        data.success === true);
    if (!approved) {
      const sefazMessage = event.sefazMessage || 'Cancelamento não autorizado pela SEFAZ.';
      return {
        approved: false,
        protocol: event.protocol,
        status: 'rejected',
        sefazCode: event.sefazCode || '999',
        sefazMessage,
        message: mapSefazRejection(event.sefazCode, sefazMessage),
      };
    }
    return {
      approved: true,
      protocol: event.protocol,
      status: 'canceled',
      sefazCode: event.sefazCode || '135',
      sefazMessage: event.sefazMessage || 'Evento de cancelamento homologado na SEFAZ.',
      message: event.sefazMessage || 'Nota fiscal cancelada na SEFAZ.',
    };
  }

  async sendCorrectionLetter(
    idOrKey: string,
    text: string,
    seq: number,
  ): Promise<{ protocol: string; message: string }> {
    if (this.config.isDemo) {
      return {
        protocol: `13526CCE${seq}${crypto.randomInt(10000, 99999)}`,
        message: `Carta de Correção #${seq} registrada em modo demonstração (${this.providerKey.toUpperCase()}).`,
      };
    }
    const payload =
      this.providerKey === 'nnotas'
        ? { correcao: text, sequencia: seq }
        : { text, sequence: seq };
    const data = await this.requestJson<Record<string, unknown>>('POST', this.endpoints.sendCce(idOrKey), payload);
    return this.toCorrectionResult(data, seq);
  }

  protected toCorrectionResult(data: Record<string, unknown>, seq: number): { protocol: string; message: string } {
    const event = assertEventAccepted(data, ['135', '136'], 'FISCAL_CCE_REJECTED', 'Carta de Correção rejeitada pela SEFAZ.');
    return {
      protocol: event.protocol,
      message: event.sefazMessage || `Carta de Correção #${seq} averbada na SEFAZ.`,
    };
  }

  async inutilizeRange(input: {
    model: '55' | '65';
    serie: string;
    startNumber: number;
    endNumber: number;
    reason: string;
  }): Promise<{ approved: boolean; protocol: string; sefazCode?: string; message: string }> {
    if (this.config.isDemo) {
      return {
        approved: true,
        protocol: `13526INUT${crypto.randomInt(100000, 999999)}`,
        sefazCode: '102',
        message: `Faixa ${input.startNumber}–${input.endNumber} (Mod ${input.model}, Série ${input.serie}) inutilizada em modo demonstração.`,
      };
    }
    const payload =
      this.providerKey === 'nnotas'
        ? {
            modelo: input.model,
            serie: input.serie,
            numero_inicial: input.startNumber,
            numero_final: input.endNumber,
            justificativa: input.reason,
          }
        : {
            model: input.model,
            serie: input.serie,
            startNumber: input.startNumber,
            endNumber: input.endNumber,
            reason: input.reason,
          };
    const data = await this.requestJson<Record<string, unknown>>('POST', this.endpoints.inutilize, payload);
    return this.toInutilizeResult(data);
  }

  protected toInutilizeResult(data: Record<string, unknown>) {
    // 563: a SEFAZ já tinha esta mesma faixa inutilizada.
    const event = assertEventAccepted(data, ['102', '563'], 'FISCAL_INUTILIZE_REJECTED', 'Inutilização rejeitada pela SEFAZ.');
    return {
      approved: true,
      protocol: event.protocol,
      sefazCode: event.sefazCode || '102',
      message: event.sefazMessage || 'Numeração inutilizada na SEFAZ.',
    };
  }

  async searchInboundDfe(input: { lastNsu?: string; cnpj: string }): Promise<{
    lastNsu: string;
    maxNsu: string;
    documents: InboundDfeDocument[];
  }> {
    if (this.config.isDemo) {
      const docs = buildDemoInboundNotes(this.providerKey, input.cnpj);
      return {
        lastNsu: '000000000000143',
        maxNsu: '000000000000143',
        documents: docs,
      };
    }
    const params = new URLSearchParams();
    if (input.lastNsu) params.set('lastNsu', input.lastNsu);
    const cleanCnpj = normalizeCnpj(input.cnpj || '');
    if (cleanCnpj) params.set('cnpj', cleanCnpj);
    const data = await this.requestJson<Record<string, unknown>>(
      'GET',
      `${this.endpoints.inboundSearch}?${params.toString()}`,
    );
    // 137 = nenhum documento; 138 = documentos localizados. Qualquer outro cStat é recusa da SEFAZ (ex.: 656).
    assertEventAccepted(data, ['137', '138'], 'FISCAL_INBOUND_REJECTED', 'A SEFAZ recusou a consulta de notas de entrada.');
    const rawList = Array.isArray(data.documents)
      ? data.documents
      : Array.isArray(data.notas)
        ? data.notas
        : [];
    const documents: InboundDfeDocument[] = rawList.map((entry) => {
      const r = entry as Record<string, unknown>;
      const accessKey = normalizeNfeAccessKey(String(r.accessKey || r.chave_acesso || r.chave || ''));
      const rawXml =
        typeof r.xml === 'string' && r.xml.trim()
          ? r.xml
          : typeof r.xmlContent === 'string' && r.xmlContent.trim()
            ? r.xmlContent
            : '';
      const destCnpj = normalizeCnpj(String(r.destinationCnpj || r.destinatario_cnpj || cleanCnpj || ''));
      const doc: InboundDfeDocument = {
        id: `dfe_${accessKey.slice(-12) || crypto.randomUUID().slice(0, 10)}`,
        accessKey,
        nsu: String(r.nsu || '0'),
        issuerName: String(r.issuerName || r.emitente_nome || 'Fornecedor'),
        issuerCnpjMasked: maskCnpj(String(r.issuerCnpj || r.emitente_cnpj || '')),
        ...(destCnpj ? { destinationCnpj: destCnpj } : {}),
        number: String(r.number || r.numero || accessKey.slice(25, 34)),
        serie: String(r.serie || accessKey.slice(22, 25) || '001'),
        issuedAt: String(r.issuedAt || r.data_emissao || new Date().toISOString().slice(0, 10)).slice(0, 10),
        totalBrl: Number(r.totalBrl || r.valor_total || 0),
        manifestStatus: (String(r.manifestStatus || r.manifestacao || 'pendente') as InboundDfeDocument['manifestStatus']),
        xmlAvailable: Boolean(rawXml || r.xmlAvailable === true),
        ...(rawXml ? { xmlContent: rawXml } : {}),
        importedToStock: false,
        provider: this.providerKey,
      };
      return doc;
    });
    return {
      lastNsu: String(data.lastNsu || data.ultNSU || input.lastNsu || '0'),
      maxNsu: String(data.maxNsu || data.maxNSU || data.lastNsu || '0'),
      documents,
    };
  }

  async manifestInboundDfe(input: {
    chave: string;
    eventType: 'ciencia' | 'confirmacao' | 'desconhecimento' | 'nao_realizada';
    justification?: string;
  }): Promise<{ protocol: string; status: InboundDfeDocument['manifestStatus']; message: string }> {
    if (this.config.isDemo) {
      return {
        protocol: `13526MANIF${crypto.randomInt(100000, 999999)}`,
        status: input.eventType,
        message: `Manifestação "${input.eventType}" registrada em modo demonstração (${this.providerKey.toUpperCase()}).`,
      };
    }
    const payload =
      this.providerKey === 'nnotas'
        ? stripUndefined({ tipo_evento: input.eventType, justificativa: input.justification })
        : stripUndefined({ eventType: input.eventType, justification: input.justification });
    const data = await this.requestJson<Record<string, unknown>>(
      'POST',
      this.endpoints.inboundManifest(input.chave),
      payload,
    );
    // 573: o mesmo evento já estava registrado para esta nota.
    const event = assertEventAccepted(data, ['135', '136', '573'], 'FISCAL_MANIFEST_REJECTED', 'Manifestação rejeitada pela SEFAZ.');
    return {
      protocol: event.protocol,
      status: input.eventType,
      message: event.sefazMessage || 'Manifestação registrada na SEFAZ.',
    };
  }

  parseWebhookEvent(payload: Record<string, unknown>, deliveryIdHeader?: string): FiscalWebhookNormalizedEvent {
    const data =
      payload.data && typeof payload.data === 'object'
        ? (payload.data as Record<string, unknown>)
        : payload;
    const rawStatus = data.status ?? data.situacao ?? payload.status;
    const eventType = String(payload.event ?? payload.eventType ?? payload.type ?? rawStatus ?? 'update').trim();
    const remote = readRemoteDocument(data);
    const externalId = remote.externalId || undefined;
    const externalRef = remote.externalRef || undefined;
    const accessKey = remote.accessKey || undefined;
    const protocol = remote.protocol || undefined;
    const sefazCode = remote.sefazCode || undefined;
    // Sem situação no corpo, vale o nome do evento ("nfe.issued", "nfce.cancelled").
    const eventWord = eventType.toLowerCase().split('.').pop() || '';
    const status = resolveDocStatus(rawStatus ?? (STATUS_WORDS[eventWord] ? eventWord : undefined), sefazCode);
    const timestamp = String(payload.timestamp ?? payload.createdAt ?? data.updatedAt ?? '');

    // F16: prioriza ID único de entrega/evento; nunca usa apenas o ID do documento como chave de deduplicação
    const explicitEventId = String(
      deliveryIdHeader ||
        payload.deliveryId ||
        payload.delivery_id ||
        payload.eventId ||
        payload.event_id ||
        payload.webhookId ||
        payload.webhook_id ||
        '',
    ).trim();

    const fallbackFingerprint = crypto
      .createHash('sha256')
      .update(
        [
          this.providerKey,
          eventType,
          externalId || '',
          externalRef || '',
          accessKey || '',
          String(rawStatus || ''),
          protocol || '',
          sefazCode || '',
          timestamp,
        ].join('|'),
      )
      .digest('hex')
      .slice(0, 32);

    return {
      eventId: explicitEventId || `${this.providerKey}_evt_${fallbackFingerprint}`,
      provider: this.providerKey,
      storeId: typeof (payload.storeId ?? data.storeId) === 'string' ? String(payload.storeId ?? data.storeId) : undefined,
      externalId,
      externalRef,
      accessKey,
      status,
      protocol,
      sefazCode,
      sefazMessage: remote.sefazMessage || undefined,
      xmlContent: remote.xmlContent || undefined,
    };
  }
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

export class NotaasFiscalAdapter extends BaseHttpFiscalAdapter {
  readonly providerKey: FiscalProviderKey = 'notaas';
  readonly endpoints: FiscalEndpointMap = NOTAAS_ENDPOINTS;

  protected resolveBaseUrl(): string {
    return resolveNotaasTarget(notaasConfiguredUrl(this.config.environment)).baseUrl;
  }

  protected resolveAuthHeaders(): Record<string, string> {
    const apiKey = (this.config.apiKey || process.env.NOTAAS_ORG_API_KEY || '').trim();
    if (!apiKey) return {};
    return {
      Authorization: `Bearer ${apiKey}`,
      'x-api-key': apiKey,
    };
  }
}

function notaasConfiguredUrl(environment: FiscalEnvironment): string | undefined {
  return environment === 'producao'
    ? process.env.NOTAAS_BASE_URL || process.env.NOTAAS_API_BASE_URL
    : process.env.NOTAAS_HOMOLOG_URL || process.env.NOTAAS_API_BASE_URL;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** API pública da Notaas. Empresa, certificado, CSC, série e ambiente pertencem ao projeto dono da chave. */
export class NotaasPlatformAdapter extends NotaasFiscalAdapter {
  readonly endpoints: FiscalEndpointMap = NOTAAS_PLATFORM_ENDPOINTS;
  protected readonly hasConfirmedContract = true;

  protected resolveAuthHeaders(): Record<string, string> {
    const apiKey = (this.config.apiKey || process.env.NOTAAS_ORG_API_KEY || '').trim();
    return apiKey ? { 'x-api-key': apiKey } : {};
  }

  /** A API não documenta busca por referência nem chave de idempotência. */
  get supportsLookupByReference(): boolean {
    return false;
  }

  assertReady(input?: FiscalEmissionInput): void {
    super.assertReady(input);
    if (input) buildNotaasEmissionBody(input);
  }

  private unsupported(what: string): FiscalError {
    return new FiscalError(
      422,
      'FISCAL_OPERATION_NOT_SUPPORTED',
      `${what} pela API da Notaas não está disponível com a chave do projeto. Faça isso no painel da Notaas.`,
    );
  }

  private invoicePath(id: string, suffix: string): string {
    return `/api/v1/nfe/invoices/${encodeURIComponent(id)}/${suffix}`;
  }

  async syncCompany(): Promise<never> {
    throw this.unsupported('O cadastro da empresa (CNPJ, IE, CSC, série e ambiente)');
  }

  async uploadCertificate(): Promise<never> {
    throw this.unsupported('O envio do certificado A1');
  }

  /**
   * `GET /recebidas` pagina por cursor opaco, guardado com prefixo para não se confundir com um NSU de outro contrato.
   * Cada consulta avança até 3 páginas; a seguinte continua do ponto em que esta parou.
   */
  async searchInboundDfe(input: { lastNsu?: string; cnpj: string }) {
    const PREFIX = 'cursor:';
    const PAGE_SIZE = 50;
    let cursor = input.lastNsu?.startsWith(PREFIX) ? input.lastNsu.slice(PREFIX.length) : '';
    const documents: InboundDfeDocument[] = [];
    for (let page = 0; page < 3; page += 1) {
      const params = new URLSearchParams({ tipo: 'nfe', limite: String(PAGE_SIZE), ...(cursor ? { cursor } : {}) });
      const data = await this.requestJson<Record<string, unknown>>('GET', `/api/v1/recebidas?${params.toString()}`);
      const entries = Array.isArray(data.items) ? data.items : [];
      for (const entry of entries) {
        const parsed = toNotaasInboundDocument(entry);
        if (!parsed) continue;
        const { issuerDocument, ...doc } = parsed;
        documents.push({ ...doc, issuerCnpjMasked: maskCnpj(issuerDocument) });
      }
      const next = typeof data.nextCursor === 'string' ? data.nextCursor : '';
      if (!next || next === cursor) break;
      cursor = next;
      if (entries.length < PAGE_SIZE) break;
    }
    const position = cursor ? `${PREFIX}${cursor}` : '0';
    return { lastNsu: position, maxNsu: position, documents };
  }

  async downloadInboundXml(accessKey: string): Promise<string> {
    const { buffer } = await this.requestBinary(`/api/v1/recebidas/nfe/${encodeURIComponent(accessKey)}/xml`, 'application/xml');
    return buffer.toString('utf8');
  }

  async manifestInboundDfe(input: {
    chave: string;
    eventType: 'ciencia' | 'confirmacao' | 'desconhecimento' | 'nao_realizada';
    justification?: string;
  }) {
    const data = await this.requestJson<Record<string, unknown>>(
      'POST',
      `/api/v1/recebidas/nfe/${encodeURIComponent(input.chave)}/eventos`,
      {
        tpEvento: MANIFEST_EVENT_CODES[input.eventType],
        detEvento: input.eventType === 'nao_realizada' ? { xJust: input.justification } : {},
      },
    );
    // 573: o mesmo evento já estava registrado para esta nota.
    const event = assertEventAccepted(data, ['135', '136', '573'], 'FISCAL_MANIFEST_REJECTED', 'Manifestação rejeitada pela SEFAZ.');
    if (!event.approvedByCode) {
      return {
        protocol: '',
        status: 'pendente' as const,
        message: 'Manifestação enviada. A SEFAZ ainda não respondeu: consulte as notas de novo em alguns minutos.',
      };
    }
    return {
      protocol: event.protocol,
      status: input.eventType,
      message: event.sefazCode === '573' ? 'Esta manifestação já estava registrada na SEFAZ.' : event.sefazMessage || 'Manifestação registrada na SEFAZ.',
    };
  }

  async searchDocuments(): Promise<CanonicalFiscalDocument[]> {
    return [];
  }

  async testConnection(uf: string): Promise<FiscalSefazStatusResult> {
    const started = Date.now();
    const base = {
      provider: this.providerKey,
      environment: this.config.environment,
      uf: (uf || this.config.uf || '').toUpperCase().slice(0, 2),
      cStat: '',
      checkedAt: new Date().toISOString(),
      mode: 'live' as const,
    };
    try {
      await this.requestJson('GET', '/api/v1/webhooks/endpoints');
      return {
        ...base,
        ok: true,
        sefazStatus: 'online',
        message: 'Chave aceita pela Notaas. A situação da SEFAZ só aparece na resposta de cada emissão.',
        latencyMs: Date.now() - started,
      };
    } catch (err) {
      return {
        ...base,
        ok: false,
        sefazStatus: (err as { code?: string })?.code === 'FISCAL_CREDENTIALS_MISSING' ? 'unconfigured' : 'offline',
        message: err instanceof Error ? err.message : 'Falha ao consultar a Notaas.',
        latencyMs: Date.now() - started,
      };
    }
  }

  async emitDocument(input: FiscalEmissionInput): Promise<FiscalEmissionResult> {
    const accepted = await this.requestJson<Record<string, unknown>>('POST', '/api/v1/nfe/emitir', buildNotaasEmissionBody(input));
    let document = this.toCanonicalDocument(input, accepted);
    const invoiceId = readRemoteDocument(accepted).externalId;
    if (!invoiceId) {
      throw new FiscalError(503, 'FISCAL_PROVIDER_TIMEOUT', 'A Notaas aceitou o envio sem devolver o identificador da nota.', { recoverable: true });
    }
    // A SEFAZ costuma responder em poucos segundos; depois disso a nota segue "processando" até o webhook ou a consulta.
    const interval = Math.max(1, Number(process.env.FISCAL_EMIT_POLL_INTERVAL_MS || 1_000));
    for (let attempt = 0; attempt < 5 && document.status === 'processing'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, interval));
      try {
        const current = await this.requestJson<Record<string, unknown>>('GET', this.invoicePath(invoiceId, 'status'));
        document = this.toCanonicalDocument(input, { ...current, invoiceId });
      } catch {
        // O envio já foi aceito: falha na consulta não desfaz a emissão.
        break;
      }
    }
    return { document, rawStatus: document.status };
  }

  async getDocumentStatus(idOrKey: string): Promise<Partial<CanonicalFiscalDocument> | null> {
    if (!UUID_RE.test(idOrKey)) return null;
    return super.getDocumentStatus(idOrKey);
  }

  async cancelDocument(idOrKey: string, reason: string): Promise<FiscalCancelResult> {
    const data = await this.requestJson<Record<string, unknown>>('POST', '/api/v1/nfe/cancelar', {
      invoiceId: idOrKey,
      motivo: reason.slice(0, 255),
    });
    const event = readEventResult(data, ['101', '135', '151', '155']);
    if (event.rejected || event.approvedByCode || STATUS_WORDS[event.word] === 'canceled') return this.toCancelResult(data);
    return {
      approved: false,
      pending: true,
      protocol: '',
      status: 'authorized',
      message: 'Cancelamento enviado. A nota muda para cancelada quando a SEFAZ confirmar.',
    };
  }

  async sendCorrectionLetter(idOrKey: string, text: string, seq: number): Promise<{ protocol: string; message: string }> {
    const data = await this.requestJson<Record<string, unknown>>('POST', this.invoicePath(idOrKey, 'correcao'), { correcao: text });
    return this.toCorrectionResult(data, seq);
  }

  async inutilizeRange(input: { model: '55' | '65'; serie: string; startNumber: number; endNumber: number; reason: string }) {
    const data = await this.requestJson<Record<string, unknown>>('POST', '/api/v1/nfe/inutilizar', {
      modelo: Number(input.model),
      serie: Number(normalizeSerieKey(input.serie)),
      nNFIni: input.startNumber,
      nNFFin: input.endNumber,
      justificativa: input.reason,
    });
    return this.toInutilizeResult(data);
  }
}

export class NNotasFiscalAdapter extends BaseHttpFiscalAdapter {
  readonly providerKey: FiscalProviderKey = 'nnotas';
  readonly endpoints: FiscalEndpointMap = NNOTAS_ENDPOINTS;

  protected resolveBaseUrl(): string {
    if (this.config.environment === 'producao') {
      return (process.env.NNOTAS_BASE_URL || 'https://api.nnotas.com.br').trim();
    }
    return (process.env.NNOTAS_HOMOLOG_URL || 'https://homolog.api.nnotas.com.br').trim();
  }

  protected resolveAuthHeaders(): Record<string, string> {
    const apiKey = (this.config.apiKey || process.env.NNOTAS_API_KEY || '').trim();
    if (!apiKey) return {};
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      'x-api-key': apiKey,
    };
    if (this.config.apiSecret) {
      headers['x-api-secret'] = this.config.apiSecret;
    }
    return headers;
  }
}

export function createFiscalProvider(
  providerKey: FiscalProviderKey,
  config: Omit<FiscalAdapterConfig, 'provider'>,
): IFiscalProvider {
  if (providerKey === 'nnotas') {
    return new NNotasFiscalAdapter({ ...config, provider: 'nnotas' });
  }
  // A loja de demonstração simula tudo localmente e não depende do contrato.
  const platform =
    !config.isDemo && resolveNotaasTarget(notaasConfiguredUrl(config.environment)).contract === 'platform';
  return platform
    ? new NotaasPlatformAdapter({ ...config, provider: 'notaas' })
    : new NotaasFiscalAdapter({ ...config, provider: 'notaas' });
}

interface StoredInutilizedRange {
  model: '55' | '65';
  serie: string;
  startNumber: number;
  endNumber: number;
  protocol: string;
  reason: string;
  createdAt: string;
  /** Homologação e produção têm numerações independentes. Ausente em faixas antigas: vale para os dois. */
  environment?: FiscalEnvironment;
}

interface StoredFiscalSettingsDoc {
  provider?: FiscalProviderKey;
  environment?: FiscalEnvironment;
  companyId?: string;
  razaoSocial?: string;
  nomeFantasia?: string;
  stateRegistration?: string;
  uf?: string;
  taxRegime?: TaxRegime;
  crt?: '1' | '3';
  nfceSerie?: string;
  nfceNextNumber?: number;
  nfeSerie?: string;
  nfeNextNumber?: number;
  cscId?: string;
  certificateSubject?: string;
  certificateValidUntil?: string;
  certificateThumbprint?: string;
  certificateInstalled?: boolean;
  lastInboundNsu?: string;
  /** Primeiro dia em que as notas recebidas passaram a ser capturadas; as anteriores não entram sozinhas no estoque. */
  inboundStartDate?: string;
  autoIntegrateInboundNfe?: boolean;
  taxAreaRules?: TaxAreaRule[];
  inutilizedRanges?: StoredInutilizedRange[];
  updatedAtIso?: string;
}

interface StoredEmissionLockDoc {
  state: 'in_flight' | 'completed' | 'failed_recoverable';
  externalRef: string;
  model: '55' | '65';
  serie: string;
  allocatedNumber: number;
  docId: string;
  status?: FiscalDocumentStatus;
  lastPayloadHash: string;
  attemptCount: number;
  startedAtMs: number;
  lastError?: string;
  /** O envio ficou sem resposta: a nota pode ou não existir no provedor. */
  unconfirmed?: boolean;
  /** Nota já transmitida que não pôde ser gravada: a repetição grava esta mesma, sem enviar outra. */
  transmitted?: FiscalDocument;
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

function computeEmissionPayloadHash(params: {
  model: '55' | '65';
  customerName: string;
  customerDocument: string;
  customerUf?: string;
  paymentMethod: string;
  subtotalCents: number;
  discountCents: number;
  freightCents: number;
  additionsCents: number;
  totalCents: number;
  operationNature?: string;
  isReturn?: boolean;
  referenceAccessKey?: string;
  customerStateRegistration?: string;
  customerAddress?: FiscalRecipientAddress;
  taxRegime: TaxRegime;
  items: Array<Partial<FiscalEmissionItem>>;
}): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(params))
    .digest('hex');
}

function verifyWebhookAuth(params: {
  provider: FiscalProviderKey;
  signatureHeader?: string;
  secretHeader?: string;
  rawBody?: Buffer;
  payload: Record<string, unknown>;
}): void {
  const providerEnvKey =
    params.provider === 'nnotas' ? process.env.NNOTAS_WEBHOOK_SECRET : process.env.NOTAAS_WEBHOOK_SECRET;
  const expectedSecret = String(providerEnvKey || process.env.FISCAL_WEBHOOK_SECRET || '').trim();

  // F14: jamais aceitar webhooks anônimos quando o segredo não estiver configurado
  if (!expectedSecret) {
    const err = new Error('Segredo de webhook fiscal não configurado no servidor.');
    (err as Error & { statusCode?: number; code?: string }).statusCode = 401;
    (err as Error & { code?: string }).code = 'WEBHOOK_SECRET_NOT_CONFIGURED';
    throw err;
  }

  // F15: valida HMAC-SHA256 sobre o corpo bruto com comparação em tempo constante
  const sigHeader = String(params.signatureHeader || '').trim();
  if (sigHeader) {
    const rawBuf =
      params.rawBody && Buffer.isBuffer(params.rawBody)
        ? params.rawBody
        : Buffer.from(JSON.stringify(params.payload || {}), 'utf8');

    let providedHex = sigHeader;
    let timestampPrefix = '';
    if (sigHeader.toLowerCase().startsWith('sha256=')) {
      providedHex = sigHeader.slice(7).trim();
    } else if (sigHeader.includes('v1=')) {
      const parts = sigHeader.split(',').map((p) => p.trim());
      const tPart = parts.find((p) => p.startsWith('t='));
      const v1Part = parts.find((p) => p.startsWith('v1='));
      timestampPrefix = tPart ? tPart.slice(2).trim() : '';
      providedHex = v1Part ? v1Part.slice(3).trim() : '';
    }

    if (!/^[0-9a-f]{64}$/i.test(providedHex)) {
      const err = new Error('Assinatura HMAC-SHA256 do webhook fiscal malformada.');
      (err as Error & { statusCode?: number; code?: string }).statusCode = 401;
      (err as Error & { code?: string }).code = 'INVALID_WEBHOOK_SIGNATURE';
      throw err;
    }

    const providedBuf = Buffer.from(providedHex.toLowerCase(), 'hex');
    const directDigest = crypto.createHmac('sha256', expectedSecret).update(rawBuf).digest();
    let valid =
      directDigest.length === providedBuf.length && crypto.timingSafeEqual(directDigest, providedBuf);

    if (!valid && timestampPrefix) {
      const signedPayload = Buffer.concat([Buffer.from(`${timestampPrefix}.`, 'utf8'), rawBuf]);
      const tsDigest = crypto.createHmac('sha256', expectedSecret).update(signedPayload).digest();
      valid = tsDigest.length === providedBuf.length && crypto.timingSafeEqual(tsDigest, providedBuf);
    }

    if (!valid) {
      const err = new Error('Assinatura HMAC-SHA256 do webhook fiscal inválida.');
      (err as Error & { statusCode?: number; code?: string }).statusCode = 401;
      (err as Error & { code?: string }).code = 'INVALID_WEBHOOK_SIGNATURE';
      throw err;
    }
    return;
  }

  // Fallback autenticado via header dedicado de segredo compartilhado (tempo constante)
  const providedSecret = String(params.secretHeader || '').trim();
  if (!providedSecret) {
    const err = new Error('Cabeçalho de autenticação/assinatura do webhook fiscal ausente.');
    (err as Error & { statusCode?: number; code?: string }).statusCode = 401;
    (err as Error & { code?: string }).code = 'MISSING_WEBHOOK_AUTH';
    throw err;
  }
  const expectedBuf = Buffer.from(expectedSecret, 'utf8');
  const providedBuf = Buffer.from(providedSecret, 'utf8');
  const valid =
    expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf);
  if (!valid) {
    const err = new Error('Segredo de webhook fiscal inválido.');
    (err as Error & { statusCode?: number; code?: string }).statusCode = 401;
    (err as Error & { code?: string }).code = 'INVALID_WEBHOOK_SECRET';
    throw err;
  }
}

function defaultProviderFromEnv(): FiscalProviderKey {
  const raw = String(process.env.FISCAL_PROVIDER || 'notaas').trim().toLowerCase();
  return raw === 'nnotas' ? 'nnotas' : 'notaas';
}

function normalizeFiscalEnvironment(env?: string | null): FiscalEnvironment {
  const clean = String(env || '').trim().toLowerCase();
  if (clean === 'producao' || clean === 'production') return 'producao';
  return 'homologacao';
}

function computeCertificateStatus(validUntil: string, installed: boolean): SanitizedFiscalConfigDTO['certificate']['status'] {
  if (!installed) return 'missing';
  if (!validUntil) return 'valid';
  const daysLeft = Math.floor((new Date(validUntil).getTime() - Date.now()) / 86_400_000);
  if (Number.isNaN(daysLeft)) return 'valid';
  if (daysLeft < 0) return 'expired';
  if (daysLeft <= 30) return 'expiring_soon';
  return 'valid';
}

export function buildSanitizedFiscalConfigDTO(params: {
  storeId: string;
  storeData: Record<string, unknown>;
  fiscalDoc: StoredFiscalSettingsDoc;
  secrets: Record<string, unknown>;
  origin: string;
}): SanitizedFiscalConfigDTO {
  const { storeId, storeData, fiscalDoc, secrets, origin } = params;
  const provider: FiscalProviderKey =
    fiscalDoc.provider === 'nnotas' || fiscalDoc.provider === 'notaas'
      ? fiscalDoc.provider
      : defaultProviderFromEnv();
  const environment = normalizeFiscalEnvironment(fiscalDoc.environment);
  const rawCnpj = String(storeData.cnpj || '');
  const normalizedCnpj = normalizeCnpj(rawCnpj);
  const uf = resolveStoreUf(fiscalDoc, storeData);
  const taxRegime = resolveStoreTaxRegime(fiscalDoc, storeData);
  const crt = crtForRegime(taxRegime);

  const cscEncrypted = String(secrets.cscTokenEncrypted || '');
  const apiKeyEncrypted = String(secrets.apiKeyEncrypted || '');
  const apiSecretEncrypted = String(secrets.apiSecretEncrypted || '');

  let cscPlain = '';
  let apiKeyPlain = '';
  let apiSecretPlain = '';
  try {
    cscPlain = cscEncrypted ? decryptSecret(cscEncrypted) : '';
  } catch {
    cscPlain = '';
  }
  try {
    apiKeyPlain = apiKeyEncrypted ? decryptSecret(apiKeyEncrypted) : '';
  } catch {
    apiKeyPlain = '';
  }
  try {
    apiSecretPlain = apiSecretEncrypted ? decryptSecret(apiSecretEncrypted) : '';
  } catch {
    apiSecretPlain = '';
  }

  const certInstalled = Boolean(fiscalDoc.certificateInstalled || storeData.hasA1Certificate || secrets.pfxEncrypted);
  const certValidUntil = String(fiscalDoc.certificateValidUntil || storeData.a1CertExpiresAt || '');
  const certSubject = String(fiscalDoc.certificateSubject || storeData.a1CertSubject || '');
  const certThumbprint = String(fiscalDoc.certificateThumbprint || secrets.certificateThumbprint || '');

  const isDemo = Boolean(storeData.isDemo === true && storeId === 'demo_campopet');

  return {
    storeId,
    provider,
    environment,
    companyId: String(fiscalDoc.companyId || storeData.notaasCompanyId || ''),
    cnpjMasked: rawCnpj ? maskCnpj(rawCnpj) : '',
    hasCnpj: Boolean(normalizedCnpj.length === 14),
    razaoSocial: String(fiscalDoc.razaoSocial || storeData.name || ''),
    nomeFantasia: String(fiscalDoc.nomeFantasia || storeData.name || ''),
    stateRegistration: String(fiscalDoc.stateRegistration || storeData.stateRegistration || ''),
    uf,
    taxRegime,
    crt,
    nfceSerie: String(fiscalDoc.nfceSerie || storeData.nfceSerie || '001'),
    nfceNextNumber: Number(fiscalDoc.nfceNextNumber || storeData.nfceNextNumber || 1),
    nfeSerie: String(fiscalDoc.nfeSerie || storeData.nfeSerie || '001'),
    nfeNextNumber: Number(fiscalDoc.nfeNextNumber || storeData.nfeNextNumber || 1),
    cscId: String(fiscalDoc.cscId || ''),
    hasCscToken: Boolean(cscEncrypted),
    cscTokenMasked: cscEncrypted ? maskApiKey(cscPlain || 'configurado') : '',
    hasApiKey: Boolean(apiKeyEncrypted),
    apiKeyMasked: apiKeyEncrypted ? maskApiKey(apiKeyPlain || 'configurado') : '',
    hasApiSecret: Boolean(apiSecretEncrypted),
    apiSecretMasked: apiSecretEncrypted ? maskApiKey(apiSecretPlain || 'configurado') : '',
    certificate: {
      installed: certInstalled,
      subject: certSubject,
      validUntil: certValidUntil,
      thumbprint: certThumbprint,
      status: computeCertificateStatus(certValidUntil, certInstalled),
    },
    autoIntegrateInboundNfe: fiscalDoc.autoIntegrateInboundNfe !== false,
    taxAreaRules: mergeTaxAreaRules(fiscalDoc.taxAreaRules),
    isDemo,
    webhookUrl: `${origin.replace(/\/+$/, '')}/api/webhooks/fiscal/${provider}`,
    updatedAt: fiscalDoc.updatedAtIso,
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

  async loadStoreFiscalContext(storeId: string, correlationId?: string): Promise<{
    storeData: Record<string, unknown>;
    fiscalDoc: StoredFiscalSettingsDoc;
    secrets: Record<string, unknown>;
    adapter: IFiscalProvider;
    provider: FiscalProviderKey;
    environment: FiscalEnvironment;
    isDemo: boolean;
    uf: string;
    taxRegime: TaxRegime;
  }> {
    const [storeSnap, fiscalSnap, secrets] = await Promise.all([
      adminDb.doc(`stores/${storeId}`).get(),
      adminDb.doc(`stores/${storeId}/settings/fiscal`).get(),
      readPrivateSecrets(adminDb, storeId, 'fiscal', 'fiscal'),
    ]);
    if (!storeSnap.exists) {
      const err = new Error('Loja não encontrada.');
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    const storeData = (storeSnap.data() as Record<string, unknown>) || {};
    const fiscalDoc = (fiscalSnap.exists ? (fiscalSnap.data() as StoredFiscalSettingsDoc) : {}) || {};
    const provider: FiscalProviderKey =
      fiscalDoc.provider === 'nnotas' || fiscalDoc.provider === 'notaas'
        ? fiscalDoc.provider
        : defaultProviderFromEnv();
    const environment = normalizeFiscalEnvironment(fiscalDoc.environment);
    const isDemo = Boolean(storeData.isDemo === true && storeId === 'demo_campopet');

    let apiKey = '';
    let apiSecret = '';
    try {
      apiKey = secrets.apiKeyEncrypted ? decryptSecret(String(secrets.apiKeyEncrypted)) : '';
    } catch {
      apiKey = '';
    }
    try {
      apiSecret = secrets.apiSecretEncrypted ? decryptSecret(String(secrets.apiSecretEncrypted)) : '';
    } catch {
      apiSecret = '';
    }

    const uf = resolveStoreUf(fiscalDoc, storeData);
    const taxRegime = resolveStoreTaxRegime(fiscalDoc, storeData);

    const adapter = createFiscalProvider(provider, {
      storeId,
      environment,
      companyId: String(fiscalDoc.companyId || storeData.notaasCompanyId || ''),
      apiKey,
      apiSecret,
      uf,
      cnpj: String(storeData.cnpj || ''),
      isDemo,
      correlationId,
    });

    return { storeData, fiscalDoc, secrets, adapter, provider, environment, isDemo, uf, taxRegime };
  }

  async getSanitizedConfig(storeId: string, origin: string): Promise<SanitizedFiscalConfigDTO> {
    const { storeData, fiscalDoc, secrets } = await this.loadStoreFiscalContext(storeId);
    return buildSanitizedFiscalConfigDTO({ storeId, storeData, fiscalDoc, secrets, origin });
  }

  async updateConfig(input: {
    storeId: string;
    provider?: FiscalProviderKey;
    environment?: FiscalEnvironment | 'homologation' | 'production' | 'simulator';
    cnpj?: string;
    razaoSocial?: string;
    nomeFantasia?: string;
    stateRegistration?: string;
    uf?: string;
    taxRegime?: TaxRegime;
    crt?: '1' | '3';
    nfceSerie?: string;
    nfceNextNumber?: number;
    nfeSerie?: string;
    nfeNextNumber?: number;
    cscId?: string;
    cscToken?: string;
    apiKey?: string;
    apiSecret?: string;
    actorUid: string;
    origin: string;
    correlationId: string;
  }): Promise<SanitizedFiscalConfigDTO> {
    await assertStoreEntitlement(input.storeId, 'fiscal');
    const ctx = await this.loadStoreFiscalContext(input.storeId, input.correlationId);
    const provider: FiscalProviderKey =
      input.provider === 'nnotas' || input.provider === 'notaas' ? input.provider : ctx.provider;
    const environment = normalizeFiscalEnvironment(input.environment || ctx.environment);
    const taxRegime = resolveStoreTaxRegime({ taxRegime: input.taxRegime }, { taxRegime: ctx.taxRegime });
    const crt = crtForRegime(taxRegime);

    // F26: valida e normaliza CNPJ numérico e alfanumérico (IN RFB nº 2.229/2024) sem converter letras em números
    let formattedIncomingCnpj: string | undefined;
    if (input.cnpj !== undefined && input.cnpj.trim() !== '') {
      const normalized = normalizeCnpj(input.cnpj);
      if (!ctx.isDemo && !isValidCnpj(input.cnpj)) {
        const err = new Error(
          'CNPJ inválido. Informe um CNPJ numérico ou alfanumérico válido de 14 caracteres conforme regra da Receita Federal.',
        );
        (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
        (err as Error & { code?: string }).code = 'INVALID_CNPJ';
        throw err;
      }
      if (normalized.length === 14) {
        formattedIncomingCnpj = formatCnpj(normalized);
      }
    }

    const nextCscEncrypted = preserveSecretIfMasked(
      input.cscToken,
      typeof ctx.secrets.cscTokenEncrypted === 'string' ? ctx.secrets.cscTokenEncrypted : '',
    );
    // Cada provedor guarda a própria credencial: ao trocar, a chave de um nunca é enviada ao outro.
    const providerChanged = provider !== ctx.provider;
    const text = (value: unknown) => (typeof value === 'string' ? value : '');
    const archived = (field: string) => text(ctx.secrets[`${provider}_${field}`]);
    const currentApiKey = providerChanged ? archived('apiKeyEncrypted') : text(ctx.secrets.apiKeyEncrypted);
    const currentApiSecret = providerChanged ? archived('apiSecretEncrypted') : text(ctx.secrets.apiSecretEncrypted);
    const nextApiKeyEncrypted = preserveSecretIfMasked(input.apiKey, currentApiKey) || '';
    const nextApiSecretEncrypted = preserveSecretIfMasked(input.apiSecret, currentApiSecret) || '';

    const secretPatch: Record<string, unknown> = stripUndefined({
      provider,
      cscId: input.cscId !== undefined ? input.cscId.trim() : ctx.fiscalDoc.cscId || '',
      cscTokenEncrypted: nextCscEncrypted,
      apiKeyEncrypted: nextApiKeyEncrypted,
      apiSecretEncrypted: nextApiSecretEncrypted,
      ...(providerChanged
        ? {
            [`${ctx.provider}_apiKeyEncrypted`]: text(ctx.secrets.apiKeyEncrypted),
            [`${ctx.provider}_apiSecretEncrypted`]: text(ctx.secrets.apiSecretEncrypted),
          }
        : {}),
      updatedByUid: input.actorUid,
    });
    await writePrivateSecrets(adminDb, input.storeId, 'fiscal', secretPatch);

    const environmentLabel = documentEnvironmentLabel(environment, ctx.isDemo);
    const nfceSerie = (input.nfceSerie || ctx.fiscalDoc.nfceSerie || String(ctx.storeData.nfceSerie || '001')).trim();
    const nfeSerie = (input.nfeSerie || ctx.fiscalDoc.nfeSerie || String(ctx.storeData.nfeSerie || '001')).trim();
    // Só há risco de repetir número quando muda a série ou o ambiente, ou quando o operador volta a contagem.
    const needsHistory = (serie: string, loadedSerie: string | undefined, asked: number | undefined, loaded: number | undefined) =>
      environment !== ctx.environment ||
      normalizeSerieKey(serie) !== normalizeSerieKey(loadedSerie || '001') ||
      (asked !== undefined && asked < Number(loaded || 1));
    const [highestNfce, highestNfe] = await Promise.all([
      needsHistory(nfceSerie, ctx.fiscalDoc.nfceSerie, input.nfceNextNumber, ctx.fiscalDoc.nfceNextNumber)
        ? this.highestIssuedNumber(input.storeId, '65', nfceSerie, environmentLabel)
        : 0,
      needsHistory(nfeSerie, ctx.fiscalDoc.nfeSerie, input.nfeNextNumber, ctx.fiscalDoc.nfeNextNumber)
        ? this.highestIssuedNumber(input.storeId, '55', nfeSerie, environmentLabel)
        : 0,
    ]);

    const settingsRef = adminDb.doc(`stores/${input.storeId}/settings/fiscal`);
    const updatedAtIso = new Date().toISOString();

    await adminDb.runTransaction(async (tx) => {
      // Relê dentro da transação: uma venda pode ter avançado a numeração enquanto o formulário estava aberto.
      const freshSnap = await tx.get(settingsRef);
      const fresh = (freshSnap.exists ? (freshSnap.data() as StoredFiscalSettingsDoc) : {}) || {};
      const nextNumber = (
        requested: number | undefined,
        loaded: number | undefined,
        current: number | undefined,
        storeFallback: unknown,
        highest: number,
      ) => {
        const live = Math.max(1, Number(current || storeFallback || 1));
        const asked = Math.floor(Number(requested));
        const wanted = Number.isFinite(asked) && asked >= 1 && asked !== Number(loaded || 0) ? asked : live;
        return Math.max(wanted, highest + 1);
      };

      const fiscalSettingsUpdate = {
        provider,
        environment,
        ...(providerChanged ? { companyId: '' } : {}),
        razaoSocial: input.razaoSocial !== undefined ? input.razaoSocial.trim() : fresh.razaoSocial || String(ctx.storeData.name || ''),
        nomeFantasia: input.nomeFantasia !== undefined ? input.nomeFantasia.trim() : fresh.nomeFantasia || String(ctx.storeData.name || ''),
        stateRegistration: input.stateRegistration !== undefined ? input.stateRegistration.trim() : fresh.stateRegistration || String(ctx.storeData.stateRegistration || ''),
        uf: (input.uf || ctx.uf).trim().toUpperCase().slice(0, 2),
        taxRegime,
        crt,
        nfceSerie,
        nfceNextNumber: nextNumber(input.nfceNextNumber, ctx.fiscalDoc.nfceNextNumber, fresh.nfceNextNumber, ctx.storeData.nfceNextNumber, highestNfce),
        nfeSerie,
        nfeNextNumber: nextNumber(input.nfeNextNumber, ctx.fiscalDoc.nfeNextNumber, fresh.nfeNextNumber, ctx.storeData.nfeNextNumber, highestNfe),
        cscId: input.cscId !== undefined ? input.cscId.trim() : fresh.cscId || '',
        updatedAtIso,
      };
      const storePatch: Record<string, unknown> = stripUndefined({
        stateRegistration: fiscalSettingsUpdate.stateRegistration,
        taxRegime,
        nfceSerie,
        nfceNextNumber: fiscalSettingsUpdate.nfceNextNumber,
        nfeSerie,
        nfeNextNumber: fiscalSettingsUpdate.nfeNextNumber,
        ...(providerChanged ? { notaasCompanyId: '' } : {}),
        ...(formattedIncomingCnpj ? { cnpj: formattedIncomingCnpj } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      });

      tx.set(
        settingsRef,
        { ...fiscalSettingsUpdate, updatedByUid: input.actorUid, updatedAt: FieldValue.serverTimestamp() },
        { merge: true },
      );
      tx.set(adminDb.doc(`stores/${input.storeId}`), storePatch, { merge: true });
      tx.set(adminDb.doc(`stores/${input.storeId}/settings/main`), storePatch, { merge: true });
      tx.set(
        adminDb.doc(`stores/${input.storeId}/settings/integrations`),
        {
          fiscalProvider: provider,
          fiscalEnvironment: ctx.isDemo ? 'simulator' : environment === 'producao' ? 'production' : 'homologation',
          fiscalTokenHint: nextApiKeyEncrypted ? `${provider.toUpperCase()} configurado` : `${provider.toUpperCase()} via env`,
          nfceSerie,
          nfceNextNumber: fiscalSettingsUpdate.nfceNextNumber,
          nfeSerie,
          nfeNextNumber: fiscalSettingsUpdate.nfeNextNumber,
          cscId: fiscalSettingsUpdate.cscId,
          updatedByUid: input.actorUid,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    });

    await this.writeAudit(input.storeId, input.actorUid, {
      action: 'fiscal.config.update',
      entityType: 'fiscalSettings',
      entityId: 'fiscal',
      summary: `Configuração fiscal salva: ${provider.toUpperCase()}, ${environment}, ${taxRegime === 'regime_regular' ? 'regime regular' : 'Simples Nacional'}.`,
    });
    logStructured('info', 'fiscal.config.updated', input.correlationId, {
      storeId: input.storeId,
      provider,
      environment,
    });

    return this.getSanitizedConfig(input.storeId, input.origin);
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

  private async writeAudit(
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

  async syncCompany(storeId: string, actorUid: string, correlationId: string) {
    await assertStoreEntitlement(storeId, 'fiscal');
    const ctx = await this.loadStoreFiscalContext(storeId, correlationId);
    const rawCnpj = String(ctx.storeData.cnpj || '');
    const normalizedCnpj = normalizeCnpj(rawCnpj);
    if (!ctx.isDemo && !isValidCnpj(rawCnpj)) {
      const err = new Error(
        'Informe um CNPJ válido (14 caracteres numéricos ou alfanuméricos com DV válido) antes de sincronizar a empresa no provedor fiscal.',
      );
      (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
      (err as Error & { code?: string }).code = 'INVALID_CNPJ';
      throw err;
    }
    let cscToken = '';
    try {
      cscToken = ctx.secrets.cscTokenEncrypted ? decryptSecret(String(ctx.secrets.cscTokenEncrypted)) : '';
    } catch {
      cscToken = '';
    }
    const effectiveCnpj = normalizedCnpj || '00000000000191';
    const result = await ctx.adapter.syncCompany({
      cnpj: effectiveCnpj,
      razaoSocial: ctx.fiscalDoc.razaoSocial || String(ctx.storeData.name || 'Loja CampoPet'),
      nomeFantasia: ctx.fiscalDoc.nomeFantasia || String(ctx.storeData.name || 'Loja CampoPet'),
      stateRegistration: ctx.fiscalDoc.stateRegistration || String(ctx.storeData.stateRegistration || 'ISENTO'),
      uf: ctx.uf,
      taxRegime: ctx.taxRegime,
      crt: crtForRegime(ctx.taxRegime),
      cscId: ctx.fiscalDoc.cscId,
      cscToken: cscToken || undefined,
      nfceSerie: ctx.fiscalDoc.nfceSerie || '001',
      nfeSerie: ctx.fiscalDoc.nfeSerie || '001',
    });

    const formattedCnpj = formatCnpj(effectiveCnpj);
    await Promise.all([
      adminDb.doc(`stores/${storeId}/settings/fiscal`).set(
        stripUndefined({ companyId: result.companyId, updatedByUid: actorUid, updatedAt: FieldValue.serverTimestamp() }),
        { merge: true },
      ),
      adminDb.doc(`stores/${storeId}`).set(
        stripUndefined({
          notaasCompanyId: result.companyId,
          ...(normalizedCnpj.length === 14 ? { cnpj: formattedCnpj } : {}),
          updatedAt: FieldValue.serverTimestamp(),
        }),
        { merge: true },
      ),
    ]);

    logStructured('info', 'fiscal.company.synced', correlationId, {
      storeId,
      provider: ctx.provider,
      companyId: result.companyId,
    });
    return {
      ...result,
      provider: ctx.provider,
      cnpjNormalized: effectiveCnpj,
      cnpjFormatted: formattedCnpj,
    };
  }

  async uploadCertificate(input: {
    storeId: string;
    pfxBase64: string;
    password: string;
    subject?: string;
    validUntil?: string;
    actorUid: string;
    correlationId: string;
  }) {
    await assertStoreEntitlement(input.storeId, 'fiscal');
    if (!input.pfxBase64 || !input.password) {
      const err = new Error('Envie o arquivo .pfx em base64 e a senha do certificado A1.');
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }
    const ctx = await this.loadStoreFiscalContext(input.storeId, input.correlationId);
    const meta = await ctx.adapter.uploadCertificate({
      companyId: ctx.fiscalDoc.companyId || String(ctx.storeData.notaasCompanyId || input.storeId),
      pfxBase64: input.pfxBase64,
      password: input.password,
      subject: input.subject,
      validUntil: input.validUntil,
    });

    await writePrivateSecrets(adminDb, input.storeId, 'fiscal', {
      pfxEncrypted: encryptSecret(input.pfxBase64),
      pfxPasswordEncrypted: encryptSecret(input.password),
      certificateThumbprint: meta.thumbprint,
      updatedByUid: input.actorUid,
    });

    await Promise.all([
      adminDb.doc(`stores/${input.storeId}/settings/fiscal`).set(
        stripUndefined({
          certificateInstalled: true,
          certificateSubject: meta.subject,
          certificateValidUntil: meta.validUntil,
          certificateThumbprint: meta.thumbprint,
          updatedByUid: input.actorUid,
          updatedAt: FieldValue.serverTimestamp(),
        }),
        { merge: true },
      ),
      adminDb.doc(`stores/${input.storeId}`).set(
        stripUndefined({
          hasA1Certificate: true,
          a1CertSubject: meta.subject,
          a1CertExpiresAt: meta.validUntil,
          updatedAt: FieldValue.serverTimestamp(),
        }),
        { merge: true },
      ),
    ]);

    logStructured('info', 'fiscal.certificate.uploaded', input.correlationId, {
      storeId: input.storeId,
      provider: ctx.provider,
      thumbprint: meta.thumbprint,
      validUntil: meta.validUntil,
    });

    return {
      installed: true,
      ...meta,
      provider: ctx.provider,
    };
  }

  async testConnection(storeId: string, correlationId: string): Promise<FiscalSefazStatusResult> {
    await assertStoreEntitlement(storeId, 'fiscal');
    const ctx = await this.loadStoreFiscalContext(storeId, correlationId);
    const result = await ctx.adapter.testConnection(ctx.uf);
    logStructured('info', 'fiscal.connection.tested', correlationId, {
      storeId,
      provider: ctx.provider,
      ok: result.ok,
      sefazStatus: result.sefazStatus,
    });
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

  /**
   * Quando é o provedor que numera, a série e o contador da loja acompanham o que ele usou. Sem isso, a busca por
   * número e a inutilização olhariam outra série. Devolve `null` quando a configuração não deve mudar.
   */
  private async storeNumberingPatch(
    settings: StoredFiscalSettingsDoc,
    expected: { serie: string; number: number },
    issued: Pick<FiscalDocument, 'storeId' | 'model' | 'serie' | 'number' | 'environment' | 'provider'>,
  ): Promise<Partial<StoredFiscalSettingsDoc> | null> {
    const issuedSerie = normalizeSerieKey(issued.serie);
    const expectedSerie = normalizeSerieKey(expected.serie);
    if (issuedSerie === expectedSerie && issued.number <= expected.number) return null;
    // Homologação e produção têm numerações separadas: a nota atrasada de um ambiente não vale para o outro.
    if (documentEnvironmentLabel(normalizeFiscalEnvironment(settings.environment), false) !== issued.environment) return null;

    const [serieField, numberField] =
      issued.model === '65' ? (['nfceSerie', 'nfceNextNumber'] as const) : (['nfeSerie', 'nfeNextNumber'] as const);
    const configuredSerie = normalizeSerieKey(settings[serieField] || expected.serie);
    if (configuredSerie === issuedSerie) {
      return Number(settings[numberField] || 0) <= issued.number ? { [numberField]: issued.number + 1 } : null;
    }
    // A série só é trocada se a loja ainda usa a que valia no envio; depois disso, vale a escolha do operador.
    const unchanged = configuredSerie === expectedSerie && (!settings.provider || settings.provider === issued.provider);
    if (!unchanged) return null;
    // A loja pode já ter usado essa série: o contador não volta para um número gasto.
    const highest = await this.highestIssuedNumber(issued.storeId, issued.model, issued.serie, issued.environment);
    return { [serieField]: issued.serie, [numberField]: Math.max(issued.number, highest) + 1 };
  }

  /** Grava a nota e a numeração da loja juntas: se uma falhar, nenhuma muda, e a repetição conclui as duas. */
  private async saveIssuedDocument(
    ref: FirebaseFirestore.DocumentReference,
    data: Record<string, unknown>,
    expected: { serie: string; number: number },
    issued: FiscalDocument,
  ): Promise<void> {
    const settingsRef = adminDb.doc(`stores/${issued.storeId}/settings/fiscal`);
    await adminDb.runTransaction(async (tx) => {
      const settings = ((await tx.get(settingsRef)).data() || {}) as StoredFiscalSettingsDoc;
      const numbering = await this.storeNumberingPatch(settings, expected, issued);
      tx.set(ref, data, { merge: true });
      if (numbering) tx.set(settingsRef, numbering, { merge: true });
    });
  }

  /** Grava no pedido qual é a nota dele, qualquer que seja a tela de onde ela foi emitida. */
  private async linkOrderToDocument(orderRef: FirebaseFirestore.DocumentReference | null, docId: string): Promise<void> {
    if (orderRef) await orderRef.set({ fiscalDocId: docId, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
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
    const ctx = await this.loadStoreFiscalContext(storeId, `return_${doc.id}`);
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

  async emitDocument(input: {
    storeId: string;
    organizationId: string;
    model: '65' | '55';
    orderOrSaleId: string;
    clientTransactionId?: string;
    customerName: string;
    customerDocument?: string;
    customerStateRegistration?: string;
    customerUf?: string;
    paymentMethod: string;
    discountBrl?: number;
    freightBrl?: number;
    additionsBrl?: number;
    totalBrl?: number;
    operationNature?: string;
    isReturn?: boolean;
    referenceAccessKey?: string;
    customerAddress?: FiscalRecipientAddress;
    /** O operador conferiu no provedor que o envio sem resposta não gerou nota. */
    confirmResend?: boolean;
    items: FiscalEmissionItem[];
    actorUid: string;
    correlationId: string;
  }): Promise<FiscalDocument> {
    await assertStoreEntitlement(input.storeId, 'fiscal');
    // O caixa e a tela de Pedidos precisam chegar à mesma referência: a do pedido. Devolução é outra nota.
    const orderRef =
      !input.isReturn && input.orderOrSaleId && !input.orderOrSaleId.includes('/')
        ? adminDb.doc(`stores/${input.storeId}/orders/${input.orderOrSaleId}`)
        : null;
    const orderSnap = orderRef ? await orderRef.get() : null;
    const orderData = orderSnap?.exists ? (orderSnap.data() as Record<string, unknown>) : null;
    const linkedDoc =
      typeof orderData?.fiscalDocId === 'string' && orderData.fiscalDocId
        ? await this.findDocumentRef(input.storeId, orderData.fiscalDocId)
        : null;
    const linkedOrderRef = orderData ? orderRef : null;
    // Nota cancelada ou número inutilizado são definitivos: a nova emissão do pedido usa outra referência e outro número.
    const isLinkedDocVoid = linkedDoc?.doc.status === 'canceled' || linkedDoc?.doc.status === 'inutilized';
    const linkedRef = linkedDoc?.doc.externalRef || input.orderOrSaleId;
    const externalRef = (
      (isLinkedDocVoid ? nextReissueRef(linkedRef) : linkedDoc?.doc.externalRef) ||
      (orderData ? input.orderOrSaleId : input.clientTransactionId || input.orderOrSaleId) ||
      `ref_${crypto.randomUUID()}`
    ).trim();
    const lockKey = crypto
      .createHash('sha256')
      .update(`${input.storeId}::${input.model}::${externalRef}`)
      .digest('hex')
      .slice(0, 32);
    const lockRef = adminDb.doc(`stores/${input.storeId}/fiscalEmissionLocks/${lockKey}`);
    const fiscalSettingsRef = adminDb.doc(`stores/${input.storeId}/settings/fiscal`);

    // Grava juntas a nota, a numeração da loja e a conclusão da venda. Se falhar, a nota transmitida fica guardada na trava.
    const saveTransmitted = async (
      document: FiscalDocument,
      sent: { serie: string; number: number; attempt: number },
    ): Promise<FiscalDocument> => {
      const isCurrentAttempt = (lock?: StoredEmissionLockDoc) => (lock?.attemptCount || 1) === sent.attempt;
      const docRef = adminDb.doc(`stores/${input.storeId}/fiscalDocuments/${document.id}`);
      let saved: FiscalDocument;
      try {
        saved = await adminDb.runTransaction(async (tx) => {
          const [lockSnap, existingSnap, settingsSnap] = await Promise.all([
            tx.get(lockRef),
            tx.get(docRef),
            tx.get(fiscalSettingsRef),
          ]);
          const existing = existingSnap.data() as (FiscalDocument & { createdAt?: unknown }) | undefined;
          // Se a venda já está em outra tentativa, a trava é dela: esta só pode acrescentar uma autorização.
          const isCurrent = isCurrentAttempt(lockSnap.data() as StoredEmissionLockDoc | undefined);
          if (isCurrent) {
            tx.set(
              lockRef,
              {
                state: 'completed',
                docId: document.id,
                allocatedNumber: document.number,
                status: document.status,
                transmitted: FieldValue.delete(),
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
          }
          // Nota já autorizada ou cancelada não volta atrás, e a que está processando não perde a chave que já chegou.
          const isSettled = existing && !['rejected', 'pending_contingency', 'processing'].includes(existing.status);
          const isMoreComplete =
            existing?.status === 'processing' && document.status === 'processing' && existing.accessKey && !document.accessKey;
          if (existing && (isSettled || isMoreComplete || (!isCurrent && document.status !== 'authorized'))) {
            return { ...existing, id: document.id };
          }
          // Substitui o documento inteiro: o erro de uma tentativa rejeitada some junto.
          tx.set(docRef, {
            ...document,
            createdAt: existing?.createdAt || FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
          const settings = (settingsSnap.data() || {}) as StoredFiscalSettingsDoc;
          const numbering = await this.storeNumberingPatch(settings, sent, document);
          if (numbering) tx.set(fiscalSettingsRef, numbering, { merge: true });
          return document;
        });
      } catch (err) {
        const outcome = await adminDb
          .runTransaction(async (tx) => {
            const [lockSnap, docSnap] = await Promise.all([tx.get(lockRef), tx.get(docRef)]);
            const lock = lockSnap.data() as StoredEmissionLockDoc | undefined;
            if (!isCurrentAttempt(lock)) return { kept: false };
            // O banco pode ter gravado e respondido com erro: aí a venda segue como gravada.
            if (lock?.state === 'completed' && docSnap.exists) {
              return { kept: true, stored: { ...(docSnap.data() as FiscalDocument), id: document.id } };
            }
            tx.set(
              lockRef,
              {
                state: 'failed_recoverable',
                transmitted: document,
                // Se o servidor voltar para uma versão que não lê `transmitted`, ela pede confirmação antes de reenviar.
                unconfirmed: true,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
            return { kept: true };
          })
          .catch((): { kept: boolean; stored?: FiscalDocument } => ({ kept: false }));
        logStructured('error', 'fiscal.document.save_failed', input.correlationId, {
          storeId: input.storeId,
          docId: document.id,
          number: document.number,
          status: document.status,
          kept: outcome.kept,
          alreadyStored: Boolean(outcome.stored),
          error: err instanceof Error ? err.message : String(err),
        });
        if (!outcome.stored) {
          throw new FiscalError(
            503,
            'FISCAL_SAVE_FAILED',
            outcome.kept
              ? 'A nota foi enviada, mas não pôde ser gravada agora. Tente de novo: a mesma nota será gravada, sem emitir outra.'
              : 'A nota foi enviada, mas não pôde ser gravada. Confira no painel do provedor antes de emitir outra.',
            { recoverable: true },
          );
        }
        saved = outcome.stored;
      }

      await adminDb.doc(`stores/${input.storeId}/auditLogs/aud_${crypto.randomUUID().slice(0, 12)}`).set(
        stripUndefined({
          action: input.model === '65' ? 'fiscal.nfce.emit' : 'fiscal.nfe.emit',
          entityType: 'fiscalDocument',
          entityId: saved.id,
          summary: `${input.model === '65' ? 'NFC-e' : 'NF-e'} #${saved.number} (${saved.provider.toUpperCase()}) · ${saved.status}`,
          actorUid: input.actorUid,
          actorEmail: '',
          actorRole: 'staff',
          createdAt: FieldValue.serverTimestamp(),
        }),
      );

      await this.linkOrderToDocument(linkedOrderRef, saved.id);

      // F09: contabiliza cota mensal atomicamente apenas para documentos efetivamente autorizados
      if (saved.status === 'authorized') {
        await this.recordFiscalQuotaOnce(input.organizationId, saved.id, saved.issuedAt);
      }

      const replayed = await this.linkExternalDocument(saved.provider, input.storeId, saved, input.correlationId);

      logStructured('info', 'fiscal.document.emitted', input.correlationId, {
        storeId: input.storeId,
        provider: saved.provider,
        model: input.model,
        number: saved.number,
        status: (replayed || saved).status,
      });

      return replayed || saved;
    };

    // Nota já transmitida só precisa ser gravada: cota, pedido, provedor e cadastro valem para emissão nova.
    const pendingLock = (await lockRef.get()).data() as StoredEmissionLockDoc | undefined;
    if (pendingLock?.transmitted) {
      return saveTransmitted(pendingLock.transmitted, {
        serie: pendingLock.serie,
        number: pendingLock.allocatedNumber,
        attempt: pendingLock.attemptCount || 1,
      });
    }

    await assertStoreEntitlement(input.storeId, 'fiscal', { checkQuota: true });
    if (orderData?.status === 'cancelado') {
      throw new FiscalError(409, 'FISCAL_ORDER_CANCELED', 'Este pedido está cancelado. Reabra ou refaça a venda antes de emitir a nota.');
    }
    const ctx = await this.loadStoreFiscalContext(input.storeId, input.correlationId);
    const storeUf = ctx.uf;
    const taxRegime = ctx.taxRegime;
    if (!storeUf) {
      throw new FiscalError(400, 'FISCAL_UF_NOT_CONFIGURED', 'Informe a UF da loja no Hub Fiscal antes de emitir notas.');
    }
    ctx.adapter.assertReady();
    const rawRecipientDoc = String(input.customerDocument || '').trim();

    // F10: NF-e (Modelo 55) exige CPF/CNPJ válido do destinatário; NFC-e (65) permite consumidor não identificado, mas rejeita documento inválido
    if (!ctx.isDemo) {
      if (input.model === '55') {
        if (!rawRecipientDoc || !isValidCpfOrCnpj(rawRecipientDoc)) {
          const err = new Error('NF-e (Modelo 55) exige CPF ou CNPJ válido do destinatário antes da transmissão.');
          (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
          (err as Error & { code?: string }).code = 'INVALID_RECIPIENT_DOCUMENT';
          throw err;
        }
      } else if (rawRecipientDoc && !isValidCpfOrCnpj(rawRecipientDoc)) {
        const err = new Error('CPF ou CNPJ do destinatário informado na NFC-e é inválido.');
        (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
        (err as Error & { code?: string }).code = 'INVALID_RECIPIENT_DOCUMENT';
        throw err;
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
    const isEntry =
      Boolean(input.isReturn) &&
      normalizeCnpj(referenceAccessKey?.slice(6, 20) || '') === normalizeCnpj(String(ctx.storeData.cnpj || ''));
    const requestedItems = Array.isArray(input.items) ? input.items : [];
    if (input.isReturn && referenceAccessKey) {
      await this.assertReturnWithinBalance(input.storeId, referenceAccessKey, externalRef, requestedItems);
    }
    const order = requestedItems.length === 0 && orderData ? this.readOrderForEmission(orderData) : null;
    const discountBrl = input.discountBrl ?? order?.discountBrl;

    // F04 + F05: resolve itens completos (descrição, NCM, CFOP de saída)
    const resolvedItems = await this.resolveAndValidateEmissionItems({
      storeId: input.storeId,
      rawItems: order?.items ?? requestedItems,
      model: input.model,
      storeUf,
      customerUf: input.customerUf,
      taxRegime,
      isReturn: input.isReturn,
      isEntry,
    });

    // F03: validação contábil rigorosa em centavos inteiros
    const accounting = validateAndNormalizeFiscalTotals({
      items: resolvedItems.map((it) => ({
        name: it.name,
        qty: it.qty,
        unitPrice: it.unitPrice,
        discountBrl: it.discountBrl,
      })),
      declaredTotalBrl: input.totalBrl,
      discountBrl,
      freightBrl: input.freightBrl,
      additionsBrl: input.additionsBrl,
    });

    // F11: IBS/CBS exclusivamente no Regime Regular, com a alíquota oficial do ano (sem inventar alíquotas)
    const taxYear = resolveTaxYear(getCalendarDateSaoPaulo(), input.isReturn ? referenceAccessKey : undefined);
    let storeIbsPercent: number | undefined;
    let storeCbsPercent: number | undefined;
    if (taxRegime === 'regime_regular') {
      const mainSnap = await adminDb.doc(`stores/${input.storeId}/settings/main`).get();
      if (mainSnap.exists) {
        const mainData = mainSnap.data() as Partial<StoreMainSettings>;
        if (typeof mainData.ibsRatePercent === 'number') storeIbsPercent = mainData.ibsRatePercent;
        if (typeof mainData.cbsRatePercent === 'number') storeCbsPercent = mainData.cbsRatePercent;
      }
    }

    let sumIbsBcCents = 0;
    let sumIbsCents = 0;
    let sumCbsCents = 0;
    const enrichedItems: FiscalEmissionItem[] = resolvedItems.map((it, idx) => {
      const norm = accounting.items[idx];
      const ibsCbs = computeRegularRegimeIbsCbs({
        taxRegime,
        itemNetCents: norm.itemNetCents,
        itemIbsPercent: it.ibsPercent,
        itemCbsPercent: it.cbsPercent,
        storeIbsPercent,
        storeCbsPercent,
        ibsCbsClass: it.ibsCbsClass,
        taxYear,
      });
      if (ibsCbs) {
        sumIbsBcCents += toCents(ibsCbs.vBC);
        sumIbsCents += toCents(ibsCbs.vIBS);
        sumCbsCents += toCents(ibsCbs.vCBS);
      }
      return {
        ...it,
        itemTotalBrl: norm.itemTotalBrl,
        discountBrl: norm.itemDiscountBrl,
        ...(ibsCbs ? { ibsCbs } : {}),
      };
    });

    const ibsCbsTotal =
      taxRegime === 'regime_regular'
        ? {
            vBC: fromCents(sumIbsBcCents),
            vIBS: fromCents(sumIbsCents),
            vCBS: fromCents(sumCbsCents),
          }
        : undefined;

    const payloadHash = computeEmissionPayloadHash({
      model: input.model,
      customerName: input.customerName || 'CONSUMIDOR FINAL',
      customerDocument: normalizeCpfOrCnpj(rawRecipientDoc),
      customerUf: input.customerUf,
      paymentMethod: input.paymentMethod,
      subtotalCents: accounting.subtotalCents,
      discountCents: accounting.discountCents,
      freightCents: accounting.freightCents,
      additionsCents: accounting.additionsCents,
      totalCents: accounting.totalCents,
      operationNature: input.operationNature,
      isReturn: Boolean(input.isReturn),
      referenceAccessKey,
      customerStateRegistration: input.customerStateRegistration,
      customerAddress: input.customerAddress,
      taxRegime,
      // Todo dado fiscal do item conta como correção: ajustar só o tributo já permite reenviar uma nota rejeitada.
      items: enrichedItems,
    });

    const buildEmissionInput = (serie: string, number: number): FiscalEmissionInput => ({
      externalRef,
      model: input.model,
      serie,
      number,
      customerName: input.customerName || 'CONSUMIDOR FINAL',
      customerDocument: rawRecipientDoc,
      customerStateRegistration: input.customerStateRegistration,
      customerUf: input.customerUf,
      customerAddress: input.customerAddress,
      paymentMethod: input.paymentMethod,
      subtotalBrl: accounting.subtotalBrl,
      discountBrl: accounting.discountBrl,
      freightBrl: accounting.freightBrl,
      additionsBrl: accounting.additionsBrl,
      totalBrl: accounting.totalBrl,
      taxRegime,
      ibsCbsTotal,
      operationNature: input.operationNature,
      isReturn: input.isReturn,
      isEntry,
      referenceAccessKey,
      items: enrichedItems,
    });
    const noteContent = stripUndefined({
      isReturn: input.isReturn || undefined,
      referenceAccessKey,
      items: enrichedItems.map((it, idx) =>
        stripUndefined({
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
        }),
      ),
    });
    // Tudo que dá para recusar sem o provedor é recusado aqui, antes de consumir numeração.
    ctx.adapter.assertReady(buildEmissionInput('1', 0));

    // F01b + F06 + F07 + F08 + F13: lock atômico no banco + alocação transacional pulando faixas inutilizadas
    const [serieField, numberField] =
      input.model === '65' ? (['nfceSerie', 'nfceNextNumber'] as const) : (['nfeSerie', 'nfeNextNumber'] as const);
    const fallbackNextNumber = Number(ctx.storeData[numberField] || 1);

    type LockDecision =
      | { action: 'return_existing'; existingDoc: FiscalDocument }
      | { action: 'wait_in_flight' }
      | { action: 'save_transmitted'; document: FiscalDocument; serie: string; allocatedNumber: number; attemptNumber: number }
      | {
          action: 'emit' | 'recover_or_emit';
          docId: string;
          serie: string;
          allocatedNumber: number;
          attemptNumber: number;
          previousDoc?: FiscalDocument;
        };

    const decision: LockDecision = await adminDb.runTransaction(async (tx) => {
      const [lockSnap, settingsSnap] = await Promise.all([tx.get(lockRef), tx.get(fiscalSettingsRef)]);
      const settingsData = (settingsSnap.exists ? (settingsSnap.data() as StoredFiscalSettingsDoc) : {}) || {};
      const ranges = settingsData.inutilizedRanges;
      // Série e contador vêm da mesma leitura: a troca de série no meio da emissão não pode misturar os dois.
      const serie = String(settingsData[serieField] || ctx.storeData[serieField] || '001');

      if (lockSnap.exists) {
        const lock = lockSnap.data() as StoredEmissionLockDoc;

        if (lock.transmitted) {
          return {
            action: 'save_transmitted',
            document: lock.transmitted,
            serie: lock.serie,
            allocatedNumber: lock.allocatedNumber,
            attemptNumber: lock.attemptCount || 1,
          };
        }

        if (lock.state === 'completed' && lock.docId) {
          const docSnap = await tx.get(adminDb.doc(`stores/${input.storeId}/fiscalDocuments/${lock.docId}`));
          if (docSnap.exists) {
            const existingDoc = { id: docSnap.id, ...(docSnap.data() as Omit<FiscalDocument, 'id'>) };
            if (existingDoc.status !== 'rejected') {
              return { action: 'return_existing', existingDoc };
            }
            // F07: após rejeição, exige correção antes de nova tentativa
            if (lock.lastPayloadHash === payloadHash) {
              const err = new Error(
                'A tentativa anterior foi rejeitada pela SEFAZ. Corrija os dados fiscais antes de reenviar esta venda.',
              );
              (err as Error & { statusCode?: number; code?: string; document?: FiscalDocument }).statusCode = 409;
              (err as Error & { code?: string }).code = 'FISCAL_CORRECTION_REQUIRED';
              (err as Error & { document?: FiscalDocument }).document = existingDoc;
              throw err;
            }
            const nextRaw = Math.max(1, Number(settingsData[numberField] || fallbackNextNumber || 1));
            const allocatedNumber = nextAvailableFiscalNumber(nextRaw, input.model, serie, ranges, ctx.environment);
            const attemptNumber = (lock.attemptCount || 1) + 1;

            tx.set(
              fiscalSettingsRef,
              { [numberField]: allocatedNumber + 1, updatedAt: FieldValue.serverTimestamp() },
              { merge: true },
            );
            tx.set(
              lockRef,
              stripUndefined({
                state: 'in_flight',
                externalRef,
                model: input.model,
                serie,
                allocatedNumber,
                docId: existingDoc.id,
                lastPayloadHash: payloadHash,
                attemptCount: attemptNumber,
                startedAtMs: Date.now(),
                updatedAt: FieldValue.serverTimestamp(),
              }),
              { merge: true },
            );
            return {
              action: 'emit',
              docId: existingDoc.id,
              serie,
              allocatedNumber,
              attemptNumber,
              previousDoc: existingDoc,
            };
          }
        }

        // Sem consulta por referência, reenviar uma nota sem resposta pode duplicá-la: quem confere é o operador.
        const abandoned = lock.state === 'in_flight' && Date.now() - Number(lock.startedAtMs || 0) >= 60_000;
        if (
          !ctx.isDemo &&
          !ctx.adapter.supportsLookupByReference &&
          !input.confirmResend &&
          (abandoned || (lock.state === 'failed_recoverable' && lock.unconfirmed))
        ) {
          throw new FiscalError(
            409,
            'FISCAL_RESEND_CONFIRMATION_REQUIRED',
            'O envio anterior ficou sem resposta e a nota pode ter sido emitida. Confira no painel do provedor; se ela não existir, confirme o reenvio.',
          );
        }

        if (lock.state === 'failed_recoverable') {
          // F08: preserva numeração já alocada e consulta o provedor antes de reenviar
          const attemptNumber = (lock.attemptCount || 1) + 1;
          tx.set(
            lockRef,
            stripUndefined({
              state: 'in_flight',
              lastPayloadHash: payloadHash,
              attemptCount: attemptNumber,
              startedAtMs: Date.now(),
              updatedAt: FieldValue.serverTimestamp(),
            }),
            { merge: true },
          );
          return {
            action: 'recover_or_emit',
            docId: lock.docId || `fdoc_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
            // O número foi reservado na série daquela tentativa, mesmo que a loja tenha trocado de série depois.
            serie: lock.serie || serie,
            allocatedNumber: lock.allocatedNumber,
            attemptNumber,
          };
        }

        if (lock.state === 'in_flight') {
          const ageMs = Date.now() - Number(lock.startedAtMs || 0);
          if (ageMs < 60_000) {
            return { action: 'wait_in_flight' };
          }
          // Lock expirado (>60s): recupera consultando o provedor antes de reenviar com a mesma numeração
          const attemptNumber = (lock.attemptCount || 1) + 1;
          tx.set(
            lockRef,
            stripUndefined({
              state: 'in_flight',
              attemptCount: attemptNumber,
              startedAtMs: Date.now(),
              updatedAt: FieldValue.serverTimestamp(),
            }),
            { merge: true },
          );
          return {
            action: 'recover_or_emit',
            docId: lock.docId || `fdoc_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
            // O número foi reservado na série daquela tentativa, mesmo que a loja tenha trocado de série depois.
            serie: lock.serie || serie,
            allocatedNumber: lock.allocatedNumber,
            attemptNumber,
          };
        }
      }

      // Primeira tentativa: aloca numeração pulando faixas inutilizadas (F13) e adquire lock
      const nextRaw = Math.max(1, Number(settingsData[numberField] || fallbackNextNumber || 1));
      const allocatedNumber = nextAvailableFiscalNumber(nextRaw, input.model, serie, ranges, ctx.environment);
      const docId = `fdoc_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;

      tx.set(
        fiscalSettingsRef,
        { [numberField]: allocatedNumber + 1, updatedAt: FieldValue.serverTimestamp() },
        { merge: true },
      );
      tx.set(
        lockRef,
        stripUndefined({
          state: 'in_flight',
          externalRef,
          model: input.model,
          serie,
          allocatedNumber,
          docId,
          lastPayloadHash: payloadHash,
          attemptCount: 1,
          startedAtMs: Date.now(),
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        }),
      );

      return {
        action: 'emit',
        docId,
        serie,
        allocatedNumber,
        attemptNumber: 1,
      };
    });

    if (decision.action === 'return_existing') {
      return decision.existingDoc;
    }

    if (decision.action === 'wait_in_flight') {
      // F06: segunda requisição concorrente aguarda a conclusão da emissão em andamento e retorna o mesmo documento
      for (let attempt = 0; attempt < 160; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        const latestLockSnap = await lockRef.get();
        if (!latestLockSnap.exists) break;
        const latestLock = latestLockSnap.data() as StoredEmissionLockDoc;
        if (latestLock.state === 'completed' && latestLock.docId) {
          const docSnap = await adminDb.doc(`stores/${input.storeId}/fiscalDocuments/${latestLock.docId}`).get();
          if (docSnap.exists) {
            return { id: docSnap.id, ...(docSnap.data() as Omit<FiscalDocument, 'id'>) };
          }
        }
        if (latestLock.state === 'failed_recoverable') {
          const docSnap = latestLock.docId
            ? await adminDb.doc(`stores/${input.storeId}/fiscalDocuments/${latestLock.docId}`).get()
            : null;
          const pendingDoc =
            docSnap && docSnap.exists
              ? ({ id: docSnap.id, ...(docSnap.data() as Omit<FiscalDocument, 'id'>) } as FiscalDocument)
              : undefined;
          const err = new Error(
            latestLock.lastError || 'Emissão fiscal temporariamente indisponível. Reprocesse para concluir.',
          );
          (err as Error & { statusCode?: number; code?: string; recoverable?: boolean; document?: FiscalDocument }).statusCode = 503;
          (err as Error & { code?: string }).code = 'FISCAL_PROVIDER_UNAVAILABLE';
          (err as Error & { recoverable?: boolean }).recoverable = true;
          if (pendingDoc) (err as Error & { document?: FiscalDocument }).document = pendingDoc;
          throw err;
        }
      }
      const err = new Error('Emissão fiscal desta venda já está em andamento. Aguarde alguns segundos e consulte o status.');
      (err as Error & { statusCode?: number; code?: string }).statusCode = 409;
      (err as Error & { code?: string }).code = 'FISCAL_EMISSION_IN_PROGRESS';
      throw err;
    }

    if (decision.action === 'save_transmitted') {
      return saveTransmitted(decision.document, {
        serie: decision.serie,
        number: decision.allocatedNumber,
        attempt: decision.attemptNumber,
      });
    }

    const { docId, serie, allocatedNumber, attemptNumber, previousDoc } = decision;
    const priorHistory = Array.isArray(previousDoc?.attemptsHistory) ? [...previousDoc.attemptsHistory] : [];
    if (previousDoc && previousDoc.status === 'rejected') {
      priorHistory.push({
        attempt: Math.max(1, attemptNumber - 1),
        number: previousDoc.number,
        status: previousDoc.status,
        sefazCode: previousDoc.sefazCode,
        sefazMessage: previousDoc.sefazMessage,
        at: previousDoc.issuedAt || new Date().toISOString(),
      });
    }

    const envLabel = documentEnvironmentLabel(ctx.environment, ctx.isDemo);

    let emissionDoc: CanonicalFiscalDocument | null = null;

    try {
      // F08: em reprocessamento após timeout/5xx, consulta primeiro o provedor para resolver resultado ambíguo sem duplicar emissão
      if (decision.action === 'recover_or_emit' && !ctx.isDemo) {
        const remote = await ctx.adapter.getDocumentStatus(externalRef);
        // A rejeição de uma numeração anterior desta mesma venda não responde pelo envio atual.
        const isOldRejection =
          remote?.status === 'rejected' && remote.number !== undefined && remote.number !== allocatedNumber;
        if (remote && remote.status && !isOldRejection) {
          const issued = readIssuedNumbering(remote, { serie, number: allocatedNumber });
          emissionDoc = {
            id: docId,
            externalId: remote.externalId || externalRef,
            externalRef,
            provider: ctx.provider,
            environment: envLabel,
            model: input.model,
            ...issued,
            accessKey: remote.accessKey || '',
            protocol: remote.protocol || '',
            status: remote.status,
            sefazCode: remote.sefazCode || '',
            sefazMessage: remote.sefazMessage || '',
            ...(remote.status === 'rejected' && remote.friendlyError ? { friendlyError: remote.friendlyError } : {}),
            xmlContent: remote.xmlContent || '',
            danfeSummary: `${input.model === '65' ? 'NFC-e' : 'NF-e'} #${issued.number} Série ${issued.serie} · ${remote.accessKey || 'Processando'}`,
            issuedAt: new Date().toISOString(),
          };
        }
      }

      if (!emissionDoc) {
        const result = await ctx.adapter.emitDocument(buildEmissionInput(serie, allocatedNumber));
        emissionDoc = result.document;
      }
    } catch (providerErr) {
      if (isRecoverableProviderError(providerErr)) {
        // F08: persiste documento pendente com numeração preservada e permite reprocessamento seguro
        const errMsg =
          providerErr instanceof Error ? providerErr.message : 'Indisponibilidade temporária do provedor fiscal.';
        const errCode = String((providerErr as { code?: string }).code || 'FISCAL_PROVIDER_UNAVAILABLE');
        const pendingDoc: FiscalDocument = stripUndefined({
          id: docId,
          organizationId: input.organizationId,
          storeId: input.storeId,
          model: input.model,
          serie,
          number: allocatedNumber,
          accessKey: '',
          protocol: '',
          status: 'pending_contingency',
          environment: envLabel,
          provider: ctx.provider,
          externalId: externalRef,
          externalRef,
          orderOrSaleId: input.orderOrSaleId,
          customerName: input.customerName || 'CONSUMIDOR FINAL',
          customerDocument: rawRecipientDoc ? maskDocument(rawRecipientDoc) : '',
          discountBrl: accounting.discountBrl,
          freightBrl: accounting.freightBrl,
          additionsBrl: accounting.additionsBrl,
          totalBrl: accounting.totalBrl,
          ...noteContent,
          xmlContent: '',
          danfeSummary: `${input.model === '65' ? 'NFC-e' : 'NF-e'} #${allocatedNumber} Série ${serie} · Pendente de contingência`,
          sefazCode: '',
          sefazMessage: '',
          friendlyError: errMsg,
          cceHistory: [],
          ...(priorHistory.length > 0 ? { attemptsHistory: priorHistory } : {}),
          issuedAt: new Date().toISOString(),
        });

        await Promise.all([
          adminDb.doc(`stores/${input.storeId}/fiscalDocuments/${docId}`).set(
            stripUndefined({
              ...pendingDoc,
              createdAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            }),
            { merge: true },
          ),
          lockRef.set(
            stripUndefined({
              state: 'failed_recoverable',
              docId,
              allocatedNumber,
              status: 'pending_contingency',
              lastPayloadHash: payloadHash,
              lastError: errMsg,
              unconfirmed:
                errCode === 'FISCAL_PROVIDER_TIMEOUT' || Boolean((providerErr as { ambiguous?: boolean }).ambiguous),
              updatedAt: FieldValue.serverTimestamp(),
            }),
            { merge: true },
          ),
        ]);

        await this.linkOrderToDocument(linkedOrderRef, docId);
        const outErr = new Error(errMsg);
        (outErr as Error & { statusCode?: number; code?: string; recoverable?: boolean; document?: FiscalDocument }).statusCode = 503;
        (outErr as Error & { code?: string }).code =
          errCode === 'FISCAL_PROVIDER_AUTH' ? errCode : 'FISCAL_PROVIDER_UNAVAILABLE';
        (outErr as Error & { recoverable?: boolean }).recoverable = true;
        (outErr as Error & { document?: FiscalDocument }).document = pendingDoc;
        throw outErr;
      }

      // Rejeição SEFAZ retornada via HTTP 422 pelo provedor: persiste documento rejeitado com código e mensagem amigável
      const statusCode =
        providerErr && typeof providerErr === 'object' ? Number((providerErr as { statusCode?: number }).statusCode || 0) : 0;
      if (statusCode === 422) {
        const sefazCode = String((providerErr as { sefazCode?: string }).sefazCode || '999');
        const sefazMessage = String(
          (providerErr as { sefazMessage?: string }).sefazMessage ||
            (providerErr instanceof Error ? providerErr.message : 'Rejeição SEFAZ'),
        );
        const friendlyError =
          providerErr instanceof Error ? providerErr.message : mapSefazRejection(sefazCode, sefazMessage);

        const rejectedDoc: FiscalDocument = stripUndefined({
          id: docId,
          organizationId: input.organizationId,
          storeId: input.storeId,
          model: input.model,
          serie,
          number: allocatedNumber,
          accessKey: '',
          protocol: '',
          status: 'rejected',
          environment: envLabel,
          provider: ctx.provider,
          externalId: externalRef,
          externalRef,
          orderOrSaleId: input.orderOrSaleId,
          customerName: input.customerName || 'CONSUMIDOR FINAL',
          customerDocument: rawRecipientDoc ? maskDocument(rawRecipientDoc) : '',
          discountBrl: accounting.discountBrl,
          freightBrl: accounting.freightBrl,
          additionsBrl: accounting.additionsBrl,
          totalBrl: accounting.totalBrl,
          ...noteContent,
          xmlContent: '',
          danfeSummary: `${input.model === '65' ? 'NFC-e' : 'NF-e'} #${allocatedNumber} Série ${serie} · Rejeitada`,
          sefazCode,
          sefazMessage,
          friendlyError,
          cceHistory: [],
          ...(priorHistory.length > 0 ? { attemptsHistory: priorHistory } : {}),
          issuedAt: new Date().toISOString(),
        });

        await Promise.all([
          adminDb.doc(`stores/${input.storeId}/fiscalDocuments/${docId}`).set(
            stripUndefined({
              ...rejectedDoc,
              createdAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            }),
            { merge: true },
          ),
          lockRef.set(
            stripUndefined({
              state: 'completed',
              docId,
              allocatedNumber,
              status: 'rejected',
              lastPayloadHash: payloadHash,
              updatedAt: FieldValue.serverTimestamp(),
            }),
            { merge: true },
          ),
        ]);

        await this.linkOrderToDocument(linkedOrderRef, docId);
        (providerErr as Error & { document?: FiscalDocument }).document = rejectedDoc;
        throw providerErr;
      }

      // Nada foi enviado: devolve o número e libera a venda para uma nova tentativa.
      await adminDb.runTransaction(async (tx) => {
        const settingsSnap = await tx.get(fiscalSettingsRef);
        const settings = (settingsSnap.data() || {}) as StoredFiscalSettingsDoc;
        const isSameSerie = normalizeSerieKey(settings[serieField] || serie) === normalizeSerieKey(serie);
        if (decision.action === 'emit' && isSameSerie && Number(settings[numberField] || 0) === allocatedNumber + 1) {
          tx.set(fiscalSettingsRef, { [numberField]: allocatedNumber }, { merge: true });
        }
        if (previousDoc) {
          tx.set(lockRef, { state: 'completed', lastPayloadHash: '' }, { merge: true });
        } else if (decision.action === 'recover_or_emit') {
          tx.set(lockRef, { state: 'failed_recoverable' }, { merge: true });
        } else {
          tx.delete(lockRef);
        }
      });
      throw providerErr;
    }

    const finalAttemptsHistory =
      priorHistory.length > 0
        ? [
            ...priorHistory,
            stripUndefined({
              attempt: attemptNumber,
              number: emissionDoc.number || allocatedNumber,
              status: emissionDoc.status,
              sefazCode: emissionDoc.sefazCode,
              sefazMessage: emissionDoc.sefazMessage,
              at: emissionDoc.issuedAt || new Date().toISOString(),
            }),
          ]
        : [];

    const savedDoc: FiscalDocument = stripUndefined({
      id: docId,
      organizationId: input.organizationId,
      storeId: input.storeId,
      model: input.model,
      serie: emissionDoc.serie || serie,
      number: emissionDoc.number || allocatedNumber,
      accessKey: emissionDoc.accessKey || '',
      protocol: emissionDoc.protocol || '',
      status: emissionDoc.status,
      environment: emissionDoc.environment,
      provider: ctx.provider,
      externalId: emissionDoc.externalId || externalRef,
      externalRef,
      orderOrSaleId: input.orderOrSaleId,
      customerName: input.customerName || 'CONSUMIDOR FINAL',
      customerDocument: rawRecipientDoc ? maskDocument(rawRecipientDoc) : '',
      discountBrl: accounting.discountBrl,
      freightBrl: accounting.freightBrl,
      additionsBrl: accounting.additionsBrl,
      totalBrl: accounting.totalBrl,
      ...noteContent,
      xmlContent: emissionDoc.xmlContent || '',
      danfeSummary: emissionDoc.danfeSummary || '',
      ...(emissionDoc.sefazCode !== undefined ? { sefazCode: emissionDoc.sefazCode } : {}),
      ...(emissionDoc.sefazMessage !== undefined ? { sefazMessage: emissionDoc.sefazMessage } : {}),
      ...(emissionDoc.status === 'rejected' && emissionDoc.friendlyError
        ? { friendlyError: emissionDoc.friendlyError }
        : {}),
      cceHistory: previousDoc?.cceHistory || [],
      ...(finalAttemptsHistory.length > 0 ? { attemptsHistory: finalAttemptsHistory } : {}),
      issuedAt: emissionDoc.issuedAt || new Date().toISOString(),
    });

    return saveTransmitted(savedDoc, { serie, number: allocatedNumber, attempt: attemptNumber });
  }

  async listDocuments(storeId: string, filters: FiscalSearchFilters, correlationId: string): Promise<{
    items: FiscalDocument[];
    total: number;
    page: number;
    pageSize: number;
  }> {
    await assertStoreEntitlement(storeId, 'fiscal');
    const ctx = await this.loadStoreFiscalContext(storeId, correlationId);
    const collection = adminDb.collection(`stores/${storeId}/fiscalDocuments`);

    if (filters.refresh && !ctx.isDemo) {
      try {
        const pending = await collection.where('status', '==', 'processing').limit(10).get();
        for (const d of pending.docs) await this.getDocumentDetail(storeId, d.id, true, correlationId);

        const remote = await ctx.adapter.searchDocuments(filters);
        for (const r of remote.slice(0, 25)) {
          if (!r.accessKey && !r.externalId) continue;
          const matchSnap = await (r.externalId
            ? collection.where('externalId', '==', r.externalId)
            : collection.where('accessKey', '==', r.accessKey)
          )
            .limit(1)
            .get();
          if (!matchSnap.empty) {
            const existing = matchSnap.docs[0].data() as FiscalDocument;
            if (existing.provider && existing.provider !== ctx.provider) continue;
            const allowStatus = canTransitionFiscalStatus(existing.status, r.status);
            const nextStatus = allowStatus ? r.status : existing.status;
            const numbering = issuedNumberingPatch(r, existing);
            await this.saveIssuedDocument(
              matchSnap.docs[0].ref,
              stripUndefined({
                status: nextStatus,
                ...numbering,
                protocol: r.protocol || existing.protocol || '',
                accessKey: r.accessKey || existing.accessKey || '',
                sefazCode: r.sefazCode || existing.sefazCode || '',
                sefazMessage: r.sefazMessage || existing.sefazMessage || '',
                updatedAt: FieldValue.serverTimestamp(),
              }),
              existing,
              { ...existing, storeId, ...numbering },
            );
            if (existing.status !== 'authorized' && nextStatus === 'authorized') {
              await this.recordFiscalQuotaOnce(
                existing.organizationId || String(ctx.storeData.organizationId || `org_${storeId}`),
                matchSnap.docs[0].id,
                existing.issuedAt,
              );
            }
          }
        }
      } catch (err) {
        logStructured('warn', 'fiscal.documents.refresh_failed', correlationId, {
          storeId,
          provider: ctx.provider,
          message: err instanceof Error ? err.message : 'refresh error',
        });
      }
    }

    // Com filtro, a busca percorre o histórico; sem filtro, bastam as notas mais recentes.
    const hasFilter = [
      filters.provider, filters.model, filters.status, filters.startDate, filters.endDate,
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

    if (filters.provider) items = items.filter((d) => d.provider === filters.provider);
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
    await assertStoreEntitlement(storeId, 'fiscal');
    const found = await this.findDocumentRef(storeId, idOrKey);
    if (!found) {
      const err = new Error('Documento fiscal não encontrado.');
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    let current = found.doc;
    if (refresh) {
      const ctx = await this.loadStoreFiscalContext(storeId, correlationId);
      // O provedor atual não responde por nota emitida em outro: vale o que está gravado.
      const isOwnNote = !current.provider || current.provider === ctx.provider;
      const remote = isOwnNote
        ? await ctx.adapter.getDocumentStatus(current.externalId || current.accessKey || current.id)
        : null;
      if (remote) {
        const allowStatus = canTransitionFiscalStatus(current.status, remote.status);
        const nextStatus = allowStatus && remote.status ? remote.status : current.status;
        const patchForState: Partial<FiscalDocument> = {
          status: nextStatus,
          ...issuedNumberingPatch(remote, current),
          // O protocolo de autorização não é trocado pelo do cancelamento.
          protocol: nextStatus === 'canceled' && current.protocol ? current.protocol : remote.protocol || current.protocol,
          accessKey: remote.accessKey || current.accessKey,
          ...(remote.sefazCode || current.sefazCode ? { sefazCode: remote.sefazCode || current.sefazCode } : {}),
          ...(remote.sefazMessage || current.sefazMessage
            ? { sefazMessage: remote.sefazMessage || current.sefazMessage }
            : {}),
          ...(remote.xmlContent || current.xmlContent ? { xmlContent: remote.xmlContent || current.xmlContent } : {}),
          ...(nextStatus === 'rejected' && remote.friendlyError ? { friendlyError: remote.friendlyError } : {}),
        };

        // F01c: nunca escreve friendlyError: undefined no Firestore; usa FieldValue.delete() se limpando erro antigo
        const writePayload: Record<string, unknown> = stripUndefined({
          ...patchForState,
          ...(nextStatus !== 'rejected' && current.friendlyError ? { friendlyError: FieldValue.delete() } : {}),
          updatedAt: FieldValue.serverTimestamp(),
        });
        const previousStatus = current.status;
        const updated: FiscalDocument = stripUndefined({ ...current, storeId, ...patchForState });
        await this.saveIssuedDocument(found.ref, writePayload, current, updated);
        current = updated;
        if (nextStatus !== 'rejected') {
          delete current.friendlyError;
        }

        // F09: contabiliza cota atomicamente quando um documento em processamento transita para autorizado
        if (previousStatus !== 'authorized' && nextStatus === 'authorized') {
          await this.recordFiscalQuotaOnce(
            current.organizationId || String(ctx.storeData.organizationId || `org_${storeId}`),
            current.id,
            current.issuedAt,
          );
        }
      }
    }
    return {
      ...current,
      customerDocument: current.customerDocument ? maskDocument(current.customerDocument) : '',
    };
  }

  async downloadXml(storeId: string, idOrKey: string, correlationId: string): Promise<FiscalBinaryPayload> {
    await assertStoreEntitlement(storeId, 'fiscal');
    const found = await this.findDocumentRef(storeId, idOrKey);
    const ctx = await this.loadStoreFiscalContext(storeId, correlationId);
    if (found && !ctx.isDemo && !['authorized', 'canceled'].includes(found.doc.status)) {
      const err = new Error('XML autorizado disponível apenas para documentos fiscais autorizados ou cancelados.');
      (err as Error & { statusCode?: number; code?: string }).statusCode = 404;
      (err as Error & { code?: string }).code = 'FISCAL_XML_UNAVAILABLE';
      throw err;
    }
    return ctx.adapter.downloadXml(
      found?.doc.externalId || found?.doc.accessKey || idOrKey,
      found?.doc.xmlContent || undefined,
    );
  }

  async downloadPdf(storeId: string, idOrKey: string, correlationId: string): Promise<FiscalBinaryPayload> {
    await assertStoreEntitlement(storeId, 'fiscal');
    const found = await this.findDocumentRef(storeId, idOrKey);
    const ctx = await this.loadStoreFiscalContext(storeId, correlationId);
    if (!ctx.isDemo && !['authorized', 'canceled'].includes(found?.doc.status || '')) {
      throw new FiscalError(404, 'FISCAL_PDF_UNAVAILABLE', 'O DANFE só existe para notas autorizadas ou canceladas.');
    }
    return ctx.adapter.downloadPdf(found?.doc.externalId || found?.doc.accessKey || idOrKey, found?.doc);
  }

  async cancelDocument(input: {
    storeId: string;
    idOrKey: string;
    reason: string;
    actorUid: string;
    correlationId: string;
  }) {
    await assertStoreEntitlement(input.storeId, 'fiscal');
    const reason = input.reason.trim();
    if (reason.length < 15) {
      const err = new Error('A justificativa de cancelamento SEFAZ exige no mínimo 15 caracteres.');
      (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
      (err as Error & { code?: string }).code = 'FISCAL_CANCEL_REASON_TOO_SHORT';
      throw err;
    }
    const found = await this.findDocumentRef(input.storeId, input.idOrKey);
    if (!found) {
      const err = new Error('Documento fiscal não encontrado.');
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    if (found.doc.status === 'canceled') {
      const err = new Error('Este documento fiscal já se encontra cancelado.');
      (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
      (err as Error & { code?: string }).code = 'FISCAL_ALREADY_CANCELED';
      throw err;
    }
    if (found.doc.status !== 'authorized') {
      const err = new Error(
        `Somente documentos fiscais autorizados podem ser cancelados na SEFAZ (status atual: ${found.doc.status}).`,
      );
      (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
      (err as Error & { code?: string }).code = 'FISCAL_INVALID_STATE_FOR_CANCEL';
      throw err;
    }

    if (reason.length > 255) {
      throw new FiscalError(400, 'FISCAL_CANCEL_REASON_TOO_LONG', 'A justificativa de cancelamento aceita no máximo 255 caracteres.');
    }
    const requestedAt = Date.parse(found.doc.cancellationRequestedAt || '');
    if (Date.now() - requestedAt < 10 * 60_000) {
      throw new FiscalError(409, 'FISCAL_CANCEL_IN_PROGRESS', 'O cancelamento já foi enviado e aguarda a resposta da SEFAZ. Atualize a situação da nota.');
    }

    const ctx = await this.loadStoreFiscalContext(input.storeId, input.correlationId);
    const res = await ctx.adapter.cancelDocument(found.doc.externalId || found.doc.accessKey || found.doc.id, reason);

    if (res.pending) {
      await found.ref.set(
        {
          cancellationRequestedAt: new Date().toISOString(),
          cancellationReason: reason,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      await this.writeAudit(input.storeId, input.actorUid, {
        action: 'fiscal.cancel.request',
        entityType: 'fiscalDocument',
        entityId: found.doc.id,
        summary: `Cancelamento da nota #${found.doc.number} enviado; aguardando a SEFAZ. Motivo: ${reason}`,
      });
      return { docId: found.doc.id, ...res };
    }

    // F12: resposta HTTP 200 do provedor não implica cancelamento autorizado; só atualiza quando confirmado
    if (!res.approved) {
      const rejectionMsg = res.message || mapSefazRejection(res.sefazCode, res.sefazMessage);
      await found.ref.set(
        stripUndefined({
          lastCancellationError: rejectionMsg,
          lastCancellationCode: res.sefazCode || '999',
          updatedAt: FieldValue.serverTimestamp(),
        }),
        { merge: true },
      );

      logStructured('warn', 'fiscal.document.cancel_rejected', input.correlationId, {
        storeId: input.storeId,
        docId: found.doc.id,
        provider: ctx.provider,
        sefazCode: res.sefazCode || '999',
      });

      const err = new Error(rejectionMsg);
      (err as Error & { statusCode?: number; code?: string; sefazCode?: string }).statusCode = 422;
      (err as Error & { code?: string }).code = 'FISCAL_CANCEL_REJECTED';
      (err as Error & { sefazCode?: string }).sefazCode = res.sefazCode || '999';
      throw err;
    }

    await found.ref.set(
      stripUndefined({
        status: 'canceled',
        cancellationReason: reason,
        cancellationProtocol: res.protocol,
        ...(res.sefazCode ? { sefazCode: res.sefazCode } : {}),
        ...(res.sefazMessage ? { sefazMessage: res.sefazMessage } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      }),
      { merge: true },
    );

    await this.writeAudit(input.storeId, input.actorUid, {
      action: 'fiscal.cancel',
      entityType: 'fiscalDocument',
      entityId: found.doc.id,
      summary: `Nota #${found.doc.number} cancelada na SEFAZ. Motivo: ${reason}`,
    });
    logStructured('info', 'fiscal.document.canceled', input.correlationId, {
      storeId: input.storeId,
      docId: found.doc.id,
      provider: ctx.provider,
    });
    return { docId: found.doc.id, ...res };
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
      const err = new Error('O texto da Carta de Correção (CC-e) exige no mínimo 15 caracteres.');
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }
    if (text.length > 1000) {
      throw new FiscalError(400, 'FISCAL_CCE_TOO_LONG', 'O texto da Carta de Correção (CC-e) aceita no máximo 1000 caracteres.');
    }
    const found = await this.findDocumentRef(input.storeId, input.idOrKey);
    if (!found) {
      const err = new Error('NF-e não encontrada.');
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    if (found.doc.model !== '55') {
      const err = new Error('Carta de Correção (CC-e) só é permitida pela SEFAZ para NF-e (Modelo 55).');
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }
    if (found.doc.status !== 'authorized') {
      const err = new Error('Carta de Correção (CC-e) só pode ser emitida para NF-e autorizada.');
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }
    const history = Array.isArray(found.doc.cceHistory) ? [...found.doc.cceHistory] : [];
    const seq = history.length + 1;
    if (seq > 20) {
      throw new FiscalError(409, 'FISCAL_CCE_LIMIT', 'A SEFAZ aceita no máximo 20 cartas de correção por nota.');
    }
    const ctx = await this.loadStoreFiscalContext(input.storeId, input.correlationId);
    const res = await ctx.adapter.sendCorrectionLetter(found.doc.externalId || found.doc.accessKey || found.doc.id, text, seq);
    history.push({ seq, text, protocol: res.protocol, createdAt: new Date().toISOString() });
    await found.ref.set(stripUndefined({ cceHistory: history, updatedAt: FieldValue.serverTimestamp() }), { merge: true });
    await this.writeAudit(input.storeId, input.actorUid, {
      action: 'fiscal.cce',
      entityType: 'fiscalDocument',
      entityId: found.doc.id,
      summary: `Carta de Correção #${seq} da NF-e #${found.doc.number}: ${text}`,
    });
    return { docId: found.doc.id, seq, ...res };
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

    const ctx = await this.loadStoreFiscalContext(input.storeId, input.correlationId);
    const serieKey = normalizeSerieKey(input.serie);

    // F13: verifica sobreposição com faixas já inutilizadas ou documentos emitidos na mesma série/modelo
    const existingRanges = Array.isArray(ctx.fiscalDoc.inutilizedRanges) ? ctx.fiscalDoc.inutilizedRanges : [];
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

    const res = await ctx.adapter.inutilizeRange({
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
      const settingsData = (settingsSnap.exists ? (settingsSnap.data() as StoredFiscalSettingsDoc) : {}) || {};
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
        adminDb.doc(`stores/${input.storeId}/settings/main`),
        stripUndefined({
          [numberField]: updatedNext,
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
          provider: ctx.provider,
          externalId: docId,
          externalRef: docId,
          orderOrSaleId: `inutilizacao_${input.startNumber}_${input.endNumber}`,
          customerName: 'INUTILIZAÇÃO DE NUMERAÇÃO',
          customerDocument: '',
          totalBrl: 0,
          xmlContent: '',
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
    return { docId, ...res };
  }

  async searchInboundDfe(storeId: string, lastNsu: string | undefined, correlationId: string) {
    await assertStoreEntitlement(storeId, 'fiscal');
    const ctx = await this.loadStoreFiscalContext(storeId, correlationId);
    const cnpj = String(ctx.storeData.cnpj || '00000000000191');
    const res = await ctx.adapter.searchInboundDfe({
      // "0" é o valor inicial da tela, não um pedido para reler tudo (a SEFAZ bloqueia consultas repetidas: 656).
      lastNsu: (lastNsu !== '0' && lastNsu) || ctx.fiscalDoc.lastInboundNsu || '0',
      cnpj,
    });

    const refs = res.documents.map((doc) => adminDb.doc(`stores/${storeId}/fiscalInbound/${doc.id}`));
    const known = await Promise.all(refs.map((ref) => ref.get()));
    const batch = adminDb.batch();
    res.documents.forEach((doc, idx) => {
      const { importedToStock, manifestStatus, xmlAvailable, ...fromProvider } = doc;
      const previous = known[idx].exists ? (known[idx].data() as Partial<InboundDfeDocument>) : {};
      // F19 + Regra 5: remove quaisquer propriedades undefined (ex.: documento-resumo sem xmlContent)
      batch.set(
        refs[idx],
        stripUndefined({
          ...fromProvider,
          // O que a loja já fez com a nota (importar, manifestar) não é desfeito por uma nova consulta.
          importedToStock: previous.importedToStock ?? importedToStock,
          manifestStatus:
            manifestStatus === 'pendente' && previous.manifestStatus ? previous.manifestStatus : manifestStatus,
          xmlAvailable: Boolean(xmlAvailable || previous.xmlContent),
          updatedAt: FieldValue.serverTimestamp(),
        }),
        { merge: true },
      );
    });
    batch.set(
      adminDb.doc(`stores/${storeId}/settings/fiscal`),
      stripUndefined({
        lastInboundNsu: res.lastNsu,
        inboundStartDate: ctx.fiscalDoc.inboundStartDate || (ctx.adapter.downloadInboundXml ? getCalendarDateSaoPaulo() : undefined),
        updatedAt: FieldValue.serverTimestamp(),
      }),
      { merge: true },
    );
    await batch.commit();

    let persisted = await this.listStoredInbound(storeId);
    if (await this.fillInboundXml(storeId, ctx.adapter, [...res.documents, ...persisted])) {
      persisted = await this.listStoredInbound(storeId);
    }

    return {
      lastNsu: res.lastNsu,
      maxNsu: res.maxNsu,
      provider: ctx.provider,
      documents: persisted.length > 0 ? persisted : res.documents,
    };
  }

  /** O XML só é liberado depois da ciência; quem ainda não tem é tentado de novo a cada consulta. */
  private async fillInboundXml(storeId: string, adapter: IFiscalProvider, notes: InboundDfeDocument[]): Promise<number> {
    if (!adapter.downloadInboundXml) return 0;
    const stored = new Set(notes.filter((n) => n.xmlContent).map((n) => n.id));
    const pending = [...new Map(notes.map((n) => [n.id, n])).values()].filter(
      (n) => !stored.has(n.id) && !REFUSED_MANIFEST.has(n.manifestStatus),
    );
    let filled = 0;
    for (let i = 0; i < pending.length; i += 5) {
      await Promise.all(
        pending.slice(i, i + 5).map(async (note) => {
          try {
            const xmlContent = await adapter.downloadInboundXml!(note.accessKey);
            if (!xmlContent.includes('<infNFe')) return;
            await adminDb
              .doc(`stores/${storeId}/fiscalInbound/${note.id}`)
              .set({ xmlContent, xmlAvailable: true, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
            filled += 1;
          } catch {
            // Nota ainda em resumo (HTTP 409) ou falha pontual: a próxima consulta tenta outra vez.
          }
        }),
      );
    }
    return filled;
  }

  private async listStoredInbound(storeId: string): Promise<InboundDfeDocument[]> {
    const snap = await adminDb
      .collection(`stores/${storeId}/fiscalInbound`)
      .orderBy('issuedAt', 'desc')
      .limit(50)
      .get();
    return snap.docs.map((d) => ({ ...(d.data() as Omit<InboundDfeDocument, 'id'>), id: d.id }));
  }

  async manifestInboundDfe(input: {
    storeId: string;
    chave: string;
    eventType: 'ciencia' | 'confirmacao' | 'desconhecimento' | 'nao_realizada';
    justification?: string;
    actorUid: string;
    correlationId: string;
  }) {
    await assertStoreEntitlement(input.storeId, 'fiscal');
    const ctx = await this.loadStoreFiscalContext(input.storeId, input.correlationId);
    const justification = String(input.justification || '').trim();
    if (input.eventType === 'nao_realizada' && (justification.length < 15 || justification.length > 255)) {
      throw new FiscalError(
        400,
        'FISCAL_MANIFEST_JUSTIFICATION_REQUIRED',
        'Operação não realizada exige justificativa de 15 a 255 caracteres.',
      );
    }
    const normalizedChave = normalizeNfeAccessKey(input.chave) || input.chave;
    const res = await ctx.adapter.manifestInboundDfe({
      chave: normalizedChave,
      eventType: input.eventType,
      justification: justification || undefined,
    });

    const snap = await adminDb
      .collection(`stores/${input.storeId}/fiscalInbound`)
      .where('accessKey', '==', normalizedChave)
      .limit(1)
      .get();
    if (!snap.empty && res.status !== 'pendente') {
      await snap.docs[0].ref.set(
        stripUndefined({
          manifestStatus: res.status,
          manifestProtocol: res.protocol,
          manifestedByUid: input.actorUid,
          updatedAt: FieldValue.serverTimestamp(),
        }),
        { merge: true },
      );
    }
    await this.writeAudit(input.storeId, input.actorUid, {
      action: 'fiscal.manifest',
      entityType: 'fiscalInbound',
      entityId: normalizedChave,
      summary: `Manifestação "${input.eventType}" registrada para a nota ${normalizedChave}.`,
    });
    return res;
  }

  async updateTaxAreaRules(input: {
    storeId: string;
    taxAreaRules?: Partial<TaxAreaRule>[];
    autoIntegrateInboundNfe?: boolean;
    actorUid: string;
    origin: string;
    correlationId: string;
  }): Promise<SanitizedFiscalConfigDTO> {
    await assertStoreEntitlement(input.storeId, 'fiscal');
    const ctx = await this.loadStoreFiscalContext(input.storeId, input.correlationId);
    const mergedRules = input.taxAreaRules
      ? mergeTaxAreaRules(input.taxAreaRules)
      : mergeTaxAreaRules(ctx.fiscalDoc.taxAreaRules);
    const autoIntegrate =
      typeof input.autoIntegrateInboundNfe === 'boolean'
        ? input.autoIntegrateInboundNfe
        : ctx.fiscalDoc.autoIntegrateInboundNfe !== false;

    await adminDb.doc(`stores/${input.storeId}/settings/fiscal`).set(
      stripUndefined({
        taxAreaRules: mergedRules,
        autoIntegrateInboundNfe: autoIntegrate,
        updatedByUid: input.actorUid,
        updatedAtIso: new Date().toISOString(),
        updatedAt: FieldValue.serverTimestamp(),
      }),
      { merge: true },
    );

    logStructured('info', 'fiscal.tax_areas.updated', input.correlationId, {
      storeId: input.storeId,
      autoIntegrateInboundNfe: autoIntegrate,
      rulesCount: mergedRules.length,
    });

    return this.getSanitizedConfig(input.storeId, input.origin);
  }

  async downloadMonthlyXmlZip(
    storeId: string,
    targetMonth: string,
    correlationId: string,
  ): Promise<FiscalBinaryPayload & { count: number; targetMonth: string }> {
    await assertStoreEntitlement(storeId, 'fiscal');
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

    const ctx = await this.loadStoreFiscalContext(storeId, correlationId);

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
      let xml = String(doc.xmlContent || '').trim();
      if (!xml && !ctx.isDemo) {
        try {
          const downloaded = await ctx.adapter.downloadXml(doc.externalId || doc.accessKey || doc.id);
          xml = downloaded.buffer.toString('utf8').trim();
        } catch {
          xml = '';
        }
      }

      if (!xml) {
        missingXmlDocs.push({
          id: doc.id,
          model: doc.model,
          serie: doc.serie,
          number: doc.number,
          status: doc.status,
          accessKey: doc.accessKey || '',
          motivo: 'XML autorizado indisponível no armazenamento e no provedor',
        });
        continue;
      }

      exportedDocs.push(doc);
      const safeKey = String(doc.accessKey || doc.id).replace(/[^a-zA-Z0-9_-]/g, '');
      const filename = `mod${doc.model}_serie${String(doc.serie || '001').replace(/\D/g, '')}_num${doc.number}_${safeKey}.xml`;
      entries.push({ name: filename, content: xml });
    }

    const manifest = {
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
    lastNsu?: string;
    targetAccessKey?: string;
    reapplyTaxOnly?: boolean;
    itemOverrides?: InboundItemTaxOverrideInput[];
    actorUid: string;
    actorName?: string;
    correlationId: string;
  }): Promise<{
    integratedNotesCount: number;
    /** Notas anteriores ao início da captura, à espera de lançamento manual. */
    waitingManualCount: number;
    skippedAlreadyIntegratedCount: number;
    updatedTaxNotesCount: number;
    totalItemsIntegrated: number;
    notes: InboundDfeDocument[];
  }> {
    await assertStoreEntitlement(input.storeId, 'fiscal');
    const ctx = await this.loadStoreFiscalContext(input.storeId, input.correlationId);
    const storeCnpj = normalizeCnpj(String(ctx.storeData.cnpj || ''));
    const storeUf = ctx.uf;
    const taxRegime = ctx.taxRegime;
    const areaRules = mergeTaxAreaRules(ctx.fiscalDoc.taxAreaRules);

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

    let inboundNotes: InboundDfeDocument[];
    try {
      inboundNotes = (await this.searchInboundDfe(input.storeId, input.lastNsu, input.correlationId)).documents;
    } catch (err) {
      // Provedor sem consulta de entrada: as notas já guardadas ainda podem ser integradas.
      if ((err as { code?: string }).code !== 'FISCAL_OPERATION_NOT_SUPPORTED') throw err;
      inboundNotes = await this.listStoredInbound(input.storeId);
      if (inboundNotes.length === 0) throw err;
    }

    const targetKeyNorm = input.targetAccessKey ? normalizeNfeAccessKey(input.targetAccessKey) : '';
    const candidateNotes = targetKeyNorm
      ? inboundNotes.filter((n) => normalizeNfeAccessKey(n.accessKey) === targetKeyNorm)
      : inboundNotes;

    const captureStart =
      ctx.fiscalDoc.inboundStartDate || (ctx.adapter.downloadInboundXml ? getCalendarDateSaoPaulo() : '');
    let integratedNotesCount = 0;
    let waitingManualCount = 0;
    let skippedAlreadyIntegratedCount = 0;
    let updatedTaxNotesCount = 0;
    let totalItemsIntegrated = 0;

    const overridesList = Array.isArray(input.itemOverrides) ? input.itemOverrides : [];
    const actorName = String(input.actorName || 'Integração Automática NF-e').slice(0, 120);

    for (const note of candidateNotes) {
      // F19: tolera documento-resumo (resNFe) sem XML sem derrubar a integração
      if (!note.xmlContent || !String(note.xmlContent).trim()) continue;
      // Nota que a loja recusou não é compra dela.
      if (REFUSED_MANIFEST.has(note.manifestStatus)) continue;
      // Compra anterior à captura já deve estar no estoque: só entra se o lojista pedir esta nota.
      if (!targetKeyNorm && !note.importedToStock && note.issuedAt < captureStart) {
        waitingManualCount += 1;
        continue;
      }

      let parsed;
      try {
        parsed = parseNfeSupplierXml(note.xmlContent);
      } catch {
        continue;
      }

      // F25: comparação de CNPJ compatível com formato numérico e alfanumérico
      const destCnpj = normalizeCnpj(parsed.destinationCnpj || note.destinationCnpj || '');
      if (!ctx.isDemo && storeCnpj.length === 14 && destCnpj.length === 14 && destCnpj !== storeCnpj) {
        continue;
      }

      const normalizedAccessKey = normalizeNfeAccessKey(parsed.nfeKey || note.accessKey);
      const lockAccessKeyId = (normalizedAccessKey || note.id || crypto.randomUUID()).replace(/[^a-zA-Z0-9_-]/g, '_');

      const alreadyImported = Boolean(note.importedToStock);
      if (alreadyImported && !input.reapplyTaxOnly) {
        skippedAlreadyIntegratedCount += 1;
        continue;
      }

      // Manifesta ciência automaticamente se pendente
      if (!alreadyImported && note.manifestStatus === 'pendente') {
        try {
          await this.manifestInboundDfe({
            storeId: input.storeId,
            chave: normalizedAccessKey || note.accessKey,
            eventType: 'ciencia',
            actorUid: input.actorUid,
            correlationId: input.correlationId,
          });
        } catch {
          // Segue integração mesmo se manifestação remota retornar aviso em homologação
        }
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

        if (isAlreadyImportedInDb && !input.reapplyTaxOnly) {
          return { status: 'skipped' as const, itemsCount: 0 };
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
      } else {
        skippedAlreadyIntegratedCount += 1;
      }
    }

    const refreshedSnap = await adminDb
      .collection(`stores/${input.storeId}/fiscalInbound`)
      .orderBy('issuedAt', 'desc')
      .limit(50)
      .get();
    const notes = refreshedSnap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<InboundDfeDocument, 'id'>),
    }));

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
      skippedAlreadyIntegratedCount,
      updatedTaxNotesCount,
      totalItemsIntegrated,
      notes,
    };
  }

  async handleWebhook(input: {
    provider: FiscalProviderKey;
    secretHeader?: string;
    signatureHeader?: string;
    deliveryIdHeader?: string;
    rawBody?: Buffer;
    payload: Record<string, unknown>;
    correlationId: string;
  }): Promise<{ ok: boolean; duplicate?: boolean; unmatched?: boolean; ignoredRegression?: boolean; updatedDocId?: string }> {
    // F14 + F15: exige segredo configurado e valida HMAC-SHA256 sobre rawBody (ou header de segredo) em tempo constante
    verifyWebhookAuth({
      provider: input.provider,
      signatureHeader: input.signatureHeader,
      secretHeader: input.secretHeader,
      rawBody: input.rawBody,
      payload: input.payload,
    });

    const adapter = createFiscalProvider(input.provider, {
      storeId: String(input.payload.storeId || 'webhook'),
      environment: 'producao',
      isDemo: false,
      correlationId: input.correlationId,
    });

    // F16: deduplicação por ID de entrega/evento (não somente ID da nota)
    const event = adapter.parseWebhookEvent(input.payload, input.deliveryIdHeader);
    const safeEventId = event.eventId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
    const eventDocRef = adminDb.doc(`fiscalWebhookEvents/${safeEventId}`);

    const txResult = await this.applyProviderEvent(input.provider, event, eventDocRef);
    if (txResult.duplicate) return { ok: true, duplicate: true };

    logStructured('info', 'fiscal.webhook.processed', input.correlationId, {
      provider: input.provider,
      eventId: event.eventId,
      updatedDocId: txResult.updatedDocId || 'none',
      unmatched: txResult.unmatched,
      ignoredRegression: txResult.ignoredRegression,
    });

    return {
      ok: true,
      ...(txResult.unmatched ? { unmatched: true } : {}),
      ...(txResult.ignoredRegression ? { ignoredRegression: true } : {}),
      updatedDocId: txResult.updatedDocId,
    };
  }

  /** Índice global nota do provedor → loja: o webhook oficial da Notaas não informa a loja. */
  private externalIndexRef(provider: FiscalProviderKey, externalId: string) {
    return adminDb.doc(`fiscalExternalRefs/${`${provider}_${externalId}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 200)}`);
  }

  /**
   * Registra a nota no índice e aplica avisos que chegaram antes dela ser gravada.
   * Retorna o documento atualizado quando algum aviso pendente mudou a situação.
   */
  private async linkExternalDocument(
    provider: FiscalProviderKey,
    storeId: string,
    doc: FiscalDocument,
    correlationId: string,
  ): Promise<FiscalDocument | null> {
    if (!doc.externalId || doc.externalId === doc.externalRef) return null;
    const indexRef = this.externalIndexRef(provider, doc.externalId);
    await indexRef.set({ provider, storeId, docId: doc.id, updatedAt: FieldValue.serverTimestamp() });
    const waiting = await adminDb.collection('fiscalWebhookEvents').where('externalIndexId', '==', indexRef.id).get();
    let applied = false;
    for (const snap of waiting.docs) {
      const data = snap.data() as { status?: string; event?: FiscalWebhookNormalizedEvent };
      if (data.status !== 'unmatched' || !data.event) continue;
      const result = await this.applyProviderEvent(provider, data.event, snap.ref);
      applied = applied || Boolean(result.updatedDocId);
    }
    if (!applied) return null;
    logStructured('info', 'fiscal.webhook.replayed', correlationId, { storeId, provider, docId: doc.id });
    const fresh = await adminDb.doc(`stores/${storeId}/fiscalDocuments/${doc.id}`).get();
    return { ...(fresh.data() as Omit<FiscalDocument, 'id'>), id: fresh.id };
  }

  /** F17 + F18: registro do aviso, atualização monotônica da nota e auditoria na mesma transação. */
  private async applyProviderEvent(
    provider: FiscalProviderKey,
    event: FiscalWebhookNormalizedEvent,
    eventDocRef: FirebaseFirestore.DocumentReference,
  ): Promise<{ duplicate: boolean; unmatched: boolean; ignoredRegression: boolean; updatedDocId?: string }> {
    let knownRef: FirebaseFirestore.DocumentReference | null = null;
    if (event.storeId) {
      for (const key of [event.externalId, event.accessKey, event.externalRef]) {
        const found = key ? await this.findDocumentRef(event.storeId, key) : null;
        if (found) {
          knownRef = found.ref;
          break;
        }
      }
    }
    const indexRef = event.externalId ? this.externalIndexRef(provider, event.externalId) : null;

    const outcome = await adminDb.runTransaction(async (tx) => {
      const [alreadySnap, indexSnap] = await Promise.all([tx.get(eventDocRef), indexRef ? tx.get(indexRef) : null]);
      if (alreadySnap.exists && alreadySnap.data()?.status === 'processed') {
        return { duplicate: true, unmatched: false, ignoredRegression: false };
      }
      const link = indexSnap?.exists ? (indexSnap.data() as { storeId: string; docId: string }) : null;
      const docRef = knownRef || (link ? adminDb.doc(`stores/${link.storeId}/fiscalDocuments/${link.docId}`) : null);
      const docSnap = docRef ? await tx.get(docRef) : null;

      const eventBase = {
        provider,
        eventId: event.eventId,
        storeId: event.storeId || link?.storeId || '',
        accessKey: event.accessKey || '',
        targetStatus: event.status || '',
        receivedAt: FieldValue.serverTimestamp(),
      };
      const owner = (docSnap?.data() as FiscalDocument | undefined)?.provider;
      if (!docRef || !docSnap?.exists || (owner && owner !== provider)) {
        // Aviso adiantado, de nota emitida fora do CampoPet ou por outro provedor: fica guardado até a nota aparecer.
        tx.set(
          eventDocRef,
          stripUndefined({ ...eventBase, status: 'unmatched', externalIndexId: indexRef?.id || '', event }),
        );
        return { duplicate: false, unmatched: true, ignoredRegression: false };
      }

      const current = { ...(docSnap.data() as Omit<FiscalDocument, 'id'>), id: docSnap.id };
      const transitionAllowed = event.status ? canTransitionFiscalStatus(current.status, event.status) : true;
      const numbering = transitionAllowed ? issuedNumberingPatch(event, current) : {};
      const settingsRef = adminDb.doc(`stores/${current.storeId}/settings/fiscal`);
      const settings = ((await tx.get(settingsRef)).data() || {}) as StoredFiscalSettingsDoc;
      const storeNumbering = await this.storeNumberingPatch(settings, current, { ...current, ...numbering });
      if (storeNumbering) tx.set(settingsRef, storeNumbering, { merge: true });
      const cancelRefused = !transitionAllowed && event.status === 'rejected' && Boolean(current.cancellationRequestedAt);

      if (transitionAllowed && event.status) {
        const canceling = event.status === 'canceled';
        tx.set(
          docRef,
          stripUndefined({
            status: event.status,
            // O protocolo do cancelamento não substitui o de autorização.
            ...(event.protocol ? { [canceling ? 'cancellationProtocol' : 'protocol']: event.protocol } : {}),
            ...(canceling ? { cancellationRequestedAt: FieldValue.delete() } : {}),
            ...(event.accessKey ? { accessKey: event.accessKey } : {}),
            ...numbering,
            ...(event.sefazCode ? { sefazCode: event.sefazCode } : {}),
            ...(event.sefazMessage ? { sefazMessage: event.sefazMessage } : {}),
            ...(event.status === 'rejected'
              ? { friendlyError: mapSefazRejection(event.sefazCode, event.sefazMessage) }
              : current.friendlyError
                ? { friendlyError: FieldValue.delete() }
                : {}),
            ...(event.xmlContent ? { xmlContent: event.xmlContent } : {}),
            updatedAt: FieldValue.serverTimestamp(),
          }),
          { merge: true },
        );
      } else if (cancelRefused) {
        tx.set(
          docRef,
          {
            cancellationRequestedAt: FieldValue.delete(),
            lastCancellationError: mapSefazRejection(event.sefazCode, event.sefazMessage),
            lastCancellationCode: event.sefazCode || '999',
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      }

      const label = provider.toUpperCase();
      tx.set(adminDb.doc(`stores/${current.storeId}/auditLogs/whk_${crypto.randomUUID().slice(0, 12)}`), {
        action: `fiscal.webhook.${provider}`,
        entityType: 'fiscalDocument',
        entityId: current.id,
        summary: transitionAllowed
          ? `Webhook ${label} atualizou nota para ${event.status || current.status}`
          : `Webhook ${label} ignorado por regressão de estado (${current.status} -> ${event.status})`,
        actorUid: 'system_webhook',
        actorEmail: '',
        actorRole: 'system',
        createdAt: FieldValue.serverTimestamp(),
      });
      tx.set(eventDocRef, {
        ...eventBase,
        status: 'processed',
        updatedDocId: current.id,
        ignoredRegression: !transitionAllowed,
      });
      return {
        duplicate: false,
        unmatched: false,
        ignoredRegression: !transitionAllowed,
        updatedDocId: current.id,
        authorized:
          transitionAllowed && event.status === 'authorized' && current.status !== 'authorized'
            ? { organizationId: current.organizationId, issuedAt: current.issuedAt }
            : undefined,
      };
    });

    // F09: contabiliza a cota uma única vez quando o aviso confirma a autorização
    if ('authorized' in outcome && outcome.authorized?.organizationId && outcome.updatedDocId) {
      await this.recordFiscalQuotaOnce(outcome.authorized.organizationId, outcome.updatedDocId, outcome.authorized.issuedAt);
    }
    return {
      duplicate: outcome.duplicate,
      unmatched: outcome.unmatched,
      ignoredRegression: outcome.ignoredRegression,
      ...('updatedDocId' in outcome && outcome.updatedDocId ? { updatedDocId: outcome.updatedDocId } : {}),
    };
  }
}

export const fiscalService = new FiscalService();

/**
 * Facade retrocompatível para o fluxo PDV sync-sale existente.
 */
export const notaasFiscalProvider = {
  async issueDocument(input: {
    storeId: string;
    organizationId: string;
    model: '65' | '55';
    orderOrSaleId: string;
    customerName: string;
    customerDocument?: string;
    paymentMethod: string;
    totalBrl: number;
    items: FiscalEmissionItem[];
    actorUid: string;
    correlationId: string;
  }): Promise<FiscalDocument> {
    return fiscalService.emitDocument({
      ...input,
      clientTransactionId: input.orderOrSaleId,
    });
  },
};
