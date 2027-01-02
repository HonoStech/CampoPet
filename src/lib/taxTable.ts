/** Entrada dos produtos já cadastrados na tabela de impostos, e o que muda na nota de cada um. */
import type { Product, TaxAudit, TaxAuditFinding, TaxChoice, TaxImpact, TaxProductNote, TaxRegime, TaxSetup } from '../types/domain.ts';
import { getCalendarDateSaoPaulo } from './fiscalAutomation.ts';
import { ibsCbsReductionPercent, isTaxCollected } from './ibsCbsRates.ts';
import {
  benefitDoubts,
  cleanTaxChoice,
  describeItemTaxes,
  digitsOf,
  FARM_INPUT_CLASS,
  FULL_TAX_CLASS,
  isHumanHygieneNcm,
  lawPisCofins,
  percentLabel,
  productItemTaxes,
  resolveItemTaxes,
  SIMPLES_ONLY_CSOSN,
  singlePhaseWarning,
  SPECIAL_SITUATIONS,
  ST_FROM_OLD_RECORD,
  TAX_GROUPS,
  taxGroupsForNcm,
  typedItemTaxes,
} from './itemTaxes.ts';

type TableFields = Pick<Product, 'taxByTable' | 'taxChoice' | 'stPaid' | 'stPaidFrom'>;

const TABLE_CFOPS = new Set(['5102', '5405']);
/** Alíquotas de venda entre estados. A rotina antiga as copiava da nota do fornecedor para o cadastro. */
const INTERSTATE_RATES = new Set([4, 7, 12]);
const MAX_LISTED = 50;

const isLeftoverCsosn = (product: Product, regime: TaxRegime) =>
  regime === 'regime_regular' && SIMPLES_ONLY_CSOSN.has(digitsOf(product.csosn));

/** O que a loja escreveu e a tabela não tem como saber vira ajuste do próprio produto. */
export function joinTaxTable(product: Product, setup: TaxSetup): { fields: TableFields; notices: string[] } | { outside: string } {
  const { regime } = setup;
  const typed = typedItemTaxes(product, regime);
  if (!TABLE_CFOPS.has(typed.cfop)) return { outside: `Usa o CFOP ${typed.cfop}, que a tabela não produz.` };
  const ncm = digitsOf(product.ncm);
  const fields: TableFields = { taxByTable: true };
  const choice: TaxChoice = {};
  const notices: string[] = [];
  const { situation } = typed;
  if (isLeftoverCsosn(product, regime)) {
    notices.push(`O cadastro tinha o CSOSN ${digitsOf(product.csosn)}, que só vale no Simples. A nota passa a seguir a tabela.`);
  } else if (SPECIAL_SITUATIONS[regime].includes(situation)) choice.situation = situation;
  else if (situation === '500' || situation === '60') {
    if (!product.stPaid) Object.assign(fields, { stPaid: true, stPaidFrom: ST_FROM_OLD_RECORD });
  }
  else if (situation === '40') choice.icms = 'isento';
  else if (situation === '20') choice.icms = 'reduzida';
  else if (regime !== 'mei' && situation !== '102' && situation !== '00') {
    return { outside: `Usa o ${regime === 'regime_regular' ? 'CST' : 'CSOSN'} ${situation}, que a tabela não produz.` };
  }

  const table = resolveItemTaxes({ ...product, ...fields, taxChoice: { ncm, ...choice } }, setup);
  if (typed.icmsPercent && table.icmsPercent && typed.icmsPercent !== table.icmsPercent) {
    if (INTERSTATE_RATES.has(typed.icmsPercent)) {
      notices.push(
        `O cadastro tinha ICMS de ${percentLabel(typed.icmsPercent)}, comum em venda entre estados. A tabela usa ${percentLabel(table.icmsPercent)}.`,
      );
    } else if (cleanTaxChoice({ icmsPercent: typed.icmsPercent }, ncm, regime).problems.length === 0) {
      choice.icmsPercent = typed.icmsPercent;
    }
  }
  // Xampu e higiene marcados como monofásicos não levam a marca para a tabela, que avisa e pergunta se é de uso humano.
  if (typed.pisCofins === 'monofasico' && table.pisCofins !== 'monofasico' && !isHumanHygieneNcm(ncm)) {
    if (cleanTaxChoice({ pisCofins: 'monofasico' }, ncm, regime).problems.length === 0) choice.pisCofins = 'monofasico';
    else notices.push('O cadastro dizia PIS e COFINS monofásicos, mas o NCM não está na lista da lei.');
  }
  const classTrib = typed.ibsCbsClass;
  if (classTrib === FARM_INPUT_CLASS) {
    if (table.ibsCbsClass === FULL_TAX_CLASS && table.group && TAX_GROUPS[table.group].asksPurpose) choice.purpose = 'producao';
  } else if (classTrib && classTrib !== FULL_TAX_CLASS && classTrib !== table.ibsCbsClass && ibsCbsReductionPercent(classTrib) !== undefined) {
    choice.ibsCbsClass = classTrib;
  }
  if (ncm.length === 8 && Object.keys(choice).length > 0) fields.taxChoice = { ncm, ...choice };
  // O ajuste de antes foi feito para outros códigos.
  else if (product.taxChoice) fields.taxChoice = undefined;
  return { fields, notices };
}

