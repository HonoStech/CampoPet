/** Notificações no aparelho: pergunta ao navegador, inscreve e desfaz a inscrição. */
import { fetchPushStatusViaServer, removePushDeviceViaServer, savePushDeviceViaServer } from './apiClient.ts';

export type PushState =
  /** O navegador não tem notificações, ou o sistema não foi publicado com elas. */
  | 'unsupported'
  /** iPhone e iPad só notificam depois de adicionar o sistema à tela de início. */
  | 'needs-install'
  /** A pessoa bloqueou as notificações deste site no navegador. */
  | 'blocked'
  | 'off'
  | 'on';

async function findRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return null;
  // `ready` nunca responde quando não há service worker, como no ambiente de desenvolvimento.
  return (await navigator.serviceWorker.getRegistration()) ?? null;
}

function isAppleOutsideApp(): boolean {
  const isApple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.userAgent.includes('Macintosh') && navigator.maxTouchPoints > 1);
  return isApple && !window.matchMedia('(display-mode: standalone)').matches;
}

async function hash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

const toBase64Url = (key: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(key))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function usesKey(subscription: PushSubscription, publicKey: string): boolean {
  const key = subscription.options.applicationServerKey;
  return !key || toBase64Url(key) === publicKey;
}

export async function readPushState(storeId: string): Promise<PushState> {
  const registration = await findRegistration();
  if (!registration) return isAppleOutsideApp() ? 'needs-install' : 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription || Notification.permission !== 'granted') return 'off';
  const { publicKey, isActive } = await fetchPushStatusViaServer(storeId, await hash(subscription.endpoint));
  return isActive && usesKey(subscription, publicKey) ? 'on' : 'off';
}

/** Precisa ser chamada no toque de um botão: sem isso, o navegador não mostra a pergunta. */
export async function turnOnPush(storeId: string): Promise<PushState> {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return permission === 'denied' ? 'blocked' : 'off';
  const registration = await findRegistration();
  if (!registration) return 'unsupported';
  const { publicKey } = await fetchPushStatusViaServer(storeId, '');
  let subscription = await registration.pushManager.getSubscription();
  if (subscription && !usesKey(subscription, publicKey)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
  await savePushDeviceViaServer(storeId, subscription.toJSON());
  return 'on';
}

/** Só nesta loja: as outras unidades da mesma pessoa continuam avisando. */
export async function turnOffPush(storeId: string): Promise<void> {
  const subscription = await (await findRegistration())?.pushManager.getSubscription();
  if (subscription) await removePushDeviceViaServer(storeId, subscription.endpoint);
}

/** Ao sair da conta, o aparelho para de receber os avisos: quem entrar depois não os vê. */
export async function forgetPushDevice(): Promise<void> {
  const leave = findRegistration()
    .then((registration) => registration?.pushManager.getSubscription())
    .then((subscription) => subscription?.unsubscribe());
  await Promise.race([leave, new Promise((resolve) => setTimeout(resolve, 2_000))]).catch(() => undefined);
}
