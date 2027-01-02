import { deleteField, doc, serverTimestamp, setDoc, writeBatch } from 'firebase/firestore';
import { X } from 'lucide-react';
import React, { useState } from 'react';
import { classifyError } from '../../lib/errorHandling.ts';
import { db } from '../../lib/firebase.ts';
import { canonicalizeProductImageUrl, PRODUCT_IMAGE_PRESETS } from '../../lib/imageAssets.ts';
import { digitsOf, resolveItemTaxes, singlePhaseWarning } from '../../lib/itemTaxes.ts';
import { makeSafeId } from '../../lib/utils.ts';
import type { CatalogCategory, Product, ProductVariant, RestrictionType, TaxRegime, TaxSetup } from '../../types/domain.ts';
import { Dialog } from '../Dialog.tsx';
import { FIELD, LABEL, PRIMARY, SECONDARY, TEXT, WARNING } from '../fiscal/panel.ts';
import { percentText, readPercent, TaxResult } from '../fiscal/TaxFields.tsx';

const ORIGINS = [
  'Nacional',
  'Estrangeira, importada pela loja',
  'Estrangeira, comprada no Brasil',
  'Nacional, com 40% a 70% importado',
  'Nacional, por processo produtivo básico',
  'Nacional, com até 40% importado',
  'Estrangeira sem similar, importada pela loja',
  'Estrangeira sem similar, comprada no Brasil',
  'Nacional, com mais de 70% importado',
];

/** Regime e tabela de impostos da loja, como o Hub Fiscal informa. */
export interface StoreTaxes {
  regime: TaxRegime;
  /** `null` enquanto a tabela não vale. */
  setup: TaxSetup | null;
  problem: string;
}

const openForm = (product: Product | null, category: CatalogCategory | undefined) => ({
  name: product?.name ?? '',
  sku: product?.sku ?? '',
  categoryId: product?.categoryId ?? category?.id ?? '',
  subdivision: product?.subdivision ?? category?.subdivisions[0] ?? '',
  productType: product?.productType ?? category?.productTypes[0] ?? '',
  brand: product?.brand ?? '',
  supplier: product?.supplier ?? '',
  imageUrl: product?.imageUrl ? canonicalizeProductImageUrl(product.imageUrl, product) : '',
  restrictionType: product?.restrictionType ?? ('livre' as RestrictionType),
  ncm: product?.ncm ?? '',
  cest: product?.cest ?? '',
  cfop: product?.cfop ?? '5102',
  csosn: product?.csosn ?? '102',
  origin: product?.origin || '0',
  unit: product?.unit ?? 'UN',
  gtin: product?.gtin ?? '',
  ibsCbsClass: product?.ibsCbsClass ?? '',
  icmsPercent: percentText(product?.icmsPercent),
  pisPercent: percentText(product?.pisPercent),
  cofinsPercent: percentText(product?.cofinsPercent),
  monofasicoPisCofins: product?.monofasicoPisCofins ?? false,
});
type ProductForm = ReturnType<typeof openForm>;
type TextField = Exclude<keyof ProductForm, 'restrictionType' | 'monofasicoPisCofins'>;

/** O valor gravado aparece na lista mesmo quando a categoria não o tem mais. */
const withCurrent = (options: string[], current: string) => (!current || options.includes(current) ? options : [current, ...options]);

interface ProductEditorProps {
  storeId: string;
  /** `null` para cadastrar um produto novo. */
  product: Product | null;
  variants: ProductVariant[];
  categories: CatalogCategory[];
  /** `null` sem o módulo fiscal ou enquanto não foi lida. */
  taxes: StoreTaxes | null;
  isLoadingTaxes?: boolean;
  onSaved: (message: string) => void;
  onClose: () => void;
}

