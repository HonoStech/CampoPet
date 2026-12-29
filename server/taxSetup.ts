/**
 * Tabela de impostos da loja: a primeira configuração, a prévia do que muda e o ajuste de um produto ou de um NCM.
 * Cada versão fica guardada em `taxSetupVersions`, que ninguém altera nem apaga.
 */
import crypto from 'node:crypto';
import { FieldValue, type DocumentReference, type Firestore, type Transaction } from 'firebase-admin/firestore';
import { getCalendarDateSaoPaulo } from '../src/lib/fiscalAutomation.ts';
import { formatCnpj } from '../src/lib/fiscalIdentifiers.ts';
import { officialIbsCbsRates } from '../src/lib/ibsCbsRates.ts';
import { cleanTaxChoice, cleanTaxSetupDraft, digitsOf, MAX_NCM_RULES, percentLabel, resolveItemTaxes } from '../src/lib/itemTaxes.ts';
import { auditTaxes, joinTaxTable, taxTableImpact } from '../src/lib/taxTable.ts';
import type { Product, TaxAudit, TaxChoiceScope, TaxSetup, TaxSetupPreview, TaxSetupStatus } from '../src/types/domain.ts';
import { readAcceptance } from './fiscalConsent.ts';
import { loadFiscalContext, storeTaxSetup, type FiscalContext } from './fiscalContext.ts';
import { FiscalError } from './fiscalErrors.ts';
import type { SigningActor } from './routes/storeAccess.ts';

const PRODUCTS_PER_COMMIT = 200;
const REVIEW_AFTER_MS = 183 * 86_400_000;
const REGIME_TEXT = { mei: 'MEI', simples_nacional: 'Simples Nacional', regime_regular: 'regime regular (lucro presumido ou real)' };
const CHANGED = 'A tabela ou os dados da loja mudaram depois desta prévia. Confira de novo antes de confirmar.';

const settingsRef = (db: Firestore, storeId: string) => db.doc(`stores/${storeId}/settings/fiscal`);
const productsRef = (db: Firestore, storeId: string) => db.collection(`stores/${storeId}/products`);

async function loadProducts(db: Firestore, storeId: string): Promise<Product[]> {
  return (await productsRef(db, storeId).get()).docs.map((d) => ({ ...(d.data() as Product), id: d.id }));
}

export interface TaxDraftInput {
  draft: unknown;
  /** Os produtos já cadastrados também passam a seguir a tabela. */
  includeExisting: boolean;
}

/** Confere as respostas e monta o que o proprietário vai assinar. */
function openDraft(ctx: FiscalContext, input: TaxDraftInput): { next: TaxSetup; problems: string[]; confirmations: string[]; hash: string } {
  const { draft, problems } = cleanTaxSetupDraft(input.draft, ctx.taxRegime);
  const store = { cnpj: ctx.issuer.cnpj, uf: ctx.uf, regime: ctx.taxRegime };
  if (!store.cnpj || !store.uf) problems.unshift('Preencha antes o CNPJ e o município da loja na aba "Empresa e certificado".');
  const { newProducts, accountantName, accountantCrc } = draft;
  const confirmations = [
    `Sou responsável pela loja ${ctx.issuer.razaoSocial || 'sem razão social'}, CNPJ ${store.cnpj ? formatCnpj(store.cnpj) : 'não informado'}, e o regime ${REGIME_TEXT[store.regime]} é o que consta na Receita Federal e na SEFAZ de ${store.uf || 'estado não informado'}.`,
    accountantName
      ? `A tabela foi conferida pelo contador ${accountantName}, CRC ${accountantCrc}.`
      : 'A tabela foi conferida pela própria loja, sem contador.',
    ...(store.regime === 'simples_nacional'
      ? ['A empresa não passou do limite de faturamento do Simples para o ICMS (sublimite) e não escolheu pagar o IBS e a CBS separados da guia do Simples (DAS).']
      : []),
    ...(input.includeExisting ? ['Os produtos já cadastrados passam a seguir a tabela, no lugar dos códigos digitados.'] : []),
    ...(newProducts.active
      ? [`Produto novo que chega em nota do fornecedor entra à venda sozinho, com ${percentLabel(newProducts.markupPercent)} sobre o custo.`]
      : []),
    ...(store.regime === 'regime_regular' && draft.excludeIbsCbsFromIcmsBase
      ? [
          `Optei por excluir IBS e CBS da base de cálculo do ICMS a partir de 01/03/2027${
            draft.icmsBaseProcessNumber ? ` (processo ${draft.icmsBaseProcessNumber})` : ''
          }, ciente de que a posição das secretarias estaduais de Fazenda é pela inclusão e que a empresa assume a responsabilidade fiscal por essa escolha.`,
        ]
      : []),
    'Autorizo o CampoPet a usar esta tabela nas notas da loja a partir de agora. Produto ou nota sem um dado obrigatório fica parado até a loja responder. Aviso para conferir com o contador não para a nota. A empresa continua responsável pelos impostos.',
  ];
  const version = (ctx.settings.taxSetup?.version ?? 0) + 1;
  const signed = JSON.stringify({ version, store, draft, includeExisting: input.includeExisting, confirmations });
  const hash = crypto.createHash('sha256').update(signed).digest('hex');
  return { next: { ...draft, ...store, version, confirmedAt: '', confirmedByName: '', reviewBy: '', hash }, problems, confirmations, hash };
}

