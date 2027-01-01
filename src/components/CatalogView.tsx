import React, { useEffect, useMemo, useState } from 'react';
import {
  doc,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import {
  Edit3,
  FolderCog,
  Package,
  Plus,
  Search,
  ShieldAlert,
  X,
} from 'lucide-react';
import { fetchStoreFiscalConfig } from '../lib/apiClient.ts';
import { invalidateStoreCatalogCache } from '../lib/catalogCache.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { nextPackagingCodes } from '../lib/packaging.ts';
import { db } from '../lib/firebase.ts';
import { resolveProductImage } from '../lib/imageAssets.ts';
import { describeItemTaxes, percentLabel, productItemTaxes } from '../lib/itemTaxes.ts';
import { trackedRunTransaction } from '../lib/queryMetrics.ts';
import { joinTaxTable } from '../lib/taxTable.ts';
import { OptimizedImage } from './OptimizedImage.tsx';
import {
  computeMarginPercent,
  formatBRL,
  formatKg,
  makeSafeId,
  sanitizeSlug,
  textFilter,
} from '../lib/utils.ts';
import { can } from '../lib/permissions.ts';
import {
  RESTRICTION_LABELS,
  type CatalogCategory,
  type Product,
  type ProductVariant,
  type SanitizedFiscalConfigDTO,
  type TaxableProduct,
  type UserRole,
} from '../types/domain.ts';
import { ProductEditor, type StoreTaxes } from './catalog/ProductEditor.tsx';
import { isAwaitingPrice, ProductSale } from './catalog/ProductSale.tsx';
import { TaxChoiceDialog } from './fiscal/TaxChoiceDialog.tsx';
import { describeTaxSource } from './fiscal/TaxFields.tsx';
import { WARNING } from './fiscal/panel.ts';
import { LINK } from './SearchPicker.tsx';
import { LIST_STEP, ShowMore } from './ShowMore.tsx';

interface CatalogViewProps {
  storeId: string;
  categories: CatalogCategory[];
  products: Product[];
  variants: ProductVariant[];
  effectiveRole: UserRole;
  hasFiscalFeature: boolean;
  onRefresh: () => Promise<void>;
}

/** Categoria à parte: o que chegou por nota de compra e ainda não tem preço. */
const AWAITING = 'AWAITING';
const NO_VARIANTS: ProductVariant[] = [];

const readStoreTaxes = (config: SanitizedFiscalConfigDTO): StoreTaxes => ({
  regime: config.taxRegime,
  setup: config.taxSetupProblem ? null : config.taxSetup,
  problem: config.taxSetupProblem,
});

export const CatalogView: React.FC<CatalogViewProps> = ({
  storeId,
  categories,
  products,
  variants,
  effectiveRole,
  hasFiscalFeature,
  onRefresh,
}) => {
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('ALL');
  const [restrictionFilter, setRestrictionFilter] = useState<string>('ALL');
  const [searchTerm, setSearchTerm] = useState('');
  const [shownCount, setShownCount] = useState(LIST_STEP);
  const [successMsg, setSuccessMsg] = useState('');

  const [taxes, setTaxes] = useState<StoreTaxes | null>(null);
  const [taxesProblem, setTaxesProblem] = useState('');
  const [taxesAttempt, setTaxesAttempt] = useState(1);
  const [taxProduct, setTaxProduct] = useState<TaxableProduct | null>(null);

  const [showCategoryModal, setShowCategoryModal] = useState(false);
  const [editingCategory, setEditingCategory] = useState<CatalogCategory | null>(null);
  const [catName, setCatName] = useState('');
  const [catSubLabel, setCatSubLabel] = useState('Espécie');
  const [catSubsText, setCatSubsText] = useState('');
  const [catTypesText, setCatTypesText] = useState('');

  /** `null` dentro da janela: produto novo. */
  const [editing, setEditing] = useState<{ product: Product | null } | null>(null);

  const [showVariantModal, setShowVariantModal] = useState(false);
  const [variantProduct, setVariantProduct] = useState<Product | null>(null);
  const [variantForm, setVariantForm] = useState({
    id: '',
    label: '',
    sku: '',
    barcode: '',
    packWeightKg: 1,
    isBulk: false,
    bulkSourceVariantId: '',
    costPrice: 0,
    salePrice: 0,
    stockQty: 0,
    minStock: 3,
  });

  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const canEdit = can(effectiveRole, 'editCatalog');
  const canAdjustStock = can(effectiveRole, 'adjustStock');
  const canEditCost = can(effectiveRole, 'editCost');
  const readsTaxes = hasFiscalFeature && canEdit;

  useEffect(() => {
    if (!readsTaxes) return;
    let isStale = false;
    setTaxesProblem('');
    fetchStoreFiscalConfig(storeId).then(
      ({ config }) => !isStale && setTaxes(readStoreTaxes(config)),
      (err: unknown) => !isStale && setTaxesProblem(classifyError(err).userMessage),
    );
    return () => {
      isStale = true;
    };
  }, [readsTaxes, storeId, taxesAttempt]);

  const variantsByProduct = useMemo(() => {
    const groups = new Map<string, ProductVariant[]>();
    for (const variant of variants) groups.set(variant.productId, [...(groups.get(variant.productId) ?? []), variant]);
    return groups;
  }, [variants]);
  const variantsOf = (product: Product) => variantsByProduct.get(product.id) ?? NO_VARIANTS;

  const awaiting = products.filter((p) => isAwaitingPrice(p, variantsOf(p)));
  const matchesSearch = textFilter(searchTerm);
  const filteredProducts = (selectedCategoryId === AWAITING ? awaiting : products).filter(
    (p) =>
      (selectedCategoryId === 'ALL' || selectedCategoryId === AWAITING || p.categoryId === selectedCategoryId) &&
      (restrictionFilter === 'ALL' || p.restrictionType === restrictionFilter) &&
      matchesSearch(p.name, p.sku, p.brand, ...variantsOf(p).flatMap((v) => [v.barcode, v.sku])),
  );
  const showCategory = (id: string) => {
    setSelectedCategoryId(id);
    setShownCount(LIST_STEP);
  };

  /** Depois de gravar: fecha a janela, avisa e busca só o que mudou. */
  const finishSave = (message: string) => {
    setShowCategoryModal(false);
    setShowVariantModal(false);
    setEditing(null);
    setTaxProduct(null);
    setErrorMsg(null);
    setSuccessMsg(message);
    invalidateStoreCatalogCache(storeId);
    onRefresh().catch((err: unknown) => setSuccessMsg(`${message} A lista não atualizou: ${classifyError(err).userMessage}`));
  };

  const openTaxes = (product: Product) => {
    if (!taxes?.setup) return;
    // Quem ainda usa códigos digitados mostra o que muda ao entrar na tabela.
    const joined = product.taxByTable ? null : joinTaxTable(product, taxes.setup);
    setTaxProduct(joined && 'fields' in joined ? { ...product, ...joined.fields, taxByTable: false } : product);
  };

  const openCategoryEditor = (cat: CatalogCategory | null) => {
    setErrorMsg(null);
    if (cat) {
      setEditingCategory(cat);
      setCatName(cat.name);
      setCatSubLabel(cat.subdivisionLabel);
      setCatSubsText(cat.subdivisions.join(', '));
      setCatTypesText(cat.productTypes.join(', '));
    } else {
      setEditingCategory(null);
      setCatName('');
      setCatSubLabel('Espécie');
      setCatSubsText('Cães, Gatos');
      setCatTypesText('Geral');
    }
    setShowCategoryModal(true);
  };

  const handleSaveCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    const subs = catSubsText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 30);
    const types = catTypesText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 30);
    if (catName.trim().length < 2 || subs.length === 0 || types.length === 0) {
      setErrorMsg('Informe o nome da categoria e ao menos 1 subdivisão e 1 tipo.');
      return;
    }

    setSaving(true);
    try {
      if (editingCategory) {
        await updateDoc(doc(db, 'stores', storeId, 'catalogCategories', editingCategory.id), {
          name: catName.trim().slice(0, 60),
          slug: sanitizeSlug(catName),
          subdivisionLabel: catSubLabel.trim().slice(0, 40) || 'Subdivisão',
          subdivisions: subs,
          productTypes: types,
          updatedAt: serverTimestamp(),
        });
      } else {
        const id = makeSafeId('cat');
        await setDoc(doc(db, 'stores', storeId, 'catalogCategories', id), {
          name: catName.trim().slice(0, 60),
          slug: sanitizeSlug(catName),
          subdivisionLabel: catSubLabel.trim().slice(0, 40) || 'Subdivisão',
          subdivisions: subs,
          productTypes: types,
          sortOrder: categories.length + 1,
          active: true,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      finishSave(`Categoria ${catName.trim()} salva.`);
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setSaving(false);
    }
  };

  const openVariantModal = (prod: Product, existing?: ProductVariant) => {
    setVariantProduct(prod);
    setErrorMsg(null);
    if (existing) {
      setVariantForm({
        id: existing.id,
        label: existing.label,
        sku: existing.sku,
        barcode: existing.barcode,
        packWeightKg: existing.packWeightKg,
        isBulk: existing.isBulk,
        bulkSourceVariantId: existing.bulkSourceVariantId,
        costPrice: existing.costPrice,
        salePrice: existing.salePrice,
        stockQty: existing.stockQty,
        minStock: existing.minStock,
      });
    } else {
      setVariantForm({
        id: '',
        label: '',
        ...nextPackagingCodes(prod, variantsOf(prod)),
        packWeightKg: 1,
        isBulk: false,
        bulkSourceVariantId: '',
        costPrice: 0,
        salePrice: 0,
        stockQty: 0,
        minStock: 3,
      });
    }
    setShowVariantModal(true);
  };

  const handleSaveVariant = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit || !variantProduct) return;
    if (!variantForm.label.trim() || !variantForm.sku.trim()) {
      setErrorMsg('Informe o rótulo da embalagem (ex: Saco 15 kg) e o SKU.');
      return;
    }

    setSaving(true);
    try {
      const typedCost = canEditCost ? Math.max(0, Number(variantForm.costPrice) || 0) : 0;
      const sale = Math.max(0, Number(variantForm.salePrice) || 0);
      const existingVariant = variantForm.id
        ? variants.find((v) => v.id === variantForm.id)
        : undefined;
      const basePayload = {
        productId: variantProduct.id,
        productName: variantProduct.name,
        label: variantForm.label.trim().slice(0, 60),
        sku: variantForm.sku.trim().slice(0, 50),
        barcode: variantForm.barcode.trim().slice(0, 30),
        packWeightKg: Math.max(0, Number(variantForm.packWeightKg) || 0),
        isBulk: variantForm.isBulk,
        bulkSourceVariantId: variantForm.isBulk
          ? variantForm.bulkSourceVariantId
          : '',
        salePrice: sale,
        minStock: Math.max(0, Number(variantForm.minStock) || 0),
        // Embalagem nova de produto fora da venda espera junto com ele.
        active: existingVariant ? existingVariant.active : variantProduct.active,
      };

      if (variantForm.id) {
        // O caixa vende e as compras entram enquanto a janela está aberta: saldo e reserva ficam de fora, e o custo só
        // muda se a pessoa o mudou aqui.
        const ref = doc(db, 'stores', storeId, 'productVariants', variantForm.id);
        const isCostChanged = canEditCost && typedCost !== existingVariant?.costPrice;
        await trackedRunTransaction(
          db,
          async (tx) => {
            const current = await tx.get(ref);
            if (!current.exists()) throw new Error('Esta embalagem foi apagada.');
            const costPrice = isCostChanged ? typedCost : Number(current.data().costPrice) || 0;
            tx.update(ref, { ...basePayload, costPrice, marginPercent: computeMarginPercent(costPrice, sale), updatedAt: serverTimestamp() });
          },
          { module: 'CatalogView', logicalPath: 'stores/{storeId}/productVariants', docsEstimate: 1 },
        );
      } else {
        const id = makeSafeId('var');
        await setDoc(doc(db, 'stores', storeId, 'productVariants', id), {
          ...basePayload,
          costPrice: typedCost,
          marginPercent: computeMarginPercent(typedCost, sale),
          stockQty: canAdjustStock ? Math.max(0, Number(variantForm.stockQty) || 0) : 0,
          reservedQty: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      finishSave(`${variantProduct.name}, ${variantForm.label.trim()}: embalagem salva.`);
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setSaving(false);
    }
  };

  const closedVariantsForBulk = variantProduct
    ? variants.filter((v) => v.productId === variantProduct.id && !v.isBulk)
    : [];

  return (
    <div className="light-only space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-[#2C3618]">
            Catálogo e produtos
          </h1>
          <p className="mt-1 text-sm text-[#4E5C2E]">
            Produtos, embalagens, preços, impostos e restrições de venda.
          </p>
        </div>

        {canEdit && (
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => openCategoryEditor(null)}
              className="inline-flex items-center gap-2 rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3.5 py-2 text-sm font-medium text-[#2C3618] hover:bg-[#F1EBDB] whitespace-nowrap cursor-pointer"
            >
              <FolderCog className="h-4 w-4 text-[#3D4C20]" />
              Nova categoria
            </button>
            <button
              type="button"
              // Produto novo nasce com ou sem a tabela: é preciso saber se ela vale.
              disabled={readsTaxes && !taxes}
              onClick={() => setEditing({ product: null })}
              className="inline-flex items-center gap-2 rounded-lg bg-[#B55835] px-4 py-2 text-sm font-semibold text-[#FFFDF7] hover:bg-[#964427] disabled:opacity-50 whitespace-nowrap cursor-pointer"
            >
              <Plus className="h-4 w-4" />
              Novo produto
            </button>
          </div>
        )}
      </div>

      {successMsg && (
        <p role="status" className="flex items-center justify-between gap-3 rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-900">
          {successMsg}
          <button type="button" onClick={() => setSuccessMsg('')} aria-label="Fechar aviso" className="cursor-pointer">
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </p>
      )}
      {taxesProblem && (
        <p role="alert" className={WARNING}>
          Os impostos da loja não abriram: {taxesProblem} Sem eles, não dá para cadastrar produto novo.{' '}
          <button type="button" onClick={() => setTaxesAttempt(taxesAttempt + 1)} className={LINK}>
            Tentar de novo
          </button>
        </p>
      )}

      {/* Barra de categorias editaveis */}
      <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-2">
        <button
          type="button"
          onClick={() => showCategory('ALL')}
          className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
            selectedCategoryId === 'ALL'
              ? 'bg-[#3D4C20] text-[#FFFDF7]'
              : 'text-[#4E5C2E] hover:bg-[#F1EBDB] hover:text-[#2C3618]'
          }`}
        >
          Todas ({products.length})
        </button>
        {canEdit && (awaiting.length > 0 || selectedCategoryId === AWAITING) && (
          <button
            type="button"
            onClick={() => showCategory(AWAITING)}
            className={`rounded-lg px-3 py-1.5 text-xs font-semibold whitespace-nowrap cursor-pointer ${
              selectedCategoryId === AWAITING ? 'bg-amber-700 text-white' : 'bg-amber-100 text-amber-900 hover:bg-amber-200'
            }`}
          >
            Sem preço, chegaram por nota ({awaiting.length})
          </button>
        )}
        {categories.map((cat) => (
          <div key={cat.id} className="inline-flex items-center">
            <button
              type="button"
              onClick={() => showCategory(cat.id)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                selectedCategoryId === cat.id
                  ? 'bg-[#3D4C20] text-[#FFFDF7]'
                  : 'text-[#4E5C2E] hover:bg-[#F1EBDB] hover:text-[#2C3618]'
              }`}
            >
              {cat.name}
            </button>
            {canEdit && selectedCategoryId === cat.id && (
              <button
                type="button"
                onClick={() => openCategoryEditor(cat)}
                title={`Editar categoria ${cat.name}`}
                className="ml-1 rounded-md p-1 text-[#4E5C2E] hover:bg-[#F1EBDB] cursor-pointer"
              >
                <Edit3 className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        ))}
      </div>

      {/* Busca e filtro de restricao */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative flex-1 max-w-md">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#687745]" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => {
              setSearchTerm(e.target.value);
              setShownCount(LIST_STEP);
            }}
            placeholder="Buscar por nome, marca, SKU ou código de barras..."
            aria-label="Buscar produto"
            className="w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] py-2.5 pl-9 pr-3 text-sm text-[#2C3618] placeholder:text-[#687745] focus:border-[#3D4C20] focus:outline-none"
          />
        </div>

        <select
          value={restrictionFilter}
          onChange={(e) => {
            setRestrictionFilter(e.target.value);
            setShownCount(LIST_STEP);
          }}
          aria-label="Filtrar por restrição de venda"
          className="rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2.5 text-sm text-[#2C3618]"
        >
          <option value="ALL">Todas as restrições de venda</option>
          <option value="livre">Venda livre</option>
          <option value="prescricao_veterinaria">Sob prescrição veterinária</option>
          <option value="controle_especial">Controle especial (SIPEAGRO 837/25)</option>
          <option value="agrotoxico">Agrotóxico (Receituário agronômico)</option>
          <option value="somente_retirada">Somente retirada na loja</option>
        </select>
      </div>

      {/* Grade de produtos */}
      {filteredProducts.length === 0 ? (
        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-10 text-center">
          <Package className="mx-auto h-7 w-7 text-[#687745]" />
          <p className="mt-3 text-sm font-medium text-[#2C3618]">
            Nenhum produto encontrado
          </p>
          <p className="mt-1 text-xs text-[#4E5C2E]">
            Ajuste os filtros ou cadastre um novo produto no catálogo.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-3">
          {filteredProducts.slice(0, shownCount).map((p, idx) => {
            const prodVars = variantsOf(p);
            const isRestricted = p.restrictionType !== 'livre';
            const itemTaxes = taxes && productItemTaxes(p, taxes.setup, taxes.regime);
            const photo = resolveProductImage(p.imageUrl, p);
            return (
              <article
                key={p.id}
                className="flex flex-col rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] overflow-hidden"
              >
                <div className="aspect-[4/3] w-full bg-[#F1EBDB] overflow-hidden">
                  <OptimizedImage
                    src={photo.src}
                    fallbackSrc={photo.fallbackSrc}
                    webpSrcSet={photo.webpSrcSet}
                    sizes={photo.sizes}
                    alt={p.name}
                    width={photo.width}
                    height={photo.height}
                    loading={idx < 3 ? 'eager' : 'lazy'}
                    fetchPriority={idx === 0 ? 'high' : 'auto'}
                    wrapperClassName="block h-full w-full bg-[#F1EBDB]"
                    className="h-full w-full object-cover"
                  />
                </div>

                <div className="flex flex-1 flex-col p-4">
                  <div className="flex items-center justify-between gap-2 text-xs text-[#4E5C2E]">
                    <span>
                      {p.categoryName} · {p.subdivision} · {p.productType}
                    </span>
                    <span className="font-mono">{p.sku}</span>
                  </div>

                  <h3 className="mt-1.5 text-base font-semibold text-[#2C3618]">
                    {p.name}
                  </h3>

                  <p className="mt-1 text-xs text-[#4E5C2E] tabular-nums">
                    NCM {p.ncm || 'não informado'}
                    {itemTaxes && taxes ? ` · ${describeItemTaxes(itemTaxes, taxes.regime)}` : !p.taxByTable && ` · CFOP ${p.cfop || '—'} · CSOSN ${p.csosn || '—'}`}
                  </p>
                  {taxes && (
                    <p className={`mt-0.5 text-xs ${!itemTaxes || itemTaxes.missing.length > 0 ? 'font-medium text-[#964427]' : 'text-[#4E5C2E]'}`}>
                      {!itemTaxes
                        ? 'Sem impostos: falta o proprietário confirmar a tabela da loja'
                        : itemTaxes.missing.length > 0
                          ? `Para a nota sair, falta ${itemTaxes.missing.join(' e ')}`
                          : p.taxByTable
                            ? describeTaxSource(itemTaxes)
                            : 'Códigos digitados no cadastro'}
                    </p>
                  )}

                  {isRestricted && (
                    <p className="mt-2 flex items-start gap-1.5 text-xs font-medium text-[#964427]">
                      <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>{RESTRICTION_LABELS[p.restrictionType]}</span>
                    </p>
                  )}

                  {/* Variacoes e precos */}
                  <div className="mt-3 flex-1 space-y-1.5 border-t border-[#DFD6BE] pt-3">
                    {prodVars.length === 0 ? (
                      <p className="text-xs text-[#4E5C2E]">
                        Sem embalagens cadastradas ainda.
                      </p>
                    ) : (
                      prodVars.map((v) => (
                        <div
                          key={v.id}
                          className="flex items-center justify-between gap-2 text-xs"
                        >
                          <button
                            type="button"
                            disabled={!canEdit}
                            onClick={() => openVariantModal(p, v)}
                            className="truncate text-left font-medium text-[#2C3618] hover:text-[#3D4C20] disabled:cursor-default cursor-pointer"
                          >
                            {v.label} ({v.isBulk ? formatKg(v.stockQty) : `${v.stockQty} un`})
                          </button>
                          <span className="shrink-0 font-mono font-semibold text-[#2C3618] tabular-nums">
                            {formatBRL(v.salePrice)}
                            {canEdit && (
                              <span className="ml-1.5 font-normal text-[#4E5C2E]">
                                ({percentLabel(v.marginPercent)})
                              </span>
                            )}
                          </span>
                        </div>
                      ))
                    )}
                  </div>

                  {!canEdit && !p.active && <p className="mt-3 text-xs font-medium text-[#964427]">Fora da venda</p>}
                  {canEdit && !p.active && <ProductSale storeId={storeId} product={p} variants={prodVars} onSaved={finishSave} />}
                  {canEdit && (
                    <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[#DFD6BE] pt-3">
                      <button
                        type="button"
                        onClick={() => openVariantModal(p)}
                        className="text-xs font-medium text-[#3D4C20] hover:underline cursor-pointer"
                      >
                        + Embalagem / Granel
                      </button>
                      {p.active && <ProductSale storeId={storeId} product={p} variants={prodVars} onSaved={finishSave} />}
                      <span className="flex gap-2">
                        {taxes?.setup && (
                          <button
                            type="button"
                            onClick={() => openTaxes(p)}
                            aria-label={`Impostos de ${p.name}`}
                            className="rounded-md border border-[#DFD6BE] px-2.5 py-1 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
                          >
                            Impostos
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setEditing({ product: p })}
                          aria-label={`Editar ${p.name}`}
                          className="rounded-md border border-[#DFD6BE] px-2.5 py-1 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
                        >
                          Editar produto
                        </button>
                      </span>
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
      <ShowMore total={filteredProducts.length} shown={shownCount} onMore={setShownCount} />

      {/* Modal Categoria */}
      {showCategoryModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-lg rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6">
            <div className="flex items-center justify-between border-b border-[#DFD6BE] pb-3">
              <h2 className="text-lg font-bold text-[#2C3618]">
                {editingCategory
                  ? `Editar categoria: ${editingCategory.name}`
                  : 'Nova categoria do catálogo'}
              </h2>
              <button
                type="button"
                onClick={() => setShowCategoryModal(false)}
                className="p-1.5 text-[#4E5C2E]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleSaveCategory} className="mt-4 space-y-3.5">
              {errorMsg && (
                <p className="rounded-lg bg-[#F8E9DF] px-3 py-2 text-xs text-[#964427]">
                  {errorMsg}
                </p>
              )}
              <div>
                <label className="block text-xs font-medium text-[#4E5C2E]">
                  Nome da categoria *
                </label>
                <input
                  type="text"
                  required
                  value={catName}
                  onChange={(e) => setCatName(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4E5C2E]">
                  Rótulo da subdivisão (ex: Espécie, Peixe-alvo, Cultivo)
                </label>
                <input
                  type="text"
                  value={catSubLabel}
                  onChange={(e) => setCatSubLabel(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4E5C2E]">
                  Subdivisões (separadas por vírgula)
                </label>
                <textarea
                  rows={2}
                  value={catSubsText}
                  onChange={(e) => setCatSubsText(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4E5C2E]">
                  Tipos de produto (separados por vírgula)
                </label>
                <textarea
                  rows={2}
                  value={catTypesText}
                  onChange={(e) => setCatTypesText(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowCategoryModal(false)}
                  className="rounded-lg border border-[#DFD6BE] px-4 py-2 text-sm text-[#4E5C2E]"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg bg-[#3D4C20] px-4 py-2 text-sm font-semibold text-[#FFFDF7] cursor-pointer"
                >
                  {saving ? 'Salvando...' : 'Salvar categoria'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {editing && (
        <ProductEditor
          storeId={storeId}
          product={editing.product}
          variants={variants}
          categories={categories}
          taxes={taxes}
          isLoadingTaxes={readsTaxes && !taxes && !taxesProblem}
          onSaved={finishSave}
          onClose={() => setEditing(null)}
        />
      )}
      {taxProduct && taxes?.setup && (
        <TaxChoiceDialog
          storeId={storeId}
          product={taxProduct}
          setup={taxes.setup}
          isOwner={can(effectiveRole, 'ownStore')}
          onSaved={(message, config) => {
            setTaxes(readStoreTaxes(config));
            finishSave(message);
          }}
          onClose={() => setTaxProduct(null)}
        />
      )}

      {/* Modal Variacao / Embalagem / Granel */}
      {showVariantModal && variantProduct && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-lg rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6">
            <div className="flex items-center justify-between border-b border-[#DFD6BE] pb-3">
              <div>
                <h2 className="text-base font-bold text-[#2C3618]">
                  {variantForm.id ? 'Editar embalagem' : 'Nova embalagem / granel'}
                </h2>
                <p className="text-xs text-[#4E5C2E]">{variantProduct.name}</p>
              </div>
              <button
                type="button"
                onClick={() => setShowVariantModal(false)}
                className="p-1.5 text-[#4E5C2E]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleSaveVariant} className="mt-4 space-y-3.5">
              {errorMsg && (
                <p className="rounded-lg bg-[#F8E9DF] px-3 py-2 text-xs text-[#964427]">
                  {errorMsg}
                </p>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Embalagem (ex: Saco 15 kg, Granel 1 kg) *
                  </label>
                  <input
                    type="text"
                    required
                    value={variantForm.label}
                    onChange={(e) =>
                      setVariantForm({ ...variantForm, label: e.target.value })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    SKU *
                  </label>
                  <input
                    type="text"
                    required
                    value={variantForm.sku}
                    onChange={(e) =>
                      setVariantForm({ ...variantForm, sku: e.target.value })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Código de barras (EAN)
                  </label>
                  <input
                    type="text"
                    value={variantForm.barcode}
                    onChange={(e) =>
                      setVariantForm({ ...variantForm, barcode: e.target.value })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Peso líquido (kg)
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min={0}
                    value={variantForm.packWeightKg}
                    onChange={(e) =>
                      setVariantForm({
                        ...variantForm,
                        packWeightKg: Number(e.target.value),
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Custo (R$)
                  </label>
                  <input
                    type="number"
                    step="any"
                    min={0}
                    disabled={!canEditCost}
                    value={variantForm.costPrice}
                    onChange={(e) =>
                      setVariantForm({
                        ...variantForm,
                        costPrice: Number(e.target.value),
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm tabular-nums disabled:bg-[#F1EBDB] disabled:text-[#4E5C2E]"
                  />
                  {!canEditCost && <p className="mt-1 text-xs text-[#4E5C2E]">Só o proprietário muda. A nota de compra também atualiza.</p>}
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Preço de venda (R$)
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min={0}
                    value={variantForm.salePrice}
                    onChange={(e) =>
                      setVariantForm({
                        ...variantForm,
                        salePrice: Number(e.target.value),
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm tabular-nums"
                  />
                </div>
                {variantForm.id ? (
                  <p className="self-end pb-2 text-xs text-[#4E5C2E]">
                    O saldo muda em <strong>Estoque &amp; Lotes</strong>, com o motivo registrado.
                  </p>
                ) : !canAdjustStock ? (
                  <p className="self-end text-xs text-[#4E5C2E]">Começa sem saldo. O estoque entra pela nota de compra.</p>
                ) : (
                  <div>
                    <label className="block text-xs font-medium text-[#4E5C2E]">
                      Saldo inicial
                    </label>
                    <input
                      type="number"
                      step="any"
                      min={0}
                      value={variantForm.stockQty}
                      onChange={(e) =>
                        setVariantForm({
                          ...variantForm,
                          stockQty: Number(e.target.value),
                        })
                      }
                      className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm tabular-nums"
                    />
                  </div>
                )}
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Estoque mínimo
                  </label>
                  <input
                    type="number"
                    step="0.1"
                    min={0}
                    value={variantForm.minStock}
                    onChange={(e) =>
                      setVariantForm({
                        ...variantForm,
                        minStock: Number(e.target.value),
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm tabular-nums"
                  />
                </div>
              </div>

              <div className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3 space-y-2">
                <label className="flex items-center gap-2 text-xs font-medium text-[#2C3618] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={variantForm.isBulk}
                    onChange={(e) =>
                      setVariantForm({
                        ...variantForm,
                        isBulk: e.target.checked,
                      })
                    }
                    className="h-4 w-4 accent-[#3D4C20]"
                  />
                  Esta variação é venda a granel por quilo (kg)
                </label>

                {variantForm.isBulk && (
                  <select
                    value={variantForm.bulkSourceVariantId}
                    onChange={(e) =>
                      setVariantForm({
                        ...variantForm,
                        bulkSourceVariantId: e.target.value,
                      })
                    }
                    className="w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs"
                  >
                    <option value="">
                      Vincular saco fechado de origem (opcional)
                    </option>
                    {closedVariantsForBulk.map((cv) => (
                      <option key={cv.id} value={cv.id}>
                        {cv.label} ({cv.packWeightKg > 0 ? `${cv.packWeightKg} kg` : 'sem peso informado'})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <p className="text-xs text-[#4E5C2E] tabular-nums">
                Margem estimada:{' '}
                <strong className="text-[#2C3618]">
                  {computeMarginPercent(
                    variantForm.costPrice,
                    variantForm.salePrice,
                  )}
                  %
                </strong>
              </p>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowVariantModal(false)}
                  className="rounded-lg border border-[#DFD6BE] px-4 py-2 text-sm text-[#4E5C2E]"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg bg-[#3D4C20] px-4 py-2 text-sm font-semibold text-[#FFFDF7] cursor-pointer"
                >
                  {saving ? 'Salvando...' : 'Salvar embalagem'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
