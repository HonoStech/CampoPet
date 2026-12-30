import type { AddonDefinition, AddonId, PlanDefinition, PlanId } from '../types/domain.ts';
import { formatBRL } from './utils.ts';

export const TRIAL_DURATION_DAYS = 20;
export const TRIAL_UNLOCKED_PLAN: PlanId = 'essential';
/** Para quem não cuida do plano, no lugar do botão de contratar. */
export const ASK_OWNER_FOR_PLAN = 'Peça ao proprietário para mudar o plano.';

const FISCAL_ADDON_BRL = 89.9;

export const PLAN_CATALOG: Record<PlanId, PlanDefinition> = {
  starter: {
    id: 'starter',
    name: 'Starter',
    tagline: 'Entrada ideal para pequenas lojas de ração e agropecuárias de bairro.',
    monthlyPriceBrl: 76.4,
    annualMonthlyPriceBrl: 63.6,
    annualTotalBrl: 763.2,
    annualDiscountPercent: 17,
    limits: {
      maxRegisters: 1,
      maxUsers: 2,
      maxStores: 1,
      fiscalMonthlyQuota: 0,
    },
    features: [
      'pdv_offline',
      'bulk_fractioning',
      'fefo_batches',
      'customers_pets',
      'register_cash_control',
      'basic_reports',
      'crediario_caderneta',
    ],
    highlights: [
      '1 caixa aberto por vez',
      'Até 2 pessoas com acesso, contando os convites em aberto',
      '1 loja (CNPJ)',
      'Vendas mesmo sem internet e venda a granel por peso',
      'Fiado para cliente cadastrado, com registro dos recebimentos',
      'Lotes e validade com aviso de vencimento',
      'Catálogo on-line com pedidos pelo link',
      `Notas fiscais pelo adicional fiscal (+${formatBRL(FISCAL_ADDON_BRL)}/mês)`,
    ],
  },
  essential: {
    id: 'essential',
    name: 'Essential',
    tagline: 'Para agropecuárias e pet shops que emitem NFC-e e NF-e.',
    badge: 'Para quem emite nota',
    monthlyPriceBrl: 144.4,
    annualMonthlyPriceBrl: 118.9,
    annualTotalBrl: 1426.8,
    annualDiscountPercent: 18,
    limits: {
      maxRegisters: 3,
      maxUsers: 5,
      maxStores: 1,
      fiscalMonthlyQuota: 500,
    },
    features: [
      'pdv_offline',
      'bulk_fractioning',
      'fefo_batches',
      'customers_pets',
      'register_cash_control',
      'basic_reports',
      'fiscal_nfce_nfe',
      'supplier_xml_auto_import',
      'peripherals_scale_thermal',
      'crediario_caderneta',
      'financial_module',
      'predictive_repurchase',
    ],
    highlights: [
      'Até 3 caixas abertos ao mesmo tempo',
      'Até 5 pessoas com acesso, contando os convites em aberto',
      'Até 500 notas por mês (NFC-e, NF-e e NFS-e)',
      'Busca automática das notas de compra, com entrada no estoque',
      'Etiqueta de balança EAN-13 e cupom em bobina de 80 mm',
      'Contas a pagar e a receber, junto com o fiado',
      'Lista de clientes sem compra há 20 dias ou mais',
    ],
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    tagline: 'Para quem tem mais de uma loja ou muitos caixas.',
    badge: 'Multi-Loja',
    monthlyPriceBrl: 254.9,
    annualMonthlyPriceBrl: 212.4,
    annualTotalBrl: 2548.8,
    annualDiscountPercent: 17,
    limits: {
      maxRegisters: -1, // Ilimitado
      maxUsers: -1, // Ilimitado
      maxStores: 10,
      fiscalMonthlyQuota: 1500,
    },
    features: [
      'pdv_offline',
      'bulk_fractioning',
      'fefo_batches',
      'customers_pets',
      'register_cash_control',
      'basic_reports',
      'fiscal_nfce_nfe',
      'supplier_xml_auto_import',
      'peripherals_scale_thermal',
      'crediario_caderneta',
      'financial_module',
      'predictive_repurchase',
      'multi_store',
      'tax_audit_intelligence',
      'advanced_reports',
    ],
    highlights: [
      'Caixas e pessoas sem limite no plano (teto técnico de 500 pessoas)',
      'Até 10 lojas na mesma conta, com troca de loja pelo proprietário sem novo login',
      'Transferência de saldo de estoque entre lojas',
      'Até 1.500 notas por mês (NFC-e, NF-e e NFS-e)',
      'Conferência do cadastro fiscal dos produtos',
      'Curva ABC por valor em estoque e perdas por validade',
    ],
  },
};

export const ADDON_CATALOG: Record<AddonId, AddonDefinition> = {
  addon_fiscal: {
    id: 'addon_fiscal',
    name: 'Módulo Fiscal NFC-e / NF-e',
    description: 'Libera a emissão de notas, a busca das notas de compra e 150 notas por mês.',
    monthlyPriceBrl: FISCAL_ADDON_BRL,
    eligiblePlans: ['starter'],
    unlocksFeatures: ['fiscal_nfce_nfe', 'supplier_xml_auto_import'],
    addsQuota: { fiscalDocuments: 150 },
    repeatable: false,
  },
  addon_extra_register: {
    id: 'addon_extra_register',
    name: 'Caixa PDV Adicional',
    description: 'Um caixa a mais aberto ao mesmo tempo na empresa. Pode ser contratado mais de uma vez.',
    monthlyPriceBrl: 49.9,
    eligiblePlans: ['starter', 'essential'],
    addsQuota: { activeRegisters: 1 },
    repeatable: true,
  },
  addon_extra_store: {
    id: 'addon_extra_store',
    name: 'Loja / CNPJ Adicional',
    description: 'Uma loja (CNPJ) a mais na mesma conta. Não aumenta o número de caixas, de usuários nem de notas.',
    monthlyPriceBrl: 49.9,
    eligiblePlans: ['starter', 'essential', 'pro'],
    unlocksFeatures: ['multi_store'],
    addsQuota: { activeStores: 1 },
    repeatable: true,
  },
};
