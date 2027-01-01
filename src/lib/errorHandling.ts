export type ErrorCategory =
  | 'network'
  | 'permission'
  | 'timeout'
  | 'validation'
  | 'not_found'
  | 'conflict'
  | 'unknown';

export function createCorrelationId(prefix = 'cid'): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 12)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return `${prefix}_${rand}`;
}

export class AppOperationalError extends Error {
  readonly category: ErrorCategory;
  readonly correlationId: string;
  readonly statusCode?: number;
  readonly operationType?: string;
  readonly path?: string | null;
  readonly userMessage: string;
  /** Código de erro devolvido pela API (ex.: FISCAL_RESEND_CONFIRMATION_REQUIRED). */
  readonly code?: string;

  constructor(params: {
    message: string;
    userMessage: string;
    category: ErrorCategory;
    correlationId: string;
    statusCode?: number;
    operationType?: string;
    path?: string | null;
    code?: string;
  }) {
    super(params.message);
    this.name = 'AppOperationalError';
    this.category = params.category;
    this.correlationId = params.correlationId;
    this.statusCode = params.statusCode;
    this.operationType = params.operationType;
    this.path = params.path;
    this.userMessage = params.userMessage;
    this.code = params.code;
  }
}

export function classifyError(
  error: unknown,
  statusCode?: number,
): { category: ErrorCategory; userMessage: string; safeCode: string } {
  if (error instanceof AppOperationalError) {
    return {
      category: error.category,
      userMessage: error.userMessage,
      safeCode: error.category,
    };
  }

  const rawMsg =
    error instanceof Error ? `${error.name} ${error.message}`.toLowerCase() : String(error).toLowerCase();
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code || '').toLowerCase()
      : '';

  if (
    statusCode === 408 ||
    statusCode === 504 ||
    rawMsg.includes('aborterror') ||
    rawMsg.includes('timeouterror') ||
    rawMsg.includes('timeout') ||
    rawMsg.includes('deadline-exceeded') ||
    code.includes('deadline-exceeded')
  ) {
    return {
      category: 'timeout',
      userMessage:
        'A operação excedeu o tempo limite de resposta. Verifique sua conexão e tente novamente.',
      safeCode: code || 'timeout',
    };
  }

  if (
    statusCode === 401 ||
    statusCode === 403 ||
    rawMsg.includes('permission-denied') ||
    rawMsg.includes('missing or insufficient permissions') ||
    rawMsg.includes('unauthenticated') ||
    code.includes('permission-denied') ||
    code.includes('unauthenticated')
  ) {
    return {
      category: 'permission',
      userMessage:
        'Você não possui permissão para executar esta operação ou sua sessão expirou.',
      safeCode: code || 'permission_denied',
    };
  }

  if (
    rawMsg.includes('failed to fetch') ||
    rawMsg.includes('networkerror') ||
    rawMsg.includes('network') ||
    rawMsg.includes('client is offline') ||
    rawMsg.includes('unavailable') ||
    code.includes('unavailable')
  ) {
    return {
      category: 'network',
      userMessage:
        'Falha de conexão com o servidor. Confira sua internet e tente novamente.',
      safeCode: code || 'network_unavailable',
    };
  }

  if (statusCode === 404 || code.includes('not-found')) {
    return {
      category: 'not_found',
      userMessage: 'O registro solicitado não foi encontrado nesta unidade.',
      safeCode: code || 'not_found',
    };
  }

  if (statusCode === 409 || code.includes('already-exists') || code.includes('aborted')) {
    return {
      category: 'conflict',
      userMessage: 'Conflito de concorrência ou estoque insuficiente durante a confirmação.',
      safeCode: code || 'conflict',
    };
  }

  if (
    statusCode === 400 ||
    statusCode === 422 ||
    code.includes('invalid-argument') ||
    code.includes('failed-precondition')
  ) {
    return {
      category: 'validation',
      userMessage: 'Dados inválidos ou em desacordo com as regras da operação.',
      safeCode: code || 'validation',
    };
  }

  return {
    category: 'unknown',
    userMessage: 'Ocorreu uma falha inesperada ao processar a solicitação.',
    safeCode: code || 'unknown',
  };
}

const SIGN_IN_ERRORS: Record<string, string> = {
  'auth/popup-closed-by-user': 'Janela de login fechada antes da conclusão. Tente novamente.',
  'auth/popup-blocked': 'O navegador bloqueou a janela do Google. Permita pop-ups para entrar.',
  'auth/network-request-failed': 'Sem conexão no momento. Verifique sua internet e tente novamente.',
  'auth/invalid-verification-code':
    'Código errado ou vencido. Digite o que aparece agora no aplicativo e confira se a hora do celular está no automático.',
  'auth/totp-challenge-timeout': 'O tempo para digitar o código acabou. Entre com o Google de novo.',
  'auth/too-many-requests': 'Foram muitas tentativas seguidas. Espere alguns minutos e tente de novo.',
  'auth/user-mismatch': 'Escolha a mesma conta Google com que você entrou no CampoPet.',
  'app/code-cancelled': 'Você fechou o pedido do código antes de entrar. Tente novamente.',
};

/** Erro do login com o Google ou do código de verificação em palavras para quem está entrando. */
export function describeSignInError(error: unknown): string {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code || '') : '';
  return SIGN_IN_ERRORS[code] || (error instanceof Error ? error.message : 'Não foi possível entrar com o Google agora.');
}

/** Usa o texto próprio da tela só quando a falha é de permissão. As outras falhas mostram o motivo delas. */
export function messageOrDenied(error: unknown, deniedMessage: string): string {
  const { category, userMessage } = classifyError(error);
  return category === 'permission' ? deniedMessage : userMessage;
}
