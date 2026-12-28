/** Cria a empresa e a loja de quem contratou pelo site, na mesma transação que confirma o pagamento. */
import { FieldValue } from 'firebase-admin/firestore';
import { worksInAStore } from '../src/lib/contracting.ts';
import { computeEffectiveQuotas } from '../src/lib/entitlements.ts';
import { formatCnpj, normalizeCnpj } from '../src/lib/fiscalIdentifiers.ts';
import type { OrganizationSubscription, ServiceContract, UserProfile } from '../src/types/domain.ts';
import { issueRecord, issueRef } from './billingIssues.ts';
import { adminDb } from './firebaseAdmin.ts';
import { writeCategories } from './storeCategories.ts';

export interface PendingStore {
  contract: ServiceContract;
  /** A conta de quem contratou passou a trabalhar em outra loja enquanto o pagamento era confirmado. */
  worksElsewhere: boolean;
  hasProfile: boolean;
  cnpjInUse: boolean;
}

/** Lojas com o CNPJ, gravado com ou sem pontuação. */
export function storesWithCnpj(cnpj: string): FirebaseFirestore.Query {
  const clean = normalizeCnpj(cnpj);
  return adminDb.collection('stores').where('cnpj', 'in', [clean, formatCnpj(clean)]).limit(2);
}

/** Dados de uma contratação que ainda não virou loja; nulo quando o contrato é de uma loja que já existe. */
export async function readPendingStore(
  tx: FirebaseFirestore.Transaction,
  contractId: string,
): Promise<PendingStore | null> {
  const contract = (await tx.get(adminDb.doc(`contracts/${contractId}`))).data() as ServiceContract | undefined;
  if (contract?.kind !== 'new_store') return null;
  const [store, profile, sameCnpj] = await Promise.all([
    tx.get(adminDb.doc(`stores/${contract.storeId}`)),
    tx.get(adminDb.doc(`users/${contract.uid}`)),
    tx.get(storesWithCnpj(contract.company.cnpj)),
  ]);
  if (store.exists) return null;
  return {
    contract,
    worksElsewhere: worksInAStore(profile.data() as Partial<UserProfile> | undefined),
    hasProfile: profile.exists,
    cnpjInUse: !sameCnpj.empty,
  };
}

export function writeNewStore(
  tx: FirebaseFirestore.Transaction,
  { contract, worksElsewhere, hasProfile }: PendingStore,
  subscription: OrganizationSubscription,
): void {
  const { company, uid, organizationId, storeId } = contract;
  const stamps = { createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() };
  const quotas = computeEffectiveQuotas(subscription);
  tx.set(adminDb.doc(`organizations/${organizationId}`), {
    id: organizationId,
    name: company.legalName,
    slug: storeId,
    ownerUid: uid,
    ownerName: company.ownerName,
    ownerEmail: company.ownerEmail,
    primaryCnpj: formatCnpj(company.cnpj),
    pricingMode: 'centralized',
    ...stamps,
  });
  tx.set(adminDb.doc(`stores/${storeId}`), {
    organizationId,
    name: company.storeName,
    cityUf: company.cityUf,
    status: 'active',
    plan: subscription.planId,
    ownerName: company.ownerName,
    ownerEmail: company.ownerEmail,
    contactPhone: company.contactPhone,
    maxUsers: quotas.maxUsers === -1 ? 500 : quotas.maxUsers,
    cnpj: formatCnpj(company.cnpj),
    isDemo: false,
    createdByUid: uid,
    ...stamps,
  });
  tx.set(adminDb.doc(`stores/${storeId}/settings/fiscal`), { uf: company.uf, cityCode: company.cityCode });
  writeCategories(adminDb, tx, storeId);

  if (worksElsewhere) {
    // O convite fica esperando a pessoa ser desligada da outra loja.
    tx.set(
      issueRef('signup_review', contract.id),
      issueRecord({
        kind: 'signup_review',
        organizationId,
        invoiceId: contract.invoiceId,
        detail: `A conta que contratou a loja ${company.storeName} trabalha em outra loja. O convite de administrador está esperando.`,
      }),
    );
    tx.set(adminDb.doc(`storeInvites/inv_${storeId}`), {
      email: company.ownerEmail,
      storeId,
      storeName: company.storeName,
      role: 'admin',
      active: true,
      createdByUid: uid,
      ...stamps,
    });
    return;
  }
  tx.set(
    adminDb.doc(`users/${uid}`),
    {
      uid,
      email: company.ownerEmail,
      displayName: company.ownerName,
      role: 'admin',
      storeId,
      inviteId: '',
      active: true,
      updatedAt: FieldValue.serverTimestamp(),
      ...(hasProfile ? {} : { createdAt: FieldValue.serverTimestamp() }),
    },
    { merge: true },
  );
}
