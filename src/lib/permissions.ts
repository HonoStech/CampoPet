/**
 * O que cada cargo da loja pode fazer. O servidor, as telas e os testes leem daqui;
 * `firestore.rules` repete a mesma separação, porque as regras não importam código.
 */
import { STAFF_ROLES, type UserRole } from '../types/domain.ts';

export type Permission =
  /** Frente de caixa, abrir e fechar caixa, pedidos do site e nota da venda. */
  | 'sell'
  /** Consultar estoque e validades. */
  | 'viewStock'
  /** Ajustar saldo, lote e validade à mão, fora da venda e da nota de compra. */
  | 'adjustStock'
  /** Receber notas de compra. */
  | 'receiveNotes'
  /** Cadastrar produto, mudar preço e o imposto do produto. */
  | 'editCatalog'
  /** Mudar o custo do produto à mão. Para os outros cargos, ele só muda pela nota de compra. */
  | 'editCost'
  /** Nota avulsa e de serviço; cancelar, corrigir, devolver e inutilizar; XML do mês; enviar certificado e desligar a rotina automática. */
  | 'manageNotes'
  /** Dar baixa no fiado. */
  | 'settleCredit'
  /** Ver e lançar no financeiro. */
  | 'finance'
  /** Cadastro de clientes, com limite do fiado. */
  | 'customers'
  /** Livro de venda com receita. */
  | 'controlled'
  /** Convidar e desligar pessoas da loja. */
  | 'team'
  /** Plano, dados da loja, pagamentos, configuração fiscal, outras lojas e registro de ações. */
  | 'ownStore';

const OWNER: readonly UserRole[] = ['admin'];
const MANAGERS: readonly UserRole[] = ['admin', 'manager'];
const SELLERS: readonly UserRole[] = ['admin', 'manager', 'cashier'];
const RECEIVERS: readonly UserRole[] = ['admin', 'manager', 'stockist'];

export const ROLES_WITH: Record<Permission, readonly UserRole[]> = {
  sell: SELLERS,
  viewStock: STAFF_ROLES,
  adjustStock: OWNER,
  receiveNotes: RECEIVERS,
  editCatalog: MANAGERS,
  editCost: OWNER,
  manageNotes: MANAGERS,
  settleCredit: SELLERS,
  finance: MANAGERS,
  customers: MANAGERS,
  controlled: MANAGERS,
  team: MANAGERS,
  ownStore: OWNER,
};

export function can(role: UserRole | null | undefined, permission: Permission): boolean {
  return Boolean(role) && ROLES_WITH[permission].includes(role as UserRole);
}

export const MAX_DISCOUNT_PERCENT = 30;
const CASHIER_MAX_DISCOUNT_PERCENT = 5;

/** Maior desconto que o cargo dá na venda do caixa. */
export function maxDiscountPercent(role: UserRole | null | undefined): number {
  return can(role, 'editCatalog') || role === 'super_admin' ? MAX_DISCOUNT_PERCENT : CASHIER_MAX_DISCOUNT_PERCENT;
}

/** Cargos que cada um coloca, muda ou tira da equipe. O gerente não mexe em quem é igual ou acima dele. */
export function rolesManagedBy(role: UserRole | null | undefined): readonly UserRole[] {
  if (role === 'admin' || role === 'super_admin') return STAFF_ROLES;
  if (role === 'manager') return ['cashier', 'stockist'];
  return [];
}

export type StoreSection =
  | 'dashboard' | 'pdv' | 'orders' | 'customers' | 'catalog' | 'stock'
  | 'controlled' | 'fiscal' | 'financial' | 'pro' | 'billing' | 'settings';

/** Quem abre cada seção do painel. No financeiro, o caixa vê só o fiado em aberto. */
const SECTION_ROLES: Record<StoreSection, readonly UserRole[]> = {
  dashboard: MANAGERS,
  pdv: ROLES_WITH.sell,
  orders: ROLES_WITH.sell,
  customers: ROLES_WITH.customers,
  catalog: ROLES_WITH.editCatalog,
  stock: ROLES_WITH.viewStock,
  controlled: ROLES_WITH.controlled,
  fiscal: STAFF_ROLES,
  financial: ROLES_WITH.settleCredit,
  pro: ROLES_WITH.ownStore,
  billing: ROLES_WITH.ownStore,
  settings: ROLES_WITH.team,
};

export function canOpenSection(role: UserRole | null | undefined, section: string): boolean {
  const roles = SECTION_ROLES[section as StoreSection];
  return Boolean(role) && Boolean(roles) && roles.includes(role as UserRole);
}

/** A primeira tela de cada cargo. */
export function homeSection(role: UserRole | null | undefined): StoreSection {
  if (role === 'cashier') return 'pdv';
  if (role === 'stockist') return 'stock';
  return 'dashboard';
}
