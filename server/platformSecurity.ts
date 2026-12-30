/** Código do aplicativo autenticador para o administrador geral. A mesma chave vale aqui e em firestore.rules. */
import type { DecodedIdToken } from 'firebase-admin/auth';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './firebaseAdmin.ts';

const settingsRef = () => adminDb.doc('platformSettings/security');
const CACHE_MS = 30_000;
let cached: { value: boolean; until: number } | null = null;

export const hasSecondFactor = (token: DecodedIdToken): boolean => Boolean(token.firebase?.sign_in_second_factor);

export async function isSecondFactorRequired(): Promise<boolean> {
  if (cached && cached.until > Date.now()) return cached.value;
  const value = (await settingsRef().get()).data()?.isSecondFactorRequired === true;
  cached = { value, until: Date.now() + CACHE_MS };
  return value;
}

export async function saveSecondFactorRequired(isRequired: boolean, uid: string): Promise<void> {
  await settingsRef().set(
    { isSecondFactorRequired: isRequired, updatedByUid: uid, updatedAt: FieldValue.serverTimestamp() },
    { merge: true },
  );
  cached = { value: isRequired, until: Date.now() + CACHE_MS };
}

export function forgetPlatformSecurity(): void {
  cached = null;
}