export async function previewTaxSetup(db: Firestore, storeId: string, input: TaxDraftInput): Promise<TaxSetupPreview> {
  const [ctx, products] = await Promise.all([loadFiscalContext(db, storeId), loadProducts(db, storeId)]);
  const { next, problems, confirmations, hash } = openDraft(ctx, input);
  return { problems, confirmations, hash, impact: taxTableImpact(products, storeTaxSetup(ctx).setup, next, input.includeExisting) };
}

export async function readTaxSetupStatus(db: Firestore, storeId: string): Promise<TaxSetupStatus> {
  const [ctx, products] = await Promise.all([loadFiscalContext(db, storeId), loadProducts(db, storeId)]);
  const { setup, problem } = storeTaxSetup(ctx);
  return {
    setup,
    problem,
    isReviewDue: Boolean(setup?.reviewBy) && Date.parse(String(setup?.reviewBy)) <= Date.now(),
    store: { razaoSocial: ctx.issuer.razaoSocial, cnpj: ctx.issuer.cnpj, uf: ctx.uf, regime: ctx.taxRegime },
    impact: setup && !problem ? taxTableImpact(products, setup, setup, false) : null,
  };
}

export async function readTaxAudit(db: Firestore, storeId: string): Promise<TaxAudit> {
  const [ctx, products] = await Promise.all([loadFiscalContext(db, storeId), loadProducts(db, storeId)]);
  const { setup, problem } = storeTaxSetup(ctx);
  return auditTaxes(products, setup, problem, ctx.taxRegime);
}

interface VersionRecord {
  action: 'confirmed' | 'ncm_rule';
  summary: string;
  signature?: { confirmations: string[]; declaredName: string; includeExisting: boolean };
}

/** Troca a tabela inteira e guarda a versão. Falha se outra pessoa a mudou no meio. */
async function writeSetup(
  db: Firestore,
  tx: Transaction,
  storeId: string,
  setup: TaxSetup,
  actor: SigningActor,
  record: VersionRecord,
  preloadedSettings?: FirebaseFirestore.DocumentSnapshot,
): Promise<void> {
  const ref = settingsRef(db, storeId);
  const settings = preloadedSettings ?? (await tx.get(ref));
  const saved = (settings.data() as { taxSetup?: TaxSetup } | undefined)?.taxSetup;
  if ((saved?.version ?? 0) + 1 !== setup.version) throw new FiscalError(409, 'FISCAL_CONSENT_TERM_CHANGED', CHANGED);
  const change = { taxSetup: setup, updatedAt: FieldValue.serverTimestamp() };
  if (settings.exists) tx.update(ref, change);
  else tx.set(ref, change);
  const { summary, ...details } = record;
  tx.set(db.doc(`stores/${storeId}/taxSetupVersions/${setup.version}`), { ...details, version: setup.version, setup, ...actor, createdAt: FieldValue.serverTimestamp() });
  writeAudit(db, tx, storeId, actor, { action: `fiscal.tax_setup.${record.action}`, entityType: 'fiscalSettings', entityId: `v${setup.version}`, summary });
}

