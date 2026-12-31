import type { ProductVariant } from '../types/domain.ts';
import { roundQty3 } from './fefoEngine.ts';

export interface ParsedScaleBarcode {
  isScaleBarcode: boolean;
  rawCode: string;
  itemCode: string;
  encoding: 'weight_grams' | 'price_cents';
  weightKg: number;
  encodedTotalBrl?: number;
  matchedVariant?: ProductVariant;
  /** O código serve a mais de um produto: quem vende precisa escolher. */
  isAmbiguous: boolean;
}

/**
 * Interpreta codigos de barras EAN-13 de balanca (Toledo/Filizola) iniciados com "2":
 * Formato peso (padrao): 2 + CCCC (4 ou 5 digitos codigo) + WWWWW (gramas, ex: 01250 = 1.250 kg) + DV
 *   Exemplo 13 digitos: 2 0010 001250 7  -> codigo "0010" ou "10", peso 1.250 kg
 *   Formato 5-digito codigo + 5-digito peso/preco: 2 CCCCC PPPPP D
 * Codigo interno de produto por unidade tambem pode comecar com 2: nesse caso devolve null.
 */
export function parseScaleBarcodeEan13(
  rawInput: string,
  variants: ProductVariant[],
  mode: 'weight_grams' | 'price_cents' = 'weight_grams',
): ParsedScaleBarcode | null {
  const digits = rawInput.replace(/\D/g, '');
  if (digits.length !== 13 || !digits.startsWith('2')) {
    return null;
  }
  const onSale = variants.filter((v) => v.active);
  const barcodeOf = (v: ProductVariant) => (v.barcode || '').replace(/\D/g, '');
  if (onSale.some((v) => !v.isBulk && barcodeOf(v) === digits)) return null;

  // Formato 1 (Toledo/Filizola 4+5+3 ou 6+5): 2 CCCCC WWWWW D
  const codePart5 = digits.slice(1, 6);
  const codePart4 = digits.slice(1, 5);
  const valuePart5 = digits.slice(7, 12);

  const stripped5 = codePart5.replace(/^0+/, '') || '0';
  const stripped4 = codePart4.replace(/^0+/, '') || '0';

  // O codigo de barras do cadastro vale mais que os numeros do SKU. No codigo de 4 digitos, o quinto e um zero do peso.
  const bulk = onSale.filter((v) => v.isBulk);
  const byBarcode = bulk.filter((v) => /^2\d{4}/.test(barcodeOf(v)) && barcodeOf(v).slice(1, 6).padEnd(5, '0') === codePart5);
  const bySku = bulk.filter((v) => {
    const skuDigits = (v.sku || '').replace(/\D/g, '');
    return skuDigits === stripped5 || (codePart5.endsWith('0') && skuDigits === stripped4);
  });
  const candidates = byBarcode.length > 0 ? byBarcode : bySku;
  const matchedVariant = candidates.length === 1 ? candidates[0] : undefined;
  const isAmbiguous = candidates.length > 1;

  const numericMeasure = Number(valuePart5);

  if (mode === 'price_cents') {
    const totalBrl = Math.round((numericMeasure / 100) * 100) / 100;
    const kg =
      matchedVariant && matchedVariant.salePrice > 0
        ? roundQty3(totalBrl / matchedVariant.salePrice)
        : 1;
    return {
      isScaleBarcode: true,
      rawCode: digits,
      itemCode: stripped5,
      encoding: 'price_cents',
      weightKg: kg,
      encodedTotalBrl: totalBrl,
      matchedVariant,
      isAmbiguous,
    };
  }

  // Peso em gramas (divide por 1000 -> kg)
  const weightKg = roundQty3(numericMeasure / 1000);

  return {
    isScaleBarcode: true,
    rawCode: digits,
    itemCode: stripped5,
    encoding: 'weight_grams',
    weightKg,
    matchedVariant,
    isAmbiguous,
  };
}

/** Etiqueta de 2,5 kg do primeiro produto a granel com codigo de balanca, para a demonstracao. */
export function sampleScaleLabel(variants: ProductVariant[]): string | null {
  const barcode = variants.find((v) => v.active && v.isBulk && /^2\d{12}$/.test(v.barcode || ''))?.barcode;
  return barcode ? `${barcode.slice(0, 6)}0025000` : null;
}
