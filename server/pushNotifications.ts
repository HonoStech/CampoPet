/**
 * Notificações no aparelho (Web Push). O conteúdo viaja cifrado até o navegador e as chaves do servidor nascem
 * sozinhas no primeiro uso: não há serviço para contratar nem variável para configurar.
 */
import { ROLES_WITH } from '../src/lib/permissions.ts';
import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import type { StoreTenant, UserProfile, UserRole } from '../src/types/domain.ts';
import { adminDb } from './firebaseAdmin.ts';
import { FiscalError } from './fiscalErrors.ts';
import { logStructured } from './logger.ts';
import { decryptSecret, encryptSecret } from './secretVault.ts';

/** Quem compra e recebe mercadoria; o caixa não vê as notas de compra. */
export const INBOUND_ROLES = ROLES_WITH.receiveNotes;
const MAX_DEVICES_PER_USER = 10;
const TTL_SECONDS = 24 * 60 * 60;
const DEVICES_PER_PAGE = 100;
/** Serviços dos navegadores. O endereço vem do aparelho: fora desta lista, o servidor não envia nada. */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];

export interface PushMessage {
  title: string;
  body: string;
  /** Avisos com o mesmo assunto se substituem, em vez de empilhar. */
  tag: string;
}

interface StoredDevice {
  uid: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAtMs: number;
}

interface PushKeys {
  publicKey: string;
  privateKey: string;
}

const KEYS_PATH = 'platformPrivate/webPush';
const devices = (storeId: string) => adminDb.collection(`stores/${storeId}/pushDevices`);
export const deviceId = (endpoint: string) => crypto.createHash('sha256').update(endpoint).digest('hex');

async function loadKeys(): Promise<PushKeys> {
  const ref = adminDb.doc(KEYS_PATH);
  const read = (data: FirebaseFirestore.DocumentData | undefined): PushKeys | null => {
    try {
      const privateKey = decryptSecret(String(data?.privateKeyEncrypted || ''));
      return privateKey ? { publicKey: String(data?.publicKey), privateKey } : null;
    } catch {
      // A chave do cofre mudou: as notificações recomeçam com chaves novas e cada aparelho se inscreve de novo.
      return null;
    }
  };
  return read((await ref.get()).data()) ?? adminDb.runTransaction(async (tx) => {
    const existing = read((await tx.get(ref)).data());
    if (existing) return existing;
    const keys = generateVAPIDKeys();
    tx.set(ref, { publicKey: keys.publicKey, privateKeyEncrypted: encryptSecret(keys.privateKey), createdAt: FieldValue.serverTimestamp() });
    return keys;
  });
}

export async function getPushStatus(storeId: string, uid: string, id: string): Promise<{ publicKey: string; isActive: boolean }> {
  const [keys, device] = await Promise.all([loadKeys(), /^[0-9a-f]{64}$/.test(id) ? devices(storeId).doc(id).get() : null]);
  return { publicKey: keys.publicKey, isActive: device?.data()?.uid === uid };
}

