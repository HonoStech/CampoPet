import assert from 'node:assert/strict';
import test from 'node:test';
import type { Product, TaxChoice, TaxRegime, TaxSetup, TaxSetupDraft } from '../../types/domain.ts';
import {
  activeTaxSetup,
  cestOptions,
  cleanTaxChoice,
  cleanTaxSetupDraft,
  describeItemTaxes,
  lawPisCofins,
  productItemTaxes,
  resolveItemTaxes,
  singlePhaseWarning,
  suggestTaxSetup,
  taxGroupsForNcm,
  taxSetupProblem,
  TAX_GROUP_KEYS,
  type TaxFacts,
} from '../itemTaxes.ts';

const setup = (regime: TaxRegime, change: (draft: TaxSetupDraft) => void = () => {}): TaxSetup => {
  const draft = suggestTaxSetup();
  if (regime === 'regime_regular') Object.assign(draft, { profit: 'presumido', icmsPercent: 18 });
  change(draft);
  return {
    ...draft,
    version: 1,
    cnpj: '11222333000181',
    uf: 'SP',
    regime,
    confirmedAt: '2026-12-27T12:00:00.000Z',
    confirmedByName: 'Dona da Loja',
    reviewBy: '2027-06-27',
    hash: 'h',
  };
};
const product = (ncm: string, extra: Partial<TaxFacts> = {}): TaxFacts => ({ ncm, cest: '', origin: '0', ...extra });

test('o NCM leva cada produto do ramo à categoria certa', () => {
  const first = (ncm: string) => taxGroupsForNcm(ncm)[0];
  assert.deepEqual(
    ['23091000', '23099090', '30049099', '30024200', '38089199', '33051000', '12099100', '10059010', '42010090', '01061900', '30051090'].map(first),
    ['racao_pet', 'racao_producao', 'medicamento_vet', 'vacina_vet', 'domissanitario', 'higiene_pet', 'semente_adubo', 'grao_alimento', 'acessorios', 'animal_vivo', 'geral'],
  );
  // Milho para plantar e milho para alimentar têm códigos diferentes.
  assert.equal(first('10051000'), 'semente_adubo');
  assert.deepEqual(taxGroupsForNcm('2309100'), []);
  assert.deepEqual(taxGroupsForNcm(''), []);
});

test('PIS/COFINS pela lei: medicamento é monofásico, vacina e adubo são alíquota zero, ração é tributada', () => {
  const kind = (ncm: string) => lawPisCofins(ncm, taxGroupsForNcm(ncm)[0]);
  assert.deepEqual(['30049099', '30039099'].map(kind), ['monofasico', 'monofasico']);
  assert.deepEqual(['30024200', '31052000', '12099100', '10051000', '01051110'].map(kind), Array(5).fill('aliquota_zero'));
  assert.deepEqual(['23091000', '23099090', '38089199', '30049046', '33061000', '42010090'].map(kind), Array(6).fill('tributado'));
  assert.equal(lawPisCofins('38089329', 'defensivo_agro'), 'aliquota_zero');
});

test('Simples: tributado normal, com ST provada pela compra e com ST respondida pela loja', () => {
  const table = setup('simples_nacional');
  const plain = resolveItemTaxes(product('23091000'), table);
  assert.deepEqual([plain.situation, plain.cfop, plain.pisCofins, plain.ibsCbsClass, plain.missing], ['102', '5102', 'tributado', '000001', []]);
  const proven = resolveItemTaxes(product('23091000', { stPaid: true }), table);
  // O NCM só tem um CEST possível, então ele é preenchido sozinho.
  assert.deepEqual([proven.situation, proven.cfop, proven.cest, proven.missing], ['500', '5405', '2200100', []]);
  const answered = setup('simples_nacional', (d) => { d.groups.higiene_pet.icms = 'st_paga'; });
  const shampoo = resolveItemTaxes(product('33059000'), answered);
  assert.deepEqual(shampoo.missing, ['o CEST, obrigatório com ICMS-ST']);
  assert.equal(cestOptions('33059000').length, 3);
  assert.deepEqual(resolveItemTaxes(product('33059000', { cest: '2002100' }), answered).missing, []);
  // A loja respondeu "não": a prova de uma compra não muda a resposta.
  const never = setup('simples_nacional', (d) => { d.groups.racao_pet.icms = 'normal'; });
  assert.equal(resolveItemTaxes(product('23091000', { stPaid: true }), never).situation, '102');
});

