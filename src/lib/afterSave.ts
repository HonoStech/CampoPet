import { classifyError } from './errorHandling.ts';

/** Atualiza a tela depois de salvar. A falha aqui não desfaz o que foi salvo: vira complemento do aviso, para ninguém repetir a operação. */
export async function refreshProblem(refresh: () => Promise<void>): Promise<string> {
  try {
    await refresh();
    return '';
  } catch (err) {
    return ` A tela não atualizou: ${classifyError(err).userMessage}`;
  }
}
