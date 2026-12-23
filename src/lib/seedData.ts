import {
  collection,
  doc,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
  type DocumentReference,
} from 'firebase/firestore';
import { invalidateStoreCatalogCache } from './catalogCache.ts';
import { db, handleFirestoreError, OperationType } from './firebase.ts';
import { trackedGetDoc, trackedGetDocs } from './queryMetrics.ts';
import { addDaysIsoDate, computeMarginPercent, todayIsoDate } from './utils.ts';
import imgRacao from '../assets/images/prod_racao_caes_1797277354456.webp';
import imgVet from '../assets/images/prod_suplemento_vet_1797277354959.webp';
import imgAcessorio from '../assets/images/prod_acessorios_pet_1797277355578.webp';
import imgPesca from '../assets/images/prod_pesca_equip_1797277355353.webp';
import imgJardinagem from '../assets/images/prod_jardinagem_agro_1797277355890.webp';
import {
  DEMO_ORG_ID,
  DEMO_STORE_ID,
  type CatalogCategory,
  type ControlledDispensing,
  type Customer,
  type CustomerAnimal,
  type IntegrationSettings,
  type Product,
  type ProductBatch,
  type ProductVariant,
  type RecurringSubscription,
  type RuralProperty,
  type StockMovement,
  type StoreMainSettings,
  type StoreOrder,
} from '../types/domain.ts';

export const INITIAL_CATEGORIES: Omit<CatalogCategory, 'createdAt' | 'updatedAt'>[] = [
  {
    id: 'cat_racoes',
    name: 'Rações',
    slug: 'racoes',
    subdivisionLabel: 'Espécie',
    subdivisions: [
      'Cães',
      'Gatos',
      'Aves',
      'Peixes',
      'Roedores e coelhos',
      'Bovinos',
      'Equinos',
      'Suínos',
      'Ovinos e caprinos',
    ],
    productTypes: [
      'Filhote',
      'Adulto',
      'Sênior',
      'Postura',
      'Engorda',
      'Sal mineral',
      'Petiscos',
      'Granel',
    ],
    sortOrder: 1,
    active: true,
  },
  {
    id: 'cat_medicamentos',
    name: 'Medicamentos',
    slug: 'medicamentos',
    subdivisionLabel: 'Espécie',
    subdivisions: [
      'Cães',
      'Gatos',
      'Aves',
      'Peixes',
      'Bovinos',
      'Equinos',
      'Suínos',
      'Ovinos e caprinos',
    ],
    productTypes: [
      'Antiparasitários',
      'Vermífugos',
      'Vacinas',
      'Suplementos',
      'Curativos',
    ],
    sortOrder: 2,
    active: true,
  },
  {
    id: 'cat_acessorios',
    name: 'Acessórios',
    slug: 'acessorios',
    subdivisionLabel: 'Espécie',
    subdivisions: [
      'Cães',
      'Gatos',
      'Aves',
      'Peixes',
      'Roedores e coelhos',
      'Equinos',
    ],
    productTypes: [
      'Coleiras',
      'Guias',
      'Camas',
      'Brinquedos',
      'Arranhadores',
      'Selaria',
    ],
    sortOrder: 3,
    active: true,
  },
  {
    id: 'cat_utensilios',
    name: 'Utensílios',
    slug: 'utensilios',
    subdivisionLabel: 'Espécie',
    subdivisions: [
      'Cães',
      'Gatos',
      'Aves',
      'Peixes',
      'Bovinos',
      'Equinos',
      'Suínos',
    ],
    productTypes: [
      'Comedouros',
      'Bebedouros',
      'Gaiolas',
      'Aquários',
      'Ordenha',
      'Seringas',
    ],
    sortOrder: 4,
    active: true,
  },
  {
    id: 'cat_pesca',
    name: 'Pesca',
    slug: 'pesca',
    subdivisionLabel: 'Peixe-alvo',
    subdivisions: [
      'Tilápia',
      'Traíra',
      'Tucunaré',
      'Pacu e tambaqui',
      'Pintado',
    ],
    productTypes: ['Varas', 'Molinetes', 'Linhas', 'Anzóis', 'Iscas', 'Massas'],
    sortOrder: 5,
    active: true,
  },
  {
    id: 'cat_jardinagem',
    name: 'Jardinagem',
    slug: 'jardinagem',
    subdivisionLabel: 'Cultivo',
    subdivisions: ['Flores', 'Hortaliças', 'Frutíferas', 'Gramados'],
    productTypes: [
      'Sementes',
      'Mudas',
      'Adubos',
      'Substratos',
      'Vasos',
      'Ferramentas',
    ],
    sortOrder: 6,
    active: true,
  },
];

export const PRODUCT_IMAGES = {
  racao: imgRacao,
  vet: imgVet,
  acessorio: imgAcessorio,
  pesca: imgPesca,
  jardinagem: imgJardinagem,
} as const;

export async function isDatabaseSeeded(storeId: string): Promise<boolean> {
  if (!storeId) return false;
  try {
    const snap = await trackedGetDocs(
      query(collection(db, 'stores', storeId, 'catalogCategories'), limit(1)),
      {
        module: 'seedData',
        logicalPath: 'stores/{storeId}/catalogCategories',
      },
    );
    return !snap.empty;
  } catch {
    return false;
  }
}

