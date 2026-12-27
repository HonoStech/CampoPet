import assert from 'node:assert/strict';
import test from 'node:test';
import { forgetPushDevice } from '../pushNotifications.ts';

/** Navegador de mentira: só o que a saída da conta usa. */
function openBrowser(getSubscription: () => Promise<unknown>) {
  const marks: string[] = [];
  let closed = 0;
  const registration = {
    pushManager: { getSubscription },
    getNotifications: async () => [{ close: () => (closed += 1) }],
  };
  const define = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true });
  define('navigator', { serviceWorker: { getRegistration: async () => registration }, userAgent: '' });
  define('window', { PushManager: {}, Notification: {} });
  define('caches', { open: async (cache: string) => ({ put: async (url: string) => marks.push(`${cache}${url}`) }) });
  return { marks, closed: () => closed };
}

test('sair da conta deixa a marca mesmo quando o navegador não diz qual é a inscrição', async (t) => {
  const names = ['navigator', 'window', 'caches'] as const;
  const originals = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  t.after(() => names.forEach((name, i) => {
    Reflect.deleteProperty(globalThis, name);
    if (originals[i]) Object.defineProperty(globalThis, name, originals[i]);
  }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lookups = {
    recusada: () => Promise.reject(new Error('push service indisponível')),
    'sem resposta': () => new Promise(() => undefined),
    'sem inscrição': () => Promise.resolve(null),
  };
  for (const [name, lookup] of Object.entries(lookups)) {
    const browser = openBrowser(lookup);
    const leaving = forgetPushDevice();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    t.mock.timers.tick(3_000);
    await leaving;
    // O service worker lê a marca com este nome (public/push-sw.js).
    assert.deepEqual([browser.marks, browser.closed()], [['campopet-push/push-signed-out'], 1], name);
  }
});
