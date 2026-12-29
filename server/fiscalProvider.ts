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
  FiscalDocumentStatus,
  FiscalEnvironment,
  FiscalProviderKey,
  FiscalReturnSource,
  InboundAcceptanceMode,
  InboundDfeDocument,
  InboundItemTaxAdjustment,
  Product,
  ProductVariant,
  SanitizedFiscalConfigDTO,
  StoreMainSettings,
  StoreNotification,
  TaxAreaRule,
  TaxRegime,
} from '../src/types/domain.ts';
import {
  buildInboundAcceptanceNotificationPayload,
  canTransitionFiscalStatus,
  computeInboundItemTaxAdjustment,
  computeRegularRegimeIbsCbs,
  evaluateInboundAutoAcceptance,
  fromCents,
  getMonthlyXmlAvailability,
  getYearMonthSaoPaulo,
  inferUfFromAccessKey,
  mapPaymentMethodToSefazCode,
  mergePersistedInboundNote,
  mergeTaxAreaRules,
  normalizeInboundAcceptanceMode,
  resolveOutboundSaleCfop,
  TAX_AREA_LABELS,
  toCents,
  validateAndNormalizeFiscalTotals,
  type InboundItemTaxOverrideInput,
  type RegularRegimeIbsCbsItem,
} from '../src/lib/fiscalAutomation.ts';
import {
  computeNfeAccessKeyDv,
  formatCnpj,
  isValidCnpj,
  isValidCpfOrCnpj,
  normalizeCnpj,
  normalizeCpfOrCnpj,
  normalizeNfeAccessKey,
} from '../src/lib/fiscalIdentifiers.ts';
import { maskApiKey, maskCnpj, maskDocument } from '../src/lib/masking.ts';
import { parseNfeSupplierXml } from '../src/lib/nfeXmlParser.ts';
import { adminDb } from './firebaseAdmin.ts';
import { assertEntitlementForStore } from './entitlementGuard.ts';
import { FiscalError } from './fiscalErrors.ts';
import {
  buildNotaasEmissionBody,
  MANIFEST_EVENT_CODES,
  resolveNotaasTarget,
  toNotaasInboundDocument,
  type NotaasContract,
} from './notaasPlatformContract.ts';
import { logStructured } from './logger.ts';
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

