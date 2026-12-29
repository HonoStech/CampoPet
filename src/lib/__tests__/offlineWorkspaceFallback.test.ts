import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyError } from '../errorHandling.ts';
import type { PdvSalePayload } from '../../types/domain.ts';
import {
  clearOfflineSnapshots,
  enqueueOfflineTransaction,
  getOfflineStoreSnapshot,
  listOfflineOutbox,
  saveOfflineStoreSnapshot,
  type OfflineStoreSnapshot,
} from '../offlineDb.ts';
import {
  formatOfflineSnapshotTimestamp,
  resolveOfflineWorkspaceFallback,
} from '../offlineWorkspaceFallback.ts';

test('M3: resolveOfflineWorkspaceFallback lê snapshot salvo da mesma loja quando Firestore falha', async () => {
  const storeId = 'store_offline_m3_a';
  const savedIso = '2026-12-20T14:35:00.000Z';
  const snapshot: OfflineStoreSnapshot = {
    storeId,
    products: [
      {
        id: 'prod_1',
        name: 'Ração Premium 15kg',
        sku: 'RAC-15',
        categoryId: 'cat_1',
        categoryName: 'Rações',
        subdivision: 'Cães',
        productType: 'Seca',
        brand: 'CampoPet',
        supplier: 'Fornecedor A',
        description: 'Ração seca',
        indication: 'Adultos',
        imageUrl: '',
        restrictionType: 'livre',
        ncm: '23091000',
        cest: '',
        cfop: '5102',
        csosn: '102',
        origin: '0',
        unit: 'UN',
        gtin: '',
        ibsCbsClass: '',
        active: true,
      },
    ],
    variants: [],
    batches: [],
    customers: [],
    updatedAtIso: savedIso,
  };

  await saveOfflineStoreSnapshot(snapshot);

  // Simula o caminho de falha no Firestore chamando o fallback offline
  let firestoreFailed = false;
  let fallbackResult = null;
  try {
    throw new Error('FirebaseError: Failed to get document because the client is offline.');
  } catch {
    firestoreFailed = true;
    fallbackResult = await resolveOfflineWorkspaceFallback(storeId);
  }

  assert.equal(firestoreFailed, true);
  assert.ok(fallbackResult, 'Deve retornar snapshot salvo da mesma loja');
  assert.equal(fallbackResult.snapshot.storeId, storeId);
  assert.equal(fallbackResult.snapshot.products.length, 1);
  assert.equal(fallbackResult.snapshot.products[0]?.name, 'Ração Premium 15kg');
  assert.equal(fallbackResult.updatedAtIso, savedIso);
  assert.ok(
    fallbackResult.formattedUpdatedAt.length > 0 &&
      fallbackResult.formattedUpdatedAt !== 'data indisponível',
  );
});

test('M3: resolveOfflineWorkspaceFallback nunca vaza snapshot de outra loja', async () => {
  const foreignSnapshot: OfflineStoreSnapshot = {
    storeId: 'store_other',
    products: [],
    variants: [],
    batches: [],
    customers: [],
    updatedAtIso: '2026-12-20T14:35:00.000Z',
  };

  const result = await resolveOfflineWorkspaceFallback(
    'store_expected',
    async () => foreignSnapshot,
  );
  assert.equal(result, null);
});

test('M3: resolveOfflineWorkspaceFallback retorna null quando leitor falha ou storeId vazio', async () => {
  assert.equal(await resolveOfflineWorkspaceFallback(''), null);
  const res = await resolveOfflineWorkspaceFallback('store_err', async () => {
    throw new Error('IDB blocked');
  });
  assert.equal(res, null);
  assert.equal(formatOfflineSnapshotTimestamp('invalid-date'), 'data indisponível');
});

test('M2: classifyError traduz TypeError Failed to fetch para mensagem em português', () => {
  const classified = classifyError(new TypeError('Failed to fetch'));
  assert.equal(classified.category, 'network');
  assert.ok(!classified.userMessage.includes('Failed to fetch'));
  assert.ok(classified.userMessage.toLowerCase().includes('conexão'));
});

test('PDV-32: sair da conta apaga clientes e produtos do computador e guarda a venda ainda não enviada', async () => {
  const storeId = 'store_saida';
  await saveOfflineStoreSnapshot({ storeId, products: [], variants: [], batches: [], customers: [], updatedAtIso: '2026-12-29T12:00:00.000Z' });
  await enqueueOfflineTransaction({
    clientTransactionId: 'venda_guardada', storeId, payload: {} as PdvSalePayload, totalBrl: 10, itemsCount: 1,
    contingencyFiscalModel: 'none', status: 'pending', createdAtIso: '2026-12-29T12:00:00.000Z',
  });
  await clearOfflineSnapshots();
  assert.equal(await getOfflineStoreSnapshot(storeId), null);
  assert.equal((await listOfflineOutbox(storeId)).length, 1);
});
