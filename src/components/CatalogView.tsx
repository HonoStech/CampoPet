import React, { useState } from 'react';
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
import { invalidateStoreCatalogCache } from '../lib/catalogCache.ts';
import { db, handleFirestoreError, OperationType } from '../lib/firebase.ts';
import {
  canonicalizeProductImageUrl,
  PRODUCT_IMAGE_PRESETS,
  resolveProductImage,
} from '../lib/imageAssets.ts';
import { PRODUCT_IMAGES } from '../lib/seedData.ts';
import { OptimizedImage } from './OptimizedImage.tsx';
import {
  computeMarginPercent,
  formatBRL,
  formatKg,
  makeSafeId,
  sanitizeSlug,
} from '../lib/utils.ts';
import {
  RESTRICTION_LABELS,
  type CatalogCategory,
  type Product,
  type ProductVariant,
  type RestrictionType,
  type UserRole,
} from '../types/domain.ts';

interface CatalogViewProps {
  storeId: string;
  categories: CatalogCategory[];
  products: Product[];
  variants: ProductVariant[];
  effectiveRole: UserRole;
  onRefresh: () => Promise<void>;
}

const IMAGE_PRESETS = PRODUCT_IMAGE_PRESETS;

export const CatalogView: React.FC<CatalogViewProps> = ({
  storeId,
  categories,
  products,
  variants,
  effectiveRole,
  onRefresh,
}) => {
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('ALL');
  const [restrictionFilter, setRestrictionFilter] = useState<string>('ALL');
  const [searchTerm, setSearchTerm] = useState('');

  const [showCategoryModal, setShowCategoryModal] = useState(false);
  const [editingCategory, setEditingCategory] = useState<CatalogCategory | null>(null);
  const [catName, setCatName] = useState('');
  const [catSubLabel, setCatSubLabel] = useState('Espécie');
  const [catSubsText, setCatSubsText] = useState('');
  const [catTypesText, setCatTypesText] = useState('');

  const [showProductModal, setShowProductModal] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [productForm, setProductForm] = useState({
    name: '',
    sku: '',
    categoryId: categories[0]?.id || '',
    subdivision: categories[0]?.subdivisions[0] || '',
    productType: categories[0]?.productTypes[0] || '',
    brand: '',
    supplier: '',
    description: '',
    indication: '',
    imageUrl: PRODUCT_IMAGES.racao as string,
    restrictionType: 'livre' as RestrictionType,
    ncm: '23091000',
    cest: '',
    cfop: '5102',
    csosn: '102',
    origin: '0',
    unit: 'UN',
    gtin: '',
    ibsCbsClass: '',
    active: true,
  });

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

  const canEdit = effectiveRole === 'admin' || effectiveRole === 'manager';

  const filteredProducts = products.filter((p) => {
    if (selectedCategoryId !== 'ALL' && p.categoryId !== selectedCategoryId)
      return false;
    if (
      restrictionFilter !== 'ALL' &&
      p.restrictionType !== restrictionFilter
    )
      return false;
    const q = searchTerm.trim().toLowerCase();
    if (!q) return true;
    const prodVars = variants.filter((v) => v.productId === p.id);
    const barcodeHit = prodVars.some((v) =>
      v.barcode.toLowerCase().includes(q) || v.sku.toLowerCase().includes(q),
    );
    return (
      p.name.toLowerCase().includes(q) ||
      p.sku.toLowerCase().includes(q) ||
      p.brand.toLowerCase().includes(q) ||
      barcodeHit
    );
  });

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
      setShowCategoryModal(false);
      invalidateStoreCatalogCache(storeId);
      await onRefresh();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'catalogCategories');
    } finally {
      setSaving(false);
    }
  };

  const openProductEditor = (prod: Product | null) => {
    setErrorMsg(null);
    if (prod) {
      setEditingProduct(prod);
      setProductForm({
        name: prod.name,
        sku: prod.sku,
        categoryId: prod.categoryId,
        subdivision: prod.subdivision,
        productType: prod.productType,
        brand: prod.brand,
        supplier: prod.supplier,
        description: prod.description,
        indication: prod.indication,
        imageUrl: canonicalizeProductImageUrl(prod.imageUrl, {
          categoryId: prod.categoryId,
          categoryName: prod.categoryName,
          name: prod.name,
        }),
        restrictionType: prod.restrictionType,
        ncm: prod.ncm,
        cest: prod.cest,
        cfop: prod.cfop,
        csosn: prod.csosn,
        origin: prod.origin,
        unit: prod.unit,
        gtin: prod.gtin,
        ibsCbsClass: prod.ibsCbsClass,
        active: prod.active,
      });
    } else {
      const firstCat = categories[0];
      setEditingProduct(null);
      setProductForm({
        name: '',
        sku: '',
        categoryId: firstCat?.id || '',
        subdivision: firstCat?.subdivisions[0] || '',
        productType: firstCat?.productTypes[0] || '',
        brand: '',
        supplier: '',
        description: '',
        indication: '',
        imageUrl: PRODUCT_IMAGES.racao,
        restrictionType: 'livre',
        ncm: '23091000',
        cest: '',
        cfop: '5102',
        csosn: '102',
        origin: '0',
        unit: 'UN',
        gtin: '',
        ibsCbsClass: '',
        active: true,
      });
    }
    setShowProductModal(true);
  };

  const handleSaveProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    const cat = categories.find((c) => c.id === productForm.categoryId);
    if (!cat) {
      setErrorMsg('Selecione uma categoria válida.');
      return;
    }
    if (productForm.name.trim().length < 2 || !productForm.sku.trim()) {
      setErrorMsg('Informe o nome e o SKU do produto.');
      return;
    }

    setSaving(true);
    try {
      const payload = {
        name: productForm.name.trim().slice(0, 140),
        sku: productForm.sku.trim().slice(0, 40),
        categoryId: cat.id,
        categoryName: cat.name,
        subdivision: productForm.subdivision || cat.subdivisions[0] || 'Geral',
        productType: productForm.productType || cat.productTypes[0] || 'Geral',
        brand: productForm.brand.trim().slice(0, 80),
        supplier: productForm.supplier.trim().slice(0, 120),
        description: productForm.description.trim().slice(0, 1000),
        indication: productForm.indication.trim().slice(0, 400),
        imageUrl: canonicalizeProductImageUrl(productForm.imageUrl, {
          categoryId: cat.id,
          categoryName: cat.name,
          name: productForm.name,
        }).slice(0, 300),
        restrictionType: productForm.restrictionType,
        ncm: productForm.ncm.trim().slice(0, 12),
        cest: productForm.cest.trim().slice(0, 12),
        cfop: productForm.cfop.trim().slice(0, 8),
        csosn: productForm.csosn.trim().slice(0, 8),
        origin: productForm.origin.trim().slice(0, 4),
        unit: productForm.unit.trim().slice(0, 10) || 'UN',
        gtin: productForm.gtin.trim().slice(0, 20),
        ibsCbsClass: productForm.ibsCbsClass.trim().slice(0, 40),
        active: productForm.active,
      };

      if (editingProduct) {
        await updateDoc(doc(db, 'stores', storeId, 'products', editingProduct.id), {
          ...payload,
          updatedAt: serverTimestamp(),
        });
      } else {
        const id = makeSafeId('prod');
        await setDoc(doc(db, 'stores', storeId, 'products', id), {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      setShowProductModal(false);
      invalidateStoreCatalogCache(storeId);
      await onRefresh();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'products');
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
        sku: `${prod.sku}-V1`,
        barcode: prod.gtin || '',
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
      const cost = Math.max(0, Number(variantForm.costPrice) || 0);
      const sale = Math.max(0, Number(variantForm.salePrice) || 0);
      const marginPercent = computeMarginPercent(cost, sale);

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
        costPrice: cost,
        salePrice: sale,
        marginPercent,
        stockQty: Math.max(0, Number(variantForm.stockQty) || 0),
        minStock: Math.max(0, Number(variantForm.minStock) || 0),
        active: existingVariant ? existingVariant.active : true,
      };

      if (variantForm.id) {
        // Preserve reservedQty on update so editing price/label never wipes active reservations.
        await updateDoc(doc(db, 'stores', storeId, 'productVariants', variantForm.id), {
          ...basePayload,
          updatedAt: serverTimestamp(),
        });
      } else {
        const id = makeSafeId('var');
        await setDoc(doc(db, 'stores', storeId, 'productVariants', id), {
          ...basePayload,
          reservedQty: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      setShowVariantModal(false);
      invalidateStoreCatalogCache(storeId);
      await onRefresh();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'productVariants');
    } finally {
      setSaving(false);
    }
  };

  const selectedCatObj = categories.find(
    (c) => c.id === productForm.categoryId,
  );
  const closedVariantsForBulk = variantProduct
    ? variants.filter((v) => v.productId === variantProduct.id && !v.isBulk)
    : [];

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-[#2C3618]">
            Catálogo, Produtos e Regras Fiscais
          </h1>
          <p className="mt-1 text-sm text-[#4E5C2E]">
            Categorias editáveis por espécie/cultivo, embalagens, tributação (NCM, CFOP, IBS/CBS) e restrições de venda.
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
              onClick={() => openProductEditor(null)}
              className="inline-flex items-center gap-2 rounded-lg bg-[#B55835] px-4 py-2 text-sm font-semibold text-[#FFFDF7] hover:bg-[#964427] whitespace-nowrap cursor-pointer"
            >
              <Plus className="h-4 w-4" />
              Novo produto
            </button>
          </div>
        )}
      </div>

      {/* Barra de categorias editaveis */}
      <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-2">
        <button
          type="button"
          onClick={() => setSelectedCategoryId('ALL')}
          className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
            selectedCategoryId === 'ALL'
              ? 'bg-[#3D4C20] text-[#FFFDF7]'
              : 'text-[#4E5C2E] hover:bg-[#F1EBDB] hover:text-[#2C3618]'
          }`}
        >
          Todas ({products.length})
        </button>
        {categories.map((cat) => (
          <div key={cat.id} className="inline-flex items-center">
            <button
              type="button"
              onClick={() => setSelectedCategoryId(cat.id)}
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
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Buscar por nome, marca, SKU ou código de barras..."
            className="w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] py-2.5 pl-9 pr-3 text-sm text-[#2C3618] placeholder:text-[#687745] focus:border-[#3D4C20] focus:outline-none"
          />
        </div>

        <select
          value={restrictionFilter}
          onChange={(e) => setRestrictionFilter(e.target.value)}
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
          {filteredProducts.map((p, idx) => {
            const prodVars = variants.filter((v) => v.productId === p.id);
            const isRestricted = p.restrictionType !== 'livre';
            return (
              <article
                key={p.id}
                className="flex flex-col rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] overflow-hidden"
              >
                <div className="aspect-[4/3] w-full bg-[#F1EBDB] overflow-hidden">
                  {(() => {
                    const imgAsset = resolveProductImage(p.imageUrl, {
                      categoryId: p.categoryId,
                      categoryName: p.categoryName,
                      name: p.name,
                    });
                    return (
                      <OptimizedImage
                        src={imgAsset.src}
                        fallbackSrc={imgAsset.fallbackSrc}
                        webpSrcSet={imgAsset.webpSrcSet}
                        sizes={imgAsset.sizes}
                        alt={p.name}
                        width={imgAsset.width}
                        height={imgAsset.height}
                        loading={idx < 3 ? 'eager' : 'lazy'}
                        fetchPriority={idx === 0 ? 'high' : 'auto'}
                        wrapperClassName="block h-full w-full bg-[#F1EBDB]"
                        className="h-full w-full object-cover"
                        fallbackIcon={<Package className="h-8 w-8" />}
                      />
                    );
                  })()}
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

                  <p className="mt-1 text-xs text-[#4E5C2E] font-mono tabular-nums">
                    NCM {p.ncm || '—'} · CFOP {p.cfop || '—'} · CSOSN {p.csosn || '—'}
                  </p>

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
                                ({v.marginPercent}%)
                              </span>
                            )}
                          </span>
                        </div>
                      ))
                    )}
                  </div>

                  {canEdit && (
                    <div className="mt-4 flex items-center justify-between gap-2 border-t border-[#DFD6BE] pt-3">
                      <button
                        type="button"
                        onClick={() => openVariantModal(p)}
                        className="text-xs font-medium text-[#3D4C20] hover:underline cursor-pointer"
                      >
                        + Embalagem / Granel
                      </button>
                      <button
                        type="button"
                        onClick={() => openProductEditor(p)}
                        className="rounded-md border border-[#DFD6BE] px-2.5 py-1 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
                      >
                        Editar produto
                      </button>
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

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

      {/* Modal Produto */}
      {showProductModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 overflow-y-auto">
          <div className="w-full max-w-2xl rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6 my-8">
            <div className="flex items-center justify-between border-b border-[#DFD6BE] pb-3">
              <h2 className="text-lg font-bold text-[#2C3618]">
                {editingProduct ? 'Editar produto' : 'Cadastrar produto'}
              </h2>
              <button
                type="button"
                onClick={() => setShowProductModal(false)}
                className="p-1.5 text-[#4E5C2E]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleSaveProduct} className="mt-4 space-y-4">
              {errorMsg && (
                <p className="rounded-lg bg-[#F8E9DF] px-3 py-2 text-xs text-[#964427]">
                  {errorMsg}
                </p>
              )}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Nome do produto *
                  </label>
                  <input
                    type="text"
                    required
                    value={productForm.name}
                    onChange={(e) =>
                      setProductForm({ ...productForm, name: e.target.value })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    SKU base *
                  </label>
                  <input
                    type="text"
                    required
                    value={productForm.sku}
                    onChange={(e) =>
                      setProductForm({ ...productForm, sku: e.target.value })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm font-mono"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Categoria
                  </label>
                  <select
                    value={productForm.categoryId}
                    onChange={(e) => {
                      const c = categories.find((x) => x.id === e.target.value);
                      setProductForm({
                        ...productForm,
                        categoryId: e.target.value,
                        subdivision: c?.subdivisions[0] || '',
                        productType: c?.productTypes[0] || '',
                      });
                    }}
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm"
                  >
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    {selectedCatObj?.subdivisionLabel || 'Subdivisão'}
                  </label>
                  <select
                    value={productForm.subdivision}
                    onChange={(e) =>
                      setProductForm({
                        ...productForm,
                        subdivision: e.target.value,
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm"
                  >
                    {(selectedCatObj?.subdivisions || []).map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Tipo de produto
                  </label>
                  <select
                    value={productForm.productType}
                    onChange={(e) =>
                      setProductForm({
                        ...productForm,
                        productType: e.target.value,
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm"
                  >
                    {(selectedCatObj?.productTypes || []).map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Marca
                  </label>
                  <input
                    type="text"
                    value={productForm.brand}
                    onChange={(e) =>
                      setProductForm({ ...productForm, brand: e.target.value })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Fornecedor principal
                  </label>
                  <input
                    type="text"
                    value={productForm.supplier}
                    onChange={(e) =>
                      setProductForm({
                        ...productForm,
                        supplier: e.target.value,
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Foto do catálogo
                  </label>
                  <select
                    value={productForm.imageUrl}
                    onChange={(e) =>
                      setProductForm({
                        ...productForm,
                        imageUrl: e.target.value,
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm"
                  >
                    {IMAGE_PRESETS.map((img) => (
                      <option key={img.url} value={img.url}>
                        {img.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Restricao de venda */}
              <div className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3.5">
                <label className="block text-xs font-semibold text-[#2C3618]">
                  Regra de restrição de venda (Segurança e MAPA 837/2025)
                </label>
                <select
                  value={productForm.restrictionType}
                  onChange={(e) =>
                    setProductForm({
                      ...productForm,
                      restrictionType: e.target.value as RestrictionType,
                    })
                  }
                  className="mt-1.5 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm"
                >
                  <option value="livre">Livre — liberado para balcão e loja on-line</option>
                  <option value="prescricao_veterinaria">
                    Sob prescrição veterinária — exibe &quot;Consultar na loja&quot;
                  </option>
                  <option value="controle_especial">
                    Controle especial SIPEAGRO (Portaria SDA/MAPA 837/2025) — exige notificação de receita
                  </option>
                  <option value="agrotoxico">
                    Agrotóxico agrícola — exige receituário agronômico
                  </option>
                  <option value="somente_retirada">
                    Somente retirada na loja (ex.: vacina refrigerada)
                  </option>
                </select>
              </div>

              {/* Dados fiscais e Reforma Tributaria */}
              <div className="border-t border-[#DFD6BE] pt-3">
                <p className="text-xs font-semibold text-[#2C3618]">
                  Dados Fiscais (NF-e / NFC-e &amp; Reforma Tributária IBS/CBS)
                </p>
                <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div>
                    <label className="block text-xs text-[#4E5C2E]">NCM</label>
                    <input
                      type="text"
                      value={productForm.ncm}
                      onChange={(e) =>
                        setProductForm({ ...productForm, ncm: e.target.value })
                      }
                      className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-2.5 py-1.5 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-[#4E5C2E]">CEST</label>
                    <input
                      type="text"
                      value={productForm.cest}
                      onChange={(e) =>
                        setProductForm({ ...productForm, cest: e.target.value })
                      }
                      className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-2.5 py-1.5 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-[#4E5C2E]">CFOP</label>
                    <input
                      type="text"
                      value={productForm.cfop}
                      onChange={(e) =>
                        setProductForm({ ...productForm, cfop: e.target.value })
                      }
                      className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-2.5 py-1.5 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-[#4E5C2E]">
                      CSOSN / CST
                    </label>
                    <input
                      type="text"
                      value={productForm.csosn}
                      onChange={(e) =>
                        setProductForm({
                          ...productForm,
                          csosn: e.target.value,
                        })
                      }
                      className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-2.5 py-1.5 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-[#4E5C2E]">Origem</label>
                    <input
                      type="text"
                      value={productForm.origin}
                      onChange={(e) =>
                        setProductForm({
                          ...productForm,
                          origin: e.target.value,
                        })
                      }
                      className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-2.5 py-1.5 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-[#4E5C2E]">Unidade</label>
                    <input
                      type="text"
                      value={productForm.unit}
                      onChange={(e) =>
                        setProductForm({ ...productForm, unit: e.target.value })
                      }
                      className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-2.5 py-1.5 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-[#4E5C2E]">
                      GTIN / EAN
                    </label>
                    <input
                      type="text"
                      value={productForm.gtin}
                      onChange={(e) =>
                        setProductForm({ ...productForm, gtin: e.target.value })
                      }
                      className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-2.5 py-1.5 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-[#4E5C2E]">
                      Classificação IBS/CBS (cClassTrib, 6 dígitos)
                    </label>
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="000001"
                      value={productForm.ibsCbsClass}
                      onChange={(e) =>
                        setProductForm({
                          ...productForm,
                          ibsCbsClass: e.target.value,
                        })
                      }
                      className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-2.5 py-1.5 text-xs"
                    />
                  </div>
                </div>
              </div>

              <div className="flex justify-end gap-2.5 border-t border-[#DFD6BE] pt-4">
                <button
                  type="button"
                  onClick={() => setShowProductModal(false)}
                  className="rounded-lg border border-[#DFD6BE] px-4 py-2 text-sm text-[#4E5C2E]"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg bg-[#3D4C20] px-5 py-2 text-sm font-semibold text-[#FFFDF7] cursor-pointer"
                >
                  {saving ? 'Salvando...' : 'Salvar produto'}
                </button>
              </div>
            </form>
          </div>
        </div>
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
                    step="0.01"
                    min={0}
                    value={variantForm.costPrice}
                    onChange={(e) =>
                      setVariantForm({
                        ...variantForm,
                        costPrice: Number(e.target.value),
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm tabular-nums"
                  />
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
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Saldo inicial
                  </label>
                  <input
                    type="number"
                    step="0.1"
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
                        {cv.label} ({cv.packWeightKg} kg)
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