test('regime regular: alíquota interna, base reduzida, isenção e PIS/COFINS do tipo de lucro', () => {
  const full = resolveItemTaxes(product('23091000'), setup('regime_regular'));
  assert.deepEqual([full.situation, full.icmsPercent, full.pisPercent, full.cofinsPercent], ['00', 18, 0.65, 3]);
  const real = setup('regime_regular', (d) => { d.profit = 'real'; d.fcpPercent = 2; });
  assert.deepEqual([resolveItemTaxes(product('42010090'), real).pisPercent, resolveItemTaxes(product('42010090'), real).fcpPercent], [1.65, 2]);
  assert.deepEqual([resolveItemTaxes(product('30049099'), real).pisCofins, resolveItemTaxes(product('30049099'), real).cofinsPercent], ['monofasico', 0]);
  const reduced = setup('regime_regular', (d) => { Object.assign(d.groups.racao_producao, { purpose: 'producao', icms: 'reduzida', icmsReductionPercent: 60, cBenef: 'SP020410' }); });
  const feed = resolveItemTaxes(product('23099090'), reduced);
  assert.deepEqual([feed.situation, feed.icmsPercent, feed.icmsReductionPercent, feed.cBenef, feed.ibsCbsClass], ['20', 18, 60, 'SP020410', '200038']);
  const exempt = setup('regime_regular', (d) => { d.groups.semente_adubo.icms = 'isento'; });
  const seed = resolveItemTaxes(product('12099100'), exempt);
  assert.deepEqual([seed.situation, seed.icmsPercent, seed.pisCofins], ['40', undefined, 'aliquota_zero']);
  assert.match(seed.notices.join(), /cBenef/);
  assert.deepEqual(resolveItemTaxes(product('42010090'), setup('regime_regular', (d) => { delete d.icmsPercent; })).missing, ['a alíquota interna de ICMS']);
});

test('MEI usa sempre os mesmos códigos e nenhum imposto', () => {
  const taxes = resolveItemTaxes(product('30049099', { stPaid: true }), setup('mei'));
  assert.deepEqual([taxes.situation, taxes.cfop, taxes.pisCofins, taxes.ibsCbsClass, taxes.missing], ['102', '5102', 'tributado', '', []]);
});

test('ordem: ajuste do produto, regra do NCM, tabela da categoria e, sem resposta, pendente', () => {
  const table = setup('simples_nacional', (d) => { d.ncmRules = [{ ncm: '42010090', icms: 'st_paga', cest: '2806300' }]; });
  const byNcm = resolveItemTaxes(product('42010090'), table);
  assert.deepEqual([byNcm.source, byNcm.situation], ['ncm', '500']);
  const own = resolveItemTaxes(product('42010090', { taxChoice: { ncm: '42010090', icms: 'normal' } }), table);
  assert.deepEqual([own.source, own.situation, own.cest], ['produto', '102', '2806300']);
  assert.deepEqual([resolveItemTaxes(product('42010000'), table).source, resolveItemTaxes(product('42010000'), table).situation], ['tabela', '102']);
  assert.deepEqual(resolveItemTaxes(product('123'), table).missing, ['o NCM de 8 dígitos']);
  // Ajuste feito para outro NCM não vale mais: a tabela volta a decidir e a tela avisa.
  const moved = resolveItemTaxes(product('42010000', { taxChoice: { ncm: '42010090', icms: 'st_paga' } }), table);
  assert.deepEqual([moved.source, moved.situation], ['tabela', '102']);
  assert.match(moved.notices.join(), /NCM mudou/);
});

