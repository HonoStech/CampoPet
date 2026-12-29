/** Impostos de cada item na emissão: a tabela da loja, quando o produto a segue, ou os códigos digitados no cadastro. */
import { resolveIcmsSituationCode, resolveOutboundSaleCfop } from '../src/lib/fiscalAutomation.ts';
import { digitsOf, resolveItemTaxes, SIMPLES_ONLY_CSOSN, typedPisCofins } from '../src/lib/itemTaxes.ts';
import { interstateIcmsPercent } from '../src/lib/ufFiscalRules.ts';
import type { Product, ReturnSourceItem, TaxSetup } from '../src/types/domain.ts';
import { storeTaxSetup, type FiscalContext } from './fiscalContext.ts';
import { FiscalError } from './fiscalErrors.ts';
import type { FiscalEmissionItem } from './fiscalTypes.ts';
import { CST_WITH_RATE } from './sefaz/nfeMapper.ts';

export interface EmissionOperation {
  model: '55' | '65';
  customerUf?: string;
  isReturn?: boolean;
  /** Devolução de uma venda da própria loja. */
  isEntry?: boolean;
  /** Quem compra não é contribuinte do ICMS. */
  toConsumer?: boolean;
  /** Itens da nota que está sendo devolvida, quando a loja a tem guardada. */
  originals?: ReturnSourceItem[];
}

type ItemTaxFields = Pick<
  FiscalEmissionItem,
  | 'csosn' | 'cest' | 'origin' | 'icmsPercent' | 'icmsReductionPercent' | 'fcpPercent' | 'cBenef' | 'pisCofins'
  | 'pisPercent' | 'cofinsPercent' | 'ibsPercent' | 'cbsPercent' | 'ibsCbsClass' | 'taxVersion'
>;

/** Redução e isenção valem dentro do estado. Para fora, a venda sai pela alíquota cheia entre estados. */
const INTERNAL_ONLY = new Set(['20', '40']);

function tableTaxes(product: Product, setup: TaxSetup, isInterstate: boolean): { fields: ItemTaxFields; missing: string[] } {
  const taxes = resolveItemTaxes(product, setup);
  const losesBenefit = isInterstate && INTERNAL_ONLY.has(taxes.situation);
  return {
    missing: taxes.missing,
    fields: {
      csosn: losesBenefit ? '00' : taxes.situation,
      cest: taxes.cest || undefined,
      origin: taxes.origin,
      icmsPercent: taxes.icmsPercent,
      icmsReductionPercent: losesBenefit ? undefined : taxes.icmsReductionPercent,
      fcpPercent: taxes.fcpPercent,
      cBenef: losesBenefit ? undefined : taxes.cBenef,
      pisCofins: taxes.pisCofins,
      pisPercent: taxes.pisPercent,
      cofinsPercent: taxes.cofinsPercent,
      ibsCbsClass: taxes.ibsCbsClass || undefined,
      taxVersion: setup.version,
    },
  };
}

function typedTaxes(source: FiscalEmissionItem | Product | undefined): ItemTaxFields {
  if (!source) return {};
  const { csosn, cest, origin, icmsPercent, pisPercent, cofinsPercent, ibsPercent, cbsPercent, ibsCbsClass } = source;
  const kind = typedPisCofins(source);
  const pisCofins = kind === 'tributado' ? undefined : kind;
  return {
    csosn: csosn || undefined, cest: cest || undefined, origin: origin || undefined, icmsPercent, pisPercent, cofinsPercent,
    ibsPercent, cbsPercent, ibsCbsClass: ibsCbsClass || undefined, pisCofins,
  };
}

function withDefaults(first: ItemTaxFields, rest: ItemTaxFields): ItemTaxFields {
  const known = Object.fromEntries(Object.entries(first).filter(([, value]) => value !== undefined));
  return { ...rest, ...known };
}

/**
 * A devolução desfaz a nota original: repete os impostos dela, inclusive o que ela não tinha. Nem a tabela de hoje nem
 * o cadastro completam nada. O que o sistema não sabe repetir é recusado, em vez de sair com imposto a mais ou a menos.
 */
