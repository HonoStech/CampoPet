/** Impostos de cada item na emissão: a tabela da loja, quando o produto a segue, ou os códigos digitados no cadastro. */
import { resolveIcmsSituationCode, resolveOutboundSaleCfop } from '../src/lib/fiscalAutomation.ts';
import { resolveItemTaxes, typedPisCofins } from '../src/lib/itemTaxes.ts';
import { interstateIcmsPercent } from '../src/lib/ufFiscalRules.ts';
import type { Product, TaxSetup } from '../src/types/domain.ts';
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
  if (product && isByTable) {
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
        model: operation.model,
        isReturn: operation.isReturn,
        isEntry: operation.isEntry,
      }),
    },
  };
}