test('dúvida que não reduz imposto vira aviso, e a resposta da loja resolve', () => {
  const table = setup('simples_nacional');
  const medicine = resolveItemTaxes(product('30049099'), table);
  assert.equal(medicine.ibsCbsClass, '000001');
  assert.match(medicine.notices.join(), /criação ou para animal de estimação/);
  const cattle = resolveItemTaxes(product('30049099', { taxChoice: { ncm: '30049099', purpose: 'producao' } }), table);
  assert.deepEqual([cattle.ibsCbsClass, cattle.notices], ['200038', []]);
  const insecticide = resolveItemTaxes(product('38089199'), table);
  assert.deepEqual([insecticide.group, insecticide.ibsCbsClass, insecticide.pisCofins], ['domissanitario', '000001', 'tributado']);
  assert.match(insecticide.notices.join(), /mais de uma categoria/);
  const crop = resolveItemTaxes(product('38089199', { taxChoice: { ncm: '38089199', group: 'defensivo_agro' } }), table);
  assert.deepEqual([crop.ibsCbsClass, crop.pisCofins, crop.notices], ['200038', 'aliquota_zero', []]);
});

test('a loja pode ignorar a lista da lei em uma categoria', () => {
  const table = setup('simples_nacional', (d) => { d.groups.medicamento_vet.ignorePisCofinsList = true; });
  assert.equal(resolveItemTaxes(product('30049099'), table).pisCofins, 'tributado');
});

test('xampu e higiene de animal não são monofásicos: sai tributado, com aviso, e a loja responde se é de uso humano', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-02-28T15:00:00Z') });
  const table = setup('simples_nacional');
  for (const ncm of ['33030020', '33049990', '33051000', '33059000', '33079000', '34012010', '96032100']) {
    const taxes = resolveItemTaxes(product(ncm), table);
    assert.equal(taxes.pisCofins, 'tributado', ncm);
    assert.match(taxes.notices.join(), /higiene de animal não é monofásica/, ncm);
  }
  const answer = (pisCofins: 'tributado' | 'monofasico') => resolveItemTaxes(product('33051000', { taxChoice: { ncm: '33051000', pisCofins } }), table);
  assert.deepEqual([answer('tributado').pisCofins, answer('tributado').notices], ['tributado', []]);
  assert.equal(answer('monofasico').pisCofins, 'monofasico');
  assert.match(answer('monofasico').notices.join(), /pagando menos/);
  // Em 01/03/2027 o PIS e a COFINS acabam no regime regular. No Simples, o aviso continua.
  const hasNotice = (regime: TaxRegime) => /higiene de animal/.test(resolveItemTaxes(product('33051000'), setup(regime)).notices.join());
  assert.deepEqual([hasNotice('regime_regular'), hasNotice('simples_nacional')], [true, true]);
  t.mock.timers.setTime(Date.parse('2027-03-01T15:00:00Z'));
  assert.deepEqual([hasNotice('regime_regular'), hasNotice('simples_nacional')], [false, true]);
});

test('a marca de monofásico no cadastro avisa na hora quando o NCM não permite', () => {
  for (const ncm of ['23091000', '2309.90.90', '30024210', '42010090']) assert.match(singlePhaseWarning(ncm), /não está na lista/, ncm);
  assert.match(singlePhaseWarning('33051000'), /higiene de animal/);
  assert.deepEqual(['30049099', '30024129', '2309', ''].map(singlePhaseWarning), ['', '', '', '']);
});

test('vacina veterinária nunca é monofásica, nem quando o ajuste antigo dizia isso', () => {
  for (const ncm of ['30024200', '30024210', '30023090']) {
    assert.match(cleanTaxChoice({ pisCofins: 'monofasico' }, ncm, 'simples_nacional').problems.join(), /não está na lista/, ncm);
  }
  assert.deepEqual(cleanTaxChoice({ pisCofins: 'monofasico' }, '30024129', 'simples_nacional').problems, [], 'vacina humana continua em dúvida');
  const saved = resolveItemTaxes(product('30024210', { taxChoice: { ncm: '30024210', pisCofins: 'monofasico' } }), setup('simples_nacional'));
  assert.equal(saved.pisCofins, 'aliquota_zero');
  assert.match(saved.notices.join(), /o ajuste deixou de valer/);
});

test('o MEI não configura nada: a tabela dele já vem pronta', () => {
  const store = { cnpj: '11222333000181', uf: 'SP', regime: 'mei' as const };
  const { setup: fixed, problem } = activeTaxSetup(null, store);
  assert.equal(problem, '');
  assert.deepEqual([fixed?.regime, fixed?.version, fixed?.newProducts], ['mei', 0, { active: false }]);
  assert.equal(activeTaxSetup(setup('simples_nacional'), store).problem, '', 'a tabela do regime anterior não atrapalha');
  assert.equal(activeTaxSetup(setup('mei'), store).setup?.version, 1);
  assert.match(activeTaxSetup(null, { ...store, regime: 'simples_nacional' }).problem, /ainda não confirmou/);
});

