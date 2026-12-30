/** Dados fiscais de uma loja: cadastro, município, certificado A1 e a ligação com os órgãos. */
import type { Firestore } from 'firebase-admin/firestore';
import { FieldValue } from 'firebase-admin/firestore';
import {
  crtForRegime,
  resolveStoreTaxRegime,
  resolveStoreUf,
} from '../src/lib/fiscalAutomation.ts';
import { normalizeCnpj } from '../src/lib/fiscalIdentifiers.ts';
import { activeTaxSetup } from '../src/lib/itemTaxes.ts';
import { maskCnpj } from '../src/lib/masking.ts';
import { can } from '../src/lib/permissions.ts';
import type {
  FiscalAutomationSettings,
  FiscalEnvironment,
  SanitizedFiscalConfigDTO,
  TaxRegime,
  TaxSetup,
  UserRole,
} from '../src/types/domain.ts';
import { FiscalError } from './fiscalErrors.ts';
import type { FiscalGateway } from './fiscalTypes.ts';
import { cityUfLabel, findMunicipio, inferMunicipio, type Municipio } from './municipios.ts';
import { decryptSecret, encryptSecret, hasPersistentEncryptionKey, readPrivateSecrets } from './secretVault.ts';
import { readA1Certificate, type A1Certificate } from './sefaz/certificate.ts';
import { DemoGateway } from './sefaz/demoGateway.ts';
import { missingIssuerFields, type FiscalIssuer } from './sefaz/nfeMapper.ts';
import { authorizationHosts, hasInutilization, SefazGateway } from './sefaz/sefazGateway.ts';

