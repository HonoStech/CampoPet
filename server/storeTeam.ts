/** Equipe da loja: convite, perfil e desligamento. O limite do plano soma as pessoas e os convites em aberto de todas as lojas da empresa. */
import { FieldValue, type Query, type QuerySnapshot, type Timestamp, type Transaction } from 'firebase-admin/firestore';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { validateEmail } from '../src/lib/authValidation.ts';
import { checkEntitlement, computeEffectiveQuotas } from '../src/lib/entitlements.ts';
import { OrderValidationError } from '../src/lib/orderDomain.ts';
import { rolesManagedBy } from '../src/lib/permissions.ts';
import { normalizeEmail } from '../src/lib/utils.ts';
import { ROLE_LABELS, STAFF_ROLES, type StoreInvite, type StoreTenant, type UserProfile, type UserRole } from '../src/types/domain.ts';
import { ensureOrganizationStateForStore, EntitlementError } from './entitlementGuard.ts';
import { adminDb } from './firebaseAdmin.ts';
import { makeServerId } from './serverIds.ts';

/** Teto técnico dos planos sem limite de pessoas, escrito no contrato. */
const TEAM_CEILING = 500;
/** Máximo de valores que o Firestore aceita em um filtro `in`. */
const IN_LIMIT = 30;

type StoredInvite = StoreInvite & { expiresAt?: Timestamp; acceptedByUid?: string };
type Read = (query: Query) => Promise<QuerySnapshot>;

export interface TeamActor {
  uid: string;
  email: string;
  role: UserRole;
}

export interface Team {
  /** Quem já entrou em alguma loja da empresa, com ou sem acesso hoje. */
  members: UserProfile[];
  /** Todos os convites ligados, inclusive os que uma versão antiga deixou ligados depois do uso. */
  activeInvites: StoredInvite[];
  /** Os que ainda podem ser aceitos por alguém da equipe. */
  openInvites: StoredInvite[];
  peopleCount: number;
}

const isStaff = (role: UserRole | undefined) => role !== undefined && STAFF_ROLES.includes(role);
const hasAccess = (member: Pick<UserProfile, 'active' | 'role'>) => member.active === true && isStaff(member.role);
const sameEmail = (a: unknown, b: unknown) => normalizeEmail(String(a || '')) === normalizeEmail(String(b || ''));
const isExpired = (invite: StoredInvite) => invite.expiresAt !== undefined && invite.expiresAt.toMillis() <= Date.now();
const inviteRef = (inviteId: string) => adminDb.doc(`storeInvites/${inviteId}`);
const inviteGone = () => new OrderValidationError('INVITE_NOT_FOUND', 'Este convite não vale mais. Peça outro a quem administra a loja.', 404);

export async function readTeam(organizationId: string, storeId: string, read: Read = (query) => query.get()): Promise<Team> {
  const siblings = await read(adminDb.collection('stores').where('organizationId', '==', organizationId));
  const storeIds = [...new Set([storeId, ...siblings.docs.map((d) => d.id)])];
  const groups = Array.from({ length: Math.ceil(storeIds.length / IN_LIMIT) }, (_, i) => storeIds.slice(i * IN_LIMIT, (i + 1) * IN_LIMIT));
  const ofCompany = async <T extends { id: string }>(collection: string, narrow: (query: Query) => Query = (query) => query) =>
    (await Promise.all(groups.map((ids) => read(narrow(adminDb.collection(collection).where('storeId', 'in', ids))))))
      .flatMap((snap) => snap.docs.map((d) => ({ ...d.data(), id: d.id }) as T));

  const [members, activeInvites] = await Promise.all([
    ofCompany<UserProfile>('users'),
    ofCompany<StoredInvite>('storeInvites', (query) => query.where('active', '==', true)),
  ]);
  const used = new Set(members.map((member) => member.inviteId));
  return {
    members,
    activeInvites,
    openInvites: activeInvites.filter((invite) => isStaff(invite.role) && !invite.acceptedByUid && !used.has(invite.id) && !isExpired(invite)),
    peopleCount: members.filter(hasAccess).length,
  };
}

/** Pessoas com acesso e convites em aberto: o número que o plano limita. */
export const countSeats = (team: Team) => team.peopleCount + team.openInvites.length;

type Company = Awaited<ReturnType<typeof ensureOrganizationStateForStore>>;

const loadCompany = (store: StoreTenant) => ensureOrganizationStateForStore(store.id, store, { skipUsageRead: true });

