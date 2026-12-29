/** Dados da venda → estrutura da NF-e/NFC-e 4.00. Funções puras: não acessam banco nem rede. */
import type {
  DestinatarioProps,
  FormaPagamentoProps,
  ICMSProps,
  IBSCBSProps,
  NFeProps,
  ProdutoProps,
} from '@brasil-fiscal/nfe';
import {
  fromCents,
  getCalendarDateSaoPaulo,
  isValidCClassTrib,
  mapPaymentMethodToSefazCode,
  toCents,
} from '../../src/lib/fiscalAutomation.ts';
import { normalizeCpfOrCnpj } from '../../src/lib/fiscalIdentifiers.ts';
import {
  computeCollectedItemTaxes,
  computeIcms,
  effectiveIbsCbsRate,
  ibsCbsReductionPercent,
  isTaxCollected,
  officialIbsCbsRates,
  percentOf,
  resolveTaxDate,
  splitTaxIncludedItems,
  type TaxExclusiveItem,
} from '../../src/lib/ibsCbsRates.ts';
import { FARM_INPUT_CLASS } from '../../src/lib/itemTaxes.ts';
import { interstateIcmsPercent } from '../../src/lib/ufFiscalRules.ts';
import { FiscalError } from '../fiscalErrors.ts';
import type { FiscalEmissionInput, FiscalEmissionItem, FiscalRecipientAddress } from '../fiscalTypes.ts';
import { officialText } from './officialText.ts';

export interface FiscalIssuerAddress extends FiscalRecipientAddress {
  complemento?: string;
  telefone?: string;
}

export interface FiscalIssuer {
  cnpj: string;
  razaoSocial: string;
  nomeFantasia: string;
  stateRegistration: string;
  crt: '1' | '3' | '4';
  address: FiscalIssuerAddress;
}

const digitsOf = (value: unknown) => String(value ?? '').replace(/\D/g, '');
const upper = (value: unknown) => String(value ?? '').trim().toUpperCase();

export function cleanText(value: unknown, max: number): string {
  return officialText(value).slice(0, max).trim();
}

function cleanTextOrFallback(value: unknown, max: number, fallback: string, minLength = 1): string {
  const cleaned = cleanText(value, max);
  return cleaned.length >= minLength ? cleaned : fallback;
}

export function missingAddressFields(address: Partial<FiscalRecipientAddress> | undefined): string[] {
  return [
    !cleanText(address?.logradouro, 60) && 'rua',
    !cleanText(address?.bairro, 60) && 'bairro',
    digitsOf(address?.codigoMunicipio).length !== 7 && 'município',
    !cleanText(address?.cidade, 60) && 'cidade',
    !/^[A-Z]{2}$/.test(upper(address?.uf)) && 'UF',
    digitsOf(address?.cep).length !== 8 && 'CEP',
  ].filter((field): field is string => Boolean(field));
}

export function missingIssuerFields(issuer: FiscalIssuer): string[] {
  return [
    normalizeCpfOrCnpj(issuer.cnpj).length !== 14 && 'CNPJ',
    !cleanText(issuer.razaoSocial, 60) && 'razão social',
    !digitsOf(issuer.stateRegistration) && 'inscrição estadual',
    ...missingAddressFields(issuer.address),
  ].filter((field): field is string => Boolean(field));
}

function toAddress(address: FiscalIssuerAddress) {
  const phone = digitsOf(address.telefone);
  return {
    logradouro: cleanText(address.logradouro, 60),
    numero: cleanText(address.numero, 60) || 'S/N',
    complemento: cleanText(address.complemento, 60) || undefined,
    bairro: cleanText(address.bairro, 60),
    codigoMunicipio: digitsOf(address.codigoMunicipio),
    municipio: cleanText(address.cidade, 60),
    uf: upper(address.uf),
    cep: digitsOf(address.cep),
    telefone: phone.length >= 6 && phone.length <= 14 ? phone : undefined,
  };
}