async function upsertDocPreserveCreatedAt(
  ref: DocumentReference,
  payload: Record<string, unknown>,
): Promise<void> {
  const snap = await trackedGetDoc(ref, {
    module: 'seedData',
    logicalPath: ref.path,
  });
  if (snap.exists()) {
    await updateDoc(ref, {
      ...payload,
      updatedAt: serverTimestamp(),
    });
  } else {
    await setDoc(ref, {
      ...payload,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }
}

async function getExistingIdsSet(pathSegments: [string, ...string[]]): Promise<Set<string>> {
  const colRef = collection(db, ...pathSegments);
  const snap = await trackedGetDocs(query(colRef, limit(500)), {
    module: 'seedData',
    logicalPath: pathSegments.join('/'),
  });
  return new Set(snap.docs.map((d) => d.id));
}

export async function seedStoreDatabase(
  storeId: string,
  storeName: string,
  cityUf: string,
  actorUid: string,
  actorName: string,
  isDemo = false,
  actorEmail = '',
): Promise<void> {
  const today = todayIsoDate();
  const safeActorName = (actorName || 'Administrador CampoPet').trim().slice(0, 120);
  const safeActorEmail = actorEmail.trim().toLowerCase().slice(0, 160);

  try {
    // 1. Configuracoes principais da loja e integracoes padrao (isoladas por unidade)
    const mainSettings: StoreMainSettings = {
      storeName: storeName || 'CampoPet — Agropecuária e Pet Shop',
      cityUf: cityUf || 'Ribeirão Preto / SP',
      cnpj: isDemo ? '12.345.678/0001-90' : '',
      stateRegistration: isDemo ? '582.110.442.119' : '',
      taxRegime: 'simples_nacional',
      inactivityActiveDays: 30,
      inactivityAttentionDays: 60,
      inactivityInactiveDays: 120,
      feedAlertDaysBefore: 5,
      marketingCooldownDays: 15,
      ibsCbsRegularStart: '2026-08-03',
      ibsCbsSimplesStart: '2027-03-01',
      ibsRatePercent: 0.1,
      cbsRatePercent: 0.9,
      updatedByUid: actorUid,
    };

    await upsertDocPreserveCreatedAt(doc(db, 'stores', storeId, 'settings', 'main'), {
      ...mainSettings,
    });

    const integRef = doc(db, 'stores', storeId, 'settings', 'integrations');
    const existingIntegSnap = await trackedGetDoc(integRef, {
      module: 'seedData',
      logicalPath: 'stores/{storeId}/settings/integrations',
    });
    const existingIntegData = existingIntegSnap.exists()
      ? (existingIntegSnap.data() as Record<string, unknown>)
      : null;

    const integPayload: Omit<IntegrationSettings, 'createdAt' | 'updatedAt'> = {
      fiscalProvider: 'notaas',
      fiscalEnvironment: 'simulator',
      fiscalTokenHint: 'Multi-CNPJ gerenciada pelo Notaas',
      nfceSerie: '001',
      nfceNextNumber: isDemo ? 12 : 1,
      nfeSerie: '001',
      nfeNextNumber: isDemo ? 4 : 1,
      cscId: '000001',
      whatsappEnvironment: 'simulator',
      whatsappPhoneId: '',
      whatsappWabaId: '',
      whatsappMonthlyLimitBrl: 350,
      updatedByUid: actorUid,
      ...(typeof existingIntegData?.mpConnected === 'boolean'
        ? { mpConnected: existingIntegData.mpConnected }
        : {}),
      ...(existingIntegData?.mpEnvironment === 'sandbox' ||
      existingIntegData?.mpEnvironment === 'production'
        ? { mpEnvironment: existingIntegData.mpEnvironment }
        : {}),
      ...(typeof existingIntegData?.mpPublicKey === 'string'
        ? { mpPublicKey: existingIntegData.mpPublicKey.slice(0, 140) }
        : {}),
      ...(typeof existingIntegData?.mpMaskedAccessToken === 'string'
        ? { mpMaskedAccessToken: existingIntegData.mpMaskedAccessToken.slice(0, 80) }
        : {}),
    };

    await setDoc(integRef, {
      ...integPayload,
      createdAt: existingIntegData?.createdAt ?? serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    const [
      existingCatIds,
      existingProdIds,
      existingVarIds,
      existingBatchIds,
      existingCustIds,
      existingMovIds,
      existingCtrlIds,
    ] = await Promise.all([
      getExistingIdsSet(['stores', storeId, 'catalogCategories']),
      getExistingIdsSet(['stores', storeId, 'products']),
      getExistingIdsSet(['stores', storeId, 'productVariants']),
      getExistingIdsSet(['stores', storeId, 'batches']),
      getExistingIdsSet(['stores', storeId, 'customers']),
      getExistingIdsSet(['stores', storeId, 'stockMovements']),
      getExistingIdsSet(['stores', storeId, 'controlledDispensing']),
    ]);

    // 2. Categorias iniciais (Seção 13)
    const catBatch = writeBatch(db);
    for (const cat of INITIAL_CATEGORIES) {
      const { id: catId, ...catData } = cat;
      const ref = doc(db, 'stores', storeId, 'catalogCategories', catId);
      if (existingCatIds.has(catId)) {
        catBatch.update(ref, {
          ...catData,
          updatedAt: serverTimestamp(),
        });
      } else {
        catBatch.set(ref, {
          ...catData,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    }
    await catBatch.commit();

    // 3. Produtos de exemplo cobrindo racao, granel, medicamentos (livre e controlado), pesca, acessorios e jardinagem
    const products: Omit<Product, 'createdAt' | 'updatedAt'>[] = [
      {
        id: 'prod_racao_campoforte',
        name: 'Ração CampoForte Cães Adultos Frango e Arroz',
        sku: 'RAC-CF-AD',
        categoryId: 'cat_racoes',
        categoryName: 'Rações',
        subdivision: 'Cães',
        productType: 'Adulto',
        brand: 'CampoForte',
        supplier: 'NutriCampo Distribuidora',
        description: 'Alimento completo para cães adultos de médio e grande porte, com proteínas selecionadas e ômega 3 e 6.',
        indication: 'Cães adultos acima de 12 meses. Disponível em saco fechado 15kg e fracionado a granel.',
        imageUrl: PRODUCT_IMAGES.racao,
        restrictionType: 'livre',
        ncm: '23091000',
        cest: '',
        cfop: '5102',
        csosn: '102',
        origin: '0',
        unit: 'SC',
        gtin: '7898123450011',
        ibsCbsClass: 'CST 01 · CClass 2001',
        monofasicoPisCofins: true,
        active: true,
      },
      {
        id: 'prod_suplemento_bovino',
        name: 'Suplemento Vitamínico Vet-Agri Bovinos e Equinos',
        sku: 'MED-VA-100',
        categoryId: 'cat_medicamentos',
        categoryName: 'Medicamentos',
        subdivision: 'Bovinos',
        productType: 'Suplementos',
        brand: 'Vet-Agri',
        supplier: 'AgroSaúde Brasil',
        description: 'Complexo vitamínico mineral injetável/oral para suporte metabólico em bovinos e equinos.',
        indication: 'Uso sob orientação técnica ou receita veterinária.',
        imageUrl: PRODUCT_IMAGES.vet,
        restrictionType: 'prescricao_veterinaria',
        ncm: '30049099',
        cest: '',
        cfop: '5102',
        csosn: '102',
        origin: '0',
        unit: 'FR',
        gtin: '7898123450042',
        ibsCbsClass: 'CST 01 · CClass 3010',
        monofasicoPisCofins: true,
        active: true,
      },
      {
        id: 'prod_anestesico_ctrl',
        name: 'Sedativo Veterinário Controlado Zoetril 50ml',
        sku: 'MED-CTRL-50',
        categoryId: 'cat_medicamentos',
        categoryName: 'Medicamentos',
        subdivision: 'Cães',
        productType: 'Antiparasitários',
        brand: 'Zoetril Vet',
        supplier: 'AgroSaúde Brasil',
        description: 'Produto de uso veterinário sob regime de controle especial (Portaria SDA/MAPA nº 837/2025).',
        indication: 'Venda exclusivamente presencial mediante retenção de Notificação de Receita emitida no SIPEAGRO.',
        imageUrl: PRODUCT_IMAGES.vet,
        restrictionType: 'controle_especial',
        ncm: '30049069',
        cest: '',
        cfop: '5102',
        csosn: '102',
        origin: '0',
        unit: 'FR',
        gtin: '7898123450088',
        ibsCbsClass: 'CST 01 · CClass 3010',
        monofasicoPisCofins: false,
        active: true,
      },
      {
        id: 'prod_coleira_couro',
        name: 'Coleira Couro Legítimo Fivela Latão e Guia Trançada',
        sku: 'ACE-COL-M',
        categoryId: 'cat_acessorios',
        categoryName: 'Acessórios',
        subdivision: 'Cães',
        productType: 'Coleiras',
        brand: 'Raízes Pet',
        supplier: 'Selaria Boa Vista',
        description: 'Couro bovino curtido ao tanino com ferragem em latão maciço e mosquetão reforçado.',
        indication: 'Cães de médio e grande porte.',
        imageUrl: PRODUCT_IMAGES.acessorio,
        restrictionType: 'livre',
        ncm: '42010090',
        cest: '',
        cfop: '5102',
        csosn: '102',
        origin: '0',
        unit: 'UN',
        gtin: '7898123450112',
        ibsCbsClass: 'CST 01 · CClass 1001',
        active: true,
      },
      {
        id: 'prod_molinete_pesca',
        name: 'Kit Molinete Bronze 3000 + Isca Artificial + Linha',
        sku: 'PES-MOL-30',
        categoryId: 'cat_pesca',
        categoryName: 'Pesca',
        subdivision: 'Tucunaré',
        productType: 'Molinetes',
        brand: 'Rio Claro Pesca',
        supplier: 'Náutica & Rio Atacado',
        description: 'Conjunto equilibrado para pesca esportiva em rios e represas, com carretel em alumínio anodizado.',
        indication: 'Indicado para tucunaré, traíra e pacu.',
        imageUrl: PRODUCT_IMAGES.pesca,
        restrictionType: 'livre',
        ncm: '95073000',
        cest: '',
        cfop: '5102',
        csosn: '102',
        origin: '0',
        unit: 'UN',
        gtin: '7898123450155',
        ibsCbsClass: 'CST 01 · CClass 1001',
        active: true,
      },
      {
        id: 'prod_herbicida_agro',
        name: 'Kit Jardim & Horta Vasos Terracota + Sementes + Pá',
        sku: 'JAR-KIT-01',
        categoryId: 'cat_jardinagem',
        categoryName: 'Jardinagem',
        subdivision: 'Hortaliças',
        productType: 'Sementes',
        brand: 'Horta Viva',
        supplier: 'Sementes Serra Verde',
        description: 'Conjunto inicial com vasos em cerâmica natural, pá forjada com cabo de madeira e sementes selecionadas.',
        indication: 'Cultivo doméstico de temperos e hortaliças.',
        imageUrl: PRODUCT_IMAGES.jardinagem,
        restrictionType: 'livre',
        ncm: '12099100',
        cest: '',
        cfop: '5102',
        csosn: '102',
        origin: '0',
        unit: 'KIT',
        gtin: '7898123450199',
        ibsCbsClass: 'CST 01 · CClass 1002',
        active: true,
      },
    ];

    const prodBatch = writeBatch(db);
    for (const p of products) {
      const { id: prodId, ...prodData } = p;
      const ref = doc(db, 'stores', storeId, 'products', prodId);
      if (existingProdIds.has(prodId)) {
        prodBatch.update(ref, {
          ...prodData,
          updatedAt: serverTimestamp(),
        });
      } else {
        prodBatch.set(ref, {
          ...prodData,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    }
    await prodBatch.commit();

    // 4. Variacoes (incluindo saco fechado 15kg e granel 1kg vinculado)
    const variants: Omit<ProductVariant, 'createdAt' | 'updatedAt'>[] = [
      {
        id: 'var_racao_15kg',
        productId: 'prod_racao_campoforte',
        productName: 'Ração CampoForte Cães Adultos Frango e Arroz',
        label: 'Saco 15 kg',
        sku: 'RAC-CF-15KG',
        barcode: '7898123450011',
        packWeightKg: 15,
        isBulk: false,
        bulkSourceVariantId: '',
        costPrice: 118.5,
        salePrice: 179.9,
        marginPercent: computeMarginPercent(118.5, 179.9),
        stockQty: 14,
        minStock: 5,
        reservedQty: 0,
        active: true,
      },
      {
        id: 'var_racao_granel',
        productId: 'prod_racao_campoforte',
        productName: 'Ração CampoForte Cães Adultos Frango e Arroz',
        label: 'Granel (por kg)',
        sku: 'RAC-CF-GRANEL',
        barcode: '2000000001015',
        packWeightKg: 1,
        isBulk: true,
        bulkSourceVariantId: 'var_racao_15kg',
        costPrice: 7.9,
        salePrice: 14.5,
        marginPercent: computeMarginPercent(7.9, 14.5),
        stockQty: 22.5,
        minStock: 10,
        reservedQty: 0,
        active: true,
      },
      {
        id: 'var_supl_100ml',
        productId: 'prod_suplemento_bovino',
        productName: 'Suplemento Vitamínico Vet-Agri Bovinos e Equinos',
        label: 'Frasco 100 ml',
        sku: 'MED-VA-100ML',
        barcode: '7898123450042',
        packWeightKg: 0.2,
        isBulk: false,
        bulkSourceVariantId: '',
        costPrice: 34.0,
        salePrice: 58.0,
        marginPercent: computeMarginPercent(34.0, 58.0),
        stockQty: 4,
        minStock: 6,
        reservedQty: 0,
        active: true,
      },
      {
        id: 'var_ctrl_50ml',
        productId: 'prod_anestesico_ctrl',
        productName: 'Sedativo Veterinário Controlado Zoetril 50ml',
        label: 'Frasco 50 ml (Controlado)',
        sku: 'MED-CTRL-50ML',
        barcode: '7898123450088',
        packWeightKg: 0.15,
        isBulk: false,
        bulkSourceVariantId: '',
        costPrice: 68.0,
        salePrice: 112.0,
        marginPercent: computeMarginPercent(68.0, 112.0),
        stockQty: 6,
        minStock: 2,
        reservedQty: 0,
        active: true,
      },
      {
        id: 'var_coleira_m',
        productId: 'prod_coleira_couro',
        productName: 'Coleira Couro Legítimo Fivela Latão e Guia Trançada',
        label: 'Tamanho M + Guia 1,2m',
        sku: 'ACE-COL-M',
        barcode: '7898123450112',
        packWeightKg: 0.35,
        isBulk: false,
        bulkSourceVariantId: '',
        costPrice: 49.0,
        salePrice: 94.9,
        marginPercent: computeMarginPercent(49.0, 94.9),
        stockQty: 9,
        minStock: 3,
        reservedQty: 0,
        active: true,
      },
      {
        id: 'var_molinete_3000',
        productId: 'prod_molinete_pesca',
        productName: 'Kit Molinete Bronze 3000 + Isca Artificial + Linha',
        label: 'Kit Completo 3000',
        sku: 'PES-MOL-30',
        barcode: '7898123450155',
        packWeightKg: 0.65,
        isBulk: false,
        bulkSourceVariantId: '',
        costPrice: 132.0,
        salePrice: 229.0,
        marginPercent: computeMarginPercent(132.0, 229.0),
        stockQty: 3,
        minStock: 4,
        reservedQty: 0,
        active: true,
      },
      {
        id: 'var_jardim_kit',
        productId: 'prod_herbicida_agro',
        productName: 'Kit Jardim & Horta Vasos Terracota + Sementes + Pá',
        label: 'Conjunto 4 Peças',
        sku: 'JAR-KIT-01',
        barcode: '7898123450199',
        packWeightKg: 1.8,
        isBulk: false,
        bulkSourceVariantId: '',
        costPrice: 42.0,
        salePrice: 79.9,
        marginPercent: computeMarginPercent(42.0, 79.9),
        stockQty: 11,
        minStock: 4,
        reservedQty: 0,
        active: true,
      },
    ];

    const varBatch = writeBatch(db);
    for (const v of variants) {
      const { id: varId, ...varData } = v;
      const ref = doc(db, 'stores', storeId, 'productVariants', varId);
      if (existingVarIds.has(varId)) {
        varBatch.update(ref, {
          ...varData,
          updatedAt: serverTimestamp(),
        });
      } else {
        varBatch.set(ref, {
          ...varData,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    }
    await varBatch.commit();

    // 5. Lotes FEFO (incluindo lote vencendo em breve e lote normal)
    const batches: Omit<ProductBatch, 'createdAt' | 'updatedAt'>[] = [
      {
        id: 'lot_racao_01',
        variantId: 'var_racao_15kg',
        productId: 'prod_racao_campoforte',
        productName: 'Ração CampoForte Cães Adultos Frango e Arroz',
        variantLabel: 'Saco 15 kg',
        batchCode: 'CF-2026-A1',
        expiresAt: addDaysIsoDate(today, 21),
        quantity: 4,
        initialQty: 10,
        costPrice: 118.5,
        supplierName: 'NutriCampo Distribuidora',
        nfeNumber: '48110',
        status: 'ativo',
      },
      {
        id: 'lot_racao_02',
        variantId: 'var_racao_15kg',
        productId: 'prod_racao_campoforte',
        productName: 'Ração CampoForte Cães Adultos Frango e Arroz',
        variantLabel: 'Saco 15 kg',
        batchCode: 'CF-2026-B9',
        expiresAt: addDaysIsoDate(today, 210),
        quantity: 10,
        initialQty: 10,
        costPrice: 118.5,
        supplierName: 'NutriCampo Distribuidora',
        nfeNumber: '48291',
        status: 'ativo',
      },
      {
        id: 'lot_supl_01',
        variantId: 'var_supl_100ml',
        productId: 'prod_suplemento_bovino',
        productName: 'Suplemento Vitamínico Vet-Agri Bovinos e Equinos',
        variantLabel: 'Frasco 100 ml',
        batchCode: 'VA-904',
        expiresAt: addDaysIsoDate(today, 14),
        quantity: 4,
        initialQty: 6,
        costPrice: 34.0,
        supplierName: 'AgroSaúde Brasil',
        nfeNumber: '12098',
        status: 'ativo',
      },
      {
        id: 'lot_ctrl_01',
        variantId: 'var_ctrl_50ml',
        productId: 'prod_anestesico_ctrl',
        productName: 'Sedativo Veterinário Controlado Zoetril 50ml',
        variantLabel: 'Frasco 50 ml (Controlado)',
        batchCode: 'ZT-7721',
        expiresAt: addDaysIsoDate(today, 320),
        quantity: 6,
        initialQty: 6,
        costPrice: 68.0,
        supplierName: 'AgroSaúde Brasil',
        nfeNumber: '12105',
        status: 'ativo',
      },
    ];

    if (isDemo) {
      batches.push({
        id: 'lot_supl_vencido',
        variantId: 'var_supl_100ml',
        productId: 'prod_suplemento_bovino',
        productName: 'Suplemento Vitamínico Vet-Agri Bovinos e Equinos',
        variantLabel: 'Frasco 100 ml',
        batchCode: 'VA-780-EXP',
        expiresAt: addDaysIsoDate(today, -12),
        quantity: 2,
        initialQty: 4,
        costPrice: 34.0,
        supplierName: 'AgroSaúde Brasil',
        nfeNumber: '11890',
        status: 'vencido',
      });
    }

    const lotBatch = writeBatch(db);
    for (const b of batches) {
      const { id: batchId, ...batchData } = b;
      const ref = doc(db, 'stores', storeId, 'batches', batchId);
      if (existingBatchIds.has(batchId)) {
        lotBatch.update(ref, {
          ...batchData,
          updatedAt: serverTimestamp(),
        });
      } else {
        lotBatch.set(ref, {
          ...batchData,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    }
    await lotBatch.commit();

    // 6. Clientes iniciais (Tutor Pet + Produtor Rural + PJ Agro na demonstracao)
    const customers: Omit<Customer, 'createdAt' | 'updatedAt'>[] = [
      {
        id: 'cust_mariana_silva',
        name: 'Mariana Almeida Silva',
        personType: 'PF',
        document: '389.412.778-20',
        stateRegistration: '',
        whatsapp: '16991824410',
        email: 'mariana.almeida@exemplo.com.br',
        cep: '14020-260',
        street: 'Av. Professor João Fiúsa',
        number: '840',
        complement: 'Casa 2',
        neighborhood: 'Alto da Boa Vista',
        city: 'Ribeirão Preto',
        state: 'SP',
        ruralReference: '',
        marketingConsent: true,
        consentDate: today,
        consentOrigin: 'Cadastro no balcão (assinado)',
        totalSpent: 1245.5,
        orderCount: 7,
        avgTicket: 177.93,
        lastPurchaseAt: addDaysIsoDate(today, -24),
        creditLimit: 500,
        creditBalance: 0,
        notes: 'Prefere retirada no fim da tarde.',
        anonymized: false,
      },
      {
        id: 'cust_joao_fazenda',
        name: 'João Batista Ferreira',
        personType: 'PRODUTOR_RURAL',
        document: '142.889.310-04',
        stateRegistration: 'ISENTO-PR-582901',
        whatsapp: '16997410085',
        email: 'joao.sitioesperanca@exemplo.com.br',
        cep: '14140-000',
        street: 'Estrada Vicinal Cravinhos–Serrana',
        number: 'Km 12',
        complement: 'Porteira verde à esquerda',
        neighborhood: 'Zona Rural',
        city: 'Cravinhos',
        state: 'SP',
        ruralReference: 'Sítio Esperança — após ponte do Córrego Fundo',
        marketingConsent: true,
        consentDate: today,
        consentOrigin: 'WhatsApp confirmado',
        totalSpent: 4820.0,
        orderCount: 11,
        avgTicket: 438.18,
        lastPurchaseAt: addDaysIsoDate(today, -45),
        creditLimit: 2500,
        creditBalance: 480,
        notes: 'Compra sal mineral e suplementos mensalmente.',
        anonymized: false,
      },
    ];

    if (isDemo) {
      customers.push({
        id: 'cust_agro_boasafra',
        name: 'Fazenda Boa Safra Agropecuária Ltda',
        personType: 'PJ',
        document: '12.345.678/0001-90',
        stateRegistration: '582.110.442.119',
        whatsapp: '16996001122',
        email: 'compras@boasafra-demo.com.br',
        cep: '14160-000',
        street: 'Rodovia Armando de Salles Oliveira',
        number: 'Km 345',
        complement: 'Galpão B',
        neighborhood: 'Distrito Industrial',
        city: 'Sertãozinho',
        state: 'SP',
        ruralReference: 'Acesso pela vicinal de Pontal',
        marketingConsent: false,
        consentDate: '',
        consentOrigin: '',
        totalSpent: 9340.0,
        orderCount: 14,
        avgTicket: 667.14,
        lastPurchaseAt: addDaysIsoDate(today, -68),
        creditLimit: 4000,
        creditBalance: 1250,
        notes: 'Faturamento mensal via boleto 28 dias.',
        anonymized: false,
      });
    }

    const custBatch = writeBatch(db);
    for (const c of customers) {
      const { id: custId, ...custData } = c;
      const ref = doc(db, 'stores', storeId, 'customers', custId);
      if (existingCustIds.has(custId)) {
        custBatch.update(ref, {
          ...custData,
          updatedAt: serverTimestamp(),
        });
      } else {
        custBatch.set(ref, {
          ...custData,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    }
    await custBatch.commit();

    const pet: Omit<CustomerAnimal, 'id' | 'createdAt' | 'updatedAt'> = {
      customerId: 'cust_mariana_silva',
      name: 'Thor',
      species: 'Cão',
      breed: 'Golden Retriever',
      size: 'grande',
      weightKg: 31,
      ageText: '3 anos',
      dailyFeedGrams: 420,
      lastVaccineName: 'V10 + Antirrábica',
      nextVaccineDate: addDaysIsoDate(today, 18),
      lastDewormerName: 'Drontal Plus',
      nextDewormerDate: addDaysIsoDate(today, 45),
      notes: 'Consome Ração CampoForte Adultos.',
    };
    await upsertDocPreserveCreatedAt(
      doc(db, 'stores', storeId, 'customers', 'cust_mariana_silva', 'animals', 'pet_thor'),
      pet,
    );

    const prop: Omit<RuralProperty, 'id' | 'createdAt' | 'updatedAt'> = {
      customerId: 'cust_joao_fazenda',
      propertyName: 'Sítio Esperança',
      city: 'Cravinhos / SP',
      reference: 'Estrada Vicinal Km 12, porteira verde',
      species: 'Bovinos de corte e Equinos',
      headCount: 68,
      notes: '62 bovinos Nelore + 6 equinos de lida.',
    };
    await upsertDocPreserveCreatedAt(
      doc(db, 'stores', storeId, 'customers', 'cust_joao_fazenda', 'ruralProperties', 'prop_esperanca'),
      prop,
    );

    // 7. Movimentacoes iniciais e registro controlado demonstrativo (colecoes imutaveis: criar apenas se nao existir)
    if (isDemo) {
      const seedMovements: Omit<StockMovement, 'createdAt'>[] = [
        {
          id: 'mov_seed_01',
          variantId: 'var_racao_15kg',
          productId: 'prod_racao_campoforte',
          productName: 'Ração CampoForte Cães Adultos Frango e Arroz',
          variantLabel: 'Saco 15 kg',
          batchId: 'lot_racao_02',
          batchCode: 'CF-2026-B9',
          movementType: 'entrada_xml',
          quantityDelta: 10,
          previousQty: 4,
          newQty: 14,
          reason: 'Entrada automática XML NF-e 48291 — NutriCampo Distribuidora',
          nfeKey: '35260412345678000190550010000482911000482915',
          actorUid,
          actorName: safeActorName,
        },
        {
          id: 'mov_seed_02',
          variantId: 'var_racao_15kg',
          productId: 'prod_racao_campoforte',
          productName: 'Ração CampoForte Cães Adultos Frango e Arroz',
          variantLabel: 'Saco 15 kg',
          batchId: 'lot_racao_01',
          batchCode: 'CF-2026-A1',
          movementType: 'conversao_granel_saida',
          quantityDelta: -2,
          previousQty: 16,
          newQty: 14,
          reason: 'Abertura de 2 sacos (30 kg) para abastecer dispenser granel',
          nfeKey: '',
          actorUid,
          actorName: safeActorName,
        },
        {
          id: 'mov_seed_03',
          variantId: 'var_racao_granel',
          productId: 'prod_racao_campoforte',
          productName: 'Ração CampoForte Cães Adultos Frango e Arroz',
          variantLabel: 'Granel (por kg)',
          batchId: 'lot_racao_01',
          batchCode: 'CF-2026-A1',
          movementType: 'conversao_granel_entrada',
          quantityDelta: 30,
          previousQty: 0,
          newQty: 30,
          reason: 'Conversão automática Saco 15 kg -> +30 kg no granel',
          nfeKey: '',
          actorUid,
          actorName: safeActorName,
        },
      ];

      const movBatch = writeBatch(db);
      let hasMovWrites = false;
      for (const m of seedMovements) {
        if (!existingMovIds.has(m.id)) {
          const { id: movId, ...movData } = m;
          movBatch.set(doc(db, 'stores', storeId, 'stockMovements', movId), {
            ...movData,
            createdAt: serverTimestamp(),
          });
          hasMovWrites = true;
        }
      }
      if (hasMovWrites) {
        await movBatch.commit();
      }

      if (!existingCtrlIds.has('ctrl_seed_01')) {
        const seedDispensing: Omit<ControlledDispensing, 'id' | 'createdAt'> = {
          productId: 'prod_anestesico_ctrl',
          productName: 'Sedativo Veterinário Controlado Zoetril 50ml',
          batchCode: 'ZT-7721',
          quantity: 1,
          restrictionType: 'controle_especial',
          sipeagroNumber: 'SIPEAGRO-2026-004192',
          recipeNumber: 'NRV-88412',
          continuousUse: false,
          recipeIssuedAt: addDaysIsoDate(today, -3),
          recipeExpiresAt: addDaysIsoDate(today, 27),
          professionalName: 'Dr. Carlos Henrique Mendes',
          professionalRegistry: 'CRMV-SP 24891',
          customerId: 'cust_joao_fazenda',
          customerName: 'João Batista Ferreira',
          customerDocument: '142.889.310-04',
          actorUid,
        };
        await setDoc(doc(db, 'stores', storeId, 'controlledDispensing', 'ctrl_seed_01'), {
          ...seedDispensing,
          createdAt: serverTimestamp(),
        });
      }
    }

    // 8. Pedidos on-line e assinaturas recorrentes ficticias para demonstracao (SaaS financeiro/fiscal/caixa é populado via servidor)
    if (isDemo) {
      await seedDemoOrdersAndSubscriptions(storeId);
    }

    // 9. Registro de auditoria da carga inicial / restauracao
    if (safeActorEmail) {
      await setDoc(doc(db, 'stores', storeId, 'auditLogs', `audit_seed_${Date.now()}`), {
        action: isDemo ? 'SEED_DEMO' : 'SEED_INICIAL',
        entityType: 'store',
        entityId: storeId,
        summary: isDemo
          ? `Dados fictícios da Loja Demonstração carregados/restaurados por ${safeActorName}.`
          : `Carga inicial da unidade (6 categorias, produtos, lotes FEFO e clientes) executada por ${safeActorName}.`,
        actorUid,
        actorEmail: safeActorEmail,
        actorRole: 'admin',
        createdAt: serverTimestamp(),
      });
    }
    invalidateStoreCatalogCache(storeId);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `stores/${storeId}/seedStoreDatabase`);
  }
}

export async function seedDemoOrdersAndSubscriptions(storeId: string): Promise<void> {
  const today = todayIsoDate();

  const demoOrders: Omit<StoreOrder, 'createdAt' | 'updatedAt'>[] = [
    {
      id: 'ord_demo_1041',
      orderNumber: 'PED-1041',
      customerUid: 'demo_showcase',
      customerName: 'Mariana Almeida Silva (Cliente Demo)',
      customerPhone: '(16) 99182-4410',
      fulfillmentType: 'entrega',
      deliveryAddress: 'Av. Professor João Fiúsa, 840 · Alto da Boa Vista · Ribeirão Preto/SP',
      paymentMethod: 'pix',
      status: 'entregue',
      itemsSummary: '1x Ração CampoForte Cães Adultos (Saco 15 kg) · 1x Coleira Couro Legítimo M',
      itemsPayload: JSON.stringify([
        {
          variantId: 'var_racao_15kg',
          productId: 'prod_racao_campoforte',
          productName: 'Ração CampoForte Cães Adultos Frango e Arroz',
          label: 'Saco 15 kg',
          qty: 1,
          unitPrice: 179.9,
          isBulk: false,
        },
        {
          variantId: 'var_coleira_m',
          productId: 'prod_coleira_couro',
          productName: 'Coleira Couro Legítimo Fivela Latão e Guia Trançada',
          label: 'Tamanho M + Guia 1,2m',
          qty: 1,
          unitPrice: 94.9,
          isBulk: false,
        },
      ]),
      itemCount: 2,
      subtotalBrl: 274.8,
      discountBrl: 13.74,
      totalBrl: 261.06,
      isRecurring: true,
      frequencyDays: 30,
      isDemoShowcase: true,
      orderDate: addDaysIsoDate(today, -24),
    },
    {
      id: 'ord_demo_1048',
      orderNumber: 'PED-1048',
      customerUid: 'demo_showcase',
      customerName: 'Mariana Almeida Silva (Cliente Demo)',
      customerPhone: '(16) 99182-4410',
      fulfillmentType: 'retirada',
      deliveryAddress: 'Retirada rápida no balcão · Ribeirão Preto/SP',
      paymentMethod: 'cartao',
      status: 'pronto_retirada',
      itemsSummary: '4 kg Ração CampoForte a Granel · 1x Kit Jardim & Horta',
      itemsPayload: JSON.stringify([
        {
          variantId: 'var_racao_granel',
          productId: 'prod_racao_campoforte',
          productName: 'Ração CampoForte Cães Adultos Frango e Arroz',
          label: 'Granel (por kg)',
          qty: 4,
          unitPrice: 14.5,
          isBulk: true,
        },
        {
          variantId: 'var_jardim_kit',
          productId: 'prod_herbicida_agro',
          productName: 'Kit Jardim & Horta Vasos Terracota + Sementes + Pá',
          label: 'Conjunto 4 Peças',
          qty: 1,
          unitPrice: 79.9,
          isBulk: false,
        },
      ]),
      itemCount: 2,
      subtotalBrl: 137.9,
      discountBrl: 0,
      totalBrl: 137.9,
      isRecurring: false,
      frequencyDays: 0,
      isDemoShowcase: true,
      orderDate: addDaysIsoDate(today, -1),
    },
  ];

  for (const ord of demoOrders) {
    const { id: ordId, ...ordData } = ord;
    const ordRef = doc(db, 'stores', storeId, 'orders', ordId);
    const ordSnap = await trackedGetDoc(ordRef, {
      module: 'seedData',
      logicalPath: 'stores/{storeId}/orders/{id}',
    });
    if (!ordSnap.exists()) {
      await setDoc(ordRef, {
        ...ordData,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  }

  const demoSubs: Omit<RecurringSubscription, 'createdAt' | 'updatedAt'>[] = [
    {
      id: 'sub_demo_thor_racao',
      customerUid: 'demo_showcase',
      customerName: 'Mariana Almeida Silva (Cliente Demo)',
      petName: 'Thor',
      variantId: 'var_racao_15kg',
      productName: 'Ração CampoForte Cães Adultos Frango e Arroz',
      variantLabel: 'Saco 15 kg',
      quantity: 1,
      unitPriceBrl: 179.9,
      discountPercent: 5,
      frequencyDays: 30,
      status: 'ativa',
      paymentMethod: 'pix_automatico',
      nextDeliveryDate: addDaysIsoDate(today, 6),
      isDemoShowcase: true,
    },
    {
      id: 'sub_demo_granel',
      customerUid: 'demo_showcase',
      customerName: 'Mariana Almeida Silva (Cliente Demo)',
      petName: 'Thor',
      variantId: 'var_racao_granel',
      productName: 'Ração CampoForte Cães Adultos Frango e Arroz',
      variantLabel: 'Granel (por kg)',
      quantity: 3,
      unitPriceBrl: 14.5,
      discountPercent: 5,
      frequencyDays: 15,
      status: 'pausada',
      paymentMethod: 'cartao',
      nextDeliveryDate: addDaysIsoDate(today, 18),
      isDemoShowcase: true,
    },
  ];

  for (const sub of demoSubs) {
    const { id: subId, ...subData } = sub;
    const subRef = doc(db, 'stores', storeId, 'subscriptions', subId);
    const subSnap = await trackedGetDoc(subRef, {
      module: 'seedData',
      logicalPath: 'stores/{storeId}/subscriptions/{id}',
    });
    if (!subSnap.exists()) {
      await setDoc(subRef, {
        ...subData,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  }
}

export async function seedDemoSaasData(): Promise<void> {
  // Registros SaaS (financialEntries, registerSessions, fiscalDocuments, stockTransfers)
  // são populados com segurança pelo servidor via /api/demo/bootstrap-saas (adminDb).
}

export async function ensureAndSeedDemoStore(
  actorUid: string,
  actorEmail: string,
  actorName: string,
  forceReset = false,
): Promise<void> {
  const demoStoreRef = doc(db, 'stores', DEMO_STORE_ID);
  const demoStoreName = 'CampoPet Modelo — Loja Demonstração';
  const demoCityUf = 'Ribeirão Preto / SP';

  try {
    const snap = await trackedGetDoc(demoStoreRef, {
      module: 'seedData',
      logicalPath: 'stores/{storeId}',
    });
    if (!snap.exists()) {
      await setDoc(demoStoreRef, {
        organizationId: DEMO_ORG_ID,
        name: demoStoreName,
        cityUf: demoCityUf,
        status: 'active',
        plan: 'pro',
        ownerName: actorName || 'Apresentação CampoPet',
        ownerEmail: actorEmail || 'demo@campopet.com.br',
        contactPhone: '(16) 99000-0000',
        maxUsers: 50,
        cnpj: '12.345.678/0001-90',
        stateRegistration: '582.110.442.119',
        taxRegime: 'simples_nacional',
        hasA1Certificate: false,
        nfceSerie: '001',
        nfceNextNumber: 12,
        nfeSerie: '001',
        nfeNextNumber: 4,
        isDemo: true,
        createdByUid: actorUid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const existing = snap.data() as {
        status?: string;
        isDemo?: boolean;
        plan?: string;
        organizationId?: string;
      };
      if (
        existing.status === 'suspended' ||
        existing.isDemo !== true ||
        existing.plan === 'enterprise' ||
        !existing.organizationId
      ) {
        await updateDoc(demoStoreRef, {
          organizationId: existing.organizationId || DEMO_ORG_ID,
          status: 'active',
          isDemo: true,
          plan: existing.plan && ['starter', 'essential', 'pro'].includes(existing.plan) ? existing.plan : 'pro',
          updatedAt: serverTimestamp(),
        });
      }
    }

    const alreadySeeded = await isDatabaseSeeded(DEMO_STORE_ID);
    if (forceReset || !alreadySeeded) {
      await seedStoreDatabase(
        DEMO_STORE_ID,
        demoStoreName,
        demoCityUf,
        actorUid,
        actorName || 'Apresentação CampoPet',
        true,
        actorEmail,
      );
    } else {
      const ordersSnap = await trackedGetDocs(
        query(collection(db, 'stores', DEMO_STORE_ID, 'orders'), limit(1)),
        {
          module: 'seedData',
          logicalPath: 'stores/{storeId}/orders',
        },
      );
      if (ordersSnap.empty) {
        await seedDemoOrdersAndSubscriptions(DEMO_STORE_ID);
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `stores/${DEMO_STORE_ID}/ensureDemo`);
  }
}
