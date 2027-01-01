/** O que este navegador já sabe antes de o Google confirmar a conta. Decide só o que aparece primeiro, nunca o que a pessoa pode abrir. */
const SESSION_MARK = 'campopet_session';
const THEME_MARK = 'campopet_theme';
/** Deixada na saída da conta: ao recomeçar a página, a cópia local do banco é apagada antes da primeira leitura. */
const CLEAR_COPY_MARK = 'campopet_clear_local_copy';

const read = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

const write = (key: string, value: string | null): void => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Navegador sem armazenamento local: a página espera a resposta do Google.
  }
};

/** `unknown`: já usou o sistema antes desta marca existir, então pode ter uma conta aberta. */
export function readSession(): 'in' | 'out' | 'unknown' {
  const mark = read(SESSION_MARK);
  if (mark === '1') return 'in';
  return mark === null && read(THEME_MARK) !== null ? 'unknown' : 'out';
}

export const rememberSession = (isSignedIn: boolean): void => write(SESSION_MARK, isSignedIn ? '1' : '0');

export const askToClearCopy = (): void => write(CLEAR_COPY_MARK, '1');
export const isCopyToClear = (): boolean => read(CLEAR_COPY_MARK) !== null;

export function takeClearCopyMark(): boolean {
  const isMarked = isCopyToClear();
  if (isMarked) write(CLEAR_COPY_MARK, null);
  return isMarked;
}

/** Último aviso do plano anual que a pessoa fechou neste navegador. A etapa seguinte tem outra chave e aparece de novo. */
const closedNoticeMark = (organizationId: string) => `campopet_plan_notice_${organizationId}`;
export const readClosedPlanNotice = (organizationId: string): string | null => read(closedNoticeMark(organizationId));
export const closePlanNotice = (organizationId: string, key: string): void => write(closedNoticeMark(organizationId), key);