function buildRecipient(input: FiscalEmissionInput): DestinatarioProps | undefined {
  const document = normalizeCpfOrCnpj(input.customerDocument || '');
  if (input.model === '65' && !document) return undefined;
  const identity = document.length === 14 ? { cnpj: document } : { cpf: document };
  const name = cleanTextOrFallback(input.customerName, 60, 'CONSUMIDOR FINAL', 2);
  if (input.model === '65' && !input.isDelivery) return { ...identity, nome: name, indicadorIE: 9 };

  const missing = missingAddressFields(input.customerAddress);
  if (missing.length > 0 || !input.customerAddress) {
    throw new FiscalError(
      400,
      'FISCAL_RECIPIENT_ADDRESS_REQUIRED',
      `${input.model === '65' ? 'Entrega com NFC-e' : 'NF-e (Modelo 55)'} exige o endereço completo do cliente. Falta: ${missing.join(', ')}.`,
    );
  }
  const stateRegistration = input.model === '65' ? '' : digitsOf(input.customerStateRegistration);
  return {
    ...identity,
    nome: name,
    // 1 = contribuinte com IE; 9 = não contribuinte.
    indicadorIE: stateRegistration ? 1 : 9,
    ...(stateRegistration ? { inscricaoEstadual: stateRegistration } : {}),
    endereco: toAddress(input.customerAddress),
  };
}

/** Divide um valor entre os itens na proporção do total de cada um, sem perder centavos. Itens sem preço dividem por igual. */
export function allocateByWeight(amountBrl: number, weights: number[]): number[] {
  const parts = weights.some((w) => toCents(w) > 0) ? weights.map(toCents) : weights.map(() => 1);
  let remaining = toCents(amountBrl);
  let weightLeft = parts.reduce((acc, w) => acc + w, 0);
  return parts.map((w) => {
    const cents = weightLeft > 0 ? Math.round((remaining * w) / weightLeft) : 0;
    remaining -= cents;
    weightLeft -= w;
    return fromCents(cents);
  });
}

/** CST de ICMS que destaca imposto e por isso exige alíquota. */
export const CST_WITH_RATE = new Set(['00', '10', '20', '51', '70', '90']);
/** CST de ICMS compatíveis com código de benefício fiscal (cBenef, NT 2019.001, rejeição 931). */
const BENEFIT_CSTS = new Set(['20', '30', '40', '41', '50', '51', '70', '90']);
/** Substituição tributária cobrada nesta nota: depende de MVA e base que o cadastro não tem. */
const NEEDS_ST_CALCULATION = new Set(['10', '30', '70', '201', '202', '203']);
/** Na NFC-e (mod. 65), o MEI só pode usar CSOSN 102 ou 300 (NT 2024.001, rejeição 782). */
const MEI_NFCE_CSOSN = new Set(['102', '300']);
/** CSTs de suspensão/diferimento proibidos na NFC-e (MOC 7.0, rejeição 382). */
const NFCE_FORBIDDEN_CSTS = new Set(['50', '51']);

const hasReturnedIcms = (input: FiscalEmissionInput, item: FiscalEmissionItem) =>
  input.isReturn === true && !input.isEntry && item.csosn === '900' && Number(item.icmsPercent) > 0;

interface ItemContext {
  label: string;
  situation: string;
  icmsPercent: number;
  icmsReductionPercent: number;
  fcpPercent: number;
  /** Redução da alíquota do IBS e da CBS. */
  reductionPercent: number;
}

