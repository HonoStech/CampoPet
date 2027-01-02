import assert from 'node:assert/strict';
import test from 'node:test';
import type { Product, TaxRegime, TaxSetup, TaxSetupDraft } from '../../types/domain.ts';
import { suggestTaxSetup } from '../itemTaxes.ts';
import { auditTaxes, joinTaxTable, taxTableImpact } from '../taxTable.ts';

const setup = (regime: TaxRegime, change: (draft: TaxSetupDraft) => void = () => {}): TaxSetup => {
  const draft = suggestTaxSetup();
  if (regime === 'regime_regular') Object.assign(draft, { profit: 'presumido', icmsPercent: 18 });
  change(draft);
  return { ...draft, version: 1, cnpj: '11222333000181', uf: 'SP', regime, confirmedAt: '', confirmedByName: '', reviewBy: '', hash: '' };
};
const product = (data: Partial<Product>): Product =>
  ({ id: 'p', name: 'Produto', ncm: '42010090', cest: '', cfop: '5102', csosn: '102', origin: '0', ibsCbsClass: '', active: true, ...data }) as Product;
const join = (data: Partial<Product>, regime: TaxRegime = 'simples_nacional', change?: (draft: TaxSetupDraft) => void) =>
  joinTaxTable(product(data), setup(regime, change));
const fieldsOf = (result: ReturnType<typeof joinTaxTable>) => {
  assert.ok('fields' in result, JSON.stringify(result));
  return result.fields;
};

test('Simples: ST já paga vira prova, código especial vira ajuste e cálculo que o sistema não faz fica de fora', () => {
  assert.deepEqual(fieldsOf(join({})), { taxByTable: true });
  assert.deepEqual(fieldsOf(join({ csosn: '500', cfop: '5405' })), { taxByTable: true, stPaid: true, stPaidFrom: 'cadastro anterior' });
  assert.deepEqual(fieldsOf(join({ csosn: '400' })), { taxByTable: true, taxChoice: { ncm: '42010090', situation: '400' } });
  // O CFOP de compra gravado por versões antigas não é escolha da loja.
  assert.deepEqual(fieldsOf(join({ cfop: '1403', csosn: '500' })), { taxByTable: true, stPaid: true, stPaidFrom: 'cadastro anterior' });
  for (const csosn of ['101', '201', '202', '203']) assert.match(JSON.stringify(join({ csosn })), new RegExp(`Usa o CSOSN ${csosn}`));
  assert.deepEqual(join({ cfop: '5101' }), { outside: 'Usa o CFOP 5101, que a tabela não produz.' });
  // Sem NCM, o ajuste não teria a que se prender: o produto entra e fica pendente.
  assert.deepEqual(fieldsOf(join({ ncm: '', csosn: '400' })), { taxByTable: true });
});

test('regime regular: isenção e redução são da loja; alíquota de venda entre estados não é', () => {
  const regular = (data: Partial<Product>, change?: (draft: TaxSetupDraft) => void) => join({ csosn: '00', ...data }, 'regime_regular', change);
  const choice = (data: Partial<Product>) => fieldsOf(regular(data)).taxChoice;
  assert.deepEqual(choice({ csosn: '40' }), { ncm: '42010090', icms: 'isento' });
  assert.deepEqual(choice({ csosn: '20', icmsPercent: 18 }), { ncm: '42010090', icms: 'reduzida' });
  assert.deepEqual([choice({ icmsPercent: 18 }), choice({ icmsPercent: 25 })], [undefined, { ncm: '42010090', icmsPercent: 25 }]);
  for (const icmsPercent of [4, 7, 12]) {
    const joined = regular({ icmsPercent });
    assert.equal(fieldsOf(joined).taxChoice, undefined);
    assert.match(JSON.stringify(joined), new RegExp(`tinha ICMS de ${icmsPercent}%`));
  }
  // Em um estado que cobra 12% dentro dele, 12% é a própria tabela.
  assert.deepEqual(regular({ icmsPercent: 12 }, (draft) => Object.assign(draft, { icmsPercent: 12 })), { fields: { taxByTable: true }, notices: [] });
  for (const csosn of ['10', '30', '51', '70']) assert.match(JSON.stringify(regular({ csosn })), new RegExp(`Usa o CST ${csosn}`));
});

