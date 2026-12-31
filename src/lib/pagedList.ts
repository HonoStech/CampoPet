/** Listas longas em partes. A leitura pede um registro a mais, só para saber se a lista continua. */
export interface ListPage<T> {
  items: T[];
  hasMore: boolean;
}

export async function readPage<T>(
  read: (limit: number, after?: T) => Promise<T[]>,
  size: number,
  after?: T,
): Promise<ListPage<T>> {
  const found = await read(size + 1, after);
  return { items: found.slice(0, size), hasMore: found.length > size };
}

/** Contagem do que já veio. O "+" avisa que ainda há registros por carregar. */
export const countLabel = (count: number, hasMore: boolean) => `${count}${hasMore ? '+' : ''}`;