export interface FiscalRecipientAddress {
  logradouro: string;
  numero: string;
  bairro: string;
  codigoMunicipio: string;
  cidade: string;
  uf: string;
  cep: string;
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
  csosn?: string;
  cest?: string;
  icmsSt?: boolean;
  icmsPercent?: number;
  pisPercent?: number;
  cofinsPercent?: number;
  monofasicoPisCofins?: boolean;
  originalItemNumber?: number;
  ibsPercent?: number;
  cbsPercent?: number;
  ibsCbsClass?: string;
  ibsCbs?: RegularRegimeIbsCbsItem;
  excludeFromFiscal?: boolean;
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
  isEntry?: boolean;
  confirmResend?: boolean;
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

export interface IFiscalProvider {
  readonly providerKey: FiscalProviderKey;
  readonly endpoints: FiscalEndpointMap;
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
  cancelDocument(idOrKey: string, reason: string): Promise<{
    approved: boolean;
    pending?: boolean;
    protocol: string;
    status: FiscalDocumentStatus;
    sefazCode?: string;
    sefazMessage?: string;
    message: string;
  }>;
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

function normalizeSefazStatusToDocStatus(raw: string | undefined | null): FiscalDocumentStatus {
  const s = String(raw || '').trim().toLowerCase();
  if (['authorized', 'autorizado', 'autorizada', 'issued', '100', '150'].includes(s)) return 'authorized';
  if (['canceled', 'cancelled', 'cancelado', 'cancelada', '101', '135'].includes(s)) return 'canceled';
  if (['rejected', 'rejeitado', 'rejeitada', 'denied', 'denegado', 'error', 'failed', 'falha', '301', '302'].includes(s)) return 'rejected';
  if (['inutilized', 'inutilizado', 'inutilizada', '102'].includes(s)) return 'inutilized';
  if (['pending_contingency', 'contingencia', 'contingency'].includes(s)) return 'pending_contingency';
  return 'processing';
}

function generateSyntheticAccessKey(
  cnpj: string,
  model: '55' | '65',
  serie: string,
  number: number,
): string {
  const cleanCnpj = normalizeCnpj(cnpj || '00000000000191').padEnd(14, '0').slice(0, 14);
  const now = new Date();
  const aamm = `${String(now.getUTCFullYear()).slice(-2)}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const paddedSerie = serie.replace(/\D/g, '').padStart(3, '0').slice(-3);
  const paddedNum = String(number).padStart(9, '0').slice(-9);
  const randomCode = crypto.randomInt(10000000, 99999999).toString();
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
 * Gera um PDF válido minimalista (DANFE simplificado) para modo demo ou fallback local
 * quando o provedor retorna apenas XML/metadados.
 */
function buildFallbackDanfePdf(doc: {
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
  const pdf = [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
    '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    `5 0 obj << /Length ${Buffer.byteLength(stream, 'utf8')} >> stream\n${stream}endstream endobj`,
    'xref',
    '0 6',
    '0000000000 65535 f ',
    '0000000009 00000 n ',
    '0000000058 00000 n ',
    '0000000115 00000 n ',
    '0000000241 00000 n ',
    '0000000309 00000 n ',
    `trailer << /Size 6 /Root 1 0 R >>\nstartxref\n${360 + Buffer.byteLength(stream, 'utf8')}\n%%EOF`,
  ].join('\n');
  return Buffer.from(pdf, 'utf8');
}

function buildDemoInboundNotes(provider: FiscalProviderKey, issuerSeedCnpj: string): InboundDfeDocument[] {
  const key1 = generateSyntheticAccessKey('11222333000181', '55', '001', 48219);
  const key2 = generateSyntheticAccessKey('44555666000199', '55', '002', 9104);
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

  protected assertLiveConfigured(): { baseUrl: string; headers: Record<string, string> } {
    const baseUrl = this.resolveBaseUrl().replace(/\/+$/, '');
    const headers = this.resolveAuthHeaders();
    if (!baseUrl) {
      const err = new Error(
        `URL base do provedor ${this.providerKey.toUpperCase()} não configurada para o ambiente ${this.config.environment}.`,
      );
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }
    if (!headers.Authorization && !headers['x-api-key']) {
      const err = new Error(
        `Credencial (API Key / Token) do provedor ${this.providerKey.toUpperCase()} não configurada. Informe a chave no Hub Fiscal ou nas variáveis de ambiente.`,
      );
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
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

    if (!res.ok) {
      const cStat = parsed.cStat ?? parsed.sefazCode ?? parsed.code;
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
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: accept,
        ...headers,
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      const err = new Error(`Não foi possível baixar o arquivo fiscal (${this.providerKey.toUpperCase()} HTTP ${res.status}).`);
      (err as Error & { statusCode?: number }).statusCode = res.status >= 500 ? 502 : res.status;
      throw err;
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
    const validUntil = input.validUntil || new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);
    const subject = input.subject || `Certificado A1 (${this.providerKey.toUpperCase()})`;
    const daysLeft = Math.floor((new Date(validUntil).getTime() - Date.now()) / 86_400_000);
    const status: 'valid' | 'expiring_soon' | 'expired' =
      daysLeft < 0 ? 'expired' : daysLeft <= 30 ? 'expiring_soon' : 'valid';

    if (this.config.isDemo) {
      return { thumbprint, subject, validUntil, status };
    }

    const endpoint = this.endpoints.uploadCertificate.replace('{companyId}', encodeURIComponent(input.companyId || this.config.storeId));
    const payload =
      this.providerKey === 'nnotas'
        ? { arquivo_pfx_base64: cleanB64, senha: input.password }
        : { pfxBase64: cleanB64, password: input.password };

    const resp = await this.requestJson<Record<string, unknown>>('POST', endpoint, payload);
    return {
      thumbprint: String(resp.thumbprint || resp.sha1 || thumbprint),
      subject: String(resp.subject || resp.titular || subject),
      validUntil: String(resp.validUntil || resp.valido_ate || validUntil).slice(0, 10),
      status,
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
      const cStat = String(data.cStat || data.status_code || '107');
      const xMotivo = String(data.xMotivo || data.message || 'Serviço em Operação');
      return {
        ok: cStat === '107' || data.ok === true || data.online === true,
        provider: this.providerKey,
        environment: this.config.environment,
        uf: safeUf,
        sefazStatus: cStat === '107' || data.online === true ? 'online' : 'unstable',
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
        sefazStatus: 'offline',
        cStat: '999',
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
    const tPag = mapPaymentMethodToSefazCode(input.paymentMethod);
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
            chave_referenciada: input.referenceAccessKey || undefined,
            destinatario: {
              nome: input.customerName || 'CONSUMIDOR FINAL',
              documento: recipientDocNormalized,
              ie: input.customerStateRegistration || undefined,
              uf: input.customerUf || undefined,
            },
            pagamentos: [
              {
                forma: tPag,
                descricao: input.paymentMethod,
                valor: input.totalBrl,
              },
            ],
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
                ...(isRegularRegime ? { cst: it.csosn || '00' } : { csosn: it.csosn || '102' }),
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
            chaveReferenciada: input.referenceAccessKey || undefined,
            destinatario: {
              nome: input.customerName || 'CONSUMIDOR FINAL',
              documento: recipientDocNormalized,
              ie: input.customerStateRegistration || undefined,
              uf: input.customerUf || undefined,
            },
            pagamentos: [
              {
                forma: tPag,
                descricao: input.paymentMethod,
                valor: input.totalBrl,
              },
            ],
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
                ...(isRegularRegime ? { cst: it.csosn || '00' } : { csosn: it.csosn || '102' }),
                cest: it.cest || undefined,
                ...(it.ibsCbs ? { impostos: { ibsCbs: it.ibsCbs } } : {}),
              }),
            ),
          });

    const data = await this.requestJson<Record<string, unknown>>('POST', endpoint, payload, input.externalRef);
    const status = normalizeSefazStatusToDocStatus(String(data.status || data.situacao || 'processing'));
    const sefazCode = String(data.cStat || data.sefazCode || (status === 'authorized' ? '100' : ''));
    const sefazMessage = String(data.xMotivo || data.sefazMessage || data.message || '');
    const accessKey = normalizeNfeAccessKey(String(data.accessKey || data.chave_acesso || data.chave || ''));
    const protocol = String(data.protocol || data.protocolo || '');
    const docOut: CanonicalFiscalDocument = {
      id: `fdoc_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
      externalId: String(data.id || data.externalId || data.nota_id || input.externalRef),
      externalRef: input.externalRef,
      provider: this.providerKey,
      environment: envLabel,
      model: input.model,
      serie: input.serie,
      number: Number(data.number || data.numero || input.number),
      accessKey,
      protocol,
      status,
      sefazCode,
      sefazMessage,
      ...(status === 'rejected' ? { friendlyError: mapSefazRejection(sefazCode, sefazMessage) } : {}),
      xmlContent: String(data.xml || data.xmlContent || ''),
      danfeSummary: `${input.model === '65' ? 'NFC-e' : 'NF-e'} #${input.number} Série ${input.serie} · ${accessKey || 'Processando'}`,
      issuedAt: String(data.issuedAt || data.data_emissao || new Date().toISOString()),
    };
    return {
      document: docOut,
      rawStatus: String(data.status || data.situacao || ''),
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
      const status = normalizeSefazStatusToDocStatus(String(r.status || r.situacao || 'authorized'));
      return {
        id: String(r.id || r.externalId || r.nota_id || crypto.randomUUID()),
        externalId: String(r.id || r.externalId || r.nota_id || ''),
        externalRef: String(r.externalRef || r.referencia_externa || ''),
        provider: this.providerKey,
        environment: this.config.environment === 'producao' ? 'production' : 'homologation',
        model: String(r.model || r.modelo || '65') === '55' ? '55' : '65',
        serie: String(r.serie || '001'),
        number: Number(r.number || r.numero || 0),
        accessKey: String(r.accessKey || r.chave_acesso || r.chave || ''),
        protocol: String(r.protocol || r.protocolo || ''),
        status,
        sefazCode: String(r.cStat || r.sefazCode || ''),
        sefazMessage: String(r.xMotivo || r.sefazMessage || ''),
        issuedAt: String(r.issuedAt || r.data_emissao || new Date().toISOString()),
      };
    });
  }

  async getDocumentStatus(idOrKey: string): Promise<Partial<CanonicalFiscalDocument> | null> {
    if (this.config.isDemo) return null;
    try {
      const data = await this.requestJson<Record<string, unknown>>('GET', this.endpoints.getDocument(idOrKey));
      const status = normalizeSefazStatusToDocStatus(String(data.status || data.situacao || 'processing'));
      const sefazCode = String(data.cStat || data.sefazCode || '');
      const sefazMessage = String(data.xMotivo || data.sefazMessage || data.message || '');
      const result: Partial<CanonicalFiscalDocument> = {
        externalId: String(data.id || data.nota_id || idOrKey),
        accessKey: normalizeNfeAccessKey(String(data.accessKey || data.chave_acesso || data.chave || '')),
        protocol: String(data.protocol || data.protocolo || ''),
        status,
        sefazCode,
        sefazMessage,
      };
      if (status === 'rejected') {
        result.friendlyError = mapSefazRejection(sefazCode, sefazMessage);
      }
      if (typeof data.xml === 'string' && data.xml.trim()) {
        result.xmlContent = data.xml;
      } else if (typeof data.xmlContent === 'string' && data.xmlContent.trim()) {
        result.xmlContent = data.xmlContent;
      }
      if (typeof data.number === 'number' || typeof data.numero === 'number') {
        result.number = Number(data.number ?? data.numero);
      }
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
      const pdfBuf = buildFallbackDanfePdf({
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
    try {
      const { buffer, contentType } = await this.requestBinary(this.endpoints.downloadPdf(idOrKey), 'application/pdf');
      return {
        contentType,
        filename: `danfe_${idOrKey.replace(/[^a-zA-Z0-9_-]/g, '')}.pdf`,
        buffer,
      };
    } catch (err) {
      if (fallbackDoc) {
        return {
          contentType: 'application/pdf',
          filename: `danfe_${idOrKey.replace(/[^a-zA-Z0-9_-]/g, '')}.pdf`,
          buffer: buildFallbackDanfePdf({
            model: fallbackDoc.model,
            serie: fallbackDoc.serie,
            number: fallbackDoc.number,
            accessKey: fallbackDoc.accessKey,
            protocol: fallbackDoc.protocol,
            provider: this.providerKey,
            customerName: fallbackDoc.customerName,
            totalBrl: fallbackDoc.totalBrl,
            issuedAt: fallbackDoc.issuedAt,
          }),
        };
      }
      throw err;
    }
  }

  async cancelDocument(
    idOrKey: string,
    reason: string,
  ): Promise<{
    approved: boolean;
    protocol: string;
    status: FiscalDocumentStatus;
    sefazCode?: string;
    sefazMessage?: string;
    message: string;
  }> {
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
    const cStat = String(data.cStat ?? data.sefazCode ?? data.codigo ?? '').trim();
    const rawStatus = String(data.status ?? data.situacao ?? '').trim().toLowerCase();
    const sefazMessage = String(data.xMotivo ?? data.sefazMessage ?? data.message ?? data.error ?? '').trim();

    const approvedCodes = new Set(['101', '135', '155']);
    const rejectedStatuses = new Set(['rejected', 'rejeitado', 'rejeitada', 'denied', 'denegado', 'error', 'failed', 'falha']);
    const approvedStatuses = new Set(['canceled', 'cancelled', 'cancelado', 'cancelada', 'authorized', 'autorizado', 'ok', 'success']);

    const explicitReject =
      data.ok === false ||
      data.approved === false ||
      data.success === false ||
      rejectedStatuses.has(rawStatus) ||
      (cStat !== '' && !approvedCodes.has(cStat));

    const explicitApprove =
      !explicitReject &&
      (approvedCodes.has(cStat) ||
        approvedStatuses.has(rawStatus) ||
        data.ok === true ||
        data.approved === true ||
        data.success === true);

    if (!explicitApprove) {
      return {
        approved: false,
        protocol: String(data.protocol || data.protocolo || ''),
        status: 'rejected',
        sefazCode: cStat || '999',
        sefazMessage: sefazMessage || 'Cancelamento não autorizado pela SEFAZ.',
        message: mapSefazRejection(cStat || undefined, sefazMessage || 'Cancelamento não autorizado pela SEFAZ.'),
      };
    }

    return {
      approved: true,
      protocol: String(data.protocol || data.protocolo || `CANC_${Date.now()}`),
      status: 'canceled',
      sefazCode: cStat || '135',
      sefazMessage: sefazMessage || 'Evento de cancelamento homologado na SEFAZ.',
      message: sefazMessage || 'Nota fiscal cancelada na SEFAZ.',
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
    return {
      protocol: String(data.protocol || data.protocolo || `CCE_${seq}_${Date.now()}`),
      message: String(data.message || data.xMotivo || `Carta de Correção #${seq} averbada na SEFAZ.`),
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
    const cStat = String(data.cStat ?? data.sefazCode ?? '').trim();
    const rawStatus = String(data.status ?? data.situacao ?? '').trim().toLowerCase();
    const sefazMessage = String(data.xMotivo ?? data.message ?? data.error ?? '').trim();
    const rejected =
      data.ok === false ||
      data.approved === false ||
      ['rejected', 'rejeitado', 'rejeitada', 'error', 'failed'].includes(rawStatus) ||
      (cStat !== '' && cStat !== '102');
    if (rejected) {
      const err = new Error(mapSefazRejection(cStat || undefined, sefazMessage || 'Inutilização rejeitada pela SEFAZ.'));
      (err as Error & { statusCode?: number; sefazCode?: string; code?: string }).statusCode = 422;
      (err as Error & { sefazCode?: string }).sefazCode = cStat || '999';
      (err as Error & { code?: string }).code = 'FISCAL_INUTILIZE_REJECTED';
      throw err;
    }
    return {
      approved: true,
      protocol: String(data.protocol || data.protocolo || `INUT_${Date.now()}`),
      sefazCode: cStat || '102',
      message: sefazMessage || 'Numeração inutilizada na SEFAZ.',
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
    return {
      protocol: String(data.protocol || data.protocolo || `MANIF_${Date.now()}`),
      status: input.eventType,
      message: String(data.message || data.xMotivo || 'Manifestação registrada na SEFAZ.'),
    };
  }

  parseWebhookEvent(payload: Record<string, unknown>, deliveryIdHeader?: string): FiscalWebhookNormalizedEvent {
    const data =
      payload.data && typeof payload.data === 'object'
        ? (payload.data as Record<string, unknown>)
        : payload;
    const rawEvent = String(payload.event ?? payload.eventType ?? payload.type ?? '').trim().toLowerCase();
    const inferredEventStatus =
      rawEvent === 'nfe.issued' || rawEvent === 'nfce.issued'
        ? 'authorized'
        : rawEvent === 'nfe.cancelled' || rawEvent === 'nfe.canceled' || rawEvent === 'nfce.cancelled'
          ? 'canceled'
          : rawEvent === 'nfe.rejected' || rawEvent === 'nfe.error' || rawEvent === 'nfce.rejected'
            ? 'rejected'
            : undefined;
    const rawStatus = data.status ?? data.situacao ?? payload.status ?? inferredEventStatus;
    const eventType = String(payload.event ?? payload.eventType ?? payload.type ?? rawStatus ?? 'update').trim();
    const externalId =
      typeof (data.invoiceId ?? data.id ?? data.externalId ?? data.nota_id) === 'string'
        ? String(data.invoiceId ?? data.id ?? data.externalId ?? data.nota_id)
        : undefined;
    const externalRef =
      typeof (data.externalRef ?? data.referencia_externa) === 'string'
        ? String(data.externalRef ?? data.referencia_externa)
        : undefined;
    const accessKey =
      typeof (data.chaveAcesso ?? data.accessKey ?? data.chave_acesso ?? data.chave) === 'string'
        ? normalizeNfeAccessKey(String(data.chaveAcesso ?? data.accessKey ?? data.chave_acesso ?? data.chave))
        : undefined;
    const protocol =
      typeof (data.nProt ?? data.protocol ?? data.protocolo) === 'string'
        ? String(data.nProt ?? data.protocol ?? data.protocolo)
        : undefined;
    const sefazCode = (data.cStat ?? data.codigoStatus) !== undefined ? String(data.cStat ?? data.codigoStatus) : undefined;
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
      status: rawStatus ? normalizeSefazStatusToDocStatus(String(rawStatus)) : undefined,
      protocol,
      sefazCode,
      sefazMessage: typeof (data.xMotivo ?? data.message ?? data.mensagem) === 'string' ? String(data.xMotivo ?? data.message ?? data.mensagem) : undefined,
      xmlContent: typeof (data.xml ?? data.xmlContent) === 'string' ? String(data.xml ?? data.xmlContent) : undefined,
    };
  }
}

export class NotaasFiscalAdapter extends BaseHttpFiscalAdapter {
  readonly providerKey: FiscalProviderKey = 'notaas';
  readonly endpoints: FiscalEndpointMap = NOTAAS_ENDPOINTS;

  private resolveTarget(): { baseUrl: string; contract: NotaasContract } {
    const rawUrl =
      this.config.environment === 'producao'
        ? process.env.NOTAAS_BASE_URL || process.env.NOTAAS_API_BASE_URL
        : process.env.NOTAAS_HOMOLOG_URL || process.env.NOTAAS_API_BASE_URL;
    return resolveNotaasTarget(rawUrl);
  }

  protected resolveBaseUrl(): string {
    return this.resolveTarget().baseUrl;
  }

  protected resolveAuthHeaders(): Record<string, string> {
    const apiKey = (this.config.apiKey || process.env.NOTAAS_ORG_API_KEY || '').trim();
    if (!apiKey) return {};
    if (this.resolveTarget().contract === 'platform') {
      return { 'x-api-key': apiKey };
    }
    return {
      Authorization: `Bearer ${apiKey}`,
      'x-api-key': apiKey,
    };
  }

  private parsePlatformStatusPayload(
    data: Record<string, unknown>,
    fallbackSerie: string,
    fallbackNumber: number,
  ) {
    const rawStatus = String(data.status || data.situacao || 'processing');
    const cStat = data.codigoStatus !== undefined ? String(data.codigoStatus) : data.cStat !== undefined ? String(data.cStat) : '';
    let status = normalizeSefazStatusToDocStatus(rawStatus);
    if (status === 'processing' && cStat) {
      status = normalizeSefazStatusToDocStatus(cStat);
    }
    const accessKey = normalizeNfeAccessKey(String(data.chaveAcesso || data.accessKey || data.chave || ''));
    const serieFromKey = accessKey.length === 44 ? accessKey.slice(22, 25) : '';
    const numberFromKey = accessKey.length === 44 ? Number(accessKey.slice(25, 34)) : 0;
    const number = Number(data.nNf || data.numero || data.number || numberFromKey || fallbackNumber);
    const serie = serieFromKey || String(data.serie || fallbackSerie || '001').padStart(3, '0');
    const protocol = String(data.protocolo || data.nProt || data.protocol || '');
    const sefazMessage = String(data.mensagem || data.xMotivo || data.message || '');
    const xmlContent = typeof data.xml === 'string' ? data.xml : typeof data.xmlContent === 'string' ? data.xmlContent : '';
    return { status, cStat, accessKey, serie, number, protocol, sefazMessage, xmlContent, rawStatus };
  }

  override async syncCompany(input: Parameters<BaseHttpFiscalAdapter['syncCompany']>[0]) {
    if (!this.config.isDemo && this.resolveTarget().contract === 'platform') {
      throw new FiscalError(
        422,
        'FISCAL_OPERATION_NOT_SUPPORTED',
        'Na plataforma Notaas, o cadastro da empresa e o certificado A1 são gerenciados diretamente no painel da Notaas.',
      );
    }
    return super.syncCompany(input);
  }

  override async testConnection(uf: string): Promise<FiscalSefazStatusResult> {
    if (this.config.isDemo || this.resolveTarget().contract !== 'platform') {
      return super.testConnection(uf);
    }
    const started = Date.now();
    const safeUf = (uf || this.config.uf || 'SP').toUpperCase().slice(0, 2);
    try {
      await this.requestJson<Record<string, unknown>>('GET', '/api/v1/webhooks/endpoints');
      return {
        ok: true,
        provider: this.providerKey,
        environment: this.config.environment,
        uf: safeUf,
        sefazStatus: 'online',
        cStat: '',
        message: 'Chave da plataforma Notaas autenticada com sucesso.',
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
        sefazStatus: 'offline',
        cStat: '999',
        message: err instanceof Error ? err.message : 'Falha ao autenticar na plataforma Notaas.',
        latencyMs: Date.now() - started,
        checkedAt: new Date().toISOString(),
        mode: 'live',
      };
    }
  }

  override async emitDocument(input: FiscalEmissionInput): Promise<FiscalEmissionResult> {
    if (this.config.isDemo || this.resolveTarget().contract !== 'platform') {
      return super.emitDocument(input);
    }
    const envLabel = this.config.environment === 'producao' ? 'production' : 'homologation';
    const body = buildNotaasEmissionBody(input);
    const created = await this.requestJson<Record<string, unknown>>('POST', '/api/v1/nfe/emitir', body, input.externalRef);
    const invoiceId = String(created.invoiceId || created.id || input.externalRef);
    const pollPath =
      typeof created.pollUrl === 'string' && created.pollUrl.trim()
        ? created.pollUrl.trim()
        : `/api/v1/nfe/invoices/${encodeURIComponent(invoiceId)}/status`;

    let latest: Record<string, unknown> = created;
    for (let attempt = 0; attempt < 6; attempt++) {
      const polled = await this.requestJson<Record<string, unknown>>('GET', pollPath);
      latest = polled;
      const st = this.parsePlatformStatusPayload(polled, input.serie, input.number).status;
      if (st !== 'processing') break;
      await new Promise((resolve) => setTimeout(resolve, 120));
    }

    const parsed = this.parsePlatformStatusPayload(latest, input.serie, input.number);
    return {
      document: {
        id: `fdoc_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
        externalId: invoiceId,
        externalRef: input.externalRef,
        provider: this.providerKey,
        environment: envLabel,
        model: input.model,
        serie: parsed.serie,
        number: parsed.number,
        accessKey: parsed.accessKey,
        protocol: parsed.protocol,
        status: parsed.status,
        sefazCode: parsed.cStat,
        sefazMessage: parsed.sefazMessage,
        ...(parsed.status === 'rejected'
          ? { friendlyError: mapSefazRejection(parsed.cStat, parsed.sefazMessage) }
          : {}),
        xmlContent: parsed.xmlContent,
        danfeSummary: `${input.model === '65' ? 'NFC-e' : 'NF-e'} #${parsed.number} Série ${parsed.serie} · ${parsed.accessKey || 'Processando'}`,
        issuedAt: String(latest.issuedAt || latest.dhEmissao || new Date().toISOString()),
      },
      rawStatus: parsed.rawStatus,
    };
  }

  override async getDocumentStatus(idOrKey: string): Promise<Partial<CanonicalFiscalDocument> | null> {
    if (this.config.isDemo || this.resolveTarget().contract !== 'platform') {
      return super.getDocumentStatus(idOrKey);
    }
    try {
      const data = await this.requestJson<Record<string, unknown>>(
        'GET',
        `/api/v1/nfe/invoices/${encodeURIComponent(idOrKey)}/status`,
      );
      const parsed = this.parsePlatformStatusPayload(data, '', 0);
      return {
        externalId: String(data.invoiceId || data.id || idOrKey),
        accessKey: parsed.accessKey,
        protocol: parsed.protocol,
        status: parsed.status,
        sefazCode: parsed.cStat,
        sefazMessage: parsed.sefazMessage,
        ...(parsed.status === 'rejected'
          ? { friendlyError: mapSefazRejection(parsed.cStat, parsed.sefazMessage) }
          : {}),
        ...(parsed.xmlContent ? { xmlContent: parsed.xmlContent } : {}),
        ...(parsed.number > 0 ? { number: parsed.number } : {}),
        ...(parsed.serie ? { serie: parsed.serie } : {}),
      };
    } catch (err) {
      if (err && typeof err === 'object' && (err as { statusCode?: number }).statusCode === 404) {
        return null;
      }
      throw err;
    }
  }

  override async cancelDocument(idOrKey: string, reason: string) {
    if (this.config.isDemo || this.resolveTarget().contract !== 'platform') {
      return super.cancelDocument(idOrKey, reason);
    }
    const data = await this.requestJson<Record<string, unknown>>('POST', '/api/v1/nfe/cancelar', {
      invoiceId: idOrKey,
      motivo: reason,
    });
    const rawStatus = String(data.status || '').trim().toLowerCase();
    const cStat = String(data.codigoStatus ?? data.cStat ?? '').trim();
    if (rawStatus === 'processing' || rawStatus === 'queued' || rawStatus === 'pending') {
      return {
        approved: false,
        pending: true,
        protocol: String(data.protocolo || data.nProt || ''),
        status: 'processing' as FiscalDocumentStatus,
        sefazCode: cStat,
        sefazMessage: String(data.mensagem || data.xMotivo || 'Cancelamento enviado à SEFAZ.'),
        message: 'Cancelamento enviado à SEFAZ e aguardando confirmação.',
      };
    }
    const approved = ['101', '135', '155'].includes(cStat) || ['canceled', 'cancelled'].includes(rawStatus);
    return {
      approved,
      protocol: String(data.protocolo || data.nProt || ''),
      status: approved ? ('canceled' as FiscalDocumentStatus) : ('rejected' as FiscalDocumentStatus),
      sefazCode: cStat || (approved ? '135' : '999'),
      sefazMessage: String(data.mensagem || data.xMotivo || ''),
      message: approved
        ? 'Nota fiscal cancelada na SEFAZ.'
        : mapSefazRejection(cStat || undefined, String(data.mensagem || data.xMotivo || 'Cancelamento rejeitado.')),
    };
  }

  override async sendCorrectionLetter(idOrKey: string, text: string, seq: number) {
    if (this.config.isDemo || this.resolveTarget().contract !== 'platform') {
      return super.sendCorrectionLetter(idOrKey, text, seq);
    }
    const data = await this.requestJson<Record<string, unknown>>(
      'POST',
      `/api/v1/nfe/invoices/${encodeURIComponent(idOrKey)}/correcao`,
      { correcao: text },
    );
    return {
      protocol: String(data.nProt || data.protocolo || data.protocol || `CCE_${seq}_${Date.now()}`),
      message: String(data.xMotivo || data.mensagem || data.message || `Carta de Correção #${seq} averbada na SEFAZ.`),
    };
  }

  override async inutilizeRange(input: {
    model: '55' | '65';
    serie: string;
    startNumber: number;
    endNumber: number;
    reason: string;
  }) {
    if (this.config.isDemo || this.resolveTarget().contract !== 'platform') {
      return super.inutilizeRange(input);
    }
    const data = await this.requestJson<Record<string, unknown>>('POST', '/api/v1/nfe/inutilizar', {
      modelo: Number(input.model),
      serie: Number(input.serie),
      nNFIni: input.startNumber,
      nNFFin: input.endNumber,
      justificativa: input.reason,
    });
    const cStat = String(data.cStat ?? data.codigoStatus ?? '').trim();
    const sefazMessage = String(data.xMotivo ?? data.mensagem ?? data.message ?? '').trim();
    if (cStat && cStat !== '102') {
      throw new FiscalError(422, 'FISCAL_INUTILIZE_REJECTED', mapSefazRejection(cStat, sefazMessage));
    }
    return {
      approved: true,
      protocol: String(data.nProt || data.protocolo || data.protocol || `INUT_${Date.now()}`),
      sefazCode: cStat || '102',
      message: sefazMessage || 'Numeração inutilizada na SEFAZ.',
    };
  }

  override async searchInboundDfe(input: { lastNsu?: string; cnpj: string }) {
    if (this.config.isDemo || this.resolveTarget().contract !== 'platform') {
      return super.searchInboundDfe(input);
    }
    const cursor = input.lastNsu?.startsWith('cursor:') ? input.lastNsu.slice('cursor:'.length) : '';
    const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
    const data = await this.requestJson<Record<string, unknown>>('GET', `/api/v1/recebidas${qs}`);
    const items = Array.isArray(data.items) ? data.items : [];
    const cleanCnpj = normalizeCnpj(input.cnpj || '');
    const documents: InboundDfeDocument[] = [];
    for (const entry of items) {
      const mapped = toNotaasInboundDocument(entry);
      if (!mapped) continue;
      let xmlContent = '';
      if (mapped.xmlAvailable) {
        try {
          const bin = await this.requestBinary(`/api/v1/recebidas/nfe/${encodeURIComponent(mapped.accessKey)}/xml`, 'application/xml');
          xmlContent = bin.buffer.toString('utf8');
        } catch {
          xmlContent = '';
        }
      }
      const { issuerDocument, ...rest } = mapped;
      documents.push({
        ...rest,
        issuerCnpjMasked: maskCnpj(issuerDocument),
        ...(cleanCnpj ? { destinationCnpj: cleanCnpj } : {}),
        ...(xmlContent ? { xmlContent, xmlAvailable: true } : {}),
      });
    }
    const nextCursor = typeof data.nextCursor === 'string' && data.nextCursor ? `cursor:${data.nextCursor}` : (input.lastNsu || '0');
    return {
      lastNsu: nextCursor,
      maxNsu: nextCursor,
      documents,
    };
  }

  override async manifestInboundDfe(input: {
    chave: string;
    eventType: 'ciencia' | 'confirmacao' | 'desconhecimento' | 'nao_realizada';
    justification?: string;
  }) {
    if (this.config.isDemo || this.resolveTarget().contract !== 'platform') {
      return super.manifestInboundDfe(input);
    }
    const payload = {
      tpEvento: MANIFEST_EVENT_CODES[input.eventType],
      ...(input.justification ? { detEvento: { xJust: input.justification } } : {}),
    };
    const data = await this.requestJson<Record<string, unknown>>(
      'POST',
      `/api/v1/recebidas/nfe/${encodeURIComponent(input.chave)}/eventos`,
      payload,
    );
    const rawStatus = String(data.status || '').trim().toLowerCase();
    if (rawStatus === 'processando' || rawStatus === 'processing' || rawStatus === 'queued') {
      return {
        protocol: '',
        status: 'pendente' as InboundDfeDocument['manifestStatus'],
        message: 'Manifestação enviada e aguardando confirmação da SEFAZ.',
      };
    }
    if (data.registered === false) {
      const cStat = String(data.cStat || '999');
      const xMotivo = String(data.xMotivo || 'Manifestação rejeitada pela SEFAZ.');
      throw new FiscalError(422, 'FISCAL_MANIFEST_REJECTED', mapSefazRejection(cStat, xMotivo));
    }
    return {
      protocol: String(data.nProt || data.protocolo || data.protocol || `MANIF_${Date.now()}`),
      status: input.eventType,
      message: String(data.xMotivo || data.message || 'Manifestação registrada na SEFAZ.'),
    };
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
  return new NotaasFiscalAdapter({ ...config, provider: 'notaas' });
}

interface StoredInutilizedRange {
  model: '55' | '65';
  serie: string;
  startNumber: number;
  endNumber: number;
  protocol: string;
  reason: string;
  createdAt: string;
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
  inboundAcceptanceMode?: InboundAcceptanceMode;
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
}

function normalizeSerieKey(serie: string | number | undefined): string {
  const digits = String(serie ?? '1').replace(/\D/g, '');
  return String(Number(digits || '1'));
}

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart <= bEnd && bStart <= aEnd;
}

function nextAvailableFiscalNumber(
  candidate: number,
  model: '55' | '65',
  serie: string,
  ranges: StoredInutilizedRange[] | undefined,
): number {
  let num = Math.max(1, Math.floor(candidate));
  if (!Array.isArray(ranges) || ranges.length === 0) return num;
  const serieKey = normalizeSerieKey(serie);
  const matching = ranges
    .filter((r) => r && r.model === model && normalizeSerieKey(r.serie) === serieKey)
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
  items: Array<{
    name: string;
    ncm: string;
    cfop: string;
    csosn?: string;
    unit: string;
    qty: number;
    unitPrice: number;
    discountBrl?: number;
  }>;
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
  const cityUf = String(storeData.cityUf || '');
  const ufMatch = cityUf.match(/([A-Z]{2})$/);
  const uf = (fiscalDoc.uf || (ufMatch ? ufMatch[1] : 'SP')).toUpperCase();
  const taxRegime: TaxRegime =
    fiscalDoc.taxRegime === 'regime_regular' || storeData.taxRegime === 'regime_regular'
      ? 'regime_regular'
      : 'simples_nacional';
  const crt: '1' | '3' = fiscalDoc.crt === '3' || taxRegime === 'regime_regular' ? '3' : '1';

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

  const inboundAcceptanceMode = normalizeInboundAcceptanceMode(
    fiscalDoc.inboundAcceptanceMode,
    fiscalDoc.autoIntegrateInboundNfe,
  );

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
    municipalRegistration: String((fiscalDoc as Record<string, unknown>).municipalRegistration || ''),
    phone: String((fiscalDoc as Record<string, unknown>).phone || storeData.contactPhone || ''),
    address: (() => {
      const raw = ((fiscalDoc as Record<string, unknown>).address || {}) as Record<string, unknown>;
      return {
        logradouro: String(raw.logradouro || ''),
        numero: String(raw.numero || ''),
        complemento: String(raw.complemento || ''),
        bairro: String(raw.bairro || ''),
        cep: String(raw.cep || ''),
      };
    })(),
    uf,
    cityCode: String((fiscalDoc as Record<string, unknown>).cityCode || ''),
    cityName: String((fiscalDoc as Record<string, unknown>).cityName || ''),
    cityUf: String((fiscalDoc as Record<string, unknown>).cityUf || storeData.cityUf || ''),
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
    missingFields: [],
    automation: {
      issue: {
        enabled: false,
        suspendedReason: '',
        triggers: { counter: false, delivery: false, pickup: false },
        acceptedByName: '',
        acceptedAt: '',
      },
      inbound: {
        enabled: false,
        suspendedReason: '',
        acceptedByName: '',
        acceptedAt: '',
      },
    },
    inboundAcceptanceMode,
    autoIntegrateInboundNfe: inboundAcceptanceMode === 'AUTO',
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

    const cityUf = String(storeData.cityUf || '');
    const ufMatch = cityUf.match(/([A-Z]{2})$/);
    const uf = (fiscalDoc.uf || (ufMatch ? ufMatch[1] : 'SP')).toUpperCase();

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

    return { storeData, fiscalDoc, secrets, adapter, provider, environment, isDemo };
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
    inboundAcceptanceMode?: InboundAcceptanceMode;
    actorUid: string;
    origin: string;
    correlationId: string;
  }): Promise<SanitizedFiscalConfigDTO> {
    await assertStoreEntitlement(input.storeId, 'fiscal');
    const ctx = await this.loadStoreFiscalContext(input.storeId, input.correlationId);
    const provider: FiscalProviderKey =
      input.provider === 'nnotas' || input.provider === 'notaas' ? input.provider : ctx.provider;
    const environment = normalizeFiscalEnvironment(input.environment || ctx.environment);
    const taxRegime: TaxRegime =
      input.taxRegime === 'regime_regular'
        ? 'regime_regular'
        : input.taxRegime === 'simples_nacional'
          ? 'simples_nacional'
          : ctx.fiscalDoc.taxRegime || 'simples_nacional';
    const crt: '1' | '3' = input.crt === '3' || taxRegime === 'regime_regular' ? '3' : '1';
    const nextAcceptanceMode = input.inboundAcceptanceMode
      ? normalizeInboundAcceptanceMode(input.inboundAcceptanceMode)
      : normalizeInboundAcceptanceMode(
          ctx.fiscalDoc.inboundAcceptanceMode,
          ctx.fiscalDoc.autoIntegrateInboundNfe,
        );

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
    const nextApiKeyEncrypted = preserveSecretIfMasked(
      input.apiKey,
      typeof ctx.secrets.apiKeyEncrypted === 'string' ? ctx.secrets.apiKeyEncrypted : '',
    );
    const nextApiSecretEncrypted = preserveSecretIfMasked(
      input.apiSecret,
      typeof ctx.secrets.apiSecretEncrypted === 'string' ? ctx.secrets.apiSecretEncrypted : '',
    );

    const secretPatch: Record<string, unknown> = stripUndefined({
      provider,
      cscId: input.cscId !== undefined ? input.cscId.trim() : ctx.fiscalDoc.cscId || '',
      cscTokenEncrypted: nextCscEncrypted,
      apiKeyEncrypted: nextApiKeyEncrypted,
      apiSecretEncrypted: nextApiSecretEncrypted,
      updatedByUid: input.actorUid,
    });
    await writePrivateSecrets(adminDb, input.storeId, 'fiscal', secretPatch);

    const fiscalSettingsUpdate: StoredFiscalSettingsDoc = stripUndefined({
      ...ctx.fiscalDoc,
      provider,
      environment,
      razaoSocial: input.razaoSocial !== undefined ? input.razaoSocial.trim() : ctx.fiscalDoc.razaoSocial || String(ctx.storeData.name || ''),
      nomeFantasia: input.nomeFantasia !== undefined ? input.nomeFantasia.trim() : ctx.fiscalDoc.nomeFantasia || String(ctx.storeData.name || ''),
      stateRegistration: input.stateRegistration !== undefined ? input.stateRegistration.trim() : ctx.fiscalDoc.stateRegistration || String(ctx.storeData.stateRegistration || ''),
      uf: (input.uf || ctx.fiscalDoc.uf || 'SP').trim().toUpperCase().slice(0, 2),
      taxRegime,
      crt,
      nfceSerie: (input.nfceSerie || ctx.fiscalDoc.nfceSerie || '001').trim(),
      nfceNextNumber: Math.max(1, Number(input.nfceNextNumber || ctx.fiscalDoc.nfceNextNumber || 1)),
      nfeSerie: (input.nfeSerie || ctx.fiscalDoc.nfeSerie || '001').trim(),
      nfeNextNumber: Math.max(1, Number(input.nfeNextNumber || ctx.fiscalDoc.nfeNextNumber || 1)),
      cscId: input.cscId !== undefined ? input.cscId.trim() : ctx.fiscalDoc.cscId || '',
      inboundAcceptanceMode: nextAcceptanceMode,
      autoIntegrateInboundNfe: nextAcceptanceMode === 'AUTO',
      updatedAtIso: new Date().toISOString(),
    });

    const storePatch: Record<string, unknown> = stripUndefined({
      stateRegistration: fiscalSettingsUpdate.stateRegistration,
      taxRegime,
      nfceSerie: fiscalSettingsUpdate.nfceSerie,
      nfceNextNumber: fiscalSettingsUpdate.nfceNextNumber,
      nfeSerie: fiscalSettingsUpdate.nfeSerie,
      nfeNextNumber: fiscalSettingsUpdate.nfeNextNumber,
      ...(formattedIncomingCnpj ? { cnpj: formattedIncomingCnpj } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    });

    await Promise.all([
      adminDb.doc(`stores/${input.storeId}/settings/fiscal`).set(
        stripUndefined({
          ...fiscalSettingsUpdate,
          updatedByUid: input.actorUid,
          updatedAt: FieldValue.serverTimestamp(),
        }),
        { merge: true },
      ),
      adminDb.doc(`stores/${input.storeId}`).set(storePatch, { merge: true }),
      adminDb.doc(`stores/${input.storeId}/settings/main`).set(storePatch, { merge: true }),
      adminDb.doc(`stores/${input.storeId}/settings/integrations`).set(
        stripUndefined({
          fiscalProvider: provider,
          fiscalEnvironment: ctx.isDemo ? 'simulator' : environment === 'producao' ? 'production' : 'homologation',
          fiscalTokenHint: nextApiKeyEncrypted ? `${provider.toUpperCase()} configurado` : `${provider.toUpperCase()} via env`,
          nfceSerie: fiscalSettingsUpdate.nfceSerie,
          nfceNextNumber: fiscalSettingsUpdate.nfceNextNumber,
          nfeSerie: fiscalSettingsUpdate.nfeSerie,
          nfeNextNumber: fiscalSettingsUpdate.nfeNextNumber,
          cscId: fiscalSettingsUpdate.cscId,
          updatedByUid: input.actorUid,
          updatedAt: FieldValue.serverTimestamp(),
        }),
        { merge: true },
      ),
    ]);

    logStructured('info', 'fiscal.config.updated', input.correlationId, {
      storeId: input.storeId,
      provider,
      environment,
    });

    return this.getSanitizedConfig(input.storeId, input.origin);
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
      uf: ctx.fiscalDoc.uf || 'SP',
      taxRegime: ctx.fiscalDoc.taxRegime || 'simples_nacional',
      crt: ctx.fiscalDoc.crt || '1',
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
    const result = await ctx.adapter.testConnection(ctx.fiscalDoc.uf || 'SP');
    logStructured('info', 'fiscal.connection.tested', correlationId, {
      storeId,
      provider: ctx.provider,
      ok: result.ok,
      sefazStatus: result.sefazStatus,
    });
    return result;
  }

  /**
   * F05: resolve itens completos a partir de produto/variante ou pedido armazenado,
   * valida campos obrigatórios (descrição, NCM 8 dígitos) e aplica CFOP de saída (F04).
   */
  private async resolveAndValidateEmissionItems(params: {
    storeId: string;
    orderOrSaleId: string;
    rawItems: FiscalEmissionItem[];
    model: '55' | '65';
    storeUf: string;
    customerUf?: string;
    taxRegime: TaxRegime;
    isReturn?: boolean;
  }): Promise<FiscalEmissionItem[]> {
    let sourceItems = Array.isArray(params.rawItems) ? params.rawItems.filter((it) => !it.excludeFromFiscal) : [];

    // Fallback: se nenhum item veio no payload mas o pedido existe no Firestore, resolve a partir do pedido
    if (sourceItems.length === 0 && params.orderOrSaleId) {
      const orderSnap = await adminDb.doc(`stores/${params.storeId}/orders/${params.orderOrSaleId}`).get();
      if (orderSnap.exists) {
        const orderData = orderSnap.data() as {
          items?: Array<{
            productId?: string;
            variantId?: string;
            productName?: string;
            label?: string;
            qty?: number;
            unitPrice?: number;
            excludeFromFiscal?: boolean;
          }>;
        };
        if (Array.isArray(orderData.items)) {
          sourceItems = orderData.items
            .filter((it) => !it.excludeFromFiscal)
            .map((it) => ({
              productId: it.productId,
              variantId: it.variantId,
              productName: it.productName,
              label: it.label,
              name: it.productName
                ? it.label
                  ? `${it.productName} ${it.label}`
                  : it.productName
                : '',
              ncm: '',
              cfop: '',
              unit: 'UN',
              qty: Number(it.qty || 1),
              unitPrice: Number(it.unitPrice || 0),
            }));
        }
      }
    }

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

      const defaultCsosn = params.taxRegime === 'regime_regular' ? '00' : '102';
      const csosn = String(raw.csosn || product?.csosn || defaultCsosn).replace(/\D/g, '') || defaultCsosn;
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
        icmsSt: raw.icmsSt,
        ibsPercent: raw.ibsPercent !== undefined ? raw.ibsPercent : product?.ibsPercent,
        cbsPercent: raw.cbsPercent !== undefined ? raw.cbsPercent : product?.cbsPercent,
        ibsCbsClass: raw.ibsCbsClass || product?.ibsCbsClass,
      });
    }

    return resolved;
  }

  async emitDocument(input: EmitDocumentInput): Promise<FiscalDocument> {
    await assertStoreEntitlement(input.storeId, 'fiscal', { checkQuota: true });
    const ctx = await this.loadStoreFiscalContext(input.storeId, input.correlationId);
    const externalRef = (input.clientTransactionId || input.orderOrSaleId || `ref_${crypto.randomUUID()}`).trim();
    const storeUf = String(ctx.fiscalDoc.uf || 'SP').toUpperCase().slice(0, 2);
    const taxRegime: TaxRegime = ctx.fiscalDoc.taxRegime || 'simples_nacional';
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

    // F04 + F05: resolve itens completos (descrição, NCM, CFOP de saída)
    const resolvedItems = await this.resolveAndValidateEmissionItems({
      storeId: input.storeId,
      orderOrSaleId: input.orderOrSaleId,
      rawItems: input.items,
      model: input.model,
      storeUf,
      customerUf: input.customerUf,
      taxRegime,
      isReturn: input.isReturn,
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
      discountBrl: input.discountBrl,
      freightBrl: input.freightBrl,
      additionsBrl: input.additionsBrl,
    });

    // F11: cálculo parametrizado de IBS/CBS exclusivamente no Regime Regular (sem inventar alíquotas)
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

    const serie =
      input.model === '65'
        ? ctx.fiscalDoc.nfceSerie || String(ctx.storeData.nfceSerie || '001')
        : ctx.fiscalDoc.nfeSerie || String(ctx.storeData.nfeSerie || '001');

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
      items: enrichedItems.map((it) => ({
        name: it.name,
        ncm: it.ncm,
        cfop: it.cfop,
        csosn: it.csosn,
        unit: it.unit,
        qty: it.qty,
        unitPrice: it.unitPrice,
        discountBrl: it.discountBrl,
      })),
    });

    // F01b + F06 + F07 + F08 + F13: lock atômico no banco + alocação transacional pulando faixas inutilizadas
    const lockKey = crypto
      .createHash('sha256')
      .update(`${input.storeId}::${input.model}::${externalRef}`)
      .digest('hex')
      .slice(0, 32);
    const lockRef = adminDb.doc(`stores/${input.storeId}/fiscalEmissionLocks/${lockKey}`);
    const fiscalSettingsRef = adminDb.doc(`stores/${input.storeId}/settings/fiscal`);
    const numberField = input.model === '65' ? 'nfceNextNumber' : 'nfeNextNumber';
    const fallbackNextNumber =
      input.model === '65'
        ? Number(ctx.storeData.nfceNextNumber || 1)
        : Number(ctx.storeData.nfeNextNumber || 1);

    type LockDecision =
      | { action: 'return_existing'; existingDoc: FiscalDocument }
      | { action: 'wait_in_flight' }
      | {
          action: 'emit' | 'recover_or_emit';
          docId: string;
          allocatedNumber: number;
          attemptNumber: number;
          previousDoc?: FiscalDocument;
        };

    const decision: LockDecision = await adminDb.runTransaction(async (tx) => {
      const [lockSnap, settingsSnap] = await Promise.all([tx.get(lockRef), tx.get(fiscalSettingsRef)]);
      const settingsData = (settingsSnap.exists ? (settingsSnap.data() as StoredFiscalSettingsDoc) : {}) || {};
      const ranges = settingsData.inutilizedRanges;

      if (lockSnap.exists) {
        const lock = lockSnap.data() as StoredEmissionLockDoc;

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
            const allocatedNumber = nextAvailableFiscalNumber(nextRaw, input.model, serie, ranges);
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
              allocatedNumber,
              attemptNumber,
              previousDoc: existingDoc,
            };
          }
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
            allocatedNumber: lock.allocatedNumber,
            attemptNumber,
          };
        }
      }

      // Primeira tentativa: aloca numeração pulando faixas inutilizadas (F13) e adquire lock
      const nextRaw = Math.max(1, Number(settingsData[numberField] || fallbackNextNumber || 1));
      const allocatedNumber = nextAvailableFiscalNumber(nextRaw, input.model, serie, ranges);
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

    const { docId, allocatedNumber, attemptNumber, previousDoc } = decision;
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

    const envLabel = ctx.isDemo
      ? 'simulator'
      : ctx.environment === 'producao'
        ? 'production'
        : 'homologation';

    let emissionDoc: CanonicalFiscalDocument | null = null;

    try {
      // F08: em reprocessamento após timeout/5xx, consulta primeiro o provedor para resolver resultado ambíguo sem duplicar emissão
      if (decision.action === 'recover_or_emit' && !ctx.isDemo) {
        const remote = await ctx.adapter.getDocumentStatus(externalRef);
        if (remote && remote.status) {
          emissionDoc = {
            id: docId,
            externalId: remote.externalId || externalRef,
            externalRef,
            provider: ctx.provider,
            environment: envLabel,
            model: input.model,
            serie,
            number: remote.number || allocatedNumber,
            accessKey: remote.accessKey || '',
            protocol: remote.protocol || '',
            status: remote.status,
            sefazCode: remote.sefazCode || '',
            sefazMessage: remote.sefazMessage || '',
            ...(remote.status === 'rejected' && remote.friendlyError ? { friendlyError: remote.friendlyError } : {}),
            xmlContent: remote.xmlContent || '',
            danfeSummary: `${input.model === '65' ? 'NFC-e' : 'NF-e'} #${remote.number || allocatedNumber} Série ${serie} · ${remote.accessKey || 'Processando'}`,
            issuedAt: new Date().toISOString(),
          };
        }
      }

      if (!emissionDoc) {
        const result = await ctx.adapter.emitDocument({
          externalRef,
          model: input.model,
          serie,
          number: allocatedNumber,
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
          isEntry: input.isEntry,
          confirmResend: input.confirmResend,
          referenceAccessKey: input.referenceAccessKey,
          items: enrichedItems,
        });
        emissionDoc = result.document;
      }
    } catch (providerErr) {
      if (isRecoverableProviderError(providerErr)) {
        // F08: persiste documento pendente com numeração preservada e permite reprocessamento seguro
        const errMsg =
          providerErr instanceof Error ? providerErr.message : 'Indisponibilidade temporária do provedor fiscal.';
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
          xmlContent: '',
          danfeSummary: `${input.model === '65' ? 'NFC-e' : 'NF-e'} #${allocatedNumber} Série ${serie} · Pendente de contingência`,
          sefazCode: '999',
          sefazMessage: errMsg,
          friendlyError: mapSefazRejection('999', errMsg),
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
              updatedAt: FieldValue.serverTimestamp(),
            }),
            { merge: true },
          ),
        ]);

        const outErr = new Error(errMsg);
        (outErr as Error & { statusCode?: number; code?: string; recoverable?: boolean; document?: FiscalDocument }).statusCode = 503;
        (outErr as Error & { code?: string }).code = 'FISCAL_PROVIDER_UNAVAILABLE';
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

        (providerErr as Error & { document?: FiscalDocument }).document = rejectedDoc;
        throw providerErr;
      }

      // Erro de configuração/validação local: libera lock se foi a 1ª tentativa para não travar a venda
      if (attemptNumber === 1) {
        try {
          await lockRef.delete();
        } catch {
          // noop
        }
      }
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

    const resolvedSerie = emissionDoc.serie || serie;
    const resolvedNumber = emissionDoc.number || allocatedNumber;
    const savedDoc: FiscalDocument = stripUndefined({
      id: docId,
      organizationId: input.organizationId,
      storeId: input.storeId,
      model: input.model,
      serie: resolvedSerie,
      number: resolvedNumber,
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

    await Promise.all([
      adminDb.doc(`stores/${input.storeId}/fiscalDocuments/${docId}`).set(
        stripUndefined({
          ...savedDoc,
          ...(savedDoc.status !== 'rejected' && previousDoc?.friendlyError
            ? { friendlyError: FieldValue.delete() }
            : {}),
          createdAt: previousDoc?.createdAt || FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        }),
      ),
      lockRef.set(
        stripUndefined({
          state: 'completed',
          docId,
          allocatedNumber: savedDoc.number,
          status: savedDoc.status,
          lastPayloadHash: payloadHash,
          updatedAt: FieldValue.serverTimestamp(),
        }),
        { merge: true },
      ),
      ...(resolvedNumber !== allocatedNumber || resolvedSerie !== serie
        ? [
            fiscalSettingsRef.set(
              {
                [input.model === '65' ? 'nfceSerie' : 'nfeSerie']: resolvedSerie,
                [numberField]: resolvedNumber + 1,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true },
            ),
          ]
        : []),
      adminDb.doc(`stores/${input.storeId}/auditLogs/aud_${crypto.randomUUID().slice(0, 12)}`).set(
        stripUndefined({
          action: input.model === '65' ? 'fiscal.nfce.emit' : 'fiscal.nfe.emit',
          entityType: 'fiscalDocument',
          entityId: docId,
          summary: `${input.model === '65' ? 'NFC-e' : 'NF-e'} #${savedDoc.number} (${ctx.provider.toUpperCase()}) · ${savedDoc.status}`,
          actorUid: input.actorUid,
          actorEmail: '',
          actorRole: 'staff',
          createdAt: FieldValue.serverTimestamp(),
        }),
      ),
    ]);

    // F09: contabiliza cota mensal atomicamente apenas para documentos efetivamente autorizados
    if (savedDoc.status === 'authorized') {
      await this.recordFiscalQuotaOnce(input.organizationId, docId, savedDoc.issuedAt);
    }

    logStructured('info', 'fiscal.document.emitted', input.correlationId, {
      storeId: input.storeId,
      provider: ctx.provider,
      model: input.model,
      number: savedDoc.number,
      status: savedDoc.status,
    });

    return savedDoc;
  }

  async listDocuments(storeId: string, filters: FiscalSearchFilters, correlationId: string): Promise<{
    items: FiscalDocument[];
    total: number;
    page: number;
    pageSize: number;
  }> {
    await assertStoreEntitlement(storeId, 'fiscal');
    const ctx = await this.loadStoreFiscalContext(storeId, correlationId);

    if (filters.refresh && !ctx.isDemo) {
      try {
        const remote = await ctx.adapter.searchDocuments(filters);
        for (const r of remote.slice(0, 25)) {
          if (!r.accessKey && !r.externalId) continue;
          const matchSnap = await adminDb
            .collection(`stores/${storeId}/fiscalDocuments`)
            .where('externalId', '==', r.externalId)
            .limit(1)
            .get();
          if (!matchSnap.empty) {
            const existing = matchSnap.docs[0].data() as FiscalDocument;
            const allowStatus = canTransitionFiscalStatus(existing.status, r.status);
            const nextStatus = allowStatus ? r.status : existing.status;
            await matchSnap.docs[0].ref.set(
              stripUndefined({
                status: nextStatus,
                protocol: r.protocol || existing.protocol || '',
                accessKey: r.accessKey || existing.accessKey || '',
                sefazCode: r.sefazCode || existing.sefazCode || '',
                sefazMessage: r.sefazMessage || existing.sefazMessage || '',
                updatedAt: FieldValue.serverTimestamp(),
              }),
              { merge: true },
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

    const snap = await adminDb
      .collection(`stores/${storeId}/fiscalDocuments`)
      .orderBy('issuedAt', 'desc')
      .limit(200)
      .get();

    let items: FiscalDocument[] = snap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<FiscalDocument, 'id'>),
      customerDocument: d.data().customerDocument ? maskDocument(String(d.data().customerDocument)) : '',
    }));

    if (filters.provider) items = items.filter((d) => d.provider === filters.provider);
    if (filters.model) items = items.filter((d) => d.model === filters.model);
    if (filters.status) items = items.filter((d) => d.status === filters.status);
    if (filters.startDate) items = items.filter((d) => (d.issuedAt || '').slice(0, 10) >= filters.startDate!);
    if (filters.endDate) items = items.filter((d) => (d.issuedAt || '').slice(0, 10) <= filters.endDate!);
    if (filters.number) items = items.filter((d) => String(d.number).includes(filters.number!.trim()));
    if (filters.chaveAcesso) {
      const cleanKey = normalizeNfeAccessKey(filters.chaveAcesso);
      items = items.filter((d) => normalizeNfeAccessKey(d.accessKey || '').includes(cleanKey));
    }
    if (filters.recipientDoc) {
      const cleanDoc = normalizeCpfOrCnpj(filters.recipientDoc);
      const tail = cleanDoc.slice(-2);
      items = items.filter(
        (d) => (d.customerDocument || '').includes(cleanDoc) || (tail && (d.customerDocument || '').endsWith(tail)),
      );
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

  async getReturnSource(storeId: string, idOrKey: string): Promise<FiscalReturnSource> {
    await assertStoreEntitlement(storeId, 'fiscal');
    const found = await this.findDocumentRef(storeId, idOrKey);
    if (found) {
      const doc = found.doc;
      if (doc.isReturn) {
        const err = new Error('Não é possível emitir devolução a partir de outra nota de devolução.');
        (err as Error & { statusCode?: number; code?: string }).statusCode = 409;
        (err as Error & { code?: string }).code = 'FISCAL_RETURN_OF_RETURN_NOT_ALLOWED';
        throw err;
      }
      if (doc.status !== 'authorized') {
        const err = new Error('Apenas documentos fiscais autorizados podem gerar nota de devolução.');
        (err as Error & { statusCode?: number; code?: string }).statusCode = 409;
        (err as Error & { code?: string }).code = 'FISCAL_RETURN_SOURCE_NOT_AUTHORIZED';
        throw err;
      }
      const priorReturnsSnap = await adminDb
        .collection(`stores/${storeId}/fiscalDocuments`)
        .where('referenceAccessKey', '==', doc.accessKey)
        .get();
      const returnedByItem = new Map<number, number>();
      for (const rSnap of priorReturnsSnap.docs) {
        const rDoc = rSnap.data() as Partial<FiscalDocument>;
        if (!rDoc.isReturn || rDoc.status === 'rejected' || rDoc.status === 'canceled') continue;
        for (const it of rDoc.items || []) {
          const origNum = it.originalItemNumber ?? it.itemNumber;
          returnedByItem.set(origNum, (returnedByItem.get(origNum) || 0) + Number(it.qty || 0));
        }
      }
      const items = (doc.items || []).map((it, idx) => {
        const itemNumber = it.itemNumber || idx + 1;
        const already = returnedByItem.get(itemNumber) || 0;
        const availableQty = Math.max(0, Math.round((Number(it.qty || 0) - already) * 1000) / 1000);
        return { ...it, itemNumber, availableQty };
      });
      return {
        kind: 'sale',
        accessKey: doc.accessKey,
        number: String(doc.number || ''),
        partyName: doc.customerName || 'CONSUMIDOR FINAL',
        partyDocument: doc.customerDocument || '',
        partyStateRegistration: '',
        partyAddress: null,
        items,
      };
    }

    const normalizedKey = normalizeNfeAccessKey(idOrKey);
    const lookupKey = normalizedKey || idOrKey;
    let inboundSnap = await adminDb.doc(`stores/${storeId}/fiscalInbound/${lookupKey}`).get();
    if (!inboundSnap.exists) {
      const byKey = await adminDb
        .collection(`stores/${storeId}/fiscalInbound`)
        .where('accessKey', '==', lookupKey)
        .limit(1)
        .get();
      if (!byKey.empty) inboundSnap = byKey.docs[0];
    }
    if (!inboundSnap.exists) {
      const err = new Error('Nota original não encontrada para devolução.');
      (err as Error & { statusCode?: number; code?: string }).statusCode = 404;
      (err as Error & { code?: string }).code = 'FISCAL_RETURN_SOURCE_NOT_FOUND';
      throw err;
    }
    const inbound = inboundSnap.data() as InboundDfeDocument;
    const parsed = inbound.xmlContent ? parseNfeSupplierXml(inbound.xmlContent) : null;
    const priorReturnsSnap = await adminDb
      .collection(`stores/${storeId}/fiscalDocuments`)
      .where('referenceAccessKey', '==', inbound.accessKey || lookupKey)
      .get();
    const returnedByItem = new Map<number, number>();
    for (const rSnap of priorReturnsSnap.docs) {
      const rDoc = rSnap.data() as Partial<FiscalDocument>;
      if (!rDoc.isReturn || rDoc.status === 'rejected' || rDoc.status === 'canceled') continue;
      for (const it of rDoc.items || []) {
        const origNum = it.originalItemNumber ?? it.itemNumber;
        returnedByItem.set(origNum, (returnedByItem.get(origNum) || 0) + Number(it.qty || 0));
      }
    }
    const items = (parsed?.items || []).map((it, idx) => {
      const itemNumber = Number(it.itemNumber) || idx + 1;
      const qty = Number(it.quantity || 0);
      const already = returnedByItem.get(itemNumber) || 0;
      return {
        itemNumber,
        name: it.name || 'Item',
        ncm: it.ncm || '',
        unit: it.unit || 'UN',
        qty,
        unitPrice: Number(it.unitCost || 0),
        discountBrl: it.discountBrl || 0,
        availableQty: Math.max(0, Math.round((qty - already) * 1000) / 1000),
      };
    });
    return {
      kind: 'purchase',
      accessKey: inbound.accessKey || lookupKey,
      number: String(inbound.number || parsed?.nfeNumber || ''),
      partyName: parsed?.supplierName || inbound.issuerName || 'Fornecedor',
      partyDocument: parsed?.supplierCnpj || '',
      partyStateRegistration: '',
      partyAddress: null,
      items,
    };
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
      const remote = await ctx.adapter.getDocumentStatus(current.externalId || current.accessKey || current.id);
      if (remote) {
        const allowStatus = canTransitionFiscalStatus(current.status, remote.status);
        const nextStatus = allowStatus && remote.status ? remote.status : current.status;
        const patchForState: Partial<FiscalDocument> = {
          status: nextStatus,
          protocol: remote.protocol || current.protocol,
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
        await found.ref.set(writePayload, { merge: true });

        const previousStatus = current.status;
        current = stripUndefined({
          ...current,
          ...patchForState,
        });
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

    const ctx = await this.loadStoreFiscalContext(input.storeId, input.correlationId);
    const res = await ctx.adapter.cancelDocument(found.doc.externalId || found.doc.accessKey || found.doc.id, reason);

    if (res.pending) {
      await found.ref.set(
        stripUndefined({
          cancellationReason: reason,
          cancellationRequestedAt: new Date().toISOString(),
          updatedAt: FieldValue.serverTimestamp(),
        }),
        { merge: true },
      );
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
    const ctx = await this.loadStoreFiscalContext(input.storeId, input.correlationId);
    const res = await ctx.adapter.sendCorrectionLetter(found.doc.externalId || found.doc.accessKey || found.doc.id, text, seq);
    history.push({ seq, text, protocol: res.protocol, createdAt: new Date().toISOString() });
    await found.ref.set(stripUndefined({ cceHistory: history, updatedAt: FieldValue.serverTimestamp() }), { merge: true });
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

    const existingDocsSnap = await adminDb
      .collection(`stores/${input.storeId}/fiscalDocuments`)
      .where('model', '==', input.model)
      .get();
    const conflictingDoc = existingDocsSnap.docs
      .map((d) => d.data() as FiscalDocument)
      .find(
        (d) =>
          normalizeSerieKey(d.serie) === serieKey &&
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
          ? nextAvailableFiscalNumber(Math.max(currentNext, input.endNumber + 1), input.model, activeSerie, currentRanges)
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
          environment: ctx.isDemo ? 'simulator' : ctx.environment === 'producao' ? 'production' : 'homologation',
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

    return { docId, ...res };
  }

  async searchInboundDfe(storeId: string, lastNsu: string | undefined, correlationId: string) {
    await assertStoreEntitlement(storeId, 'fiscal');
    const ctx = await this.loadStoreFiscalContext(storeId, correlationId);
    const mainSnap = !ctx.storeData.cnpj
      ? await adminDb.doc(`stores/${storeId}/settings/main`).get()
      : null;
    const rawStoreCnpj = String(
      ctx.storeData.cnpj ||
        (mainSnap?.exists ? (mainSnap.data() as Partial<StoreMainSettings>).cnpj : '') ||
        (ctx.isDemo ? '00000000000191' : ''),
    );
    const res = await ctx.adapter.searchInboundDfe({
      lastNsu: lastNsu || ctx.fiscalDoc.lastInboundNsu || '0',
      cnpj: rawStoreCnpj,
    });

    // Mescla não-destrutiva: nunca sobrescreve importedToStock=true, manifestStatus avançado ou taxAdjustments existentes
    const docRefs = res.documents.map((doc) => adminDb.doc(`stores/${storeId}/fiscalInbound/${doc.id}`));
    const existingSnaps = docRefs.length > 0 ? await adminDb.getAll(...docRefs) : [];
    const existingById = new Map<string, Partial<InboundDfeDocument>>();
    for (const snap of existingSnaps) {
      if (snap.exists) {
        existingById.set(snap.id, snap.data() as Partial<InboundDfeDocument>);
      }
    }

    const batch = adminDb.batch();
    for (const doc of res.documents) {
      const docRef = adminDb.doc(`stores/${storeId}/fiscalInbound/${doc.id}`);
      const mergedDoc = mergePersistedInboundNote(doc, existingById.get(doc.id));
      // F19 + Regra 5: remove quaisquer propriedades undefined (ex.: documento-resumo sem xmlContent)
      batch.set(
        docRef,
        stripUndefined({
          ...mergedDoc,
          updatedAt: FieldValue.serverTimestamp(),
        }),
        { merge: true },
      );
    }
    batch.set(
      adminDb.doc(`stores/${storeId}/settings/fiscal`),
      stripUndefined({ lastInboundNsu: res.lastNsu, updatedAt: FieldValue.serverTimestamp() }),
      { merge: true },
    );
    await batch.commit();

    // Carrega a lista combinada persistida para preservar status de manifestação/importação
    const persistedSnap = await adminDb
      .collection(`stores/${storeId}/fiscalInbound`)
      .orderBy('issuedAt', 'desc')
      .limit(50)
      .get();
    const persisted = persistedSnap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<InboundDfeDocument, 'id'>),
    }));

    const inboundAcceptanceMode = normalizeInboundAcceptanceMode(
      ctx.fiscalDoc.inboundAcceptanceMode,
      ctx.fiscalDoc.autoIntegrateInboundNfe,
    );

    return {
      lastNsu: res.lastNsu,
      maxNsu: res.maxNsu,
      provider: ctx.provider,
      inboundAcceptanceMode,
      documents: persisted.length > 0 ? persisted : res.documents,
    };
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
    const normalizedChave = normalizeNfeAccessKey(input.chave) || input.chave;
    const res = await ctx.adapter.manifestInboundDfe({
      chave: normalizedChave,
      eventType: input.eventType,
      justification: input.justification,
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
    return res;
  }

  async updateTaxAreaRules(input: {
    storeId: string;
    taxAreaRules?: Partial<TaxAreaRule>[];
    inboundAcceptanceMode?: InboundAcceptanceMode;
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
    const acceptanceMode: InboundAcceptanceMode =
      input.inboundAcceptanceMode !== undefined
        ? normalizeInboundAcceptanceMode(input.inboundAcceptanceMode)
        : typeof input.autoIntegrateInboundNfe === 'boolean'
          ? input.autoIntegrateInboundNfe
            ? 'AUTO'
            : 'MANUAL'
          : normalizeInboundAcceptanceMode(
              ctx.fiscalDoc.inboundAcceptanceMode,
              ctx.fiscalDoc.autoIntegrateInboundNfe,
            );
    const autoIntegrate = acceptanceMode === 'AUTO';

    await adminDb.doc(`stores/${input.storeId}/settings/fiscal`).set(
      stripUndefined({
        taxAreaRules: mergedRules,
        inboundAcceptanceMode: acceptanceMode,
        autoIntegrateInboundNfe: autoIntegrate,
        updatedByUid: input.actorUid,
        updatedAtIso: new Date().toISOString(),
        updatedAt: FieldValue.serverTimestamp(),
      }),
      { merge: true },
    );

    logStructured('info', 'fiscal.tax_areas.updated', input.correlationId, {
      storeId: input.storeId,
      inboundAcceptanceMode: acceptanceMode,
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
    triggerSource?: 'auto' | 'manual';
    itemOverrides?: InboundItemTaxOverrideInput[];
    actorUid: string;
    actorName?: string;
    correlationId: string;
  }): Promise<{
    acceptanceMode: InboundAcceptanceMode;
    integratedNotesCount: number;
    skippedAlreadyIntegratedCount: number;
    skippedCnpjMismatchCount: number;
    skippedManualModeCount: number;
    updatedTaxNotesCount: number;
    totalItemsIntegrated: number;
    createdNotifications: StoreNotification[];
    notes: InboundDfeDocument[];
  }> {
    await assertStoreEntitlement(input.storeId, 'fiscal');
    const ctx = await this.loadStoreFiscalContext(input.storeId, input.correlationId);
    const acceptanceMode = normalizeInboundAcceptanceMode(
      ctx.fiscalDoc.inboundAcceptanceMode,
      ctx.fiscalDoc.autoIntegrateInboundNfe,
    );
    const isManualTrigger = input.triggerSource === 'manual' || Boolean(input.reapplyTaxOnly);
    const effectiveMode: InboundAcceptanceMode =
      input.triggerSource === 'manual' ? 'MANUAL' : acceptanceMode;
    const storeUf = String(ctx.fiscalDoc.uf || 'SP').toUpperCase().slice(0, 2);
    const taxRegime: TaxRegime = ctx.fiscalDoc.taxRegime || 'simples_nacional';
    const areaRules = mergeTaxAreaRules(ctx.fiscalDoc.taxAreaRules);

    const [mainSettingsSnap, categoriesSnap, variantsSnap] = await Promise.all([
      adminDb.doc(`stores/${input.storeId}/settings/main`).get(),
      adminDb.collection(`stores/${input.storeId}/catalogCategories`).limit(20).get(),
      adminDb.collection(`stores/${input.storeId}/productVariants`).limit(500).get(),
    ]);

    const mainSettings = mainSettingsSnap.exists
      ? (mainSettingsSnap.data() as Partial<StoreMainSettings>)
      : {};
    const storeCnpj = normalizeCnpj(
      String(
        ctx.storeData.cnpj ||
          mainSettings.cnpj ||
          (ctx.isDemo ? '00000000000191' : ''),
      ),
    );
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

    const searchResult = await this.searchInboundDfe(
      input.storeId,
      input.lastNsu,
      input.correlationId,
    );

    const targetKeyNorm = input.targetAccessKey ? normalizeNfeAccessKey(input.targetAccessKey) : '';
    const candidateNotes = targetKeyNorm
      ? searchResult.documents.filter((n) => normalizeNfeAccessKey(n.accessKey) === targetKeyNorm)
      : searchResult.documents;

    let integratedNotesCount = 0;
    let skippedAlreadyIntegratedCount = 0;
    let skippedCnpjMismatchCount = 0;
    let skippedManualModeCount = 0;
    let updatedTaxNotesCount = 0;
    let totalItemsIntegrated = 0;
    const createdNotifications: StoreNotification[] = [];

    // Em modo MANUAL, rotinas automáticas nunca aceitam nem dão entrada no estoque
    if (!isManualTrigger && acceptanceMode !== 'AUTO') {
      skippedManualModeCount = candidateNotes.filter((n) => !n.importedToStock).length;
      return {
        acceptanceMode,
        integratedNotesCount: 0,
        skippedAlreadyIntegratedCount: candidateNotes.filter((n) => Boolean(n.importedToStock)).length,
        skippedCnpjMismatchCount: 0,
        skippedManualModeCount,
        updatedTaxNotesCount: 0,
        totalItemsIntegrated: 0,
        createdNotifications: [],
        notes: searchResult.documents,
      };
    }

    const overridesList = Array.isArray(input.itemOverrides) ? input.itemOverrides : [];
    const actorName = String(
      input.actorName ||
        (effectiveMode === 'AUTO' ? 'Aceite Automático NF-e (AUTO)' : 'Aceite Manual NF-e'),
    ).slice(0, 120);
    const defaultExpiryIso = new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);

    for (const note of candidateNotes) {
      // F19: tolera documento-resumo (resNFe) sem XML sem derrubar a integração
      const hasXmlContent = Boolean(note.xmlContent && String(note.xmlContent).trim());

      let parsed: ReturnType<typeof parseNfeSupplierXml> | null = null;
      if (hasXmlContent && note.xmlContent) {
        try {
          parsed = parseNfeSupplierXml(note.xmlContent);
        } catch {
          parsed = null;
        }
      }

      const normalizedAccessKey = normalizeNfeAccessKey((parsed?.nfeKey || note.accessKey));
      const lockAccessKeyId = (normalizedAccessKey || note.id || crypto.randomUUID()).replace(/[^a-zA-Z0-9_-]/g, '_');

      // Reaplicação de alíquotas em nota já integrada (não altera estoque nem dispara novo aceite)
      const alreadyImported = Boolean(note.importedToStock);
      if (alreadyImported && !input.reapplyTaxOnly) {
        skippedAlreadyIntegratedCount += 1;
        continue;
      }

      // Avaliação rigorosa de elegibilidade (modo AUTO/MANUAL + CNPJ do lojista === CNPJ destinatário + status)
      const decision = evaluateInboundAutoAcceptance({
        acceptanceMode,
        storeCnpj,
        noteDestinationCnpj: note.destinationCnpj,
        xmlDestinationCnpj: parsed?.destinationCnpj,
        manifestStatus: note.manifestStatus,
        importedToStock: input.reapplyTaxOnly ? false : alreadyImported,
        hasXmlContent: Boolean(parsed),
        isManualTrigger,
      });

      if (!decision.eligible) {
        if (decision.reasonCode === 'MANUAL_MODE_REQUIRED') {
          skippedManualModeCount += 1;
        } else if (
          decision.reasonCode === 'CNPJ_MISMATCH' ||
          decision.reasonCode === 'NOTE_DEST_CNPJ_MISSING' ||
          decision.reasonCode === 'STORE_CNPJ_MISSING'
        ) {
          skippedCnpjMismatchCount += 1;
          logStructured('warn', 'fiscal.inbound.cnpj_validation_skipped', input.correlationId, {
            storeId: input.storeId,
            reasonCode: decision.reasonCode,
            noteNumber: note.number,
          });
        } else if (decision.reasonCode === 'ALREADY_INTEGRATED') {
          skippedAlreadyIntegratedCount += 1;
        }
        continue;
      }

      if (!parsed) continue;
      const destCnpj = decision.resolvedDestCnpj;

      // Aceite formal da nota (Confirmação da Operação) quando CNPJ confere e nota ainda não confirmada
      if (!alreadyImported && decision.shouldConfirmOperation) {
        try {
          await this.manifestInboundDfe({
            storeId: input.storeId,
            chave: normalizedAccessKey || note.accessKey,
            eventType: 'confirmacao',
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
          return { status: 'skipped' as const, itemsCount: 0, notification: null as StoreNotification | null };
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
                ncm: taxAdj.ncm || '23091000',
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
          return { status: 'tax_updated' as const, itemsCount: preparedItems.length, notification: null as StoreNotification | null };
        }

        // Integração completa (produtos + alíquotas ajustadas + lotes FEFO multi-<rastro> + estoque + movimentação + notificação)
        let batchesCreatedCount = 0;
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
                ncm: taxAdj.ncm || '23091000',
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
                productType: effectiveMode === 'AUTO' ? 'Entrada NF-e Automática' : 'Entrada NF-e Manual',
                brand: parsed.supplierName.slice(0, 80),
                supplier: parsed.supplierName.slice(0, 120),
                description: `Integrado (${effectiveMode}) via NF-e #${parsed.nfeNumber} (${taxAdj.adjustmentNote})`.slice(0, 1000),
                indication: '',
                imageUrl: '',
                restrictionType: 'livre',
                ncm: (taxAdj.ncm || '23091000').slice(0, 12),
                cest: '',
                cfop: outboundSaleCfop.slice(0, 8),
                csosn: taxAdj.csosn.slice(0, 8),
                origin: '0',
                unit: (item.unit || 'UN').slice(0, 10),
                gtin: (item.gtin || '').slice(0, 20),
                ibsCbsClass: taxAdj.taxArea,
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
                  expiresAt: /^\d{4}-\d{2}-\d{2}$/.test(b.expiresAt || '') ? b.expiresAt : defaultExpiryIso,
                }))
              : [
                  {
                    batchCode: (item.batchCode || `NFE-${parsed.nfeNumber || 'AUTO'}`).slice(0, 60),
                    quantity: qty,
                    expiresAt: /^\d{4}-\d{2}-\d{2}$/.test(item.expiresAt || '') ? item.expiresAt : defaultExpiryIso,
                  },
                ];

          let rollingMovementQty = prevQty;
          for (let rIdx = 0; rIdx < rastroBatches.length; rIdx += 1) {
            const rb = rastroBatches[rIdx];
            batchesCreatedCount += 1;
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
                reason: `Aceite ${effectiveMode} NF-e #${parsed.nfeNumber || note.number} (${taxAdj.taxAreaLabel} · ICMS ${taxAdj.icmsPercent}% · CFOP ${taxAdj.cfop})`.slice(0, 240),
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
        const notifPayload = buildInboundAcceptanceNotificationPayload({
          storeId: input.storeId,
          accessKey: normalizedAccessKey || note.accessKey,
          nfeNumber: parsed.nfeNumber || note.number || 'S/N',
          nfeSerie: note.serie || '001',
          supplierName: parsed.supplierName || note.issuerName || 'Fornecedor',
          totalBrl:
            note.totalBrl ||
            parsed.items.reduce((acc, it) => acc + it.quantity * it.unitCost, 0),
          itemsIntegratedCount: preparedItems.length,
          batchesCreatedCount,
          acceptanceMode: effectiveMode,
          createdAtIso: integratedAtIso,
        });

        tx.set(
          integrationLockRef,
          stripUndefined({
            accessKey: normalizedAccessKey || note.accessKey,
            inboundDocId,
            acceptanceMode: effectiveMode,
            integratedItemsCount: preparedItems.length,
            batchesCreatedCount,
            integratedAt: integratedAtIso,
            actorUid: input.actorUid,
            createdAt: FieldValue.serverTimestamp(),
          }),
        );

        tx.set(
          inboundRef,
          stripUndefined({
            manifestStatus: 'confirmacao',
            importedToStock: true,
            integratedItemsCount: preparedItems.length,
            autoIntegratedAt: integratedAtIso,
            acceptanceModeApplied: effectiveMode,
            acceptedAt: integratedAtIso,
            acceptedByUid: input.actorUid,
            destinationCnpj: destCnpj || storeCnpj,
            taxAdjustments,
            updatedAt: FieldValue.serverTimestamp(),
          }),
          { merge: true },
        );

        // Persiste notificação de aceite + entrada de estoque para exibição no Painel Principal do lojista
        tx.set(
          adminDb.doc(`stores/${input.storeId}/notifications/${notifPayload.id}`),
          stripUndefined({
            ...notifPayload,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          }),
        );

        return {
          status: 'integrated' as const,
          itemsCount: preparedItems.length,
          notification: notifPayload as StoreNotification,
        };
      });

      if (txOutcome.status === 'integrated') {
        integratedNotesCount += 1;
        totalItemsIntegrated += txOutcome.itemsCount;
        if (txOutcome.notification) {
          createdNotifications.push(txOutcome.notification);
        }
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
      acceptanceMode,
      effectiveMode,
      integratedNotesCount,
      updatedTaxNotesCount,
      skippedAlreadyIntegratedCount,
      skippedCnpjMismatchCount,
      skippedManualModeCount,
      totalItemsIntegrated,
      notificationsCreatedCount: createdNotifications.length,
    });

    return {
      acceptanceMode,
      integratedNotesCount,
      skippedAlreadyIntegratedCount,
      skippedCnpjMismatchCount,
      skippedManualModeCount,
      updatedTaxNotesCount,
      totalItemsIntegrated,
      createdNotifications,
      notes,
    };
  }

  async listStoreNotifications(
    storeId: string,
    limitCount = 20,
  ): Promise<{
    notifications: StoreNotification[];
    unreadCount: number;
    inboundAcceptanceMode: InboundAcceptanceMode;
  }> {
    const safeLimit = Math.min(50, Math.max(1, Number(limitCount) || 20));
    const [notifSnap, fiscalSnap] = await Promise.all([
      adminDb
        .collection(`stores/${storeId}/notifications`)
        .orderBy('createdAtIso', 'desc')
        .limit(safeLimit)
        .get(),
      adminDb.doc(`stores/${storeId}/settings/fiscal`).get(),
    ]);
    const fiscalData = fiscalSnap.exists ? (fiscalSnap.data() as StoredFiscalSettingsDoc) : {};
    const inboundAcceptanceMode = normalizeInboundAcceptanceMode(
      fiscalData.inboundAcceptanceMode,
      fiscalData.autoIntegrateInboundNfe,
    );
    const notifications: StoreNotification[] = notifSnap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<StoreNotification, 'id'>),
    }));
    const unreadCount = notifications.filter((n) => !n.read).length;
    return { notifications, unreadCount, inboundAcceptanceMode };
  }

  async markStoreNotificationRead(
    storeId: string,
    notificationId: string,
    actorUid: string,
  ): Promise<{ ok: boolean; notificationId: string }> {
    const safeId = notificationId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) {
      const err = new Error('ID de notificação inválido.');
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }
    const ref = adminDb.doc(`stores/${storeId}/notifications/${safeId}`);
    const snap = await ref.get();
    if (!snap.exists) {
      const err = new Error('Notificação não encontrada.');
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    await ref.set(
      stripUndefined({
        read: true,
        readAt: new Date().toISOString(),
        readByUid: actorUid,
        updatedAt: FieldValue.serverTimestamp(),
      }),
      { merge: true },
    );
    return { ok: true, notificationId: safeId };
  }

  async markAllStoreNotificationsRead(
    storeId: string,
    actorUid: string,
  ): Promise<{ ok: boolean; updatedCount: number }> {
    const unreadSnap = await adminDb
      .collection(`stores/${storeId}/notifications`)
      .where('read', '==', false)
      .limit(100)
      .get();
    if (unreadSnap.empty) {
      return { ok: true, updatedCount: 0 };
    }
    const nowIso = new Date().toISOString();
    const batch = adminDb.batch();
    for (const docSnap of unreadSnap.docs) {
      batch.set(
        docSnap.ref,
        stripUndefined({
          read: true,
          readAt: nowIso,
          readByUid: actorUid,
          updatedAt: FieldValue.serverTimestamp(),
        }),
        { merge: true },
      );
    }
    await batch.commit();
    return { ok: true, updatedCount: unreadSnap.docs.length };
  }

  async handleWebhook(input: {
    provider: FiscalProviderKey;
    secretHeader?: string;
    signatureHeader?: string;
    deliveryIdHeader?: string;
    rawBody?: Buffer;
    payload: Record<string, unknown>;
    correlationId: string;
  }): Promise<{ ok: boolean; duplicate?: boolean; ignoredRegression?: boolean; updatedDocId?: string; unmatched?: boolean }> {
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

    let foundRef: FirebaseFirestore.DocumentReference | null = null;
    if (event.storeId && (event.externalId || event.accessKey || event.externalRef)) {
      const lookupCandidates = [event.externalId, event.accessKey, event.externalRef].filter(
        (v): v is string => Boolean(v && v.trim()),
      );
      for (const key of lookupCandidates) {
        const found = await this.findDocumentRef(event.storeId, key);
        if (found) {
          foundRef = found.ref;
          break;
        }
      }
    }

    // F17 + F18: inbox + atualização monotônica do documento + auditoria na mesma transação atômica
    const txResult = await adminDb.runTransaction(async (tx) => {
      const alreadySnap = await tx.get(eventDocRef);
      if (alreadySnap.exists && alreadySnap.data()?.status === 'processed') {
        return {
          duplicate: true,
          ignoredRegression: false,
          updatedDocId: undefined as string | undefined,
          newlyAuthorized: false,
          organizationId: undefined as string | undefined,
          issuedAt: undefined as string | undefined,
        };
      }

      let updatedDocId: string | undefined;
      let ignoredRegression = false;
      let newlyAuthorized = false;
      let organizationId: string | undefined;
      let issuedAt: string | undefined;

      if (foundRef) {
        const docSnap = await tx.get(foundRef);
        if (docSnap.exists) {
          const currentDoc = { id: docSnap.id, ...(docSnap.data() as Omit<FiscalDocument, 'id'>) };
          updatedDocId = currentDoc.id;
          organizationId = currentDoc.organizationId;
          issuedAt = currentDoc.issuedAt;

          const transitionAllowed = event.status
            ? canTransitionFiscalStatus(currentDoc.status, event.status)
            : true;

          if (!transitionAllowed) {
            ignoredRegression = true;
          } else {
            const nextStatus = event.status || currentDoc.status;
            if (currentDoc.status !== 'authorized' && nextStatus === 'authorized') {
              newlyAuthorized = true;
            }
            const docPatch: Record<string, unknown> = stripUndefined({
              ...(event.status ? { status: event.status } : {}),
              ...(event.protocol
                ? nextStatus === 'canceled'
                  ? { cancellationProtocol: event.protocol }
                  : { protocol: event.protocol }
                : {}),
              ...(event.accessKey ? { accessKey: event.accessKey } : {}),
              ...(event.sefazCode ? { sefazCode: event.sefazCode } : {}),
              ...(event.sefazMessage ? { sefazMessage: event.sefazMessage } : {}),
              ...(event.status === 'rejected'
                ? { friendlyError: mapSefazRejection(event.sefazCode, event.sefazMessage) }
                : event.status && currentDoc.friendlyError
                  ? { friendlyError: FieldValue.delete() }
                  : {}),
              ...(event.xmlContent ? { xmlContent: event.xmlContent } : {}),
              updatedAt: FieldValue.serverTimestamp(),
            });
            tx.set(foundRef, docPatch, { merge: true });
          }

          if (event.storeId) {
            tx.set(
              adminDb.doc(`stores/${event.storeId}/auditLogs/whk_${crypto.randomUUID().slice(0, 12)}`),
              stripUndefined({
                action: `fiscal.webhook.${input.provider}`,
                entityType: 'fiscalDocument',
                entityId: currentDoc.id,
                summary: ignoredRegression
                  ? `Webhook ${input.provider.toUpperCase()} ignorado por regressão de estado (${currentDoc.status} -> ${event.status || 'desconhecido'})`
                  : `Webhook ${input.provider.toUpperCase()} atualizou nota para ${event.status || currentDoc.status}`,
                actorUid: 'system_webhook',
                actorEmail: '',
                actorRole: 'system',
                createdAt: FieldValue.serverTimestamp(),
              }),
            );
          }
        }
      }

      tx.set(
        eventDocRef,
        stripUndefined({
          status: 'processed',
          provider: input.provider,
          eventId: event.eventId,
          storeId: event.storeId || '',
          accessKey: event.accessKey || '',
          targetStatus: event.status || '',
          updatedDocId: updatedDocId || '',
          ignoredRegression,
          receivedAt: FieldValue.serverTimestamp(),
        }),
      );

      return {
        duplicate: false,
        ignoredRegression,
        updatedDocId,
        newlyAuthorized,
        organizationId,
        issuedAt,
      };
    });

    if (txResult.duplicate) {
      return { ok: true, duplicate: true };
    }

    // F09: contabiliza cota mensal uma única vez quando o webhook confirma autorização
    if (txResult.newlyAuthorized && txResult.updatedDocId && txResult.organizationId) {
      await this.recordFiscalQuotaOnce(txResult.organizationId, txResult.updatedDocId, txResult.issuedAt);
    }

    logStructured('info', 'fiscal.webhook.processed', input.correlationId, {
      provider: input.provider,
      eventId: event.eventId,
      updatedDocId: txResult.updatedDocId || 'none',
      ignoredRegression: txResult.ignoredRegression,
    });

    return {
      ok: true,
      ...(txResult.ignoredRegression ? { ignoredRegression: true } : {}),
      ...(txResult.updatedDocId ? { updatedDocId: txResult.updatedDocId } : { unmatched: true }),
    };
  }

  async writeAudit(
    storeId: string,
    actorUid: string,
    entry: { action: string; entityType: string; entityId?: string; summary: string },
  ): Promise<void> {
    await adminDb
      .collection(`stores/${storeId}/auditLogs`)
      .doc(`aud_${crypto.randomUUID().slice(0, 12)}`)
      .set({
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId || '',
        summary: entry.summary.slice(0, 300),
        actorUid,
        actorEmail: '',
        actorRole: '',
        createdAt: FieldValue.serverTimestamp(),
      });
  }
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
  customerAddress?: FiscalRecipientAddress;
  isDelivery?: boolean;
  paymentMethod: string;
  discountBrl?: number;
  freightBrl?: number;
  additionsBrl?: number;
  totalBrl?: number;
  operationNature?: string;
  isReturn?: boolean;
  isEntry?: boolean;
  confirmResend?: boolean;
  referenceAccessKey?: string;
  items: FiscalEmissionItem[];
  actorUid: string;
  correlationId: string;
  expectedScope?: string;
  sentIn?: FiscalEnvironment;
  claimId?: string;
}

export async function findSentEnvironment(
  storeId: string,
  ref: { orderId: string; isReturn?: boolean; fiscalDocId?: string },
): Promise<FiscalEnvironment | undefined> {
  if (ref.fiscalDocId) {
    const snap = await adminDb.doc(`stores/${storeId}/fiscalDocuments/${ref.fiscalDocId}`).get();
    if (snap.exists) {
      const env = String((snap.data() as Partial<FiscalDocument>).environment || '');
      if (env === 'production') return 'producao';
      if (env === 'homologation') return 'homologacao';
    }
  }
  const snap = await adminDb
    .collection(`stores/${storeId}/fiscalDocuments`)
    .where('orderOrSaleId', '==', ref.orderId)
    .limit(10)
    .get();
  const match = snap.docs
    .map((d) => d.data() as Partial<FiscalDocument>)
    .find((doc) => Boolean(doc.isReturn) === Boolean(ref.isReturn) && doc.status !== 'rejected' && doc.status !== 'canceled');
  if (!match) return undefined;
  return match.environment === 'production' ? 'producao' : 'homologacao';
}

export async function hasOpenNote(
  tx: FirebaseFirestore.Transaction | null,
  storeId: string,
  orderId: string,
  options?: { isReal?: boolean },
): Promise<boolean> {
  const query = adminDb
    .collection(`stores/${storeId}/fiscalDocuments`)
    .where('orderOrSaleId', '==', orderId)
    .limit(10);
  const snap = tx ? await tx.get(query) : await query.get();
  return snap.docs.some((d) => {
    const doc = d.data() as Partial<FiscalDocument>;
    const isOpen = doc.status === 'processing' || doc.status === 'pending_contingency';
    if (!isOpen) return false;
    if (options?.isReal) return doc.environment === 'production';
    return true;
  });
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
