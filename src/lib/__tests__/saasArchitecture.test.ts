import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decryptSecret, encryptSecret } from '../../../server/secretVault.ts';
import type {
  OrganizationSubscription,
  ProductBatch,
  ProductVariant,
  UsageMeters,
} from '../../types/domain.ts';
import {
  calculateRecurringMonthlyBrl,
  checkEntitlement,
  computeEffectiveQuotas,
  getTrialDaysRemaining,
  isTrialExpired,
} from '../entitlements.ts';
import { allocateBatchesFEFO, computeBulkConversion } from '../fefoEngine.ts';
import { PLAN_CATALOG } from '../plans.ts';
import { parseScaleBarcodeEan13 } from '../scaleBarcode.ts';

function buildSub(overrides: Partial<OrganizationSubscription> = {}): OrganizationSubscription {
  return {
    id: 'sub_test',
    organizationId: 'org_test',
    planId: 'starter',
    effectivePlanId: 'starter',
    billingCycle: 'monthly',
    status: 'active',
    trialStartsAt: '2026-12-01',
    trialEndsAt: '2026-12-21',
    currentPeriodStart: '2026-12-01',
    currentPeriodEnd: '2026-12-31',
    addons: {},
    monthlyRecurringBrl: 76.4,
    ...overrides,
  };
}

function buildUsage(overrides: Partial<UsageMeters> = {}): UsageMeters {
  return {
    id: '2026-12',
    organizationId: 'org_test',
    periodKey: '2026-12',
    fiscalDocumentsCount: 0,
    activeRegistersCount: 0,
    activeUsersCount: 1,
    activeStoresCount: 1,
    whatsappMessagesCount: 0,
    ...overrides,
  };
}

describe('SaaS Plans, Trial & Entitlements (Good-Better-Best + Add-ons)', () => {
  it('aplica desconto anual (~17% a 18% off) e calcula recorrência com add-ons', () => {
    assert.equal(PLAN_CATALOG.starter.monthlyPriceBrl, 76.4);
    assert.equal(PLAN_CATALOG.starter.annualMonthlyPriceBrl, 63.6);
    assert.equal(PLAN_CATALOG.starter.annualTotalBrl, 763.2);
    assert.equal(PLAN_CATALOG.essential.monthlyPriceBrl, 144.4);
    assert.equal(PLAN_CATALOG.essential.annualMonthlyPriceBrl, 118.9);
    assert.equal(PLAN_CATALOG.essential.annualTotalBrl, 1426.8);
    assert.equal(PLAN_CATALOG.pro.monthlyPriceBrl, 254.9);
    assert.equal(PLAN_CATALOG.pro.annualMonthlyPriceBrl, 212.4);
    assert.equal(PLAN_CATALOG.pro.annualTotalBrl, 2548.8);

    const starterWithFiscalAndRegister = calculateRecurringMonthlyBrl('starter', 'monthly', {
      addon_fiscal: 1,
      addon_extra_register: 2,
    });
    assert.equal(starterWithFiscalAndRegister, 216.1);
  });

  it('libera recursos do Essential durante o trial de 20 dias e bloqueia ao expirar', () => {
    const trialSub = buildSub({
      status: 'trialing',
      planId: 'starter',
      trialStartsAt: '2026-12-01',
      trialEndsAt: '2026-12-21',
    });

    const midTrialMs = new Date('2026-12-10T12:00:00Z').getTime();
    assert.equal(isTrialExpired(trialSub, midTrialMs), false);
    assert.ok(getTrialDaysRemaining(trialSub, midTrialMs) >= 10);

    const checkFiscalDuringTrial = checkEntitlement(
      trialSub,
      buildUsage(),
      { feature: 'fiscal_nfce_nfe' },
      midTrialMs,
    );
    assert.equal(checkFiscalDuringTrial.allowed, true);

    const afterTrialMs = new Date('2026-12-25T12:00:00Z').getTime();
    assert.equal(isTrialExpired(trialSub, afterTrialMs), true);
    const expiredCheck = checkEntitlement(
      trialSub,
      buildUsage(),
      { feature: 'pdv_offline' },
      afterTrialMs,
    );
    assert.equal(expiredCheck.allowed, false);
    assert.equal(expiredCheck.code, 'SUBSCRIPTION_INACTIVE');
  });

  it('aplica hard limits no Starter e expande via Add-on Fiscal ou Caixa Extra', () => {
    const starterSub = buildSub({ planId: 'starter', status: 'active' });
    const usageAtLimit = buildUsage({ activeRegistersCount: 1 });

    const regCheck = checkEntitlement(starterSub, usageAtLimit, {
      quota: 'activeRegisters',
      incrementBy: 1,
    });
    assert.equal(regCheck.allowed, false);
    assert.equal(regCheck.code, 'PLAN_LIMIT_EXCEEDED');
    assert.equal(regCheck.addonId, 'addon_extra_register');

    const fiscalStarterCheck = checkEntitlement(starterSub, buildUsage(), {
      feature: 'fiscal_nfce_nfe',
    });
    assert.equal(fiscalStarterCheck.allowed, false);
    assert.equal(fiscalStarterCheck.addonId, 'addon_fiscal');

    const crediarioStarterCheck = checkEntitlement(starterSub, buildUsage(), {
      feature: 'crediario_caderneta',
    });
    assert.equal(crediarioStarterCheck.allowed, true);

    const fullFinancialStarterCheck = checkEntitlement(starterSub, buildUsage(), {
      feature: 'financial_module',
    });
    assert.equal(fullFinancialStarterCheck.allowed, false);

    const starterWithAddons = buildSub({
      planId: 'starter',
      status: 'active',
      addons: { addon_fiscal: 1, addon_extra_register: 1, addon_extra_store: 1 },
    });
    const quotas = computeEffectiveQuotas(starterWithAddons);
    assert.equal(quotas.maxRegisters, 2);
    assert.equal(quotas.maxStores, 2);
    assert.equal(quotas.fiscalMonthlyQuota, 150);
    assert.equal(quotas.features.has('fiscal_nfce_nfe'), true);
    assert.equal(quotas.features.has('multi_store'), true);
  });
});