/** Cadastro de um produto. Os impostos saem da tabela da loja; sem ela, os códigos são digitados aqui. */
export const ProductEditor: React.FC<ProductEditorProps> = ({
  storeId,
  product,
  variants,
  categories,
  taxes,
  isLoadingTaxes = false,
  onSaved,
  onClose,
}) => {
  const [form, setForm] = useState(() => openForm(product, categories[0]));
  const [isSaving, setIsSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const category = categories.find((c) => c.id === form.categoryId);
  const change = (values: Partial<ProductForm>) => setForm({ ...form, ...values });

  const waitingTaxes = !product && isLoadingTaxes;
  const setup = taxes?.setup;
  const isByTable = product ? product.taxByTable === true : Boolean(setup);
  const isRegular = taxes?.regime === 'regime_regular';
  const tableTaxes =
    isByTable && setup
      ? resolveItemTaxes({ ncm: form.ncm, cest: form.cest, origin: form.origin, taxChoice: product?.taxChoice, stPaid: product?.stPaid }, setup)
      : null;

  const save = async () => {
    if (waitingTaxes) return;
    if (!category) return setErrorMsg('Selecione uma categoria válida.');
    if (form.name.trim().length < 2 || !form.sku.trim()) return setErrorMsg('Informe o nome e o SKU do produto.');
    const typedRates = !isByTable && isRegular ? { icmsPercent: readPercent(form.icmsPercent), pisPercent: readPercent(form.pisPercent), cofinsPercent: readPercent(form.cofinsPercent) } : {};
    if (Object.values(typedRates).some((rate) => rate !== undefined && !(rate >= 0 && rate <= 100))) {
      return setErrorMsg('Escreva as alíquotas em número, de 0 a 100. Exemplo: 18 ou 1,65.');
    }
    const name = form.name.trim().slice(0, 140);
    const payload = {
      name,
      sku: form.sku.trim().slice(0, 40),
      categoryId: category.id,
      categoryName: category.name,
      subdivision: form.subdivision || category.subdivisions[0] || 'Geral',
      productType: form.productType || category.productTypes[0] || 'Geral',
      brand: form.brand.trim().slice(0, 80),
      supplier: form.supplier.trim().slice(0, 120),
      description: product?.description ?? '',
      indication: product?.indication ?? '',
      imageUrl: form.imageUrl.trim().slice(0, 300),
      restrictionType: form.restrictionType,
      ncm: digitsOf(form.ncm).slice(0, 8),
      origin: form.origin,
      unit: form.unit.trim().slice(0, 10) || 'UN',
      gtin: form.gtin.trim().slice(0, 20),
      // Produto novo que segue a tabela nasce sem código digitado.
      cest: isByTable && !product ? '' : form.cest.trim().slice(0, 12),
      cfop: isByTable && !product ? '' : form.cfop.trim().slice(0, 8),
      csosn: isByTable && !product ? '' : form.csosn.trim().slice(0, 8),
      ibsCbsClass: isByTable && !product ? '' : form.ibsCbsClass.trim().slice(0, 40),
      ...(!isByTable && taxes ? { monofasicoPisCofins: form.monofasicoPisCofins } : {}),
      active: product?.active ?? true,
      updatedAt: serverTimestamp(),
    };

    setIsSaving(true);
    setErrorMsg('');
    try {
      const store = doc(db, 'stores', storeId);
      if (product) {
        const batch = writeBatch(db);
        const rates = Object.fromEntries(Object.entries(typedRates).map(([field, rate]) => [field, rate ?? deleteField()]));
        batch.update(doc(store, 'products', product.id), { ...payload, ...rates });
        // Caixa e estoque mostram o nome que está na embalagem.
        for (const variant of variants.filter((v) => v.productId === product.id && v.productName !== name)) {
          batch.update(doc(store, 'productVariants', variant.id), { productName: name, updatedAt: serverTimestamp() });
        }
        await batch.commit();
      } else {
        const rates = Object.fromEntries(Object.entries(typedRates).filter(([, rate]) => rate !== undefined));
        await setDoc(doc(store, 'products', makeSafeId('prod')), { ...payload, ...rates, ...(isByTable ? { taxByTable: true } : {}), createdAt: serverTimestamp() });
      }
      onSaved(`${name} salvo.`);
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
      setIsSaving(false);
    }
  };

  const text = (field: TextField, label: string, input: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <label className={LABEL}>
      {label}
      <input type="text" value={form[field]} onChange={(e) => change({ [field]: e.target.value })} className={FIELD} {...input} />
    </label>
  );
  const choice = (field: TextField, label: string, options: string[]) => (
    <label className={LABEL}>
      {label}
      <select value={form[field]} onChange={(e) => change({ [field]: e.target.value })} className={FIELD}>
        {withCurrent(options, form[field]).map((option) => (
          <option key={option}>{option}</option>
        ))}
      </select>
    </label>
  );
  const title = product ? 'Editar produto' : 'Cadastrar produto';

  return (
    <Dialog label={title} onClose={onClose} isLocked={isSaving} className="max-w-2xl">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        className="space-y-4 p-5"
      >
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-base font-bold">{title}</h2>
          <button type="button" disabled={isSaving} onClick={onClose} aria-label="Fechar" className={SECONDARY}>
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="sm:col-span-2">{text('name', 'Nome do produto *', { required: true })}</div>
          {text('sku', 'SKU base *', { required: true })}
          <label className={LABEL}>
            Categoria
            <select
              value={form.categoryId}
              onChange={(e) => {
                const next = categories.find((c) => c.id === e.target.value);
                change({ categoryId: e.target.value, subdivision: next?.subdivisions[0] ?? '', productType: next?.productTypes[0] ?? '' });
              }}
              className={FIELD}
            >
              {!category && <option value={form.categoryId}>Escolha</option>}
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          {choice('subdivision', category?.subdivisionLabel || 'Subdivisão', category?.subdivisions ?? [])}
          {choice('productType', 'Tipo de produto', category?.productTypes ?? [])}
          {text('brand', 'Marca')}
          {text('supplier', 'Fornecedor principal')}
          <label className={LABEL}>
            Foto do catálogo
            <select value={form.imageUrl} onChange={(e) => change({ imageUrl: e.target.value })} className={FIELD}>
              <option value="">Ilustração da categoria</option>
              {form.imageUrl && !PRODUCT_IMAGE_PRESETS.some((img) => img.url === form.imageUrl) && <option value={form.imageUrl}>Foto atual</option>}
              {PRODUCT_IMAGE_PRESETS.map((img) => (
                <option key={img.url} value={img.url}>
                  {img.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <label className={LABEL}>
          Regra de restrição de venda (Segurança e MAPA 837/2025)
          <select value={form.restrictionType} onChange={(e) => change({ restrictionType: e.target.value as RestrictionType })} className={FIELD}>
            <option value="livre">Livre: vende no balcão e na loja virtual</option>
            <option value="prescricao_veterinaria">Sob prescrição veterinária: a loja virtual mostra &quot;Consultar na loja&quot;</option>
            <option value="controle_especial">Controle especial SIPEAGRO (Portaria SDA/MAPA 837/2025): exige notificação de receita</option>
            <option value="agrotoxico">Agrotóxico agrícola: exige receituário agronômico</option>
            <option value="somente_retirada">Somente retirada na loja (exemplo: vacina refrigerada)</option>
          </select>
        </label>

        <fieldset className="space-y-3 border-t border-[#DFD6BE] pt-3 dark:border-[#323A27]">
          <legend className="sr-only">Impostos</legend>
          <p className="text-xs font-semibold">Impostos e dados da nota</p>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {text('ncm', 'NCM (8 dígitos)', { inputMode: 'numeric', maxLength: 10, placeholder: 'Está na nota de compra' })}
            <label className={LABEL}>
              Origem
              <select value={form.origin} onChange={(e) => change({ origin: e.target.value })} className={FIELD}>
                {!ORIGINS[Number(form.origin)] && <option value={form.origin}>{form.origin}</option>}
                {ORIGINS.map((origin, code) => (
                  <option key={origin} value={String(code)}>
                    {code}: {origin}
                  </option>
                ))}
              </select>
            </label>
            {text('unit', 'Unidade')}
            {text('gtin', 'GTIN / EAN', { inputMode: 'numeric' })}
          </div>

          {waitingTaxes && <p className={TEXT}>Carregando a configuração fiscal da loja...</p>}
          {!waitingTaxes && tableTaxes && setup && <TaxResult taxes={tableTaxes} regime={setup.regime} product={product ?? undefined} />}
          {!waitingTaxes && isByTable && taxes && !setup && <p className={WARNING}>{taxes.problem} Até lá, a nota deste produto não sai. O proprietário resolve em Hub Fiscal, aba Impostos.</p>}
          {!waitingTaxes && isByTable && product && setup && <p className={TEXT}>Para mudar algum imposto, salve e use o botão Impostos do produto.</p>}

          {!waitingTaxes && !isByTable && (
            <>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {text('cfop', 'CFOP', { inputMode: 'numeric' })}
                {text('csosn', isRegular ? 'CST do ICMS' : 'CSOSN / CST', { inputMode: 'numeric' })}
                {text('cest', 'CEST', { inputMode: 'numeric' })}
                {text('ibsCbsClass', 'Classe do IBS e da CBS', { inputMode: 'numeric', placeholder: '000001' })}
                {isRegular && text('icmsPercent', 'ICMS (%)', { inputMode: 'decimal' })}
                {isRegular && text('pisPercent', 'PIS (%)', { inputMode: 'decimal', placeholder: '0,65' })}
                {isRegular && text('cofinsPercent', 'COFINS (%)', { inputMode: 'decimal', placeholder: '3' })}
              </div>
              {taxes && taxes.regime !== 'mei' && (
                <label className="flex items-start gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={form.monofasicoPisCofins}
                    onChange={(e) => change({ monofasicoPisCofins: e.target.checked })}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-[#3D4C20]"
                  />
                  PIS e COFINS já pagos na indústria (monofásico)
                </label>
              )}
              {taxes && taxes.regime !== 'mei' && form.monofasicoPisCofins && singlePhaseWarning(form.ncm) && (
                <p className={WARNING}>{singlePhaseWarning(form.ncm)}</p>
              )}
              {taxes?.problem && <p className={WARNING}>{taxes.problem} Com ela confirmada em Hub Fiscal, aba Impostos, o sistema preenche estes códigos sozinho.</p>}
              {setup && <p className={TEXT}>Este produto usa códigos digitados. Para ele seguir a tabela da loja, use o botão Impostos do produto.</p>}
            </>
          )}
        </fieldset>

        {errorMsg && (
          <p role="alert" className="text-xs font-medium text-rose-700 dark:text-rose-300">
            {errorMsg}
          </p>
        )}
        <div className="flex justify-end gap-2 border-t border-[#DFD6BE] pt-3 dark:border-[#323A27]">
          <button type="button" disabled={isSaving} onClick={onClose} className={SECONDARY}>
            Cancelar
          </button>
          <button type="submit" disabled={isSaving || waitingTaxes} className={PRIMARY}>
            {isSaving ? 'Salvando...' : waitingTaxes ? 'Carregando...' : 'Salvar produto'}
          </button>
        </div>
      </form>
    </Dialog>
  );
};
