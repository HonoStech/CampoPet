import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createIncrementalLists, type ChangedDocs } from '../incrementalList.ts';
import { textFilter } from '../utils.ts';

interface Item {
  id: string;
  name: string;
}
interface Stored extends Item {
  updatedAtMs: number;
  isListed?: boolean;
}

const NOW = Date.UTC(2026, 11, 27, 12);

/** Coleção de mentira que anota cada leitura. */
function setup(maxLists = 5) {
  const stored = new Map<string, Stored[]>([['loja', []]]);
  const reads: { path: string; sinceMs: number; count: number }[] = [];
  const server = { isOnline: true, isCounted: false, beforeAnswer: () => {} };
  const lists = createIncrementalLists<Item>(async (path, sinceMs): Promise<ChangedDocs<Item>> => {
    const found = (stored.get(path) ?? []).filter((doc) => doc.updatedAtMs > sinceMs);
    reads.push({ path, sinceMs, count: found.length });
    server.beforeAnswer();
    return {
      isFromServer: server.isOnline,
      total: server.isCounted ? stored.get(path)?.length : undefined,
      docs: found.map(({ id, name, updatedAtMs, isListed = true }) => ({ id, updatedAtMs, item: isListed ? { id, name } : null })),
    };
  }, maxLists);
  const put = (id: string, name: string, updatedAtMs: number, isListed = true, path = 'loja') =>
    stored.set(path, [...(stored.get(path) ?? []).filter((doc) => doc.id !== id), { id, name, updatedAtMs, isListed }]);
  const remove = (id: string) => stored.set('loja', (stored.get('loja') ?? []).filter((doc) => doc.id !== id));
  const names = async (path = 'loja') => (await lists.load(path)).map((item) => item.name).sort();
  return { lists, reads, server, put, remove, names };
}

test('a primeira leitura traz tudo e as seguintes só o que mudou', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { reads, put, names } = setup();
  for (let i = 0; i < 300; i += 1) put(`p${i}`, `Produto ${i}`, NOW - 3_600_000 - i * 120_000);
  assert.equal((await names()).length, 300);

  put('p7', 'Produto 7 com outro nome', NOW);
  put('novo', 'Produto novo', NOW + 1);
  put('p9', 'Produto 9', NOW + 2, false);
  const now = await names();
  assert.deepEqual([now.length, now.includes('Produto 7 com outro nome'), now.includes('Produto novo'), now.includes('Produto 9')], [300, true, true, false]);

  // Volta um minuto a partir da gravação mais nova: duas gravações simultâneas podem terminar fora de ordem.
  put('atrasado', 'Produto atrasado', NOW - 30_000);
  assert.ok((await names()).includes('Produto atrasado'));
  assert.deepEqual(reads.map((read) => read.count), [300, 4, 4]);
  assert.deepEqual(reads.map((read) => read.sinceMs), [0, NOW - 3_600_000 - 60_000, NOW + 2 - 60_000]);
});

test('sem conexão, o que o aparelho tinha guardado não vira base para a próxima leitura', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { reads, server, put, names } = setup();
  put('a', 'A', NOW - 5_000_000);
  put('c', 'C', NOW);
  server.isOnline = false;
  assert.deepEqual(await names(), ['A', 'C']);
  // Enquanto o aparelho estava sem conexão, outro gravou B, mais antigo que o C guardado.
  put('b', 'B', NOW - 4_000_000);
  server.isOnline = true;
  assert.deepEqual(await names(), ['A', 'B', 'C']);
  assert.deepEqual(reads.map((read) => read.sinceMs), [0, 0]);
});

test('duas vezes por dia a lista é lida inteira de novo, e aí some o que foi apagado', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { reads, put, names } = setup();
  put('a', 'A', NOW);
  await names();
  t.mock.timers.setTime(NOW + 11 * 3_600_000);
  await names();
  t.mock.timers.setTime(NOW + 12 * 3_600_000);
  await names();
  assert.deepEqual(reads.map((read) => read.sinceMs > 0), [false, true, false]);
});

test('com o total da lista, o documento apagado some na leitura seguinte', async () => {
  const { reads, server, put, remove, names } = setup();
  for (const id of ['a', 'b']) put(id, id.toUpperCase(), NOW);
  assert.deepEqual(await names(), ['A', 'B']);
  remove('a');
  assert.deepEqual(await names(), ['A', 'B'], 'sem o total, só a leitura inteira mostraria');
  server.isCounted = true;
  put('c', 'C', NOW + 1);
  assert.deepEqual(await names(), ['B', 'C']);
  assert.deepEqual(reads.map((read) => read.sinceMs > 0), [false, true, true, false]);
  assert.deepEqual(await names(), ['B', 'C']);
  assert.equal(reads.length, 5, 'com o total certo, só o que mudou');
});

test('ao sair da conta nada fica guardado, nem a leitura que ainda estava no meio', async () => {
  const { lists, reads, server, put, names } = setup();
  put('a', 'A', NOW);
  server.beforeAnswer = () => lists.clear();
  assert.deepEqual(await names(), ['A']);
  server.beforeAnswer = () => {};
  await names();
  assert.deepEqual(reads.map((read) => read.sinceMs), [0, 0]);
});

test('só as listas usadas por último ficam na memória', async () => {
  const { reads, put, names } = setup(2);
  for (const path of ['um', 'dois', 'tres']) put('a', path, NOW, true, path);
  for (const path of ['um', 'dois', 'um', 'tres', 'um', 'dois']) await names(path);
  assert.deepEqual(reads.map((read) => [read.path, read.sinceMs > 0]), [
    ['um', false], ['dois', false], ['um', true], ['tres', false], ['um', true], ['dois', false],
  ]);
});

test('a busca acha por palavras em qualquer ordem, sem acento nem maiúscula, em qualquer dos textos', () => {
  const matches = (search: string) => textFilter(search)('Ração Premium p/ Cães 15kg', 'SKU-ABC.01');
  for (const search of ['', 'racao', 'CAES ração', 'premium 15', 'abc 01 racao']) assert.equal(matches(search), true, search);
  for (const search of ['racao gatos', '20kg']) assert.equal(matches(search), false, search);
});
