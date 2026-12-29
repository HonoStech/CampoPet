import { CheckCircle2, PackageCheck, RefreshCw } from 'lucide-react';
import React, { useCallback, useEffect, useState } from 'react';
import { enterPurchaseViaServer, previewPurchaseViaServer, type PurchaseSource } from '../lib/apiClient.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { isWeight } from '../lib/purchaseItem.ts';
import { formatBRL, formatDateBR, formatQty, parseDecimalInput } from '../lib/utils.ts';
import type { ProductVariant, PurchaseAnswer, PurchaseItemView, PurchasePreview } from '../types/domain.ts';
import { FIELD, LABEL, PRIMARY, SECONDARY, TEXT, TITLE, WARNING } from './fiscal/panel.ts';
import { LINK, SearchList, VARIANT_SEARCH } from './SearchPicker.tsx';

/** O que alguém da loja decidiu para um item: responde à pergunta dele e fica valendo para as próximas notas do fornecedor. */
interface ItemChoice {
  /** Variação da loja, `new` para criar o produto ou `skip` para não lançar o item. */
  target: string;
  /** Unidades em cada embalagem da nota ou, no item cobrado por quilo, quantas embalagens chegaram ao todo. */
  units: string;
  /** Produto novo cobrado por quilo: a granel, e o estoque conta quilos, ou em embalagem fechada. */
  isBulk?: boolean;
}

const isNewByWeight = (item: PurchaseItemView, target: string) => target === 'new' && isWeight(item.unit);

/** O fornecedor cobrou por quilo e a loja conta embalagens: ninguém sabe dizer quantos sacos há em um quilo. */
const countsTotal = (item: PurchaseItemView, variant: ProductVariant | undefined) => isWeight(item.unit) && !variant?.isBulk;

const variantOf = (variants: ProductVariant[], target: string) => variants.find((v) => v.id === target);

function startingChoice(item: PurchaseItemView, variants: ProductVariant[]): ItemChoice {
  const target = item.variantId || 'new';
  const isTotal = countsTotal(item, variantOf(variants, target));
  return {
    target,
    units: formatQty(item.unitsPerPackage * (isTotal ? item.quantity : 1)),
    isBulk: isNewByWeight(item, target) ? item.unitsPerPackage === 1 : undefined,
  };
}

/** Unidades da loja em cada unidade da nota. O campo mostra três casas; sem mudança, vale o número inteiro que veio do servidor. */
function unitsPerPackage(item: PurchaseItemView, variants: ProductVariant[], { target, units, isBulk }: ItemChoice): number {
  if (isBulk) return 1;
  const isTotal = countsTotal(item, variantOf(variants, target));
  const starting = startingChoice(item, variants);
  if (units === starting.units && isTotal === countsTotal(item, variantOf(variants, starting.target))) return item.unitsPerPackage;
  const typed = parseDecimalInput(units) ?? 0;
  return isTotal ? typed / item.quantity : typed;
}

interface ProductPickerProps {
  variants: ProductVariant[];
  itemName: string;
  onPick: (target: string) => void;
}

const ProductPicker: React.FC<ProductPickerProps> = ({ variants, itemName, onPick }) => (
  <div className="space-y-2 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] p-3">
    <SearchList {...VARIANT_SEARCH} label={`Procurar produto da loja para "${itemName}"`} items={variants} isFocused onPick={(v) => onPick(v.id)} />
    <div className="flex flex-wrap gap-2">
      <button type="button" onClick={() => onPick('new')} className={SECONDARY}>
        Criar produto novo
      </button>
      <button type="button" onClick={() => onPick('skip')} className={SECONDARY}>
        Não lançar este item
      </button>
    </div>
  </div>
);

interface PurchaseItemRowProps {
  item: PurchaseItemView;
  variants: ProductVariant[];
  /** Ausente enquanto ninguém mexeu no item: vale a sugestão da nota. */
  choice: ItemChoice | undefined;
  isLocked: boolean;
  onChoose: (choice: ItemChoice | undefined) => void;
}

