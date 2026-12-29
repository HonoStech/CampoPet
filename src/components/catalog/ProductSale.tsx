import { doc, serverTimestamp, writeBatch } from 'firebase/firestore';
import React, { useState } from 'react';
import { classifyError } from '../../lib/errorHandling.ts';
import { db } from '../../lib/firebase.ts';
import { digitsOf } from '../../lib/itemTaxes.ts';
import { computeMarginPercent, formatBRL, parseBrlInput } from '../../lib/utils.ts';
import type { Product, ProductVariant } from '../../types/domain.ts';
import { FIELD, LABEL, PRIMARY, SECONDARY, TEXT } from '../fiscal/panel.ts';

/** Chegou por nota de compra e espera a loja conferir e dar o preço. */
export const isAwaitingPrice = (product: Product, variants: ProductVariant[]) => !product.active && !variants.some((v) => v.salePrice > 0);

/** Soro, vacina e medicamento: a loja precisa conferir a restrição de venda. */
const isMedicine = (product: Product) => /^300[1-4]/.test(digitsOf(product.ncm)) && product.restrictionType === 'livre';

interface ProductSaleProps {
  storeId: string;
  product: Product;
  /** Embalagens deste produto. */
  variants: ProductVariant[];
  onSaved: (message: string) => void;
}

/** Coloca o produto à venda, com o preço de cada embalagem, ou tira da venda. O caixa e a loja virtual seguem os dois. */
export const ProductSale: React.FC<ProductSaleProps> = ({ storeId, product, variants, onSaved }) => {
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [isSaving, setIsSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const setOnSale = async (active: boolean) => {
    const priced = variants.map((variant) => ({ variant, salePrice: prices[variant.id] ? parseBrlInput(prices[variant.id]) : variant.salePrice }));
    if (active && priced.some(({ salePrice }) => salePrice === null || salePrice < 0)) return setErrorMsg('Escreva o preço em reais. Exemplo: 129,90.');
    if (active && !priced.some(({ salePrice }) => Number(salePrice) > 0)) return setErrorMsg('Escreva o preço de venda.');
    setIsSaving(true);
    setErrorMsg('');
    try {
      const store = doc(db, 'stores', storeId);
      const batch = writeBatch(db);
      batch.update(doc(store, 'products', product.id), { active, updatedAt: serverTimestamp() });
      for (const { variant, salePrice } of priced) {
        const price = Number(salePrice);
        batch.update(doc(store, 'productVariants', variant.id), {
          active: active && price > 0,
          ...(active ? { salePrice: price, marginPercent: computeMarginPercent(variant.costPrice, price) } : {}),
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
      setPrices({});
      onSaved(active ? `${product.name} está à venda.` : `${product.name} saiu da venda.`);
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setIsSaving(false);
    }
  };

  const error = errorMsg && (
    <p role="alert" className="text-xs font-medium text-rose-700">
      {errorMsg}
    </p>
  );
  if (product.active) {
    return (
      <>
        <button type="button" disabled={isSaving} onClick={() => void setOnSale(false)} className="text-xs font-medium text-[#4E5C2E] hover:underline disabled:opacity-50 cursor-pointer">
          Tirar da venda
        </button>
        {error}
      </>
    );
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void setOnSale(true);
      }}
      className="mt-3 space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3"
    >
      <p className="text-xs font-semibold text-amber-900">
        {isAwaitingPrice(product, variants) ? `Chegou por nota de compra${product.supplier ? ` de ${product.supplier}` : ''} e está fora da venda` : 'Fora da venda'}
      </p>
      {isMedicine(product) && <p className={TEXT}>Medicamento, soro ou vacina: antes de vender, confira a restrição de venda em Editar produto.</p>}
      {variants
        .filter((v) => v.salePrice <= 0)
        .map((variant) => (
          <label key={variant.id} className={LABEL}>
            Preço de {variant.label} (custo {formatBRL(variant.costPrice)})
            <input
              type="text"
              inputMode="decimal"
              placeholder="0,00"
              value={prices[variant.id] ?? ''}
              onChange={(e) => setPrices({ ...prices, [variant.id]: e.target.value })}
              className={FIELD}
            />
          </label>
        ))}
      {error}
      {variants.length > 0 ? (
        <button type="submit" disabled={isSaving} className={isAwaitingPrice(product, variants) ? PRIMARY : SECONDARY}>
          {isSaving ? 'Salvando...' : 'Colocar à venda'}
        </button>
      ) : (
        <p className={TEXT}>Cadastre uma embalagem com preço para vender.</p>
      )}
    </form>
  );
};
