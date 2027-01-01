/** Contratação pelo site e troca de plano: confere o aceite, guarda a prova e abre a cobrança no Mercado Pago. */
import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { paymentMethodFor, quotePlan, worksInAStore, type PlanSelection } from '../src/lib/contracting.ts';
import { computeEffectiveQuotas } from '../src/lib/entitlements.ts';
import { isValidCnpj, normalizeCnpj } from '../src/lib/fiscalIdentifiers.ts';
import { PLAN_CATALOG } from '../src/lib/plans.ts';
import type {
  AddonTerms,
  BillingInvoice,
  ContractAcceptance,
  ContractCompany,
  ContractProvider,
  ContractTerms,
  ContractView,
  OrganizationSubscription,
  ServiceContract,
  StoreTenant,
  UserProfile,
} from '../src/types/domain.ts';
import { storesWithCnpj } from './contractProvisioning.ts';
import { openProvider, requireOpenContracting } from './contractingSettings.ts';
import { buildAddonTerms, buildContractTerms } from './contractTerms.ts';
import { adminDb } from './firebaseAdmin.ts';
import { cityUfLabel, requireMunicipio } from './municipios.ts';
import { isSimulatedInvoice } from './paidPurchases.ts';
import { PaymentError } from './paymentAdapters.ts';
import {
  addDemoAddon,
  assertBillingConfigured,
  assertNoNewAddonOnRenewal,
  cancelPendingInvoice,
  chargeAddon,
  createPlanCharge,
  priceAddonOrder,
  refreshPendingInvoice,
  removeAddon,
  writeInvoice,
  type CheckoutMode,
} from './saasBilling.ts';
import { closeCharge, hasActiveRecurrence, isEarlyRenewal } from './saasSettlement.ts';
import { makeServerId } from './serverIds.ts';
import { countSeats, readTeam } from './storeTeam.ts';

/** Um link com menos tempo que isto não vale a pena entregar de novo. */
const MIN_LINK_MS = 60 * 60_000;

export interface Signer {
  uid: string;
  email: string;
  displayName: string;
  ip: string;
  /** Porta de origem, quando a hospedagem informa. */
  port: string;
  userAgent: string;
  correlationId: string;
}

export interface AcceptanceInput {
  termHash?: unknown;
  confirmations?: unknown;
  declaredName?: unknown;
  jobTitle?: unknown;
}

/** De onde veio o aceite: conta, endereço, porta e navegador. */
const proofOf = (signer: Signer) => ({
  email: signer.email,
  emailVerified: true,
  ip: signer.ip.slice(0, 60),
  port: signer.port.slice(0, 10),
  userAgent: signer.userAgent.slice(0, 300),
  correlationId: signer.correlationId,
});

const oneLine = (raw: unknown, max: number) => String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

function readAcceptance(terms: ContractTerms, input: AcceptanceInput): { declaredName: string; jobTitle: string } {
  if (input.termHash !== terms.hash) {
    throw new PaymentError(409, 'TERMS_CHANGED', 'O texto do contrato mudou. Leia de novo antes de aceitar.');
  }
  const accepted = Array.isArray(input.confirmations) ? input.confirmations : [];
  if (accepted.length !== terms.confirmations.length || accepted.some((value) => value !== true)) {
    throw new PaymentError(422, 'ACCEPTANCE_REQUIRED', 'Marque todas as confirmações para continuar.');
  }
  const declaredName = oneLine(input.declaredName, 120);
  const jobTitle = oneLine(input.jobTitle, 80);
  if (!/^\S{2,}(\s+\S+)+$/.test(declaredName)) {
    throw new PaymentError(422, 'NAME_REQUIRED', 'Digite o seu nome completo.');
  }
  if (jobTitle.length < 2) throw new PaymentError(422, 'JOB_TITLE_REQUIRED', 'Informe o seu cargo na empresa.');
  return { declaredName, jobTitle };
}