describe('FEFO, Fracionamento a Granel e Balança EAN-13', () => {
  it('aloca lotes válidos em ordem ascendente de vencimento (FEFO) ignorando vencidos', () => {
    const batches: ProductBatch[] = [
      {
        id: 'b_vencido',
        variantId: 'var_granel',
        productId: 'p1',
        productName: 'Ração Granel',
        variantLabel: 'Granel kg',
        batchCode: 'L-OLD',
        expiresAt: '2026-11-01',
        quantity: 10,
        initialQty: 10,
        costPrice: 12,
        supplierName: 'Forn',
        nfeNumber: '1',
        status: 'ativo',
      },
      {
        id: 'b_segundo',
        variantId: 'var_granel',
        productId: 'p1',
        productName: 'Ração Granel',
        variantLabel: 'Granel kg',
        batchCode: 'L-2',
        expiresAt: '2027-06-01',
        quantity: 5,
        initialQty: 5,
        costPrice: 13,
        supplierName: 'Forn',
        nfeNumber: '2',
        status: 'ativo',
      },
      {
        id: 'b_primeiro',
        variantId: 'var_granel',
        productId: 'p1',
        productName: 'Ração Granel',
        variantLabel: 'Granel kg',
        batchCode: 'L-1',
        expiresAt: '2027-01-15',
        quantity: 1.25,
        initialQty: 10,
        costPrice: 12.5,
        supplierName: 'Forn',
        nfeNumber: '1',
        status: 'ativo',
      },
    ];

    const res = allocateBatchesFEFO(batches, 'var_granel', 2.5, '2026-12-18');
    assert.equal(res.expiredBlockedQty, 10);
    assert.equal(res.allocatedQty, 2.5);
    assert.equal(res.remainingUnallocated, 0);
    assert.equal(res.allocations.length, 2);
    assert.equal(res.allocations[0].batchCode, 'L-1');
    assert.equal(res.allocations[0].deductedQty, 1.25);
    assert.equal(res.allocations[1].batchCode, 'L-2');
    assert.equal(res.allocations[1].deductedQty, 1.25);
  });

  it('converte saco fechado de 25 kg para kg fracionado com custo unitário correto', () => {
    const bag: ProductVariant = {
      id: 'v_bag',
      productId: 'p1',
      productName: 'Ração 25kg',
      label: 'Saco 25 kg',
      sku: 'RC-25',
      barcode: '',
      packWeightKg: 25,
      isBulk: false,
      bulkSourceVariantId: '',
      costPrice: 200,
      salePrice: 279,
      marginPercent: 28,
      stockQty: 5,
      minStock: 1,
      reservedQty: 0,
      active: true,
    };
    const bulk: ProductVariant = {
      ...bag,
      id: 'v_bulk',
      label: 'Granel (kg)',
      sku: 'RC-KG',
      packWeightKg: 1,
      isBulk: true,
      bulkSourceVariantId: 'v_bag',
      costPrice: 8,
      salePrice: 14,
      stockQty: 3.5,
    };

    const conv = computeBulkConversion({
      sourceVariant: bag,
      bulkVariant: bulk,
      bagsToOpen: 2,
    });
    assert.equal(conv.bagsDeducted, 2);
    assert.equal(conv.kgAdded, 50);
    assert.equal(conv.newSourceStock, 3);
    assert.equal(conv.newBulkStock, 53.5);
    assert.equal(conv.unitBulkCost, 8);
  });

  it('interpreta etiquetas EAN-13 de balança iniciadas com dígito 2 e encontra variante a granel', () => {
    const bulkVar: ProductVariant = {
      id: 'v_scale',
      productId: 'p1',
      productName: 'Ração Seleção Granel',
      label: 'Granel (kg)',
      sku: '10',
      barcode: '2000100000001',
      packWeightKg: 1,
      isBulk: true,
      bulkSourceVariantId: '',
      costPrice: 10,
      salePrice: 18,
      marginPercent: 44,
      stockQty: 40,
      minStock: 5,
      reservedQty: 0,
      active: true,
    };

    // 2 + 00010 (5 dig) + 0 + 01250 (1.250 kg) + 7 = 13 digitos
    const parsed = parseScaleBarcodeEan13('2000100012507', [bulkVar], 'weight_grams');
    assert.ok(parsed);
    assert.equal(parsed.isScaleBarcode, true);
    assert.equal(parsed.itemCode, '10');
    assert.equal(parsed.weightKg, 1.25);
    assert.equal(parsed.matchedVariant?.id, 'v_scale');

    // Etiqueta demo 2,500 kg combinando com var_racao_granel (barcode 2000000001015)
    const demoBulkVar: ProductVariant = {
      ...bulkVar,
      id: 'var_racao_granel',
      sku: 'RAC-CF-GRANEL',
      barcode: '2000000001015',
    };
    const demoParsed = parseScaleBarcodeEan13('2000000025009', [demoBulkVar], 'weight_grams');
    assert.ok(demoParsed);
    assert.equal(demoParsed.weightKg, 2.5);
    assert.equal(demoParsed.matchedVariant?.id, 'var_racao_granel');
  });
});

describe('Criptografia AES-256-GCM do certificado A1', () => {
  it('cifra e decifra a senha do certificado, e recusa conteúdo adulterado', () => {
    const encrypted = encryptSecret('SenhaSuperSecretaA1!@#');
    assert.ok(!Buffer.from(encrypted, 'base64').toString('latin1').includes('SenhaSuper'));
    assert.equal(decryptSecret(encrypted), 'SenhaSuperSecretaA1!@#');
    const tampered = Buffer.from(encrypted, 'base64');
    tampered[tampered.length - 1] ^= 1;
    assert.throws(() => decryptSecret(tampered.toString('base64')));
  });
});
