import { X } from 'lucide-react';
import React, { useState } from 'react';
import { confirmTaxSetupViaServer, previewTaxSetupViaServer, type TaxDraftRequest } from '../../lib/apiClient.ts';
import { classifyError } from '../../lib/errorHandling.ts';
import { formatCnpj } from '../../lib/fiscalIdentifiers.ts';
import { cleanTaxSetupDraft, GENERAL_ICMS_BY_UF, percentLabel, suggestTaxSetup, TAX_GROUP_KEYS, TAX_GROUPS } from '../../lib/itemTaxes.ts';
import type {
  SanitizedFiscalConfigDTO,
  TaxGroupKey,
  TaxPurpose,
  TaxSetupDraft,
  TaxSetupPreview,
  TaxSetupStatus,
} from '../../types/domain.ts';
import { Dialog } from '../Dialog.tsx';
import { CARD, countLabel, FIELD, type FiscalPanelProps, LABEL, PRIMARY, SECONDARY, TEXT, TITLE, WARNING } from './panel.ts';
import { describeChoice, IcmsFields, icmsForm, type IcmsForm, percentText, PURPOSE_LABELS, readIcms, readPercent, REGIME_LABELS } from './TaxFields.tsx';
import { TaxImpactView } from './TaxImpactView.tsx';

/** Categorias em que a lei tira o PIS e a COFINS da venda de algum produto. */
const PIS_COFINS_GROUPS: { key: TaxGroupKey; text: string }[] = [
  { key: 'medicamento_vet', text: 'já pago na indústria (Lei 10.147/2000)' },
  { key: 'vacina_vet', text: 'alíquota zero (Lei 10.925/2004)' },
  { key: 'defensivo_agro', text: 'alíquota zero (Lei 10.925/2004)' },
  { key: 'semente_adubo', text: 'alíquota zero (Lei 10.925/2004)' },
  { key: 'grao_alimento', text: 'trigo e arroz, alíquota zero (Lei 10.925/2004)' },
  { key: 'animal_vivo', text: 'pintinho de um dia, alíquota zero (Lei 10.925/2004)' },
];

interface GroupForm extends IcmsForm {
  purpose: TaxPurpose | '';
  usesLawList: boolean;
}

/** As respostas como estão escritas na tela. */
interface SetupForm {
  profit: NonNullable<TaxSetupDraft['profit']> | '';
  icmsPercent: string;
  fcpPercent: string;
  includeIbsCbsInIcmsBase: boolean;
  icmsBaseProcessNumber: string;
  groups: Record<TaxGroupKey, GroupForm>;
  ncmRules: TaxSetupDraft['ncmRules'];
  isNewActive: boolean;
  markupPercent: string;
  accountantName: string;
  accountantCrc: string;
}

const byGroup = <T,>(build: (key: TaxGroupKey) => T) => Object.fromEntries(TAX_GROUP_KEYS.map((key) => [key, build(key)])) as Record<TaxGroupKey, T>;

const openForm = (draft: TaxSetupDraft): SetupForm => ({
  profit: draft.profit ?? '',
  icmsPercent: percentText(draft.icmsPercent),
  fcpPercent: percentText(draft.fcpPercent),
  includeIbsCbsInIcmsBase: !draft.excludeIbsCbsFromIcmsBase,
  icmsBaseProcessNumber: draft.icmsBaseProcessNumber ?? '',
  groups: byGroup((key) => ({ ...icmsForm(draft.groups[key]), purpose: draft.groups[key].purpose ?? '', usesLawList: !draft.groups[key].ignorePisCofinsList })),
  ncmRules: draft.ncmRules,
  isNewActive: draft.newProducts.active,
  markupPercent: percentText(draft.newProducts.markupPercent),
  accountantName: draft.accountantName ?? '',
  accountantCrc: draft.accountantCrc ?? '',
});