test('mudar regime, estado ou CNPJ anula a tabela', () => {
  const table = setup('simples_nacional');
  const store = { cnpj: '11222333000181', uf: 'SP', regime: 'simples_nacional' as const };
  assert.equal(taxSetupProblem(table, store), '');
  assert.match(taxSetupProblem(null, store), /ainda não confirmou/);
  assert.match(taxSetupProblem(table, { ...store, regime: 'regime_regular' }), /regime/);
  assert.match(taxSetupProblem(table, { ...store, uf: 'MG' }), /estado/);
  assert.match(taxSetupProblem(table, { ...store, cnpj: '99888777000166' }), /CNPJ/);
});

test('ajustes impossíveis são recusados', () => {
  const problems = (choice: Record<string, unknown>, ncm: string, regime: TaxRegime = 'simples_nacional') => cleanTaxChoice(choice, ncm, regime).problems.join(' ');
  assert.match(problems({ pisCofins: 'monofasico' }, '23091000'), /monofásicos/);
  assert.match(problems({ ibsCbsClass: '200038' }, '23091000'), /não vale para animal de estimação/);
  assert.match(problems({ ibsCbsClass: '200038', purpose: 'pet' }, '30049099'), /não vale para animal de estimação/);
  assert.match(problems({ ibsCbsClass: '515001' }, '30049099'), /ainda não calcula/);
  assert.match(problems({ icms: 'isento' }, '12099100'), /só existem no regime regular/);
  assert.match(problems({ situation: '202' }, '23091000'), /não existe para o regime/);
  assert.match(problems({ situation: '00' }, '23091000'), /não existe para o regime/);
  assert.match(problems({ icms: 'reduzida' }, '23099090', 'regime_regular'), /quanto a base/);
  assert.match(problems({ icmsPercent: 0 }, '23099090', 'regime_regular'), /maior que 0%/);
  assert.match(problems({ cest: '123' }, '23091000'), /7 dígitos/);
  assert.match(problems({ purpose: 'pet' }, ''), /NCM de 8 dígitos/);
  const ok: TaxChoice = { icms: 'reduzida', icmsPercent: 18, icmsReductionPercent: 41.67, cBenef: 'SP020410', purpose: 'producao' };
  assert.deepEqual(cleanTaxChoice({ ...ok, extra: 'ignorado' }, '23099090', 'regime_regular'), { choice: ok, problems: [] });
});

test('os códigos em uma linha: o que a loja lê é o que sai na nota, em cada data', () => {
  const real = setup('regime_regular', (draft) => Object.assign(draft, { profit: 'real', icmsPercent: 20, fcpPercent: 2 }));
  const collar = resolveItemTaxes(product('42010090'), real);
  assert.equal(
    describeItemTaxes(collar, 'regime_regular', '2027-02-28'),
    'CST 00 · CFOP 5102 · ICMS 20% + 2% do fundo de pobreza · PIS/COFINS tributado (1,65% e 7,6%) · IBS/CBS 000001',
  );
  // A partir de 01/03/2027 a CBS toma o lugar do PIS e da COFINS.
  assert.equal(describeItemTaxes(collar, 'regime_regular', '2027-03-01'), 'CST 00 · CFOP 5102 · ICMS 20% + 2% do fundo de pobreza · IBS/CBS 000001');
  // No Simples, a nota só passa a informar o IBS e a CBS nessa mesma data.
  const simple = resolveItemTaxes(product('42010090'), setup('simples_nacional'));
  assert.equal(describeItemTaxes(simple, 'simples_nacional', '2027-02-28'), 'CSOSN 102 · CFOP 5102 · PIS/COFINS tributado');
  assert.equal(describeItemTaxes(simple, 'simples_nacional', '2027-03-01'), 'CSOSN 102 · CFOP 5102 · PIS/COFINS tributado · IBS/CBS 000001');
  assert.equal(describeItemTaxes(resolveItemTaxes(product('42010090'), setup('mei')), 'mei'), 'CSOSN 102 · CFOP 5102');
});

