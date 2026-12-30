import crypto from 'node:crypto';

export function makeServerId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

/** Identificador que pode entrar no caminho do banco. Barra ou texto livre levariam a consulta para outro documento. */
export const isDocumentId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
