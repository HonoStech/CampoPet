import type { ProductVariant } from '../types/domain.ts';

export interface ParsedScaleBarcode {
  isScaleBarcode: boolean;
  rawCode: string;
  itemCode: string;
  encoding: 'weight_grams' | 'price_cents';
  weightKg: number;
  encodedTotalBrl?: number;
  matchedVariant?: ProductVariant;
}

/**
 * Interpreta codigos de barras EAN-13 de balanca (Toledo/Filizola) iniciados com "2":
 * Formato peso (padrao): 2 + CCCC (4 ou 5 digitos codigo) + WWWWW (gramas, ex: 01250 = 1.250 kg) + DV
 *   Exemplo 13 digitos: 2 0010 001250 7  -> codigo "0010" ou "10", peso 1.250 kg
 *   Formato 5-digito codigo + 5-digito peso/preco: 2 CCCCC PPPPP D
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

  // Formato 1 (Toledo/Filizola 4+5+3 ou 6+5): 2 CCCCC WWWWW D
  const codePart5 = digits.slice(1, 6);
  const codePart4 = digits.slice(1, 5);
  const valuePart5 = digits.slice(7, 12);
  const valuePart6 = digits.slice(6, 12);

  const stripped5 = codePart5.replace(/^0+/, '') || '0';
  const stripped4 = codePart4.replace(/^0+/, '') || '0';

  // Tenta localizar variante vinculada por barcode prefix, SKU ou sufixo numerico
  const matchedVariant = variants.find((v) => {
    const bc = (v.barcode || '').replace(/\D/g, '');
    const skuDigits = (v.sku || '').replace(/\D/g, '');
    return (
      bc === digits ||
      (bc.startsWith('2') && (bc.slice(1, 6) === codePart5 || bc.slice(1, 5) === codePart4)) ||
      skuDigits === stripped5 ||
      skuDigits === stripped4
    );
  });

  // Se codePart5 corresponder ao prefixo ou caso padrao 4 digitos codigo + 6 digitos valor
  const rawVal = Number(codePart5 === '00000' ? valuePart6 : valuePart5);
  const fallbackVal = Number(digits.slice(6, 12));
  const numericMeasure = Number.isFinite(rawVal) && rawVal > 0 ? rawVal : fallbackVal;

  if (mode === 'price_cents') {
    const totalBrl = Math.round((numericMeasure / 100) * 100) / 100;
    const kg =
      matchedVariant && matchedVariant.salePrice > 0
        ? Math.round((totalBrl / matchedVariant.salePrice + Number.EPSILON) * 1000) / 1000
        : 1;
    return {
      isScaleBarcode: true,
      rawCode: digits,
      itemCode: stripped5,
      encoding: 'price_cents',
      weightKg: kg,
      encodedTotalBrl: totalBrl,
      matchedVariant,
    };
  }

  // Peso em gramas (divide por 1000 -> kg)
  const weightKg = Math.round(((numericMeasure / 1000) + Number.EPSILON) * 1000) / 1000;

  return {
    isScaleBarcode: true,
    rawCode: digits,
    itemCode: stripped5,
    encoding: 'weight_grams',
    weightKg: weightKg > 0 ? weightKg : 0.1,
    matchedVariant,
  };
}
