import assert from 'node:assert/strict';
import test from 'node:test';
import type { TaxRegime } from '../../types/domain.ts';
import { parseNfeSupplierXml, type ParsedNfeItem } from '../nfeXmlParser.ts';
import { closesWithNoteTotal, costJumpQuestion, purchaseCostBrl, readPurchaseTaxes, resolveStockUnits, resolveStockWeight, stockBarcode } from '../purchaseItem.ts';

interface NoteItem {
  prod?: string;
  icms?: string;
  taxes?: string;
  name?: string;
  unit?: string;
  qty?: number;
}

function note(items: NoteItem[], extra: { date?: string; uf?: string; total?: string } = {}) {
  const det = items.map(
    (it, i) => `<det nItem="${i + 1}"><prod><cProd>P${i}</cProd><cEAN>SEM GTIN</cEAN><xProd>${it.name ?? 'Areia sanitaria 4kg'}</xProd>
      <NCM>25084090</NCM><CFOP>5102</CFOP><uCom>${it.unit ?? 'UN'}</uCom><qCom>${it.qty ?? 10}</qCom>${it.prod ?? '<vUnCom>100.00</vUnCom><vProd>1000.00</vProd><vDesc>20.00</vDesc><vFrete>50.00</vFrete><vSeg>5.00</vSeg><vOutro>15.00</vOutro>'}</prod>
      <imposto><ICMS>${it.icms ?? '<ICMS00><orig>0</orig><CST>00</CST><pICMS>18.00</pICMS><vICMS>189.00</vICMS></ICMS00>'}</ICMS>${it.taxes ?? ''}</imposto></det>`,
  );
  return parseNfeSupplierXml(`<?xml version="1.0"?><nfeProc><NFe><infNFe Id="NFe35261212345678000195550010000482911000482915">
    <ide><nNF>1</nNF><dhEmi>${extra.date ?? '2026-12-10'}T10:00:00-03:00</dhEmi></ide>
    <emit><CNPJ>12345678000195</CNPJ><xNome>Fornecedor</xNome><enderEmit><UF>${extra.uf ?? 'SP'}</UF></enderEmit></emit>
    ${det.join('')}${extra.total ?? ''}</infNFe></NFe></nfeProc>`);
}

const IPI = '<IPI><IPITrib><CST>50</CST><vIPI>52.50</vIPI></IPITrib></IPI>';
const ST = '<ICMS10><orig>0</orig><CST>10</CST><pICMS>18.00</pICMS><vICMS>189.00</vICMS><vICMSST>120.00</vICMSST><vFCPST>10.00</vFCPST></ICMS10>';
const IBS_CBS = '<IBSCBS><CST>000</CST><cClassTrib>000001</cClassTrib><gIBSCBS><vIBS>0.86</vIBS><gCBS><vCBS>89.54</vCBS></gCBS></gIBSCBS></IBSCBS>';
const firstItem = (it: NoteItem) => note([it]).items[0];

test('custo por unidade em cada regime, com IPI, ST, seguro, despesas e IBS/CBS por fora', () => {
  const cost = (it: NoteItem, regime: TaxRegime, issuedAt = '2026-12-10', profit?: 'presumido' | 'real') =>
    purchaseCostBrl(firstItem(it), { regime, profit, issuedAt, hasPisCofinsCredit: true }) / 10;
  assert.equal(cost({ taxes: IPI }, 'simples_nacional'), 110.25);
  assert.equal(cost({ taxes: IPI, icms: ST }, 'mei'), 123.25);
  assert.equal(cost({ taxes: IPI }, 'regime_regular', undefined, 'presumido'), 91.35);
  assert.equal(cost({ taxes: IPI, icms: ST }, 'regime_regular', undefined, 'presumido'), 123.25);
  assert.equal(cost({ taxes: IPI }, 'regime_regular', undefined, 'real'), 83.385);
  assert.equal(cost({ taxes: IBS_CBS }, 'simples_nacional', '2027-03-05'), 114.04);
  assert.equal(cost({ taxes: IBS_CBS }, 'regime_regular', '2027-03-05', 'real'), 86.1);
  assert.equal(cost({ taxes: IBS_CBS }, 'simples_nacional', '2027-02-28'), 105);
});