test('produto digitado usa os códigos do cadastro; o da tabela, sem tabela, não tem imposto', () => {
  const typed = (data: Partial<Product>, regime: TaxRegime = 'simples_nacional') => productItemTaxes({ ...product('42010090'), ...data } as Product, null, regime)!;
  assert.equal(productItemTaxes({ ...product('42010090'), taxByTable: true } as Product, null, 'simples_nacional'), null);
  assert.equal(productItemTaxes({ ...product('42010090'), taxByTable: true } as Product, setup('simples_nacional'), 'simples_nacional')?.situation, '102');
  assert.deepEqual([typed({ csosn: '500', cfop: '1403' }).cfop, typed({ csosn: '500' }, 'regime_regular').situation], ['5405', '60']);
  const regular = typed({ csosn: '00', icmsPercent: 18 }, 'regime_regular');
  assert.deepEqual([regular.icmsPercent, regular.pisPercent, regular.cofinsPercent], [18, 0.65, 3], 'sem alíquota digitada, a nota usa a do lucro presumido');
  assert.equal(typed({ csosn: '00', pisPercent: 0, cofinsPercent: 0 }, 'regime_regular').pisCofins, 'aliquota_zero');
  assert.equal(typed({ monofasicoPisCofins: true, pisPercent: 0, cofinsPercent: 0 }).pisCofins, 'monofasico');
});

test('a primeira configuração só passa com todas as respostas do regime', () => {
  const answers = suggestTaxSetup();
  assert.deepEqual(cleanTaxSetupDraft(answers, 'simples_nacional'), { draft: answers, problems: [] });
  const regular = cleanTaxSetupDraft(answers, 'regime_regular').problems.join(' ');
  assert.match(regular, /lucro presumido ou do lucro real/);
  assert.match(regular, /alíquota interna de ICMS/);
  assert.equal(cleanTaxSetupDraft({}, 'simples_nacional').problems.length, TAX_GROUP_KEYS.length);
  const repeated = cleanTaxSetupDraft({ ...answers, ncmRules: [{ ncm: '42010090', icms: 'normal' }, { ncm: '42010090', icms: 'normal' }] }, 'simples_nacional');
  assert.match(repeated.problems.join(' '), /duas regras/);
  assert.match(cleanTaxSetupDraft({ ...answers, newProducts: { active: true } }, 'simples_nacional').problems.join(' '), /margem/);
  assert.match(cleanTaxSetupDraft({ ...answers, accountantName: 'Ana' }, 'simples_nacional').problems.join(' '), /CRC/);
  // No Simples, alíquota e lucro digitados por engano não entram na tabela.
  assert.equal(cleanTaxSetupDraft({ ...answers, icmsPercent: 18, profit: 'real' }, 'simples_nacional').draft.icmsPercent, undefined);
  assert.equal(
    cleanTaxSetupDraft({ ...answers, excludeIbsCbsFromIcmsBase: true, icmsBaseProcessNumber: '0000000-00.2026.8.26.0000' }, 'simples_nacional')
      .draft.excludeIbsCbsFromIcmsBase,
    undefined,
  );
  // No regime regular, exclusão da base do ICMS em 2027 é opcional e valida o processo quando informado.
  const regularBase = { ...answers, profit: 'presumido', icmsPercent: 18 };
  assert.equal(cleanTaxSetupDraft(regularBase, 'regime_regular').draft.excludeIbsCbsFromIcmsBase, undefined);
  const optOut = cleanTaxSetupDraft(
    { ...regularBase, excludeIbsCbsFromIcmsBase: true, icmsBaseProcessNumber: ' 0000000-00.2026.8.26.0000 ' },
    'regime_regular',
  );
  assert.deepEqual(optOut.problems, []);
  assert.equal(optOut.draft.excludeIbsCbsFromIcmsBase, true);
  assert.equal(optOut.draft.icmsBaseProcessNumber, '0000000-00.2026.8.26.0000');
  const badProc = cleanTaxSetupDraft(
    { ...regularBase, excludeIbsCbsFromIcmsBase: true, icmsBaseProcessNumber: '12' },
    'regime_regular',
  );
  assert.match(badProc.problems.join(' '), /processo/);
  const badChars = cleanTaxSetupDraft(
    { ...regularBase, excludeIbsCbsFromIcmsBase: true, icmsBaseProcessNumber: 'proc <script>' },
    'regime_regular',
  );
  assert.match(badChars.problems.join(' '), /processo/);
});

