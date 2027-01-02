/**
 * Impostos por item. A loja responde uma vez, por categoria, e cada produto recebe daí os códigos da nota.
 * Vale primeiro o ajuste do próprio produto, depois a regra do NCM e por último a tabela da categoria. O que ninguém
 * respondeu fica pendente: o sistema diz o que falta e não inventa imposto. Na dúvida, usa o que não recolhe a menos.
 *
 * Fontes (docs/fiscal-fontes.md): Lei 10.147/2000, arts. 1º e 2º (monofásico); Lei 10.925/2004, art. 1º (alíquota
 * zero); LC 214/2025, arts. 135 a 138 e Anexos VIII e IX (redução de 60% do IBS e da CBS); Convênio ICMS 142/2018 (CEST).
 */
import type {
  PisCofinsKind,
  Product,
  TaxChoice,
  TaxGroupKey,
  TaxPurpose,
  TaxRegime,
  TaxSetup,
  TaxSetupDraft,
} from '../types/domain.ts';
import { getCalendarDateSaoPaulo, resolveIcmsSituationCode, resolveOutboundSaleCfop } from './fiscalAutomation.ts';
import { ibsCbsReductionPercent, isTaxCollected } from './ibsCbsRates.ts';

interface TaxGroupInfo {
  label: string;
  hint: string;
  /** Vende tanto para criação quanto para animal de estimação: a redução do IBS e da CBS depende da resposta. */
  asksPurpose?: boolean;
}

export const TAX_GROUPS: Record<TaxGroupKey, TaxGroupInfo> = {
  racao_pet: { label: 'Ração e petisco de cão e gato', hint: 'NCM 2309.10' },
  racao_producao: { label: 'Ração, farelo e sal mineral', hint: 'NCM 2309.90, 2301 a 2308 e 2501', asksPurpose: true },
  medicamento_vet: { label: 'Medicamento veterinário', hint: 'NCM 3001 a 3004', asksPurpose: true },
  vacina_vet: { label: 'Vacina veterinária', hint: 'NCM 3002.42', asksPurpose: true },
  defensivo_agro: { label: 'Defensivo agrícola', hint: 'NCM 3808 com registro no Ministério da Agricultura' },
  domissanitario: { label: 'Inseticida, raticida, limpeza e antipulgas', hint: 'NCM 3808 e 3402, para casa ou pet' },
  higiene_pet: { label: 'Xampu, higiene e tapete higiênico', hint: 'NCM 3303 a 3307, 3401 e 9619' },
  semente_adubo: { label: 'Semente, adubo e corretivo de solo', hint: 'NCM 1209, 31 e grãos para semeadura' },
  grao_alimento: { label: 'Grão e feno para alimentar', hint: 'Milho, alpiste, painço, girassol e alfafa', asksPurpose: true },
  acessorios: { label: 'Coleira, brinquedo, comedouro e areia', hint: 'NCM 4201, 9503, 3924 e 7323' },
  animal_vivo: { label: 'Animal vivo', hint: 'NCM 0101 a 0106 e 0301.1' },
  geral: { label: 'Outros produtos', hint: 'O que não está nas categorias acima' },
};

export const TAX_GROUP_KEYS = Object.keys(TAX_GROUPS) as TaxGroupKey[];

/** Códigos de grão e legume cuja descrição oficial é "para semeadura". */
const SOWING_NCM = new Set(
  `07011000 07031011 07031021 07032010 07039010 07099911 07131010 07132010 07133110 07133210 07133311 07133321
   07133391 07133410 07133510 07133910 07134010 07135010 07136010 07139010 10011100 10019100 10021000 10031000
   10041000 10051000 10061010 10071000 10081010 10082110 10082910 10083010 10084010 10085010 10086010 10089010
   12011000 12023000 12040010 12051010 12059010 12060010 12071010 12072100 12073010 12074010 12075010 12076010
   12077010 12079110 12079910`.split(/\s+/),
);

/** Quando o NCM serve a mais de uma categoria, a primeira é a que nunca recolhe a menos. */
const GROUPS_BY_NCM: Record<string, TaxGroupKey[]> = {};
const assign = (groups: TaxGroupKey[], prefixes: string) => {
  for (const prefix of prefixes.split(' ')) GROUPS_BY_NCM[prefix] = groups;
};
assign(['racao_pet'], '230910');
assign(['racao_producao'], '2301 2302 2303 2304 2305 2306 2308 2309 2501');
assign(['medicamento_vet'], '3001 3002 3003 3004');
assign(['vacina_vet'], '300242');
assign(['domissanitario', 'defensivo_agro'], '3808');
assign(['domissanitario'], '380894 3402');
assign(['higiene_pet'], '3303 3304 3305 3306 3307 3401 9619 960321');
assign(['semente_adubo'], '1209 31 38249977 2703');
assign(['geral', 'semente_adubo'], '0601 0602 2503 2510 2517 2518 2520 2521 2522');
assign(['acessorios', 'semente_adubo'], '38249979 38249989');
assign(['grao_alimento'], '10 1103 1104 1201 1202 1203 1204 1205 1206 1207 1208 1213 1214');
assign(['acessorios'], '4201 9503 3924 7323 6307 9404 6911 6912 2508 2512');
assign(['animal_vivo'], '0101 0102 0103 0104 0105 0106 03011');
assign(['geral'], '25010020');

