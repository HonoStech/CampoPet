/** Situação da loja no painel do administrador geral, e quando o painel da loja pode aparecer. */
import type { OrganizationSubscription, StoreStatus, StoreTenant } from '../types/domain.ts';

/** O formulário não suspende nem reativa: isso é do botão próprio, que pede o motivo. Vazio quando não há o que gravar. */
export function statusFromForm(current: StoreStatus, chosen: StoreStatus): { status?: StoreStatus } {
  if (current === 'suspended' || chosen === 'suspended' || chosen === current) return {};
  return { status: chosen };
}

/**
 * A suspensão apaga a situação anterior, e a assinatura a conta. Sem assinatura, a loja nunca foi aberta: volta em teste,
 * porque "ativa" criaria na primeira entrada um plano sem data de cobrança.
 */
export function statusAfterReactivation(subscription: Pick<OrganizationSubscription, 'status'> | undefined): StoreStatus {
  return !subscription || subscription.status === 'trialing' ? 'trial' : 'active';
}

/** Os dados na memória são da loja escolhida, e ela funciona. */
export function isStoreOpen(shown: Pick<StoreTenant, 'id' | 'status'> | null, chosenId: string): boolean {
  return shown !== null && shown.id === chosenId && shown.status !== 'suspended';
}
