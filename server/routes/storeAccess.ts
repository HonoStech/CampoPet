/** Quem está pedindo, em qual loja e com qual papel: a conferência que abre as rotas de uma loja. */
import type { DecodedIdToken } from 'firebase-admin/auth';
import type { UserRole } from '../../src/types/domain.ts';
import { adminDb, verifyBearerToken } from '../firebaseAdmin.ts';
import { FiscalError } from '../fiscalErrors.ts';
import type { CallerAccessResult, RequestWithCorrelation, RouteContext } from './routeContext.ts';

export interface StoreCaller {
  decoded: DecodedIdToken;
  access: CallerAccessResult;
}

/** `denied` diz o que a pessoa não pode fazer. */
export async function requireStoreAccess(
  ctx: RouteContext,
  req: RequestWithCorrelation,
  storeId: string,
  roles: readonly UserRole[],
  denied: string,
): Promise<StoreCaller> {
  if (!ctx.validIdRe.test(storeId)) throw new FiscalError(400, 'INVALID_STORE', 'ID de loja inválido.');
  const decoded = await verifyBearerToken(req.headers.authorization);
  const access = await ctx.resolveCallerAccess(decoded, storeId);
  if (!roles.includes(access.effectiveRole)) throw new FiscalError(403, 'FORBIDDEN', denied);
  return { decoded, access };
}

/** Quem assina uma ciência ou uma tabela, com o que o registro guarda. */
export interface SigningActor {
  uid: string;
  email: string;
  role: string;
  ip: string;
  userAgent: string;
  correlationId: string;
}

export async function readSigningActor(req: RequestWithCorrelation, { decoded, access }: StoreCaller, correlationId: string): Promise<SigningActor> {
  const profile = (await adminDb.doc(`users/${decoded.uid}`).get()).data() as { role?: string } | undefined;
  return {
    uid: decoded.uid,
    email: decoded.email || '',
    // O administrador da plataforma opera a loja de demonstração como dono, mas não aceita em nome dela.
    role: decoded.super_admin === true || profile?.role === 'super_admin' ? 'super_admin' : access.effectiveRole,
    ip: (req.ip || '').slice(0, 60),
    userAgent: (req.header('user-agent') || '').slice(0, 300),
    correlationId,
  };
}
