/* Notificações do CampoPet. Este arquivo é carregado pelo service worker gerado na publicação. */

/** A conta saiu deste aparelho, mas o servidor ainda não sabe. Nomes iguais aos de src/lib/pushNotifications.ts. */
const isSignedOut = () => caches.match('/push-signed-out', { cacheName: 'campopet-push' }).then(Boolean, () => false);

/** O navegador exige mostrar algo a cada aviso recebido; nada da loja aparece. */
async function leaveQuietly() {
  const departing = await self.registration.pushManager.getSubscription();
  await self.registration.showNotification('CampoPet', {
    body: 'As notificações deste aparelho foram desligadas porque a conta saiu.',
    tag: 'campopet:signed-out',
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    lang: 'pt-BR',
  });
  // Quem entrou depois pode ter ativado as notificações enquanto o aviso aparecia.
  if (departing && (await isSignedOut())) await departing.unsubscribe();
}

async function notify(event) {
  if (await isSignedOut()) return leaveQuietly();
  let message = {};
  try {
    message = event.data ? event.data.json() : {};
  } catch {
    // Conteúdo ilegível: o navegador exige mostrar algo mesmo assim.
  }
  const storeId = String(message.storeId || '');
  const show = self.registration.showNotification(message.title || 'CampoPet', {
    body: message.body || 'Há novidades nas notas da sua loja.',
    tag: `${message.tag || 'campopet'}:${storeId}`,
    renotify: true,
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    lang: 'pt-BR',
    data: { storeId },
  });
  // Telas abertas atualizam a janela de aviso na hora.
  const refresh = self.clients
    .matchAll({ type: 'window', includeUncontrolled: true })
    .then((windows) => windows.forEach((w) => w.postMessage({ type: 'campopet:inbound', storeId, open: false })));
  await Promise.all([show, refresh]);
}

self.addEventListener('push', (event) => event.waitUntil(notify(event)));

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const storeId = (event.notification.data && event.notification.data.storeId) || '';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      // A vitrine pública também é deste endereço, mas não mostra notas da loja.
      const panel = windows.find((w) => {
        const url = new URL(w.url);
        return url.pathname === '/' && !url.searchParams.has('loja') && !url.searchParams.has('store');
      });
      if (!panel) return self.clients.openWindow(`/?notas=${encodeURIComponent(storeId)}`);
      panel.postMessage({ type: 'campopet:inbound', storeId, open: true });
      return panel.focus();
    }),
  );
});
