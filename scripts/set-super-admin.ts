/**
 * Dá ou tira o acesso de administrador geral de uma conta.
 *
 * Uso:
 *   npx tsx scripts/set-super-admin.ts <UID> [--revoke]
 *
 * O acesso vem de dois lugares: a permissão no token (`super_admin`) e o cadastro `users/{uid}`.
 * O script muda os dois. Ao tirar, também encerra as sessões da conta.
 *
 * Requisitos:
 *   - GOOGLE_APPLICATION_CREDENTIALS apontando para a service account (ou ADC).
 *   - Nunca commitar credenciais no repositório.
 */
import { pathToFileURL } from 'node:url';
import type { Auth } from 'firebase-admin/auth';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';

type AuthAdmin = Pick<Auth, 'getUser' | 'setCustomUserClaims' | 'revokeRefreshTokens'>;

export async function grantSuperAdmin(auth: AuthAdmin, db: Firestore, uid: string): Promise<void> {
  const { customClaims } = await auth.getUser(uid);
  await auth.setCustomUserClaims(uid, { ...customClaims, super_admin: true, role: 'super_admin' });
  // Sem cadastro ainda, o sistema cria um na primeira entrada.
  const profile = db.doc(`users/${uid}`);
  if ((await profile.get()).exists) {
    await profile.update({ role: 'super_admin', storeId: '', inviteId: '', active: true, updatedAt: FieldValue.serverTimestamp() });
  }
}

/** Devolve `false`, sem mudar nada, quando a conta não é de administrador geral. */
export async function revokeSuperAdmin(auth: AuthAdmin, db: Firestore, uid: string): Promise<boolean> {
  const { customClaims = {} } = await auth.getUser(uid);
  const profile = db.doc(`users/${uid}`);
  const hasAdminProfile = (await profile.get()).data()?.role === 'super_admin';
  const hasAdminClaim = customClaims.super_admin === true || customClaims.role === 'super_admin';
  if (!hasAdminProfile && !hasAdminClaim) return false;

  // Primeiro a permissão e as sessões: assim nenhum token novo sai com o acesso antigo.
  const { super_admin: _claim, role, ...rest } = customClaims;
  await auth.setCustomUserClaims(uid, role && role !== 'super_admin' ? { ...rest, role } : rest);
  await auth.revokeRefreshTokens(uid);
  if (hasAdminProfile) {
    // Inativo: é por aqui que o servidor e as regras do banco recusam na hora o token que ainda não venceu.
    await profile.update({ role: 'customer', storeId: '', active: false, updatedAt: FieldValue.serverTimestamp() });
  }
  return true;
}

async function main() {
  const args = process.argv.slice(2);
  const uid = (args.find((a) => !a.startsWith('--')) || '').trim();
  if (!uid) throw new Error('informe a conta. Uso: npx tsx scripts/set-super-admin.ts <UID> [--revoke]');

  const { adminAuth, adminDb } = await import('../server/firebaseAdmin.ts');
  if (!args.includes('--revoke')) {
    await grantSuperAdmin(adminAuth, adminDb, uid);
    console.log(`A conta ${uid} agora é de administrador geral. Peça para a pessoa sair e entrar de novo.`);
    return;
  }
  if (!(await revokeSuperAdmin(adminAuth, adminDb, uid))) {
    console.log(`A conta ${uid} não é de administrador geral. Nada mudou.`);
    return;
  }
  console.log(`A conta ${uid} perdeu o acesso de administrador geral, e as sessões dela foram encerradas.`);
  console.log('O servidor e o banco já recusam a conta, mesmo com o painel aberto.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('Falha ao mudar o acesso:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
