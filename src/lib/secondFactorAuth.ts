/** Verificação em duas etapas com aplicativo autenticador (TOTP). Só baixa para quem usa ou vai ligar o código. */
import {
  browserPopupRedirectResolver,
  getMultiFactorResolver,
  GoogleAuthProvider,
  multiFactor,
  reauthenticateWithPopup,
  TotpMultiFactorGenerator,
  type MultiFactorError,
  type User,
  type UserCredential,
} from 'firebase/auth';
import { auth } from './firebaseApp.ts';
import { askForCode, errorCode } from './secondFactor.ts';

const APP_NAME = 'CampoPet';

function currentUser(): User {
  if (!auth.currentUser) throw new Error('Entre com sua conta Google antes de continuar.');
  return auth.currentUser;
}

const findFactor = (user: User) =>
  multiFactor(user).enrolledFactors.find((factor) => factor.factorId === TotpMultiFactorGenerator.FACTOR_ID);

/** O Google aceitou a conta e falta o código: abre o pedido na tela e termina o login com ele. */
export async function finishSignInWithCode(error: unknown): Promise<UserCredential> {
  const resolver = getMultiFactorResolver(auth, error as MultiFactorError);
  const hint = resolver.hints.find((factor) => factor.factorId === TotpMultiFactorGenerator.FACTOR_ID);
  if (!hint) throw error;
  return askForCode((code) => resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(hint.uid, code)));
}

export const isCodeOn = (): boolean => Boolean(findFactor(currentUser()));

/** O Google só liga ou desliga o código para quem acabou de entrar. Chame direto no toque, senão o navegador barra a janela. */
export async function confirmGoogleAccount(): Promise<void> {
  try {
    await reauthenticateWithPopup(currentUser(), new GoogleAuthProvider(), browserPopupRedirectResolver);
  } catch (error) {
    if (errorCode(error) !== 'auth/multi-factor-auth-required') throw error;
    await finishSignInWithCode(error);
  }
}

export interface CodeSetup {
  /** Imagem do QR Code, pronta para o `src`. */
  qrImage: string;
  /** A mesma chave em texto, para quem não consegue ler a imagem. */
  key: string;
  confirm: (code: string) => Promise<void>;
}

export async function startCodeSetup(): Promise<CodeSetup> {
  const user = currentUser();
  const [secret, { default: QRCode }] = await Promise.all([
    multiFactor(user).getSession().then((session) => TotpMultiFactorGenerator.generateSecret(session)),
    import('qrcode'),
  ]);
  return {
    qrImage: await QRCode.toDataURL(secret.generateQrCodeUrl(user.email || 'conta', APP_NAME), { width: 220, margin: 2 }),
    key: secret.secretKey,
    confirm: (code) =>
      multiFactor(user).enroll(TotpMultiFactorGenerator.assertionForEnrollment(secret, code), 'Aplicativo autenticador'),
  };
}

export async function turnCodeOff(): Promise<void> {
  const user = currentUser();
  const factor = findFactor(user);
  if (!factor) return;
  try {
    await multiFactor(user).unenroll(factor);
  } catch (error) {
    // O código saiu, e o Google encerrou esta sessão: a pessoa entra de novo sem ele.
    if (errorCode(error) !== 'auth/user-token-expired') throw error;
  }
}
