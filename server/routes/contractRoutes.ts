/** Contratação pelo site, desistência, cancelamento e a tela do administrador geral que cuida disso. */
import type { Express, Request, Response } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { decodeSelection, quotePlan, readPlanSelection, type PlanPaymentMethod, type PlanSelection } from '../../src/lib/contracting.ts';
import { getSubscriptionPeriodState } from '../../src/lib/entitlements.ts';
import type { BillingIssue, ContractAcceptance, ServiceContract } from '../../src/types/domain.ts';
import { clientPort } from '../accessLog.ts';
import { closeIssue, listOpenIssues, readOpenIssue } from '../billingIssues.ts';
import { renderContractPdf } from '../contractPdf.ts';
import {
  changeAddon,
  contractForStore,
  contractNewStore,
  findOwnContract,
  giveUpContract,
  readContract,
  readContractAcceptance,
  termsToAccept,
  viewContract,
  type AcceptanceInput,
  type Signer,
} from '../contracting.ts';
import { contractingChecklist, loadContractingSettings, openProvider, requireOpenContracting, saveContractingSettings } from '../contractingSettings.ts';
import { buildContractTerms } from '../contractTerms.ts';
import { ensureOrganizationStateForStore } from '../entitlementGuard.ts';
import { verifyBearerToken } from '../firebaseAdmin.ts';
import { newCorrelationId } from '../logger.ts';
import { getMpSaasConfig } from '../mercadoPagoSaas.ts';
import { PaymentError } from '../paymentAdapters.ts';
import { refundIssue, requestAnnualEnd, requestWithdrawal, stopAutomaticCharge } from '../planCancellation.ts';
import { recordPlatformAction } from '../platformAudit.ts';
import { createBoundedRateLimiter } from '../rateLimiter.ts';
import { addonsForPlan, confirmSimulatedInvoice } from '../saasBilling.ts';
import type { RequestWithCorrelation, RouteContext } from './routeContext.ts';

const HOUR_MS = 3_600_000;

const paymentMethodOf = (raw: unknown): PlanPaymentMethod => (raw === 'cartao_recorrente' ? 'cartao_recorrente' : 'checkout_pro');