test('PIS/COFINS e IBS/CBS digitados ficam só onde a lei deixa dúvida', () => {
  const choice = (data: Partial<Product>) => fieldsOf(join(data)).taxChoice;
  // Vacina humana e soro (3002) mudaram de código; coleira nunca foi monofásica.
  assert.deepEqual(choice({ ncm: '30021590', monofasicoPisCofins: true }), { ncm: '30021590', pisCofins: 'monofasico' });
  const collar = join({ monofasicoPisCofins: true });
  assert.equal(fieldsOf(collar).taxChoice, undefined);
  assert.match(JSON.stringify(collar), /não está na lista da lei/);
  assert.equal(choice({ ncm: '30049099', monofasicoPisCofins: true }), undefined, 'a tabela já diz que é monofásico');
  // Xampu de animal não leva a marca antiga, e a vacina veterinária vira alíquota zero.
  assert.equal(choice({ ncm: '33051000', monofasicoPisCofins: true }), undefined);
  const vaccine = join({ ncm: '30024210', monofasicoPisCofins: true });
  assert.equal(fieldsOf(vaccine).taxChoice, undefined);
  assert.match(JSON.stringify(vaccine), /não está na lista da lei/);
  // Insumo agropecuário: vira "para criação", e nunca em ração de cão e gato.
  assert.deepEqual(choice({ ncm: '30049099', ibsCbsClass: '200038' }), { ncm: '30049099', purpose: 'producao' });
  assert.equal(choice({ ncm: '23091000', ibsCbsClass: '200038' }), undefined);
  assert.deepEqual(choice({ ncm: '33061000', ibsCbsClass: '200035' }), { ncm: '33061000', ibsCbsClass: '200035' });
  assert.equal(choice({ ibsCbsClass: '515001' }), undefined, 'diferimento é do fornecedor, não da loja');
});

test('prévia: conta o que muda, junta mudanças iguais e separa o que espera a loja', () => {
  const table = setup('simples_nacional');
  const list = [
    product({ id: 'a', name: 'Coleira' }),
    product({ id: 'b', name: 'Antibiótico', ncm: '30049099' }),
    product({ id: 'c', name: 'Vermífugo', ncm: '30049099' }),
    product({ id: 'd', name: 'Sem código', ncm: '' }),
    product({ id: 'e', name: 'Xampu com ST', ncm: '33059000', csosn: '500', cfop: '5405', monofasicoPisCofins: true }),
    product({ id: 'f', name: 'Fabricado', cfop: '5101' }),
    product({ id: 'g', name: 'Novo da nota', ncm: '95030099', taxByTable: true, csosn: '', cfop: '' }),
  ];
  const impact = taxTableImpact(list, null, table, true);
  assert.deepEqual([impact.byTableTotal, impact.typedTotal, impact.outsideTotal, impact.pendingTotal], [6, 1, 1, 2]);
  assert.deepEqual(impact.changes.map((c) => [c.names, c.count]), [[['Antibiótico', 'Vermífugo'], 2], [['Novo da nota'], 1]], 'o pendente aparece só como pendente');
  assert.equal(impact.changes[1].before, 'Sem impostos definidos');
  assert.deepEqual(impact.pending.map((p) => [p.name, p.text]), [
    ['Sem código', 'Falta o NCM de 8 dígitos.'],
    ['Xampu com ST', 'Falta o CEST, obrigatório com ICMS-ST.'],
  ]);

  const onlyNew = taxTableImpact(list, null, table, false);
  assert.deepEqual([onlyNew.byTableTotal, onlyNew.typedTotal, onlyNew.outsideTotal, onlyNew.changedTotal], [1, 6, 0, 1]);
  // Com a mesma tabela de novo, nada muda.
  const joined = list.map((p) => {
    const result = joinTaxTable(p, table);
    return p.taxByTable || 'outside' in result ? p : { ...p, ...result.fields };
  });
  assert.equal(taxTableImpact(joined, table, table, true).changedTotal, 0);
});

test('a partir de 01/03/2027, no Simples, cadastro sem código de IBS/CBS não conta como mudança: a nota já usa 000001', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-03-05T15:00:00Z') });
  const impact = taxTableImpact([product({ name: 'Coleira' })], null, setup('simples_nacional'), true);
  assert.deepEqual([impact.byTableTotal, impact.changedTotal], [1, 0]);
});

