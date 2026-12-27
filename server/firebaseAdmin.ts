import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { getApp, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

interface FirebaseAppletConfig {
  projectId: string;
  firestoreDatabaseId?: string;
}

function loadFirebaseAppletConfig(): FirebaseAppletConfig {
  const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  const raw = fs.readFileSync(configPath, 'utf8');
  return JSON.parse(raw) as FirebaseAppletConfig;
}

const firebaseConfig = loadFirebaseAppletConfig();

function getAdminApp(): App {
  return getApps().length
    ? getApp()
    : initializeApp({ projectId: firebaseConfig.projectId });
}

export const adminApp = getAdminApp();
export let adminAuth = getAuth(adminApp);
export let adminDb: Firestore =
  firebaseConfig.firestoreDatabaseId &&
  firebaseConfig.firestoreDatabaseId !== '(default)'
    ? getFirestore(adminApp, firebaseConfig.firestoreDatabaseId)
    : getFirestore(adminApp);

const defaultAdminDb = adminDb;
const defaultAdminAuth = adminAuth;

export function setFirebaseAdminForTests(overrides: {
  db?: Firestore;
  auth?: ReturnType<typeof getAuth>;
}): void {
  if (process.env.NODE_ENV !== 'test' && process.env.CAMPOPET_ALLOW_TEST_HARNESS !== '1') {
    throw new Error('setFirebaseAdminForTests só pode ser utilizado em ambiente de testes.');
  }
  if (overrides.db) adminDb = overrides.db;
  if (overrides.auth) adminAuth = overrides.auth;
}

export function resetFirebaseAdminForTests(): void {
  if (process.env.NODE_ENV !== 'test' && process.env.CAMPOPET_ALLOW_TEST_HARNESS !== '1') {
    return;
  }
  adminDb = defaultAdminDb;
  adminAuth = defaultAdminAuth;
}

export const FIREBASE_PROJECT_ID = firebaseConfig.projectId;
export const FIRESTORE_DATABASE_ID =
  firebaseConfig.firestoreDatabaseId || '(default)';

export interface SignedInRequest {
  uid?: string;
}

/** Requisição em andamento. Conferir o login anota nela a conta, para o registro de acesso. */
export const signedInRequest = new AsyncLocalStorage<SignedInRequest>();

export async function verifyBearerToken(
  authorizationHeader: string | undefined,
): Promise<DecodedIdToken> {
  if (!authorizationHeader || !authorizationHeader.startsWith('Bearer ')) {
    const err = new Error('Missing Bearer token');
    (err as Error & { statusCode?: number }).statusCode = 401;
    throw err;
  }
  const token = authorizationHeader.slice('Bearer '.length).trim();
  if (!token) {
    const err = new Error('Empty Bearer token');
    (err as Error & { statusCode?: number }).statusCode = 401;
    throw err;
  }
  const decoded = await adminAuth.verifyIdToken(token);
  const request = signedInRequest.getStore();
  if (request) request.uid = decoded.uid;
  return decoded;
}