function assertRoom({ subscription, usage }: Company, team: Team): void {
  const activeUsersCount = countSeats(team);
  const result = checkEntitlement(subscription, { ...usage, activeUsersCount }, { quota: 'activeUsers' });
  if (!result.allowed) throw new EntitlementError(result);
  if (activeUsersCount >= TEAM_CEILING) {
    throw new OrderValidationError('TEAM_CEILING', `A empresa chegou ao teto de ${TEAM_CEILING} pessoas com acesso.`, 409);
  }
}

/**
 * Confere quem pede e em quais perfis essa pessoa mexe: o dono, em todos; o gerente, em caixa e estoquista da loja dele.
 * Lê o cargo de agora: quem perdeu o acesso enquanto o pedido estava a caminho não muda mais a equipe.
 */
function assertCanManage(team: Team, actor: TeamActor, storeId: string, roles: readonly UserRole[]): void {
  if (actor.role === 'super_admin') return;
  const self = team.members.find((member) => member.id === actor.uid);
  const managed = self?.active && (self.role !== 'manager' || self.storeId === storeId) ? rolesManagedBy(self.role) : [];
  if (managed.length === 0) {
    throw new OrderValidationError('FORBIDDEN', 'O seu acesso à equipe foi retirado. Entre de novo no sistema.', 403);
  }
  // "Cliente" é quem sai da equipe: não sobe ninguém.
  if (!roles.every((role) => role === 'customer' || managed.includes(role))) {
    throw new OrderValidationError('TEAM_ROLE_FORBIDDEN', 'O gerente muda só o acesso de caixas e estoquistas. Peça ao proprietário.', 403);
  }
}

function writeAudit(tx: Transaction, storeId: string, actor: TeamActor, entry: { action: string; entityType: string; entityId: string; summary: string }): void {
  tx.set(adminDb.doc(`stores/${storeId}/auditLogs/${makeServerId('audit')}`), {
    ...entry,
    summary: entry.summary.slice(0, 240),
    actorUid: actor.uid,
    actorEmail: actor.email.slice(0, 160),
    actorRole: actor.role,
    createdAt: FieldValue.serverTimestamp(),
  });
}

/** Convida pelo e-mail. Repetir o convite em aberto de uma pessoa só troca o perfil dele. */
export async function inviteMember(store: StoreTenant, input: { email: unknown; role: unknown }, actor: TeamActor): Promise<string> {
  const email = normalizeEmail(String(input.email || '')).slice(0, 160);
  if (!validateEmail(email).valid) throw new OrderValidationError('TEAM_EMAIL_INVALID', 'Escreva um e-mail válido para o convite.');
  const role = STAFF_ROLES.find((option) => option === input.role);
  if (!role) throw new OrderValidationError('TEAM_ROLE_INVALID', 'Escolha o perfil da pessoa na loja.');
  const company = await loadCompany(store);

  return adminDb.runTransaction(async (tx) => {
    const team = await readTeam(company.organization.id, store.id, (query) => tx.get(query));
    assertCanManage(team, actor, store.id, [role]);
    const member = team.members.find((person) => sameEmail(person.email, email) && isStaff(person.role));
    if (member) {
      const place = member.storeId === store.id ? 'nesta loja' : 'em outra loja da empresa';
      throw new OrderValidationError(
        'TEAM_ALREADY_MEMBER',
        member.active ? `Esta pessoa já tem acesso ${place}.` : `Esta pessoa já está na equipe ${place}, sem acesso. Ligue o acesso dela na lista.`,
        409,
      );
    }
    const open = team.openInvites.find((invite) => sameEmail(invite.email, email) && invite.storeId === store.id);
    if (open) assertCanManage(team, actor, store.id, [open.role]);
    else assertRoom(company, team);
    const inviteId = open?.id || makeServerId('inv');
    const updatedAt = FieldValue.serverTimestamp();
    if (open) tx.update(inviteRef(inviteId), { role, updatedAt });
    else {
      tx.set(inviteRef(inviteId), {
        email,
        organizationId: company.organization.id,
        storeId: store.id,
        storeName: store.name,
        role,
        active: true,
        createdByUid: actor.uid,
        createdAt: updatedAt,
        updatedAt,
      });
    }
    writeAudit(tx, store.id, actor, {
      action: 'CREATE_TEAM_INVITE',
      entityType: 'storeInvites',
      entityId: inviteId,
      summary: `Convite de ${ROLE_LABELS[role]} ${open ? 'atualizado' : 'criado'}.`,
    });
    return inviteId;
  });
}