const PurchaseItemRow: React.FC<PurchaseItemRowProps> = ({ item, variants, choice, isLocked, onChoose }) => {
  const [isPicking, setIsPicking] = useState(false);
  const current = choice ?? startingChoice(item, variants);
  const { target, units } = current;
  const variant = variantOf(variants, target);
  const perPackage = unitsPerPackage(item, variants, current);
  const total = item.quantity * perPackage;
  const isTotal = countsTotal(item, variant);
  const isByWeight = Boolean(variant?.isBulk ?? current.isBulk);

  const pick = (next: string) => {
    setIsPicking(false);
    const nextVariant = variantOf(variants, next);
    const isBulk = isNewByWeight(item, next) ? isByWeight : undefined;
    // Produto vendido por quilo e por unidade contam de formas diferentes: a pessoa informa de novo.
    const isOtherMeasure = Boolean(nextVariant?.isBulk ?? isBulk) !== isByWeight || countsTotal(item, nextVariant) !== isTotal;
    onChoose({ target: next, units: isOtherMeasure ? '' : units, isBulk });
  };

  return (
    <li className="space-y-2 py-4 text-xs">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <p className="text-sm font-semibold">{item.name}</p>
        <p className="tabular-nums">
          {formatQty(item.quantity)} {item.unit} · custo de {formatBRL(item.costBrl)}
        </p>
      </div>
      <p className={TEXT}>
        {[item.supplierCode && `código ${item.supplierCode}`, item.gtin && `código de barras ${item.gtin}`, item.ncm && `NCM ${item.ncm}`].filter(Boolean).join(' · ')}
      </p>

      {target === 'skip' ? (
        <p>
          Este item não entra no estoque.{' '}
          {!isLocked && (
            <button type="button" onClick={() => onChoose(undefined)} className={LINK}>
              Desfazer
            </button>
          )}
        </p>
      ) : (
        <>
          <p>
            {target === 'new' ? (
              <>
                <strong>Produto novo.</strong> Entra no cadastro com o nome da nota.
              </>
            ) : (
              <>
                Entra em <strong>{variant ? `${variant.productName} — ${variant.label}` : item.productName}</strong>
                {variant && !variant.active && ' (inativo)'}.
              </>
            )}{' '}
            {!isLocked && (
              <button type="button" onClick={() => setIsPicking(!isPicking)} aria-expanded={isPicking} className={LINK}>
                {isPicking ? 'Fechar a busca' : target === 'new' ? 'Escolher um produto da loja' : 'Trocar'}
              </button>
            )}
          </p>
          {!isPicking && isNewByWeight(item, target) && (
            <fieldset className="flex flex-wrap gap-x-4 gap-y-1">
              <legend className={LABEL}>Como a loja vende este produto</legend>
              {[true, false].map((isBulk) => (
                <label key={String(isBulk)} className="flex items-center gap-1.5 py-1">
                  <input
                    type="radio"
                    name={`venda-${item.index}`}
                    checked={current.isBulk === isBulk}
                    disabled={isLocked}
                    onChange={() => onChoose({ target, units: '', isBulk })}
                  />
                  {isBulk ? 'Por quilo, a granel' : 'Em embalagem fechada'}
                </label>
              ))}
            </fieldset>
          )}
          {!isPicking && (
            <div className="flex flex-wrap items-end gap-3">
              {!current.isBulk && (
                <label className={LABEL}>
                  {isTotal ? 'Embalagens que chegaram' : `${variant?.isBulk ? 'Quilos' : 'Unidades'} em cada ${item.unit || 'unidade da nota'}`}
                  <input
                    type="text"
                    inputMode="decimal"
                    value={units}
                    disabled={isLocked}
                    onChange={(e) => onChoose({ ...current, units: e.target.value })}
                    aria-invalid={perPackage <= 0}
                    className={`${FIELD} block max-w-32`}
                  />
                </label>
              )}
              <p className="pb-2 tabular-nums" aria-live="polite">
                {perPackage > 0
                  ? `Entram ${formatQty(total)} ${isByWeight ? 'kg' : 'un.'} a ${formatBRL(item.costBrl / total)} cada.`
                  : 'Informe um número maior que zero.'}
              </p>
            </div>
          )}
          {!choice || choice.target === (item.variantId || 'new') ? (
            <p>Impostos na venda: {item.taxes || 'a definir'}.</p>
          ) : (
            choice.target !== 'new' && <p>Os impostos da venda seguem o cadastro do produto escolhido.</p>
          )}
        </>
      )}
      {isPicking && target !== 'skip' && <ProductPicker variants={variants} itemName={item.name} onPick={pick} />}

      {item.question && !choice && (
        <div className={`${WARNING} flex flex-wrap items-center justify-between gap-2`}>
          <p className="font-medium">{item.question}</p>
          {!isLocked && (
            <button type="button" onClick={() => onChoose(startingChoice(item, variants))} className={SECONDARY}>
              Está certo assim
            </button>
          )}
        </div>
      )}
      {item.question && choice && (
        <p className="flex items-center gap-1.5 font-medium text-[#3D4C20] dark:text-[#CBE09A]">
          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" /> Conferido por você.
        </p>
      )}
      {item.notices.map((notice) => (
        <p key={notice} className={TEXT}>
          {notice}
        </p>
      ))}
    </li>
  );
};

