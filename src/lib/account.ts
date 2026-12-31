/** Conta de quem entrou: cadastro, convites e saída. Traz o banco junto, então só baixa quando há alguém na conta. */
import type { User } from 'firebase/auth';
import { collection, doc, limit, query, serverTimestamp, setDoc, updateDoc, where } from 'firebase/firestore';
import type { UserProfile, UserRole } from '../types/domain.ts';
import { acceptInviteViaServer } from './apiClient.ts';
import { invalidateStoreCatalogCache } from './catalogCache.ts';
import { classifyError } from './errorHandling.ts';
import { db, handleFirestoreError, logOut, OperationType } from './firebase.ts';
import { clearOfflineSnapshots } from './offlineDb.ts';
import { forgetPushDevice } from './pushNotifications.ts';
import { trackedGetDoc, trackedGetDocs } from './queryMetrics.ts';
import { clearStoreLists } from './storeLists.ts';
import { normalizeEmail } from './utils.ts';

export interface Account {
  user: User;
  profile: UserProfile;
  /** Por que o convite desta pessoa não foi aceito. */
  inviteError: string | null;
}

const SUPER_ADMIN = { role: 'super_admin' as const, storeId: '', inviteId: '', active: true };

async function readAccount(user: User): Promise<Omit<Account, 'user'>> {
  let inviteError: string | null = null;
  const email = normalizeEmail(user.email || '');
  const token = await user.getIdTokenResult().catch(() => null);
  const hasSuperAdminClaim = token?.claims.super_admin === true && user.emailVerified;

  // O convite vale uma vez, e quem confere é o servidor.
  const acceptOpenInvite = async (usedInviteId: string): Promise<UserProfile | null> => {
    if (!email || !user.emailVerified) return null;
    const invites = await trackedGetDocs(
      query(collection(db, 'storeInvites'), where('email', '==', email), where('active', '==', true), limit(10)),
      'authProfile',
    );
    for (const invite of invites.docs) {
      if (invite.get('active') !== true || invite.id === usedInviteId) continue;
      try {
        const { profile } = await acceptInviteViaServer(invite.id);
        inviteError = null;
        return profile;
      } catch (err) {
        inviteError = classifyError(err).userMessage;
      }
    }
    return null;
  };

  const userRef = doc(db, 'users', user.uid);
  const snap = await trackedGetDoc(userRef, 'authProfile');

  if (!snap.exists()) {
    const invited = hasSuperAdminClaim ? null : await acceptOpenInvite('');
    if (invited) return { profile: invited, inviteError };
    const created = {
      uid: user.uid,
      email,
      displayName: user.displayName || email || (hasSuperAdminClaim ? 'Administrador Geral' : 'Usuário'),
      ...(hasSuperAdminClaim ? SUPER_ADMIN : { role: 'customer' as const, storeId: '', inviteId: '', active: true }),
    };
    await setDoc(userRef, { ...created, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
    return { profile: { id: user.uid, ...created }, inviteError };
  }

  const raw = snap.data() as Partial<UserProfile>;
  const profile: UserProfile = {
    id: snap.id,
    uid: raw.uid || user.uid,
    email: raw.email || email,
    displayName: raw.displayName || user.displayName || email,
    role: (raw.role as UserRole) || 'customer',
    storeId: raw.storeId || '',
    inviteId: raw.inviteId || '',
    active: raw.active ?? true,
  };
  if (hasSuperAdminClaim && profile.active && (profile.role !== 'super_admin' || profile.storeId !== '')) {
    // O token guardado vale até 1 hora depois de o acesso ser tirado. Só um token novo confirma a permissão.
    const fresh = await user.getIdTokenResult(true).catch(() => null);
    if (fresh?.claims.super_admin === true) {
      await updateDoc(userRef, { ...SUPER_ADMIN, updatedAt: serverTimestamp() });
      return { profile: { ...profile, ...SUPER_ADMIN }, inviteError };
    }
    return { profile, inviteError };
  }
  if (profile.role === 'customer' || !profile.active) {
    return { profile: (await acceptOpenInvite(profile.inviteId)) ?? profile, inviteError };
  }
  return { profile, inviteError };
}

export async function loadAccount(user: User): Promise<Account> {
  try {
    return { user, ...(await readAccount(user)) };
  } catch (err) {
    return handleFirestoreError(err, OperationType.GET, `users/${user.uid}`);
  }
}

export async function leaveAccount(): Promise<void> {
  await forgetPushDevice();
  await logOut();
}

/** Depois da saída: o que era da conta sai da memória e do aparelho, menos as vendas ainda não enviadas. */
export async function forgetAccountData(): Promise<void> {
  invalidateStoreCatalogCache();
  clearStoreLists();
  await clearOfflineSnapshots();
}