function readSubscription(raw: unknown): Pick<StoredDevice, 'endpoint' | 'p256dh' | 'auth'> {
  const value = (raw || {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  const endpoint = String(value.endpoint || '');
  const p256dh = String(value.keys?.p256dh || '');
  const auth = String(value.keys?.auth || '');
  const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
  const isKnownService = url?.protocol === 'https:' && !url.port && !url.username && !url.password && PUSH_HOSTS.some((host) => host.test(url.hostname));
  if (!isKnownService || endpoint.length > 1000 || Buffer.from(p256dh, 'base64url').length !== 65 || Buffer.from(auth, 'base64url').length !== 16) {
    throw new FiscalError(400, 'PUSH_DEVICE_INVALID', 'Este navegador não enviou uma inscrição válida para notificações.');
  }
  return { endpoint, p256dh, auth };
}

export async function savePushDevice(storeId: string, uid: string, raw: unknown): Promise<void> {
  const subscription = readSubscription(raw);
  const mine = (await devices(storeId).where('uid', '==', uid).get()).docs
    .filter((d) => d.id !== deviceId(subscription.endpoint))
    .sort((a, b) => Number(a.data().createdAtMs) - Number(b.data().createdAtMs));
  await Promise.all(mine.slice(0, Math.max(0, mine.length - MAX_DEVICES_PER_USER + 1)).map((d) => deleteDeviceOf(d.ref, uid)));
  const device: StoredDevice = { uid, ...subscription, createdAtMs: Date.now() };
  await devices(storeId).doc(deviceId(subscription.endpoint)).set(device);
}

export async function removePushDevice(storeId: string, uid: string, endpoint: string): Promise<void> {
  await deleteDeviceOf(devices(storeId).doc(deviceId(endpoint)), uid);
}

/** Só apaga se o aparelho ainda for da mesma pessoa: outra pode tê-lo ativado neste meio-tempo. */
function deleteDeviceOf(ref: FirebaseFirestore.DocumentReference, uid: string): Promise<void> {
  return adminDb.runTransaction(async (tx) => {
    if ((await tx.get(ref)).data()?.uid === uid) tx.delete(ref);
  });
}

/** Ao sair da conta. Cobre todas as lojas da pessoa, mesmo que o plano ou o cargo tenham mudado depois da inscrição. */
export async function forgetPushDevice(uid: string, endpoint: string): Promise<void> {
  const profile = (await adminDb.doc(`users/${uid}`).get()).data() as Partial<UserProfile> | undefined;
  const organizationId = await organizationOf(profile);
  const siblings = organizationId
    ? (await adminDb.collection('stores').where('organizationId', '==', organizationId).get()).docs.map((d) => d.id)
    : [];
  const storeIds = new Set([...(profile?.storeId ? [profile.storeId] : []), ...siblings]);
  await Promise.all([...storeIds].map((storeId) => removePushDevice(storeId, uid, endpoint)));
}

/** Empresa da loja em que a pessoa trabalha. A do cadastro dela não serve: o navegador é quem grava o cadastro. */
async function organizationOf(profile: Partial<UserProfile> | null | undefined): Promise<string | undefined> {
  if (!profile?.storeId) return undefined;
  return ((await adminDb.doc(`stores/${profile.storeId}`).get()).data() as Partial<StoreTenant> | undefined)?.organizationId;
}

/**
 * Papel de uma pessoa da equipe na loja, ou nulo para quem saiu, foi desativado ou é de outra empresa.
 * O convite vale para uma loja; só o administrador entra também nas outras lojas da mesma empresa.
 */
export async function staffRole(profile: Partial<UserProfile> | null, store: StoreTenant): Promise<UserRole | null> {
  if (!profile || profile.active !== true) return null;
  if (profile.storeId === store.id) return (profile.role as UserRole) || 'customer';
  if (profile.role !== 'admin' || !store.organizationId) return null;
  return (await organizationOf(profile)) === store.organizationId ? 'admin' : null;
}

/** Envia aos aparelhos de quem ainda tem acesso à loja. Com `onlyUid`, só aos dessa pessoa. */
export async function sendStorePush(
  storeId: string,
  message: PushMessage,
  correlationId: string,
  onlyUid?: string,
): Promise<{ sent: number; failed: number }> {
  const ordered = (onlyUid ? devices(storeId).where('uid', '==', onlyUid) : devices(storeId)).orderBy('__name__').limit(DEVICES_PER_PAGE);
  let snap = await ordered.get();
  if (snap.empty) return { sent: 0, failed: 0 };
  const store = { ...(await adminDb.doc(`stores/${storeId}`).get()).data(), id: storeId } as StoreTenant;
  if (store.status === 'suspended') return { sent: 0, failed: 0 };
  const access = new Map<string, Promise<boolean>>();
  const hasAccess = (uid: string) => {
    const known = access.get(uid);
    if (known) return known;
    const checking = adminDb.doc(`users/${uid}`).get()
      .then((profile) => staffRole((profile.data() as UserProfile | undefined) || null, store))
      .then((role) => (INBOUND_ROLES as readonly string[]).includes(role || ''));
    access.set(uid, checking);
    return checking;
  };
  const { publicKey, privateKey } = await loadKeys();
  // O serviço do navegador exige um contato de quem envia; o endereço do sistema basta.
  const subject = /^https:\/\//.test(process.env.APP_URL || '') ? String(process.env.APP_URL) : 'https://campopet.invalid';
  const payload = JSON.stringify({ ...message, storeId });

  const deliver = async (doc: FirebaseFirestore.QueryDocumentSnapshot): Promise<boolean> => {
    const device = doc.data() as StoredDevice;
    try {
      if (!(await hasAccess(device.uid))) {
        await deleteDeviceOf(doc.ref, device.uid);
        return false;
      }
      const request = generateRequestDetails(
        { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
        payload,
        { TTL: TTL_SECONDS, urgency: 'high', vapidDetails: { subject, publicKey, privateKey } },
      );
      const { 'Content-Length': _length, ...headers } = request.headers as Record<string, string>;
      const res = await fetch(request.endpoint, {
        method: 'POST',
        headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, String(v)])),
        body: new Uint8Array(request.body),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      // Inscrição desfeita no aparelho. Se ele se inscreveu de novo enquanto o serviço respondia, a nova fica.
      if (res.status === 404 || res.status === 410) {
        await adminDb.runTransaction(async (tx) => {
          const current = (await tx.get(doc.ref)).data() as StoredDevice | undefined;
          if (current && current.p256dh === device.p256dh && current.auth === device.auth && current.createdAtMs === device.createdAtMs) tx.delete(doc.ref);
        });
      }
      if (!res.ok) logStructured('warn', 'push.refused', correlationId, { storeId, status: res.status });
      return res.ok;
    } catch (err) {
      logStructured('warn', 'push.failed', correlationId, { storeId, message: err instanceof Error ? err.message : 'erro' });
      return false;
    }
  };

  const result = { sent: 0, failed: 0 };
  // Uma página por vez: todos os aparelhos recebem, sem abrir centenas de conexões juntas.
  for (;;) {
    for (const isSent of await Promise.all(snap.docs.map(deliver))) result[isSent ? 'sent' : 'failed'] += 1;
    if (snap.size < DEVICES_PER_PAGE) return result;
    snap = await ordered.startAfter(snap.docs[snap.size - 1]).get();
  }
}