const readForm = (form: SetupForm) => ({
  profit: form.profit || undefined,
  icmsPercent: readPercent(form.icmsPercent),
  fcpPercent: readPercent(form.fcpPercent),
  excludeIbsCbsFromIcmsBase: !form.includeIbsCbsInIcmsBase,
  icmsBaseProcessNumber: !form.includeIbsCbsInIcmsBase ? form.icmsBaseProcessNumber : undefined,
  groups: byGroup((key) => {
    const { purpose, usesLawList, ...icms } = form.groups[key];
    return { ...readIcms(icms), purpose: purpose || undefined, ignorePisCofinsList: !usesLawList };
  }),
  ncmRules: form.ncmRules,
  newProducts: { active: form.isNewActive, markupPercent: readPercent(form.markupPercent) },
  accountantName: form.accountantName,
  accountantCrc: form.accountantCrc,
});

interface ConfirmTaxSetupDialogProps {
  preview: TaxSetupPreview;
  busy: boolean;
  errorMsg: string | null;
  onConfirm: (confirmations: boolean[], declaredName: string) => void;
  onClose: () => void;
}

/** O proprietário lê o que muda, marca cada confirmação e assina com o nome. */
const ConfirmTaxSetupDialog: React.FC<ConfirmTaxSetupDialogProps> = ({ preview, busy, errorMsg, onConfirm, onClose }) => {
  const [checks, setChecks] = useState(() => preview.confirmations.map(() => false));
  const [name, setName] = useState('');
  return (
    <Dialog label="Confirmar a tabela de impostos" onClose={onClose} isLocked={busy} className="max-w-2xl">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onConfirm(checks, name);
        }}
        className="space-y-4 p-5 text-sm"
      >
        <h2 className="text-base font-bold">Confira o que muda e confirme</h2>
        <TaxImpactView impact={preview.impact} />
        <div className="space-y-2 border-t border-[#DFD6BE] pt-3 dark:border-[#323A27]">
          {preview.confirmations.map((confirmation, index) => (
            <label key={confirmation} className="flex items-start gap-2 text-base font-medium">
              <input
                type="checkbox"
                checked={checks[index]}
                onChange={(e) => setChecks(checks.map((checked, i) => (i === index ? e.target.checked : checked)))}
                className="mt-0.5 h-4 w-4 shrink-0 accent-[#3D4C20]"
              />
              {confirmation}
            </label>
          ))}
        </div>
        <label className={LABEL}>
          Seu nome completo
          <input type="text" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} className={FIELD} />
        </label>
        <p className="text-base">Guardamos esta tabela, os textos acima, seu nome, seu e-mail, a data, o endereço de internet e o navegador usados no aceite.</p>
        {errorMsg && (
          <p role="alert" className="text-xs font-medium text-rose-700 dark:text-rose-300">
            {errorMsg}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" disabled={busy} onClick={onClose} className={SECONDARY}>
            Voltar e corrigir
          </button>
          <button type="submit" disabled={busy || !name.trim() || checks.includes(false)} className={PRIMARY}>
            {busy ? 'Gravando...' : 'Confirmar a tabela'}
          </button>
        </div>
      </form>
    </Dialog>
  );
};

interface TaxSetupFormProps extends FiscalPanelProps {
  status: TaxSetupStatus;
  onConfirmed: (config: SanitizedFiscalConfigDTO) => Promise<void>;
  onClose: () => void;
}

