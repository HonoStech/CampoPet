export interface AuthValidationResult {
  valid: boolean;
  error?: string;
}

const SIMPLE_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function normalizeAuthEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function validateEmail(raw: string): AuthValidationResult {
  const email = normalizeAuthEmail(raw);
  if (!email) {
    return { valid: false, error: 'Informe seu endereço de e-mail.' };
  }
  if (!SIMPLE_EMAIL_REGEX.test(email)) {
    return { valid: false, error: 'Digite um endereço de e-mail válido.' };
  }
  return { valid: true };
}

export function validateLoginForm(email: string, password: string): AuthValidationResult {
  const emailCheck = validateEmail(email);
  if (!emailCheck.valid) return emailCheck;
  if (!password || password.length < 6) {
    return { valid: false, error: 'A senha deve ter pelo menos 6 caracteres.' };
  }
  return { valid: true };
}

export function validateSignUpForm(input: {
  displayName: string;
  email: string;
  password: string;
  confirmPassword: string;
}): AuthValidationResult {
  const name = input.displayName.trim();
  if (name.length < 2) {
    return { valid: false, error: 'Informe seu nome completo ou nome de exibição.' };
  }
  const emailCheck = validateEmail(input.email);
  if (!emailCheck.valid) return emailCheck;
  if (!input.password || input.password.length < 6) {
    return { valid: false, error: 'Crie uma senha com pelo menos 6 caracteres.' };
  }
  if (input.password !== input.confirmPassword) {
    return { valid: false, error: 'As senhas digitadas não coincidem.' };
  }
  return { valid: true };
}

export function mapFirebaseAuthError(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code || '')
      : '';

  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'E-mail ou senha incorretos. Confira seus dados ou use "Esqueci minha senha".';
    case 'auth/invalid-email':
      return 'O e-mail informado não tem um formato válido.';
    case 'auth/email-already-in-use':
      return 'Já existe uma conta cadastrada com este e-mail. Tente entrar ou recuperar a senha.';
    case 'auth/weak-password':
      return 'Escolha uma senha mais forte (mínimo de 6 caracteres).';
    case 'auth/too-many-requests':
      return 'Muitas tentativas seguidas. Aguarde alguns instantes e tente novamente.';
    case 'auth/user-disabled':
      return 'Esta conta foi desativada. Entre em contato com o suporte CampoPet.';
    case 'auth/operation-not-allowed':
      return 'O login por e-mail e senha ainda não está ativado no Firebase Authentication. Ative em Authentication → Sign-in method → E-mail/senha.';
    case 'auth/network-request-failed':
      return 'Sem conexão com o servidor de autenticação. Verifique sua internet e tente novamente.';
    case 'auth/requires-recent-login':
      return 'Por segurança, entre novamente para concluir esta ação.';
    default:
      if (error instanceof Error && error.message) {
        return 'Não foi possível concluir a autenticação. Verifique seus dados e tente novamente.';
      }
      return 'Não foi possível concluir a autenticação agora.';
  }
}