test('a nota de compra sem ST vence a resposta geral da categoria, mas não o ajuste do produto', () => {
  const table = setup('regime_regular', (d) => { d.groups.racao_pet.icms = 'st_paga'; });
  const taxes = (extra: Partial<TaxFacts>) => resolveItemTaxes(product('23091000', extra), table);
  assert.deepEqual([taxes({}).situation, taxes({ stPaid: true }).situation], ['60', '60']);
  const disproved = taxes({ stPaid: false });
  assert.deepEqual([disproved.situation, disproved.cfop, disproved.icmsPercent], ['00', '5102', 18]);
  assert.match(disproved.notices.join(), /última compra deste produto veio sem ST/);
  assert.equal(taxes({ stPaid: false, taxChoice: { ncm: '23091000', icms: 'st_paga' } }).situation, '60');
  // Prova que é só o código antigo do cadastro pede conferência.
  const simples = setup('simples_nacional');
  const old = resolveItemTaxes(product('23091000', { stPaid: true, stPaidFrom: 'cadastro anterior' }), simples);
  assert.deepEqual([old.situation, old.notices.length], ['500', 1]);
  assert.deepEqual(resolveItemTaxes(product('23091000', { stPaid: true, stPaidFrom: 'NF-e 10 de Atacado' }), simples).notices, []);
});

test('fundo de pobreza por categoria, NCM e produto: zero também é resposta', () => {
  const table = setup('regime_regular', (d) => {
    d.fcpPercent = 1;
    d.groups.higiene_pet.fcpPercent = 2;
    d.ncmRules = [{ ncm: '42010090', fcpPercent: 0 }];
  });
  const fcp = (ncm: string, extra?: Partial<TaxFacts>) => resolveItemTaxes(product(ncm, extra), table).fcpPercent;
  assert.deepEqual([fcp('95030099'), fcp('33079000'), fcp('42010090')], [1, 2, undefined]);
  assert.equal(fcp('42010090', { taxChoice: { ncm: '42010090', fcpPercent: 1.5 } }), 1.5);
  assert.deepEqual(cleanTaxChoice({ fcpPercent: 0 }, '42010090', 'regime_regular'), { choice: { fcpPercent: 0 }, problems: [] });
  assert.match(cleanTaxChoice({ fcpPercent: 9 }, '42010090', 'regime_regular').problems.join(), /0% a 5%/);
});

test('benefício que o sistema não reconhece para o NCM vale, mas pede conferência', () => {
  const table = setup('regime_regular');
  const notices = (ncm: string, choice: TaxChoice) => resolveItemTaxes(product(ncm, { taxChoice: { ncm, ...choice } }), table).notices.join(' ');
  assert.match(notices('42010090', { pisCofins: 'aliquota_zero' }), /Lei 10.925/);
  for (const ibsCbsClass of ['200035', '200036', '200038']) assert.match(notices('42010090', { ibsCbsClass }), new RegExp(`código ${ibsCbsClass}`));
  assert.equal(notices('10059010', { ibsCbsClass: '200036' }), '');
  assert.equal(notices('33061000', { ibsCbsClass: '200035' }), '');
  // Ração de gado e de pássaro têm o mesmo código: a loja precisa dizer.
  const feed = resolveItemTaxes(product('23099010'), table);
  assert.equal(feed.ibsCbsClass, '000001');
  assert.match(feed.notices.join(), /para criação ou para animal de estimação/);
});

test('o código do benefício vale também para CST 41 e 90', () => {
  const { choice, problems } = cleanTaxChoice({ situation: '41', cBenef: 'PR800000' }, '42010090', 'regime_regular');
  assert.deepEqual([choice, problems], [{ situation: '41', cBenef: 'PR800000' }, []]);
  const taxes = resolveItemTaxes(product('42010090', { taxChoice: { ncm: '42010090', ...choice } }), setup('regime_regular'));
  assert.deepEqual([taxes.situation, taxes.cBenef], ['41', 'PR800000']);
});
