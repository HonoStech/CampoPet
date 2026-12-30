/**
 * Cifra de novo, com a chave atual do cofre, tudo o que ainda está com a chave anterior.
 * Serve para trocar a APP_ENCRYPTION_KEY sem perder certificado nem credencial de loja.
 *
 * Uso (passo a passo em docs/seguranca.md):
 *   APP_ENCRYPTION_KEY=<nova> APP_ENCRYPTION_KEY_PREVIOUS=<antiga> npm run seguranca:trocar-chave            # só conta
 *   APP_ENCRYPTION_KEY=<nova> APP_ENCRYPTION_KEY_PREVIOUS=<antiga> npm run seguranca:trocar-chave -- --gravar
 *
 * Nunca mostra segredo na tela.
 */
import { pathToFileURL } from 'node:url';
import type { DocumentReference, Firestore } from 'firebase-admin/firestore';
import { reencryptFromPreviousKey } from '../server/secretVault.ts';

type Fields = Record<string, unknown>;

/** O mesmo documento com os segredos cifrados pela chave atual. Só mexe nos campos `...Encrypted`. */
export function reencryptFields(data: Fields): { data: Fields; changed: number } {
  let changed = 0;
  const convert = (value: unknown, key: string): unknown => {
    if (typeof value === 'string' && key.endsWith('Encrypted')) {
      const next = reencryptFromPreviousKey(value);
      if (next === null) return value;
      changed += 1;
      return next;
    }
    if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, convert(child, childKey)]));
    }
    return value;
  };
  return { data: convert(data, '') as Fields, changed };
}

export async function rotateVault(db: Firestore, { isDryRun }: { isDryRun: boolean }): Promise<{ documents: number; secrets: number }> {
  const stores = await db.collection('stores').get();
  const refs: DocumentReference[] = [db.doc('platformPrivate/webPush')];
  for (const store of stores.docs) {
    for (const name of ['private_secrets', 'secrets']) {
      refs.push(...(await store.ref.collection(name).get()).docs.map((doc) => doc.ref));
    }
  }
  const total = { documents: 0, secrets: 0 };
  for (const ref of refs) {
    // Lê e grava na mesma transação: a loja pode estar salvando uma credencial nova neste momento.
    const changed = await db.runTransaction(async (tx) => {
      const saved = (await tx.get(ref)).data();
      if (!saved) return 0;
      const next = reencryptFields(saved);
      if (next.changed > 0 && !isDryRun) tx.set(ref, next.data);
      return next.changed;
    });
    if (changed > 0) total.documents += 1;
    total.secrets += changed;
  }
  return total;
}

async function main() {
  const isDryRun = !process.argv.includes('--gravar');
  if (!process.env.APP_ENCRYPTION_KEY || !process.env.APP_ENCRYPTION_KEY_PREVIOUS) {
    throw new Error('Informe APP_ENCRYPTION_KEY (nova) e APP_ENCRYPTION_KEY_PREVIOUS (antiga).');
  }
  const { adminDb } = await import('../server/firebaseAdmin.ts');
  const { documents, secrets } = await rotateVault(adminDb, { isDryRun });
  console.log(`${secrets} segredo(s) em ${documents} documento(s) ${isDryRun ? 'ainda usam a chave antiga. Nada foi gravado.' : 'passaram para a chave nova.'}`);
  if (isDryRun && secrets > 0) console.log('Para gravar, repita o comando com -- --gravar');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('Falha na troca de chave:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