/** Medicamento, de uso humano ou veterinário, que a indústria já pagou por toda a cadeia (Solução de Consulta Cosit 594/2017). */
const SINGLE_PHASE = /^(3001|3003|3004|30051010|300630[12]|30066000)/;
const SINGLE_PHASE_EXCEPT = new Set(['30039056', '30049046']);
/**
 * Perfumaria e higiene da mesma lei, só de uso humano: para a Receita, xampu e creme dental de animal não entram, mesmo
 * com o NCM da lista (Soluções de Consulta Cosit 113/2019 e Disit/SRRF01 1004/2022). Conta como tributado até a loja dizer.
 */
const HUMAN_HYGIENE = /^(330[3457]|34012010|96032100)/;
/**
 * O código mudou desde a lei ou depende do produto: conta como tributado até o contador dizer. A vacina veterinária
 * (3002.42, antes 3002.30) fica de fora: nunca esteve na Lei 10.147/2000. Ela tem alíquota zero, que não diminui o DAS.
 */
const SINGLE_PHASE_DOUBT = /^(3002(?!30|42)|34011190)/;

const ZERO_RATE_BY_GROUP: Partial<Record<TaxGroupKey, RegExp>> = {
  vacina_vet: /^300242/,
  defensivo_agro: /^3808/,
  semente_adubo: /^(25|31|1209|060[12])/,
};
const ZERO_RATE = /^(010511|11022000|11031300|1001|100620|100630|07133319|07133329|07133399|11062000)/;

/** Anexo IX: insumo agropecuário. */
const FARM_INPUT: Partial<Record<TaxGroupKey, RegExp>> = {
  racao_producao: /^(230[1-68]|230990|2501)/,
  medicamento_vet: /^(3004|300212|300215|30029000)/,
  vacina_vet: /^300242/,
  defensivo_agro: /^3808/,
  semente_adubo: /^(07|10|12|25|31|060[12]|382499(77|79|89))/,
  grao_alimento: /^1[012]/,
  animal_vivo: /^01051/,
};
export const FULL_TAX_CLASS = '000001';
export const FARM_INPUT_CLASS = '200038';
/** Anexo VIII cita o código sem dizer se vale para animal. */
const HYGIENE_BASKET = new Set(['34011190', '34011900', '33061000', '96032100', '38089419', '96190000']);

/** CEST de cada NCM do ramo. Nos medicamentos (3002 a 3004) todo código exclui o uso veterinário. */
const CEST_BY_NCM: Record<string, { code: string; text: string }[]> = {
  '2309': [{ code: '2200100', text: 'Ração tipo pet' }],
  '33049910': [{ code: '2001400', text: 'Cremes e loções' }],
  '33049990': [
    { code: '2001500', text: 'Cuidados da pele' },
    { code: '2001600', text: 'Protetor solar' },
  ],
  '33051000': [{ code: '2001700', text: 'Xampu' }],
  '33059000': [
    { code: '2002000', text: 'Outras preparações capilares' },
    { code: '2002100', text: 'Condicionador' },
    { code: '2002200', text: 'Tintura' },
  ],
  '33061000': [{ code: '2002300', text: 'Creme dental' }],
  '33069000': [{ code: '2002500', text: 'Outros de higiene bucal' }],
  '33071000': [{ code: '2002600', text: 'Barbear' }],
  '33072010': [
    { code: '2002700', text: 'Desodorante líquido' },
    { code: '2002701', text: 'Loção e óleo desodorante' },
    { code: '2002800', text: 'Antitranspirante líquido' },
  ],
  '33072090': [
    { code: '2002900', text: 'Outros desodorantes' },
    { code: '2002901', text: 'Outras loções desodorantes' },
    { code: '2003000', text: 'Outros antitranspirantes' },
  ],
  '33073000': [{ code: '2003100', text: 'Sais e preparações para banho' }],
  '33079000': [
    { code: '2003200', text: 'Outros de perfumaria' },
    { code: '2003201', text: 'Outros de toucador' },
  ],
  '34011190': [
    { code: '2003400', text: 'Sabonete em barra' },
    { code: '2003401', text: 'Lenço umedecido' },
  ],
  '34011900': [{ code: '2003500', text: 'Outros sabões em barra' }],
  '34012010': [{ code: '2003600', text: 'Sabonete líquido' }],
  '34012090': [
    { code: '1100200', text: 'Sabão em pó' },
    { code: '1100300', text: 'Sabão líquido para roupa' },
  ],
  '34013000': [{ code: '2003700', text: 'Limpeza da pele' }],
  '38089419': [
    { code: '1100100', text: 'Água sanitária' },
    { code: '1100200', text: 'Desinfetante em pó para roupa' },
    { code: '1100300', text: 'Desinfetante líquido para roupa' },
  ],
  '3924': [{ code: '1400500', text: 'Plástico de higiene' }],
  '39241000': [
    { code: '1400600', text: 'Utensílio de mesa não descartável' },
    { code: '1400601', text: 'Utensílio de mesa descartável' },
  ],
  '73231000': [{ code: '1101100', text: 'Esponja e palha de aço' }],
  '96032': [{ code: '2005700', text: 'Escova de cabelo e de toucador' }],
  '96032100': [{ code: '2005800', text: 'Escova de dentes' }],
  '96190000': [
    { code: '2004800', text: 'Fralda' },
    { code: '2004801', text: 'Fralda de tecido' },
    { code: '2004900', text: 'Tampão' },
    { code: '2005000', text: 'Absorvente' },
  ],
};