test('produto sem PIS/COFINS a pagar não dá crédito no lucro real, e o crédito do Simples abate no regime regular', () => {
  const real = { regime: 'regime_regular' as const, profit: 'real' as const, issuedAt: '2026-12-10' };
  assert.equal(purchaseCostBrl(firstItem({}), { ...real, hasPisCofinsCredit: false }), 861);
  const fromSimples = firstItem({ icms: '<ICMSSN101><orig>0</orig><CSOSN>101</CSOSN><pCredSN>2.5</pCredSN><vCredICMSSN>26.25</vCredICMSSN></ICMSSN101>' });
  assert.equal(purchaseCostBrl(fromSimples, { ...real, profit: 'presumido', hasPisCofinsCredit: true }), 1023.75);
});

test('a soma dos itens tem de fechar com o total da nota', () => {
  const total = (value: string) => `<total><ICMSTot><vNF>${value}</vNF></ICMSTot></total>`;
  const closes = (value: string) => {
    const doc = note([{ taxes: IPI }, {}], { total: total(value) });
    return closesWithNoteTotal(doc.items, doc.issuedAt, doc.totalsBrl);
  };
  assert.equal(closes('2152.50'), true);
  assert.equal(closes('2252.50'), false);
  const silent = note([{}]);
  assert.equal(closesWithNoteTotal(silent.items, silent.issuedAt, silent.totalsBrl), true);
});

const box = (extra: Partial<ParsedNfeItem> = {}): ParsedNfeItem => ({
  ...firstItem({ name: 'Sache gato 85g', unit: 'CX', qty: 2, prod: '<vUnCom>240.00</vUnCom><vProd>480.00</vProd><vFrete>12.00</vFrete><cEANTrib>7891234567895</cEANTrib><uTrib>UN</uTrib><qTrib>24</qTrib><vUnTrib>20.00</vUnTrib>' }),
  ...extra,
});

test('caixa vira unidade pelo código de barras da unidade e o custo é dividido', () => {
  const item = box();
  const { factor, question } = resolveStockUnits(item, { barcode: '7891234567895' });
  assert.deepEqual([factor, question], [12, undefined]);
  const cost = purchaseCostBrl(item, { regime: 'simples_nacional', issuedAt: '2026-12-10', hasPisCofinsCredit: false });
  assert.equal(cost / (item.quantity * factor), 20.5);
});

test('sem prova da quantidade por caixa o sistema pergunta; com a resposta da loja, não pergunta mais', () => {
  const unproven = resolveStockUnits(box(), {});
  assert.equal(unproven.factor, 12);
  assert.match(String(unproven.question), /1 CX de "Sache gato 85g"/);
  assert.equal(resolveStockUnits(box(), { confirmedFactor: 12 }).question, undefined);
  assert.match(String(resolveStockUnits(box({ unitQuantity: 48 }), { confirmedFactor: 12 }).question), /quantas unidades/);
  // O fornecedor que escreve a mesma unidade nos dois campos não contradiz a resposta.
  assert.deepEqual(resolveStockUnits(box({ unitQuantity: 2 }), { confirmedFactor: 12 }), { factor: 12 });
  assert.match(String(resolveStockUnits(box({ unitQuantity: 2 }), {}).question), /quantas unidades/);
  const named = (name: string, unit: string) => {
    const { factor, question } = resolveStockUnits(firstItem({ name, unit }), {});
    return [factor, Boolean(question)];
  };
  assert.deepEqual(named('Bifinho frango C/12', 'CX'), [12, true]);
  assert.deepEqual(named('Sache gato 24x85g', 'FD'), [24, true]);
  assert.deepEqual(named('Bifinho frango C/12', 'UN'), [1, true]);
  assert.deepEqual(named('Tapete higienico 60x80', 'UN'), [1, false]);
  assert.deepEqual(named('Racao caes adultos 15kg', 'SC'), [1, false]);
});

test('embalagem de varejo com o próprio código de barras não gera pergunta; caixa fechada gera', () => {
  const vermifuge = (gtin: string) => box({ name: 'Vermifugo 4 comprimidos C/4', unitQuantity: 2, gtin, unitGtin: gtin });
  assert.deepEqual(resolveStockUnits(vermifuge('7891234567895'), {}), { factor: 1 });
  assert.match(String(resolveStockUnits(vermifuge('17891234567892'), {}).question), /quantas unidades/);
  // O cadastro da loja pode ter o mesmo código sem o zero à esquerda.
  assert.deepEqual(resolveStockUnits(box({ gtin: '07891234567895' }), { barcode: '7891234567895' }), { factor: 1 });
});