function readItemContext(
  input: FiscalEmissionInput,
  item: FiscalEmissionItem,
  index: number,
  originUf: string,
  destinationUf: string,
  recipientIndIE: number,
): ItemContext {
  const label = `item #${index + 1} (${item.name})`;
  const regular = input.taxRegime === 'regime_regular';
  const situation = item.csosn || (regular ? '00' : '102');
  if (NEEDS_ST_CALCULATION.has(situation)) {
    throw new FiscalError(
      422,
      'FISCAL_ST_NOT_SUPPORTED',
      `O ${label} está com ${regular ? 'CST' : 'CSOSN'} ${situation}, que cobra ICMS-ST nesta venda. No varejo, produto com ST já recolhida usa ${regular ? 'CST 60' : 'CSOSN 500'}. Confirme com o contador e ajuste o cadastro.`,
    );
  }
  if (input.taxRegime === 'mei' && input.model === '65' && !MEI_NFCE_CSOSN.has(situation)) {
    throw new FiscalError(
      422,
      'FISCAL_SITUATION_NOT_ALLOWED',
      `O ${label} está com CSOSN ${situation}, mas o MEI só pode emitir NFC-e com CSOSN 102 ou 300. Ajuste o cadastro do produto.`,
    );
  }
  if (input.taxRegime === 'simples_nacional' && situation === '101' && (input.model === '65' || recipientIndIE === 9)) {
    throw new FiscalError(
      422,
      'FISCAL_SITUATION_NOT_ALLOWED',
      `O ${label} está com CSOSN 101 (crédito de ICMS), que a SEFAZ recusa em NFC-e ou venda a não contribuinte. Use CSOSN 102 ou confirme com o contador.`,
    );
  }
  if (regular && input.model === '65' && NFCE_FORBIDDEN_CSTS.has(situation)) {
    throw new FiscalError(
      422,
      'FISCAL_SITUATION_NOT_ALLOWED',
      `O ${label} está com CST ${situation}, que não é permitido na NFC-e (Modelo 65). Emita NF-e (Modelo 55) ou ajuste o cadastro.`,
    );
  }

  const interstate = regular && destinationUf !== originUf ? interstateIcmsPercent(originUf, destinationUf, item.origin) : null;
  // Fora do regime regular, só a devolução de compra destaca o ICMS, com o CSOSN 900.
  const needsRate = regular ? CST_WITH_RATE.has(situation) : hasReturnedIcms(input, item);
  const icmsPercent = input.isReturn ? item.icmsPercent : interstate ?? item.icmsPercent;
  if (needsRate && typeof icmsPercent !== 'number') {
    throw new FiscalError(
      400,
      'FISCAL_ICMS_RATE_REQUIRED',
      `Informe a alíquota de ICMS do ${label}: o CST ${situation} do regime regular exige alíquota.`,
    );
  }

  const isTaxedSale = !input.isReturn && (situation === '00' || situation === '20');
  if (needsRate && !(Number(icmsPercent) >= 0 && Number(icmsPercent) <= 100 && !(isTaxedSale && icmsPercent === 0))) {
    throw new FiscalError(
      422,
      'FISCAL_ICMS_RATE_INVALID',
      `A alíquota de ICMS do ${label} precisa ser maior que 0% e de até 100%. Corrija o cadastro do produto.`,
    );
  }
  const hasReduction = situation === '20' || situation === '90' || (!regular && needsRate);
  const icmsReductionPercent = hasReduction ? Number(item.icmsReductionPercent || 0) : 0;
  if (regular && situation === '20' && !input.isReturn && !(icmsReductionPercent > 0 && icmsReductionPercent < 100)) {
    throw new FiscalError(
      422,
      'FISCAL_ICMS_REDUCTION_REQUIRED',
      `Informe quanto a base do ICMS do ${label} é reduzida: o CST 20 exige o percentual.`,
    );
  }

  const classTrib = String(item.ibsCbsClass || '').trim();
  const reductionPercent = ibsCbsReductionPercent(classTrib);
  if (regular && item.ibsCbs && !isValidCClassTrib(classTrib)) {
    throw new FiscalError(
      400,
      'FISCAL_CCLASSTRIB_REQUIRED',
      `Informe a classificação IBS/CBS (cClassTrib, 6 dígitos) do ${label} no cadastro do produto.`,
    );
  }
  if (regular && item.ibsCbs && reductionPercent === undefined) {
    throw new FiscalError(
      422,
      'FISCAL_CCLASSTRIB_NOT_SUPPORTED',
      `O CampoPet ainda não calcula o IBS/CBS da classificação ${classTrib} (${label}). Confirme com o contador se o código é este.`,
    );
  }
  return {
    label,
    situation,
    icmsPercent: needsRate ? Number(icmsPercent) : 0,
    icmsReductionPercent,
    fcpPercent: needsRate && interstate === null ? item.fcpPercent ?? 0 : 0,
    reductionPercent: reductionPercent ?? 0,
  };
}