/** Alíquota interna geral de cada estado, conferida em 17/12/2026. É só uma dica na tela: quem confirma é a loja. */
export const GENERAL_ICMS_BY_UF: Record<string, { percent: number; fcp?: number; law: string }> = {
  AC: { percent: 19, law: 'LC 55/1997, art. 18, I' },
  AL: { percent: 20.5, fcp: 1, law: 'Lei 5.900/1996, art. 17, I, b' },
  AM: { percent: 20, law: 'LC 19/1997, art. 12, I, b' },
  AP: { percent: 18, law: 'Lei 400/1997, art. 37, III, i' },
  BA: { percent: 20.5, law: 'Lei 7.014/1996, art. 15, I' },
  CE: { percent: 20, law: 'Lei 12.670/1996, art. 44, I, c' },
  DF: { percent: 20, law: 'Lei 1.254/1996, art. 18, II, c' },
  ES: { percent: 17, law: 'Lei 7.000/2001, art. 20, I' },
  GO: { percent: 19, law: 'Lei 11.651/1991, art. 27, I' },
  MA: { percent: 23, law: 'Lei 7.799/2002, art. 23, III' },
  MG: { percent: 18, law: 'Lei 6.763/1975, art. 12, I, d.1' },
  MS: { percent: 17, law: 'Lei 1.810/1997, art. 41' },
  MT: { percent: 17, law: 'Lei 7.098/1998, art. 14, I' },
  PA: { percent: 19, law: 'Lei 5.530/1989, art. 12, VII' },
  PB: { percent: 20, law: 'Lei 6.379/1996, art. 11, I' },
  PE: { percent: 20.5, law: 'Lei 15.730/2016, art. 15, VII' },
  PI: { percent: 22.5, law: 'Lei 4.257/1989, art. 23, I, c' },
  PR: { percent: 19.5, law: 'Lei 11.580/1996, art. 14, VIII' },
  RJ: { percent: 20, fcp: 2, law: 'Lei 2.657/1996, art. 14, I; LC 210/2023' },
  RN: { percent: 20, law: 'Lei 6.968/1996, art. 27, I, a' },
  RO: { percent: 19.5, law: 'Lei 688/1996, art. 27, I, c' },
  RR: { percent: 20, law: 'Lei 59/1993, art. 32, I, d' },
  RS: { percent: 17, law: 'Lei 8.820/1989, art. 12, II, j' },
  SC: { percent: 17, law: 'Lei 10.297/1996, art. 19, I' },
  SE: { percent: 19, fcp: 1, law: 'Lei 3.796/1996, art. 18, I, j' },
  SP: { percent: 18, law: 'Lei 6.374/1989, art. 34, I' },
  TO: { percent: 20, law: 'Lei 1.287/2001, art. 27, II' },
};

const PROFIT_RATES = {
  presumido: { pis: 0.65, cofins: 3 },
  real: { pis: 1.65, cofins: 7.6 },
};

/** Códigos que a tabela não produz e que só o contador indica, produto a produto. O MEI não pode usar outro na NFC-e. */
export const SPECIAL_SITUATIONS: Record<TaxRegime, string[]> = {
  mei: ['300'],
  simples_nacional: ['103', '300', '400', '900'],
  regime_regular: ['41', '90'],
};
const RATED_SITUATIONS = new Set(['00', '20', '90']);
/** CST em que o estado pode exigir o código do benefício. */
const BENEFIT_SITUATIONS = new Set(['20', '40', '41', '90']);
/** Isenção e não tributação do próprio Simples: fora dele não dizem nada sobre o ICMS do produto. */
export const SIMPLES_ONLY_CSOSN = new Set(['103', '400']);
/** Origem da "prova" de ICMS-ST quando ela é só o código que a loja tinha digitado. */
export const ST_FROM_OLD_RECORD = 'cadastro anterior';

export const digitsOf = (value: unknown) => String(value ?? '').replace(/\D/g, '');

export const percentLabel = (value: number | undefined) =>
  value === undefined ? '?%' : `${value.toLocaleString('pt-BR', { maximumFractionDigits: 4 })}%`;