test('produto vendido por peso: o estoque conta quilos', () => {
  const weigh = (it: NoteItem, factor?: number) => resolveStockWeight(firstItem(it), factor);
  assert.deepEqual(weigh({ unit: 'KG' }), { factor: 1 });
  assert.deepEqual(weigh({ unit: 'SC', prod: '<vUnCom>90</vUnCom><cEANTrib>SEM GTIN</cEANTrib><uTrib>KG</uTrib><qTrib>250</qTrib>' }), { factor: 25 });
  const sack = weigh({ unit: 'SC', name: 'Milho moído saco 22,5 kg' });
  assert.equal(sack.factor, 22.5);
  assert.match(sack.question!, /1 SC de "Milho moído saco 22,5 kg" tem quantos quilos/);
  assert.deepEqual(weigh({ unit: 'SC', name: 'Milho moído' }, 40), { factor: 40 }, 'a resposta da loja fica valendo');
});

test('o peso que a nota traz vale mais que a resposta guardada: o saco pode ter mudado', () => {
  const sacks = { ...firstItem({ name: 'Milho em grão', unit: 'SC', qty: 10 }), unitName: 'KG' };
  assert.deepEqual(resolveStockWeight({ ...sacks, unitQuantity: 200 }, 20), { factor: 20 });
  const heavier = resolveStockWeight({ ...sacks, unitQuantity: 250 }, 20);
  assert.equal(heavier.factor, 25);
  assert.match(String(heavier.question), /quantos quilos/);
  // Vendido em saco e cobrado por quilo: 150 kg em 10 sacos, e a loja tinha respondido saco de 10 kg.
  const byWeight = { ...firstItem({ name: 'Racao Premium', unit: 'KG', qty: 150 }), unitName: 'SC', unitQuantity: 10 };
  assert.deepEqual(resolveStockUnits(byWeight, { confirmedFactor: 0.0666666667, isInStore: true }), { factor: 0.0666666667 });
  const lighter = resolveStockUnits(byWeight, { confirmedFactor: 0.1, isInStore: true });
  assert.equal(lighter.factor, 0.0666666667);
  assert.match(String(lighter.question), /Quantas embalagens/);
});

test('cobrado por quilo e vendido em saco: o sistema sugere pelo peso e pergunta; sem embalagem, é venda por quilo', () => {
  const byWeight = (known: Parameters<typeof resolveStockUnits>[1], it: NoteItem = {}) => {
    const { factor, question } = resolveStockUnits(firstItem({ unit: 'KG', qty: 150, name: 'Racao caes adultos', ...it }), known);
    return [Number((factor * 150).toFixed(3)), Boolean(question)];
  };
  assert.deepEqual(byWeight({ packWeightKg: 15, isInStore: true }), [10, true]);
  assert.deepEqual(byWeight({}, { name: 'Racao caes adultos 25 kg' }), [6, true]);
  assert.deepEqual(byWeight({ isInStore: true }), [150, true], 'sem peso no cadastro, a loja diz');
  assert.deepEqual(byWeight({ packWeightKg: 15, isInStore: true, confirmedFactor: 0.0666666667 }), [10, false]);
  assert.deepEqual(byWeight({}), [150, false]);
  const retail = '<vUnCom>10</vUnCom><cEANTrib>7891234567895</cEANTrib><uTrib>SC</uTrib><qTrib>10</qTrib>';
  assert.deepEqual(byWeight({ barcode: '7891234567895', packWeightKg: 12, isInStore: true }, { prod: retail }), [10, false], 'a nota prova');
});

test('ICMS desonerado só sai do custo quando o fornecedor o tirou do total da nota', () => {
  const relief = (deducts: string) => {
    const doc = note([{ prod: '<vUnCom>100</vUnCom><vProd>1000.00</vProd>', icms: `<ICMS40><orig>0</orig><CST>40</CST><vICMSDeson>70.00</vICMSDeson><motDesICMS>9</motDesICMS>${deducts}</ICMS40>` }], {
      total: '<total><ICMSTot><vNF>930.00</vNF></ICMSTot></total>',
    });
    const cost = purchaseCostBrl(doc.items[0], { regime: 'simples_nacional', issuedAt: doc.issuedAt, hasPisCofinsCredit: false });
    return [cost, closesWithNoteTotal(doc.items, doc.issuedAt, doc.totalsBrl)];
  };
  assert.deepEqual(relief('<indDeduzDeson>1</indDeduzDeson>'), [930, true]);
  assert.deepEqual(relief('<indDeduzDeson>0</indDeduzDeson>'), [1000, false]);
  assert.deepEqual(relief(''), [1000, false]);
});

