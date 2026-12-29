import { doc, serverTimestamp, updateDoc } from 'firebase/firestore';
import type { RecurringSubscription } from '../types/domain.ts';
import { db } from './firebase.ts';

/** Fora da vitrine para o link da loja não baixar o banco: só a compra recorrente grava direto nele. */
export const saveSubscription = (
  storeId: string,
  subscriptionId: string,
  changes: Pick<RecurringSubscription, 'status' | 'frequencyDays' | 'nextDeliveryDate'>,
): Promise<void> => updateDoc(doc(db, 'stores', storeId, 'subscriptions', subscriptionId), { ...changes, updatedAt: serverTimestamp() });
