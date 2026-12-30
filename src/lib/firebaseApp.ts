/** Projeto do Firebase e login com o Google. O banco fica em `firebase.ts`: é pesado e só serve a quem já entrou. */
import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  browserLocalPersistence,
  browserPopupRedirectResolver,
  browserSessionPersistence,
  getAuth,
  GoogleAuthProvider,
  indexedDBLocalPersistence,
  initializeAuth,
  onAuthStateChanged,
  signInWithPopup,
  type Auth,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';
import { errorCode } from './secondFactor.ts';
import { readSession } from './session.ts';

export const app = getApps().length ? getApp() : initializeApp(firebaseConfig);

function createAuth(): Auth {
  // No celular, `getAuth` só diz quem está na conta depois de baixar a janela de login do Google. Quem já entrou não precisa
  // dela; para quem vai entrar, a janela precisa estar pronta antes do toque, senão o navegador a bloqueia.
  if (readSession() !== 'in') return getAuth(app);
  try {
    return initializeAuth(app, {
      persistence: [indexedDBLocalPersistence, browserLocalPersistence, browserSessionPersistence],
    });
  } catch {
    return getAuth(app);
  }
}

export const auth = createAuth();

export async function openGoogleWindow(): Promise<void> {
  try {
    await signInWithPopup(auth, new GoogleAuthProvider(), browserPopupRedirectResolver);
  } catch (error) {
    if (errorCode(error) !== 'auth/multi-factor-auth-required') throw error;
    await (await import('./secondFactorAuth.ts')).finishSignInWithCode(error);
  }
}

export const watchAccount = (onChange: (user: User | null) => void) => onAuthStateChanged(auth, onChange);