test('o código de barras que fica na loja é o da unidade vendida, nunca o da caixa', () => {
  const item = (cEAN: string, cEANTrib: string, qTrib: number) => {
    const read = firstItem({ unit: 'CX', qty: 2, prod: `<vUnCom>120</vUnCom><cEANTrib>${cEANTrib}</cEANTrib><uTrib>UN</uTrib><qTrib>${qTrib}</qTrib>` });
    return { ...read, gtin: cEAN };
  };
  assert.equal(stockBarcode(item('17891234567892', '7891234567895', 24), 12), '7891234567895');
  assert.equal(stockBarcode(item('17891234567892', '7891234567895', 24), 1), '17891234567892', 'a loja vende a caixa fechada');
  assert.equal(stockBarcode(item('17891234567892', '7891234567895', 24), 6), '', 'a loja disse outra divisão: o código não é dessa embalagem');
  assert.equal(stockBarcode(item('17891234567892', '17891234567892', 24), 12), '', 'o fornecedor repetiu o código da caixa');
  assert.equal(stockBarcode(item('', '7891234567895', 2), 1), '7891234567895');
});

test('custo que dobra ou cai pela metade vira pergunta; variação comum de preço, não', () => {
  const item = firstItem({ unit: 'CX' });
  assert.deepEqual([costJumpQuestion(item, 12, 10), costJumpQuestion(item, 6, 10), costJumpQuestion(item, 12, 0), costJumpQuestion(item, 0, 10)], Array(4).fill(undefined));
  assert.match(costJumpQuestion(item, 120, 10)!.replace(/\s/g, ' '), /passou de R\$ 10,00 para R\$ 120,00 por unidade.*vêm em 1 CX/);
  assert.match(costJumpQuestion(item, 5, 10)!, /Confira quantas unidades/);
});

test('lote contado em unidades é convertido para a embalagem da nota', () => {
  const prod = (a: number, b: number) =>
    `<vUnCom>240.00</vUnCom><vProd>480.00</vProd><qTrib>24</qTrib><rastro><nLote>A</nLote><qLote>${a}</qLote><dVal>2027-05-01</dVal></rastro><rastro><nLote>B</nLote><qLote>${b}</qLote><dVal>2027-06-01</dVal></rastro>`;
  assert.deepEqual(firstItem({ unit: 'CX', qty: 2, prod: prod(12, 12) }).batches.map((l) => l.quantity), [1, 1]);
  assert.deepEqual(firstItem({ unit: 'CX', qty: 2, prod: prod(1, 1) }).batches.map((l) => l.quantity), [1, 1]);
  assert.throws(() => firstItem({ unit: 'CX', qty: 2, prod: prod(1, 4) }), /diverge da quantidade/);
});

test('ICMS-ST: o que a nota prova e o que ela não prova', () => {
  const read = (icms: string, supplierUf = 'SP') => readPurchaseTaxes(firstItem({ icms }), { supplierUf, storeUf: 'SP', group: 'acessorios' });
  const simple = (cst: string) => `<ICMSX><orig>0</orig><CST>${cst}</CST></ICMSX>`;
  assert.equal(read(ST).stPaid, true);
  assert.equal(read(ST, 'MG').stPaid, true);
  assert.equal(read(simple('60')).stPaid, true);
  assert.equal(read(simple('00')).stPaid, false);
  const elsewhere = read(simple('60'), 'MG');
  assert.equal(elsewhere.stPaid, undefined);
  assert.match(elsewhere.notices[0], /estado do fornecedor \(MG\)/);
  assert.deepEqual([read(simple('00'), 'MG').stPaid, read(simple('40')).stPaid], [undefined, undefined]);
});

test('origem, CEST e PIS/COFINS do fornecedor', () => {
  const read = (over: Partial<ParsedNfeItem>, taxes: Partial<ParsedNfeItem['taxes']> = {}) => {
    const item = firstItem({});
    return readPurchaseTaxes({ ...item, ...over, taxes: { ...item.taxes, ...taxes } }, { supplierUf: 'SP', storeUf: 'SP', group: 'medicamento_vet' });
  };
  assert.deepEqual(['0', '1', '3', '6'].map((origin) => read({}, { origin }).origin), ['0', '2', '3', '7']);
  assert.equal(read({ ncm: '30049099', cest: '1300100' }).cest, '');
  assert.equal(read({ ncm: '33051000', cest: '2001700' }).cest, '2001700');
  assert.deepEqual(read({ ncm: '30049099' }, { pisCofinsSituation: '04' }).notices, []);
  assert.match(read({ ncm: '23091000' }, { pisCofinsSituation: '04' }).notices[0], /diferente do que a lei prevê/);
});
