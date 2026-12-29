import type { Request, Response } from 'express';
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
    isSuperAdminOrOptions?: boolean | { allowSuspended?: boolean },
  ) => Promise<CallerAccessResult>;
  resolveStorefrontCustomerAccess: (
    uid: string,
    email: string | undefined,
    emailVerified: boolean | undefined,
    storeId: string,
    isSuperAdminClaim?: boolean,
  ) => Promise<CallerAccessResult>;
  requireSuperAdmin: (authorization?: string) => Promise<{ uid: string; email: string }>;
  invalidatePublicCatalogCache: (storeId?: string) => void;
}