/** Cancela o convite ou volta a valer um que foi cancelado antes de ser usado. */
export async function setInvite(store: StoreTenant, inviteId: string, isActive: boolean, actor: TeamActor): Promise<void> {
  const company = await loadCompany(store);
  await adminDb.runTransaction(async (tx) => {
    const [snap, team] = await Promise.all([tx.get(inviteRef(inviteId)), readTeam(company.organization.id, store.id, (query) => tx.get(query))]);
    assertCanManage(team, actor, store.id, []);
    const invite = snap.data() as StoredInvite | undefined;
    if (!invite || invite.storeId !== store.id) throw new OrderValidationError('INVITE_NOT_FOUND', 'Este convite não existe mais.', 404);
    assertCanManage(team, actor, store.id, [invite.role]);
    if (isActive) {
      if (invite.acceptedByUid || team.members.some((member) => member.inviteId === inviteId)) {
        throw new OrderValidationError('INVITE_USED', 'Este convite já foi usado. Para dar acesso de novo, crie outro.', 409);
      }
      if (isExpired(invite)) {
        throw new OrderValidationError('INVITE_EXPIRED', 'Este convite venceu. Crie um convite novo.', 409);
      }
      if (isStaff(invite.role)) {
        const existingMember = team.members.find((person) => sameEmail(person.email, invite.email) && isStaff(person.role));
        if (existingMember) {
          throw new OrderValidationError('TEAM_ALREADY_MEMBER', 'Esta pessoa já está na equipe da empresa.', 409);
        }
        const duplicate = team.openInvites.find((open) => open.id !== inviteId && open.storeId === store.id && sameEmail(open.email, invite.email));
        if (duplicate) {
          throw new OrderValidationError('INVITE_DUPLICATE', 'Já existe outro convite aberto para este e-mail nesta loja.', 409);
        }
        if (!team.openInvites.some((open) => open.id === inviteId)) assertRoom(company, team);
      }
    }
    tx.update(inviteRef(inviteId), { active: isActive, updatedAt: FieldValue.serverTimestamp() });
    writeAudit(tx, store.id, actor, {
      action: 'UPDATE_TEAM_INVITE',
      entityType: 'storeInvites',
      entityId: inviteId,
      summary: isActive ? 'Convite voltou a valer.' : 'Convite cancelado.',
    });
  });
}

/** Troca o perfil ou o acesso. Quem perde o acesso perde também os convites: um deles devolveria o acesso no login seguinte. */
export async function updateMember(store: StoreTenant, uid: string, patch: { role?: unknown; active?: unknown }, actor: TeamActor): Promise<void> {
  if (uid === actor.uid) throw new OrderValidationError('TEAM_SELF', 'Você não muda o seu próprio acesso. Peça a outro administrador da loja.', 409);
  const newRole = ([...STAFF_ROLES, 'customer'] as UserRole[]).find((option) => option === patch.role);
  if (patch.role !== undefined && !newRole) throw new OrderValidationError('TEAM_ROLE_INVALID', 'Escolha o perfil da pessoa na loja.');
  const company = await loadCompany(store);
  await adminDb.runTransaction(async (tx) => {
    const team = await readTeam(company.organization.id, store.id, (query) => tx.get(query));
    assertCanManage(team, actor, store.id, []);
    const member = team.members.find((person) => person.id === uid && person.storeId === store.id && isStaff(person.role));
    if (!member) throw new OrderValidationError('TEAM_MEMBER_NOT_FOUND', 'Esta pessoa não está mais na equipe desta loja.', 404);
    assertCanManage(team, actor, store.id, [member.role, newRole || member.role]);
    const next = { role: newRole || member.role, active: typeof patch.active === 'boolean' ? patch.active : member.active };
    const losesAdmin = member.active === true && member.role === 'admin' && !(next.active === true && next.role === 'admin');
    if (losesAdmin) {
      const otherActiveAdmins = team.members.filter((person) => person.id !== uid && person.active === true && person.role === 'admin');
      if (otherActiveAdmins.length === 0) {
        throw new OrderValidationError('TEAM_LAST_ADMIN', 'A empresa precisa manter pelo menos um administrador ativo.', 409);
      }
    }
    if (hasAccess(next) && !hasAccess(member)) assertRoom(company, team);

    const updatedAt = FieldValue.serverTimestamp();
    tx.update(adminDb.doc(`users/${uid}`), { ...next, updatedAt });
    if (!hasAccess(next)) {
      for (const invite of team.activeInvites) {
        if (sameEmail(invite.email, member.email)) tx.update(inviteRef(invite.id), { active: false, updatedAt });
      }
    }
    const changes = [
      ...(next.role !== member.role ? [`perfil de ${ROLE_LABELS[member.role]} para ${ROLE_LABELS[next.role]}`] : []),
      ...(next.active !== member.active ? [next.active ? 'acesso ligado' : 'acesso desligado'] : []),
    ];
    writeAudit(tx, store.id, actor, {
      action: 'CHANGE_USER_ROLE',
      entityType: 'users',
      entityId: uid,
      summary: `Acesso de uma pessoa da equipe: ${changes.join(' e ') || 'sem mudança'}.`,
    });
  });
}