interface OpenRequest {
  /** Uma cobrança de plano aberta por vez: por conta, na loja nova, ou por empresa, na loja que já existe. */
  lockId: string;
  signer: Signer;
  selection: PlanSelection;
  /** E-mail da conta do Mercado Pago que vai autorizar a cobrança automática. */
  payerEmail: string;
  organizationId: string;
  storeId: string;
  company: ContractCompany;
  returnOrigin: string;
  simulated: boolean;
  /** Aceite feito agora. Fica de fora na renovação do mesmo contrato. */
  accepted?: { kind: ServiceContract['kind']; terms: ContractTerms; declaredName: string; jobTitle: string };
  currentContractId?: string;
}

export interface OpenedCharge {
  contractId?: string;
  invoice: BillingInvoice;
  checkoutMode: CheckoutMode;
}

interface OpenLock {
  contractId?: string;
  organizationId: string;
  invoiceId: string;
  requestHash: string;
}

const lockRefOf = (lockId: string) => adminDb.doc(`contractLocks/${lockId}`);
const invoiceRefOf = (lock: Pick<OpenLock, 'organizationId' | 'invoiceId'>) =>
  adminDb.doc(`organizations/${lock.organizationId}/invoices/${lock.invoiceId}`);

async function readOpenCharge(lockId: string): Promise<{ lock: OpenLock; invoice: BillingInvoice } | null> {
  const lock = (await lockRefOf(lockId).get()).data() as OpenLock | undefined;
  if (!lock) return null;
  const invoice = (await invoiceRefOf(lock).get()).data() as BillingInvoice | undefined;
  return invoice?.status === 'pending' && !invoice.chainId ? { lock, invoice: { ...invoice, id: lock.invoiceId } } : null;
}

const opened = (contractId: string | undefined, invoice: BillingInvoice): OpenedCharge => ({
  contractId,
  // Cobrança automática já autorizada não tem mais o que pagar no link.
  invoice: invoice.cardAuthorizedAt ? { ...invoice, checkoutUrl: undefined } : invoice,
  checkoutMode: isSimulatedInvoice(invoice) ? 'sandbox_simulation' : 'mercadopago_live',
});

