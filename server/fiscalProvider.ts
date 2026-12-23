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
  InboundDfeDocument,
  SanitizedFiscalConfigDTO,
  TaxRegime,
} from '../src/types/domain.ts';
import { maskApiKey, maskCnpj, maskDocument } from '../src/lib/masking.ts';
import { adminDb } from './firebaseAdmin.ts';
import { assertEntitlementForStore } from './entitlementGuard.ts';
import { logStructured } from './logger.ts';
import {
  decryptSecret,
  encryptSecret,
  preserveSecretIfMasked,
  readPrivateSecrets,
  writePrivateSecrets,
} from './secretVault.ts';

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
  name: string;
  ncm: string;
  cfop: string;
  unit: string;
  qty: number;
  unitPrice: number;
  csosn?: string;
  cest?: string;
}

export interface FiscalEmissionInput {
  externalRef: string;
  model: '55' | '65';
  serie: string;
  number: number;
  customerName: string;
  customerDocument: string;
  customerStateRegistration?: string;
  paymentMethod: string;
  totalBrl: number;
  operationNature?: string;
  isReturn?: boolean;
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
  cancelDocument(idOrKey: string, reason: string): Promise<{ protocol: string; status: FiscalDocumentStatus; message: string }>;
  sendCorrectionLetter(idOrKey: string, text: string, seq: number): Promise<{ protocol: string; message: string }>;
  inutilizeRange(input: {
    model: '55' | '65';
    serie: string;
    startNumber: number;
    endNumber: number;
    reason: string;
  }): Promise<{ protocol: string; message: string }>;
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
  parseWebhookEvent(payload: Record<string, unknown>): FiscalWebhookNormalizedEvent;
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
  if (['authorized', 'autorizado', 'autorizada', '100', '150'].includes(s)) return 'authorized';
  if (['canceled', 'cancelled', 'cancelado', 'cancelada', '101', '135'].includes(s)) return 'canceled';
  if (['rejected', 'rejeitado', 'rejeitada', 'denied', 'denegado', 'error'].includes(s)) return 'rejected';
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
  const cleanCnpj = (cnpj || '00000000000191').replace(/\D/g, '').padEnd(14, '0').slice(0, 14);
  const now = new Date();
  const aamm = `${String(now.getUTCFullYear()).slice(-2)}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const paddedSerie = serie.replace(/\D/g, '').padStart(3, '0').slice(-3);
  const paddedNum = String(number).padStart(9, '0').slice(-9);
  const randomCode = crypto.randomInt(10000000, 99999999).toString();
  const base43 = `35${aamm}${cleanCnpj}${model}${paddedSerie}${paddedNum}1${randomCode}`.slice(0, 43);
  let sum = 0;
  let weight = 2;
  for (let i = base43.length - 1; i >= 0; i -= 1) {
    sum += Number(base43[i]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const mod = sum % 11;
  const dv = mod === 0 || mod === 1 ? 0 : 11 - mod;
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
        )}</vUnCom><vProd>${(item.qty * item.unitPrice).toFixed(2)}</vProd></prod></det>`,
    )
    .join('');

  return `<?xml version="1.0" encoding="UTF-8"?><nfeProc versao="4.00" xmlns="http://www.portalfiscal.inf.br/nfe"><NFe><infNFe Id="NFe${doc.accessKey}" versao="4.00"><ide><mod>${doc.model}</mod><serie>${Number(
    doc.serie || 1,
  )}</serie><nNF>${doc.number}</nNF><tpAmb>${tpAmb}</tpAmb></ide><emit><CNPJ>${doc.issuerCnpj.replace(
    /\D/g,
    '',
  )}</CNPJ></emit><dest><xNome>${escapeXml(doc.customerName || 'CONSUMIDOR FINAL')}</xNome></dest>${itemsXml}<total><ICMSTot><vNF>${doc.totalBrl.toFixed(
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
  return [
    {
      id: `dfe_${key1.slice(-12)}`,
      accessKey: key1,
      nsu: '000000000000142',
      issuerName: 'Distribuidora AgroPet Brasil Ltda',
      issuerCnpjMasked: maskCnpj('11222333000181'),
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
    const res = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...headers,
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey, 'X-Idempotency-Key': idempotencyKey } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });

    const rawText = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    } catch {
      parsed = { rawMessage: rawText.slice(0, 240) };
    }

    if (!res.ok) {
      const cStat = parsed.cStat ?? parsed.sefazCode ?? parsed.code;
      const xMotivo = parsed.xMotivo ?? parsed.message ?? parsed.error ?? rawText.slice(0, 180);
      const err = new Error(
        mapSefazRejection(
          typeof cStat === 'string' || typeof cStat === 'number' ? cStat : String(res.status),
          typeof xMotivo === 'string' ? xMotivo : `Erro HTTP ${res.status}`,
        ),
      );
      (err as Error & { statusCode?: number; sefazCode?: string }).statusCode = res.status >= 500 ? 502 : 422;
      (err as Error & { sefazCode?: string }).sefazCode = String(cStat || res.status);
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

    const payload =
      this.providerKey === 'nnotas'
        ? {
            cnpj: input.cnpj.replace(/\D/g, ''),
            razao_social: input.razaoSocial,
            nome_fantasia: input.nomeFantasia || input.razaoSocial,
            inscricao_estadual: input.stateRegistration,
            uf: input.uf,
            crt: input.crt,
            csc_id: input.cscId || undefined,
            csc_token: input.cscToken || undefined,
            serie_nfce: input.nfceSerie,
            serie_nfe: input.nfeSerie,
            ambiente: this.config.environment,
          }
        : {
            cnpj: input.cnpj.replace(/\D/g, ''),
            legalName: input.razaoSocial,
            tradeName: input.nomeFantasia || input.razaoSocial,
            stateRegistration: input.stateRegistration,
            uf: input.uf,
            taxRegime: input.taxRegime,
            crt: input.crt,
            cscId: input.cscId || undefined,
            cscToken: input.cscToken || undefined,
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
    const payload =
      this.providerKey === 'nnotas'
        ? {
            referencia_externa: input.externalRef,
            empresa_id: this.config.companyId,
            modelo: input.model,
            serie: input.serie,
            numero: input.number,
            ambiente: this.config.environment,
            natureza_operacao: input.operationNature || (input.isReturn ? 'DEVOLUCAO DE MERCADORIA' : 'VENDA DE MERCADORIA'),
            chave_referenciada: input.referenceAccessKey || undefined,
            destinatario: {
              nome: input.customerName || 'CONSUMIDOR FINAL',
              documento: input.customerDocument.replace(/\D/g, ''),
              ie: input.customerStateRegistration || undefined,
            },
            pagamento: {
              forma: input.paymentMethod,
              valor_total: input.totalBrl,
            },
            itens: input.items.map((it) => ({
              descricao: it.name,
              ncm: it.ncm,
              cfop: it.cfop,
              unidade: it.unit,
              quantidade: it.qty,
              valor_unitario: it.unitPrice,
              csosn: it.csosn || '102',
              cest: it.cest || undefined,
            })),
          }
        : {
            externalRef: input.externalRef,
            companyId: this.config.companyId,
            model: input.model,
            serie: input.serie,
            number: input.number,
            environment: this.config.environment === 'producao' ? 'production' : 'homologation',
            operationNature: input.operationNature || (input.isReturn ? 'DEVOLUCAO DE MERCADORIA' : 'VENDA DE MERCADORIA'),
            referenceAccessKey: input.referenceAccessKey || undefined,
            customer: {
              name: input.customerName || 'CONSUMIDOR FINAL',
              document: input.customerDocument.replace(/\D/g, ''),
              stateRegistration: input.customerStateRegistration || undefined,
            },
            paymentMethod: input.paymentMethod,
            totalBrl: input.totalBrl,
            items: input.items,
          };

    const data = await this.requestJson<Record<string, unknown>>('POST', endpoint, payload, input.externalRef);
    const status = normalizeSefazStatusToDocStatus(String(data.status || data.situacao || 'processing'));
    const sefazCode = String(data.cStat || data.sefazCode || (status === 'authorized' ? '100' : ''));
    const sefazMessage = String(data.xMotivo || data.sefazMessage || data.message || '');
    const accessKey = String(data.accessKey || data.chave_acesso || data.chave || '');
    const protocol = String(data.protocol || data.protocolo || '');
    return {
      document: {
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
        friendlyError: status === 'rejected' ? mapSefazRejection(sefazCode, sefazMessage) : undefined,
        xmlContent: String(data.xml || data.xmlContent || ''),
        danfeSummary: `${input.model === '65' ? 'NFC-e' : 'NF-e'} #${input.number} Série ${input.serie} · ${accessKey || 'Processando'}`,
        issuedAt: String(data.issuedAt || data.data_emissao || new Date().toISOString()),
      },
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
    const data = await this.requestJson<Record<string, unknown>>('GET', this.endpoints.getDocument(idOrKey));
    const status = normalizeSefazStatusToDocStatus(String(data.status || data.situacao || 'processing'));
    const sefazCode = String(data.cStat || data.sefazCode || '');
    const sefazMessage = String(data.xMotivo || data.sefazMessage || data.message || '');
    return {
      externalId: String(data.id || data.nota_id || idOrKey),
      accessKey: String(data.accessKey || data.chave_acesso || ''),
      protocol: String(data.protocol || data.protocolo || ''),
      status,
      sefazCode,
      sefazMessage,
      friendlyError: status === 'rejected' ? mapSefazRejection(sefazCode, sefazMessage) : undefined,
      xmlContent: typeof data.xml === 'string' ? data.xml : undefined,
    };
  }

  async downloadXml(idOrKey: string, fallbackXml?: string): Promise<FiscalBinaryPayload> {
    if (this.config.isDemo || fallbackXml) {
      const xml = fallbackXml || `<?xml version="1.0" encoding="UTF-8"?><nota id="${escapeXml(idOrKey)}" />`;
      return {
        contentType: 'application/xml; charset=utf-8',
        filename: `nota_${idOrKey.replace(/[^a-zA-Z0-9_-]/g, '')}.xml`,
        buffer: Buffer.from(xml, 'utf8'),
      };
    }
    const { buffer, contentType } = await this.requestBinary(this.endpoints.downloadXml(idOrKey), 'application/xml');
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
  ): Promise<{ protocol: string; status: FiscalDocumentStatus; message: string }> {
    if (this.config.isDemo) {
      return {
        protocol: `13526CANC${crypto.randomInt(100000, 999999)}`,
        status: 'canceled',
        message: `Cancelamento homologado em modo demonstração (${this.providerKey.toUpperCase()}).`,
      };
    }
    const payload = this.providerKey === 'nnotas' ? { justificativa: reason } : { reason };
    const data = await this.requestJson<Record<string, unknown>>('POST', this.endpoints.cancelDocument(idOrKey), payload);
    return {
      protocol: String(data.protocol || data.protocolo || `CANC_${Date.now()}`),
      status: 'canceled',
      message: String(data.message || data.xMotivo || 'Nota fiscal cancelada na SEFAZ.'),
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
  }): Promise<{ protocol: string; message: string }> {
    if (this.config.isDemo) {
      return {
        protocol: `13526INUT${crypto.randomInt(100000, 999999)}`,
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
    return {
      protocol: String(data.protocol || data.protocolo || `INUT_${Date.now()}`),
      message: String(data.message || data.xMotivo || 'Numeração inutilizada na SEFAZ.'),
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
    if (input.cnpj) params.set('cnpj', input.cnpj.replace(/\D/g, ''));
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
      const accessKey = String(r.accessKey || r.chave_acesso || r.chave || '');
      return {
        id: `dfe_${accessKey.slice(-12) || crypto.randomUUID().slice(0, 10)}`,
        accessKey,
        nsu: String(r.nsu || '0'),
        issuerName: String(r.issuerName || r.emitente_nome || 'Fornecedor'),
        issuerCnpjMasked: maskCnpj(String(r.issuerCnpj || r.emitente_cnpj || '')),
        number: String(r.number || r.numero || accessKey.slice(25, 34)),
        serie: String(r.serie || accessKey.slice(22, 25) || '001'),
        issuedAt: String(r.issuedAt || r.data_emissao || new Date().toISOString().slice(0, 10)).slice(0, 10),
        totalBrl: Number(r.totalBrl || r.valor_total || 0),
        manifestStatus: (String(r.manifestStatus || r.manifestacao || 'pendente') as InboundDfeDocument['manifestStatus']),
        xmlAvailable: Boolean(r.xmlAvailable ?? r.xml ?? r.xmlContent),
        xmlContent: typeof r.xml === 'string' ? r.xml : typeof r.xmlContent === 'string' ? r.xmlContent : undefined,
        importedToStock: false,
        provider: this.providerKey,
      };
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
        ? { tipo_evento: input.eventType, justificativa: input.justification }
        : { eventType: input.eventType, justification: input.justification };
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

  parseWebhookEvent(payload: Record<string, unknown>): FiscalWebhookNormalizedEvent {
    const data = (payload.data && typeof payload.data === 'object'
      ? (payload.data as Record<string, unknown>)
      : payload);
    const rawStatus = data.status ?? data.situacao ?? payload.status;
    return {
      eventId: String(
        payload.eventId ||
          payload.event_id ||
          payload.id ||
          `${this.providerKey}_${String(data.accessKey || data.chave_acesso || data.id || Date.now())}_${String(rawStatus || '')}`,
      ),
      provider: this.providerKey,
      storeId: typeof (payload.storeId ?? data.storeId) === 'string' ? String(payload.storeId ?? data.storeId) : undefined,
      externalId: typeof (data.id ?? data.externalId ?? data.nota_id) === 'string' ? String(data.id ?? data.externalId ?? data.nota_id) : undefined,
      externalRef: typeof (data.externalRef ?? data.referencia_externa) === 'string' ? String(data.externalRef ?? data.referencia_externa) : undefined,
      accessKey: typeof (data.accessKey ?? data.chave_acesso ?? data.chave) === 'string' ? String(data.accessKey ?? data.chave_acesso ?? data.chave) : undefined,
      status: rawStatus ? normalizeSefazStatusToDocStatus(String(rawStatus)) : undefined,
      protocol: typeof (data.protocol ?? data.protocolo) === 'string' ? String(data.protocol ?? data.protocolo) : undefined,
      sefazCode: data.cStat !== undefined ? String(data.cStat) : undefined,
      sefazMessage: typeof (data.xMotivo ?? data.message) === 'string' ? String(data.xMotivo ?? data.message) : undefined,
      xmlContent: typeof (data.xml ?? data.xmlContent) === 'string' ? String(data.xml ?? data.xmlContent) : undefined,
    };
  }
}

export class NotaasFiscalAdapter extends BaseHttpFiscalAdapter {
  readonly providerKey: FiscalProviderKey = 'notaas';
  readonly endpoints: FiscalEndpointMap = NOTAAS_ENDPOINTS;

  protected resolveBaseUrl(): string {
    if (this.config.environment === 'producao') {
      return (process.env.NOTAAS_BASE_URL || process.env.NOTAAS_API_BASE_URL || 'https://api.notaas.com.br').trim();
    }
    return (
      process.env.NOTAAS_HOMOLOG_URL ||
      process.env.NOTAAS_API_BASE_URL ||
      'https://homologacao.api.notaas.com.br'
    ).trim();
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
  updatedAtIso?: string;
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

  return {
    storeId,
    provider,
    environment,
    companyId: String(fiscalDoc.companyId || storeData.notaasCompanyId || ''),
    cnpjMasked: rawCnpj ? maskCnpj(rawCnpj) : '',
    hasCnpj: Boolean(rawCnpj.replace(/\D/g, '').length >= 14),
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
    isDemo,
    webhookUrl: `${origin.replace(/\/+$/, '')}/api/webhooks/fiscal/${provider}`,
    updatedAt: fiscalDoc.updatedAtIso,
  };
}

export class FiscalService {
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

    const secretPatch: Record<string, unknown> = {
      provider,
      cscId: input.cscId !== undefined ? input.cscId.trim() : ctx.fiscalDoc.cscId || '',
      cscTokenEncrypted: nextCscEncrypted,
      apiKeyEncrypted: nextApiKeyEncrypted,
      apiSecretEncrypted: nextApiSecretEncrypted,
      updatedByUid: input.actorUid,
    };
    await writePrivateSecrets(adminDb, input.storeId, 'fiscal', secretPatch);

    const fiscalSettingsUpdate: StoredFiscalSettingsDoc = {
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
      updatedAtIso: new Date().toISOString(),
    };

    const storePatch: Record<string, unknown> = {
      stateRegistration: fiscalSettingsUpdate.stateRegistration,
      taxRegime,
      nfceSerie: fiscalSettingsUpdate.nfceSerie,
      nfceNextNumber: fiscalSettingsUpdate.nfceNextNumber,
      nfeSerie: fiscalSettingsUpdate.nfeSerie,
      nfeNextNumber: fiscalSettingsUpdate.nfeNextNumber,
      updatedAt: FieldValue.serverTimestamp(),
    };
    const cleanIncomingCnpj = (input.cnpj || '').replace(/\D/g, '');
    if (cleanIncomingCnpj.length === 14) {
      storePatch.cnpj = cleanIncomingCnpj;
    }

    await Promise.all([
      adminDb.doc(`stores/${input.storeId}/settings/fiscal`).set(
        {
          ...fiscalSettingsUpdate,
          updatedByUid: input.actorUid,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      ),
      adminDb.doc(`stores/${input.storeId}`).set(storePatch, { merge: true }),
      adminDb.doc(`stores/${input.storeId}/settings/integrations`).set(
        {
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
        },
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
    const cnpj = String(ctx.storeData.cnpj || '').replace(/\D/g, '');
    if (!ctx.isDemo && cnpj.length !== 14) {
      const err = new Error('Informe um CNPJ válido (14 dígitos) antes de sincronizar a empresa no provedor fiscal.');
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }
    let cscToken = '';
    try {
      cscToken = ctx.secrets.cscTokenEncrypted ? decryptSecret(String(ctx.secrets.cscTokenEncrypted)) : '';
    } catch {
      cscToken = '';
    }
    const result = await ctx.adapter.syncCompany({
      cnpj: cnpj || '00000000000191',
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

    await Promise.all([
      adminDb.doc(`stores/${storeId}/settings/fiscal`).set(
        { companyId: result.companyId, updatedByUid: actorUid, updatedAt: FieldValue.serverTimestamp() },
        { merge: true },
      ),
      adminDb.doc(`stores/${storeId}`).set(
        { notaasCompanyId: result.companyId, updatedAt: FieldValue.serverTimestamp() },
        { merge: true },
      ),
    ]);

    logStructured('info', 'fiscal.company.synced', correlationId, {
      storeId,
      provider: ctx.provider,
      companyId: result.companyId,
    });
    return { ...result, provider: ctx.provider };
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
        {
          certificateInstalled: true,
          certificateSubject: meta.subject,
          certificateValidUntil: meta.validUntil,
          certificateThumbprint: meta.thumbprint,
          updatedByUid: input.actorUid,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      ),
      adminDb.doc(`stores/${input.storeId}`).set(
        {
          hasA1Certificate: true,
          a1CertSubject: meta.subject,
          a1CertExpiresAt: meta.validUntil,
          updatedAt: FieldValue.serverTimestamp(),
        },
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

  async emitDocument(input: {
    storeId: string;
    organizationId: string;
    model: '65' | '55';
    orderOrSaleId: string;
    clientTransactionId?: string;
    customerName: string;
    customerDocument?: string;
    customerStateRegistration?: string;
    paymentMethod: string;
    totalBrl: number;
    operationNature?: string;
    isReturn?: boolean;
    referenceAccessKey?: string;
    items: FiscalEmissionItem[];
    actorUid: string;
    correlationId: string;
  }): Promise<FiscalDocument> {
    await assertStoreEntitlement(input.storeId, 'fiscal', { checkQuota: true });
    const externalRef = (input.clientTransactionId || input.orderOrSaleId || `ref_${crypto.randomUUID()}`).trim();

    // Idempotência: retorna o documento já emitido para a mesma venda/referência externa
    const existingSnap = await adminDb
      .collection(`stores/${input.storeId}/fiscalDocuments`)
      .where('externalRef', '==', externalRef)
      .limit(1)
      .get();
    if (!existingSnap.empty) {
      const found = existingSnap.docs[0];
      return { id: found.id, ...(found.data() as Omit<FiscalDocument, 'id'>) };
    }

    const ctx = await this.loadStoreFiscalContext(input.storeId, input.correlationId);
    const serie = input.model === '65'
      ? ctx.fiscalDoc.nfceSerie || String(ctx.storeData.nfceSerie || '001')
      : ctx.fiscalDoc.nfeSerie || String(ctx.storeData.nfeSerie || '001');

    // Aloca numeração de forma transacional para evitar colisão em emissão concorrente
    const allocatedNumber = await adminDb.runTransaction(async (tx) => {
      const ref = adminDb.doc(`stores/${input.storeId}/settings/fiscal`);
      const snap = await tx.get(ref);
      const data = (snap.exists ? (snap.data() as StoredFiscalSettingsDoc) : {}) || {};
      const field = input.model === '65' ? 'nfceNextNumber' : 'nfeNextNumber';
      const fallback = input.model === '65'
        ? Number(ctx.storeData.nfceNextNumber || 1)
        : Number(ctx.storeData.nfeNextNumber || 1);
      const current = Math.max(1, Number(data[field] || fallback || 1));
      tx.set(ref, { [field]: current + 1, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      return current;
    });

    const result = await ctx.adapter.emitDocument({
      externalRef,
      model: input.model,
      serie,
      number: allocatedNumber,
      customerName: input.customerName || 'CONSUMIDOR FINAL',
      customerDocument: (input.customerDocument || '').trim(),
      customerStateRegistration: input.customerStateRegistration,
      paymentMethod: input.paymentMethod,
      totalBrl: Number(input.totalBrl || 0),
      operationNature: input.operationNature,
      isReturn: input.isReturn,
      referenceAccessKey: input.referenceAccessKey,
      items: input.items,
    });

    const docId = result.document.id;
    const savedDoc: FiscalDocument = {
      id: docId,
      organizationId: input.organizationId,
      storeId: input.storeId,
      model: input.model,
      serie,
      number: result.document.number,
      accessKey: result.document.accessKey,
      protocol: result.document.protocol,
      status: result.document.status,
      environment: result.document.environment,
      provider: ctx.provider,
      externalId: result.document.externalId,
      externalRef,
      orderOrSaleId: input.orderOrSaleId,
      customerName: input.customerName || 'CONSUMIDOR FINAL',
      customerDocument: input.customerDocument ? maskDocument(input.customerDocument) : '',
      totalBrl: Number(input.totalBrl || 0),
      xmlContent: result.document.xmlContent || '',
      danfeSummary: result.document.danfeSummary || '',
      sefazCode: result.document.sefazCode,
      sefazMessage: result.document.sefazMessage,
      friendlyError: result.document.friendlyError,
      cceHistory: [],
      issuedAt: result.document.issuedAt,
    };

    await adminDb.doc(`stores/${input.storeId}/fiscalDocuments/${docId}`).set({
      ...savedDoc,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    await adminDb.doc(`stores/${input.storeId}/auditLogs/aud_${crypto.randomUUID().slice(0, 12)}`).set({
      action: input.model === '65' ? 'fiscal.nfce.emit' : 'fiscal.nfe.emit',
      entityType: 'fiscalDocument',
      entityId: docId,
      summary: `${input.model === '65' ? 'NFC-e' : 'NF-e'} #${savedDoc.number} (${ctx.provider.toUpperCase()}) · ${savedDoc.status}`,
      actorUid: input.actorUid,
      actorEmail: '',
      actorRole: 'staff',
      createdAt: FieldValue.serverTimestamp(),
    });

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
            await matchSnap.docs[0].ref.set(
              {
                status: r.status,
                protocol: r.protocol || matchSnap.docs[0].data().protocol || '',
                accessKey: r.accessKey || matchSnap.docs[0].data().accessKey || '',
                sefazCode: r.sefazCode || '',
                sefazMessage: r.sefazMessage || '',
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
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
      const cleanKey = filters.chaveAcesso.replace(/\D/g, '');
      items = items.filter((d) => (d.accessKey || '').includes(cleanKey));
    }
    if (filters.recipientDoc) {
      const cleanDoc = filters.recipientDoc.replace(/\D/g, '');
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
    const byKey = await adminDb
      .collection(`stores/${storeId}/fiscalDocuments`)
      .where('accessKey', '==', idOrKey)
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
      const remote = await ctx.adapter.getDocumentStatus(current.externalId || current.accessKey || current.id);
      if (remote) {
        const patch: Partial<FiscalDocument> = {
          status: remote.status || current.status,
          protocol: remote.protocol || current.protocol,
          accessKey: remote.accessKey || current.accessKey,
          sefazCode: remote.sefazCode || current.sefazCode,
          sefazMessage: remote.sefazMessage || current.sefazMessage,
          friendlyError: remote.friendlyError,
          xmlContent: remote.xmlContent || current.xmlContent,
        };
        await found.ref.set({ ...patch, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        current = { ...current, ...patch };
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
      (err as Error & { statusCode?: number }).statusCode = 400;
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
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }
    const ctx = await this.loadStoreFiscalContext(input.storeId, input.correlationId);
    const res = await ctx.adapter.cancelDocument(found.doc.externalId || found.doc.accessKey || found.doc.id, reason);

    await found.ref.set(
      {
        status: 'canceled',
        cancellationReason: reason,
        cancellationProtocol: res.protocol,
        updatedAt: FieldValue.serverTimestamp(),
      },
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
    const history = Array.isArray(found.doc.cceHistory) ? [...found.doc.cceHistory] : [];
    const seq = history.length + 1;
    const ctx = await this.loadStoreFiscalContext(input.storeId, input.correlationId);
    const res = await ctx.adapter.sendCorrectionLetter(found.doc.externalId || found.doc.accessKey || found.doc.id, text, seq);
    history.push({ seq, text, protocol: res.protocol, createdAt: new Date().toISOString() });
    await found.ref.set({ cceHistory: history, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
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
    if (input.startNumber < 1 || input.endNumber < input.startNumber) {
      const err = new Error('Faixa numérica inválida para inutilização.');
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }
    const ctx = await this.loadStoreFiscalContext(input.storeId, input.correlationId);
    const res = await ctx.adapter.inutilizeRange({
      model: input.model,
      serie: input.serie,
      startNumber: input.startNumber,
      endNumber: input.endNumber,
      reason,
    });

    const docId = `inut_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await adminDb.doc(`stores/${input.storeId}/fiscalDocuments/${docId}`).set({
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
      issuedAt: new Date().toISOString(),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    return { docId, ...res };
  }

  async searchInboundDfe(storeId: string, lastNsu: string | undefined, correlationId: string) {
    await assertStoreEntitlement(storeId, 'fiscal');
    const ctx = await this.loadStoreFiscalContext(storeId, correlationId);
    const cnpj = String(ctx.storeData.cnpj || '00000000000191');
    const res = await ctx.adapter.searchInboundDfe({
      lastNsu: lastNsu || ctx.fiscalDoc.lastInboundNsu || '0',
      cnpj,
    });

    const batch = adminDb.batch();
    for (const doc of res.documents) {
      const docRef = adminDb.doc(`stores/${storeId}/fiscalInbound/${doc.id}`);
      batch.set(
        docRef,
        {
          ...doc,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    }
    batch.set(
      adminDb.doc(`stores/${storeId}/settings/fiscal`),
      { lastInboundNsu: res.lastNsu, updatedAt: FieldValue.serverTimestamp() },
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

    return {
      lastNsu: res.lastNsu,
      maxNsu: res.maxNsu,
      provider: ctx.provider,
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
    const res = await ctx.adapter.manifestInboundDfe({
      chave: input.chave,
      eventType: input.eventType,
      justification: input.justification,
    });

    const snap = await adminDb
      .collection(`stores/${input.storeId}/fiscalInbound`)
      .where('accessKey', '==', input.chave)
      .limit(1)
      .get();
    if (!snap.empty) {
      await snap.docs[0].ref.set(
        {
          manifestStatus: res.status,
          manifestProtocol: res.protocol,
          manifestedByUid: input.actorUid,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    }
    return res;
  }

  async handleWebhook(input: {
    provider: FiscalProviderKey;
    secretHeader: string | undefined;
    payload: Record<string, unknown>;
    correlationId: string;
  }): Promise<{ ok: boolean; duplicate?: boolean; updatedDocId?: string }> {
    const expectedSecret = (process.env.FISCAL_WEBHOOK_SECRET || '').trim();
    if (expectedSecret) {
      const provided = String(input.secretHeader || '').trim();
      const expectedBuf = Buffer.from(expectedSecret, 'utf8');
      const providedBuf = Buffer.from(provided, 'utf8');
      const valid =
        expectedBuf.length === providedBuf.length &&
        crypto.timingSafeEqual(expectedBuf, providedBuf);
      if (!valid) {
        const err = new Error('Assinatura/segredo de webhook fiscal inválido.');
        (err as Error & { statusCode?: number }).statusCode = 401;
        throw err;
      }
    }

    const adapter = createFiscalProvider(input.provider, {
      storeId: String(input.payload.storeId || 'webhook'),
      environment: 'producao',
      isDemo: false,
      correlationId: input.correlationId,
    });
    const event = adapter.parseWebhookEvent(input.payload);
    const eventDocRef = adminDb.doc(`fiscalWebhookEvents/${event.eventId.replace(/[^a-zA-Z0-9_-]/g, '_')}`);
    const already = await eventDocRef.get();
    if (already.exists) {
      return { ok: true, duplicate: true };
    }

    await eventDocRef.set({
      provider: input.provider,
      eventId: event.eventId,
      storeId: event.storeId || '',
      accessKey: event.accessKey || '',
      status: event.status || '',
      receivedAt: FieldValue.serverTimestamp(),
    });

    let updatedDocId: string | undefined;
    if (event.storeId && (event.externalId || event.accessKey || event.externalRef)) {
      const lookupKey = event.externalId || event.accessKey || event.externalRef || '';
      const found = await this.findDocumentRef(event.storeId, lookupKey);
      if (found) {
        updatedDocId = found.doc.id;
        await found.ref.set(
          {
            ...(event.status ? { status: event.status } : {}),
            ...(event.protocol ? { protocol: event.protocol } : {}),
            ...(event.accessKey ? { accessKey: event.accessKey } : {}),
            ...(event.sefazCode ? { sefazCode: event.sefazCode } : {}),
            ...(event.sefazMessage ? { sefazMessage: event.sefazMessage } : {}),
            ...(event.status === 'rejected'
              ? { friendlyError: mapSefazRejection(event.sefazCode, event.sefazMessage) }
              : {}),
            ...(event.xmlContent ? { xmlContent: event.xmlContent } : {}),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
        await adminDb.doc(`stores/${event.storeId}/auditLogs/whk_${crypto.randomUUID().slice(0, 12)}`).set({
          action: `fiscal.webhook.${input.provider}`,
          entityType: 'fiscalDocument',
          entityId: found.doc.id,
          summary: `Webhook ${input.provider.toUpperCase()} atualizou nota para ${event.status || 'evento'}`,
          actorUid: 'system_webhook',
          actorEmail: '',
          actorRole: 'system',
          createdAt: FieldValue.serverTimestamp(),
        });
      }
    }

    logStructured('info', 'fiscal.webhook.processed', input.correlationId, {
      provider: input.provider,
      eventId: event.eventId,
      updatedDocId: updatedDocId || 'none',
    });

    return { ok: true, updatedDocId };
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