export interface StoredInutilizedRange {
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

export interface StoreFiscalAddress {
  logradouro?: string;
  numero?: string;
  complemento?: string;
  bairro?: string;
  cep?: string;
}

export interface InboundQueue {
  lastInboundNsu: string;
  inboundNextAllowedAtMs: number;
  /** Primeiro dia em que as notas recebidas passaram a ser capturadas; as anteriores não entram sozinhas no estoque. */
  inboundStartDate: string;
  /** Posição em que a SEFAZ bloqueou a última consulta. */
  inboundBlockedNsu: string;
  /** Trecho da fila que outro sistema consumiu e a loja ainda busca nota a nota. */
  inboundMissed: { from: string; to: string } | null;
}

/** Documento `stores/{id}/settings/fiscal`: só o servidor grava. */
export interface StoredFiscalSettings extends Partial<InboundQueue> {
  environment?: FiscalEnvironment;
  razaoSocial?: string;
  nomeFantasia?: string;
  stateRegistration?: string;
  municipalRegistration?: string;
  phone?: string;
  address?: StoreFiscalAddress;
  uf?: string;
  /** Código IBGE do município escolhido pelo lojista. */
  cityCode?: string;
  taxRegime?: TaxRegime;
  crt?: '1' | '3' | '4';
  simplesRates?: { ibs: number; cbs: number };
  nfceSerie?: string;
  nfceNextNumber?: number;
  nfeSerie?: string;
  nfeNextNumber?: number;
  /** Interrompe a emissão da loja sem mexer em mais nada. */
  emissionPaused?: boolean;
  automation?: FiscalAutomationSettings;
  /** De qual CNPJ e ambiente é a posição na fila de notas recebidas (os campos de InboundQueue). */
  inboundScope?: string;
  /** Filas dos outros CNPJs e ambientes por onde a loja passou. */
  inboundParked?: Record<string, Partial<InboundQueue>>;
  /** Busca em andamento: duas ao mesmo tempo contam como excesso para a SEFAZ. */
  inboundSearchingUntilMs?: number;
  /** Fila que fez a reserva da busca em andamento. */
  inboundSearchingScope?: string;
  /** Tabela de impostos confirmada pelo proprietário. */
  taxSetup?: TaxSetup;
  inutilizedRanges?: StoredInutilizedRange[];
  updatedAtIso?: string;
}

export interface FiscalContext {
  storeId: string;
  storeData: Record<string, unknown>;
  settings: StoredFiscalSettings;
  environment: FiscalEnvironment;
  isDemo: boolean;
  isSuspended: boolean;
  uf: string;
  city: Municipio | null;
  taxRegime: TaxRegime;
  issuer: FiscalIssuer;
  certificate: A1Certificate | null;
  /** O certificado está gravado, mas não abre com a chave atual do servidor. */
  certificateUnreadable: boolean;
  gateway: FiscalGateway;
}

export function normalizeFiscalEnvironment(env?: string | null): FiscalEnvironment {
  const clean = String(env || '').trim().toLowerCase();
  return clean === 'producao' || clean === 'production' ? 'producao' : 'homologacao';
}

const CERTIFICATE_DOC = 'fiscalCertificate';
/** A versão anterior guardava o próprio arquivo e a senha. */
const NO_LEGACY_PFX = { pfxEncrypted: FieldValue.delete(), pfxPasswordEncrypted: FieldValue.delete() };

/** O arquivo .pfx e a senha não são guardados: só a chave e os certificados, cifrados. */
function sealCertificate(cert: A1Certificate, actorUid: string) {
  const { validFrom, validUntil, privateKeyPem, certPem, chainPem, ...holder } = cert;
  return {
    bundleEncrypted: encryptSecret(JSON.stringify({ privateKeyPem, certPem, chainPem })),
    ...holder,
    validFrom: validFrom.toISOString(),
    validUntil: validUntil.toISOString(),
    updatedByUid: actorUid,
    updatedAt: FieldValue.serverTimestamp(),
  };
}

export async function saveCertificate(db: Firestore, storeId: string, cert: A1Certificate, actorUid: string): Promise<void> {
  if (!hasPersistentEncryptionKey()) {
    throw new FiscalError(
      503,
      'FISCAL_ENCRYPTION_KEY_MISSING',
      'O servidor está sem a chave APP_ENCRYPTION_KEY. Configure-a antes de guardar o certificado A1.',
    );
  }
  await db
    .batch()
    .set(db.doc(`stores/${storeId}/private_secrets/${CERTIFICATE_DOC}`), sealCertificate(cert, actorUid))
    .set(db.doc(`stores/${storeId}/private_secrets/fiscal`), NO_LEGACY_PFX, { merge: true })
    .commit();
}

export async function removeCertificate(db: Firestore, storeId: string): Promise<void> {
  await db
    .batch()
    .delete(db.doc(`stores/${storeId}/private_secrets/${CERTIFICATE_DOC}`))
    .set(db.doc(`stores/${storeId}/private_secrets/fiscal`), NO_LEGACY_PFX, { merge: true })
    .commit();
}

/** Converte o .pfx antigo só se ele ainda for o mesmo que foi lido: a remoção ou a troca feita no meio prevalece. */
function migrateCertificate(db: Firestore, storeId: string, cert: A1Certificate, pfxEncrypted: unknown): Promise<boolean> {
  const bundleRef = db.doc(`stores/${storeId}/private_secrets/${CERTIFICATE_DOC}`);
  const legacyRef = db.doc(`stores/${storeId}/private_secrets/fiscal`);
  return db.runTransaction(async (tx) => {
    const [legacy, oldest] = await tx.getAll(legacyRef, db.doc(`stores/${storeId}/secrets/fiscal`));
    const source = legacy.exists ? legacy : oldest;
    if (source.data()?.pfxEncrypted !== pfxEncrypted) return false;
    tx.set(bundleRef, sealCertificate(cert, 'system'));
    tx.set(legacyRef, NO_LEGACY_PFX, { merge: true });
    return true;
  });
}

function openLegacyPfx(legacy: Record<string, unknown>): A1Certificate | null {
  try {
    const pfx = Buffer.from(decryptSecret(String(legacy.pfxEncrypted || '')), 'base64');
    return readA1Certificate(pfx, decryptSecret(String(legacy.pfxPasswordEncrypted || '')));
  } catch {
    return null;
  }
}

function openBundle(stored: Record<string, unknown>): A1Certificate | null {
  const text = (field: string) => String(stored[field] || '');
  try {
    return {
      ...(JSON.parse(decryptSecret(text('bundleEncrypted'))) as Pick<A1Certificate, 'privateKeyPem' | 'certPem' | 'chainPem'>),
      holderName: text('holderName'),
      cnpj: text('cnpj'),
      issuerName: text('issuerName'),
      thumbprint: text('thumbprint'),
      validFrom: new Date(text('validFrom')),
      validUntil: new Date(text('validUntil')),
    };
  } catch {
    return null;
  }
}

/**
 * Lê o certificado; o .pfx guardado pela versão anterior é aberto uma vez e convertido. A conversão o apaga: se ele
 * está ao lado de um já convertido, a loja o enviou depois, quando a versão anterior voltou ao ar.
 */
async function loadCertificate(
  db: Firestore,
  storeId: string,
): Promise<{ certificate: A1Certificate | null; unreadable: boolean }> {
  const stored = await readPrivateSecrets(db, storeId, CERTIFICATE_DOC);
  const legacy = await readPrivateSecrets(db, storeId, 'fiscal', stored.bundleEncrypted ? undefined : 'fiscal');
  const newest = legacy.pfxEncrypted ? openLegacyPfx(legacy) : null;
  if (newest) {
    const isCurrent = !hasPersistentEncryptionKey() || (await migrateCertificate(db, storeId, newest, legacy.pfxEncrypted));
    return isCurrent ? { certificate: newest, unreadable: false } : loadCertificate(db, storeId);
  }
  const certificate = stored.bundleEncrypted ? openBundle(stored) : null;
  return { certificate, unreadable: !certificate && Boolean(stored.bundleEncrypted || legacy.pfxEncrypted) };
}

async function resolveCity(db: Firestore, storeId: string, settings: StoredFiscalSettings, storeData: Record<string, unknown>): Promise<Municipio | null> {
  if (settings.cityCode) return findMunicipio(settings.cityCode);
  const inferred = inferMunicipio(String(storeData.cityUf || ''));
  // Recibo e vitrine leem o cadastro da tela de Configurações: se ele diz outra cidade, quem decide é o lojista.
  const shown = String((await db.doc(`stores/${storeId}/settings/main`).get()).data()?.cityUf || '');
  const shownCity = inferMunicipio(shown) || (inferred && inferMunicipio(`${shown} / ${inferred.uf}`));
  if (shown && shownCity?.code !== inferred?.code) return null;
  // Estado já configurado diferente do texto: quem decide é o lojista.
  return inferred && (!settings.uf || settings.uf.toUpperCase() === inferred.uf) ? inferred : null;
}

/** `sentIn`: ambiente de uma nota já enviada, que se conclui onde saiu mesmo que a loja tenha trocado de ambiente depois. */
export async function loadFiscalContext(db: Firestore, storeId: string, sentIn?: FiscalEnvironment): Promise<FiscalContext> {
  const [storeSnap, settingsSnap, { certificate, unreadable }] = await Promise.all([
    db.doc(`stores/${storeId}`).get(),
    db.doc(`stores/${storeId}/settings/fiscal`).get(),
    loadCertificate(db, storeId),
  ]);
  if (!storeSnap.exists) throw new FiscalError(404, 'STORE_NOT_FOUND', 'Loja não encontrada.');
  const storeData = (storeSnap.data() || {}) as Record<string, unknown>;
  const settings = (settingsSnap.data() || {}) as StoredFiscalSettings;
  const environment = sentIn || normalizeFiscalEnvironment(settings.environment);
  const isDemo = storeData.isDemo === true && storeId === 'demo_campopet';
  const taxRegime = resolveStoreTaxRegime(settings, storeData);
  const city = await resolveCity(db, storeId, settings, storeData);
  const uf = city?.uf || resolveStoreUf(settings, storeData);
  const address = settings.address || {};
  const issuer: FiscalIssuer = {
    cnpj: normalizeCnpj(String(storeData.cnpj || '')),
    razaoSocial: settings.razaoSocial || String(storeData.name || ''),
    nomeFantasia: settings.nomeFantasia || String(storeData.name || ''),
    stateRegistration: settings.stateRegistration || String(storeData.stateRegistration || ''),
    crt: crtForRegime(taxRegime),
    address: {
      logradouro: address.logradouro || '',
      numero: address.numero || '',
      complemento: address.complemento || '',
      bairro: address.bairro || '',
      cep: address.cep || '',
      codigoMunicipio: city?.code || '',
      cidade: city?.name || '',
      uf,
      telefone: settings.phone || '',
    },
  };
  return {
    storeId,
    storeData,
    settings,
    environment,
    isDemo,
    isSuspended: storeData.status === 'suspended',
    uf,
    city,
    taxRegime,
    issuer,
    certificate,
    certificateUnreadable: unreadable,
    gateway: isDemo ? new DemoGateway(issuer) : new SefazGateway({ issuer, environment, certificate }),
  };
}

/** A tabela de impostos que vale para a loja como ela está hoje. */
export const storeTaxSetup = (ctx: FiscalContext) =>
  activeTaxSetup(ctx.settings.taxSetup, { cnpj: ctx.issuer.cnpj, uf: ctx.uf, regime: ctx.taxRegime });

function certificateStatus(ctx: FiscalContext): SanitizedFiscalConfigDTO['certificate']['status'] {
  if (ctx.certificateUnreadable) return 'unreadable';
  if (!ctx.certificate) return 'missing';
  const daysLeft = (ctx.certificate.validUntil.getTime() - Date.now()) / 86_400_000;
  if (daysLeft < 0) return 'expired';
  return daysLeft <= 30 ? 'expiring_soon' : 'valid';
}

/** O aceite vale para a empresa, o município e o ambiente em que foi dado. */
export function automationSuspension(ctx: FiscalContext, consent: { scope?: string } | undefined): string {
  if (!consent?.scope || consent.scope === automationScope(ctx)) return '';
  return 'O CNPJ, o município ou o ambiente mudou depois do aceite. Leia e aceite de novo para continuar.';
}

export function automationScope(ctx: FiscalContext): string {
  return [ctx.issuer.cnpj, ctx.uf, ctx.city?.code || '', ctx.environment].join('|');
}

export function isIssueAutomatic(ctx: FiscalContext): boolean {
  const issue = ctx.settings.automation?.issue;
  return Boolean(issue?.enabled) && !automationSuspension(ctx, issue);
}

export function isInboundAutomatic(ctx: FiscalContext): boolean {
  const inbound = ctx.settings.automation?.inbound;
  return Boolean(inbound?.enabled) && !automationSuspension(ctx, inbound);
}

export function toFiscalConfigDTO(ctx: FiscalContext): SanitizedFiscalConfigDTO {
  const taxTable = storeTaxSetup(ctx);
  const { settings, storeData, certificate, issuer, city } = ctx;
  const { issue, inbound } = settings.automation || {};
  return {
    storeId: ctx.storeId,
    environment: ctx.environment,
    cnpjMasked: issuer.cnpj ? maskCnpj(issuer.cnpj) : '',
    hasCnpj: issuer.cnpj.length === 14,
    razaoSocial: issuer.razaoSocial,
    nomeFantasia: issuer.nomeFantasia,
    stateRegistration: issuer.stateRegistration,
    municipalRegistration: settings.municipalRegistration || '',
    phone: settings.phone || '',
    address: {
      logradouro: issuer.address.logradouro,
      numero: issuer.address.numero,
      complemento: issuer.address.complemento || '',
      bairro: issuer.address.bairro,
      cep: issuer.address.cep,
    },
    uf: ctx.uf,
    cityCode: city?.code || '',
    cityName: city?.name || '',
    cityUf: city ? cityUfLabel(city) : '',
    taxRegime: ctx.taxRegime,
    crt: issuer.crt,
    simplesRates: settings.simplesRates,
    nfceSerie: String(settings.nfceSerie || storeData.nfceSerie || '001'),
    nfceNextNumber: Number(settings.nfceNextNumber || storeData.nfceNextNumber || 1),
    nfeSerie: String(settings.nfeSerie || storeData.nfeSerie || '001'),
    nfeNextNumber: Number(settings.nfeNextNumber || storeData.nfeNextNumber || 1),
    certificate: {
      installed: Boolean(certificate),
      subject: certificate?.holderName || '',
      cnpjMasked: certificate?.cnpj ? maskCnpj(certificate.cnpj) : '',
      validUntil: certificate?.validUntil.toISOString() || '',
      thumbprint: certificate?.thumbprint || '',
      status: certificateStatus(ctx),
    },
    missingFields: ctx.isDemo ? [] : missingIssuerFields(issuer),
    sefazHosts: ctx.city ? authorizationHosts(ctx.uf, ctx.environment) : null,
    supportsInutilization: hasInutilization(ctx.uf),
    emissionPaused: settings.emissionPaused === true,
    automation: {
      issue: {
        enabled: isIssueAutomatic(ctx),
        suspendedReason: issue?.enabled ? automationSuspension(ctx, issue) : '',
        triggers: issue?.triggers || { counter: true, delivery: true, pickup: true },
        acceptedByName: issue?.acceptedByName || '',
        acceptedAt: issue?.acceptedAt || '',
      },
      inbound: {
        enabled: isInboundAutomatic(ctx),
        suspendedReason: inbound?.enabled ? automationSuspension(ctx, inbound) : '',
        acceptedByName: inbound?.acceptedByName || '',
        acceptedAt: inbound?.acceptedAt || '',
      },
    },
    taxSetup: taxTable.setup,
    taxSetupProblem: taxTable.problem,
    isDemo: ctx.isDemo,
    updatedAt: settings.updatedAtIso,
  };
}

/** Caixa e estoquista precisam saber se a nota sai, e não os dados da empresa, do certificado nem quem assinou os termos. */
export function fiscalConfigForRole(config: SanitizedFiscalConfigDTO, role: UserRole): SanitizedFiscalConfigDTO {
  if (can(role, 'manageNotes')) return config;
  const { issue, inbound } = config.automation;
  return {
    ...config,
    stateRegistration: '',
    municipalRegistration: '',
    phone: '',
    address: { logradouro: '', numero: '', complemento: '', bairro: '', cep: '' },
    simplesRates: undefined,
    certificate: { ...config.certificate, subject: '', cnpjMasked: '', thumbprint: '' },
    automation: { issue: { ...issue, acceptedByName: '' }, inbound: { ...inbound, acceptedByName: '' } },
    taxSetup: null,
  };
}
