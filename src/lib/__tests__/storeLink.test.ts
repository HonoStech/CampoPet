import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildStorefrontUrl,
  clearGuestCartSnapshots,
  loadGuestCartSnapshots,
  parseStoreIdFromUrl,
  sanitizePublicStoreCatalog,
  saveGuestCartSnapshots,
} from '../storeLink.ts';
import type {
  CatalogCategory,
  Product,
  ProductVariant,
  StoreTenant,
} from '../../types/domain.ts';

describe('storeLink URL helpers', () => {
  it('builds a clean public storefront URL for valid store IDs', () => {
    assert.equal(
      buildStorefrontUrl('https://campopet.app/', 'loja_centro-01'),
      'https://campopet.app/?loja=loja_centro-01',
    );
    assert.equal(buildStorefrontUrl('https://campopet.app', 'bad id/../../x'), '');
    assert.equal(buildStorefrontUrl('', 'loja_ok'), '');
  });

  it('parses storeId from ?loja=, ?store=, and /loja/<id>', () => {
    assert.equal(parseStoreIdFromUrl('?loja=demo_campopet', '/'), 'demo_campopet');
    assert.equal(parseStoreIdFromUrl('?store=pet_sul-2', '/'), 'pet_sul-2');
    assert.equal(parseStoreIdFromUrl('', '/loja/agro-verde_12'), 'agro-verde_12');
    assert.equal(parseStoreIdFromUrl('', '/loja/agro-verde_12/'), 'agro-verde_12');
    assert.equal(parseStoreIdFromUrl('?loja=invalid/path', '/'), null);
    assert.equal(parseStoreIdFromUrl('?loja=<script>', '/'), null);
    assert.equal(parseStoreIdFromUrl('', '/outra-rota'), null);
  });
});