function writeAudit(
  db: Firestore,
  tx: Transaction,
  storeId: string,
  actor: SigningActor,
  entry: { action: string; entityType: string; entityId: string; summary: string },
): void {
  tx.set(db.doc(`stores/${storeId}/auditLogs/aud_${crypto.randomUUID().slice(0, 12)}`), {
    ...entry,
    summary: entry.summary.slice(0, 240),
    actorUid: actor.uid,
    actorEmail: actor.email.slice(0, 160),
    actorRole: actor.role,
    createdAt: FieldValue.serverTimestamp(),
  });
}

function assertOwner(actor: SigningActor): void {
  if (actor.role !== 'admin') {
    throw new FiscalError(403, 'FISCAL_TAX_OWNER_ONLY', 'Só o proprietário da loja confirma a tabela de impostos ou muda a regra de um NCM.');
  }
}

/** Vai por partes. Se parar no meio, confirmar de novo continua de onde ficou: quem já entrou na tabela não muda. */
async function joinProducts(db: Firestore, storeId: string, setup: TaxSetup): Promise<number> {
  const refs: DocumentReference[] = (await productsRef(db, storeId).get()).docs.filter((d) => d.data().taxByTable !== true).map((d) => d.ref);
  let joinedCount = 0;
  while (refs.length > 0) {
    const chunk = refs.splice(0, PRODUCTS_PER_COMMIT);
    joinedCount += await db.runTransaction(async (tx) => {
      let count = 0;
      for (const doc of await tx.getAll(...chunk)) {
        const product = doc.data() as Product | undefined;
        const joined = product && !product.taxByTable ? joinTaxTable(product, setup) : null;
        if (!joined || 'outside' in joined) continue;
        tx.update(doc.ref, { ...joined.fields, taxChoice: joined.fields.taxChoice ?? FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() });
        count += 1;
      }
      return count;
    });
  }
  return joinedCount;
}

/** O proprietário confirma a tabela que acabou de conferir. */
export async function confirmTaxSetup(
  db: Firestore,
  input: TaxDraftInput & { storeId: string; termHash?: string; confirmations?: unknown; declaredName?: string; actor: SigningActor },
): Promise<{ joinedCount: number }> {
  const { storeId, actor, includeExisting } = input;
  assertOwner(actor);
  const { next, problems, confirmations, hash } = openDraft(await loadFiscalContext(db, storeId), input);
  if (problems.length > 0) throw new FiscalError(422, 'FISCAL_TAX_SETUP_INVALID', problems.join(' '));
  const declaredName = readAcceptance({ hash, confirmations }, input, CHANGED);
  const now = Date.now();
  const setup: TaxSetup = {
    ...next,
    confirmedAt: new Date(now).toISOString(),
    confirmedByName: declaredName,
    reviewBy: new Date(now + REVIEW_AFTER_MS).toISOString(),
  };
  await db.runTransaction((tx) =>
    writeSetup(db, tx, storeId, setup, actor, {
      action: 'confirmed',
      summary: `Tabela de impostos, versão ${setup.version}, confirmada por ${declaredName}.`,
      signature: { confirmations, declaredName, includeExisting },
    }),
  );
  return { joinedCount: includeExisting ? await joinProducts(db, storeId, setup) : 0 };
}

