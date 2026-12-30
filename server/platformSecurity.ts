/** Código do aplicativo autenticador para o administrador geral. A mesma chave vale aqui e em firestore.rules. */
import type { DecodedIdToken } from 'firebase-admin/auth';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './firebaseAdmin.ts';

const settingsRef = () => adminDb.doc('platformSettings/security');

export const hasSecondFactor = (token: DecodedIdToken): boolean => Boolean(token.firebase?.sign_in_second_factor);

/** Lê do banco toda vez: guardada na memória, a resposta antiga deixaria outro servidor aceitar quem entrou sem o código. */
export async function isSecondFactorRequired(): Promise<boolean> {
  return (await settingsRef().get()).data()?.isSecondFactorRequired === true;
}

/** Barra o administrador geral que entrou sem o código, quando ele é obrigatório. */
export async function assertSecondFactor(token: DecodedIdToken): Promise<void> {
  if (hasSecondFactor(token) || !(await isSecondFactorRequired())) return;
  throw Object.assign(new Error('Entre de novo com o código do aplicativo autenticador. Ligue o código na aba Segurança.'), {
    statusCode: 403,
    code: 'SECOND_FACTOR_REQUIRED',
  });
}

export async function saveSecondFactorRequired(isRequired: boolean, uid: string): Promise<void> {
  await settingsRef().set(
    { isSecondFactorRequired: isRequired, updatedByUid: uid, updatedAt: FieldValue.serverTimestamp() },
    { merge: true },
  );
}
