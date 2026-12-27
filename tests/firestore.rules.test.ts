import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  deleteDoc,
  doc,
  getDoc,
  serverTimestamp,
  Timestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';

const PROJECT_ID = 'campopet-rules-test';
let testEnv: RulesTestEnvironment;

function makeBaseOrder(overrides: Record<string, unknown> = {}) {
  return {
    orderNumber: 'PED-9001',
    customerUid: 'cust_uid_1',
    customerName: 'Mariana Silva',
    customerPhone: '(16) 99182-4410',
    fulfillmentType: 'entrega',
    deliveryAddress: 'Av. João Fiúsa, 840',
    paymentMethod: 'pix',
    paymentStatus: 'pending',
    status: 'aguardando_pagamento',
    itemsSummary: '1x Ração CampoForte',
    itemsPayload: '[{"variantId":"v1","productId":"p1","productName":"Ração","label":"15kg","qty":1,"unitPrice":179.9,"isBulk":false}]',
    itemCount: 1,
    subtotalBrl: 179.9,
    discountBrl: 9,
    totalBrl: 170.9,
    isRecurring: false,
    frequencyDays: 0,
    isDemoShowcase: false,
    orderDate: '2026-12-16',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('CampoPet Firestore Security Rules — Positivos, Negativos e Cross-Tenant', () => {
  before(async () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: {
        rules,
        host: process.env.FIRESTORE_EMULATOR_HOST?.split(':')[0] || '127.0.0.1',
        port: Number(process.env.FIRESTORE_EMULATOR_HOST?.split(':')[1] || 8080),
      },
    });

    await testEnv.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      const now = new Date();

      // Lojas A, B e Loja Demo
      await setDoc(doc(db, 'stores', 'store_a'), {
        name: 'Loja Alpha',
        cityUf: 'Ribeirão Preto / SP',
        status: 'active',
        plan: 'pro',
        ownerName: 'Ana',
        ownerEmail: 'ana@alpha.com',
        contactPhone: '16999990001',
        maxUsers: 10,
        isDemo: false,
        createdByUid: 'super_1',
        createdAt: now,
        updatedAt: now,
      });

      await setDoc(doc(db, 'stores', 'store_b'), {
        name: 'Loja Beta',
        cityUf: 'Franca / SP',
        status: 'active',
        plan: 'starter',
        ownerName: 'Bruno',
        ownerEmail: 'bruno@beta.com',
        contactPhone: '16999990002',
        maxUsers: 5,
        isDemo: false,
        createdByUid: 'super_1',
        createdAt: now,
        updatedAt: now,
      });

      await setDoc(doc(db, 'stores', 'demo_campopet'), {
        name: 'CampoPet Demo',
        cityUf: 'Ribeirão Preto / SP',
        status: 'active',
        plan: 'pro',
        ownerName: 'Demo',
        ownerEmail: 'demo@campopet.com.br',
        contactPhone: '16990000000',
        maxUsers: 50,
        isDemo: true,
        createdByUid: 'super_1',
        createdAt: now,
        updatedAt: now,
      });

      // Perfis de usuários
      await setDoc(doc(db, 'users', 'super_1'), {
        uid: 'super_1',
        email: 'aourui098@gmail.com',
        displayName: 'Admin Geral',
        role: 'super_admin',
        storeId: '',
        inviteId: '',
        active: true,
        createdAt: now,
        updatedAt: now,
      });

      await setDoc(doc(db, 'users', 'admin_a'), {
        uid: 'admin_a',
        email: 'admin@alpha.com',
        displayName: 'Admin Alpha',
        role: 'admin',
        storeId: 'store_a',
        inviteId: 'inv_a',
        active: true,
        createdAt: now,
        updatedAt: now,
      });

      await setDoc(doc(db, 'users', 'cashier_a'), {
        uid: 'cashier_a',
        email: 'caixa@alpha.com',
        displayName: 'Caixa Alpha',
        role: 'cashier',
        storeId: 'store_a',
        inviteId: 'inv_ca',
        active: true,
        createdAt: now,
        updatedAt: now,
      });

      await setDoc(doc(db, 'users', 'cust_uid_1'), {
        uid: 'cust_uid_1',
        email: 'cliente1@campopet.com.br',
        displayName: 'Cliente Um',
        role: 'customer',
        storeId: 'store_a',
        inviteId: '',
        active: true,
        createdAt: now,
        updatedAt: now,
      });

      await setDoc(doc(db, 'users', 'cust_uid_2'), {
        uid: 'cust_uid_2',
        email: 'cliente2@campopet.com.br',
        displayName: 'Cliente Dois',
        role: 'customer',
        storeId: 'store_a',
        inviteId: '',
        active: true,
        createdAt: now,
        updatedAt: now,
      });

      // Dados fiscais / estoque / pedidos para testar isolamento e transições
      await setDoc(doc(db, 'stores', 'store_b', 'settings', 'main'), {
        storeName: 'Loja Beta',
        cityUf: 'Franca / SP',
        cnpj: '12.345.678/0001-99',
        stateRegistration: '123456',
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
        updatedByUid: 'admin_b',
        createdAt: now,
        updatedAt: now,
      });

      await setDoc(doc(db, 'stores', 'store_a', 'orders', 'ord_wait'), makeBaseOrder());
      await setDoc(
        doc(db, 'stores', 'store_a', 'orders', 'ord_prep'),
        makeBaseOrder({ orderNumber: 'PED-9002', status: 'em_preparo' }),
      );
      await setDoc(
        doc(db, 'stores', 'store_b', 'orders', 'ord_b1'),
        makeBaseOrder({ orderNumber: 'PED-B01', customerUid: 'cust_b' }),
      );
      await setDoc(
        doc(db, 'stores', 'store_a', 'stockMovements', 'mov_1'),
        {
          variantId: 'v1',
          productId: 'p1',
          productName: 'Ração',
          variantLabel: '15kg',
          batchId: '',
          batchCode: '',
          movementType: 'entrada_manual',
          quantityDelta: 10,
          previousQty: 0,
          newQty: 10,
          reason: 'Carga inicial',
          nfeKey: '',
          actorUid: 'admin_a',
          actorName: 'Admin Alpha',
          createdAt: now,
        },
      );
    });
  });

  after(async () => {
    if (testEnv) await testEnv.cleanup();
  });

  it('NEGATIVO: cliente NÃO pode criar pedido diretamente no Firestore (burla de preço)', async () => {
    const custDb = testEnv
      .authenticatedContext('cust_uid_1', {
        email: 'cliente1@campopet.com.br',
        email_verified: true,
      })
      .firestore();

    await assertFails(
      setDoc(doc(custDb, 'stores', 'store_a', 'orders', 'ord_forged'), {
        ...makeBaseOrder({ totalBrl: 0.01, subtotalBrl: 0.01, discountBrl: 0 }),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }),
    );
  });

  it('NEGATIVO: cliente NÃO pode marcar pedido como em_preparo, pronto_retirada, saiu_entrega ou entregue', async () => {
    const custDb = testEnv
      .authenticatedContext('cust_uid_1', {
        email: 'cliente1@campopet.com.br',
        email_verified: true,
      })
      .firestore();

    for (const forbiddenStatus of [
      'em_preparo',
      'pronto_retirada',
      'saiu_entrega',
      'entregue',
    ]) {
      await assertFails(
        updateDoc(doc(custDb, 'stores', 'store_a', 'orders', 'ord_wait'), {
          status: forbiddenStatus,
          updatedAt: serverTimestamp(),
        }),
      );
    }
  });

  it('NEGATIVO: cliente NÃO pode cancelar pedido já em_preparo nem alterar pedido de outro cliente', async () => {
    const cust1 = testEnv
      .authenticatedContext('cust_uid_1', {
        email: 'cliente1@campopet.com.br',
        email_verified: true,
      })
      .firestore();
    const cust2 = testEnv
      .authenticatedContext('cust_uid_2', {
        email: 'cliente2@campopet.com.br',
        email_verified: true,
      })
      .firestore();

    await assertFails(
      updateDoc(doc(cust1, 'stores', 'store_a', 'orders', 'ord_prep'), {
        status: 'cancelado',
        updatedAt: serverTimestamp(),
      }),
    );

    await assertFails(
      updateDoc(doc(cust2, 'stores', 'store_a', 'orders', 'ord_wait'), {
        status: 'cancelado',
        updatedAt: serverTimestamp(),
      }),
    );
  });

  it('POSITIVO: cliente pode ler o próprio pedido e cancelar somente em aguardando_pagamento', async () => {
    const cust1 = testEnv
      .authenticatedContext('cust_uid_1', {
        email: 'cliente1@campopet.com.br',
        email_verified: true,
      })
      .firestore();

    await assertSucceeds(getDoc(doc(cust1, 'stores', 'store_a', 'orders', 'ord_wait')));
    await assertSucceeds(
      updateDoc(doc(cust1, 'stores', 'store_a', 'orders', 'ord_wait'), {
        status: 'cancelado',
        updatedAt: serverTimestamp(),
      }),
    );
  });

  it('POSITIVO e NEGATIVO: equipe segue máquina de estados sem pular etapa nem alterar totais', async () => {
    const adminA = testEnv
      .authenticatedContext('admin_a', {
        email: 'admin@alpha.com',
        email_verified: true,
      })
      .firestore();

    // Inválido: marcar pronto_retirada em pedido de entrega
    await assertFails(
      updateDoc(doc(adminA, 'stores', 'store_a', 'orders', 'ord_prep'), {
        status: 'pronto_retirada',
        updatedAt: serverTimestamp(),
      }),
    );

    // Inválido: alterar totalBrl durante atualização
    await assertFails(
      updateDoc(doc(adminA, 'stores', 'store_a', 'orders', 'ord_prep'), {
        status: 'saiu_entrega',
        totalBrl: 1,
        updatedAt: serverTimestamp(),
      }),
    );

    // Válido: em_preparo -> saiu_entrega -> entregue
    await assertSucceeds(
      updateDoc(doc(adminA, 'stores', 'store_a', 'orders', 'ord_prep'), {
        status: 'saiu_entrega',
        updatedAt: serverTimestamp(),
      }),
    );
    await assertSucceeds(
      updateDoc(doc(adminA, 'stores', 'store_a', 'orders', 'ord_prep'), {
        status: 'entregue',
        updatedAt: serverTimestamp(),
      }),
    );
  });

  it('CROSS-TENANT & SUPER_ADMIN: bloqueia leitura/escrita entre lojas e acesso fiscal do super_admin', async () => {
    const adminA = testEnv
      .authenticatedContext('admin_a', {
        email: 'admin@alpha.com',
        email_verified: true,
      })
      .firestore();
    const superAdmin = testEnv
      .authenticatedContext('super_1', {
        email: 'aourui098@gmail.com',
        email_verified: true,
      })
      .firestore();
    const cashierA = testEnv
      .authenticatedContext('cashier_a', {
        email: 'caixa@alpha.com',
        email_verified: true,
      })
      .firestore();

    await assertFails(getDoc(doc(adminA, 'stores', 'store_b', 'orders', 'ord_b1')));
    await assertFails(getDoc(doc(adminA, 'stores', 'store_b', 'settings', 'main')));
    await assertFails(getDoc(doc(superAdmin, 'stores', 'store_b', 'settings', 'main')));
    await assertFails(getDoc(doc(superAdmin, 'stores', 'store_a', 'orders', 'ord_prep')));
    await assertFails(getDoc(doc(cashierA, 'stores', 'store_a', 'settings', 'integrations')));
  });

  it('APPEND-ONLY & SERVER-ONLY: bloqueia edição/exclusão de stockMovements e acesso a idempotencyKeys', async () => {
    const adminA = testEnv
      .authenticatedContext('admin_a', {
        email: 'admin@alpha.com',
        email_verified: true,
      })
      .firestore();

    await assertFails(
      updateDoc(doc(adminA, 'stores', 'store_a', 'stockMovements', 'mov_1'), {
        quantityDelta: 999,
      }),
    );
    await assertFails(
      deleteDoc(doc(adminA, 'stores', 'store_a', 'stockMovements', 'mov_1')),
    );
    await assertFails(
      getDoc(doc(adminA, 'stores', 'store_a', 'idempotencyKeys', 'k1')),
    );
    await assertFails(
      getDoc(doc(adminA, 'stores', 'store_a', 'secrets', 'mercadopago')),
    );
    await assertFails(
      setDoc(doc(adminA, 'stores', 'store_a', 'secrets', 'mercadopago'), {
        accessToken: 'APP_USR-client-forged-token',
        publicKey: 'APP_USR-pk',
      }),
    );
    await assertFails(
      updateDoc(doc(adminA, 'stores', 'store_a'), {
        maskedAccessToken: 'APP_USR-••••••••••••9999',
        updatedAt: serverTimestamp(),
      }),
    );
  });

  it('FISCAL: nem o administrador da loja escreve ciência, fila, travas, certificado, notas ou configuração fiscal', async () => {
    const adminA = testEnv.authenticatedContext('admin_a', { email: 'admin@alpha.com', email_verified: true }).firestore();
    const target = (...path: string[]) => doc(adminA, 'stores', 'store_a', ...path);
    for (const [collection, id] of [
      ['fiscalAutomationConsents', 'consent_1'],
      ['fiscalJobs', 'ord_prep'],
      ['fiscalEmissionLocks', 'lock_1'],
      ['serviceInvoices', 'nfse_1'],
      ['private_secrets', 'fiscalCertificate'],
    ]) {
      await assertFails(getDoc(target(collection, id)));
      await assertFails(setDoc(target(collection, id), { status: 'active' }));
    }
    await assertFails(setDoc(target('settings', 'fiscal'), { saleEmissionMode: 'automatic' }));
    await assertFails(setDoc(target('settings', 'integrations'), { fiscalProvider: 'none' }));
    await assertFails(setDoc(target('fiscalDocuments', 'doc_1'), { status: 'authorized' }));
    await assertSucceeds(getDoc(target('settings', 'fiscal')));
    await assertSucceeds(getDoc(target('fiscalDocuments', 'doc_1')));
  });

  it('FISCAL: a loja pode se cadastrar como MEI, e regime inventado é recusado', async () => {
    const adminB = testEnv.authenticatedContext('admin_b', { email: 'admin@beta.com', email_verified: true }).firestore();
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'users', 'admin_b'), {
        uid: 'admin_b', email: 'admin@beta.com', displayName: 'Admin Beta', role: 'admin', storeId: 'store_b', inviteId: 'inv_b',
        active: true, createdAt: Timestamp.now(), updatedAt: Timestamp.now(),
      });
    });
    const settings = doc(adminB, 'stores', 'store_b', 'settings', 'main');
    const save = (taxRegime: string) => updateDoc(settings, { taxRegime, updatedByUid: 'admin_b', updatedAt: serverTimestamp() });
    await assertSucceeds(save('mei'));
    await assertFails(save('lucro_inventado'));
  });

  it('LOTE: lote criado pela nota do fornecedor (com nfeKey) aceita validade e baixa', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'stores', 'store_a', 'batches', 'lot_dfe_1'), {
        variantId: 'v1',
        productId: 'p1',
        productName: 'Vacina V10',
        variantLabel: 'Dose',
        batchCode: 'NFE-7002',
        expiresAt: '9999-12-31',
        quantity: 10,
        initialQty: 10,
        costPrice: 35,
        supplierName: 'Distribuidora',
        nfeNumber: '7002',
        nfeKey: '3'.repeat(44),
        manualEntry: false,
        excludeFromFiscal: false,
        status: 'ativo',
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      });
    });
    const as = (uid: string, email: string) =>
      testEnv.authenticatedContext(uid, { email, email_verified: true }).firestore();
    const lot = (db: ReturnType<typeof as>) => doc(db, 'stores', 'store_a', 'batches', 'lot_dfe_1');
    const adminA = as('admin_a', 'admin@alpha.com');
    await assertSucceeds(updateDoc(lot(adminA), { expiresAt: '2027-06-30', status: 'ativo', updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(lot(adminA), { quantity: 0, status: 'vencido', updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(lot(adminA), { expiresAt: 'sem data', updatedAt: serverTimestamp() }));
  });
});