/** `includeTyped`: também entram na tabela os produtos com códigos digitados. */
export function taxTableImpact(products: Product[], current: TaxSetup | null, next: TaxSetup, includeTyped: boolean): TaxImpact {
  const pending: TaxProductNote[] = [];
  const review: TaxProductNote[] = [];
  const outside: TaxProductNote[] = [];
  const changes = new Map<string, TaxImpact['changes'][number]>();
  let typedTotal = 0;
  let changedTotal = 0;
  for (const product of [...products].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'))) {
    const { id, name, cest, origin, taxByTable, taxChoice, stPaid, stPaidFrom } = product;
    const note = (text: string) => ({ id, name, ncm: digitsOf(product.ncm), cest, origin, taxByTable, taxChoice, stPaid, stPaidFrom, text });
    let joined: ReturnType<typeof joinTaxTable> = { fields: {}, notices: [] };
    if (!product.taxByTable) {
      if (includeTyped) joined = joinTaxTable(product, next);
      if (!includeTyped || 'outside' in joined) {
        typedTotal += 1;
        if ('outside' in joined) outside.push(note(joined.outside));
        continue;
      }
    }
    const { fields, notices } = joined as Exclude<typeof joined, { outside: string }>;
    const taxes = resolveItemTaxes({ ...product, ...fields }, next);
    if (taxes.missing.length > 0) {
      pending.push(note(`Falta ${taxes.missing.join(' e ')}.`));
      continue;
    }
    if (notices.length + taxes.notices.length > 0) review.push(note([...notices, ...taxes.notices].join(' ')));

    const old = productItemTaxes(product, current, next.regime);
    const before = old ? describeItemTaxes(old, product.taxByTable && current ? current.regime : next.regime) : 'Sem impostos definidos';
    const after = describeItemTaxes(taxes, next.regime);
    if (before === after) continue;
    changedTotal += 1;
    const key = `${before}\n${after}`;
    const group = changes.get(key) ?? { before, after, count: 0, names: [] };
    group.count += 1;
    if (group.names.length < 5) group.names.push(product.name);
    changes.set(key, group);
  }
  return {
    byTableTotal: products.length - typedTotal,
    typedTotal,
    changedTotal,
    changes: [...changes.values()].sort((a, b) => b.count - a.count).slice(0, MAX_LISTED),
    pendingTotal: pending.length,
    pending: pending.slice(0, MAX_LISTED),
    reviewTotal: review.length,
    review: review.slice(0, MAX_LISTED),
    outsideTotal: outside.length,
    outside: outside.slice(0, MAX_LISTED),
  };
}

type Doubts = { alerts: string[]; notes: string[] };