/** Primeira configuração e mudança da tabela de impostos. Nada vale antes da confirmação do proprietário. */
export const TaxSetupForm: React.FC<TaxSetupFormProps> = ({ storeId, busy, errorMsg, run, status, onConfirmed, onClose }) => {
  const { store, setup, impact } = status;
  const { regime } = store;
  const isMei = regime === 'mei';
  const isRegular = regime === 'regime_regular';
  // Respostas de outro regime que não existem no atual ficam para trás.
  const [form, setForm] = useState(() => openForm(setup ? cleanTaxSetupDraft(setup, regime).draft : suggestTaxSetup()));
  const [includeExisting, setIncludeExisting] = useState(!setup?.version);
  const [problems, setProblems] = useState<string[]>([]);
  const [prepared, setPrepared] = useState<{ request: TaxDraftRequest; preview: TaxSetupPreview } | null>(null);
  const change = (values: Partial<SetupForm>) => setForm({ ...form, ...values });
  const changeGroup = (key: TaxGroupKey, values: Partial<GroupForm>) => change({ groups: { ...form.groups, [key]: { ...form.groups[key], ...values } } });
  const usual = GENERAL_ICMS_BY_UF[store.uf];

  const openPreview = (e: React.FormEvent) => {
    e.preventDefault();
    const checked = cleanTaxSetupDraft(readForm(form), regime);
    setProblems(checked.problems);
    if (checked.problems.length > 0) return;
    void run(async () => {
      const request = { draft: checked.draft, includeExisting };
      const { preview } = await previewTaxSetupViaServer(storeId, request);
      setProblems(preview.problems);
      if (preview.problems.length === 0) setPrepared({ request, preview });
    });
  };

  const confirm = (confirmations: boolean[], declaredName: string) =>
    void run(async () => {
      const { request, preview } = prepared!;
      const res = await confirmTaxSetupViaServer(storeId, { ...request, termHash: preview.hash, confirmations, declaredName });
      setPrepared(null);
      // A tabela já está valendo: se a tela não atualizar, a pessoa não confirma de novo.
      const problem = await onConfirmed(res.config).then(
        () => '',
        (err: unknown) => `A tela não atualizou: ${classifyError(err).userMessage} Abra esta página de novo.`,
      );
      return [
        'Tabela de impostos confirmada.',
        res.joinedCount > 0 && `${countLabel(res.joinedCount, 'produto passou', 'produtos passaram')} a seguir a tabela.`,
        res.resumedCount > 0 && `${countLabel(res.resumedCount, 'nota pendente voltou', 'notas pendentes voltaram')} para a fila de envio.`,
        problem,
      ]
        .filter(Boolean)
        .join(' ');
    });

  const text = (field: 'icmsPercent' | 'fcpPercent' | 'markupPercent' | 'accountantName' | 'accountantCrc', label: string, className: string) => (
    <label className={`${LABEL} ${className}`}>
      {label}
      <input
        type="text"
        inputMode={field === 'accountantName' || field === 'accountantCrc' ? 'text' : 'decimal'}
        value={form[field]}
        onChange={(e) => change({ [field]: e.target.value })}
        className={FIELD}
      />
    </label>
  );

  return (
    <>
      <form onSubmit={openPreview} className="space-y-4 text-[#2C3618] dark:text-[#F4F1E6]">
        <section className={`${CARD} space-y-3`}>
          <h2 className={TITLE}>A loja</h2>
          <p className="text-xs">
            {store.razaoSocial || 'Sem razão social'} · CNPJ {store.cnpj ? formatCnpj(store.cnpj) : 'não informado'} · {store.uf || 'estado não informado'} · {REGIME_LABELS[regime]}
          </p>
          <p className={TEXT}>Algo errado? Corrija antes na aba "Empresa e certificado". A tabela vale só para estes dados.</p>
          {isRegular && (
            <>
              <div className="flex flex-wrap items-end gap-3">
                <label className={`${LABEL} w-48`}>
                  Tipo de lucro
                  <select value={form.profit} onChange={(e) => change({ profit: e.target.value as SetupForm['profit'] })} className={FIELD}>
                    <option value="">Escolha</option>
                    <option value="presumido">Lucro presumido</option>
                    <option value="real">Lucro real</option>
                  </select>
                </label>
                {text('icmsPercent', `ICMS dentro de ${store.uf || 'seu estado'} (%)`, 'w-48')}
                {text('fcpPercent', 'Fundo de pobreza geral (%)', 'w-44')}
              </div>
              {usual && (
                <p className={TEXT}>
                  Em {store.uf}, a alíquota geral é {percentLabel(usual.percent)}
                  {usual.fcp ? `, mais ${percentLabel(usual.fcp)} do fundo de pobreza` : ''} ({usual.law}, conferida em 17/12/2026). Confirme com o contador antes de escrever.
                </p>
              )}
              <div className="space-y-2 border-t border-[#DFD6BE] pt-3 dark:border-[#323A27]">
                <label className="flex items-start gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={form.includeIbsCbsInIcmsBase}
                    onChange={(e) => change({ includeIbsCbsInIcmsBase: e.target.checked })}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-[#3D4C20]"
                  />
                  <span>
                    <span className="font-semibold">Incluir IBS e CBS na base do ICMS a partir de 01/03/2027</span>
                    <span className={`block ${TEXT}`}>
                      É o entendimento publicado pelas secretarias estaduais de Fazenda. Só desmarque se a empresa tiver decisão judicial ou orientação expressa do contador.
                    </span>
                  </span>
                </label>
                {!form.includeIbsCbsInIcmsBase && (
                  <div className={`${WARNING} space-y-2`}>
                    <p>
                      Ao desmarcar, o IBS e a CBS saem da base do ICMS a partir de 01/03/2027. A escolha entra no termo que você assina ao confirmar a tabela.
                    </p>
                    <label className={`${LABEL} max-w-md`}>
                      Número do processo judicial ou administrativo (opcional)
                      <input
                        type="text"
                        maxLength={60}
                        placeholder="Ex.: 0000000-00.0000.0.00.0000"
                        value={form.icmsBaseProcessNumber}
                        onChange={(e) => change({ icmsBaseProcessNumber: e.target.value })}
                        className={FIELD}
                      />
                    </label>
                    <p className={TEXT}>Se informado, o número sai automaticamente no campo de informações ao fisco da nota.</p>
                  </div>
                )}
              </div>
            </>
          )}
        </section>

        {!isMei && (
          <section className={`${CARD} space-y-3`}>
            <h2 className={TITLE}>Impostos por categoria</h2>
            <p className={TEXT}>
              O sistema acha a categoria pelo NCM do produto. "Conforme a nota do fornecedor" usa o ICMS já pago por substituição só quando a nota da compra provar que ele foi pago para o seu estado. Sem essa prova, a venda sai tributada. {isRegular && 'Onde o estado cobra o fundo de pobreza só de alguns produtos, escreva o percentual na categoria (0 para nenhum).'}
            </p>
            <ul className="divide-y divide-[#DFD6BE] dark:divide-[#323A27]">
              {TAX_GROUP_KEYS.map((key) => (
                <li key={key} className="py-3">
                  <fieldset className="flex flex-wrap items-end gap-3">
                    <legend className="sr-only">{TAX_GROUPS[key].label}</legend>
                    <div className="w-full sm:w-56">
                      <p className="text-xs font-semibold">{TAX_GROUPS[key].label}</p>
                      <p className={TEXT}>{TAX_GROUPS[key].hint}</p>
                    </div>
                    <IcmsFields regime={regime} form={form.groups[key]} onChange={(values) => changeGroup(key, values)} usualPercent={form.icmsPercent} usualFcp={form.fcpPercent || '0'} />
                    {TAX_GROUPS[key].asksPurpose && (
                      <label className={`${LABEL} w-52`}>
                        Para
                        <select value={form.groups[key].purpose} onChange={(e) => changeGroup(key, { purpose: e.target.value as GroupForm['purpose'] })} className={FIELD}>
                          <option value="">Pergunto em cada produto</option>
                          {(Object.keys(PURPOSE_LABELS) as TaxPurpose[]).map((purpose) => (
                            <option key={purpose} value={purpose}>
                              {PURPOSE_LABELS[purpose]}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </fieldset>
                </li>
              ))}
            </ul>
          </section>
        )}

        {!isMei && (
          <section className={`${CARD} space-y-3`}>
            <h2 className={TITLE}>PIS e COFINS</h2>
            <p className={TEXT}>
              Nestas categorias, a lei tira o PIS e a COFINS da venda de alguns produtos, e o sistema reconhece quais pelo NCM. Desmarque para tratar a categoria toda como tributada. Ração e higiene de animal saem como tributadas; se um item de higiene for de uso humano, ajuste no próprio produto.
              {isRegular
                ? ' Desde 01/04/2026, a LC 224/2025 cobra 10% da alíquota também do que é alíquota zero: a nota leva esse aviso, e o contador apura a diferença fora dela.'
                : ' No Simples, só o que já foi pago na indústria diminui o DAS.'}
            </p>
            <div className="grid gap-2 sm:grid-cols-2">
              {PIS_COFINS_GROUPS.map(({ key, text: reason }) => (
                <label key={key} className="flex items-start gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={form.groups[key].usesLawList}
                    onChange={(e) => changeGroup(key, { usesLawList: e.target.checked })}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-[#3D4C20]"
                  />
                  <span>
                    <span className="font-medium">{TAX_GROUPS[key].label}</span>: {reason}
                  </span>
                </label>
              ))}
            </div>
          </section>
        )}

        {form.ncmRules.length > 0 && (
          <section className={`${CARD} space-y-2`}>
            <h2 className={TITLE}>Regras por NCM</h2>
            <ul className="divide-y divide-[#DFD6BE] text-xs dark:divide-[#323A27]">
              {form.ncmRules.map((rule) => (
                <li key={rule.ncm} className="flex items-center justify-between gap-3 py-2">
                  <span>
                    <span className="font-semibold tabular-nums">{rule.ncm}</span>: {describeChoice(rule, regime)}
                  </span>
                  <button
                    type="button"
                    onClick={() => change({ ncmRules: form.ncmRules.filter((r) => r.ncm !== rule.ncm) })}
                    aria-label={`Tirar a regra do NCM ${rule.ncm}`}
                    className={SECONDARY}
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" /> Tirar
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className={`${CARD} space-y-3 text-xs`}>
          <h2 className={TITLE}>Produto novo que chega em nota de compra</h2>
          <label className="flex items-start gap-2">
            <input type="radio" name="new-products" checked={!form.isNewActive} onChange={() => change({ isNewActive: false })} className="mt-0.5 accent-[#3D4C20]" />
            Entra no estoque sem preço e fora da venda, para eu conferir
          </label>
          <label className="flex items-start gap-2">
            <input type="radio" name="new-products" checked={form.isNewActive} onChange={() => change({ isNewActive: true })} className="mt-0.5 accent-[#3D4C20]" />
            Entra já à venda, com o preço calculado sobre o custo
          </label>
          {form.isNewActive && text('markupPercent', 'Quanto somar ao custo (%)', 'w-48')}
          <p className={TEXT}>Medicamento, soro e vacina, e produto com algum imposto em aberto, sempre esperam você conferir.</p>
        </section>

        <section className={`${CARD} space-y-3`}>
          <h2 className={TITLE}>Contador que conferiu (se houver)</h2>
          <div className="flex flex-wrap items-end gap-3">
            {text('accountantName', 'Nome completo', 'min-w-60 flex-1')}
            {text('accountantCrc', 'CRC', 'w-40')}
          </div>
        </section>

        {(!impact || impact.typedTotal > 0) && (
          <label className={`${CARD} flex items-start gap-2 text-xs`}>
            <input type="checkbox" checked={includeExisting} onChange={(e) => setIncludeExisting(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[#3D4C20]" />
            <span>
              <span className="font-semibold">Os produtos já cadastrados também passam a seguir a tabela</span>
              <span className={`block ${TEXT}`}>
                Você vê antes o que muda em cada um. Código especial e alíquota diferente que já estão no cadastro continuam valendo para o produto.
              </span>
            </span>
          </label>
        )}

        {problems.length > 0 && (
          <ul role="alert" className={`${WARNING} space-y-1`}>
            {problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" disabled={busy} onClick={onClose} className={SECONDARY}>
            Cancelar
          </button>
          <button type="submit" disabled={busy} className={PRIMARY}>
            {busy ? 'Conferindo...' : 'Conferir o que muda'}
          </button>
        </div>
      </form>
      {/* Fora do formulário: a janela tem o dela, e um dentro do outro enviaria os dois. */}
      {prepared && <ConfirmTaxSetupDialog preview={prepared.preview} busy={busy} errorMsg={errorMsg} onConfirm={confirm} onClose={() => setPrepared(null)} />}
    </>
  );
};
