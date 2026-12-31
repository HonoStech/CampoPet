/** Revisão das telas fiscais de 31/12/2026. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { deleteApp, getApps } from 'firebase/app';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FiscalAutomationPanel } from '../../components/fiscal/FiscalAutomationPanel.tsx';
import { FiscalCompanyPanel } from '../../components/fiscal/FiscalCompanyPanel.tsx';
import { FiscalJobsPanel } from '../../components/fiscal/FiscalJobsPanel.tsx';
import { FiscalHubView } from '../../components/FiscalHubView.tsx';
import type { FiscalDocument } from '../../types/domain.ts';
import { notesToShow, simplesRatesToSave } from '../fiscalScreens.ts';

const done = async () => undefined;
const panel = { storeId: 'loja', busy: false, errorMsg: null, run: done, onConfig: () => undefined };
const config = {
  environment: 'homologacao', cnpj: '', hasCnpj: false, address: {}, taxRegime: 'simples_nacional', missingFields: [], emissionPaused: false,
  automation: { issue: { enabled: false, triggers: { counter: true, delivery: true, pickup: true } } },
};

after(async () => {
  await Promise.all(getApps().map((app) => deleteApp(app)));
});

test('FREV-07: o gerente não vê o que só o proprietário muda: dados da empresa e pausa do envio', () => {
  const automation = (isOwner: boolean) =>
    renderToStaticMarkup(createElement(FiscalAutomationPanel, { ...panel, config, isOwner } as unknown as ComponentProps<typeof FiscalAutomationPanel>));
  const company = (isOwner: boolean) =>
    renderToStaticMarkup(createElement(FiscalCompanyPanel, { ...panel, config, isOwner } as unknown as ComponentProps<typeof FiscalCompanyPanel>));
  assert.match(automation(true), /Pausar o envio de notas/);
  assert.doesNotMatch(automation(false), /Pausar o envio de notas/);
  assert.match(automation(false), /Como as notas saem/);
  assert.match(company(true), /Salvar cadastro/);
  assert.doesNotMatch(company(false), /Salvar cadastro|<input/);
  assert.match(company(false), /Só o proprietário/);
});

test('FREV-08: só quem pode dispensar a pendência vê "Tirar da lista"', () => {
  const jobs = [{ id: 'j1', orderId: 'p1', orderNumber: '1', kind: 'issue', trigger: 'counter', model: '65', status: 'needs_action', attempts: 1, createdAt: '2026-12-30T12:00:00.000Z' }];
  const list = (canManage: boolean) =>
    renderToStaticMarkup(createElement(FiscalJobsPanel, { ...panel, jobs, canManage, onChanged: done, onOpenNote: () => undefined } as unknown as ComponentProps<typeof FiscalJobsPanel>));
  assert.match(list(true), /Tirar da lista/);
  assert.doesNotMatch(list(false), /Tirar da lista/);
  assert.match(list(false), /Enviar agora/);
});

const note = (id: string, extra: object = {}) =>
  ({ id, number: 7, serie: '001', model: '65', status: 'authorized', totalBrl: 10, customerName: 'Cliente', issuedAt: '2026-12-30T12:00:00.000Z', ...extra }) as unknown as FiscalDocument;
const hub = (props: object) =>
  renderToStaticMarkup(
    createElement(FiscalHubView, {
      storeId: 'loja', role: 'admin', hasFiscalFeature: true, currentStore: null, inboundSignal: 0, variants: [], fiscalQuota: 1,
      onRefresh: done, onEntitlementError: () => undefined, fiscalDocuments: [note('n1')], ...props,
    } as unknown as ComponentProps<typeof FiscalHubView>),
  ).replace(/<!-- -->/g, '');

test('FREV-09: o contador de notas do mês usa só o consumo do plano, nunca o tamanho da lista', () => {
  const start = hub({ usageMeters: { fiscalDocumentsCount: 0 } });
  assert.match(start, />0\/1</);
  assert.doesNotMatch(start, /acabaram neste mês/);
  assert.doesNotMatch(hub({ usageMeters: undefined }), /Notas no mês:|acabaram neste mês/);
  assert.match(hub({ usageMeters: { fiscalDocumentsCount: 1 } }), /acabaram neste mês/);
});

test('FREV-10: a NFC-e de contingência recusada não oferece o DANFE', () => {
  const canPrint = (status: string) => {
    const html = hub({ fiscalDocuments: [note('n1', { status, contingency: 9 })] });
    const button = html.slice(0, html.indexOf('DANFE PDF')).split('<button').pop() || '';
    return !button.includes('disabled=""');
  };
  assert.deepEqual(['pending_contingency', 'authorized', 'rejected'].map(canPrint), [true, true, false]);
});

test('FREV-11: as alíquotas do Simples só são salvas em par', () => {
  const simples = (simplesIbs: string, simplesCbs: string) => ({ taxRegime: 'simples_nacional' as const, simplesIbs, simplesCbs });
  const empty = simples('', '');
  assert.deepEqual(simplesRatesToSave(simples('0,5', '1,2'), empty), { rates: { ibs: 0.5, cbs: 1.2 } });
  assert.deepEqual(simplesRatesToSave(simples('0', '1.2'), empty), { rates: { ibs: 0, cbs: 1.2 } }, 'zero digitado é uma escolha');
  for (const half of [simples('0,5', ''), simples(' ', '1,2')]) assert.match(simplesRatesToSave(half, empty).problem || '', /IBS e CBS/);
  assert.match(simplesRatesToSave(empty, simples('0.5', '1.2')).problem || '', /IBS e CBS/, 'apagar as duas não some em silêncio');
  assert.deepEqual(simplesRatesToSave(empty, empty), {});
  assert.deepEqual(simplesRatesToSave({ ...simples('1', ''), taxRegime: 'regime_regular' }, empty), {});
});

test('FREV-12: a lista filtrada continua filtrada quando o painel recarrega as notas', () => {
  const before = [note('a'), note('b')];
  const reloaded = [note('c'), note('a'), note('b')];
  const filtered = { storeId: 'loja', hasFilter: true, base: before, items: [note('b')] };
  const ids = (notes: FiscalDocument[]) => notes.map((n) => n.id);
  assert.deepEqual(ids(notesToShow(filtered, reloaded, 'loja')), ['b']);
  assert.deepEqual(ids(notesToShow(filtered, reloaded, 'outra')), ['c', 'a', 'b'], 'a busca é da loja em que foi feita');
  const searched = { ...filtered, hasFilter: false, items: [note('a')] };
  assert.deepEqual(ids(notesToShow(searched, before, 'loja')), ['a']);
  assert.deepEqual(ids(notesToShow(searched, reloaded, 'loja')), ['c', 'a', 'b'], 'sem filtro, vale a lista mais nova');
  assert.deepEqual(ids(notesToShow(null, before, 'loja')), ['a', 'b']);
});
