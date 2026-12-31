import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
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

export interface GoogleCredentialsStatus {
  configured: boolean;
  source: 'emulator' | 'adc_file' | 'gcloud_adc' | 'gcp_metadata' | 'missing_file' | 'none';
  message: string;
}

export function detectGoogleCredentialsStatus(): GoogleCredentialsStatus {
  if (process.env.FIRESTORE_EMULATOR_HOST) {
    return {
      configured: true,
      source: 'emulator',
      message: 'Usando Firestore Emulator local.',
    };
  }
  const envCredPath = (process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim();
  if (envCredPath) {
    if (fs.existsSync(envCredPath)) {
      return {
        configured: true,
        source: 'adc_file',
        message: 'Credencial Google ADC localizada via GOOGLE_APPLICATION_CREDENTIALS.',
      };
    }
    return {
      configured: false,
      source: 'missing_file',
      message:
        'GOOGLE_APPLICATION_CREDENTIALS aponta para um arquivo inexistente. Rotas dependentes do Firestore responderão com erro 5xx até que uma credencial válida seja configurada.',
    };
  }
  if (
    process.env.K_SERVICE ||
    process.env.CLOUD_RUN_JOB ||
    process.env.FUNCTION_TARGET ||
    process.env.GAE_ENV ||
    process.env.GCE_METADATA_HOST
  ) {
    return {
      configured: true,
      source: 'gcp_metadata',
      message: 'Ambiente GCP detectado (metadados da instância).',
    };
  }
  const defaultGcloudAdc = path.join(
    os.homedir(),
    '.config',
    'gcloud',
    'application_default_credentials.json',
  );
  if (fs.existsSync(defaultGcloudAdc)) {
    return {
      configured: true,
      source: 'gcloud_adc',
      message: 'Credencial Google ADC localizada na configuração padrão do gcloud.',
    };
  }
  return {
    configured: false,
    source: 'none',
    message:
      'Nenhuma credencial Google (ADC) detectada. Defina GOOGLE_APPLICATION_CREDENTIALS ou execute em ambiente GCP com conta de serviço; rotas que consultam o Firestore retornarão 5xx.',
  };
}

export const FIREBASE_PROJECT_ID = firebaseConfig.projectId;
export const FIRESTORE_DATABASE_ID =
  firebaseConfig.firestoreDatabaseId || '(default)';

export interface SignedInRequest {
  uid?: string;
}

/** Requisição em andamento. Conferir o login anota nela a conta, para o registro de acesso. */
export const signedInRequest = new AsyncLocalStorage<SignedInRequest>();

const REFUSED_TOKEN_CODES = new Set([
  'auth/argument-error',
  'auth/invalid-id-token',
  'auth/id-token-expired',
  'auth/id-token-revoked',
  'auth/user-disabled',
  'auth/user-not-found',
]);

/** O token não vale. A biblioteca usa o mesmo código quando não consegue baixar as chaves do Google: isso é falha nossa, não do token. */
function isRefusedToken(err: unknown): boolean {
  const { code = '', message = '' } = (err || {}) as { code?: string; message?: string };
  return REFUSED_TOKEN_CODES.has(code) && !/^Error (?:fetching|while making) /.test(message);
}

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
  const decoded = await adminAuth.verifyIdToken(token).catch((err: unknown) => {
    // Erro novo, sem o código do Firebase: a tela recebe 401 e a mensagem abaixo.
    if (isRefusedToken(err)) throw Object.assign(new Error('Seu acesso venceu. Entre de novo na sua conta.'), { statusCode: 401 });
    throw err;
  });
  const request = signedInRequest.getStore();
  if (request) request.uid = decoded.uid;
  return decoded;
}
