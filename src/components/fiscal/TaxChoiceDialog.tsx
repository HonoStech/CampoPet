import React, { useState } from 'react';
import { setProductTaxesViaServer } from '../../lib/apiClient.ts';
import { classifyError } from '../../lib/errorHandling.ts';
import { IBS_CBS_CLASSES } from '../../lib/ibsCbsRates.ts';
import {
  cestOptions,
  cleanTaxChoice,
  digitsOf,
  pisCofinsLabel,
  resolveItemTaxes,
  SPECIAL_SITUATIONS,
  TAX_GROUP_KEYS,
  TAX_GROUPS,
} from '../../lib/itemTaxes.ts';
import type {
  PisCofinsKind,
  SanitizedFiscalConfigDTO,
  TaxableProduct,
  TaxChoice,
  TaxChoiceScope,
  TaxGroupKey,
  TaxPurpose,
  TaxSetup,
} from '../../types/domain.ts';
import { Dialog } from '../Dialog.tsx';
import { DANGER, FIELD, LABEL, PRIMARY, SECONDARY, WARNING } from './panel.ts';
import { IcmsFields, icmsForm, icmsLabel, type IcmsForm, percentText, PIS_COFINS_KINDS, PURPOSE_LABELS, readIcms, TaxResult } from './TaxFields.tsx';

const SITUATION_TEXT: Record<string, string> = {
  '103': '103: isenção do Simples para a faixa de receita',
  '300': '300: imune, como livro e jornal',
  '400': '400: não tributado pelo Simples',
  '900': '900: outros',
  '41': '41: não tributado',
  '90': '90: outros',
};

interface ChoiceForm extends IcmsForm {
  group: TaxGroupKey | '';
  purpose: TaxPurpose | '';
  cest: string;
  pisCofins: PisCofinsKind | '';
  ibsCbsClass: string;
  situation: string;
}

const choiceForm = (choice: TaxChoice): ChoiceForm => ({
  ...icmsForm(choice),
  group: choice.group ?? '',
  purpose: choice.purpose ?? '',
  cest: choice.cest ?? '',
  pisCofins: choice.pisCofins ?? '',
  ibsCbsClass: choice.ibsCbsClass ?? '',
  situation: choice.situation ?? '',
});

const readChoice = (form: ChoiceForm) => ({
  ...readIcms(form),
  group: form.group || undefined,
  purpose: form.purpose || undefined,
  cest: form.cest.trim() || undefined,
  pisCofins: form.pisCofins || undefined,
  ibsCbsClass: form.ibsCbsClass || undefined,
  situation: form.situation || undefined,
});

interface TaxChoiceDialogProps {
  storeId: string;
  /** Quem ainda usa códigos digitados vem com o que o cadastro dele já dizia. */
  product: TaxableProduct;
  setup: TaxSetup;
  isOwner: boolean;
  onSaved: (message: string, config: SanitizedFiscalConfigDTO) => void;
  onClose: () => void;
}

