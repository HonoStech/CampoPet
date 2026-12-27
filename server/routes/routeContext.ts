import type { Request, Response } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import type { StoreTenant, UserRole } from '../../src/types/domain.ts';

export interface RequestWithCorrelation extends Request {
  correlationId?: string;
  rawBody?: Buffer;
}

export interface CallerAccessResult {
  effectiveRole: UserRole;
  displayName: string;
  store: StoreTenant;
}

export interface RouteContext {
  validIdRe: RegExp;
  validIdempotencyRe: RegExp;
  extractRequestOrigin: (req: Request) => string;
  sendErrorResponse: (
    res: Response,
    err: unknown,
    fallbackCode: string,
    fallbackMessage: string,
    correlationId: string,
  ) => void;
  resolveCallerAccess: (
    uid: string,
    email: string | undefined,
    emailVerified: boolean | undefined,
    storeId: string,
    /** Só para ver, pagar ou cancelar o plano: a loja suspensa não usa mais nada. */
    options?: { allowSuspended?: boolean },
  ) => Promise<CallerAccessResult>;
  requireSuperAdmin: (authorization: string | undefined) => Promise<DecodedIdToken>;
  resolveStorefrontCustomerAccess: (
    uid: string,
    email: string | undefined,
    emailVerified: boolean | undefined,
    storeId: string,
  ) => Promise<CallerAccessResult>;
  invalidatePublicCatalogCache: (storeId?: string) => void;
}
