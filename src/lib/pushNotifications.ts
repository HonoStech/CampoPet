/** Notificações no aparelho: pergunta ao navegador, inscreve e desfaz a inscrição. */
import { fetchPushStatusViaServer, forgetPushDeviceViaServer, removePushDeviceViaServer, savePushDeviceViaServer } from './apiClient.ts';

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

/** Marca que a conta saiu deste aparelho. Fica no Cache, que o service worker também lê; os nomes se repetem em public/push-sw.js. */
const SIGNED_OUT = { cache: 'campopet-push', url: '/push-signed-out' };
const markSignedOut = async () => (await caches.open(SIGNED_OUT.cache)).put(SIGNED_OUT.url, new Response('1'));
const isSignedOut = async () => Boolean(await caches.match(SIGNED_OUT.url, { cacheName: SIGNED_OUT.cache }));

export async function readPushState(storeId: string): Promise<PushState> {
  const registration = await findRegistration();
  if (!registration) return isAppleOutsideApp() ? 'needs-install' : 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription || Notification.permission !== 'granted' || (await isSignedOut())) return 'off';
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
  // Inscrição que sobrou de uma saída sem internet pode ainda receber os avisos da conta anterior: começa outra.
  if (subscription && (!usesKey(subscription, publicKey) || (await isSignedOut()))) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
  await savePushDeviceViaServer(storeId, subscription.toJSON());
  await caches.delete(SIGNED_OUT.cache);
  return 'on';
}

/** Só nesta loja: as outras unidades da mesma pessoa continuam avisando. */
export async function turnOffPush(storeId: string): Promise<void> {
  const subscription = await (await findRegistration())?.pushManager.getSubscription();
  if (subscription) await removePushDeviceViaServer(storeId, subscription.endpoint);
}

/**
 * Ao sair da conta, o aparelho para de receber os avisos e os que estão na tela somem: quem entrar depois não os vê.
 * Cada passo vale sozinho e nenhum espera o outro: sem internet, ou se o navegador não disser qual é a inscrição, a
 * marca da saída já basta para o aviso que chegar depois não mostrar nada da loja.
 */
export async function forgetPushDevice(): Promise<void> {
  const leave = async () => {
    const registration = await findRegistration();
    if (!registration) return;
    const closeShown = async () => (await registration.getNotifications()).forEach((notification) => notification.close());
    const unsubscribe = async () => {
      const subscription = await registration.pushManager.getSubscription();
      if (subscription) await Promise.allSettled([forgetPushDeviceViaServer(subscription.endpoint), subscription.unsubscribe()]);
    };
    await Promise.allSettled([markSignedOut(), closeShown(), unsubscribe()]);
  };
  await Promise.race([leave(), new Promise((resolve) => setTimeout(resolve, 3_000))]).catch(() => undefined);
}
