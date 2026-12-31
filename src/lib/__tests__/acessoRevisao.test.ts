/** Painel do administrador geral: listas em partes, suspensão e reativação, e a troca de loja. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { deleteApp, getApps } from 'firebase/app';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SuperAdminView } from '../../components/SuperAdminView.tsx';
import { countLabel, readPage } from '../pagedList.ts';
import { isStoreOpen, statusAfterReactivation, statusFromForm } from '../storeStatus.ts';

after(() => Promise.all(getApps().map(deleteApp)));

const store = { id: 'loja', name: 'Loja Teste', status: 'active', plan: 'pro', cityUf: 'Goiânia/GO', ownerName: 'Maria', ownerEmail: 'm@exemplo.com', contactPhone: '', maxUsers: 5 };
const nothingMore = { stores: false, invites: false, users: false };

const showPanel = (props: Record<string, unknown>) =>
  renderToStaticMarkup(
    createElement(SuperAdminView, {
      stores: [], invites: [], usersList: [], actorUid: 'u', openingDemo: false,
      onRefresh: async () => undefined, onOpenDemoStore: async () => undefined, onOpenCustomerDemo: async () => undefined,
      ...props,
    } as unknown as ComponentProps<typeof SuperAdminView>),
  ).replace(/<!-- -->/g, '');

const paging = (changes: object) => ({ hasMore: nothingMore, loadingMore: null, loadMore: async () => undefined, error: null, ...changes });

test('ACE-10: a lista em partes traz todos, sem repetir, e só diz que há mais quando há', async () => {
  const all = Array.from({ length: 120 }, (_, i) => i);
  const read = async (limit: number, after?: number) => all.slice(after === undefined ? 0 : after + 1).slice(0, limit);
  const first = await readPage(read, 50);
  const second = await readPage(read, 50, first.items.at(-1));
  const third = await readPage(read, 50, second.items.at(-1));
  assert.deepEqual([first.hasMore, second.hasMore, third.hasMore], [true, true, false]);
  assert.deepEqual([...first.items, ...second.items, ...third.items], all);
  assert.equal((await readPage(read, 120)).hasMore, false, 'conta exata: não há mais');
  assert.equal(countLabel(50, true), '50+');
  assert.equal(countLabel(50, false), '50');
});

test('ACE-11: lista cortada avisa e oferece o resto; falha de leitura não vira "nenhuma loja"', () => {
  const cut = showPanel({ stores: [store], paging: paging({ hasMore: { ...nothingMore, stores: true } }) });
  assert.match(cut, /Só 1 lojas na tela\. Há mais\./);
  assert.match(cut, /Carregar mais/);
  assert.match(cut, /Lojas usuárias \(1\+\)/);

  const failed = showPanel({ paging: paging({ error: 'Sem conexão.' }) });
  assert.match(failed, /Não foi possível carregar as listas\. Sem conexão\./);
  assert.match(failed, /Tentar de novo/);
  assert.doesNotMatch(failed, /Nenhuma loja cadastrada ainda/);

  const empty = showPanel({});
  assert.match(empty, /Nenhuma loja cadastrada ainda/);
  assert.doesNotMatch(empty, /Carregar mais/);
});

test('ACE-12: o formulário não suspende nem reativa, e reativar devolve a loja em teste ao teste', () => {
  assert.deepEqual(statusFromForm('active', 'suspended'), {});
  assert.deepEqual(statusFromForm('suspended', 'active'), {});
  assert.deepEqual(statusFromForm('trial', 'trial'), {}, 'sem mudança, não grava por cima de outra pessoa');
  assert.deepEqual(statusFromForm('trial', 'active'), { status: 'active' });

  assert.equal(statusAfterReactivation({ status: 'trialing' }), 'trial');
  assert.equal(statusAfterReactivation({ status: 'active' }), 'active');
  assert.equal(statusAfterReactivation(undefined), 'trial', 'loja nunca aberta não ganha plano ativo sem cobrança');
});

test('ACE-13: o painel só abre com os dados da loja escolhida', () => {
  assert.equal(isStoreOpen({ id: 'filial-a', status: 'active' }, 'filial-a'), true);
  assert.equal(isStoreOpen({ id: 'filial-a', status: 'active' }, 'filial-b'), false);
  assert.equal(isStoreOpen({ id: 'filial-a', status: 'suspended' }, 'filial-a'), false);
  assert.equal(isStoreOpen(null, 'filial-a'), false);
});
