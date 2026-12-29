/** Campos e textos que a tabela de impostos e o ajuste de um produto têm em comum. */
import React from 'react';
import { describeItemTaxes, type ItemTaxes, percentLabel, pisCofinsLabel, TAX_GROUPS } from '../../lib/itemTaxes.ts';
import { parseDecimalInput } from '../../lib/utils.ts';
import type { IcmsTreatment, PisCofinsKind, TaxableProduct, TaxChoice, TaxPurpose, TaxRegime } from '../../types/domain.ts';
import { FIELD, LABEL, TEXT, WARNING } from './panel.ts';

export const REGIME_LABELS: Record<TaxRegime, string> = {
  mei: 'MEI',
  simples_nacional: 'Simples Nacional',
  regime_regular: 'Regime regular (lucro presumido ou real)',
};

export const PURPOSE_LABELS: Record<TaxPurpose, string> = { producao: 'Para criação', pet: 'Para animal de estimação' };

export const PIS_COFINS_KINDS: PisCofinsKind[] = ['tributado', 'monofasico', 'aliquota_zero'];

export function icmsLabel(treatment: IcmsTreatment, regime: TaxRegime): string {
  const regular = regime === 'regime_regular';
  return {
    nota: 'Conforme a nota do fornecedor',
    normal: regular ? 'Tributado (CST 00)' : 'Dentro do DAS (CSOSN 102)',
    st_paga: `Já pago por substituição (${regular ? 'CST 60' : 'CSOSN 500'})`,
    reduzida: 'Com base reduzida (CST 20)',
    isento: 'Isento (CST 40)',
  }[treatment];
}

const icmsTreatments = (regime: TaxRegime): IcmsTreatment[] =>
  regime === 'regime_regular' ? ['nota', 'normal', 'st_paga', 'reduzida', 'isento'] : ['nota', 'normal', 'st_paga'];

