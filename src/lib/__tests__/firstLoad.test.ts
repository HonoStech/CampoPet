import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import express from 'express';
import { createElement, Suspense } from 'react';
import { renderToString } from 'react-dom/server';
import { buildFirstPages } from '../../../scripts/firstPages.ts';
import { sendPage, servePublicPages } from '../../../server/publicPages.ts';
import { fetchPublicStoreCatalog, startPublicStoreCatalog } from '../apiClient.ts';
import { separateScreen } from '../screen.ts';
import { askToClearCopy, isCopyToClear, readSession, rememberSession, takeClearCopyMark } from '../session.ts';

test('LOJ-03: o link da loja pede o catálogo cedo, a tela aproveita a resposta uma vez e uma falha não prende a loja', async (t) => {
  const asked: string[] = [];
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
    asked.push(url);
    assert.equal(options?.headers, undefined, 'com cabeçalho próprio, o navegador baixaria o catálogo duas vezes');
    const id = url.split('/')[4];
    return Response.json({ store: { id, name: id }, message: 'Loja fora do ar.' }, { status });
  });

  startPublicStoreCatalog('loja-a');
  assert.equal((await fetchPublicStoreCatalog('loja-a')).store.id, 'loja-a');
  assert.equal(asked.length, 1, 'a tela usa a resposta que já estava a caminho');
  await fetchPublicStoreCatalog('loja-a');
  assert.equal(asked.length, 2, 'atualizar busca de novo');

  startPublicStoreCatalog('loja-a');
  assert.equal((await fetchPublicStoreCatalog('loja-b')).store.id, 'loja-b', 'nunca mostra o catálogo de outra loja');

  status = 503;
  startPublicStoreCatalog('loja-a');
  await assert.rejects(fetchPublicStoreCatalog('loja-a'), /Loja fora do ar/);
  status = 200;
  assert.equal((await fetchPublicStoreCatalog('loja-a')).store.id, 'loja-a', '"Tentar novamente" funciona');
});

