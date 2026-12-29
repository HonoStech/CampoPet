import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fetchPublicStoreCatalog, startPublicStoreCatalog } from '../apiClient.ts';

test('LOJ-03: o link da loja pede o catálogo cedo, a tela aproveita a resposta uma vez e uma falha não prende a loja', async (t) => {
  const asked: string[] = [];
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    asked.push(url);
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