/** As respostas em uma linha. */
export function describeChoice(choice: TaxChoice, regime: TaxRegime): string {
  return [
    choice.group && TAX_GROUPS[choice.group].label,
    choice.purpose && PURPOSE_LABELS[choice.purpose],
    choice.icms && `ICMS: ${icmsLabel(choice.icms, regime)}`,
    choice.icmsPercent && `alíquota de ${percentLabel(choice.icmsPercent)}`,
    choice.fcpPercent !== undefined && `fundo de pobreza de ${percentLabel(choice.fcpPercent)}`,
    choice.icmsReductionPercent && `redução de ${percentLabel(choice.icmsReductionPercent)}`,
    choice.cBenef && `cBenef ${choice.cBenef}`,
    choice.situation && `código ${choice.situation}`,
    choice.cest && `CEST ${choice.cest}`,
    choice.pisCofins && `PIS/COFINS ${pisCofinsLabel(choice.pisCofins)}`,
    choice.ibsCbsClass && `IBS/CBS ${choice.ibsCbsClass}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** De onde saíram os impostos do produto. */
export function describeTaxSource(taxes: ItemTaxes): string {
  if (taxes.source === 'produto') return 'Ajuste feito só neste produto';
  if (taxes.source === 'ncm') return 'Regra da loja para este NCM';
  return taxes.group ? `Tabela da loja, categoria "${TAX_GROUPS[taxes.group].label}"` : 'Tabela da loja';
}

interface TaxResultProps {
  taxes: ItemTaxes;
  regime: TaxRegime;
  product?: Pick<TaxableProduct, 'stPaid' | 'stPaidFrom'>;
}

/** Como o produto sai na nota, de onde veio cada parte e o que ainda falta. */
export const TaxResult: React.FC<TaxResultProps> = ({ taxes, regime, product }) => (
  <>
    <div className="space-y-1 rounded-lg bg-[#F7F3E7] p-3 text-xs dark:bg-[#161A12]" aria-live="polite">
      <p className="font-semibold">Como sai na nota</p>
      <p className="tabular-nums">{describeItemTaxes(taxes, regime)}</p>
      <p className={TEXT}>{describeTaxSource(taxes)}.</p>
      {regime !== 'mei' && product?.stPaidFrom && (
        <p className={TEXT}>
          {product.stPaid ? 'O ICMS já foi pago por substituição' : 'Sem prova de ICMS já pago por substituição'}: {product.stPaidFrom}.
        </p>
      )}
      {taxes.notices.map((notice) => (
        <p key={notice} className={TEXT}>
          {notice}
        </p>
      ))}
    </div>
    {taxes.missing.length > 0 && <p className={WARNING}>Para a nota sair, ainda falta {taxes.missing.join(' e ')}.</p>}
  </>
);

export const percentText = (value: number | undefined) => (value === undefined ? '' : String(value).replace('.', ','));
/** Vazio fica de fora. O que não é número vira NaN, que a conferência recusa. */
export const readPercent = (text: string) => (text.trim() ? (parseDecimalInput(text) ?? Number.NaN) : undefined);

/** ICMS como está escrito nos campos. */
export interface IcmsForm {
  icms: IcmsTreatment | '';
  icmsPercent: string;
  fcpPercent: string;
  icmsReductionPercent: string;
  cBenef: string;
}

export const icmsForm = (value: TaxChoice): IcmsForm => ({
  icms: value.icms ?? '',
  icmsPercent: percentText(value.icmsPercent),
  fcpPercent: percentText(value.fcpPercent),
  icmsReductionPercent: percentText(value.icmsReductionPercent),
  cBenef: value.cBenef ?? '',
});

export const readIcms = (form: IcmsForm) => ({
  icms: form.icms || undefined,
  icmsPercent: readPercent(form.icmsPercent),
  fcpPercent: readPercent(form.fcpPercent),
  icmsReductionPercent: readPercent(form.icmsReductionPercent),
  cBenef: form.cBenef.trim() || undefined,
});

interface IcmsFieldsProps {
  regime: TaxRegime;
  form: IcmsForm;
  onChange: (change: Partial<IcmsForm>) => void;
  /** O que vale sem escolha. Existe só no ajuste de um produto. */
  inheritedText?: string;
  /** Alíquota e fundo de pobreza usados quando o campo fica vazio. */
  usualPercent?: string;
  usualFcp?: string;
  /** O caso especial escolhido também pode ter código de benefício. */
  hasSpecialCase?: boolean;
}

/** Como fica o ICMS na venda. Alíquota, redução e benefício só existem no regime regular. */
export const IcmsFields: React.FC<IcmsFieldsProps> = ({ regime, form, onChange, inheritedText, usualPercent, usualFcp, hasSpecialCase }) => {
  const isReduced = form.icms === 'reduzida';
  const input = (field: 'icmsPercent' | 'fcpPercent' | 'icmsReductionPercent' | 'cBenef', label: string, placeholder = '') => (
    <label className={`${LABEL} w-36`}>
      {label}
      <input
        type="text"
        inputMode={field === 'cBenef' ? 'text' : 'decimal'}
        value={form[field]}
        onChange={(e) => onChange({ [field]: e.target.value })}
        placeholder={placeholder}
        className={FIELD}
      />
    </label>
  );
  return (
    <>
      <label className={`${LABEL} min-w-52 flex-1`}>
        ICMS na venda
        <select value={form.icms} onChange={(e) => onChange({ icms: e.target.value as IcmsForm['icms'] })} className={FIELD}>
          {inheritedText && <option value="">{inheritedText}</option>}
          {icmsTreatments(regime).map((treatment) => (
            <option key={treatment} value={treatment}>
              {icmsLabel(treatment, regime)}
            </option>
          ))}
        </select>
      </label>
      {regime === 'regime_regular' && form.icms !== 'st_paga' && form.icms !== 'isento' && (
        <>
          {input('icmsPercent', 'Alíquota própria (%)', usualPercent)}
          {input('fcpPercent', 'Fundo de pobreza (%)', usualFcp)}
        </>
      )}
      {isReduced && input('icmsReductionPercent', 'Redução da base (%)')}
      {(isReduced || form.icms === 'isento' || (hasSpecialCase && regime === 'regime_regular')) && input('cBenef', 'Benefício (cBenef)')}
    </>
  );
};