function repeatOriginalTaxes(original: ReturnSourceItem, ctx: FiscalContext, isEntry: boolean): ItemTaxFields {
  const regular = ctx.taxRegime === 'regime_regular';
  const fields: ItemTaxFields = {
    csosn: resolveIcmsSituationCode(original.csosn, ctx.taxRegime),
    cest: original.cest, origin: original.origin, cBenef: original.cBenef, taxVersion: original.taxVersion,
    icmsPercent: original.icmsPercent, icmsReductionPercent: original.icmsReductionPercent, fcpPercent: original.fcpPercent,
    pisCofins: original.pisCofins, pisPercent: original.pisPercent, cofinsPercent: original.cofinsPercent,
    ibsPercent: original.ibsPercent, cbsPercent: original.cbsPercent, ibsCbsClass: original.ibsCbsClass,
  };
  const wasRegular = digitsOf(original.csosn).length === 2;
  if (isEntry) {
    if (wasRegular !== regular) {
      throw new FiscalError(
        422,
        'FISCAL_RETURN_REGIME_CHANGED',
        `A venda de ${original.name} foi feita ${wasRegular ? 'no regime regular' : 'no Simples'}, e a loja mudou de regime depois. Emita esta devolução com o seu contador, para não criar imposto que a nota original não teve.`,
      );
    }
    return fields;
  }
  if (original.blockedReason) throw new FiscalError(422, 'FISCAL_RETURN_TAX_NOT_SUPPORTED', original.blockedReason);
  const hasIcms = Number(original.icmsPercent) > 0;
  if (regular && !hasIcms && CST_WITH_RATE.has(String(fields.csosn))) {
    throw new FiscalError(
      422,
      'FISCAL_RETURN_TAX_NOT_SUPPORTED',
      `A nota do fornecedor não destaca o ICMS de ${original.name}. Veja com o contador como devolver: o sistema não inventa a alíquota.`,
    );
  }
  // No Simples, o ICMS da compra volta nos campos próprios da nota (Resolução CGSN 140/2018, art. 59, § 9º).
  if (ctx.taxRegime === 'simples_nacional' && wasRegular && hasIcms) fields.csosn = '900';
  return fields;
}

/**
 * Na venda, o produto que segue a tabela ignora qualquer imposto enviado pela tela. Na devolução vêm antes os
 * impostos da nota original, porque a devolução desfaz aquela operação.
 */
export function resolveEmissionTaxes(
  raw: FiscalEmissionItem,
  product: Product | undefined,
  ctx: FiscalContext,
  operation: EmissionOperation,
): { fields: ItemTaxFields & { cfop: string }; missing: string[] } {
  const customerUf = String(operation.customerUf || '').trim().toUpperCase();
  const isInterstate = operation.model === '55' && Boolean(customerUf) && customerUf !== ctx.uf;
  const { pisCofins, icmsReductionPercent, fcpPercent, cBenef, taxVersion } = raw;
  const sent = withDefaults({ pisCofins, icmsReductionPercent, fcpPercent, cBenef, taxVersion }, typedTaxes(raw));

  let fields: ItemTaxFields;
  let missing: string[] = [];
  const isByTable = product?.taxByTable === true;
  const original = operation.originals?.find((item) => item.itemNumber === Number(raw.originalItemNumber));
  if (operation.isReturn && original?.csosn) {
    fields = repeatOriginalTaxes(original, ctx, operation.isEntry === true);
  } else if (product && isByTable) {
    const { setup, problem } = storeTaxSetup(ctx);
    if (setup && !problem) {
      const table = tableTaxes(product, setup, isInterstate);
      fields = operation.isReturn ? withDefaults(sent, table.fields) : table.fields;
      missing = operation.isReturn ? [] : table.missing;
    } else if (operation.isReturn) {
      fields = sent;
    } else {
      throw new FiscalError(422, 'FISCAL_TAX_SETUP_REQUIRED', `${problem} O proprietário faz isso em Hub Fiscal > Impostos.`);
    }
  } else {
    fields = withDefaults(sent, typedTaxes(product));
  }

  const typedCode = digitsOf(fields.csosn);
  if (ctx.taxRegime === 'regime_regular' && !operation.isReturn && SIMPLES_ONLY_CSOSN.has(typedCode)) {
    throw new FiscalError(
      422,
      'FISCAL_CSOSN_OF_SIMPLES',
      `${raw.name || product?.name || 'O item'} está com o CSOSN ${typedCode}, que só vale no Simples. Troque pelo CST que o contador indicar ou passe o produto a seguir a tabela em Hub Fiscal > Impostos.`,
    );
  }
  const csosn = resolveIcmsSituationCode(fields.csosn, ctx.taxRegime);
  // O documento guarda a alíquota que sai na nota: a devolução precisa repetir a mesma.
  const isInterstateSale = ctx.taxRegime === 'regime_regular' && isInterstate && !operation.isReturn && CST_WITH_RATE.has(csosn);
  return {
    missing,
    fields: {
      ...fields,
      ...(isInterstateSale
        ? { icmsPercent: interstateIcmsPercent(ctx.uf, customerUf, fields.origin), fcpPercent: undefined }
        : {}),
      csosn,
      cfop: resolveOutboundSaleCfop({
        rawCfop: isByTable ? undefined : raw.cfop || product?.cfop,
        csosn,
        storeUf: ctx.uf,
        customerUf,
        toConsumer: operation.toConsumer && ctx.taxRegime !== 'mei',
        model: operation.model,
        isReturn: operation.isReturn,
        isEntry: operation.isEntry,
      }),
    },
  };
}