/** Dá o acesso do convite a quem entrou com o e-mail dele. Cada convite vale uma vez. */
export async function acceptInvite(caller: DecodedIdToken, inviteId: string): Promise<UserProfile> {
  if (caller.super_admin === true) {
    throw new OrderValidationError('FORBIDDEN', 'Conta de administração geral não aceita convites de loja.', 403);
  }
  const email = normalizeEmail(caller.email || '');
  if (!caller.email_verified || !email) throw new OrderValidationError('EMAIL_NOT_VERIFIED', 'Confirme o seu e-mail antes de aceitar o convite.', 403);
  const found = (await inviteRef(inviteId).get()).data() as StoredInvite | undefined;
  if (!found || !sameEmail(found.email, email)) throw inviteGone();
  const storeSnap = await adminDb.doc(`stores/${found.storeId}`).get();
  if (!storeSnap.exists) throw inviteGone();
  const store = { ...storeSnap.data(), id: storeSnap.id } as StoreTenant;
  const company = await loadCompany(store);

  const userRef = adminDb.doc(`users/${caller.uid}`);
  return adminDb.runTransaction(async (tx) => {
    const [profileSnap, team] = await Promise.all([tx.get(userRef), readTeam(company.organization.id, store.id, (query) => tx.get(query))]);
    const profile = profileSnap.data() as UserProfile | undefined;
    const invite = team.activeInvites.find((open) => open.id === inviteId);
    const alreadyUsed = Boolean(invite?.acceptedByUid) || profile?.inviteId === inviteId || team.members.some((member) => member.inviteId === inviteId);
    if (!invite || isExpired(invite) || alreadyUsed) throw inviteGone();
    // Desligada de outra empresa, a pessoa pode entrar nesta. Desligada desta, só volta quando a loja ligar o acesso.
    const isFormerEmployeeElsewhere = profile?.active === false && !team.members.some((member) => member.id === caller.uid);
    if (profile && profile.role !== 'customer' && !isFormerEmployeeElsewhere) {
      throw new OrderValidationError('TEAM_ALREADY_STAFF', 'A sua conta já está na equipe de uma loja. O convite vale depois que ela tirar o seu acesso.', 409);
    }
    const { maxUsers } = computeEffectiveQuotas(company.subscription);
    if (isStaff(invite.role) && ((maxUsers !== -1 && team.peopleCount >= maxUsers) || team.peopleCount >= TEAM_CEILING)) {
      throw new OrderValidationError(
        'TEAM_FULL',
        `O plano da loja permite ${maxUsers !== -1 ? maxUsers : TEAM_CEILING} pessoas com acesso, e todas as vagas estão ocupadas. Fale com quem administra a loja.`,
        409,
      );
    }

    const now = FieldValue.serverTimestamp();
    const access = {
      uid: caller.uid,
      email,
      displayName: profile?.displayName || String(caller.name || email).slice(0, 120),
      role: invite.role,
      organizationId: company.organization.id,
      storeId: store.id,
      inviteId,
      active: true,
    };
    tx.set(userRef, { ...access, updatedAt: now, ...(profile ? {} : { createdAt: now }) }, { merge: true });
    for (const sent of team.activeInvites) {
      if (!sameEmail(sent.email, email)) continue;
      tx.update(inviteRef(sent.id), { active: false, updatedAt: now, ...(sent.id === inviteId ? { acceptedByUid: caller.uid, acceptedAt: now } : {}) });
    }
    writeAudit(tx, store.id, { uid: caller.uid, email, role: invite.role }, {
      action: 'ACCEPT_TEAM_INVITE',
      entityType: 'storeInvites',
      entityId: inviteId,
      summary: `Convite de ${ROLE_LABELS[invite.role]} aceito.`,
    });
    return { id: caller.uid, ...access };
  });
}