export function registerContractRoutes(app: Express, ctx: RouteContext): void {
  // Conta nova é de graça para criar, então o limite dela é menor que o de uma loja que já usa o sistema.
  const perAccount = createBoundedRateLimiter({ windowMs: HOUR_MS, maxPerWindow: 10 });
  const perAddress = createBoundedRateLimiter({ windowMs: HOUR_MS, maxPerWindow: 30 });
  const perStore = createBoundedRateLimiter({ windowMs: HOUR_MS, maxPerWindow: 60 });

  type Handler = (req: RequestWithCorrelation, correlationId: string) => Promise<Record<string, unknown>>;
  const route = (method: 'get' | 'post' | 'put', path: string, handler: Handler) =>
    app[method](path, async (req: RequestWithCorrelation, res: Response) => {
      const correlationId = req.correlationId || newCorrelationId();
      try {
        res.status(200).json({ ok: true, ...(await handler(req, correlationId)), correlationId });
      } catch (err) {
        ctx.sendErrorResponse(res, err, 'CONTRACT_ERROR', 'Não foi possível concluir o pedido. Tente de novo.', correlationId);
      }
    });

  const bodyOf = (req: Request) => (req.body || {}) as Record<string, unknown>;

  function requireWithinLimit(checks: Array<{ allowed: boolean }>): void {
    if (checks.some((check) => !check.allowed)) {
      throw new PaymentError(429, 'RATE_LIMITED', 'Muitos pedidos em pouco tempo. Aguarde uma hora e tente de novo.');
    }
  }

  async function requireAccount(req: Request): Promise<DecodedIdToken> {
    const decoded = await verifyBearerToken(req.headers.authorization);
    if (!decoded.email || !decoded.email_verified) {
      throw new PaymentError(403, 'EMAIL_NOT_VERIFIED', 'Entre com uma conta do Google com e-mail confirmado.');
    }
    return decoded;
  }

  function signerOf(req: Request, decoded: DecodedIdToken, correlationId: string): Signer {
    return {
      uid: decoded.uid,
      email: (decoded.email || '').trim().toLowerCase(),
      displayName: String(decoded.name || '').trim(),
      ip: req.ip || '',
      port: clientPort(req),
      userAgent: String(req.header('user-agent') || ''),
      correlationId,
    };
  }

  const requireSigner = async (req: Request, correlationId: string) => signerOf(req, await requireAccount(req), correlationId);

  /** Administrador da loja. A loja suspensa também entra: ela precisa ver o plano, pagar e cancelar. */
  async function requireOwner(req: RequestWithCorrelation, correlationId: string, storeId: string) {
    if (!ctx.validIdRe.test(storeId)) throw new PaymentError(400, 'INVALID_STORE_ID', 'Loja inválida.');
    const decoded = await requireAccount(req);
    const signer = signerOf(req, decoded, correlationId);
    const { effectiveRole, store, displayName } = await ctx.resolveCallerAccess(decoded, storeId, { allowSuspended: true });
    if (effectiveRole !== 'admin') {
      throw new PaymentError(403, 'FORBIDDEN', 'Só o proprietário da loja contrata, muda ou cancela o plano.');
    }
    const { organization, subscription } = await ensureOrganizationStateForStore(storeId, store, { skipUsageRead: true });
    return { signer: { ...signer, displayName: displayName || signer.displayName }, store, organization, subscription };
  }

  function requireSelection(selection: PlanSelection | null): PlanSelection {
    if (!selection) throw new PaymentError(400, 'INVALID_PLAN', 'Escolha um plano e o período antes de continuar.');
    return selection;
  }

  const returnOrigin = (req: Request) => getMpSaasConfig().appUrl || ctx.extractRequestOrigin(req);

  /** Contrato que a conta pode ver: o que ela mesma aceitou, ou o da loja que ela administra. */
  async function requireContract(req: RequestWithCorrelation, correlationId: string): Promise<ServiceContract> {
    const id = String(req.params.contractId || '');
    if (!ctx.validIdRe.test(id)) throw new PaymentError(400, 'INVALID_CONTRACT', 'Contrato inválido.');
    const decoded = await requireAccount(req);
    const contract = await readContract(id);
    if (contract.kind !== 'new_store' || contract.uid !== decoded.uid) {
      const access = await ctx.resolveCallerAccess(decoded, contract.storeId, { allowSuspended: true }).catch(() => null);
      if (access?.effectiveRole !== 'admin' || access.store.organizationId !== contract.organizationId) {
        throw new PaymentError(404, 'CONTRACT_NOT_FOUND', 'Contrato não encontrado.');
      }
    }
    return contract;
  }

  // ---------------------------------------------------------------- Página de planos (sem login)
  route('get', '/api/public/contracting', async () => {
    const provider = await openProvider();
    return { isOpen: provider !== null, provider };
  });

  route('get', '/api/public/contract-terms', async (req) => {
    const selection = requireSelection(decodeSelection(String(req.query.plan || '')));
    return { selection, quote: quotePlan(selection), terms: buildContractTerms(selection, 'checkout_pro', await requireOpenContracting()) };
  });

  // ---------------------------------------------------------------- Loja nova
  route('post', '/api/contracts', async (req, correlationId) => {
    const signer = await requireSigner(req, correlationId);
    // As duas contagens andam sempre: trocar de conta não zera a do endereço.
    requireWithinLimit([perAccount.checkAndRecord(signer.uid), perAddress.checkAndRecord(req.ip || 'unknown')]);
    const body = bodyOf(req);
    const { contractId, invoice, checkoutMode } = await contractNewStore({
      signer,
      selection: requireSelection(readPlanSelection(body)),
      company: body.company,
      acceptance: body as AcceptanceInput,
      returnOrigin: returnOrigin(req),
    });
    return { contractId, checkoutUrl: invoice.checkoutUrl, checkoutMode };
  });

  route('get', '/api/contracts/mine', async (req, correlationId) => {
    const signer = await requireSigner(req, correlationId);
    const contract = await findOwnContract(signer.uid);
    return { view: contract ? await viewContract(contract, correlationId) : null };
  });

  route('get', '/api/contracts/:contractId', async (req, correlationId) => ({
    view: await viewContract(await requireContract(req, correlationId), correlationId),
  }));

  route('post', '/api/contracts/:contractId/cancel', async (req, correlationId) => {
    const contract = await requireContract(req, correlationId);
    await giveUpContract(contract, correlationId);
    return { view: await viewContract(await readContract(contract.id), correlationId) };
  });

  // Só existe com a cobrança simulada, para testar o caminho inteiro sem dinheiro.
  route('post', '/api/contracts/:contractId/confirm-sandbox', async (req, correlationId) => {
    const contract = await requireContract(req, correlationId);
    await confirmSimulatedInvoice({ organizationId: contract.organizationId, invoiceId: contract.invoiceId });
    return { view: await viewContract(await readContract(contract.id), correlationId) };
  });

  const documentRoute = (path: string, load: (req: RequestWithCorrelation, correlationId: string) => Promise<ContractAcceptance>) =>
    app.get(path, async (req: RequestWithCorrelation, res: Response) => {
      const correlationId = req.correlationId || newCorrelationId();
      try {
        const acceptance = await load(req, correlationId);
        const pdf = await renderContractPdf(acceptance);
        const name = acceptance.kind === 'addon' ? 'adicional' : 'contrato';
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${name}-campopet-${acceptance.contractId}.pdf"`);
        res.status(200).end(pdf);
      } catch (err) {
        ctx.sendErrorResponse(res, err, 'CONTRACT_ERROR', 'Não foi possível gerar a cópia do contrato.', correlationId);
      }
    });

  documentRoute('/api/contracts/:contractId/document', async (req, correlationId) =>
    readContractAcceptance((await requireContract(req, correlationId)).id),
  );

  // ---------------------------------------------------------------- Loja que já usa o sistema
  route('get', '/api/billing/terms', async (req, correlationId) => {
    const { store, subscription } = await requireOwner(req, correlationId, String(req.query.storeId || ''));
    const selection = requireSelection(decodeSelection(String(req.query.plan || '')));
    return {
      selection,
      quote: quotePlan(selection),
      terms: await termsToAccept(subscription, store, selection, paymentMethodOf(req.query.method)),
    };
  });

  route('post', '/api/billing/checkout', async (req, correlationId) => {
    const body = bodyOf(req);
    const { signer, store, organization, subscription } = await requireOwner(req, correlationId, String(body.storeId || ''));
    requireWithinLimit([perStore.checkAndRecord(store.id)]);
    if (store.status === 'suspended' && subscription.status === 'active' && getSubscriptionPeriodState(subscription) === 'current') {
      // Com o plano em dia, a suspensão tem outro motivo, e pagar de novo não resolve.
      throw new PaymentError(403, 'STORE_SUSPENDED', 'A loja está suspensa por outro motivo, com o plano em dia. Fale com o CampoPet.');
    }
    const requested = readPlanSelection({ planId: body.targetPlanId, billingCycle: body.billingCycle });
    const selection = requireSelection(requested);
    const { contractId, invoice, checkoutMode } = await contractForStore({
      signer,
      store,
      organizationName: organization.name,
      subscription,
      selection: { ...selection, addons: addonsForPlan(selection.planId, body.addons, subscription.addons) },
      paymentMethod: paymentMethodOf(body.paymentMethod),
      acceptance: body as AcceptanceInput,
      returnOrigin: returnOrigin(req),
    });
    return { invoice, checkoutMode, contractId };
  });

  route('post', '/api/billing/addons', async (req, correlationId) => {
    const body = bodyOf(req);
    const { signer, store, organization, subscription } = await requireOwner(req, correlationId, String(body.storeId || ''));
    if (store.status === 'suspended') {
      throw new PaymentError(403, 'STORE_SUSPENDED', 'Com a loja suspensa, os adicionais não mudam. Resolva a suspensão primeiro.');
    }
    if (body.termHash !== undefined) requireWithinLimit([perStore.checkAndRecord(store.id)]);
    return {
      ...(await changeAddon({
        signer,
        store,
        organizationName: organization.name,
        subscription,
        addonId: body.addonId,
        delta: body.delta ?? 1,
        termHash: body.termHash,
      })),
    };
  });

  documentRoute('/api/billing/addon-orders/:invoiceId/document', async (req, correlationId) => {
    const { organization } = await requireOwner(req, correlationId, String(req.query.storeId || ''));
    const invoiceId = String(req.params.invoiceId || '');
    const acceptance = ctx.validIdRe.test(invoiceId) ? await readContractAcceptance(invoiceId) : null;
    if (acceptance?.kind !== 'addon' || acceptance.organizationId !== organization.id) {
      throw new PaymentError(404, 'CONTRACT_NOT_FOUND', 'Aceite não encontrado.');
    }
    return acceptance;
  });

  route('post', '/api/billing/withdraw', async (req, correlationId) => {
    const body = bodyOf(req);
    const { signer, organization } = await requireOwner(req, correlationId, String(body.storeId || ''));
    const invoiceId = String(body.invoiceId || '');
    if (!ctx.validIdRe.test(invoiceId)) throw new PaymentError(400, 'INVALID_INVOICE', 'Escolha o pagamento.');
    return requestWithdrawal({ organizationId: organization.id, invoiceId, uid: signer.uid, name: signer.displayName || signer.email, correlationId });
  });

  route('post', '/api/billing/cancel-recurrence', async (req, correlationId) => {
    const { organization } = await requireOwner(req, correlationId, String(bodyOf(req).storeId || ''));
    await stopAutomaticCharge(organization.id, correlationId);
    return {};
  });

  route('post', '/api/billing/end-annual', async (req, correlationId) => {
    const body = bodyOf(req);
    const { organization } = await requireOwner(req, correlationId, String(body.storeId || ''));
    return { endRequest: await requestAnnualEnd(organization.id, correlationId, { isPreview: body.preview === true }) };
  });

  // ---------------------------------------------------------------- Administrador geral
  /** O dono da plataforma lê o texto antes de abrir a contratação: o que falta aparece entre colchetes. */
  route('get', '/api/super-admin/contracting', async (req) => {
    await ctx.requireSuperAdmin(req.headers.authorization);
    const settings = await loadContractingSettings();
    const draft = Object.fromEntries(Object.entries(settings.provider).map(([key, value]) => [key, value || '[a preencher]']));
    const selection = decodeSelection(String(req.query.plan || '')) || { planId: 'essential', billingCycle: 'monthly', addons: {} };
    return {
      settings,
      checklist: contractingChecklist(settings),
      terms: buildContractTerms(selection, 'checkout_pro', { ...settings.provider, ...draft }),
      issues: await listOpenIssues(),
      webhookUrl: `${getMpSaasConfig().appUrl || ctx.extractRequestOrigin(req)}/api/webhooks/mercadopago`,
    };
  });

  route('put', '/api/super-admin/contracting', async (req) => {
    const actor = await ctx.requireSuperAdmin(req.headers.authorization);
    const settings = await saveContractingSettings(bodyOf(req), actor.uid);
    await recordPlatformAction(actor, {
      action: 'contracting.settings',
      entityType: 'platformSettings',
      entityId: 'contracting',
      summary: `Contratação pelo site ${settings.isEnabled ? 'aberta' : 'fechada'}; dados do prestador gravados`,
    });
    return { settings, checklist: contractingChecklist(settings) };
  });

  const issueRoute = (action: string, run: (issue: BillingIssue, correlationId: string) => Promise<void>) =>
    route('post', `/api/super-admin/billing-issues/:issueId/${action}`, async (req, correlationId) => {
      const actor = await ctx.requireSuperAdmin(req.headers.authorization);
      const id = String(req.params.issueId || '');
      const issue = ctx.validIdRe.test(id) ? await readOpenIssue(id) : null;
      if (!issue) throw new PaymentError(404, 'ISSUE_NOT_FOUND', 'Esta pendência já foi resolvida.');
      await run(issue, correlationId);
      await recordPlatformAction(actor, {
        action: `billing.issue_${action}`,
        entityType: 'billingIssue',
        entityId: id,
        summary: action === 'refund' ? 'Pagamento devolvido a quem pagou' : 'Pendência de cobrança marcada como resolvida',
      });
      return { issues: await listOpenIssues() };
    });
  issueRoute('refund', refundIssue);
  issueRoute('resolve', (issue) => closeIssue(issue.id));
}