describe('sanitizePublicStoreCatalog', () => {
  const baseStore: StoreTenant = {
    id: 'loja_teste',
    name: 'AgroPet Teste',
    cityUf: 'Uberaba / MG',
    cnpj: '12.345.678/0001-99',
    stateRegistration: '123456',
    taxRegime: 'simples_nacional',
    ownerName: 'Dono Teste',
    ownerEmail: 'dono@segredo.com',
    contactPhone: '(34) 99999-0000',
    status: 'active',
    plan: 'essential',
    isDemo: false,
    maxUsers: 5,
    createdByUid: 'uid_owner_test',
  };

  const categories: CatalogCategory[] = [
    {
      id: 'cat_active',
      name: 'Rações',
      slug: 'racoes',
      subdivisionLabel: 'Espécie',
      subdivisions: ['Cão'],
      productTypes: ['Seca'],
      sortOrder: 1,
      active: true,
    },
    {
      id: 'cat_hidden',
      name: 'Interna',
      slug: 'interna',
      subdivisionLabel: 'Tipo',
      subdivisions: [],
      productTypes: [],
      sortOrder: 2,
      active: false,
    },
  ];

  const products: Product[] = [
    {
      id: 'prod_1',
      name: 'Ração Premium',
      sku: 'RAC-1',
      categoryId: 'cat_active',
      categoryName: 'Rações',
      subdivision: 'Cão',
      productType: 'Seca',
      brand: 'CampoForte',
      supplier: 'Fornecedor Secreto LTDA',
      description: 'Nutrição completa',
      indication: 'Cães adultos',
      imageUrl: 'https://example.com/racao.webp',
      restrictionType: 'livre',
      ncm: '23091000',
      cest: '0000000',
      cfop: '5102',
      csosn: '102',
      origin: '0',
      unit: 'UN',
      gtin: '7891234567890',
      ibsCbsClass: '000001',
      active: true,
    },
    {
      id: 'prod_inactive',
      name: 'Produto Oculto',
      sku: 'HID-1',
      categoryId: 'cat_active',
      categoryName: 'Rações',
      subdivision: 'Cão',
      productType: 'Seca',
      brand: 'X',
      supplier: 'Y',
      description: '',
      indication: '',
      imageUrl: '',
      restrictionType: 'livre',
      ncm: '',
      cest: '',
      cfop: '',
      csosn: '',
      origin: '',
      unit: 'UN',
      gtin: '',
      ibsCbsClass: '',
      active: false,
    },
  ];

  const variants: ProductVariant[] = [
    {
      id: 'var_1',
      productId: 'prod_1',
      productName: 'Ração Premium',
      label: '15 kg',
      sku: 'RAC-1-15',
      barcode: '7891234567890',
      packWeightKg: 15,
      isBulk: false,
      bulkSourceVariantId: 'var_src',
      costPrice: 95,
      salePrice: 169.9,
      marginPercent: 44.1,
      stockQty: 10,
      minStock: 2,
      reservedQty: 3,
      active: true,
    },
    {
      id: 'var_over_reserved',
      productId: 'prod_1',
      productName: 'Ração Premium',
      label: 'A granel',
      sku: 'RAC-1-KG',
      barcode: '7891234567891',
      packWeightKg: 1,
      isBulk: true,
      bulkSourceVariantId: 'var_1',
      costPrice: 6.5,
      salePrice: 14.5,
      marginPercent: 55,
      stockQty: 2,
      minStock: 5,
      reservedQty: 4,
      active: true,
    },
    {
      id: 'var_inactive_prod',
      productId: 'prod_inactive',
      productName: 'Produto Oculto',
      label: '1 un',
      sku: 'HID-1',
      barcode: '',
      packWeightKg: 1,
      isBulk: false,
      bulkSourceVariantId: '',
      costPrice: 10,
      salePrice: 20,
      marginPercent: 50,
      stockQty: 5,
      minStock: 1,
      reservedQty: 0,
      active: true,
    },
  ];

  it('strips sensitive fields, PII, and inactive records while clamping available stock', () => {
    const out = sanitizePublicStoreCatalog({
      store: baseStore,
      mainSettings: { storeName: 'AgroPet Nome Público', cityUf: 'Uberaba / MG' },
      categories,
      products,
      variants,
    });

    assert.equal(out.store.id, 'loja_teste');
    assert.equal(out.store.name, 'AgroPet Nome Público');
    assert.equal('cnpj' in out.store, false);
    assert.equal('ownerEmail' in out.store, false);

    assert.equal(out.categories.length, 1);
    assert.equal(out.categories[0].id, 'cat_active');

    assert.equal(out.products.length, 1);
    assert.equal(out.products[0].supplier, '');
    assert.equal(out.products[0].ncm, '');
    assert.equal(out.products[0].gtin, '');

    assert.equal(out.variants.length, 2);
    const v1 = out.variants.find((v) => v.id === 'var_1');
    const v2 = out.variants.find((v) => v.id === 'var_over_reserved');
    assert.ok(v1 && v2);
    assert.equal(v1.costPrice, 0);
    assert.equal(v1.marginPercent, 0);
    assert.equal(v1.barcode, '');
    assert.equal(v1.stockQty, 7);
    assert.equal(v1.reservedQty, 0);
    assert.equal(v2.stockQty, 0);
  });
});

describe('guest cart localStorage persistence', () => {
  it('saves, loads, and clears cart snapshots per storeId', () => {
    const backing = new Map<string, string>();
    const prevStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => backing.get(k) ?? null,
        setItem: (k: string, v: string) => {
          backing.set(k, v);
        },
        removeItem: (k: string) => {
          backing.delete(k);
        },
      },
    });

    try {
      saveGuestCartSnapshots('loja_a', [
        { productId: 'p1', variantId: 'v1', qty: 2 },
        { productId: 'p2', variantId: 'v2', qty: 0 },
      ]);
      saveGuestCartSnapshots('loja_b', [
        { productId: 'p9', variantId: 'v9', qty: 1.5 },
      ]);

      assert.deepEqual(loadGuestCartSnapshots('loja_a'), [
        { productId: 'p1', variantId: 'v1', qty: 2 },
      ]);
      assert.deepEqual(loadGuestCartSnapshots('loja_b'), [
        { productId: 'p9', variantId: 'v9', qty: 1.5 },
      ]);

      clearGuestCartSnapshots('loja_a');
      assert.deepEqual(loadGuestCartSnapshots('loja_a'), []);
      assert.equal(loadGuestCartSnapshots('loja_b').length, 1);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: prevStorage,
      });
    }
  });
});
