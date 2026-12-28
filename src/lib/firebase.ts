import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
} from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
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

export const db = createFirestoreDb();
export const auth = getAuth(app);
export const googleAuthProvider = new GoogleAuthProvider();

export const signInWithGoogle = () => signInWithPopup(auth, googleAuthProvider);
export const logOut = () => signOut(auth);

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