/** Ajuste dos impostos de um produto ou de todos os que têm o mesmo NCM, com o resultado na hora. */
export const TaxChoiceDialog: React.FC<TaxChoiceDialogProps> = ({ storeId, product, setup, isOwner, onSaved, onClose }) => {
  const { regime } = setup;
  const isMei = regime === 'mei';
  const [ncm, setNcm] = useState(digitsOf(product.ncm));
  const [scope, setScope] = useState<'produto' | 'ncm'>('produto');
  const [edits, setEdits] = useState<Partial<ChoiceForm>>({});
  const [isSaving, setIsSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const rule = setup.ncmRules.find((r) => r.ncm === ncm);
  const own = product.taxChoice?.ncm === ncm ? product.taxChoice : undefined;
  const form: ChoiceForm = { ...choiceForm({ ...(scope === 'ncm' ? rule : {}), ...own }), ...edits };
  const { choice, problems } = cleanTaxChoice(readChoice(form), ncm, regime);
  const change = (values: Partial<ChoiceForm>) => setEdits({ ...edits, ...values });

  /** O mesmo cálculo da nota, com o ajuste ainda não gravado. */
  const resolve = (values: TaxChoice) => {
    const facts = { ncm, cest: product.cest, origin: product.origin, stPaid: product.stPaid, stPaidFrom: product.stPaidFrom };
    // Sem nenhuma resposta não há ajuste: vale a tabela, como o servidor grava.
    const adjusted = Object.values(values).some((value) => value !== undefined) ? [{ ncm, ...values }] : [];
    if (scope === 'produto') return resolveItemTaxes({ ...facts, taxChoice: adjusted[0] }, setup);
    return resolveItemTaxes(facts, { ...setup, ncmRules: [...setup.ncmRules.filter((r) => r.ncm !== ncm), ...adjusted] });
  };
  const taxes = resolve(choice);
  const above = scope === 'produto' ? rule : undefined;
  const groupRule = taxes.group ? setup.groups[taxes.group] : undefined;
  const usualGroup = resolve({ ...choice, group: undefined }).group;
  const usualIcms = above?.icms ?? groupRule?.icms ?? 'nota';
  const usualPurpose = above?.purpose ?? groupRule?.purpose;
  const usualPercent = above?.icmsPercent ?? groupRule?.icmsPercent ?? setup.icmsPercent;
  const usualFcp = above?.fcpPercent ?? groupRule?.fcpPercent ?? setup.fcpPercent ?? 0;
  const usualPisCofins = resolve({ ...choice, pisCofins: undefined }).pisCofins;
  const usualClass = resolve({ ...choice, ibsCbsClass: undefined }).ibsCbsClass;
  const pisCofinsKinds = PIS_COFINS_KINDS.filter((kind) => kind !== 'monofasico' || cleanTaxChoice({ pisCofins: kind }, ncm, regime).problems.length === 0);

  const save = async (kind: TaxChoiceScope, values: TaxChoice, message: string) => {
    setIsSaving(true);
    setErrorMsg('');
    try {
      const { config } = await setProductTaxesViaServer(storeId, product.id, { scope: kind, choice: values, ncm });
      onSaved(message, config);
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
      setIsSaving(false);
    }
  };

  return (
    <Dialog label={`Impostos de ${product.name}`} onClose={onClose} isLocked={isSaving} className="max-w-xl">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save(
            scope,
            choice,
            scope === 'ncm' ? `Impostos do NCM ${ncm} ajustados em todos os produtos que seguem a tabela.` : `Impostos de ${product.name} ajustados.`,
          );
        }}
        className="space-y-4 p-5"
      >
        <h2 className="text-base font-bold">Impostos de {product.name}</h2>
        {!product.taxByTable && <p className={WARNING}>Este produto usa os códigos digitados no cadastro. Ao salvar, ele passa a seguir a tabela da loja.</p>}
        <div className="flex flex-wrap items-end gap-3">
          <label className={`${LABEL} w-36`}>
            NCM (8 dígitos)
            <input type="text" inputMode="numeric" required maxLength={10} value={ncm} onChange={(e) => setNcm(digitsOf(e.target.value).slice(0, 8))} className={FIELD} />
          </label>
          {!isMei && (
            <label className={`${LABEL} min-w-52 flex-1`}>
              Categoria
              <select value={form.group} onChange={(e) => change({ group: e.target.value as ChoiceForm['group'] })} className={FIELD}>
                <option value="">{usualGroup ? `Pelo NCM: ${TAX_GROUPS[usualGroup].label}` : 'Informe o NCM'}</option>
                {TAX_GROUP_KEYS.map((key) => (
                  <option key={key} value={key}>
                    {TAX_GROUPS[key].label}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        {!isMei && (
          <>
            {taxes.group && TAX_GROUPS[taxes.group].asksPurpose && (
              <label className={LABEL}>
                O produto é para
                <select value={form.purpose} onChange={(e) => change({ purpose: e.target.value as ChoiceForm['purpose'] })} className={FIELD}>
                  <option value="">{usualPurpose ? `Como na tabela: ${PURPOSE_LABELS[usualPurpose].toLowerCase()}` : 'Ainda não respondido'}</option>
                  <option value="producao">Criação: gado, aves, porcos, cavalos, peixes</option>
                  <option value="pet">Animal de estimação</option>
                </select>
              </label>
            )}
            <div className="flex flex-wrap items-end gap-3">
              <IcmsFields
                regime={regime}
                form={form}
                onChange={change}
                inheritedText={`Como na tabela: ${icmsLabel(usualIcms, regime)}`}
                usualPercent={percentText(usualPercent)}
                usualFcp={percentText(usualFcp)}
                hasSpecialCase={Boolean(form.situation)}
              />
            </div>
            <div>
              <label className={LABEL}>
                CEST (obrigatório quando o ICMS já foi pago por substituição)
                <input
                  type="text"
                  inputMode="numeric"
                  value={form.cest}
                  onChange={(e) => change({ cest: digitsOf(e.target.value).slice(0, 7) })}
                  placeholder={taxes.cest}
                  className={FIELD}
                />
              </label>
              {cestOptions(ncm).length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {cestOptions(ncm).map(({ code, text }) => (
                    <button key={code} type="button" onClick={() => change({ cest: code })} className={SECONDARY}>
                      {text}: {code}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <label className={LABEL}>
              PIS e COFINS
              <select value={form.pisCofins} onChange={(e) => change({ pisCofins: e.target.value as ChoiceForm['pisCofins'] })} className={FIELD}>
                <option value="">Como na tabela: {pisCofinsLabel(usualPisCofins)}</option>
                {pisCofinsKinds.map((kind) => (
                  <option key={kind} value={kind}>
                    {pisCofinsLabel(kind)}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        <details open={Boolean(form.situation || form.ibsCbsClass)}>
          <summary className="cursor-pointer text-xs font-semibold text-[#3D4C20] dark:text-[#CBE09A]">Códigos que o contador indica</summary>
          <div className="mt-2 space-y-3">
            {!isMei && (
              <label className={LABEL}>
                Classificação do IBS e da CBS
                <select value={form.ibsCbsClass} onChange={(e) => change({ ibsCbsClass: e.target.value })} className={FIELD}>
                  <option value="">Como na tabela: {usualClass || 'falta o NCM'}</option>
                  {Object.entries(IBS_CBS_CLASSES).map(([code, { text }]) => (
                    <option key={code} value={code}>
                      {code}: {text}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className={LABEL}>
              {regime === 'regime_regular' ? 'CST' : 'CSOSN'} para caso especial
              <select value={form.situation} onChange={(e) => change({ situation: e.target.value })} className={FIELD}>
                <option value="">Não é caso especial</option>
                {SPECIAL_SITUATIONS[regime].map((code) => (
                  <option key={code} value={code}>
                    {SITUATION_TEXT[code]}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </details>

        <TaxResult taxes={taxes} regime={regime} product={product} />
        {problems.length > 0 && ncm.length === 8 && <p className={WARNING}>{problems.join(' ')}</p>}

        {isOwner && setup.version > 0 && ncm.length === 8 && (
          <fieldset className="space-y-1 text-xs">
            <legend className="mb-1 font-semibold">Vale para</legend>
            <label className="flex items-start gap-2">
              <input type="radio" name="tax-scope" checked={scope === 'produto'} onChange={() => setScope('produto')} className="mt-0.5 accent-[#3D4C20]" />
              Só este produto
            </label>
            <label className="flex items-start gap-2">
              <input type="radio" name="tax-scope" checked={scope === 'ncm'} onChange={() => setScope('ncm')} className="mt-0.5 accent-[#3D4C20]" />
              Todos os produtos com o NCM {ncm}, de agora e os que chegarem
            </label>
          </fieldset>
        )}
        {errorMsg && (
          <p role="alert" className="text-xs font-medium text-rose-700 dark:text-rose-300">
            {errorMsg}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#DFD6BE] pt-3 dark:border-[#323A27]">
          <div className="flex flex-wrap gap-2">
            {own && product.taxByTable && (
              <button type="button" disabled={isSaving} onClick={() => void save('produto', {}, `${product.name} voltou a seguir a tabela da loja.`)} className={SECONDARY}>
                Tirar o ajuste
              </button>
            )}
            {product.taxByTable && (
              <button type="button" disabled={isSaving} onClick={() => void save('digitado', {}, `${product.name} voltou aos códigos digitados no cadastro.`)} className={DANGER}>
                Voltar a digitar os códigos
              </button>
            )}
          </div>
          <div className="ml-auto flex gap-2">
            <button type="button" disabled={isSaving} onClick={onClose} className={SECONDARY}>
              Cancelar
            </button>
            <button type="submit" disabled={isSaving || problems.length > 0} className={PRIMARY}>
              {isSaving ? 'Salvando...' : 'Salvar'}
            </button>
          </div>
        </div>
      </form>
    </Dialog>
  );
};