/** Muda os impostos de um produto, de todos os que têm o mesmo NCM ou devolve o produto aos códigos digitados. */
export async function setProductTaxes(
  db: Firestore,
  input: { storeId: string; productId: string; scope: TaxChoiceScope; choice: unknown; ncm?: string; actor: SigningActor },
): Promise<void> {
  const { storeId, productId, scope, actor } = input;
  if (scope === 'ncm') assertOwner(actor);
  const ctx = await loadFiscalContext(db, storeId);
  const { setup, problem } = storeTaxSetup(ctx);
  if (!setup || problem) throw new FiscalError(409, 'FISCAL_TAX_SETUP_REQUIRED', `${problem} O proprietário faz isso em Hub Fiscal > Impostos.`);
  const ref = productsRef(db, storeId).doc(productId);

  await db.runTransaction(async (tx) => {
    const [productSnap, settingsSnap] = await Promise.all([
      tx.get(ref),
      scope === 'ncm' ? tx.get(settingsRef(db, storeId)) : Promise.resolve(null),
    ]);
    const product = productSnap.data() as Product | undefined;
    if (!product) throw new FiscalError(404, 'PRODUCT_NOT_FOUND', 'Este produto não existe mais. Atualize a tela.');
    const audit = (summary: string) =>
      writeAudit(db, tx, storeId, actor, { action: `fiscal.tax_choice.${scope}`, entityType: 'product', entityId: productId, summary });

    if (scope === 'digitado') {
      // Os campos do cadastro recebem o que a tabela calculava: a nota só muda quando alguém editar os códigos.
      const taxes = resolveItemTaxes(product, setup);
      const lost = [taxes.situation === '20' && 'a redução da base do ICMS (CST 20)', taxes.fcpPercent && 'a alíquota do fundo de pobreza (FCP)', taxes.cBenef && 'o código de benefício fiscal (cBenef)'].filter(Boolean);
      if (ctx.taxRegime === 'regime_regular' && lost.length > 0) {
        throw new FiscalError(
          422,
          'FISCAL_TAX_CHOICE_INVALID',
          `Este produto precisa seguir a tabela: o cadastro digitado não guarda ${lost.join(' nem ')}.`,
        );
      }
      const official = ctx.taxRegime === 'regime_regular' ? officialIbsCbsRates(getCalendarDateSaoPaulo()) : undefined;
      const orRemove = (percent: number | undefined) => percent ?? FieldValue.delete();
      tx.update(ref, {
        taxByTable: false,
        csosn: taxes.situation,
        cfop: taxes.cfop,
        cest: taxes.cest,
        origin: taxes.origin,
        ibsCbsClass: taxes.ibsCbsClass,
        monofasicoPisCofins: taxes.pisCofins === 'monofasico',
        icmsPercent: orRemove(taxes.icmsPercent),
        pisPercent: orRemove(taxes.pisPercent),
        cofinsPercent: orRemove(taxes.cofinsPercent),
        ibsPercent: orRemove(official && official.ibsState + official.ibsCity),
        cbsPercent: orRemove(official?.cbs),
        updatedAt: FieldValue.serverTimestamp(),
      });
      audit(`${product.name}: voltou a usar os impostos digitados no cadastro.`);
      return;
    }

    const ncm = digitsOf(input.ncm || product.ncm);
    const { choice, problems } = cleanTaxChoice(input.choice ?? {}, ncm, ctx.taxRegime);
    if (problems.length > 0) throw new FiscalError(422, 'FISCAL_TAX_CHOICE_INVALID', problems.join(' '));
    const hasChoice = Object.keys(choice).length > 0;
    // Quem entra agora na tabela leva do cadastro só a prova do ICMS-ST. O resto do ajuste é o que a pessoa enviou.
    const joined = product.taxByTable ? null : joinTaxTable({ ...product, ncm }, setup);
    const facts = joined && 'fields' in joined ? joined.fields : { taxByTable: true };
    const own = scope === 'produto' && hasChoice ? { ncm, ...choice } : undefined;
    if (scope === 'ncm') {
      const saved = (settingsSnap?.data() as { taxSetup?: TaxSetup } | undefined)?.taxSetup;
      if (!saved) throw new FiscalError(409, 'FISCAL_TAX_SETUP_REQUIRED', 'Confirme a tabela de impostos antes de criar uma regra por NCM.');
      const ncmRules = [...saved.ncmRules.filter((rule) => rule.ncm !== ncm), ...(hasChoice ? [{ ncm, ...choice }] : [])];
      if (ncmRules.length > MAX_NCM_RULES) throw new FiscalError(422, 'FISCAL_TAX_CHOICE_INVALID', `A tabela aceita até ${MAX_NCM_RULES} regras por NCM.`);
      await writeSetup(
        db,
        tx,
        storeId,
        { ...saved, ncmRules, version: saved.version + 1 },
        actor,
        {
          action: 'ncm_rule',
          summary: hasChoice ? `Impostos do NCM ${ncm} ajustados em todos os produtos.` : `Regra do NCM ${ncm} retirada da tabela de impostos.`,
        },
        settingsSnap ?? undefined,
      );
    }
    tx.update(ref, { ...facts, ncm, taxChoice: own ?? FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() });
    if (scope === 'produto') audit(`${product.name}: ${hasChoice ? 'impostos ajustados só neste produto' : 'segue a tabela de impostos da loja'}.`);
  });
}