async function openCharge(request: OpenRequest): Promise<OpenedCharge> {
  const { selection, company, signer, accepted, organizationId, storeId } = request;
  // A forma de pagamento vem do período escolhido, nunca do que a tela mandou.
  const paymentMethod = paymentMethodFor(selection.billingCycle);
  const requestHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify([
        selection,
        paymentMethod,
        ...(paymentMethod === 'cartao_recorrente' ? [request.payerEmail] : []),
        company,
        // Outra pessoa, ou outro nome digitado, é outro aceite: a prova precisa dizer quem aceitou.
        accepted ? [accepted.terms.hash, signer.uid, accepted.declaredName, accepted.jobTitle] : request.currentContractId || '',
      ]),
    )
    .digest('hex');
  const canReuse = (open: Awaited<ReturnType<typeof readOpenCharge>>) =>
    open?.lock.requestHash === requestHash &&
    // Com o cartão já autorizado, um link novo criaria uma segunda cobrança. Recusada a cobrança, outro cartão pede outro link.
    (open.invoice.cardAuthorizedAt
      ? open.invoice.lastAttempt?.status !== 'rejected'
      : !open.invoice.checkoutExpiresAt || Date.parse(open.invoice.checkoutExpiresAt) - Date.now() > MIN_LINK_MS);

  // Dois cliques, ou a pessoa que fechou a aba e voltou: o pedido é o mesmo, então o link também é.
  const before = await readOpenCharge(request.lockId);
  if (before && canReuse(before)) return opened(before.lock.contractId, before.invoice);

  const contractId = accepted ? makeServerId('ctr') : request.currentContractId;
  const invoice = await createPlanCharge({
    organizationId,
    selection,
    payerEmail: request.payerEmail,
    contractId,
    // A loja nova volta para o acompanhamento do pedido; quem já usa o sistema volta para a tela do plano.
    returnUrl: `${request.returnOrigin}/?contratacao=${accepted?.kind === 'new_store' ? contractId : 'plano'}`,
    simulated: request.simulated,
    correlationId: signer.correlationId,
  });
  const lockRef = lockRefOf(request.lockId);
  const isMine = await adminDb
    .runTransaction(async (tx) => {
      const [lockSnap, sameCnpj] = await Promise.all([
        tx.get(lockRef),
        accepted?.kind === 'new_store' ? tx.get(storesWithCnpj(company.cnpj)) : null,
      ]);
      if ((lockSnap.data() as OpenLock | undefined)?.invoiceId !== (before ? before.lock.invoiceId : undefined) && lockSnap.exists) {
        const saved = lockSnap.data() as OpenLock;
        const other = (await tx.get(invoiceRefOf(saved))).data() as BillingInvoice | undefined;
        if (other?.status === 'pending' && !other.chainId) return false;
      }
      if (sameCnpj && !sameCnpj.empty) throw cnpjUnavailable();
      const now = new Date().toISOString();
      const quote = quotePlan(selection);
      if (accepted && contractId) {
        const { terms, declaredName, jobTitle } = accepted;
        const shared = {
          uid: signer.uid,
          organizationId,
          storeId,
          ...selection,
          monthlyBrl: quote.monthlyBrl,
          chargeBrl: quote.chargeBrl,
          company,
          invoiceId: invoice.id,
          termVersion: terms.version,
          termHash: terms.hash,
          acceptedAt: now,
        };
        const contract: ServiceContract = { id: contractId, kind: accepted.kind, status: 'awaiting_payment', ...shared };
        const acceptance: ContractAcceptance = {
          ...shared,
          contractId,
          termText: terms.text,
          annexText: terms.annex,
          confirmations: terms.confirmations,
          paymentMethod,
          declaredName,
          jobTitle,
          ...proofOf(signer),
          previousContractId: request.currentContractId || '',
        };
        tx.set(adminDb.doc(`contracts/${contractId}`), { ...contract, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
        tx.set(adminDb.doc(`contractAcceptances/${contractId}`), { ...acceptance, createdAt: FieldValue.serverTimestamp() });
      }
      writeInvoice(tx, invoice);
      const lock: OpenLock = { ...(contractId ? { contractId } : {}), organizationId, invoiceId: invoice.id, requestHash };
      tx.set(lockRef, lock);
      return true;
    })
    .catch(async (err: unknown) => {
      // Sem fatura gravada, o link pago não ativaria nada: fecha antes de devolver o erro.
      await closeCharge(invoice, signer.correlationId);
      throw err;
    });

  if (!isMine) {
    await closeCharge(invoice, signer.correlationId);
    const winner = await readOpenCharge(request.lockId);
    if (winner && canReuse(winner)) return opened(winner.lock.contractId, winner.invoice);
    throw new PaymentError(409, 'CONTRACT_IN_PROGRESS', 'Outro pedido acabou de ser aberto nesta conta. Atualize a página.');
  }
  if (before) await cancelPendingInvoice(before.invoice, 'replaced', signer.correlationId);
  return opened(contractId, invoice);
}

/** Não diz que o CNPJ é cliente: a resposta serviria para descobrir quem usa o sistema. */
const cnpjUnavailable = () =>
  new PaymentError(
    409,
    'CNPJ_UNAVAILABLE',
    'Não dá para seguir com este CNPJ pelo site. Se a loja já usa o CampoPet, peça um convite a quem administra. Se não usa, fale com a gente.',
  );

/** O Mercado Pago liga a cobrança automática ao e-mail da conta de quem paga, que pode não ser o e-mail de entrada. */
function readPayerEmail(raw: unknown, signer: Signer, selection: PlanSelection): string {
  const typed = String(raw ?? '').trim().toLowerCase();
  if (!typed || paymentMethodFor(selection.billingCycle) !== 'cartao_recorrente') return signer.email;
  if (typed.length > 254 || !/^[^\s@<>"(),;:]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(typed)) {
    throw new PaymentError(422, 'INVALID_PAYER_EMAIL', 'Confira o e-mail da conta do Mercado Pago.');
  }
  return typed;
}

function readCompany(raw: unknown, signer: Signer): ContractCompany {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof ContractCompany, unknown>>;
  const legalName = oneLine(value.legalName, 120);
  const storeName = oneLine(value.storeName, 120) || legalName;
  const cnpj = normalizeCnpj(String(value.cnpj ?? ''));
  const contactPhone = oneLine(value.contactPhone, 30);
  const digits = contactPhone.replace(/\D/g, '').length;
  if (legalName.length < 3) throw new PaymentError(422, 'INVALID_COMPANY', 'Informe a razão social da empresa.');
  if (!isValidCnpj(cnpj)) throw new PaymentError(422, 'INVALID_CNPJ', 'O CNPJ informado não é válido. Confira os números.');
  if (digits < 10 || digits > 13) throw new PaymentError(422, 'INVALID_PHONE', 'Informe um telefone com DDD.');
  const city = requireMunicipio(value.cityCode);
  return {
    legalName,
    storeName,
    cnpj,
    uf: city.uf,
    cityCode: city.code,
    cityUf: cityUfLabel(city),
    contactPhone,
    ownerName: signer.displayName.slice(0, 120) || signer.email,
    ownerEmail: signer.email,
  };
}

/** Contrata uma loja nova. A empresa e a loja só são criadas quando o pagamento é confirmado. */
export async function contractNewStore(params: {
  signer: Signer;
  selection: PlanSelection;
  company: unknown;
  payerEmail?: unknown;
  acceptance: AcceptanceInput;
  returnOrigin: string;
}): Promise<OpenedCharge> {
  const { signer, selection } = params;
  const provider = await requireOpenContracting();
  const { simulated } = assertBillingConfigured();
  const terms = buildContractTerms(selection, provider);
  const accepted = { kind: 'new_store' as const, terms, ...readAcceptance(terms, params.acceptance) };
  const company = readCompany(params.company, signer);
  const payerEmail = readPayerEmail(params.payerEmail, signer, selection);

  const profile = (await adminDb.doc(`users/${signer.uid}`).get()).data() as Partial<UserProfile> | undefined;
  if (worksInAStore(profile)) {
    throw new PaymentError(
      409,
      'ACCOUNT_HAS_STORE',
      profile?.role === 'admin'
        ? 'Esta conta já tem loja no CampoPet. Entre no sistema e contrate em Meu Plano & Uso.'
        : 'Esta conta já é usada em outra loja. Entre com outra conta do Google para contratar.',
    );
  }
  if (!(await storesWithCnpj(company.cnpj).get()).empty) throw cnpjUnavailable();

  return openCharge({
    lockId: signer.uid,
    signer,
    selection,
    payerEmail,
    organizationId: makeServerId('org'),
    storeId: makeServerId('loja'),
    company,
    returnOrigin: params.returnOrigin,
    simulated,
    accepted,
  });
}

/** Dados do contrato em vigor que já tem este mesmo texto aceito. */
async function hasAcceptedSameTerms(subscription: OrganizationSubscription, termHash: string): Promise<boolean> {
  if (!subscription.contractId) return false;
  const contract = (await adminDb.doc(`contracts/${subscription.contractId}`).get()).data() as ServiceContract | undefined;
  return contract?.status === 'active' && contract.termHash === termHash;
}

/**
 * A empresa já passa do limite do plano menor: pagar deixaria a equipe sem poder convidar ninguém, sem saber por quê.
 * Renovar o mesmo limite continua valendo, e a loja suspensa também passa: sem acesso às telas, ela não teria como ajustar.
 */
async function assertUsageFits(subscription: OrganizationSubscription, store: StoreTenant, selection: PlanSelection): Promise<void> {
  if (store.status === 'suspended') return;
  const now = computeEffectiveQuotas(subscription);
  const next = computeEffectiveQuotas({ ...selection, status: 'active' });
  const shrinks = (from: number, to: number) => to !== -1 && (from === -1 || to < from);
  const [team, stores] = await Promise.all([
    shrinks(now.maxUsers, next.maxUsers) ? readTeam(subscription.organizationId, store.id) : null,
    shrinks(now.maxStores, next.maxStores) ? adminDb.collection('stores').where('organizationId', '==', subscription.organizationId).get() : null,
  ]);
  const people = team ? countSeats(team) : 0;
  const openStores = stores ? stores.docs.filter((d) => d.data().status !== 'suspended').length : 0;
  const problems = [
    ...(people > next.maxUsers && team
      ? [`aceita até ${next.maxUsers} pessoas, e a empresa tem ${people}, contando os convites em aberto. Desligue acessos ou cancele convites em Configurações`]
      : []),
    ...(openStores > next.maxStores && stores
      ? [`aceita ${next.maxStores === 1 ? '1 loja' : `até ${next.maxStores} lojas`}, e a empresa tem ${openStores}. Inclua o adicional de loja no pedido`]
      : []),
  ];
  if (problems.length > 0) {
    throw new PaymentError(409, 'PLAN_TOO_SMALL', `O plano ${PLAN_CATALOG[selection.planId].name} ${problems.join('. Ele também ')}, ou escolha outro plano.`);
  }
}

/** Quem presta o serviço, para cobrar uma loja que já existe. Com a contratação fechada, ninguém é cobrado. */
async function requireProviderToCharge(): Promise<ContractProvider> {
  const provider = await openProvider();
  if (provider) return provider;
  throw new PaymentError(
    503,
    'CONTRACTING_NOT_CONFIGURED',
    'O pagamento do plano pelo site ainda não está aberto, porque os termos de uso não foram publicados. Nada foi cobrado. Fale com o CampoPet.',
  );
}

/** Com a cobrança automática ativa, pagar de novo o mesmo plano anual cobraria duas vezes, mesmo depois de uma recusa: o Mercado Pago ainda tenta. */
function assertNotRenewedByItself(subscription: OrganizationSubscription, selection: PlanSelection): void {
  if (selection.billingCycle !== 'annual' || !hasActiveRecurrence(subscription)) return;
  const { status, planId, billingCycle } = subscription;
  if (status !== 'active' || planId !== selection.planId || billingCycle !== selection.billingCycle) return;
  if (subscription.renewalDeclinedAt || !isEarlyRenewal(subscription, selection.planId, selection.billingCycle)) {
    throw new PaymentError(
      409,
      'OLD_RECURRENCE_ACTIVE',
      'O Mercado Pago ainda pode cobrar o cartão antigo. Para não pagar duas vezes, use "Pagar com outro cartão" em Meu Plano & Uso, que cancela a cobrança antiga antes.',
    );
  }
  throw new PaymentError(
    409,
    'RENEWS_BY_ITSELF',
    'Este plano já se renova sozinho, na cobrança automática. Não precisa pagar de novo.',
  );
}

/** Termo que a loja precisa aceitar antes de pagar; nulo quando já aceitou o mesmo texto e na demonstração. */
export async function termsToAccept(
  subscription: OrganizationSubscription,
  store: StoreTenant,
  selection: PlanSelection,
): Promise<ContractTerms | null> {
  if (store.isDemo) return null;
  assertNotRenewedByItself(subscription, selection);
  await assertUsageFits(subscription, store, selection);
  assertNoNewAddonOnRenewal(subscription, selection);
  const terms = buildContractTerms(selection, await requireProviderToCharge());
  return (await hasAcceptedSameTerms(subscription, terms.hash)) ? null : terms;
}

async function companyOf(store: StoreTenant, organizationName: string): Promise<ContractCompany> {
  const fiscal = (await adminDb.doc(`stores/${store.id}/settings/fiscal`).get()).data() as
    | { razaoSocial?: string; uf?: string; cityCode?: string }
    | undefined;
  return {
    legalName: fiscal?.razaoSocial || organizationName,
    storeName: store.name,
    cnpj: normalizeCnpj(store.cnpj),
    uf: fiscal?.uf || '',
    cityCode: fiscal?.cityCode || '',
    cityUf: store.cityUf,
    contactPhone: store.contactPhone || '',
    ownerName: store.ownerName,
    ownerEmail: store.ownerEmail,
  };
}

/** Contrata, renova ou troca o plano de uma loja que já usa o sistema. */
export async function contractForStore(params: {
  signer: Signer;
  store: StoreTenant;
  organizationName: string;
  subscription: OrganizationSubscription;
  selection: PlanSelection;
  payerEmail?: unknown;
  acceptance: AcceptanceInput;
  returnOrigin: string;
}): Promise<OpenedCharge> {
  const { store, subscription, selection, signer } = params;
  const { simulated } = assertBillingConfigured(store);
  const terms = await termsToAccept(subscription, store, selection);
  const accepted = terms ? { kind: 'plan_change' as const, terms, ...readAcceptance(terms, params.acceptance) } : undefined;
  return openCharge({
    lockId: subscription.organizationId,
    signer,
    selection,
    payerEmail: readPayerEmail(params.payerEmail, signer, selection),
    organizationId: subscription.organizationId,
    storeId: store.id,
    company: await companyOf(store, params.organizationName),
    returnOrigin: params.returnOrigin,
    simulated,
    accepted,
    currentContractId: subscription.contractId,
  });
}

export interface AddonChange {
  subscription: OrganizationSubscription;
  /** Ainda sem cobrança: o resumo que o proprietário precisa ler e confirmar. */
  terms?: AddonTerms;
  invoice?: BillingInvoice;
  checkoutMode?: CheckoutMode;
}

/**
 * Liga ou desliga um adicional. Ligar no meio do período pede duas idas: a primeira devolve o resumo com o valor;
 * a segunda, com o código do resumo lido, guarda o aceite e gera o Pix.
 */
export async function changeAddon(params: {
  signer: Signer;
  store: StoreTenant;
  organizationName: string;
  subscription: OrganizationSubscription;
  addonId: unknown;
  delta: unknown;
  termHash: unknown;
}): Promise<AddonChange> {
  const { signer, store, subscription } = params;
  const request = { store, subscription, addonId: params.addonId, correlationId: signer.correlationId };
  if (params.delta === -1) return { subscription: await removeAddon(request) };
  if (params.delta !== 1) throw new PaymentError(400, 'INVALID_ADDON', 'Adicional ou quantidade inválida.');
  if (store.isDemo) return { subscription: await addDemoAddon(request) };
  await requireProviderToCharge();

  const order = priceAddonOrder(request);
  const terms = buildAddonTerms(order, subscription, hasActiveRecurrence(subscription));
  if (params.termHash === undefined) return { subscription, terms };
  if (params.termHash !== terms.hash) {
    throw new PaymentError(409, 'TERMS_CHANGED', 'O valor ou o texto do pedido mudou. Confira de novo antes de confirmar.');
  }
  const company = await companyOf(store, params.organizationName);
  const charge = await chargeAddon({
    order,
    store,
    subscription,
    payerEmail: signer.email,
    correlationId: signer.correlationId,
    writeProof: (batch, invoice) => {
      const acceptance: ContractAcceptance = {
        kind: 'addon',
        contractId: invoice.id,
        uid: signer.uid,
        organizationId: subscription.organizationId,
        storeId: store.id,
        planId: subscription.planId,
        billingCycle: subscription.billingCycle,
        addons: { [order.def.id]: 1 },
        monthlyBrl: order.def.monthlyPriceBrl,
        chargeBrl: order.amountBrl,
        company,
        invoiceId: invoice.id,
        termVersion: terms.version,
        termHash: terms.hash,
        acceptedAt: new Date().toISOString(),
        termText: terms.text,
        annexText: '',
        confirmations: [terms.confirmation],
        paymentMethod: 'pix',
        declaredName: signer.displayName || signer.email,
        jobTitle: 'Proprietário / Admin (perfil no sistema)',
        ...proofOf(signer),
        previousContractId: subscription.contractId || '',
      };
      batch.set(adminDb.doc(`contractAcceptances/${invoice.id}`), { ...acceptance, createdAt: FieldValue.serverTimestamp() });
    },
  });
  return { subscription, ...charge };
}

export async function readContract(contractId: string): Promise<ServiceContract> {
  const contract = (await adminDb.doc(`contracts/${contractId}`).get()).data() as ServiceContract | undefined;
  if (!contract) throw new PaymentError(404, 'CONTRACT_NOT_FOUND', 'Contrato não encontrado.');
  return { ...contract, id: contractId };
}

export async function readContractAcceptance(contractId: string): Promise<ContractAcceptance> {
  const acceptance = (await adminDb.doc(`contractAcceptances/${contractId}`).get()).data() as ContractAcceptance | undefined;
  if (!acceptance) throw new PaymentError(404, 'CONTRACT_NOT_FOUND', 'Contrato não encontrado.');
  return acceptance;
}

/** Pedido aberto pela conta, para quem fechou a aba e voltou. */
export async function findOwnContract(uid: string): Promise<ServiceContract | null> {
  const lock = (await lockRefOf(uid).get()).data() as OpenLock | undefined;
  return lock?.contractId ? readContract(lock.contractId).catch(() => null) : null;
}

/** Situação do contrato e do pagamento. Com o pagamento em aberto, pergunta ao Mercado Pago antes de responder. */
export async function viewContract(contract: ServiceContract, correlationId: string): Promise<ContractView> {
  const invoiceRef = invoiceRefOf(contract);
  const read = async () => ({ ...((await invoiceRef.get()).data() as BillingInvoice), id: contract.invoiceId });
  let invoice = await read();
  if (invoice.status === 'pending') {
    // Sem resposta do Mercado Pago, a tela mostra o que está gravado e tenta de novo na próxima consulta.
    await refreshPendingInvoice(invoice, correlationId).catch(() => undefined);
    invoice = await read();
  }
  const current = invoice.status === 'pending' ? contract : await readContract(contract.id);
  const invite = current.status === 'active' && current.kind === 'new_store' ? await adminDb.doc(`storeInvites/inv_${current.storeId}`).get() : null;
  return {
    contract: current,
    payment: {
      status: invoice.status,
      amountBrl: invoice.amountBrl,
      // Com a cobrança automática já autorizada, abrir o link de novo não paga nada.
      checkoutUrl: invoice.status === 'pending' && !invoice.cardAuthorizedAt ? invoice.checkoutUrl : undefined,
      checkoutExpiresAt: invoice.checkoutExpiresAt,
      lastAttempt: invoice.lastAttempt,
      cardAuthorizedAt: invoice.cardAuthorizedAt,
      isSimulated: isSimulatedInvoice(invoice),
    },
    hasPendingInvite: (invite?.data() as { active?: boolean } | undefined)?.active === true,
  };
}

/** Desiste de um pedido que ainda não foi pago. */
export async function giveUpContract(contract: ServiceContract, correlationId: string): Promise<boolean> {
  const invoice = (await invoiceRefOf(contract).get()).data() as BillingInvoice | undefined;
  return invoice ? cancelPendingInvoice({ ...invoice, id: contract.invoiceId }, 'gave_up', correlationId) : false;
}

export async function listContracts(organizationId: string): Promise<ServiceContract[]> {
  // Ordenar no banco pediria um índice próprio. O limite alto só protege a consulta: nenhuma loja aceita 500 contratos.
  const found = await adminDb.collection('contracts').where('organizationId', '==', organizationId).limit(500).get();
  return found.docs
    .map((doc) => ({ ...(doc.data() as ServiceContract), id: doc.id }))
    .sort((a, b) => b.acceptedAt.localeCompare(a.acceptedAt))
    .slice(0, 50);
}
