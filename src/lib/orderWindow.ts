import type { StoreOrder } from '../types/domain.ts';

/**
 * Pedidos que acabaram de chegar. Os que ficam abaixo de todos os já conhecidos são antigos, trazidos por "Carregar
 * mais", e não abrem aviso. A lista vem na ordem de chegada, do mais novo para o mais antigo.
 */
export function findArrivedOrders(newestFirst: StoreOrder[], knownIds: ReadonlySet<string>): StoreOrder[] {
  const lastKnown = newestFirst.findLastIndex((order) => knownIds.has(order.id));
  return (lastKnown < 0 ? newestFirst : newestFirst.slice(0, lastKnown)).filter((order) => !knownIds.has(order.id));
}