test('mil e quinhentos produtos: os totais contam todos e as listas vêm curtas', () => {
  const many = Array.from({ length: 1_500 }, (_, i) => product({ id: `p${i}`, name: `Remédio ${i}`, ncm: i % 2 ? '30049099' : '' }));
  const impact = taxTableImpact(many, null, setup('simples_nacional'), true);
  assert.deepEqual([impact.pendingTotal, impact.pending.length, impact.changes[0].count, impact.changes[0].names.length], [750, 50, 750, 5]);
});

test('CSOSN 103 e 400 não viram isenção quando a loja sai do Simples', () => {
  for (const csosn of ['103', '400']) {
    const joined = join({ csosn }, 'regime_regular');
    assert.deepEqual(fieldsOf(joined), { taxByTable: true });
    assert.match(JSON.stringify(joined), new RegExp(`tinha o CSOSN ${csosn}`));
    const [finding] = auditTaxes([product({ csosn })], null, '', 'regime_regular').findings;
    assert.match(finding.finding, new RegExp(`CSOSN ${csosn}, que só vale no Simples`));
  }
  const [change] = taxTableImpact([product({ csosn: '400' })], null, setup('regime_regular'), true).changes;
  assert.match(change.after, /CST 00 · CFOP 5102 · ICMS 18%/);
});

test('ICMS-ST que vem só do código antigo entra na lista de conferir', () => {
  const impact = taxTableImpact([product({ ncm: '23091000', csosn: '500', cfop: '5405', cest: '2200100' })], null, setup('simples_nacional'), true);
  assert.deepEqual([impact.changedTotal, impact.reviewTotal], [0, 1]);
  assert.match(impact.review[0].text, /sem nota de compra que prove/);
});

test('auditoria no regime regular alerta CST 20 digitado, ICMS ausente e cClassTrib ausente ou não suportada', () => {
  const list = [
    product({ id: 'ok', name: 'Ok', csosn: '00', icmsPercent: 18, ibsCbsClass: '000001' }),
    product({ id: 'cst20', name: 'Com Redução', csosn: '20', icmsPercent: 18, ibsCbsClass: '000001' }),
    product({ id: 'sem_icms', name: 'Sem ICMS', csosn: '00', ibsCbsClass: '000001' }),
    product({ id: 'sem_class', name: 'Sem Classe', csosn: '00', icmsPercent: 18, ibsCbsClass: '' }),
    product({ id: 'class_ruim', name: 'Classe Ruim', csosn: '00', icmsPercent: 18, ibsCbsClass: '999999' }),
  ];
  const audit = auditTaxes(list, null, '', 'regime_regular');
  const alertsBy = (id: string) => audit.findings.filter((f) => f.productId === id && f.severity === 'alerta').map((f) => f.finding);
  assert.deepEqual(alertsBy('ok'), []);
  assert.equal(alertsBy('cst20').length, 1);
  assert.match(alertsBy('cst20')[0], /CST 20|redução/i);
  assert.equal(alertsBy('sem_icms').length, 1);
  assert.match(alertsBy('sem_icms')[0], /ICMS/i);
  assert.equal(alertsBy('sem_class').length, 1);
  assert.match(alertsBy('sem_class')[0], /IBS\/CBS|classificação/i);
  assert.equal(alertsBy('class_ruim').length, 1);
  assert.match(alertsBy('class_ruim')[0], /IBS\/CBS|classificação/i);
});

test('cadastro antigo marcado como monofásico: ração, vacina e higiene de animal viram alerta; medicamento, não', () => {
  const marked = (id: string, ncm: string) => product({ id, name: id, ncm, monofasicoPisCofins: true });
  const { findings } = auditTaxes(
    [marked('racao', '23091000'), marked('vacina', '30024210'), marked('xampu', '33051000'), marked('remedio', '30049099')],
    null, '', 'simples_nacional',
  );
  assert.deepEqual(findings.map((f) => [f.productId, f.severity]), [['racao', 'alerta'], ['vacina', 'alerta'], ['xampu', 'alerta']]);
  for (const f of findings) assert.match(f.finding, /pagando menos do que deve/);
});
