import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
} from 'firebase/auth';
import {
  clearIndexedDbPersistence,
  doc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  waitForPendingWrites,
  type Firestore,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import {
  AppOperationalError,
  classifyError,
  createCorrelationId,
  type ErrorCategory,
} from './errorHandling.ts';

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);

function createFirestoreDb(): Firestore {
  try {
    return initializeFirestore(
      app,
      {
        experimentalAutoDetectLongPolling: true,
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      },
      firebaseConfig.firestoreDatabaseId,
    );
  } catch {
    return getFirestore(app, firebaseConfig.firestoreDatabaseId);
  }
}

/** Deixada na saída da conta: ao recomeçar a página, a cópia local do banco é apagada antes da primeira leitura. */
const CLEAR_COPY_MARK = 'campopet_clear_local_copy';
const PENDING_WRITES_WAIT_MS = 3000;

function takeClearCopyMark(): boolean {
  try {
    const marked = localStorage.getItem(CLEAR_COPY_MARK) !== null;
    if (marked) localStorage.removeItem(CLEAR_COPY_MARK);
    return marked;
  } catch {
    return false;
  }
}

export const db = createFirestoreDb();
if (takeClearCopyMark()) void clearIndexedDbPersistence(db).catch(() => undefined);
export const auth = getAuth(app);
export const googleAuthProvider = new GoogleAuthProvider();

export const signInWithGoogle = () => signInWithPopup(auth, googleAuthProvider);

export async function logOut(): Promise<void> {
  // O que foi gravado sem conexão ainda vai ao banco: enquanto não vai, a cópia fica.
  const allSent = await Promise.race([
    waitForPendingWrites(db).then(() => true, () => false),
    new Promise<boolean>((resolve) => setTimeout(resolve, PENDING_WRITES_WAIT_MS, false)),
  ]);
  try {
    if (allSent) localStorage.setItem(CLEAR_COPY_MARK, '1');
  } catch {
    // Navegador sem armazenamento local também não guarda a cópia.
  }
  await signOut(auth);
}

export const OperationType = {
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write',
} as const;
export type OperationType = (typeof OperationType)[keyof typeof OperationType];

export interface SafeErrorLogPayload {
  correlationId: string;
  category: ErrorCategory;
  safeCode: string;
  operationType: OperationType;
  path: string | null;
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  if (error instanceof AppOperationalError) {
    throw error;
  }

  const correlationId = createCorrelationId('fs');
  const classified = classifyError(error);

  // Privacidade: nunca registrar email, UID ou providerData no console do navegador
  const safePayload: SafeErrorLogPayload = {
    correlationId,
    category: classified.category,
    safeCode: classified.safeCode,
    operationType,
    path,
  };
  console.error('CampoPet Firestore Error:', safePayload);

  throw new AppOperationalError({
    message: `${classified.category}:${classified.safeCode} (${correlationId})`,
    userMessage: classified.userMessage,
    category: classified.category,
    correlationId,
    operationType,
    path,
  });
}

export async function runHealthCheck(): Promise<{
  ok: boolean;
  latencyMs: number;
  category?: ErrorCategory;
  message: string;
}> {
  const started = performance.now();
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    const latencyMs = Math.round(performance.now() - started);
    return {
      ok: true,
      latencyMs,
      message: `Firestore acessível (${latencyMs} ms).`,
    };
  } catch (error) {
    const latencyMs = Math.round(performance.now() - started);
    const classified = classifyError(error);
    return {
      ok: false,
      latencyMs,
      category: classified.category,
      message: classified.userMessage,
    };
  }
}