interface PurchaseEntryFormProps {
  purchase: PurchasePreview;
  variants: ProductVariant[];
  isBusy?: boolean;
  /** Demonstração: mostra tudo, mas não lança. */
  isReadOnly?: boolean;
  errorMsg?: string | null;
  onSubmit: (answers: PurchaseAnswer[], isConfirmed: boolean) => void;
  onClose: () => void;
}

export const PurchaseEntryForm: React.FC<PurchaseEntryFormProps> = ({ purchase, variants, isBusy = false, isReadOnly = false, errorMsg, onSubmit, onClose }) => {
  const [choices, setChoices] = useState<Record<number, ItemChoice>>({});
  const [isConfirmed, setIsConfirmed] = useState(false);
  const { items, warnings, alreadyInStock } = purchase;

  const choose = (index: number, choice: ItemChoice | undefined) =>
    setChoices(({ [index]: _, ...others }) => (choice ? { ...others, [index]: choice } : others));

  const chosen = items.map((item) => {
    const choice = choices[item.index] ?? startingChoice(item, variants);
    return { item, target: choice.target, perPackage: unitsPerPackage(item, variants, choice), isSealed: choice.isBulk === false };
  });
  const entering = chosen.filter((entry) => entry.target !== 'skip');
  const unanswered = items.filter((item) => item.question && !choices[item.index]).length;
  const isIncomplete = unanswered > 0 || entering.some((entry) => !(entry.perPackage > 0)) || (warnings.length > 0 && !isConfirmed);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const answers = chosen
      .filter(({ item }) => choices[item.index])
      .map(({ item, target, perPackage, isSealed }) => ({ itemIndex: item.index, target, unitsPerPackage: perPackage || 1, isSealed }));
    onSubmit(answers, isConfirmed);
  };

  return (
    <form onSubmit={submit} className="space-y-4 text-[#2C3618] dark:text-[#F4F1E6]">
      <div>
        <h3 className={TITLE}>
          NF-e {purchase.number} de {purchase.supplierName}
        </h3>
        <p className={TEXT}>
          Emitida em {formatDateBR(purchase.issuedAt)} · {formatBRL(purchase.totalBrl)} · {items.length} {items.length === 1 ? 'item' : 'itens'}
        </p>
      </div>

      {alreadyInStock && <p className="text-xs font-semibold">Esta nota já entrou no estoque.</p>}
      {!alreadyInStock && purchase.taxProblem && (
        <p className={WARNING}>
          {purchase.taxProblem} Até lá, os produtos novos entram com os impostos a definir. O proprietário confirma a tabela em Hub Fiscal &gt; Impostos.
        </p>
      )}

      <ul className="divide-y divide-[#DFD6BE] dark:divide-[#323A27]">
        {items.map((item) => (
          <PurchaseItemRow
            key={item.index}
            item={item}
            variants={variants}
            choice={choices[item.index]}
            isLocked={alreadyInStock || isBusy}
            onChoose={(choice) => choose(item.index, choice)}
          />
        ))}
      </ul>

      {!alreadyInStock && warnings.length > 0 && (
        <div className={`${WARNING} space-y-2`}>
          {warnings.map((warning) => (
            <p key={warning}>{warning}</p>
          ))}
          <label className="flex items-start gap-2 font-semibold">
            <input
              type="checkbox"
              checked={isConfirmed}
              onChange={(e) => setIsConfirmed(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 accent-[#3D4C20]"
            />
            Conferi e quero lançar mesmo assim.
          </label>
        </div>
      )}

      {errorMsg && (
        <p role="alert" className="text-xs font-medium text-rose-700 dark:text-rose-300">
          {errorMsg}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {!alreadyInStock && unanswered > 0 && (
          <p className={`mr-auto ${TEXT}`}>
            Falta responder {unanswered} {unanswered === 1 ? 'pergunta' : 'perguntas'}.
          </p>
        )}
        <button type="button" onClick={onClose} disabled={isBusy} className={SECONDARY}>
          Fechar
        </button>
        {!alreadyInStock && (
          <button type="submit" disabled={isBusy || isReadOnly || isIncomplete} className={PRIMARY}>
            <PackageCheck className="h-4 w-4" aria-hidden="true" />
            {isReadOnly
              ? 'Demonstração: nada é lançado'
              : isBusy
                ? 'Lançando...'
                : entering.length === 0
                  ? 'Encerrar a nota sem lançar itens'
                  : `Lançar ${entering.length} ${entering.length === 1 ? 'item' : 'itens'} no estoque`}
          </button>
        )}
      </div>
    </form>
  );
};

/** Frase com o que aconteceu e o que ainda depende da loja. */
function entryMessage(purchase: PurchasePreview, itemsCount: number, toCheck: string[]): string {
  const shown = toCheck.slice(0, 5).join(', ') + (toCheck.length > 5 ? ` e mais ${toCheck.length - 5}` : '');
  const done = itemsCount === 0 ? 'encerrada sem lançar itens' : `${itemsCount} ${itemsCount === 1 ? 'item lançado' : 'itens lançados'} no estoque`;
  return `NF-e ${purchase.number} de ${purchase.supplierName}: ${done}.${toCheck.length > 0 ? ` Falta definir o preço de: ${shown}. O proprietário ou o gerente faz isso em Catálogo.` : ''}`;
}

interface PurchaseEntryPanelProps {
  storeId: string;
  source: PurchaseSource;
  variants: ProductVariant[];
  /** Recebe a frase que a tela mostra depois do lançamento. */
  onEntered: (message: string) => void;
  onClose: () => void;
}

/** Compra antes de entrar no estoque: a loja responde só o que a nota não prova. A mesma tela serve ao Hub Fiscal e ao Estoque. */
export const PurchaseEntryPanel: React.FC<PurchaseEntryPanelProps> = ({ storeId, source, variants, onEntered, onClose }) => {
  const [purchase, setPurchase] = useState<PurchasePreview | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const load = useCallback(async () => setPurchase((await previewPurchaseViaServer(storeId, source)).purchase), [storeId, source]);

  useEffect(() => {
    load().catch((err: unknown) => setErrorMsg(classifyError(err).userMessage));
  }, [load]);

  const submit = async (answers: PurchaseAnswer[], isConfirmed: boolean) => {
    if (!purchase) return;
    setIsBusy(true);
    setErrorMsg(null);
    try {
      const { itemsCount, toCheck } = await enterPurchaseViaServer(storeId, source, answers, isConfirmed);
      onEntered(entryMessage(purchase, itemsCount, toCheck));
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
      // O cadastro pode ter mudado, ou a nota ter entrado antes de a resposta chegar: a tela mostra como ficou.
      await load().catch(() => undefined);
    } finally {
      setIsBusy(false);
    }
  };

  if (!purchase) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        {errorMsg ? (
          <p role="alert" className="font-medium text-rose-700 dark:text-rose-300">
            {errorMsg}
          </p>
        ) : (
          <p className="inline-flex items-center gap-2">
            <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> Abrindo a nota...
          </p>
        )}
        <button type="button" onClick={onClose} className={SECONDARY}>
          Fechar
        </button>
      </div>
    );
  }
  return <PurchaseEntryForm purchase={purchase} variants={variants} isBusy={isBusy} errorMsg={errorMsg} onSubmit={(answers, isConfirmed) => void submit(answers, isConfirmed)} onClose={onClose} />;
};