function byLongestPrefix<T>(table: Record<string, T>, ncm: string): T | undefined {
  for (let size = ncm.length; size >= 2; size -= 1) {
    const found = table[ncm.slice(0, size)];
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Categorias possíveis do NCM; vazio quando ele não tem 8 dígitos. */
export function taxGroupsForNcm(rawNcm: unknown): TaxGroupKey[] {
  const ncm = digitsOf(rawNcm);
  if (ncm.length !== 8) return [];
  if (SOWING_NCM.has(ncm)) return ['semente_adubo'];
  return byLongestPrefix(GROUPS_BY_NCM, ncm) ?? ['geral'];
}

export const cestOptions = (rawNcm: unknown) => byLongestPrefix(CEST_BY_NCM, digitsOf(rawNcm)) ?? [];

const isSinglePhaseNcm = (ncm: string) => SINGLE_PHASE.test(ncm) && !SINGLE_PHASE_EXCEPT.has(ncm);

/** A loja pode marcar como monofásico: está na lista, depende do uso ou o código mudou desde a lei. */
const canBeSinglePhase = (ncm: string) => isSinglePhaseNcm(ncm) || HUMAN_HYGIENE.test(ncm) || SINGLE_PHASE_DOUBT.test(ncm);

/** NCM em que o PIS e a COFINS monofásicos valem para uso humano, e não para animal. */
export const isHumanHygieneNcm = (ncm: string) => HUMAN_HYGIENE.test(ncm);

const HYGIENE_SINGLE_PHASE_WARNING =
  'Está como PIS e COFINS monofásicos, mas a Receita Federal entende que isso não vale para higiene de animal. Se o produto é para animal, a loja pode estar pagando menos do que deve. Confirme com o contador.';

/** O que dizer de um produto marcado como monofásico; vazio quando a lei não deixa dúvida ou o NCM está incompleto. */
export function singlePhaseWarning(rawNcm: unknown): string {
  const ncm = digitsOf(rawNcm);
  if (ncm.length !== 8) return '';
  if (HUMAN_HYGIENE.test(ncm)) return HYGIENE_SINGLE_PHASE_WARNING;
  return canBeSinglePhase(ncm)
    ? ''
    : 'Está como PIS e COFINS monofásicos, mas o NCM não está na lista da Lei 10.147/2000. A loja pode estar pagando menos do que deve.';
}

export function lawPisCofins(ncm: string, group: TaxGroupKey): PisCofinsKind {
  if (ZERO_RATE.test(ncm) || ZERO_RATE_BY_GROUP[group]?.test(ncm)) return 'aliquota_zero';
  if (group === 'semente_adubo' && SOWING_NCM.has(ncm)) return 'aliquota_zero';
  return isSinglePhaseNcm(ncm) ? 'monofasico' : 'tributado';
}

/** Benefícios que o sistema não reconhece para o NCM. Aceita a escolha, porque a lei tem exceções, mas pede conferência. */
export function benefitDoubts(ncm: string, group: TaxGroupKey, pisCofins: PisCofinsKind, classTrib: string): string[] {
  const doubts: string[] = [];
  if (pisCofins === 'aliquota_zero' && lawPisCofins(ncm, group) !== 'aliquota_zero') {
    doubts.push('PIS e COFINS estão com alíquota zero, mas este NCM não está na lista da Lei 10.925/2004 que o sistema conhece. Confirme com o contador para não pagar menos do que deve.');
  }
  const fits: Record<string, boolean> = {
    '200035': HYGIENE_BASKET.has(ncm),
    '200036': /^(0[1-9]|1[0-4])/.test(ncm),
    [FARM_INPUT_CLASS]: Object.values(FARM_INPUT).some((list) => list.test(ncm)),
  };
  if (fits[classTrib] === false) {
    doubts.push(`O código ${classTrib} reduz o IBS e a CBS em 60%, mas o sistema não reconhece essa redução para este NCM. Confirme com o contador.`);
  }
  return doubts;
}

export type TaxFacts = Pick<Product, 'ncm' | 'cest' | 'origin' | 'taxChoice' | 'stPaid' | 'stPaidFrom'>;

export interface ItemTaxes {
  group: TaxGroupKey | null;
  /** De onde saiu a regra: ajuste do produto, regra do NCM ou tabela da categoria. */
  source: 'produto' | 'ncm' | 'tabela';
  situation: string;
  cfop: string;
  cest: string;
  origin: string;
  icmsPercent?: number;
  icmsReductionPercent?: number;
  fcpPercent?: number;
  cBenef?: string;
  pisCofins: PisCofinsKind;
  pisPercent?: number;
  cofinsPercent?: number;
  ibsCbsClass: string;
  /** O que falta para a nota sair. */
  missing: string[];
  /** Vale assim, mas a loja deveria conferir. */
  notices: string[];
}

function resolvePurpose(group: TaxGroupKey, answers: (TaxPurpose | undefined)[]): TaxPurpose | undefined {
  if (!TAX_GROUPS[group].asksPurpose) return FARM_INPUT[group] ? 'producao' : 'pet';
  return answers.find(Boolean);
}

export function resolveItemTaxes(product: TaxFacts, setup: TaxSetup): ItemTaxes {
  const ncm = digitsOf(product.ncm);
  const own = product.taxChoice?.ncm === ncm ? product.taxChoice : undefined;
  const byNcm = setup.ncmRules.find((rule) => rule.ncm === ncm);
  const pick = <K extends keyof TaxChoice>(field: K): TaxChoice[K] => own?.[field] ?? byNcm?.[field];
  const candidates = taxGroupsForNcm(ncm);
  const group = pick('group') ?? candidates[0] ?? null;
  const rule = group ? setup.groups[group] : undefined;
  const missing: string[] = [];
  const notices: string[] = [];
  if (product.taxChoice && !own) notices.push('O NCM mudou e o ajuste feito neste produto deixou de valer. Confira os impostos.');
  const cest = digitsOf(pick('cest')) || digitsOf(product.cest);
  const result: ItemTaxes = {
    group,
    source: own ? 'produto' : byNcm ? 'ncm' : 'tabela',
    situation: '',
    cfop: '5102',
    cest: cest.length === 7 ? cest : '',
    origin: /^[0-8]$/.test(String(product.origin ?? '').trim()) ? String(product.origin).trim() : '0',
    pisCofins: 'tributado',
    ibsCbsClass: '',
    missing,
    notices,
  };
  if (!group || !rule) {
    missing.push('o NCM de 8 dígitos');
    return result;
  }
  const chosen = pick('situation');
  const special = chosen && SPECIAL_SITUATIONS[setup.regime].includes(chosen) ? chosen : '';
  if (chosen && !special) notices.push(`O código ${chosen}, escolhido antes, não existe no regime atual da loja. Confira os impostos.`);
  if (setup.regime === 'mei') {
    result.situation = special || '102';
    return result;
  }
  const regular = setup.regime === 'regime_regular';

  if (!pick('group') && candidates.length > 1) {
    notices.push(
      `Este NCM serve a mais de uma categoria (${candidates.map((key) => TAX_GROUPS[key].label).join(' ou ')}). Até a loja escolher, vale a primeira.`,
    );
  }

  const treatment = pick('icms') ?? rule.icms;
  // A resposta da categoria é geral; a nota de compra é deste produto e prova que a ST não foi paga.
  const isDisproved = !pick('icms') && treatment === 'st_paga' && product.stPaid === false;
  const stPaid = (treatment === 'st_paga' && !isDisproved) || (treatment === 'nota' && product.stPaid === true);
  if (isDisproved && !special) {
    notices.push('A categoria está como ICMS-ST já pago, mas a última compra deste produto veio sem ST. A venda sai com o ICMS normal. Se a ST foi paga de outro jeito, ajuste os impostos do produto.');
  }
  if (stPaid && !special && treatment === 'nota' && product.stPaidFrom === ST_FROM_OLD_RECORD) {
    notices.push('O ICMS-ST já pago vem só do código que estava no cadastro, sem nota de compra que prove. Confirme se o estado ainda cobra ST deste produto.');
  }
  if (special) {
    result.situation = special;
  } else if (stPaid) {
    result.situation = regular ? '60' : '500';
    result.cfop = '5405';
    const options = cestOptions(ncm);
    if (!result.cest && options.length === 1) result.cest = options[0].code;
    if (!result.cest) missing.push('o CEST, obrigatório com ICMS-ST');
  } else if (regular) {
    result.situation = treatment === 'reduzida' ? '20' : treatment === 'isento' ? '40' : '00';
  } else {
    result.situation = '102';
  }

  if (regular) {
    if (RATED_SITUATIONS.has(result.situation)) {
      result.icmsPercent = pick('icmsPercent') ?? rule.icmsPercent ?? setup.icmsPercent;
      if (!result.icmsPercent) missing.push('a alíquota interna de ICMS');
      const fcpPercent = pick('fcpPercent') ?? rule.fcpPercent ?? setup.fcpPercent;
      if (fcpPercent) result.fcpPercent = fcpPercent;
    }
    if (result.situation === '20') {
      result.icmsReductionPercent = pick('icmsReductionPercent') ?? rule.icmsReductionPercent;
      if (!result.icmsReductionPercent) missing.push('o percentual de redução da base do ICMS');
    }
    if (BENEFIT_SITUATIONS.has(result.situation)) {
      result.cBenef = pick('cBenef') ?? (special ? undefined : rule.cBenef);
      if (!result.cBenef) notices.push('Confira com o contador se o estado exige o código do benefício (cBenef).');
    }
  }

  const listed = lawPisCofins(ncm, group);
  const picked = pick('pisCofins');
  // Ajuste gravado quando o sistema ainda aceitava este NCM como monofásico.
  const isRefused = picked === 'monofasico' && !canBeSinglePhase(ncm);
  const answer = isRefused ? undefined : picked;
  result.pisCofins = answer ?? (rule.ignorePisCofinsList ? 'tributado' : listed);
  if (isRefused) {
    notices.push('O ajuste dizia PIS e COFINS monofásicos, mas o NCM não está na lista da Lei 10.147/2000 e o ajuste deixou de valer. Confira com o contador as vendas anteriores.');
  }
  // No regime regular, o PIS e a COFINS acabam quando a CBS passa a ser cobrada: não há mais o que conferir.
  if (!(regular && isTaxCollected(getCalendarDateSaoPaulo()))) {
    if (answer === 'monofasico' && HUMAN_HYGIENE.test(ncm)) {
      notices.push(HYGIENE_SINGLE_PHASE_WARNING);
    } else if (!answer && !rule.ignorePisCofinsList && HUMAN_HYGIENE.test(ncm)) {
      notices.push('PIS e COFINS saem como tributados: a Receita Federal entende que higiene de animal não é monofásica. Se o produto for de uso humano, confirme com o contador e ajuste.');
    } else if (!answer && !rule.ignorePisCofinsList && listed === 'tributado' && SINGLE_PHASE_DOUBT.test(ncm)) {
      notices.push('PIS e COFINS deste NCM podem já estar pagos na indústria (monofásico). Confirme com o contador.');
    }
  }
  if (regular && setup.profit) {
    const rates = result.pisCofins === 'tributado' ? PROFIT_RATES[setup.profit] : { pis: 0, cofins: 0 };
    result.pisPercent = rates.pis;
    result.cofinsPercent = rates.cofins;
  } else if (regular) {
    missing.push('o tipo de lucro (presumido ou real)');
  }

  const purpose = resolvePurpose(group, [pick('purpose'), rule.purpose]);
  const isFarmInput = Boolean(FARM_INPUT[group]?.test(ncm));
  result.ibsCbsClass = pick('ibsCbsClass') ?? (isFarmInput && purpose === 'producao' ? FARM_INPUT_CLASS : FULL_TAX_CLASS);
  if (!pick('ibsCbsClass')) {
    if (isFarmInput && !purpose) {
      notices.push('Diga se o produto é para criação ou para animal de estimação. Para criação, o IBS e a CBS caem 60%.');
    } else if (HYGIENE_BASKET.has(ncm)) {
      notices.push('O IBS e a CBS deste NCM podem ter redução de 60% (código 200035). Confirme com o contador.');
    }
  }
  notices.push(...benefitDoubts(ncm, group, result.pisCofins, result.ibsCbsClass));
  return result;
}

interface StoreTaxIdentity {
  cnpj: string;
  uf: string;
  regime: TaxRegime;
}

/** Motivo para a tabela não valer; vazio quando vale. */
export function taxSetupProblem(setup: TaxSetup | null | undefined, store: StoreTaxIdentity): string {
  if (!setup) return 'A loja ainda não confirmou a tabela de impostos.';
  if (setup.regime !== store.regime) return 'O regime tributário da loja mudou. Confira e confirme a tabela de impostos de novo.';
  if (setup.uf !== store.uf) return 'O estado da loja mudou. Confira e confirme a tabela de impostos de novo.';
  if (setup.cnpj !== store.cnpj) return 'O CNPJ da loja mudou. Confira e confirme a tabela de impostos de novo.';
  return '';
}

/** A tabela que vale hoje. O MEI paga tudo no DAS fixo e usa sempre os mesmos códigos: não precisa configurar nada. */
export function activeTaxSetup(saved: TaxSetup | null | undefined, store: StoreTaxIdentity): { setup: TaxSetup | null; problem: string } {
  const problem = taxSetupProblem(saved, store);
  if (!problem || store.regime !== 'mei') return { setup: saved ?? null, problem };
  const fixed = { version: 0, confirmedAt: '', confirmedByName: '', reviewBy: '', hash: '' };
  return { setup: { ...suggestTaxSetup(), ...store, ...fixed }, problem: '' };
}

/** Sugestão mostrada na primeira configuração. Só vale depois que o proprietário confirma. */
export function suggestTaxSetup(): TaxSetupDraft {
  const groups = Object.fromEntries(TAX_GROUP_KEYS.map((key) => [key, { icms: 'nota' }])) as TaxSetupDraft['groups'];
  return { groups, ncmRules: [], newProducts: { active: false } };
}

const isPercent = (value: unknown, max: number) => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= max;
const isOneOf = <T extends string>(value: unknown, options: readonly T[]): value is T => options.includes(value as T);
const MAX_ICMS = 40;
export const MAX_NCM_RULES = 200;

/** Zero vale: diz que o produto não paga o fundo. */
const isFcp = (value: unknown) => value === 0 || isPercent(value, 5);

function cleanIcms(raw: Record<string, unknown>, regime: TaxRegime, where: string, problems: string[]): TaxChoice {
  const choice: TaxChoice = {};
  if (raw.icms !== undefined) {
    if (!isOneOf(raw.icms, ['nota', 'normal', 'st_paga', 'reduzida', 'isento'])) {
      problems.push(`${where}: escolha como fica o ICMS.`);
    } else if (regime !== 'regime_regular' && (raw.icms === 'reduzida' || raw.icms === 'isento')) {
      problems.push(`${where}: redução e isenção de ICMS só existem no regime regular.`);
    } else {
      choice.icms = raw.icms;
    }
  }
  if (regime === 'regime_regular') {
    if (raw.icmsPercent !== undefined) {
      if (isPercent(raw.icmsPercent, MAX_ICMS)) choice.icmsPercent = raw.icmsPercent as number;
      else problems.push(`${where}: a alíquota de ICMS precisa ser maior que 0% e de até ${MAX_ICMS}%.`);
    }
    if (raw.fcpPercent !== undefined) {
      if (isFcp(raw.fcpPercent)) choice.fcpPercent = raw.fcpPercent as number;
      else problems.push(`${where}: o fundo de pobreza (FCP) vai de 0% a 5%.`);
    }
    if (choice.icms === 'reduzida') {
      if (isPercent(raw.icmsReductionPercent, 99.99)) choice.icmsReductionPercent = raw.icmsReductionPercent as number;
      else problems.push(`${where}: informe quanto a base do ICMS é reduzida.`);
    }
    const cBenef = String(raw.cBenef ?? '').trim().toUpperCase();
    if (cBenef && (choice.icms === 'reduzida' || choice.icms === 'isento' || raw.situation !== undefined)) {
      if (/^([A-Z0-9]{8}|[A-Z0-9]{10})$/.test(cBenef)) choice.cBenef = cBenef;
      else problems.push(`${where}: o código do benefício (cBenef) tem 8 ou 10 letras e números.`);
    }
  }
  return choice;
}

/** Confere o ajuste de um produto ou de um NCM e devolve só o que o regime usa. */
export function cleanTaxChoice(input: unknown, rawNcm: unknown, regime: TaxRegime): { choice: TaxChoice; problems: string[] } {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const ncm = digitsOf(rawNcm);
  const problems: string[] = [];
  const where = ncm.length === 8 ? `NCM ${ncm}` : 'Produto';
  if (ncm.length !== 8) problems.push('Informe o NCM de 8 dígitos do produto antes de ajustar os impostos.');
  const choice = cleanIcms(raw, regime, where, problems);

  if (raw.group !== undefined) {
    if (isOneOf(raw.group, TAX_GROUP_KEYS)) choice.group = raw.group;
    else problems.push(`${where}: categoria desconhecida.`);
  }
  if (raw.purpose !== undefined) {
    if (isOneOf(raw.purpose, ['pet', 'producao'])) choice.purpose = raw.purpose;
    else problems.push(`${where}: diga se é para criação ou para animal de estimação.`);
  }
  const cest = digitsOf(raw.cest);
  if (cest) {
    if (cest.length === 7) choice.cest = cest;
    else problems.push(`${where}: o CEST tem 7 dígitos.`);
  }
  if (raw.pisCofins !== undefined) {
    if (!isOneOf(raw.pisCofins, ['tributado', 'monofasico', 'aliquota_zero'])) {
      problems.push(`${where}: escolha a situação do PIS e da COFINS.`);
    } else if (raw.pisCofins === 'monofasico' && !canBeSinglePhase(ncm)) {
      problems.push(`${where}: este código não está na lista do PIS e da COFINS monofásicos (Lei 10.147/2000).`);
    } else {
      choice.pisCofins = raw.pisCofins;
    }
  }
  if (raw.ibsCbsClass !== undefined) {
    const classTrib = digitsOf(raw.ibsCbsClass);
    if (ibsCbsReductionPercent(classTrib) === undefined) {
      problems.push(`${where}: o CampoPet ainda não calcula a classificação ${classTrib || 'informada'} do IBS e da CBS.`);
    } else if (classTrib === FARM_INPUT_CLASS && (ncm.startsWith('230910') || choice.purpose === 'pet')) {
      problems.push(`${where}: a redução para insumo agropecuário (200038) não vale para animal de estimação.`);
    } else {
      choice.ibsCbsClass = classTrib;
    }
  }
  if (raw.situation !== undefined) {
    const situation = digitsOf(raw.situation);
    if (SPECIAL_SITUATIONS[regime].includes(situation)) choice.situation = situation;
    else problems.push(`${where}: o código ${situation || 'informado'} não existe para o regime da loja ou precisa de um cálculo que o sistema não faz.`);
  }
  return { choice, problems };
}

/** Confere as respostas da configuração e devolve só o que o regime usa. */
export function cleanTaxSetupDraft(input: unknown, regime: TaxRegime): { draft: TaxSetupDraft; problems: string[] } {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const problems: string[] = [];
  const draft = suggestTaxSetup();
  const rawGroups = (raw.groups && typeof raw.groups === 'object' ? raw.groups : {}) as Record<string, Record<string, unknown>>;
  for (const key of TAX_GROUP_KEYS) {
    const answer = rawGroups[key];
    const label = TAX_GROUPS[key].label;
    if (!answer || typeof answer !== 'object') {
      problems.push(`${label}: falta responder.`);
      continue;
    }
    const icms = cleanIcms(answer, regime, label, problems);
    draft.groups[key] = {
      ...icms,
      icms: icms.icms ?? 'nota',
      ...(TAX_GROUPS[key].asksPurpose && isOneOf(answer.purpose, ['pet', 'producao']) ? { purpose: answer.purpose } : {}),
      ...(answer.ignorePisCofinsList === true ? { ignorePisCofinsList: true } : {}),
    };
  }

  if (regime === 'regime_regular') {
    if (isOneOf(raw.profit, ['presumido', 'real'])) draft.profit = raw.profit;
    else problems.push('Diga se a loja é do lucro presumido ou do lucro real.');
    if (isPercent(raw.icmsPercent, MAX_ICMS)) draft.icmsPercent = raw.icmsPercent as number;
    else problems.push('Informe a alíquota interna de ICMS do estado da loja.');
    if (raw.fcpPercent !== undefined && raw.fcpPercent !== 0) {
      if (isFcp(raw.fcpPercent)) draft.fcpPercent = raw.fcpPercent as number;
      else problems.push('O fundo de pobreza (FCP) vai de 0% a 5%.');
    }
    if (raw.excludeIbsCbsFromIcmsBase === true) {
      draft.excludeIbsCbsFromIcmsBase = true;
      const proc = String(raw.icmsBaseProcessNumber ?? '').trim().replace(/\s+/g, ' ');
      if (proc) {
        if (proc.length >= 4 && proc.length <= 60 && /^[0-9A-Za-z./_-]+( [0-9A-Za-z./_-]+)*$/.test(proc)) {
          draft.icmsBaseProcessNumber = proc;
        } else {
          problems.push('O número do processo para excluir IBS e CBS da base do ICMS deve ter de 4 a 60 caracteres (letras, números, ponto, barra ou traço).');
        }
      }
    }
  }

  const seen = new Set<string>();
  const ncmRules = Array.isArray(raw.ncmRules) ? raw.ncmRules : [];
  if (ncmRules.length > MAX_NCM_RULES) problems.push(`A tabela aceita até ${MAX_NCM_RULES} regras por NCM.`);
  for (const item of ncmRules.slice(0, MAX_NCM_RULES)) {
    const ncm = digitsOf((item as { ncm?: unknown })?.ncm);
    if (seen.has(ncm)) {
      problems.push(`NCM ${ncm}: há duas regras para o mesmo código.`);
      continue;
    }
    seen.add(ncm);
    const cleaned = cleanTaxChoice(item, ncm, regime);
    problems.push(...cleaned.problems);
    if (Object.keys(cleaned.choice).length > 0) draft.ncmRules.push({ ncm, ...cleaned.choice });
  }

  const newProducts = (raw.newProducts && typeof raw.newProducts === 'object' ? raw.newProducts : {}) as Record<string, unknown>;
  if (newProducts.active === true) {
    if (isPercent(newProducts.markupPercent, 1000)) {
      draft.newProducts = { active: true, markupPercent: newProducts.markupPercent as number };
    } else {
      problems.push('Para o produto novo já entrar à venda, informe a margem sobre o custo.');
    }
  }

  const accountantName = String(raw.accountantName ?? '').trim().slice(0, 120);
  const accountantCrc = String(raw.accountantCrc ?? '').trim().slice(0, 20);
  if (accountantName || accountantCrc) {
    if (/^\S{2,}(\s+\S+)+$/.test(accountantName) && accountantCrc.length >= 4) {
      Object.assign(draft, { accountantName, accountantCrc });
    } else {
      problems.push('Informe o nome completo e o CRC do contador, ou deixe os dois em branco.');
    }
  }
  return { draft, problems };
}

const PIS_COFINS_TEXT: Record<PisCofinsKind, string> = {
  tributado: 'tributado',
  monofasico: 'já pago na indústria (monofásico)',
  aliquota_zero: 'alíquota zero',
};
export const pisCofinsLabel = (kind: PisCofinsKind) => PIS_COFINS_TEXT[kind];

/** Digitar 0% nos dois é dizer que o produto tem alíquota zero. */
export function typedPisCofins(product: Pick<Product, 'monofasicoPisCofins' | 'pisPercent' | 'cofinsPercent'>): PisCofinsKind {
  if (product.monofasicoPisCofins) return 'monofasico';
  return product.pisPercent === 0 && product.cofinsPercent === 0 ? 'aliquota_zero' : 'tributado';
}

/** Códigos digitados no cadastro, como a nota os usa enquanto o produto não segue a tabela. */
export function typedItemTaxes(product: Product, regime: TaxRegime): ItemTaxes {
  const situation = resolveIcmsSituationCode(product.csosn, regime);
  const regular = regime === 'regime_regular';
  const pisCofins = typedPisCofins(product);
  return {
    group: null,
    source: 'produto',
    situation,
    cfop: resolveOutboundSaleCfop({ rawCfop: product.cfop, csosn: situation, model: '65' }),
    cest: digitsOf(product.cest),
    origin: String(product.origin || '0'),
    icmsPercent: regular && RATED_SITUATIONS.has(situation) ? product.icmsPercent : undefined,
    pisCofins,
    ...(regular && pisCofins === 'tributado'
      ? { pisPercent: product.pisPercent ?? PROFIT_RATES.presumido.pis, cofinsPercent: product.cofinsPercent ?? PROFIT_RATES.presumido.cofins }
      : {}),
    // No Simples, a nota usa a tributação integral quando o cadastro não diz outro código.
    ibsCbsClass: digitsOf(product.ibsCbsClass) || (regular ? '' : FULL_TAX_CLASS),
    missing: [],
    notices: [],
  };
}

/** Impostos do produto como a nota sai hoje; `null` quando ele segue a tabela e a loja ainda não a confirmou. */
export function productItemTaxes(product: Product, setup: TaxSetup | null, regime: TaxRegime): ItemTaxes | null {
  if (!product.taxByTable) return typedItemTaxes(product, regime);
  return setup && resolveItemTaxes(product, setup);
}

/** Os códigos da nota em uma linha. No regime regular, a CBS toma o lugar do PIS e da COFINS quando passa a ser cobrada. */
export function describeItemTaxes(taxes: ItemTaxes, regime: TaxRegime, date = getCalendarDateSaoPaulo()): string {
  const regular = regime === 'regime_regular';
  const isCollected = isTaxCollected(date);
  const hasPisCofins = regime !== 'mei' && !(regular && isCollected);
  const hasIbsCbs = regular || (regime === 'simples_nacional' && isCollected);
  const rates = regular && taxes.pisCofins === 'tributado' ? ` (${percentLabel(taxes.pisPercent)} e ${percentLabel(taxes.cofinsPercent)})` : '';
  return [
    `${regular ? 'CST' : 'CSOSN'} ${taxes.situation || '?'}`,
    `CFOP ${taxes.cfop}`,
    regular ? `ICMS ${describeIcms(taxes)}` : '',
    taxes.cest ? `CEST ${taxes.cest}` : '',
    hasPisCofins ? `PIS/COFINS ${pisCofinsLabel(taxes.pisCofins)}${rates}` : '',
    hasIbsCbs && taxes.ibsCbsClass ? `IBS/CBS ${taxes.ibsCbsClass}` : '',
  ].filter(Boolean).join(' · ');
}

/** Frase da tela para o ICMS do item. */
function describeIcms(taxes: ItemTaxes): string {
  if (taxes.situation === '500' || taxes.situation === '60') return 'já pago por substituição tributária (ST)';
  if (taxes.situation === '20') return `${percentLabel(taxes.icmsPercent)} com base reduzida em ${percentLabel(taxes.icmsReductionPercent)}`;
  if (['40', '41', '50', '103', '300', '400'].includes(taxes.situation)) return 'sem ICMS nesta venda';
  if (taxes.icmsPercent) return `${percentLabel(taxes.icmsPercent)}${taxes.fcpPercent ? ` + ${percentLabel(taxes.fcpPercent)} do fundo de pobreza` : ''}`;
  return taxes.situation === '102' ? 'dentro do DAS' : 'normal';
}
