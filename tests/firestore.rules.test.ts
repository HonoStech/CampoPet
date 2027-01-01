import assert from 'node:assert/strict';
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
  collection,
  connectFirestoreEmulator,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  Timestamp,
  setDoc,
  terminate,
  updateDoc,
  where,
  writeBatch,
  type Firestore,
} from 'firebase/firestore';
import { initializeApp as initializeAppOfSystem } from 'firebase/app';
import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore as getAdminFirestore, type Firestore as AdminFirestore } from 'firebase-admin/firestore';
import firebaseConfig from '../firebase-applet-config.json' with { type: 'json' };
import { DEMO_STORE_ID, STAFF_ROLES } from '../src/types/domain.ts';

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
    // Um simulador já aberto guarda os dados da rodada anterior.
    await testEnv.clearFirestore();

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
        email: 'superadmin@campopet.example',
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

  it('cliente lê o próprio pedido, e cancela só pelo servidor, que devolve o estoque', async () => {
    const cust1 = testEnv
      .authenticatedContext('cust_uid_1', {
        email: 'cliente1@campopet.com.br',
        email_verified: true,
      })
      .firestore();

    await assertSucceeds(getDoc(doc(cust1, 'stores', 'store_a', 'orders', 'ord_wait')));
    await assertFails(
      updateDoc(doc(cust1, 'stores', 'store_a', 'orders', 'ord_wait'), {
        status: 'cancelado',
        updatedAt: serverTimestamp(),
      }),
    );
  });

  it('NEGATIVO: equipe não grava pedido direto no banco, nem já pago; só a loja de demonstração recebe os de exemplo', async () => {
    const adminA = testEnv.authenticatedContext('admin_a', { email: 'admin@alpha.com', email_verified: true }).firestore();
    const superAdmin = testEnv
      .authenticatedContext('super_1', { email: 'superadmin@campopet.example', email_verified: true, super_admin: true })
      .firestore();
    const order = { ...makeBaseOrder({}), createdAt: serverTimestamp(), updatedAt: serverTimestamp() };
    // Cancelado depois, um pedido inventado devolveria ao estoque o que nunca saiu dele.
    await assertFails(setDoc(doc(adminA, 'stores', 'store_a', 'orders', 'ord_direto'), order));
    await assertFails(setDoc(doc(adminA, 'stores', 'store_a', 'orders', 'ord_pago'), { ...order, status: 'entregue', paymentStatus: 'paid' }));
    await assertSucceeds(setDoc(doc(superAdmin, 'stores', 'demo_campopet', 'orders', 'ord_exemplo'), order));
  });

  it('NEGATIVO: equipe não muda o pedido direto no banco, só pelo servidor', async () => {
    const adminA = testEnv
      .authenticatedContext('admin_a', {
        email: 'admin@alpha.com',
        email_verified: true,
      })
      .firestore();

    // Até o passo certo é recusado: por aqui a nota do pedido não entraria na fila.
    for (const change of [{ status: 'saiu_entrega' }, { status: 'cancelado' }, { status: 'pronto_retirada' }, { totalBrl: 1 }]) {
      await assertFails(
        updateDoc(doc(adminA, 'stores', 'store_a', 'orders', 'ord_prep'), { ...change, updatedAt: serverTimestamp() }),
      );
    }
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
        email: 'superadmin@campopet.example',
        email_verified: true,
        super_admin: true,
      })
      .firestore();
    const superAdminClaimOnly = testEnv
      .authenticatedContext('super_claim_only', {
        email: 'claim-only@campopet.example',
        email_verified: true,
        super_admin: true,
      })
      .firestore();
    const noClaimUser = testEnv
      .authenticatedContext('no_claim_uid', {
        email: 'sem-claim@campopet.example',
        email_verified: true,
      })
      .firestore();
    const cashierA = testEnv
      .authenticatedContext('cashier_a', {
        email: 'caixa@alpha.com',
        email_verified: true,
      })
      .firestore();

    await assertSucceeds(getDoc(doc(superAdminClaimOnly, 'stores', 'store_a')));
    await assertFails(getDoc(doc(noClaimUser, 'stores', 'store_a')));
    await assertFails(getDoc(doc(adminA, 'stores', 'store_b', 'orders', 'ord_b1')));
    await assertFails(getDoc(doc(adminA, 'stores', 'store_b', 'settings', 'main')));
    await assertFails(getDoc(doc(superAdmin, 'stores', 'store_b', 'settings', 'main')));
    await assertFails(getDoc(doc(superAdmin, 'stores', 'store_a', 'orders', 'ord_prep')));
    await assertFails(getDoc(doc(cashierA, 'stores', 'store_a', 'settings', 'integrations')));
  });

  describe('EMPRESA: quem decide o acesso é a loja da pessoa, e não o que ela escreve no próprio cadastro', () => {
    const now = new Date();
    const as = (uid: string) =>
      testEnv.authenticatedContext(uid, { email: `${uid}@x.com`, email_verified: true }).firestore();
    const profile = (uid: string, role: string, storeId: string, extra: Record<string, unknown> = {}) => ({
      uid, email: `${uid}@x.com`, displayName: uid, role, storeId, inviteId: '', active: true, createdAt: now, updatedAt: now, ...extra,
    });
    const stamps = () => ({ createdAt: serverTimestamp(), updatedAt: serverTimestamp() });

    before(async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const db = context.firestore();
        const base = (await getDoc(doc(db, 'stores', 'store_b'))).data();
        for (const [id, organizationId] of [['org_matriz', 'org_1'], ['org_filial', 'org_1'], ['org_outra', 'org_2']]) {
          await setDoc(doc(db, 'stores', id), { ...base, name: id, organizationId });
          await setDoc(doc(db, 'stores', id, 'orders', 'ord_1'), makeBaseOrder());
        }
        for (const id of ['org_1', 'org_2']) {
          await setDoc(doc(db, 'organizations', id), { name: id });
          await setDoc(doc(db, 'organizations', id, 'invoices', 'inv_1'), { amountBrl: 10 });
          await setDoc(doc(db, 'organizations', id, 'subscriptions', 'current'), { planId: 'pro', monthlyRecurringBrl: 239.9 });
        }
        await setDoc(doc(db, 'users', 'dona'), profile('dona', 'admin', 'org_matriz'));
        await setDoc(doc(db, 'users', 'caixa'), profile('caixa', 'cashier', 'org_matriz'));
        await setDoc(doc(db, 'users', 'gerencia'), profile('gerencia', 'manager', 'org_matriz'));
        await setDoc(doc(db, 'users', 'estoque'), profile('estoque', 'stockist', 'org_matriz'));
        // Cadastro adulterado antes da correção: continua no banco e não pode abrir a outra empresa.
        await setDoc(doc(db, 'users', 'intruso'), profile('intruso', 'admin', 'org_outra', { organizationId: 'org_1' }));
        await setDoc(doc(db, 'contracts', 'ctr_1'), { organizationId: 'org_1', uid: 'dona' });
        await setDoc(doc(db, 'contractAcceptances', 'ctr_1'), { organizationId: 'org_1', uid: 'dona', ip: '203.0.113.7' });
        await setDoc(doc(db, 'storeInvites', 'inv_gerente'), {
          email: 'gerente@x.com', storeId: 'org_outra', storeName: 'Outra', role: 'manager', active: true, createdByUid: 'intruso', createdAt: now, updatedAt: now,
        });
      });
    });

    const readsNothingOf = async (uid: string, storeId: string, orgId: string) => {
      const db = as(uid);
      await assertFails(getDoc(doc(db, 'stores', storeId, 'orders', 'ord_1')));
      await assertFails(getDoc(doc(db, 'organizations', orgId)));
      await assertFails(getDoc(doc(db, 'organizations', orgId, 'invoices', 'inv_1')));
      await assertFails(getDocs(query(collection(db, 'stores'), where('organizationId', '==', orgId))));
    };

    it('conta nova não se declara de uma empresa', async () => {
      const curioso = as('curioso');
      const fresh = { ...profile('curioso', 'customer', ''), ...stamps() };
      await assertFails(setDoc(doc(curioso, 'users', 'curioso'), { ...fresh, organizationId: 'org_1' }));
      await assertSucceeds(setDoc(doc(curioso, 'users', 'curioso'), fresh));
      await readsNothingOf('curioso', 'org_matriz', 'org_1');
    });

    it('administrador não troca a própria empresa, e cadastro já adulterado não abre a loja alheia', async () => {
      await assertFails(updateDoc(doc(as('dona'), 'users', 'dona'), { organizationId: 'org_2', updatedAt: serverTimestamp() }));
      await assertFails(updateDoc(doc(as('dona'), 'users', 'caixa'), { organizationId: 'org_2', updatedAt: serverTimestamp() }));
      await readsNothingOf('intruso', 'org_matriz', 'org_1');
      await assertFails(updateDoc(doc(as('intruso'), 'users', 'intruso'), { organizationId: 'org_2', updatedAt: serverTimestamp() }));
    });

    it('a equipe só muda pelo servidor: ninguém grava convite, aceita ou troca perfil direto no banco', async () => {
      const gerente = as('gerente');
      const accepted = profile('gerente', 'manager', 'org_outra', { inviteId: 'inv_gerente' });
      await assertSucceeds(getDoc(doc(gerente, 'storeInvites', 'inv_gerente')));
      await assertFails(setDoc(doc(gerente, 'users', 'gerente'), { ...accepted, ...stamps() }));
      await assertSucceeds(setDoc(doc(gerente, 'users', 'gerente'), { ...profile('gerente', 'customer', ''), ...stamps() }));
      const { role, storeId, inviteId } = accepted;
      await assertFails(updateDoc(doc(gerente, 'users', 'gerente'), { role, storeId, inviteId, updatedAt: serverTimestamp() }));

      const dona = as('dona');
      await assertFails(setDoc(doc(dona, 'storeInvites', 'inv_direto'), {
        email: 'novo@x.com', storeId: 'org_matriz', storeName: 'Matriz', role: 'cashier', active: true, createdByUid: 'dona', ...stamps(),
      }));
      await assertFails(updateDoc(doc(as('intruso'), 'storeInvites', 'inv_gerente'), { active: false, updatedAt: serverTimestamp() }));
      await assertFails(updateDoc(doc(dona, 'users', 'caixa'), { role: 'manager', updatedAt: serverTimestamp() }));
      await assertFails(updateDoc(doc(dona, 'users', 'caixa'), { active: false, updatedAt: serverTimestamp() }));

      // Depois que o servidor aceita, a pessoa lê a loja do convite e nada da outra empresa.
      await testEnv.withSecurityRulesDisabled((context) => setDoc(doc(context.firestore(), 'users', 'gerente'), accepted));
      await assertSucceeds(getDoc(doc(gerente, 'stores', 'org_outra', 'orders', 'ord_1')));
      await readsNothingOf('gerente', 'org_matriz', 'org_1');

      // Ex-funcionário rebaixado para customer não lê os metadados privados da loja.
      await testEnv.withSecurityRulesDisabled((context) =>
        setDoc(doc(context.firestore(), 'users', 'ex_staff'), profile('ex_staff', 'customer', 'org_matriz')),
      );
      await assertFails(getDoc(doc(as('ex_staff'), 'stores', 'org_matriz')));

      // Convite já aceito (com acceptedByUid e acceptedAt) continua válido nas regras para manutenção do super_admin.
      const superDb = testEnv
        .authenticatedContext('super_1', { email: 'superadmin@campopet.example', email_verified: true, super_admin: true })
        .firestore();
      await testEnv.withSecurityRulesDisabled((context) =>
        setDoc(doc(context.firestore(), 'storeInvites', 'inv_aceito'), {
          email: 'gerente@x.com',
          storeId: 'org_outra',
          storeName: 'Outra',
          role: 'manager',
          active: false,
          acceptedByUid: 'gerente',
          acceptedAt: now,
          createdByUid: 'intruso',
          createdAt: now,
          updatedAt: now,
        }),
      );
      await assertSucceeds(updateDoc(doc(superDb, 'storeInvites', 'inv_aceito'), { active: false, updatedAt: serverTimestamp() }));
    });

    it('dona e gerente listam a equipe da própria loja; o caixa e outra empresa, não', async () => {
      const team = (uid: string) =>
        getDocs(query(collection(as(uid), 'users'), where('storeId', '==', 'org_matriz'), where('role', 'in', STAFF_ROLES)));
      for (const uid of ['dona', 'gerencia']) {
        await assertSucceeds(team(uid));
        assert.deepEqual((await team(uid)).docs.map((d) => d.id).sort(), ['caixa', 'dona', 'estoque', 'gerencia']);
      }
      await assertFails(team('caixa'));
      await assertFails(team('intruso'));
    });

    it('contrato e aceite só passam pelo servidor, e o valor do plano só chega ao dono', async () => {
      for (const uid of ['dona', 'gerencia', 'caixa', 'intruso']) {
        const db = as(uid);
        for (const name of ['contracts', 'contractAcceptances']) {
          await assertFails(getDoc(doc(db, name, 'ctr_1')));
          await assertFails(getDocs(query(collection(db, name), where('uid', '==', uid))));
          await assertFails(setDoc(doc(db, name, 'ctr_1'), { organizationId: 'org_1', uid }));
        }
        const plan = getDoc(doc(db, 'organizations', 'org_1', 'subscriptions', 'current'));
        await (uid === 'dona' ? assertSucceeds(plan) : assertFails(plan));
        // O cadastro da empresa traz o e-mail e o CNPJ do dono, e o uso faz parte do plano.
        const reads: Array<Promise<unknown>> = [
          getDoc(doc(db, 'organizations', 'org_1')),
          getDocs(collection(db, 'organizations', 'org_1', 'usageMeters')),
        ];
        for (const read of reads) await (uid === 'dona' ? assertSucceeds(read) : assertFails(read));
      }
    });

    it('a equipe marca a compra recorrente como atendida; o cliente muda só o próprio pedido, sem mexer no preço', async () => {
      const ref = ['stores', 'org_matriz', 'subscriptions', 'rec_1'] as const;
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const db = context.firestore();
        await setDoc(doc(db, 'users', 'cliente'), profile('cliente', 'customer', 'org_matriz'));
        await setDoc(doc(db, ...ref), {
          customerUid: 'cliente', customerName: 'Ana Prado', petName: 'Rex', variantId: 'v1', productName: 'Ração', variantLabel: '15 kg', quantity: 1, unitPriceBrl: 100, discountPercent: 5,
          frequencyDays: 30, status: 'ativa', paymentMethod: 'pix_automatico', nextDeliveryDate: '2027-01-10', isDemoShowcase: false, createdAt: now, updatedAt: now,
        });
      });
      const served = { nextDeliveryDate: '2027-02-09', updatedAt: serverTimestamp() };
      const active = (uid: string) => getDocs(query(collection(as(uid), 'stores', 'org_matriz', 'subscriptions'), where('status', '==', 'ativa')));
      assert.equal((await active('caixa')).size, 1);
      await assertSucceeds(updateDoc(doc(as('caixa'), ...ref), served));
      await assertSucceeds(updateDoc(doc(as('cliente'), ...ref), served));
      await assertFails(updateDoc(doc(as('cliente'), ...ref), { ...served, unitPriceBrl: 1 }));
      await assertFails(updateDoc(doc(as('intruso'), ...ref), served));
      await assertFails(active('intruso'));
    });

    it('CARGO: cada cargo lê só as coleções do trabalho dele', async () => {
      const everyone = ['dona', 'gerencia', 'caixa', 'estoque'];
      const sellers = ['dona', 'gerencia', 'caixa'];
      const receivers = ['dona', 'gerencia', 'estoque'];
      const managers = ['dona', 'gerencia'];
      const readers: Record<string, string[]> = {
        products: everyone, productVariants: everyone, batches: everyone, stockMovements: everyone, catalogCategories: everyone,
        orders: sellers, customers: sellers, registerSessions: sellers, fiscalDocuments: sellers, subscriptions: sellers,
        fiscalInbound: receivers, notifications: receivers,
        financialEntries: managers, controlledDispensing: managers, taxSetupVersions: managers,
        auditLogs: ['dona'],
      };
      for (const [name, allowed] of Object.entries(readers)) {
        for (const uid of [...everyone, 'intruso']) {
          const read = getDocs(collection(as(uid), 'stores', 'org_matriz', name));
          await (allowed.includes(uid) ? assertSucceeds(read) : assertFails(read)).catch((err) => {
            throw new Error(`${name} para ${uid}: ${String(err)}`);
          });
        }
      }
      for (const uid of everyone) {
        for (const path of [['subscriptions', 'current'], ['invoices', 'inv_1'], ['stockTransfers', 'tr_1']]) {
          const read = getDoc(doc(as(uid), 'organizations', 'org_1', path[0], path[1]));
          await (uid === 'dona' ? assertSucceeds(read) : assertFails(read));
        }
        for (const [customer, name] of [['c1', 'animals'], ['c1', 'ruralProperties']]) {
          const read = getDocs(collection(as(uid), 'stores', 'org_matriz', 'customers', customer, name));
          await (managers.includes(uid) ? assertSucceeds(read) : assertFails(read));
        }
      }
    });

    it('CARGO: o gerente vê os convites de caixa e estoquista da loja dele, e não os de gerente ou dono', async () => {
      const invite = (role: string) => ({
        email: `${role}@y.com`, storeId: 'org_matriz', storeName: 'M', role, active: true, createdByUid: 'dona', createdAt: now, updatedAt: now,
      });
      await testEnv.withSecurityRulesDisabled(async (context) => {
        for (const role of ['cashier', 'admin']) await setDoc(doc(context.firestore(), 'storeInvites', `inv_c_${role}`), invite(role));
      });
      const list = (uid: string, roles: string[]) =>
        getDocs(query(collection(as(uid), 'storeInvites'), where('storeId', '==', 'org_matriz'), where('role', 'in', roles)));
      await assertSucceeds(list('dona', ['admin', 'manager', 'cashier', 'stockist']));
      await assertSucceeds(list('gerencia', ['cashier', 'stockist']));
      await assertFails(list('gerencia', ['admin', 'cashier']));
      await assertSucceeds(getDoc(doc(as('gerencia'), 'storeInvites', 'inv_c_cashier')));
      for (const uid of ['gerencia', 'caixa', 'estoque']) await assertFails(getDoc(doc(as(uid), 'storeInvites', 'inv_c_admin')));
      for (const uid of ['caixa', 'estoque']) await assertFails(list(uid, ['cashier', 'stockist']));
    });

    it('só o administrador geral suspende a loja, com o motivo em até 500 letras', async () => {
      const suspend = (suspensionReason: string) => ({ status: 'suspended', suspensionReason, updatedAt: serverTimestamp() });
      const ref = ['stores', 'org_outra'] as const;
      const superDb = testEnv
        .authenticatedContext('super_1', { email: 'superadmin@campopet.example', email_verified: true, super_admin: true })
        .firestore();
      await assertFails(updateDoc(doc(as('intruso'), ...ref), suspend('Motivo escrito pela loja')));
      await assertFails(updateDoc(doc(superDb, ...ref), suspend('x'.repeat(501))));
      await assertSucceeds(updateDoc(doc(superDb, ...ref), suspend('Certificado de outra empresa. Corrija até 10/01.')));
      await assertSucceeds(updateDoc(doc(superDb, ...ref), { status: 'active', suspensionReason: '', updatedAt: serverTimestamp() }));
    });

    it('quem administra a matriz entra na filial da mesma empresa; gerente e caixa ficam só na loja deles', async () => {
      const dona = as('dona');
      await assertSucceeds(getDoc(doc(dona, 'stores', 'org_filial', 'orders', 'ord_1')));
      await assertSucceeds(getDoc(doc(dona, 'organizations', 'org_1', 'invoices', 'inv_1')));
      await assertSucceeds(getDocs(query(collection(dona, 'stores'), where('organizationId', '==', 'org_1'))));
      await assertSucceeds(getDoc(doc(as('gerencia'), 'stores', 'org_matriz', 'orders', 'ord_1')));
      await assertFails(getDoc(doc(as('gerencia'), 'stores', 'org_filial', 'orders', 'ord_1')));
      await assertFails(getDocs(query(collection(as('gerencia'), 'stores'), where('organizationId', '==', 'org_1'))));
      await assertFails(getDoc(doc(as('caixa'), 'stores', 'org_filial', 'orders', 'ord_1')));
      await readsNothingOf('caixa', 'org_filial', 'org_1');
    });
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
      ['fiscalEmissionLocks', 'lock_1'],
      ['serviceInvoices', 'nfse_1'],
      ['private_secrets', 'fiscalCertificate'],
      ['pushDevices', 'device_1'],
    ]) {
      await assertFails(getDoc(target(collection, id)));
      await assertFails(setDoc(target(collection, id), { status: 'active' }));
    }
    // Fila de notas, agenda da busca e chaves das notificações: fora do alcance de qualquer tela.
    for (const [collection, id] of [['fiscalJobs', 'store_a__ord_prep'], ['fiscalInboundSchedule', 'store_a'], ['platformPrivate', 'webPush']]) {
      await assertFails(getDoc(doc(adminA, collection, id)));
      await assertFails(setDoc(doc(adminA, collection, id), { storeId: 'store_a', nextAtMs: 0 }));
    }
    await assertFails(setDoc(target('fiscalInbound', 'dfe_1'), { manifestStatus: 'ciencia' }));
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

  it('IMPOSTOS: o navegador cria produto na tabela da loja, mas não muda imposto, ICMS-ST pago nem o registro das versões', async () => {
    const adminA = testEnv.authenticatedContext('admin_a', { email: 'admin@alpha.com', email_verified: true }).firestore();
    const target = (...path: string[]) => doc(adminA, 'stores', 'store_a', ...path);
    const product = {
      name: 'Ração Teste', sku: 'RAC-1', categoryId: 'cat_a', categoryName: 'Rações', subdivision: 'Cães', productType: 'Seca',
      brand: '', supplier: '', description: '', indication: '', imageUrl: '', restrictionType: 'livre', ncm: '23091000', cest: '',
      cfop: '', csosn: '', origin: '0', unit: 'UN', gtin: '', ibsCbsClass: '', active: true,
    };
    const stamp = { createdAt: serverTimestamp(), updatedAt: serverTimestamp() };
    // Como o servidor grava o produto que chegou em nota do fornecedor.
    const fromServer = { ...product, taxByTable: true, stPaid: true, stPaidFrom: 'nota 10', taxChoice: { ncm: '23091000', icms: 'normal' } };
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      const now = Timestamp.now();
      await setDoc(doc(db, 'stores', 'store_a', 'catalogCategories', 'cat_a'), { name: 'Rações' });
      await setDoc(doc(db, 'stores', 'store_a', 'products', 'prd_nota'), { ...fromServer, createdAt: now, updatedAt: now });
      await setDoc(doc(db, 'stores', 'store_a', 'taxSetupVersions', '1'), { version: 1 });
      await setDoc(doc(db, 'stores', 'store_a', 'supplierItems', 'link_1'), { variantId: 'v1' });
    });
    await assertSucceeds(setDoc(target('products', 'prd_tabela'), { ...product, taxByTable: true, ...stamp }));
    await assertSucceeds(setDoc(target('products', 'prd_digitado'), { ...product, csosn: '102', cfop: '5102', ...stamp }));
    await assertFails(setDoc(target('products', 'prd_falso'), { ...product, taxByTable: 'sim', ...stamp }));
    for (const field of ['taxChoice', 'stPaid', 'stPaidFrom'] as const) {
      await assertFails(setDoc(target('products', `prd_${field}`), { ...product, taxByTable: true, [field]: fromServer[field], ...stamp }));
    }
    // O resto do cadastro continua editável, com os campos do servidor intactos.
    const saved = target('products', 'prd_nota');
    await assertSucceeds(updateDoc(saved, { name: 'Ração Nova', ncm: '23099090', updatedAt: serverTimestamp() }));
    for (const change of [{ taxByTable: false }, { stPaid: false }, { stPaidFrom: 'eu' }, { taxChoice: { ncm: '23091000', icms: 'st_paga' } }]) {
      await assertFails(updateDoc(saved, { ...change, updatedAt: serverTimestamp() }));
    }

    await assertSucceeds(getDoc(target('taxSetupVersions', '1')));
    await assertFails(setDoc(target('taxSetupVersions', '1'), { version: 1, forged: true }));
    await assertFails(getDoc(target('supplierItems', 'link_1')));
    await assertFails(setDoc(target('supplierItems', 'link_1'), { variantId: 'v2' }));
    const cashierA = testEnv.authenticatedContext('cashier_a', { email: 'caixa@alpha.com', email_verified: true }).firestore();
    await assertFails(getDoc(doc(cashierA, 'stores', 'store_a', 'taxSetupVersions', '1')));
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

  it('CARGO: o dono ajusta o saldo; o gerente cadastra e muda preço sem mexer no saldo nem no custo; caixa e estoquista só consultam', async () => {
    const variant = {
      productId: 'p1', productName: 'Ração', label: 'Saco 15 kg', sku: 'R15', barcode: '', packWeightKg: 15, isBulk: false,
      bulkSourceVariantId: '', costPrice: 100, salePrice: 160, marginPercent: 60, stockQty: 10, reservedQty: 0, minStock: 1, active: true,
    };
    const lot = {
      variantId: 'v_cargo', productId: 'p1', productName: 'Ração', variantLabel: 'Saco', batchCode: 'L1', expiresAt: '2027-06-30',
      quantity: 10, initialQty: 10, costPrice: 100, supplierName: 'Fornecedor', nfeNumber: '1', manualEntry: true, excludeFromFiscal: true,
      status: 'ativo',
    };
    const roles = { stock_a: 'stockist', manager_a: 'manager' };
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      for (const [uid, role] of Object.entries(roles)) {
        await setDoc(doc(db, 'users', uid), { uid, email: `${uid}@alpha.com`, displayName: uid, role, storeId: 'store_a', active: true });
      }
      await setDoc(doc(db, 'stores', 'store_a', 'products', 'p1'), { name: 'Ração' });
      await setDoc(doc(db, 'stores', 'store_a', 'productVariants', 'v_cargo'), { ...variant, createdAt: Timestamp.now(), updatedAt: Timestamp.now() });
      await setDoc(doc(db, 'stores', 'store_a', 'batches', 'l_cargo'), { ...lot, createdAt: Timestamp.now(), updatedAt: Timestamp.now() });
    });
    const store = (uid: string) =>
      doc(testEnv.authenticatedContext(uid, { email: `${uid}@alpha.com`, email_verified: true }).firestore(), 'stores', 'store_a');
    const change = (uid: string, id: string, data: Record<string, unknown>) =>
      updateDoc(doc(store(uid), id), { ...data, updatedAt: serverTimestamp() });
    const create = (uid: string, id: string, data: Record<string, unknown>) =>
      setDoc(doc(store(uid), id), { ...data, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });

    await assertSucceeds(change('admin_a', 'productVariants/v_cargo', { stockQty: 20 }));
    await assertSucceeds(change('admin_a', 'batches/l_cargo', { quantity: 9 }));
    await assertSucceeds(change('manager_a', 'productVariants/v_cargo', { salePrice: 170, marginPercent: 41.18 }));
    await assertFails(change('manager_a', 'productVariants/v_cargo', { salePrice: 170, costPrice: 110 }));
    await assertSucceeds(change('admin_a', 'productVariants/v_cargo', { costPrice: 110 }));
    await assertFails(change('admin_a', 'productVariants/v_cargo', { costPrice: -1 }));
    await assertFails(change('manager_a', 'productVariants/v_cargo', { salePrice: 170, stockQty: 99 }));
    await assertSucceeds(create('manager_a', 'productVariants/v_novo', { ...variant, stockQty: 0, costPrice: 0 }));
    await assertFails(create('manager_a', 'productVariants/v_custo', { ...variant, stockQty: 0 }));
    await assertFails(create('manager_a', 'productVariants/v_saldo', { ...variant, costPrice: 0 }));
    await assertSucceeds(create('admin_a', 'productVariants/v_saldo', variant));
    for (const uid of ['manager_a', 'cashier_a', 'stock_a']) await assertFails(change(uid, 'batches/l_cargo', { quantity: 1 }));
    for (const uid of ['cashier_a', 'stock_a']) {
      await assertFails(change(uid, 'productVariants/v_cargo', { salePrice: 1 }));
      await assertFails(change(uid, 'productVariants/v_cargo', { stockQty: 1 }));
      await assertFails(create(uid, 'batches/l_novo', lot));
    }
  });

  it('RECEITA: o gerente registra a receita de uma venda já feita, o caixa não, e o livro não muda depois', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, 'stores', 'store_a', 'products', 'p_receita'), { name: 'Fenobarbital' });
      await setDoc(doc(db, 'stores', 'store_a', 'customers', 'c_receita'), { name: 'Ana Souza' });
    });
    const book = (uid: string) =>
      doc(testEnv.authenticatedContext(uid, { email: `${uid}@alpha.com`, email_verified: true }).firestore(), 'stores', 'store_a', 'controlledDispensing', 'ctrl_venda');
    const target = book('manager_a');
    const recipe = {
      productId: 'p_receita', productName: 'Fenobarbital', batchCode: 'L1', quantity: 1, restrictionType: 'controle_especial',
      sipeagroNumber: 'SIP-1', recipeNumber: 'R-1', continuousUse: false, recipeIssuedAt: '2026-12-20', recipeExpiresAt: '2027-01-19',
      professionalName: 'Dra. Lia', professionalRegistry: 'CRMV-SP 1', customerId: 'c_receita', customerName: 'Ana Souza',
      customerDocument: '52998224725', actorUid: 'manager_a', createdAt: serverTimestamp(),
    };
    await assertFails(setDoc(book('cashier_a'), { ...recipe, actorUid: 'cashier_a' }));
    await assertSucceeds(setDoc(target, recipe));
    await assertFails(updateDoc(target, { quantity: 2 }));
    await assertFails(deleteDoc(target));
  });

  it('TRILHA DA PLATAFORMA: só o administrador geral escreve em nome próprio e lê; ninguém muda nem apaga', async () => {
    const email = 'superadmin@campopet.example';
    const superDb = testEnv.authenticatedContext('super_1', { email, email_verified: true, super_admin: true }).firestore();
    const adminA = testEnv.authenticatedContext('admin_a', { email: 'admin@alpha.com', email_verified: true }).firestore();
    const entry = {
      action: 'store.status', entityType: 'store', entityId: 'store_a', summary: 'Loja suspensa',
      actorUid: 'super_1', actorEmail: email, createdAt: serverTimestamp(),
    };
    const target = (db: typeof superDb, id: string) => doc(db, 'platformAuditLogs', id);
    await assertSucceeds(setDoc(target(superDb, 'aud_1'), entry));
    await assertSucceeds(getDoc(target(superDb, 'aud_1')));
    await assertSucceeds(getDocs(collection(superDb, 'platformAuditLogs')));
    await assertFails(setDoc(target(superDb, 'aud_2'), { ...entry, actorUid: 'outro' }));
    await assertFails(setDoc(target(superDb, 'aud_2'), { ...entry, createdAt: Timestamp.fromMillis(0) }));
    await assertFails(setDoc(target(superDb, 'aud_2'), { ...entry, extra: 1 }));
    await assertFails(updateDoc(target(superDb, 'aud_1'), { summary: 'Nada aconteceu' }));
    await assertFails(deleteDoc(target(superDb, 'aud_1')));
    await assertFails(getDoc(target(adminA, 'aud_1')));
    await assertFails(setDoc(target(adminA, 'aud_3'), { ...entry, actorUid: 'admin_a', actorEmail: 'admin@alpha.com' }));
  });

  it('TRILHA DA PLATAFORMA: as mudanças do painel e o registro entram no mesmo lote, ou nenhum dos dois', async () => {
    const email = 'superadmin@campopet.example';
    const db = testEnv.authenticatedContext('super_1', { email, email_verified: true, super_admin: true }).firestore();
    const stamps = { createdAt: serverTimestamp(), updatedAt: serverTimestamp() };
    const store = {
      name: 'Loja da Trilha', cityUf: 'Franca/SP', status: 'active', plan: 'essential',
      ownerName: 'Ana', ownerEmail: 'ana@trilha.com', contactPhone: '16999990000', maxUsers: 5, createdByUid: 'super_1',
    };
    const invite = { email: 'ana@trilha.com', storeId: 'store_trilha', storeName: store.name, role: 'admin', active: true, createdByUid: 'super_1' };
    let count = 0;
    const save = (action: string, entityId: string, write: (batch: ReturnType<typeof writeBatch>) => void, actorUid = 'super_1') => {
      const batch = writeBatch(db);
      write(batch);
      batch.set(doc(db, 'platformAuditLogs', `aud_lote_${(count += 1)}`), {
        action, entityType: 'store', entityId, summary: 'Mudança pelo painel', actorUid, actorEmail: email, createdAt: serverTimestamp(),
      });
      return batch.commit();
    };
    const storeRef = doc(db, 'stores', 'store_trilha');
    const inviteRef = doc(db, 'storeInvites', 'inv_trilha');

    await assertSucceeds(save('store.create', 'store_trilha', (batch) => batch.set(storeRef, { ...store, ...stamps })));
    await assertSucceeds(save('invite.create', 'inv_trilha', (batch) => batch.set(inviteRef, { ...invite, ...stamps })));
    // Loja nova com o convite do dono: entra tudo de uma vez, para uma falha no meio não deixar a loja sem convite.
    const newStore = { ...store, name: 'Loja com Convite', ...stamps };
    const inviteTo = (storeId: string) => ({ ...invite, storeId, storeName: newStore.name, ...stamps });
    await assertSucceeds(save('store.create', 'store_convite', (batch) => {
      batch.set(doc(db, 'stores', 'store_convite'), newStore);
      batch.set(doc(db, 'storeInvites', 'inv_convite'), inviteTo('store_convite'));
      batch.set(doc(db, 'platformAuditLogs', 'aud_convite'), {
        action: 'invite.create', entityType: 'storeInvite', entityId: 'inv_convite', summary: 'Convite pelo painel', actorUid: 'super_1', actorEmail: email, createdAt: serverTimestamp(),
      });
    }));
    await assertFails(save('invite.create', 'inv_perdido', (batch) => batch.set(doc(db, 'storeInvites', 'inv_perdido'), inviteTo('store_que_nao_existe'))));
    await assertSucceeds(save('store.status', 'store_trilha', (batch) =>
      batch.update(storeRef, { status: 'suspended', suspensionReason: 'Sem pagamento', updatedAt: serverTimestamp() })));
    await assertSucceeds(save('invite.status', 'inv_trilha', (batch) => batch.update(inviteRef, { active: false, updatedAt: serverTimestamp() })));
    await assertFails(save('store.status', 'store_trilha', (batch) =>
      batch.update(storeRef, { status: 'active', updatedAt: serverTimestamp() }), 'outro'));
    assert.equal((await getDoc(storeRef)).data()?.status, 'suspended', 'sem o registro, a mudança também não entra');
  });

  it('SEGUNDO FATOR: quando é obrigatório, o administrador geral sem o código perde os poderes, e as lojas seguem iguais', async () => {
    const email = 'superadmin@campopet.example';
    const token = { email, email_verified: true, super_admin: true };
    const plain = testEnv.authenticatedContext('super_1', token).firestore();
    // O tipo da biblioteca de teste não conhece o campo que o Firebase manda para quem entrou com o código.
    const firebase = { sign_in_provider: 'google.com' as const, identities: {}, sign_in_second_factor: 'totp' };
    const coded = testEnv.authenticatedContext('super_1', { ...token, firebase }).firestore();
    const adminA = testEnv.authenticatedContext('admin_a', { email: 'admin@alpha.com', email_verified: true }).firestore();
    const setRequired = (isSecondFactorRequired: boolean) =>
      testEnv.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), 'platformSettings', 'security'), { isSecondFactorRequired }));
    const canListInvites = (db: typeof plain) => getDocs(collection(db, 'storeInvites'));

    await setRequired(false);
    await assertSucceeds(canListInvites(plain));
    await setRequired(true);
    try {
      await assertFails(canListInvites(plain));
      await assertFails(getDocs(collection(plain, 'platformAuditLogs')));
      await assertSucceeds(canListInvites(coded));
      await assertSucceeds(getDoc(doc(adminA, 'stores', 'store_a')));
      await assertFails(setDoc(doc(coded, 'platformSettings', 'security'), { isSecondFactorRequired: false }));
    } finally {
      await setRequired(false);
    }
  });

  it('ACESSO TIRADO: o administrador geral desativado perde os poderes, mesmo com o token antigo', async () => {
    const email = 'exadmin@campopet.example';
    const db = testEnv.authenticatedContext('ex_super', { email, email_verified: true, super_admin: true }).firestore();
    const profile = { uid: 'ex_super', email, displayName: 'Ex Admin', storeId: '', inviteId: '', createdAt: Timestamp.now(), updatedAt: Timestamp.now() };
    const setProfile = (changes: { role: string; active: boolean }) =>
      testEnv.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), 'users', 'ex_super'), { ...profile, ...changes }));

    await setProfile({ role: 'super_admin', active: true });
    await assertSucceeds(getDocs(collection(db, 'storeInvites')));

    await setProfile({ role: 'customer', active: false });
    await assertFails(getDocs(collection(db, 'storeInvites')));
    await assertFails(getDocs(collection(db, 'users')));
    await assertFails(updateDoc(doc(db, 'users', 'ex_super'), { role: 'super_admin', active: true, updatedAt: serverTimestamp() }));

    // Quem recebeu a permissão agora, com o cadastro ativo, ainda é promovido na primeira entrada.
    await setProfile({ role: 'customer', active: true });
    await assertSucceeds(updateDoc(doc(db, 'users', 'ex_super'), { role: 'super_admin', active: true, updatedAt: serverTimestamp() }));
  });

  it('AUDITORIA 2027: subscriptions, platformLeads, productVariants (manager) e customers financeiros', async () => {
    const now = new Date();
    const asUser = (uid: string, claims: Record<string, unknown> = {}) =>
      testEnv.authenticatedContext(uid, { email: `${uid}@x.com`, email_verified: true, ...claims }).firestore();
    const baseVariant = (overrides: Record<string, unknown> = {}) => ({
      productId: 'p_aud', productName: 'Ração Auditoria', label: '15 kg', sku: 'AUD-15', barcode: '',
      packWeightKg: 15, isBulk: false, bulkSourceVariantId: '', costPrice: 0, salePrice: 100, marginPercent: 0,
      stockQty: 0, minStock: 1, reservedQty: 0, active: true, createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
      ...overrides,
    });
    const baseCustomer = (overrides: Record<string, unknown> = {}) => ({
      name: 'Cliente Teste', personType: 'PF', document: '', stateRegistration: '', whatsapp: '11999990000', email: '',
      cep: '', street: '', number: '', complement: '', neighborhood: '', city: '', state: '', ruralReference: '',
      marketingConsent: false, consentDate: '', consentOrigin: '', totalSpent: 0, orderCount: 0, avgTicket: 0,
      lastPurchaseAt: '', creditLimit: 0, creditBalance: 0, notes: '', anonymized: false,
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(), ...overrides,
    });
    const baseSub = (overrides: Record<string, unknown> = {}) => ({
      customerUid: 'cliente', customerName: 'Ana Prado', petName: 'Rex', variantId: 'v_aud_1', productName: 'Ração',
      variantLabel: '15 kg', quantity: 1, unitPriceBrl: 100, discountPercent: 5, frequencyDays: 30, status: 'ativa',
      paymentMethod: 'pix_automatico', nextDeliveryDate: '2027-02-10', isDemoShowcase: false,
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(), ...overrides,
    });

    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, 'stores', 'org_matriz', 'products', 'p_aud'), { name: 'Ração Auditoria', active: true });
      await setDoc(doc(db, 'stores', 'org_matriz', 'productVariants', 'v_aud_1'), { ...baseVariant(), createdAt: now, updatedAt: now });
      await setDoc(doc(db, 'stores', 'org_matriz', 'productVariants', 'v_aud_2'), { ...baseVariant({ sku: 'AUD-20', salePrice: 200 }), createdAt: now, updatedAt: now });
      await setDoc(doc(db, 'platformLeads', 'lead_aud_1'), { name: 'Lead Teste', status: 'novo', createdAt: now, updatedAt: now });
    });

    const caixa = asUser('caixa');
    const gerencia = asUser('gerencia');
    const cliente = asUser('cliente');
    const intruso = asUser('intruso');
    const superDb = asUser('super_1', { super_admin: true });

    // platformLeads: super_admin lista, usuário comum não.
    await assertSucceeds(getDocs(collection(superDb, 'platformLeads')));
    await assertFails(getDocs(collection(intruso, 'platformLeads')));

    // productVariants: gerente não cria com manualEntry ou excludeFromFiscal ativos.
    await assertFails(setDoc(doc(gerencia, 'stores', 'org_matriz', 'productVariants', 'v_mgr_bad1'), baseVariant({ sku: 'M1', manualEntry: true })));
    await assertFails(setDoc(doc(gerencia, 'stores', 'org_matriz', 'productVariants', 'v_mgr_bad2'), baseVariant({ sku: 'M2', excludeFromFiscal: true })));
    await assertSucceeds(setDoc(doc(gerencia, 'stores', 'org_matriz', 'productVariants', 'v_mgr_ok'), baseVariant({ sku: 'M3' })));

    // customers: gerente não cria com saldo financeiro > 0 nem altera creditBalance no update.
    await assertFails(setDoc(doc(gerencia, 'stores', 'org_matriz', 'customers', 'c_bad'), baseCustomer({ creditBalance: 50 })));
    await assertSucceeds(setDoc(doc(gerencia, 'stores', 'org_matriz', 'customers', 'c_ok'), baseCustomer()));
    await assertFails(updateDoc(doc(gerencia, 'stores', 'org_matriz', 'customers', 'c_ok'), { creditBalance: 99, updatedAt: serverTimestamp() }));

    // subscriptions: caixa não cria com desconto > 5% ou preço diferente da variante, nem troca variantId/preço no update; cancelada não reativa.
    await assertFails(setDoc(doc(caixa, 'stores', 'org_matriz', 'subscriptions', 's_bad_disc'), baseSub({ discountPercent: 10 })));
    await assertFails(setDoc(doc(caixa, 'stores', 'org_matriz', 'subscriptions', 's_bad_price'), baseSub({ unitPriceBrl: 1 })));
    await assertSucceeds(setDoc(doc(caixa, 'stores', 'org_matriz', 'subscriptions', 's_ok'), baseSub()));
    await assertFails(updateDoc(doc(caixa, 'stores', 'org_matriz', 'subscriptions', 's_ok'), { unitPriceBrl: 50, updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(caixa, 'stores', 'org_matriz', 'subscriptions', 's_ok'), { discountPercent: 20, updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(caixa, 'stores', 'org_matriz', 'subscriptions', 's_ok'), { variantId: 'v_aud_2', updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(caixa, 'stores', 'org_matriz', 'subscriptions', 's_ok'), { quantity: 5, updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(doc(cliente, 'stores', 'org_matriz', 'subscriptions', 's_ok'), { nextDeliveryDate: '2027-02-20', updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(doc(cliente, 'stores', 'org_matriz', 'subscriptions', 's_ok'), { status: 'cancelada', updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(gerencia, 'stores', 'org_matriz', 'subscriptions', 's_ok'), { status: 'ativa', updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(gerencia, 'stores', 'org_matriz', 'subscriptions', 's_ok'), { unitPriceBrl: 90, updatedAt: serverTimestamp() }));

    // stores: super_admin não muta organizationId nem grava cnpj em loja.
    await assertFails(updateDoc(doc(superDb, 'stores', 'org_matriz'), { organizationId: 'org_2', updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(superDb, 'stores', 'org_matriz'), { cnpj: '11.222.333/0001-81', updatedAt: serverTimestamp() }));
  });

  describe('LOJA MODELO: as telas de abrir e restaurar a demonstração, com os dados que elas gravam de verdade', () => {
    const host = process.env.FIRESTORE_EMULATOR_HOST?.split(':')[0] || '127.0.0.1';
    const port = Number(process.env.FIRESTORE_EMULATOR_HOST?.split(':')[1] || 8080);
    const demoPath = `stores/${DEMO_STORE_ID}`;
    let demoEnv: RulesTestEnvironment;
    let admin: App;
    let adminDb: AdminFirestore;
    let appDb: Firestore;
    let openDemo: (forceReset?: boolean) => Promise<void>;

    before(async () => {
      demoEnv = await initializeTestEnvironment({
        projectId: firebaseConfig.projectId,
        firestore: { rules: fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8'), host, port },
      });
      // Sem isto, o acesso do servidor procuraria o banco de verdade.
      process.env.FIRESTORE_EMULATOR_HOST ??= `${host}:${port}`;
      admin = initializeApp({ projectId: firebaseConfig.projectId }, 'loja-modelo');
      adminDb = getAdminFirestore(admin, firebaseConfig.firestoreDatabaseId);
      await adminDb.recursiveDelete(adminDb.doc(demoPath));

      // O sistema só abre o próprio aplicativo quando não há nenhum, e este teste já abriu outros.
      initializeAppOfSystem(firebaseConfig);
      // O banco do próprio sistema, ligado ao simulador antes de qualquer leitura.
      ({ db: appDb } = await import('../src/lib/firebase.ts'));
      connectFirestoreEmulator(appDb, host, port, {
        mockUserToken: { sub: 'super_1', email: 'superadmin@campopet.example', email_verified: true, super_admin: true },
      });
      const { ensureAndSeedDemoStore } = await import('../src/lib/seedData.ts');
      openDemo = (forceReset = false) => ensureAndSeedDemoStore('super_1', 'superadmin@campopet.example', 'Admin Geral', forceReset);
    });

    after(async () => {
      if (appDb) await terminate(appDb);
      if (admin) await deleteApp(admin);
      if (demoEnv) await demoEnv.cleanup();
    });

    it('banco novo: cria a loja modelo; outra loja não nasce com dados fiscais', async () => {
      await openDemo();
      const demo = (await adminDb.doc(demoPath).get()).data()!;
      assert.equal(demo.cnpj, '12.345.678/0001-90');
      assert.equal(demo.isDemo, true);
      assert.equal((await adminDb.collection(`${demoPath}/customers`).get()).size, 3);

      const stamps = { createdByUid: 'super_1', createdAt: serverTimestamp(), updatedAt: serverTimestamp() };
      await assertFails(setDoc(doc(appDb, 'stores', 'loja_comum'), { ...demo, ...stamps, isDemo: false }));
      await assertFails(setDoc(doc(appDb, 'stores', 'loja_comum'), { ...demo, ...stamps }));

      // Nem a loja modelo nasce como loja comum, ou com certificado.
      await adminDb.doc(demoPath).delete();
      const demoDoc = doc(appDb, 'stores', DEMO_STORE_ID);
      await assertFails(setDoc(demoDoc, { ...demo, ...stamps, isDemo: false }));
      await assertFails(setDoc(demoDoc, { ...demo, ...stamps, hasA1Certificate: true }));
      await assertFails(setDoc(demoDoc, { ...demo, ...stamps, a1CertSubject: 'Empresa' }));
      await assertSucceeds(setDoc(demoDoc, { ...demo, ...stamps }));
    });

    it('conserta a loja modelo antiga, sem a marca de demonstração ou sem a empresa', async () => {
      const demoDoc = adminDb.doc(demoPath);
      const original = (await demoDoc.get()).data()!;
      const without = (...keys: string[]) => Object.fromEntries(Object.entries(original).filter(([key]) => !keys.includes(key)));
      const olds = [
        without('isDemo', 'organizationId'),
        without('isDemo'),
        without('organizationId'),
        { ...original, isDemo: false },
        { ...original, organizationId: '' },
      ];
      for (const old of olds) {
        await demoDoc.set(old);
        await openDemo();
        const fixed = (await demoDoc.get()).data()!;
        assert.equal(fixed.isDemo, true);
        assert.equal(fixed.organizationId, 'org_demo_campopet');
      }

      // Fora do conserto, a marca e a empresa continuam travadas.
      const change = (storeId: string, data: Record<string, unknown>) =>
        updateDoc(doc(appDb, 'stores', storeId), { ...data, updatedAt: serverTimestamp() });
      await assertFails(change(DEMO_STORE_ID, { isDemo: false }));
      await assertFails(change(DEMO_STORE_ID, { isDemo: deleteField() }));
      await assertFails(change(DEMO_STORE_ID, { organizationId: 'org_alheia' }));
      await assertFails(change(DEMO_STORE_ID, { organizationId: deleteField() }));
      await assertFails(change(DEMO_STORE_ID, { cnpj: '' }));
      await demoDoc.set(without('organizationId'));
      await assertFails(change(DEMO_STORE_ID, { organizationId: 'org_alheia' }));
      await demoDoc.set(original);

      // E uma loja comum não vira demonstração.
      await adminDb.doc('stores/loja_comum').set(without('isDemo', 'organizationId'));
      await assertFails(change('loja_comum', { isDemo: true }));
      await assertFails(change('loja_comum', { organizationId: 'org_demo_campopet' }));
    });

    it('restaura os dados depois de vendas e fiado, sem parar no meio', async () => {
      const customer = adminDb.doc(`${demoPath}/customers/cust_joao_fazenda`);
      const logs = adminDb.collection(`${demoPath}/auditLogs`).where('action', '==', 'SEED_DEMO');
      const fresh = (await customer.get()).data()!;
      const logsBefore = (await logs.get()).size;
      await customer.update({ totalSpent: 5000, orderCount: 12, avgTicket: 416.67, creditBalance: 660 });
      await openDemo(true);
      const restored = (await customer.get()).data()!;
      for (const key of ['totalSpent', 'orderCount', 'avgTicket', 'creditBalance']) assert.equal(restored[key], fresh[key], key);
      // O registro é o último passo da restauração.
      assert.equal((await logs.get()).size, logsBefore + 1);
    });
  });

  it('CAMPO ANTIGO: a loja que ainda guarda notaasCompanyId pode ser editada, mas ninguém cria nem muda o campo', async () => {
    const superDb = testEnv
      .authenticatedContext('super_1', { email: 'superadmin@campopet.example', email_verified: true, super_admin: true })
      .firestore();
    const base = {
      name: 'Loja Antiga', cityUf: 'Franca / SP', status: 'active', plan: 'starter', ownerName: 'Bruno', ownerEmail: 'bruno@antiga.com',
      contactPhone: '', maxUsers: 5, createdByUid: 'super_1',
    };
    const now = new Date();
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'stores', 'antiga'), { ...base, notaasCompanyId: 'emp_1', createdAt: now, updatedAt: now });
      await setDoc(doc(ctx.firestore(), 'stores', 'limpa'), { ...base, createdAt: now, updatedAt: now });
    });
    const change = (id: string, data: Record<string, unknown>) =>
      updateDoc(doc(superDb, 'stores', id), { ...data, updatedAt: serverTimestamp() });

    await assertSucceeds(change('antiga', { name: 'Loja Antiga Nova' }));
    await assertSucceeds(change('antiga', { status: 'suspended', suspensionReason: 'Motivo e prazo para corrigir.' }));
    await assertSucceeds(change('antiga', { status: 'active', suspensionReason: '' }));
    for (const value of ['emp_2', '', null]) {
      await assertFails(change('antiga', { notaasCompanyId: value }));
      await assertFails(change('limpa', { notaasCompanyId: value }));
    }
    await assertSucceeds(change('antiga', { notaasCompanyId: deleteField() }));
    await assertFails(change('antiga', { notaasCompanyId: 'emp_1' }));

    const created = { ...base, createdAt: serverTimestamp(), updatedAt: serverTimestamp() };
    await assertFails(setDoc(doc(superDb, 'stores', 'nova_com_campo'), { ...created, notaasCompanyId: 'emp_1' }));
    await assertSucceeds(setDoc(doc(superDb, 'stores', 'nova_sem_campo'), created));
  });
});