/** Código de barras que a SEFAZ aceita; código interno da loja (prefixo 2) e dígito errado vão como "SEM GTIN". */
function officialGtin(raw: unknown): string {
  const code = digitsOf(raw);
  if (![8, 12, 13, 14].includes(code.length) || /^2/.test(code.padStart(13, '0').slice(-13)) || /^0+$/.test(code)) return '';
  const digits = [...code].map(Number);
  const check = digits.pop();
  const sum = digits.reverse().reduce((acc, d, i) => acc + d * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check ? code : '';
}

function toOrigin(raw: unknown): ICMSProps['origem'] {
  const code = Number(String(raw ?? '').trim().slice(0, 1) || 0);
  return (code >= 0 && code <= 8 ? code : 0) as ICMSProps['origem'];
}

function buildIcms(regular: boolean, ctx: ItemContext, origin: unknown, amounts: ReturnType<typeof computeIcms>): ICMSProps {
  const origem = toOrigin(origin);
  const code = regular ? { cst: ctx.situation } : { csosn: ctx.situation };
  if (regular ? !CST_WITH_RATE.has(ctx.situation) : !ctx.icmsPercent) return { origem, ...code };
  return {
    origem,
    ...code,
    baseCalculo: fromCents(amounts.baseCents),
    ...(ctx.icmsReductionPercent ? { percentualReducaoBase: ctx.icmsReductionPercent } : {}),
    aliquota: ctx.icmsPercent,
    valor: fromCents(amounts.icmsCents),
    ...(ctx.fcpPercent ? { aliquotaFcp: ctx.fcpPercent, valorFcp: fromCents(amounts.fcpCents) } : {}),
  };
}

function buildContribution(cst: string, baseCents = 0, percent = 0) {
  return { cst, baseCalculo: fromCents(baseCents), aliquota: percent, valor: fromCents(percentOf(baseCents, percent)) };
}

/** Lucro presumido, o regime comum no varejo; o cadastro do produto pode informar outra alíquota. */
const DEFAULT_PIS_PERCENT = 0.65;
const DEFAULT_COFINS_PERCENT = 3;

function buildPisCofins(input: FiscalEmissionInput, item: FiscalEmissionItem, baseCents: number, date: string) {
  const regular = input.taxRegime === 'regime_regular';
  // PIS/COFINS deixa de existir quando a CBS passa a ser cobrada (LC 214/2025, art. 542).
  if (regular && isTaxCollected(date)) return { pis: buildContribution('08'), cofins: buildContribution('08') };
  // Monofásico: já recolhido na indústria.
  if (item.pisCofins === 'monofasico') return { pis: buildContribution('04'), cofins: buildContribution('04') };
  if (!regular) return { pis: buildContribution('49'), cofins: buildContribution('49') };
  // Compra em que o fornecedor não pagou PIS nem COFINS: a devolução também não paga.
  if (input.isReturn && !input.isEntry && item.pisPercent === 0 && item.cofinsPercent === 0) return { pis: buildContribution('49'), cofins: buildContribution('49') };
  if (item.pisCofins === 'aliquota_zero') return { pis: buildContribution('06'), cofins: buildContribution('06') };
  return {
    pis: buildContribution('01', baseCents, item.pisPercent ?? DEFAULT_PIS_PERCENT),
    cofins: buildContribution('01', baseCents, item.cofinsPercent ?? DEFAULT_COFINS_PERCENT),
  };
}

/** O cadastro guarda uma única alíquota de IBS; a oficial da vigência diz quanto é do estado e quanto é do município. */
export function splitIbsRate(totalPercent: number, date: string): { state: number; city: number } {
  const official = officialIbsCbsRates(date);
  if (official) return { state: official.ibsState, city: official.ibsCity };
  if (date < '2027-01-01') return { state: totalPercent, city: 0 };
  const state = Math.round((totalPercent / 2) * 10_000) / 10_000;
  return { state, city: Math.round((totalPercent - state) * 10_000) / 10_000 };
}

interface IbsCbsAmounts {
  group: IBSCBSProps;
  totalCents: number;
}

/**
 * Simples sem opção pelo regime regular (CRT 1): a nota informa a parte de IBS e CBS que já está dentro do DAS. Nada
 * soma ao total. Vão sempre os dois: o Anexo XVIII da LC 214/2025 já reparte IBS no DAS de 2027 e 2028. O grupo exige
 * as alíquotas da loja; sem elas a nota sai sem ele, o que a SEFAZ ainda aceita.
 */
function buildSimplesIbsCbs(input: FiscalEmissionInput, item: FiscalEmissionItem, baseCents: number, date: string): IBSCBSProps | null {
  if (input.taxRegime !== 'simples_nacional' || !input.simplesRates || !isTaxCollected(date)) return null;
  const classTrib = isValidCClassTrib(item.ibsCbsClass) ? String(item.ibsCbsClass).trim() : '000001';
  const { ibs, cbs } = input.simplesRates;
  const share = (percent: number) => ({ aliquota: percent, valor: fromCents(percentOf(baseCents, percent)) });
  return { cst: classTrib.slice(0, 3), cClassTrib: classTrib, baseCalculo: 0, simplesNacional: { ibs: share(ibs), cbs: share(cbs) } };
}

function buildIbsCbs(item: FiscalEmissionItem, baseCents: number, reductionPercent: number, date: string): IbsCbsAmounts | null {
  if (!item.ibsCbs) return null;
  const classTrib = String(item.ibsCbsClass || '').trim();
  const { state, city } = splitIbsRate(item.ibsCbs.pIBS, date);
  const entity = (percent: number) => {
    const effective = effectiveIbsCbsRate(percent, reductionPercent);
    return {
      aliquota: percent,
      valor: fromCents(percentOf(baseCents, effective)),
      ...(reductionPercent > 0 ? { reducao: { percentualReducao: reductionPercent, aliquotaEfetiva: effective } } : {}),
    };
  };
  const [ibsUf, ibsMun, cbs] = [entity(state), entity(city), entity(item.ibsCbs.pCBS)];
  return {
    group: { cst: classTrib.slice(0, 3), cClassTrib: classTrib, baseCalculo: fromCents(baseCents), ibsUf, ibsMun, cbs },
    totalCents: toCents(ibsUf.valor) + toCents(ibsMun.valor) + toCents(cbs.valor),
  };
}

/** Venda a prazo informa `1`; as demais formas são à vista. */
const DEFERRED_PAYMENTS = new Set(['05', '15']);
/** Formas em que a SEFAZ exige dizer se a maquininha é integrada ao sistema. */
const ELECTRONIC_PAYMENTS = new Set(['03', '04', '17']);

function buildPayment(input: FiscalEmissionInput, paidAmount: number): FormaPagamentoProps {
  if (input.isReturn) return { formaPagamento: '90', valor: 0 };
  const code = mapPaymentMethodToSefazCode(input.paymentMethod);
  if (code === '99' && input.model === '65') {
    throw new FiscalError(
      422,
      'FISCAL_PAYMENT_METHOD_REQUIRED',
      'A NFC-e não aceita a forma de pagamento "outros". Informe como o cliente pagou: dinheiro, cartão, PIX, boleto ou crediário.',
    );
  }
  return {
    indicadorPagamento: DEFERRED_PAYMENTS.has(code) ? 1 : 0,
    formaPagamento: code,
    valor: paidAmount,
    ...(code === '99' ? { descricao: cleanTextOrFallback(input.paymentMethod, 60, 'Outros', 2) } : {}),
    ...(ELECTRONIC_PAYMENTS.has(code) ? { tipoIntegracao: 2 as const } : {}),
  };
}

/** Limites da NFC-e (Ajuste SINIEF 19/16). A SEFAZ recusa cada um com um código; aqui a loja sabe antes de enviar. */
function assertNfceAllowed(input: FiscalEmissionInput): void {
  if (input.model !== '65') return;
  const isIdentified = Boolean(normalizeCpfOrCnpj(input.customerDocument || ''));
  if (input.totalBrl >= 200_000) {
    throw new FiscalError(422, 'FISCAL_NFCE_LIMIT', 'Venda a partir de R$ 200.000,00 não pode sair em NFC-e. Emita uma NF-e (Modelo 55).');
  }
  if (isIdentified) return;
  if (input.isDelivery) {
    throw new FiscalError(422, 'FISCAL_RECIPIENT_REQUIRED', 'Venda com entrega exige o CPF ou CNPJ e o endereço do cliente na NFC-e.');
  }
  if (input.totalBrl >= 10_000) {
    throw new FiscalError(422, 'FISCAL_RECIPIENT_REQUIRED', 'Venda a partir de R$ 10.000,00 exige o CPF ou CNPJ do cliente na NFC-e.');
  }
}

/** Entrega em domicílio identifica quem leva a mercadoria: aqui, a própria loja. */
function buildTransport(input: FiscalEmissionInput, issuer: FiscalIssuer): NFeProps['transporte'] {
  if (input.model === '65' && input.isDelivery) {
    return {
      modalidadeFrete: 3,
      cnpjTransportadora: normalizeCpfOrCnpj(issuer.cnpj),
      nomeTransportadora: cleanText(issuer.razaoSocial, 60),
    };
  }
  return { modalidadeFrete: input.model === '55' && input.freightBrl ? 0 : 9 };
}

const HOMOLOGATION_ITEM = 'NOTA FISCAL EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL';
const SIMPLES_NOTICE = {
  simples_nacional: 'DOCUMENTO EMITIDO POR ME OU EPP OPTANTE PELO SIMPLES NACIONAL. NAO GERA DIREITO A CREDITO FISCAL DE IPI.',
  mei: 'DOCUMENTO EMITIDO POR MEI OPTANTE PELO SIMPLES NACIONAL. NAO GERA DIREITO A CREDITO FISCAL DE IPI.',
};
/** Desde 01/04/2026 a alíquota zero de PIS e COFINS paga 10% da padrão no regime regular; a nota precisa citar a lei. */
const ZERO_RATE_CUT_START = '2026-04-01';
const ZERO_RATE_CUT_NOTICE = 'OPERACAO COM ALIQUOTA ZERO DE PIS/PASEP E COFINS SUJEITA A REDUCAO LINEAR DA LEI COMPLEMENTAR 224/2025.';

export interface NfeBuildOptions {
  issuer: FiscalIssuer;
  environment: 'homologacao' | 'producao';
  issuedAt: Date;
  /** Emissão fora do caminho normal: 9 = NFC-e sem conexão; 6 e 7 = SEFAZ de contingência. */
  contingency?: { type: 6 | 7 | 9; since: Date; reason: string };
}

export function buildNfe(input: FiscalEmissionInput, options: NfeBuildOptions): NFeProps {
  const { issuer, environment, issuedAt, contingency } = options;
  const regular = input.taxRegime === 'regime_regular';
  const isReturn = Boolean(input.isReturn);
  assertNfceAllowed(input);
  const taxDate = resolveTaxDate(getCalendarDateSaoPaulo(issuedAt), isReturn ? input.referenceAccessKey : undefined);
  const originUf = upper(issuer.address.uf);
  const taxesOnTop = regular && isTaxCollected(taxDate);

  const recipient = buildRecipient(input);
  if (input.model === '65' && input.isDelivery && upper(input.customerAddress?.uf) !== originUf) {
    throw new FiscalError(422, 'FISCAL_NFCE_OTHER_STATE', 'A NFC-e só vale para entrega dentro do estado da loja. Emita uma NF-e (Modelo 55).');
  }
  const declaredUf = upper(input.customerUf);
  const addressUf = upper(input.customerAddress?.uf);
  // Quem compra no balcão sem inscrição estadual faz operação interna, mesmo que more em outro estado. A emissão automática não informa a UF nesse caso.
  const isInPersonForeignConsumer =
    !isReturn && !input.isDelivery && recipient?.indicadorIE === 9 && (declaredUf || originUf) === originUf;
  if (input.model === '55' && declaredUf && addressUf && declaredUf !== addressUf && !isInPersonForeignConsumer) {
    throw new FiscalError(
      400,
      'FISCAL_RECIPIENT_UF_MISMATCH',
      `A UF informada (${declaredUf}) difere da UF do endereço do destinatário (${addressUf}). Corrija o cadastro antes de emitir.`,
    );
  }
  const recipientUf = input.model === '55'
    ? (isInPersonForeignConsumer ? originUf : addressUf || declaredUf || originUf)
    : originUf;
  const recipientIndIE = recipient?.indicadorIE ?? 9;

  const weights = input.items.map((it) => it.itemTotalBrl ?? 0);
  // NFC-e não tem frete: o valor da entrega entra como outras despesas.
  const freight = allocateByWeight(input.model === '55' ? input.freightBrl || 0 : 0, weights);
  const additions = allocateByWeight((input.additionsBrl || 0) + (input.model === '65' ? input.freightBrl || 0 : 0), weights);
  const contexts = input.items.map((it, idx) => readItemContext(input, it, idx, originUf, recipientUf, recipientIndIE));

  let split: TaxExclusiveItem[] | null = null;
  if (taxesOnTop && !input.pricesExcludeIbsCbs) {
    split = splitTaxIncludedItems(
      input.items.map((it, idx) => {
        const ibs = it.ibsCbs ? splitIbsRate(it.ibsCbs.pIBS, taxDate) : { state: 0, city: 0 };
        return {
          grossCents: toCents(it.itemTotalBrl ?? 0),
          discountCents: toCents(it.discountBrl || 0),
          freightCents: toCents(freight[idx]),
          additionsCents: toCents(additions[idx]),
          icmsPercent: contexts[idx].icmsPercent,
          icmsReductionPercent: contexts[idx].icmsReductionPercent,
          fcpPercent: contexts[idx].fcpPercent,
          reductionPercent: contexts[idx].reductionPercent,
          rates: { ibsState: ibs.state, ibsCity: ibs.city, cbs: it.ibsCbs?.pCBS ?? 0 },
          excludeIbsCbsFromIcmsBase: input.excludeIbsCbsFromIcmsBase === true,
        };
      }),
    );
  }

  let noteCents = 0;
  const products = input.items.map((it, idx): ProdutoProps => {
    const ctx = contexts[idx];
    const amounts = split?.[idx] ?? {
      productCents: toCents(it.itemTotalBrl ?? 0),
      discountCents: toCents(it.discountBrl || 0),
      freightCents: toCents(freight[idx]),
      additionsCents: toCents(additions[idx]),
    };
    const baseCents = amounts.productCents - amounts.discountCents + amounts.freightCents + amounts.additionsCents;
    const ibsRates = it.ibsCbs ? splitIbsRate(it.ibsCbs.pIBS, taxDate) : { state: 0, city: 0 };
    const icms = taxesOnTop
      ? computeCollectedItemTaxes(baseCents, {
          ...ctx,
          rates: { ibsState: ibsRates.state, ibsCity: ibsRates.city, cbs: it.ibsCbs?.pCBS ?? 0 },
          excludeIbsCbsFromIcmsBase: input.excludeIbsCbsFromIcmsBase === true,
        }).icms
      : computeIcms(baseCents, ctx);
    const icmsCents = icms.icmsCents + icms.fcpCents;
    const { pis, cofins } = buildPisCofins(input, it, baseCents - icmsCents, taxDate);
    // A base do IBS/CBS não inclui os tributos que ele substitui (LC 214/2025, art. 12, § 2º).
    const ibsCbs = buildIbsCbs(
      it,
      Math.max(0, baseCents - icmsCents - toCents(pis.valor) - toCents(cofins.valor)),
      ctx.reductionPercent,
      taxDate,
    );
    const itemCents = baseCents + (taxesOnTop ? ibsCbs?.totalCents ?? 0 : 0);
    noteCents += itemCents;
    const simples = buildSimplesIbsCbs(input, it, baseCents, taxDate);

    const isTestNfce = environment === 'homologacao' && input.model === '65' && idx === 0;
    const cest = digitsOf(it.cest);
    const gtin = officialGtin(it.gtin);
    return {
      numero: idx + 1,
      codigo: cleanTextOrFallback(it.sku || it.productId, 60, `ITEM-${idx + 1}`),
      descricao: isTestNfce ? HOMOLOGATION_ITEM : cleanText(it.name, 120),
      ncm: it.ncm,
      ...(cest.length === 7 ? { cest } : {}),
      ...(regular && it.cBenef && BENEFIT_CSTS.has(ctx.situation) ? { codigoBeneficioFiscal: it.cBenef } : {}),
      ...(gtin ? { ean: gtin } : {}),
      cfop: it.cfop,
      unidade: cleanText(it.unit, 6) || 'UN',
      quantidade: it.qty,
      valorUnitario: split ? Number((fromCents(amounts.productCents) / it.qty).toFixed(10)) : it.unitPrice,
      valorTotal: fromCents(amounts.productCents),
      ...(amounts.discountCents ? { valorDesconto: fromCents(amounts.discountCents) } : {}),
      ...(amounts.freightCents ? { valorFrete: fromCents(amounts.freightCents) } : {}),
      ...(amounts.additionsCents ? { outrasDespesas: fromCents(amounts.additionsCents) } : {}),
      icms: buildIcms(regular, ctx, it.origin, icms),
      pis,
      cofins,
      ...(ibsCbs ? { ibsCbs: ibsCbs.group } : {}),
      ...(taxesOnTop ? { valorItem: fromCents(itemCents) } : {}),
      // Revenda de mercadorias (Anexo I do Simples).
      ...(simples ? { ibsCbs: simples, atividadeSimplesNacional: '01' as const } : {}),
    };
  });

  const isConsumerElsewhere = recipientUf !== originUf && recipientIndIE === 9;
  if (regular && !isReturn && isConsumerElsewhere && contexts.some((c) => CST_WITH_RATE.has(c.situation))) {
    throw new FiscalError(
      422,
      'FISCAL_DIFAL_NOT_SUPPORTED',
      `Empresa do regime regular que vende a consumidor de outro estado precisa recolher o DIFAL para ${recipientUf}, e o CampoPet ainda não faz esse cálculo. Emita esta nota com o seu contador.`,
    );
  }
  if (regular && !isReturn && recipientUf !== originUf && contexts.some((c) => c.situation === '60')) {
    throw new FiscalError(
      422,
      'FISCAL_ST_OTHER_STATE',
      `O ICMS-ST deste produto foi pago para ${originUf} e não cobre a venda para ${recipientUf}, que tem o próprio ICMS. O CampoPet ainda não faz esse cálculo. Emita esta nota com o seu contador.`,
    );
  }
  if (taxesOnTop && !isReturn && recipient?.indicadorIE === 1 && input.items.some((it) => it.ibsCbsClass === FARM_INPUT_CLASS)) {
    throw new FiscalError(
      422,
      'FISCAL_DEFERRAL_NOT_SUPPORTED',
      'Insumo agropecuário vendido a quem tem inscrição estadual pode ter o IBS e a CBS adiados (LC 214/2025, art. 138, § 2º), e o CampoPet ainda não faz esse cálculo. Emita esta nota com o seu contador.',
    );
  }
  const fiscoNotices: string[] = [];
  if (taxDate >= ZERO_RATE_CUT_START && products.some((p) => p.pis.cst === '06')) {
    fiscoNotices.push(ZERO_RATE_CUT_NOTICE);
  }
  const icmsBaseProc = cleanText(input.icmsBaseProcessNumber, 60);
  if (taxesOnTop && input.excludeIbsCbsFromIcmsBase && icmsBaseProc) {
    fiscoNotices.push(`IBS E CBS EXCLUIDOS DA BASE DE CALCULO DO ICMS CONFORME PROCESSO ${icmsBaseProc}.`);
  }
  const paidAmount = taxesOnTop ? fromCents(noteCents) : input.totalBrl;
  return {
    identificacao: {
      naturezaOperacao: cleanText(
        input.operationNature || (isReturn ? 'DEVOLUCAO DE MERCADORIA' : 'VENDA DE MERCADORIA'),
        60,
      ),
      modelo: input.model,
      tipoOperacao: input.isEntry ? 0 : 1,
      destinoOperacao: recipientUf === originUf ? 1 : 2,
      finalidade: isReturn ? 4 : 1,
      consumidorFinal: recipient && recipient.indicadorIE !== 9 ? 0 : 1,
      presencaComprador: isReturn
        ? 0
        : recipientUf !== originUf
          ? 9
          : input.model === '65' && input.isDelivery
            ? 4
            : input.model === '55' && input.isDelivery
              ? 9
              : 1,
      uf: originUf,
      municipio: digitsOf(issuer.address.codigoMunicipio),
      serie: Number(input.serie) || 1,
      numero: input.number,
      dataEmissao: issuedAt,
      ambiente: environment === 'producao' ? 1 : 2,
      tipoEmissao: contingency?.type ?? 1,
      tipoImpressao: input.model === '65' ? 4 : 1,
      ...(contingency
        ? { dataHoraContingencia: contingency.since, justificativaContingencia: cleanText(contingency.reason, 256) }
        : {}),
      ...(isReturn && input.referenceAccessKey
        ? { notasReferenciadas: [{ tipo: 'nfe' as const, chaveAcesso: input.referenceAccessKey }] }
        : {}),
    },
    emitente: {
      cnpj: normalizeCpfOrCnpj(issuer.cnpj),
      razaoSocial: cleanText(issuer.razaoSocial, 60),
      nomeFantasia: cleanText(issuer.nomeFantasia, 60) || undefined,
      inscricaoEstadual: digitsOf(issuer.stateRegistration),
      // A biblioteca ainda não lista o código 4 (MEI), que o leiaute aceita.
      regimeTributario: Number(issuer.crt) as 1 | 3,
      endereco: toAddress(issuer.address),
    },
    ...(recipient ? { destinatario: recipient } : {}),
    produtos: products,
    transporte: buildTransport(input, issuer),
    pagamento: { pagamentos: [buildPayment(input, paidAmount)] },
    ...(regular ? {} : { informacoesComplementares: SIMPLES_NOTICE[input.taxRegime === 'mei' ? 'mei' : 'simples_nacional'] }),
    ...(fiscoNotices.length > 0 ? { informacoesFisco: fiscoNotices.join(' ') } : {}),
    ...(taxesOnTop ? { valorTotalNota: fromCents(noteCents) } : {}),
  };
}
