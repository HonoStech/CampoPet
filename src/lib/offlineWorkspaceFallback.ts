import {
  getOfflineStoreSnapshot,
  type OfflineStoreSnapshot,
} from './offlineDb.ts';

export interface OfflineWorkspaceFallbackResult {
  snapshot: OfflineStoreSnapshot;
  updatedAtIso: string;
  formattedUpdatedAt: string;
}

export function formatOfflineSnapshotTimestamp(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return 'data indisponível';
  }
  return new Intl.DateTimeFormat('pt-BR', {
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(parsed);
}

/**
 * Carrega o snapshot offline salvo exclusivamente para a mesma loja (`storeId`)
 * quando a leitura online no Firestore falha.
 */
export async function resolveOfflineWorkspaceFallback(
  storeId: string,
  reader: (id: string) => Promise<OfflineStoreSnapshot | null> = getOfflineStoreSnapshot,
): Promise<OfflineWorkspaceFallbackResult | null> {
  if (!storeId) return null;
  try {
    const snapshot = await reader(storeId);
    if (!snapshot || snapshot.storeId !== storeId) {
      return null;
    }
    return {
      snapshot,
      updatedAtIso: snapshot.updatedAtIso,
      formattedUpdatedAt: formatOfflineSnapshotTimestamp(snapshot.updatedAtIso),
    };
  } catch {
    return null;
  }
}
