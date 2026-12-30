/**
 * Cofre de segredos AES-256-GCM do servidor CampoPet.
 * Armazena credenciais fiscais, certificados A1 (.pfx) e chaves de gateways/bancos
 * exclusivamente em `stores/{storeId}/private_secrets/{docId}` (bloqueado para clientes via firestore.rules).
 */
import crypto from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { FieldValue } from 'firebase-admin/firestore';
import { isMaskedValue, maskApiKey } from '../src/lib/masking.ts';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

const toKey = (raw: string) => crypto.createHash('sha256').update(raw, 'utf8').digest();

/** A chave que valia antes da última troca. Só abre o que ainda não foi cifrado de novo; nunca cifra. */
function previousKey(): Buffer | null {
  const raw = (process.env.APP_ENCRYPTION_KEY_PREVIOUS || '').trim();
  return raw ? toKey(raw) : null;
}

let ephemeralDevKey: Buffer | null = null;

function resolveEncryptionKey(): Buffer {
  const raw = (process.env.APP_ENCRYPTION_KEY || process.env.FISCAL_CERT_ENCRYPTION_KEY || '').trim();
  if (raw) {
    return toKey(raw);
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'APP_ENCRYPTION_KEY obrigatoria em producao para criptografar ou descriptografar segredos da loja.',
    );
  }
  if (!ephemeralDevKey) {
    ephemeralDevKey = crypto.randomBytes(32);
  }
  return ephemeralDevKey;
}

/** Sem chave fixa, o que for cifrado agora não abre depois que o servidor reiniciar. */
export function hasPersistentEncryptionKey(): boolean {
  return Boolean((process.env.APP_ENCRYPTION_KEY || process.env.FISCAL_CERT_ENCRYPTION_KEY || '').trim());
}

export function encryptSecret(plaintext: string): string {
  const clean = String(plaintext ?? '');
  if (!clean) return '';
  const key = resolveEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64');
}

function openWith(key: Buffer, raw: Buffer): string {
  const iv = raw.subarray(0, IV_LENGTH);
  const tag = raw.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
  const encrypted = raw.subarray(IV_LENGTH + AUTH_TAG_LENGTH);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

export function decryptSecret(ciphertext: string): string {
  const clean = String(ciphertext ?? '').trim();
  if (!clean) return '';
  const raw = Buffer.from(clean, 'base64');
  if (raw.length <= IV_LENGTH + AUTH_TAG_LENGTH) return '';
  // Fora do `try`: sem a chave atual, a antiga não pode manter o servidor de pé como se estivesse tudo certo.
  const currentKey = resolveEncryptionKey();
  try {
    return openWith(currentKey, raw);
  } catch (err) {
    const older = previousKey();
    if (!older) throw err;
    try {
      return openWith(older, raw);
    } catch {
      throw err;
    }
  }
}

/** O mesmo segredo cifrado com a chave atual, ou nulo quando ele não foi cifrado com a chave anterior. */
export function reencryptFromPreviousKey(ciphertext: string): string | null {
  const older = previousKey();
  const raw = Buffer.from(ciphertext.trim(), 'base64');
  if (!older || raw.length <= IV_LENGTH + AUTH_TAG_LENGTH) return null;
  let plaintext: string;
  try {
    plaintext = openWith(older, raw);
  } catch {
    return null;
  }
  return encryptSecret(plaintext);
}

/**
 * Preserva o segredo criptografado existente quando o frontend envia valor vazio ou mascarado
 * (ex: "••••••••1234", "***"). Caso contrário, criptografa o novo valor informado.
 */
export function preserveSecretIfMasked(
  incomingValue: unknown,
  existingEncryptedValue?: string | null,
): string {
  if (incomingValue === undefined || incomingValue === null) {
    return existingEncryptedValue || '';
  }
  const str = String(incomingValue).trim();
  if (!str || isMaskedValue(str)) {
    return existingEncryptedValue || '';
  }
  return encryptSecret(str);
}

export function maskSecretTail(plaintext: string | null | undefined, visibleTail = 4): string {
  return maskApiKey(plaintext, visibleTail);
}

export async function readPrivateSecrets(
  db: Firestore,
  storeId: string,
  docId: string,
  legacySecretsDocId?: string,
): Promise<Record<string, unknown>> {
  const privateSnap = await db.doc(`stores/${storeId}/private_secrets/${docId}`).get();
  if (privateSnap.exists) {
    return (privateSnap.data() as Record<string, unknown>) || {};
  }
  if (legacySecretsDocId) {
    const legacySnap = await db.doc(`stores/${storeId}/secrets/${legacySecretsDocId}`).get();
    if (legacySnap.exists) {
      return (legacySnap.data() as Record<string, unknown>) || {};
    }
  }
  return {};
}

export async function writePrivateSecrets(
  db: Firestore,
  storeId: string,
  docId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await db.doc(`stores/${storeId}/private_secrets/${docId}`).set(
    {
      ...payload,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true },
  );
}

export async function deletePrivateSecrets(
  db: Firestore,
  storeId: string,
  docId: string,
  legacySecretsDocId?: string,
): Promise<void> {
  await db.doc(`stores/${storeId}/private_secrets/${docId}`).delete().catch(() => undefined);
  if (legacySecretsDocId) {
    await db.doc(`stores/${storeId}/secrets/${legacySecretsDocId}`).delete().catch(() => undefined);
  }
}
