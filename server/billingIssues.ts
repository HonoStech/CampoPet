/** O que na cobrança só a equipe do CampoPet resolve: devolver um valor, responder a uma contestação, achar o dono de um pagamento. */
import { FieldValue } from 'firebase-admin/firestore';
import type { BillingIssue } from '../src/types/domain.ts';
import { adminDb } from './firebaseAdmin.ts';

export type NewBillingIssue = Omit<BillingIssue, 'id' | 'createdAt' | 'resolvedAt'>;

/** Uma pendência por assunto: o aviso repetido do Mercado Pago não cria outra. */
export function issueRef(kind: BillingIssue['kind'], subject: string): FirebaseFirestore.DocumentReference {
  return adminDb.doc(`billingIssues/${`${kind}_${subject}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120)}`);
}

export function issueRecord(issue: NewBillingIssue): Record<string, unknown> {
  return {
    ...Object.fromEntries(Object.entries(issue).filter(([, value]) => value !== undefined)),
    createdAt: new Date().toISOString(),
    isOpen: true,
  };
}

export async function openIssue(issue: NewBillingIssue): Promise<void> {
  const ref = issueRef(issue.kind, issue.chargeId || issue.invoiceId || 'geral');
  // Dois avisos do mesmo assunto, ao mesmo tempo: o segundo não reabre o que alguém já resolveu.
  await adminDb.runTransaction(async (tx) => {
    if (!(await tx.get(ref)).exists) tx.set(ref, issueRecord(issue));
  });
}

export async function readOpenIssue(id: string): Promise<BillingIssue | null> {
  const saved = (await adminDb.doc(`billingIssues/${id}`).get()).data() as (BillingIssue & { isOpen?: boolean }) | undefined;
  return saved?.isOpen ? { ...saved, id } : null;
}

export async function closeIssue(id: string): Promise<void> {
  if (!(await readOpenIssue(id))) return;
  await adminDb.doc(`billingIssues/${id}`).update({ isOpen: false, resolvedAt: new Date().toISOString(), updatedAt: FieldValue.serverTimestamp() });
}

export async function listOpenIssues(): Promise<BillingIssue[]> {
  const found = await adminDb.collection('billingIssues').where('isOpen', '==', true).limit(100).get();
  return found.docs
    .map((doc) => ({ ...(doc.data() as Omit<BillingIssue, 'id'>), id: doc.id }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