test('LOJ-04: a página de entrada desenha algo antes do sistema e não espera letras nem estilos de outro site', () => {
  const page = readFileSync('index.html', 'utf8');
  assert.match(page.split('<div id="root">')[1] ?? '', /Carregando/);
  assert.doesNotMatch(page.replace(/<meta[^>]*>/g, ''), /https?:\/\//);
  const styles = readFileSync('src/index.css', 'utf8');
  assert.doesNotMatch(styles, /https?:\/\//);
  const fonts = [...styles.matchAll(/url\("\.\/(assets\/fonts\/[^"]+)"\)/g)].map((m) => m[1]);
  assert.equal(fonts.length, 3);
  for (const font of fonts) assert.equal(readFileSync(`src/${font}`).subarray(0, 4).toString('latin1'), 'wOF2');
});

/** Arquivos que o navegador precisa ter antes de desenhar `entry`: segue os `import` fixos e deixa de fora os de tipo e os `import()`. */
function neededBefore(entry: string): Set<string> {
  const needed = new Set([entry]);
  for (const file of needed) {
    if (!/\.tsx?$/.test(file)) continue;
    const fixed = readFileSync(file, 'utf8').matchAll(/^(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?'([^']+)'/gm);
    for (const [, target] of fixed) needed.add(target.startsWith('.') ? path.join(path.dirname(file), target) : target);
  }
  return needed;
}

test('LOJ-05: as telas abertas a todos não esperam o banco, o login do Google nem o painel', () => {
  const heavy = /^(firebase\/|firebase-)|src\/(App\.tsx|lib\/(firebase|firebaseApp|account)\.ts)$/;
  for (const entry of [
    'src/main.tsx',
    'src/components/PublicStorefrontShell.tsx',
    'src/components/contracting/ContractingPage.tsx',
    'src/components/PlansShowcasePage.tsx',
  ]) {
    const needed = [...neededBefore(entry)];
    assert.ok(needed.length > 5, `${entry}: a leitura dos imports funciona`);
    assert.deepEqual(needed.filter((file) => heavy.test(file)), [], entry);
  }
  assert.ok([...neededBefore('src/App.tsx')].some((file) => heavy.test(file)), 'o painel usa o banco, e a busca acharia');
});

test('LOJ-06: cada link aberto a todos recebe a página própria, e o da loja já pede o catálogo', async (t) => {
  const dist = mkdtempSync(path.join(tmpdir(), 'campopet-dist-'));
  const app = express();
  servePublicPages(app, dist);
  app.get('*', (_req, res) => sendPage(res, dist));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    rmSync(dist, { recursive: true });
  });
  const open = async (address: string) => {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${address}`);
    return { status: res.status, page: await res.text(), link: res.headers.get('link'), cache: res.headers.get('cache-control') };
  };

  assert.equal((await open('/')).status, 404, 'sem a publicação pronta');
  writeFileSync(path.join(dist, 'index.html'), 'entrada');
  assert.equal((await open('/?loja=loja-a')).page, 'entrada', 'sem a página própria, a loja abre pela entrada');
  writeFileSync(path.join(dist, 'loja.html'), 'loja');
  writeFileSync(path.join(dist, 'planos.html'), 'planos');

  const catalog = '</api/public/stores/loja-a/catalog>; rel=preload; as=fetch; crossorigin';
  for (const address of ['/?loja=loja-a', '/?store=loja-a', '/loja/loja-a']) {
    assert.deepEqual(await open(address), { status: 200, page: 'loja', link: catalog, cache: 'no-cache' }, address);
  }
  assert.equal((await open('/?contratar=pro')).page, 'planos');
  for (const address of ['/', '/?notas=loja-a', '/outra', `/?loja=${encodeURIComponent('a>; rel=x')}`]) {
    const opened = await open(address);
    assert.deepEqual([opened.page, opened.link], ['entrada', null], address);
  }
});

test('LOJ-07: a página do link pede os arquivos da tela que vai abrir e dispensa a foto da entrada', () => {
  const chunk = (imports: string[], facadeModuleId: string | null = null) => ({ type: 'chunk' as const, imports, facadeModuleId });
  const files = {
    'index.html': {
      type: 'asset' as const,
      source: '<head>\n<link rel="preload" href="/images/hero_campo_pet_640.webp" />\n<script src="/assets/index.js"></script>\n  </head>',
    },
    'assets/index.js': chunk([]),
    'assets/vitrine.js': chunk(['assets/index.js', 'assets/precos.js'], '/projeto/src/components/PublicStorefrontShell.tsx'),
    'assets/precos.js': chunk(['assets/moeda.js']),
    'assets/moeda.js': chunk(['assets/precos.js']),
    'assets/contratar.js': chunk([], 'C:\\projeto\\src\\components\\contracting\\ContractingPage.tsx'),
  };
  const pages = buildFirstPages(files);
  const asked = (page: string) => [...page.matchAll(/modulepreload" crossorigin href="\/([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(asked(pages['loja.html']), ['assets/vitrine.js', 'assets/precos.js', 'assets/moeda.js']);
  assert.deepEqual(asked(pages['planos.html']), ['assets/contratar.js']);
  for (const page of Object.values(pages)) {
    assert.doesNotMatch(page, /hero_campo_pet/);
    assert.match(page, /assets\/index\.js/);
  }

  const { 'assets/vitrine.js': _screen, ...withoutScreen } = files;
  assert.throws(() => buildFirstPages(withoutScreen), /PublicStorefrontShell/);
  assert.throws(() => buildFirstPages({ ...files, 'index.html': { type: 'asset', source: '<head></head>' } }), /foto da entrada/);
  assert.match(readFileSync('index.html', 'utf8'), /<link[^>]*hero_campo_pet[^>]*>/, 'a página de verdade tem o pedido que é retirado');
});

test('LOJ-08: a tela que já baixou aparece na hora, sem passar pela espera', async () => {
  const { Screen, download } = separateScreen(async () => ({ name }: { name: string }) => createElement('p', null, name));
  const drawn = () => renderToString(createElement(Suspense, { fallback: 'esperando' }, createElement(Screen, { name: 'vitrine' })));
  await download();
  assert.match(drawn(), /<p>vitrine<\/p>/);
  assert.doesNotMatch(drawn(), /esperando/);
});

test('LOJ-09: o navegador lembra se há uma conta aberta, e a cópia local é apagada uma vez depois da saída', (t) => {
  const kept = new Map<string, string>();
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key),
    },
  });
  t.after(() => {
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });

  assert.equal(readSession(), 'out', 'primeira visita: a entrada aparece sem esperar o Google');
  kept.set('campopet_theme', 'light');
  assert.equal(readSession(), 'unknown', 'já usava o sistema antes desta marca');
  rememberSession(true);
  assert.equal(readSession(), 'in');
  rememberSession(false);
  assert.equal(readSession(), 'out');

  assert.equal(takeClearCopyMark(), false);
  askToClearCopy();
  assert.equal(isCopyToClear(), true);
  assert.equal(takeClearCopyMark(), true);
  assert.equal(takeClearCopyMark(), false, 'só na primeira vez');

  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => assert.fail('armazenamento bloqueado') });
  assert.equal(readSession(), 'out', 'navegador que bloqueia o armazenamento não trava a entrada');
  assert.doesNotThrow(() => rememberSession(true));
});
