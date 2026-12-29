import assert from 'node:assert/strict';
import {
  calculateAbcCurve,
  calculateRecipeExpiry,
  computeMarginPercent,
  isBatchExpired,
  isValidStoreId,
  normalizeEmail,
  sanitizeCsvCell,
  sortBatchesFefo,
  storeSubpath,
  validateCpfOrCnpjFormat,
} from '../utils.ts';
import type { ProductBatch, ProductVariant } from '../../types/domain.ts';

// 1. Teste de calculo de margem
assert.equal(computeMarginPercent(100, 200), 50);
assert.equal(computeMarginPercent(118.5, 179.9), 34.13);

// 2. Teste FEFO e bloqueio de lote vencido
const batches: ProductBatch[] = [
  {
    id: 'b2',
    variantId: 'v1',
    productId: 'p1',
    productName: 'Racao',
    variantLabel: '15kg',
    batchCode: 'LOTE-2',
    expiresAt: '2027-06-01',
    quantity: 5,
    initialQty: 5,
    costPrice: 100,
    supplierName: 'Fornecedor',
    nfeNumber: '1',
    status: 'ativo',
  },
  {
    id: 'b1',
    variantId: 'v1',
    productId: 'p1',
    productName: 'Racao',
    variantLabel: '15kg',
    batchCode: 'LOTE-1',
    expiresAt: '2026-11-01',
    quantity: 2,
    initialQty: 5,
    costPrice: 100,
    supplierName: 'Fornecedor',
    nfeNumber: '1',
    status: 'vencido',
  },
];

const sorted = sortBatchesFefo(batches);
assert.equal(sorted[0].batchCode, 'LOTE-1', 'FEFO deve ordenar o vencimento mais proximo primeiro');
assert.equal(isBatchExpired('2026-11-01', '2026-12-14'), true, 'Lote vencido deve ser bloqueado');
assert.equal(isBatchExpired('2027-06-01', '2026-12-14'), false, 'Lote futuro deve estar valido');

// 3. Teste Curva ABC
const variants: ProductVariant[] = [
  {
    id: 'v1',
    productId: 'p1',
    productName: 'Item A',
    label: '15kg',
    sku: 'A1',
    barcode: '',
    packWeightKg: 15,
    isBulk: false,
    bulkSourceVariantId: '',
    costPrice: 500,
    salePrice: 700,
    marginPercent: 28.57,
    stockQty: 10,
    minStock: 2,
    reservedQty: 0,
    active: true,
  },
  {
    id: 'v2',
    productId: 'p2',
    productName: 'Item C',
    label: '1kg',
    sku: 'C1',
    barcode: '',
    packWeightKg: 1,
    isBulk: true,
    bulkSourceVariantId: 'v1',
    costPrice: 10,
    salePrice: 20,
    marginPercent: 50,
    stockQty: 5,
    minStock: 10,
    reservedQty: 0,
    active: true,
  },
];
const abc = calculateAbcCurve(variants, []);
assert.equal(abc[0].abcClass, 'A');
assert.equal(abc[1].abcClass, 'C');

// 4. Teste validade receita Portaria SDA/MAPA 837/2025 (30d vs 180d uso continuo)
assert.equal(calculateRecipeExpiry('2026-12-01', false), '2026-12-31');
assert.equal(calculateRecipeExpiry('2026-12-01', true), '2027-05-30');

// 5. Teste validacao real de digitos verificadores CPF/CNPJ
assert.equal(validateCpfOrCnpjFormat(''), true);
assert.equal(validateCpfOrCnpjFormat('529.982.247-25'), true);
assert.equal(validateCpfOrCnpjFormat('11.222.333/0001-81'), true);
assert.equal(validateCpfOrCnpjFormat('389.412.778-20'), false);
assert.equal(validateCpfOrCnpjFormat('111.111.111-11'), false);
assert.equal(validateCpfOrCnpjFormat('45.821.390/0001-12'), false);
assert.equal(validateCpfOrCnpjFormat('12345'), false);

// 6. Teste sanitizacao de formula CSV
assert.equal(sanitizeCsvCell('=cmd()'), `"'=cmd()"`);
assert.equal(sanitizeCsvCell('+1+1'), `"'+1+1"`);
assert.equal(sanitizeCsvCell('@SUM(A1)'), `"'@SUM(A1)"`);
assert.equal(sanitizeCsvCell('Produto "Premium"'), `"Produto ""Premium"""`);

// 7. Teste helpers de isolamento multi-loja
assert.equal(normalizeEmail('  Admin@Loja.COM.BR '), 'admin@loja.com.br');
assert.equal(isValidStoreId('loja_centro_01'), true);
assert.equal(isValidStoreId('../outra_loja'), false);
assert.equal(storeSubpath('loja_a', 'productVariants'), 'stores/loja_a/productVariants');
assert.throws(() => storeSubpath('loja/invalida', 'settings'));

console.log('Todos os testes da Fase 1 e isolamento multi-loja passaram com sucesso.');
