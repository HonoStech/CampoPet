/**
 * Script administrativo para conceder ou revogar a custom claim `super_admin`
 * em um usuário do Firebase Auth via Admin SDK.
 *
 * Uso:
 *   npx tsx scripts/set-super-admin.ts <UID> [--revoke]
 *
 * Requisitos:
 *   - GOOGLE_APPLICATION_CREDENTIALS apontando para a service account (ou ADC).
 *   - Nunca commitar credenciais no repositório.
 */
import { initializeApp, getApps, applicationDefault } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

async function main() {
  const args = process.argv.slice(2);
  const uid = (args.find((a) => !a.startsWith('--')) || '').trim();
  const revoke = args.includes('--revoke');

  if (!uid) {
    console.error('Uso: npx tsx scripts/set-super-admin.ts <UID> [--revoke]');
    process.exit(1);
  }

  if (!getApps().length) {
    initializeApp({ credential: applicationDefault() });
  }

  const auth = getAuth();
  const user = await auth.getUser(uid);
  const currentClaims = user.customClaims || {};

  if (revoke) {
    const { super_admin: _removed, ...rest } = currentClaims;
    await auth.setCustomUserClaims(uid, rest);
    console.log(`Claim super_admin revogada para UID=${uid} (${user.email || 'sem e-mail'}).`);
  } else {
    await auth.setCustomUserClaims(uid, {
      ...currentClaims,
      super_admin: true,
      role: 'super_admin',
    });
    console.log(`Claim super_admin concedida para UID=${uid} (${user.email || 'sem e-mail'}).`);
  }

  console.log('Peça para o usuário sair e entrar novamente (ou forçar refresh do token).');
}

main().catch((err) => {
  console.error('Falha ao atualizar custom claim:', err instanceof Error ? err.message : err);
  process.exit(1);
});
