/** Equipe: convites, perfis e acesso, para o dono e o gerente, e a aceitação do convite por quem foi convidado. */
import type { Express, Response } from 'express';
import { OrderValidationError } from '../../src/lib/orderDomain.ts';
import { ROLES_WITH } from '../../src/lib/permissions.ts';
import type { UserRole } from '../../src/types/domain.ts';
import { verifyBearerToken } from '../firebaseAdmin.ts';
import { newCorrelationId } from '../logger.ts';
import { acceptInvite, inviteMember, setInvite, updateMember, type TeamActor } from '../storeTeam.ts';
import type { RequestWithCorrelation, RouteContext } from './routeContext.ts';
import { readSigningActor, requireStoreAccess } from './storeAccess.ts';

export function registerTeamRoutes(app: Express, ctx: RouteContext): void {
  const base = '/api/stores/:storeId/team';
  async function openRequest(req: RequestWithCorrelation) {
    const storeId = String(req.params.storeId || '').trim();
    const { decoded, access } = await requireStoreAccess(ctx, req, storeId, ROLES_WITH.team, 'Só o proprietário e o gerente mudam a equipe.');
    const { uid, email, role } = await readSigningActor(req, { decoded, access }, req.correlationId || '');
    const actor: TeamActor = { uid, email, role: role as UserRole };
    return { store: access.store, actor, body: (req.body || {}) as Record<string, unknown> };
  }

  app.post(`${base}/invites`, async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const { store, actor, body } = await openRequest(req);
      res.status(201).json({ ok: true, inviteId: await inviteMember(store, { email: body.email, role: body.role }, actor), correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'TEAM_INVITE_ERROR', 'Não foi possível criar o convite.', correlationId);
    }
  });

  app.put(`${base}/invites/:inviteId`, async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const { store, actor, body } = await openRequest(req);
      if (typeof body.active !== 'boolean') {
        throw new OrderValidationError('TEAM_INVITE_ACTIVE_INVALID', 'Informe se o convite deve ficar ativo ou cancelado.', 400);
      }
      await setInvite(store, readId(req.params.inviteId), body.active, actor);
      res.status(200).json({ ok: true, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'TEAM_INVITE_ERROR', 'Não foi possível mudar o convite.', correlationId);
    }
  });

  app.put(`${base}/members/:uid`, async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const { store, actor, body } = await openRequest(req);
      await updateMember(store, readId(req.params.uid), { role: body.role, active: body.active }, actor);
      res.status(200).json({ ok: true, correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'TEAM_MEMBER_ERROR', 'Não foi possível mudar o acesso.', correlationId);
    }
  });

  app.post('/api/team/accept-invite', async (req: RequestWithCorrelation, res: Response) => {
    const correlationId = req.correlationId || newCorrelationId();
    try {
      const caller = await verifyBearerToken(req.headers.authorization);
      const body = (req.body || {}) as Record<string, unknown>;
      res.status(200).json({ ok: true, profile: await acceptInvite(caller, readId(body.inviteId)), correlationId });
    } catch (err) {
      ctx.sendErrorResponse(res, err, 'TEAM_ACCEPT_ERROR', 'Não foi possível aceitar o convite.', correlationId);
    }
  });

  /** Um código que não serve de endereço no banco cai no "não existe", como qualquer outro desconhecido. */
  function readId(value: unknown): string {
    const id = String(value || '').trim();
    return ctx.validIdRe.test(id) ? id : 'invalido';
  }
}