/** Códigos digitados no cadastro contra as listas da lei. */
function typedDoubts(product: Product, regime: TaxRegime): Doubts {
  const ncm = digitsOf(product.ncm);
  if (ncm.length !== 8) return { alerts: ['Falta o NCM de 8 dígitos. Sem ele, a nota não sai.'], notes: [] };
  const typed = typedItemTaxes(product, regime);
  const alerts: string[] = [];
  const notes: string[] = [];
  const isStPaid = typed.situation === '500' || typed.situation === '60';
  if (isStPaid && typed.cest.length !== 7) {
    alerts.push('Está como ICMS-ST já pago, mas falta o CEST de 7 dígitos. A SEFAZ recusa a nota.');
  }
  if (isLeftoverCsosn(product, regime)) {
    alerts.push(`Está com o CSOSN ${digitsOf(product.csosn)}, que só vale no Simples. Sem o CST certo, a nota não sai.`);
  }
  if (regime === 'regime_regular') {
    if (typed.situation === '20') {
      alerts.push('Está com CST 20 (base reduzida), que o cadastro digitado não calcula. Passe este produto para a tabela de impostos.');
    }
    if (['00', '20', '90'].includes(typed.situation) && !(typeof typed.icmsPercent === 'number' && typed.icmsPercent > 0)) {
      alerts.push(`Está com CST ${typed.situation}, mas falta a alíquota de ICMS. Sem ela, a nota não sai.`);
    }
    if (!typed.ibsCbsClass) {
      alerts.push('Falta a classificação do IBS e da CBS (cClassTrib). Sem ela, a nota do regime regular não sai.');
    } else if (ibsCbsReductionPercent(typed.ibsCbsClass) === undefined) {
      alerts.push(`A classificação ${typed.ibsCbsClass} do IBS e da CBS ainda não é calculada pelo sistema. Confirme com o contador.`);
    }
  }
  if (regime === 'mei') return { alerts, notes };
  if (isStPaid && typed.cest.length === 7) notes.push('Está como ICMS-ST já pago pelo código digitado. Confirme com o contador se o estado ainda cobra ST deste produto.');
  const group = taxGroupsForNcm(ncm)[0];
  const law = lawPisCofins(ncm, group);
  // No regime regular, o PIS e a COFINS acabam quando a CBS passa a ser cobrada.
  const hasPisCofins = !(regime === 'regime_regular' && isTaxCollected(getCalendarDateSaoPaulo()));
  // No Simples, alíquota zero não diminui o DAS: não há o que conferir.
  alerts.push(...benefitDoubts(ncm, group, regime === 'regime_regular' ? typed.pisCofins : 'tributado', typed.ibsCbsClass));
  const warning = typed.pisCofins === 'monofasico' ? singlePhaseWarning(ncm) : '';
  if (warning) {
    alerts.push(warning);
  } else if (hasPisCofins && typed.pisCofins === 'tributado' && law === 'monofasico') {
    notes.push('Pela Lei 10.147/2000, a indústria já pagou o PIS e a COFINS deste NCM. Confirme com o contador para não pagar de novo.');
  } else if (hasPisCofins && typed.pisCofins === 'tributado' && law === 'aliquota_zero' && regime === 'regime_regular') {
    notes.push('A Lei 10.925/2004 dá alíquota zero de PIS e COFINS para este NCM. Confirme com o contador.');
  }
  return { alerts, notes };
}

/** O que impede a nota de cada produto e o que vale perguntar ao contador, pelas mesmas regras que a emissão usa. */
export function auditTaxes(products: Product[], setup: TaxSetup | null, problem: string, regime: TaxRegime): TaxAudit {
  const validSetup = problem ? null : setup;
  const findings: TaxAuditFinding[] = [];
  let monofasicoCount = 0;
  let waitsTable = false;
  for (const product of products) {
    const taxes = productItemTaxes(product, validSetup, regime);
    if (taxes?.pisCofins === 'monofasico') monofasicoCount += 1;
    if (!taxes) waitsTable = true;
    const { alerts, notes }: Doubts = !product.taxByTable
      ? typedDoubts(product, regime)
      : { alerts: taxes?.missing.length ? [`Falta ${taxes.missing.join(' e ')}. Sem isso, a nota não sai.`] : [], notes: taxes?.notices ?? [] };
    const add = (severity: TaxAuditFinding['severity']) => (finding: string) =>
      findings.push({ productId: product.id, productName: product.name, ncm: digitsOf(product.ncm), severity, finding });
    alerts.forEach(add('alerta'));
    notes.forEach(add('info'));
  }
  const order = (f: TaxAuditFinding) => (f.severity === 'alerta' ? 0 : 1);
  findings.sort((a, b) => order(a) - order(b) || a.productName.localeCompare(b.productName, 'pt-BR'));
  return { auditedProductsCount: products.length, monofasicoCount, problem: waitsTable ? problem : '', findings };
}
