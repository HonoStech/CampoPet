/**
 * Cópia em memória de uma coleção: a primeira leitura traz tudo e as seguintes, só o que mudou.
 * Vale onde toda gravação atualiza `updatedAt`. O documento apagado não aparece entre as mudanças: quem lê uma lista
 * em que isso acontece informa o total, e a diferença manda ler tudo de novo.
 */

/** Duas gravações ao mesmo tempo podem terminar fora de ordem: cada leitura volta um pouco. */
const OVERLAP_MS = 60_000;
const FULL_READ_EVERY_MS = 12 * 3_600_000;

export interface ChangedDocs<T> {
  docs: {
    id: string;
    updatedAtMs: number;
    /** `null` tira o documento da lista. */
    item: T | null;
  }[];
  /** Falso quando o aparelho estava sem conexão e respondeu com o que tinha guardado. */
  isFromServer: boolean;
  /** Quantos documentos a lista tem agora. Só é olhado na leitura das mudanças. */
  total?: number;
}

interface ListCopy<T> {
  items: Map<string, T>;
  newestMs: number;
  readInFullAtMs: number;
}

export interface IncrementalLists<T> {
  load(path: string): Promise<T[]>;
  clear(): void;
}

/** `read` recebe zero na leitura inteira. As listas usadas há mais tempo saem quando passam de `maxLists`. */
export function createIncrementalLists<T>(read: (path: string, sinceMs: number) => Promise<ChangedDocs<T>>, maxLists: number): IncrementalLists<T> {
  const copies = new Map<string, ListCopy<T>>();
  let generation = 0;
  const load = async (path: string): Promise<T[]> => {
    const startedIn = generation;
    const startedAtMs = Date.now();
    const saved = copies.get(path);
    const base = saved && saved.newestMs > 0 && startedAtMs - saved.readInFullAtMs < FULL_READ_EVERY_MS ? saved : undefined;
    const { docs, isFromServer, total } = await read(path, base ? base.newestMs - OVERLAP_MS : 0);

    const items = new Map(base?.items);
    let newestMs = base?.newestMs ?? 0;
    for (const { id, item, updatedAtMs } of docs) {
      if (item === null) items.delete(id);
      else items.set(id, item);
      newestMs = Math.max(newestMs, updatedAtMs);
    }
    if (base && total !== undefined && total !== items.size) {
      if (copies.get(path) === base) copies.delete(path);
      return load(path);
    }
    // O que o aparelho tinha guardado pode estar incompleto: serve à tela, mas não de base para a próxima leitura.
    if (isFromServer && startedIn === generation) {
      copies.delete(path);
      copies.set(path, { items, newestMs, readInFullAtMs: base?.readInFullAtMs ?? startedAtMs });
      while (copies.size > maxLists) copies.delete(copies.keys().next().value as string);
    }
    return [...items.values()];
  };
  return {
    load,
    clear() {
      generation += 1;
      copies.clear();
    },
  };
}
