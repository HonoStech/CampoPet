/**
 * Entrada das compras no estoque. Um caminho só para a nota que chega contra o CNPJ, o botão do Hub Fiscal e o XML
 * que a loja importa. O que a nota não prova vira pergunta: a rotina automática espera a loja responder.
 */
import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { buildInboundAcceptanceNotificationPayload, inferUfFromAccessKey } from '../src/lib/fiscalAutomation.ts';
import { normalizeCnpj, normalizeNfeAccessKey } from '../src/lib/fiscalIdentifiers.ts';
import { isTaxCollected } from '../src/lib/ibsCbsRates.ts';
import { describeItemTaxes, digitsOf, productItemTaxes, resolveItemTaxes, ST_FROM_OLD_RECORD, TAX_GROUPS, taxGroupsForNcm, type ItemTaxes } from '../src/lib/itemTaxes.ts';
import { parseNfeSupplierXml, type ParsedNfeDocument, type ParsedNfeItem } from '../src/lib/nfeXmlParser.ts';
import {
  closesWithNoteTotal,
  costJumpQuestion,
  FACTOR_PLACES,
  isWeight,
  purchaseCostBrl,
  readPurchaseTaxes,
  resolveStockUnits,
  resolveStockWeight,
  sameBarcode,
  stockBarcode,
  type PurchaseTaxes,
} from '../src/lib/purchaseItem.ts';
import { roundCost } from '../src/lib/stockCost.ts';
import { computeMarginPercent, isBatchExpired, NO_EXPIRY_DATE } from '../src/lib/utils.ts';
import type { InboundDfeDocument, InboundStockItem, Product, ProductVariant, PurchaseAnswer, PurchasePreview } from '../src/types/domain.ts';
import { adminDb } from './firebaseAdmin.ts';
import { storeTaxSetup, type FiscalContext } from './fiscalContext.ts';
import { FiscalError } from './fiscalErrors.ts';
import { captureScope } from './inboundNotices.ts';
import { isOrdinaryPurchase } from './sefaz/inboundXml.ts';
import { categoriesRef, categoryForPurchase, toCategories } from './storeCategories.ts';
import { stripUndefined } from './stripUndefined.ts';

/** Respostas com que a loja diz que a compra não é dela ou não aconteceu. */
export const REFUSED_MANIFEST = new Set(['desconhecimento', 'nao_realizada']);
const MAX_LISTED = 200;

export interface PurchaseNote {
  accessKey: string;
  parsed: ParsedNfeDocument;
  xml: string;
  /** Registro da nota captada na SEFAZ; `null` quando a loja importou o arquivo antes de ela chegar. */
  inboundId: string | null;
  isCaptured: boolean;
}

export interface PurchaseActor {
  uid: string;
  name: string;
  /** A nota entra pela rotina que o proprietário ligou, sem ninguém da loja pedir. */
  isAutomatic?: boolean;
}

/** O que a loja já fez com este item deste fornecedor. */
interface SupplierItem {
  variantId: string;
  /** Por embalagem vendida (UN, CX): código de barras e, se alguém da loja respondeu, quantas unidades vêm nela. */
  packages: Record<string, { gtin: string; units?: number }>;
}
const packageOf = (link: SupplierItem | undefined, item: ParsedNfeItem) => link?.packages[item.unit.toUpperCase()];

/** As mesmas leituras servem à prévia e à gravação, que as faz dentro da transação. */
interface Reader {
  query(query: FirebaseFirestore.Query): Promise<FirebaseFirestore.QuerySnapshot>;
  docs(refs: FirebaseFirestore.DocumentReference[]): Promise<FirebaseFirestore.DocumentSnapshot[]>;
}
const fromDb: Reader = { query: (query) => query.get(), docs: async (refs) => (refs.length ? adminDb.getAll(...refs) : []) };
const fromTransaction = (tx: FirebaseFirestore.Transaction): Reader => ({
  query: (query) => tx.get(query),
  docs: async (refs) => (refs.length ? tx.getAll(...refs) : []),
});

const round = (value: number, places: number) => Math.round((value + Number.EPSILON) * 10 ** places) / 10 ** places;
const hashOf = (text: string, size: number) => crypto.createHash('sha256').update(text).digest('hex').slice(0, size);
const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const isCatalogued = (ncm: string) => digitsOf(ncm).length === 8;

/** O código de barras pode estar gravado com ou sem os zeros à esquerda. */
function barcodeForms(raw: string): string[] {
  const digits = digitsOf(raw);
  if (digits.length < 8) return [];
  const bare = digits.replace(/^0+/, '');
  return [digits, ...[8, 12, 13, 14].filter((size) => size >= bare.length).map((size) => bare.padStart(size, '0'))];
}

interface Catalog {
  variants: Map<string, ProductVariant>;
  products: Map<string, Product>;
  byBarcode: ProductVariant[];
  bySku: ProductVariant[];
  byName: ProductVariant[];
  links: (SupplierItem | undefined)[];
  linkRefs: FirebaseFirestore.DocumentReference[];
}

async function loadCatalog(reader: Reader, storeId: string, parsed: ParsedNfeDocument, answers: Map<number, PurchaseAnswer>): Promise<Catalog> {
  const store = adminDb.doc(`stores/${storeId}`);
  const variantsRef = store.collection('productVariants');
  const toVariant = (snap: FirebaseFirestore.DocumentSnapshot) => ({ ...(snap.data() as Omit<ProductVariant, 'id'>), id: snap.id });
  const find = async (field: string, values: string[]) => {
    const unique = [...new Set(values.filter(Boolean))];
    const chunks = Array.from({ length: Math.ceil(unique.length / 30) }, (_, i) => unique.slice(i * 30, (i + 1) * 30));
    const found = await Promise.all(chunks.map((chunk) => reader.query(variantsRef.where(field, 'in', chunk))));
    return found.flatMap((snap) => snap.docs.map(toVariant));
  };
  const supplier = parsed.supplierCnpj || parsed.supplierName;
  const linkRefs = parsed.items.map((item) => store.collection('supplierItems').doc(hashOf(`${supplier}:${item.supplierCode || item.gtin || item.name}`, 32)));
  const [byBarcode, bySku, byName, linkSnaps] = await Promise.all([
    find('barcode', parsed.items.flatMap((item) => [...barcodeForms(item.gtin), ...barcodeForms(item.unitGtin)])),
    find('sku', parsed.items.flatMap(({ supplierCode: code }) => [code, code.toUpperCase(), code.toLowerCase()].map((form) => form.slice(0, 50)))),
    find('productName', parsed.items.map((item) => item.name.trim().slice(0, 140))),
    // Duas linhas da nota podem trazer o mesmo código do fornecedor.
    reader.docs([...new Map(linkRefs.map((ref) => [ref.path, ref])).values()]),
  ]);
  const linkByPath = new Map(linkSnaps.map((snap) => [snap.ref.path, snap.data() as SupplierItem | undefined]));
  const links = linkRefs.map((ref) => linkByPath.get(ref.path));

  const variants = new Map([...byBarcode, ...bySku, ...byName].map((variant) => [variant.id, variant]));
  const named = [...links.map((link) => link?.variantId), ...[...answers.values()].map((answer) => answer.target)];
  const absent = [...new Set(named)].filter((id): id is string => Boolean(id) && id !== 'new' && id !== 'skip' && !variants.has(id!));
  for (const snap of await reader.docs(absent.map((id) => variantsRef.doc(id)))) if (snap.exists) variants.set(snap.id, toVariant(snap));

  const productIds = [...new Set([...variants.values()].map((variant) => variant.productId))].filter(Boolean);
  const productSnaps = await reader.docs(productIds.map((id) => store.collection('products').doc(id)));
  const products = new Map(productSnaps.filter((snap) => snap.exists).map((snap) => [snap.id, { ...(snap.data() as Omit<Product, 'id'>), id: snap.id }]));
  return { variants, products, byBarcode, bySku, byName, links, linkRefs };
}

/** Lotes na unidade da loja. O arredondamento passa de um lote ao seguinte, para a soma fechar com o que chegou. */
function splitLots(item: ParsedNfeItem, factor: number): { lots: PlannedItem['lots']; units: number } {
  let received = 0;
  let counted = 0;
  const lots = item.batches.map((lot) => {
    received += lot.quantity * factor;
    const quantity = round(received - counted, 3);
    counted = round(counted + quantity, 3);
    return { batchCode: lot.batchCode.slice(0, 60), expiresAt: lot.expiresAt || NO_EXPIRY_DATE, quantity };
  });
  const filled = lots.filter((lot) => lot.quantity > 0);
  return filled.length > 0 ? { lots: filled, units: counted } : { lots: [{ ...lots[0], quantity: 0.001 }], units: 0.001 };
}

/** Um produto desativado só recebe a compra quando não há outro ativo igual. */
function preferActive(found: ProductVariant[]): ProductVariant[] {
  const active = found.filter((variant) => variant.active);
  return active.length > 0 ? active : found;
}

/** Produto da loja que recebe o item. Sem certeza, devolve o palpite com a pergunta. */
function matchItem(item: ParsedNfeItem, link: SupplierItem | undefined, catalog: Catalog, supplierName: string): { variant?: ProductVariant; question?: string } {
  for (const code of [item.gtin, item.unitGtin].filter(Boolean)) {
    const [first, ...others] = preferActive(catalog.byBarcode.filter((variant) => sameBarcode(variant.barcode, code)));
    if (first) return { variant: first, question: others.length > 0 ? `Mais de um produto da loja usa o código de barras ${code}. Qual deles é "${item.name}"?` : undefined };
  }
  const linked = link && catalog.variants.get(link.variantId);
  const knownGtin = packageOf(link, item)?.gtin;
  // O fornecedor pode reaproveitar o código em outro produto: o código de barras mostra.
  if (linked && !(knownGtin && item.gtin && !sameBarcode(knownGtin, item.gtin))) return { variant: linked };

  const isPossible = (variant: ProductVariant) => !variant.barcode || !(item.gtin || item.unitGtin);
  const [bySku, ...otherSkus] = preferActive(catalog.bySku.filter((variant) => isPossible(variant) && sameText(variant.sku, item.supplierCode)));
  if (bySku) {
    const isSameSupplier = sameText(catalog.products.get(bySku.productId)?.supplier ?? '', supplierName);
    return { variant: bySku, question: isSameSupplier && otherSkus.length === 0 ? undefined : `O código ${item.supplierCode} do fornecedor é igual ao de "${bySku.productName}". "${item.name}" é este produto?` };
  }
  const [byName, ...otherNames] = preferActive(catalog.byName.filter((variant) => isPossible(variant) && sameText(variant.productName, item.name)));
  if (byName) return { variant: byName, question: otherNames.length > 0 ? `Qual variação de "${item.name}" chegou nesta nota?` : undefined };
  return {};
}

interface PlannedItem {
  index: number;
  item: ParsedNfeItem;
  isSkipped: boolean;
  variant?: ProductVariant;
  product?: Product;
  unitsPerPackage: number;
  isConfirmed: boolean;
  isSealed: boolean;
  lots: { batchCode: string; expiresAt: string; quantity: number }[];
  units: number;
  costBrl: number;
  facts: PurchaseTaxes;
  taxes: ItemTaxes | null;
  question?: string;
  notices: string[];
}

export interface PurchasePlan {
  items: PlannedItem[];
  warnings: string[];
  catalog: Catalog;
  categories: ReturnType<typeof toCategories>;
}

export const planQuestions = (plan: PurchasePlan): string[] => [...plan.warnings, ...plan.items.map((entry) => entry.question ?? '')].filter(Boolean);

function planItem(ctx: FiscalContext, note: PurchaseNote, catalog: Catalog, index: number, answer: PurchaseAnswer | undefined): PlannedItem {
  const { parsed } = note;
  const item = parsed.items[index];
  const link = catalog.links[index];
  const { setup, problem } = storeTaxSetup(ctx);
  const validSetup = problem ? null : setup;

  const chosen = answer && answer.target !== 'new' && answer.target !== 'skip' ? catalog.variants.get(answer.target) : undefined;
  if (answer && !chosen && answer.target !== 'new' && answer.target !== 'skip') {
    throw new FiscalError(409, 'PURCHASE_PRODUCT_GONE', `O produto escolhido para "${item.name}" não existe mais. Escolha outro.`);
  }
  const match = answer ? { variant: chosen } : matchItem(item, link, catalog, parsed.supplierName);
  const { variant } = match;
  const product = variant && catalog.products.get(variant.productId);

  const confirmedFactor = variant && link?.variantId === variant.id ? packageOf(link, item)?.units : undefined;
  const { factor, question: unitsQuestion } = answer
    ? { factor: answer.unitsPerPackage, question: undefined }
    : variant?.isBulk
      ? resolveStockWeight(item, confirmedFactor)
      : resolveStockUnits(item, { barcode: variant?.barcode, confirmedFactor, packWeightKg: variant?.packWeightKg, isInStore: Boolean(variant) });
  const { lots, units } = splitLots(item, factor);

  const group = taxGroupsForNcm(item.ncm)[0] ?? null;
  const facts = readPurchaseTaxes(item, { supplierUf: parsed.supplierUf || inferUfFromAccessKey(note.accessKey) || ctx.uf, storeUf: ctx.uf, group });
  const taxes = product
    ? productItemTaxes({ ...product, ...(facts.stPaid === undefined ? {} : { stPaid: facts.stPaid, stPaidFrom: '' }) }, validSetup, ctx.taxRegime)
    : validSetup && resolveItemTaxes({ ncm: item.ncm, cest: facts.cest, origin: facts.origin, stPaid: facts.stPaid }, validSetup);
  const costBrl = purchaseCostBrl(item, {
    regime: ctx.taxRegime,
    profit: validSetup?.profit,
    issuedAt: parsed.issuedAt,
    hasPisCofinsCredit: taxes?.pisCofins === 'tributado',
  });
  const stChange = product?.stPaid !== undefined && facts.stPaid !== undefined && facts.stPaid !== product.stPaid;
  const isSoldAsStPaid = taxes?.situation === '500' || taxes?.situation === '60';
  const followsNote = product && productItemTaxes(product, validSetup, ctx.taxRegime)?.situation !== taxes?.situation;
  const saleText = followsNote ? 'A venda passa a seguir esta nota' : `A venda continua ${isSoldAsStPaid ? 'como ICMS já pago' : 'com o ICMS normal'}, como a loja definiu`;
  const isOtherOrigin = product && facts.origin && product.origin && facts.origin !== product.origin;
  const isOtherNcm = product && isCatalogued(product.ncm) && isCatalogued(item.ncm) && digitsOf(product.ncm) !== digitsOf(item.ncm);
  return {
    index,
    item,
    isSkipped: answer?.target === 'skip',
    variant,
    product,
    unitsPerPackage: factor,
    isConfirmed: Boolean(answer),
    isSealed: factor !== 1 || answer?.isSealed === true,
    lots,
    units,
    costBrl,
    facts,
    taxes,
    // Quem respondeu já conferiu o custo: perguntar de novo deixaria a compra fora do estoque para sempre.
    question: match.question ?? unitsQuestion ?? (variant && !answer && !confirmedFactor ? costJumpQuestion(item, costBrl / units, variant.costPrice) : undefined),
    notices: [
      ...(isOtherNcm ? [`A nota traz o NCM ${digitsOf(item.ncm)} e o cadastro tem ${digitsOf(product.ncm)}. Confira com o contador qual é o certo.`] : []),
      ...(stChange ? [`A compra anterior veio ${facts.stPaid ? 'sem' : 'com'} ICMS-ST pago, e esta veio ${facts.stPaid ? 'com' : 'sem'}. ${saleText}. Confira com o contador.`] : []),
      ...(!stChange && facts.stPaid === false && isSoldAsStPaid ? ['Esta compra veio sem ICMS-ST, mas a loja definiu este produto como ICMS já pago, e a venda sai sem ICMS. Confira com o contador.'] : []),
      ...(isOtherOrigin ? [`A nota traz a origem ${facts.origin} (nacional ou importado) e o cadastro tem ${product.origin}. Isso muda o ICMS da venda para outro estado. Confira.`] : []),
      ...facts.notices,
      ...(taxes?.notices ?? []),
      ...(taxes?.missing.length ? [`Para a nota de venda sair, falta ${taxes.missing.join(' e ')}.`] : []),
    ],
  };
}

export const otherOperationWarning = (xml: string) =>
  isOrdinaryPurchase(xml) ? '' : 'Esta nota tem item que não é compra comum, como bonificação, devolução, remessa, transferência ou combustível para uso da loja.';

async function planPurchase(reader: Reader, ctx: FiscalContext, note: PurchaseNote, answers: PurchaseAnswer[]): Promise<PurchasePlan> {
  const { parsed, xml } = note;
  const byIndex = new Map(answers.map((answer) => [answer.itemIndex, answer]));
  const [catalog, categories] = await Promise.all([
    loadCatalog(reader, ctx.storeId, parsed, byIndex),
    reader.query(categoriesRef(adminDb, ctx.storeId)),
  ]);
  const warnings = [
    otherOperationWarning(xml),
    parsed.items.every((item) => item.countsInTotal) ? '' : 'Esta nota tem item que não soma no total, como brinde.',
    closesWithNoteTotal(parsed.items, parsed.issuedAt, parsed.totalsBrl) ? '' : 'A soma dos itens não fecha com o total da nota. Confira os valores com o documento do fornecedor.',
    note.isCaptured || ctx.isDemo || !ctx.issuer.cnpj || parsed.destinationCnpj ? '' : 'Esta nota não foi emitida para o CNPJ da loja.',
    note.isCaptured || ctx.isDemo || parsed.isAuthorized ? '' : 'O arquivo não traz a autorização da SEFAZ. Confira se a nota é válida antes de lançar.',
  ].filter(Boolean);
  return {
    items: parsed.items.map((_, index) => planItem(ctx, note, catalog, index, byIndex.get(index))),
    warnings,
    catalog,
    categories: toCategories(categories.docs),
  };
}

type Standing = 'open' | 'in_stock' | 'refused' | 'canceled' | 'being_answered';

/** Em que pé está a nota: quem já entrou, foi recusada ou espera a SEFAZ não entra. */
async function readStanding(
  reader: Reader,
  storeId: string,
  note: PurchaseNote,
  integrationLockRef: FirebaseFirestore.DocumentReference,
): Promise<{ standing: Standing; isMarked: boolean }> {
  const inboundRefs = note.inboundId ? [adminDb.doc(`stores/${storeId}/fiscalInbound/${note.inboundId}`)] : [];
  const [[lock, inbound], entries] = await Promise.all([
    reader.docs([integrationLockRef, ...inboundRefs]),
    // As entradas feitas na tela antiga do Estoque só deixaram a chave no movimento.
    reader.query(adminDb.collection(`stores/${storeId}/stockMovements`).where('nfeKey', '==', note.accessKey).limit(1)),
  ]);
  const current = (inbound?.data() ?? {}) as Partial<InboundDfeDocument>;
  const read = (): Standing => {
    if (lock.exists || current.importedToStock || !entries.empty) return 'in_stock';
    if (REFUSED_MANIFEST.has(current.manifestStatus ?? '')) return 'refused';
    if (current.canceledBySupplier) return 'canceled';
    // Pode ser uma recusa a caminho da SEFAZ: a nota espera.
    return Number(current.answeringUntilMs || 0) > Date.now() ? 'being_answered' : 'open';
  };
  return { standing: read(), isMarked: !note.inboundId || current.importedToStock === true };
}

export type EntryOutcome =
  | { status: Exclude<Standing, 'open'> }
  | { status: 'asks_store'; plan: PurchasePlan }
  | { status: 'entered'; itemsCount: number; toCheck: string[] };

/** Existe quando a nota já entrou no estoque, por qualquer caminho. */
export const stockEntryRef = (storeId: string, accessKey: string) => adminDb.doc(`stores/${storeId}/fiscalInboundIntegrations/${accessKey}`);

/** Lança a nota no estoque uma única vez. Com dúvida sem resposta, nada é gravado. */
export function enterPurchase(
  ctx: FiscalContext,
  note: PurchaseNote,
  actor: PurchaseActor,
  choice: { answers: PurchaseAnswer[]; isConfirmed: boolean } = { answers: [], isConfirmed: false },
): Promise<EntryOutcome> {
  const integrationLockRef = stockEntryRef(ctx.storeId, note.accessKey);
  return adminDb.runTransaction(async (tx): Promise<EntryOutcome> => {
    const reader = fromTransaction(tx);
    const { standing, isMarked } = await readStanding(reader, ctx.storeId, note, integrationLockRef);
    if (standing === 'in_stock' && !isMarked) {
      tx.update(adminDb.doc(`stores/${ctx.storeId}/fiscalInbound/${note.inboundId}`), { importedToStock: true, stockQueued: false, stockReview: false });
    }
    if (standing !== 'open') return { status: standing };
    const plan = await planPurchase(reader, ctx, note, choice.answers);
    const hasDoubt = plan.items.some((entry) => entry.question) || (plan.warnings.length > 0 && !choice.isConfirmed);
    if (hasDoubt) return { status: 'asks_store', plan };
    return writePurchase(tx, ctx, note, plan, actor, integrationLockRef);
  });
}

const noteTotal = (parsed: ParsedNfeDocument) =>
  (isTaxCollected(parsed.issuedAt) ? parsed.totalsBrl.at(-1) : parsed.totalsBrl[0]) ??
  round(parsed.items.reduce((sum, item) => sum + item.totalBrl, 0), 2);

/** Grava produtos, saldos, lotes, movimentos e o aviso do painel. Todas as leituras já foram feitas. */
function writePurchase(
  tx: FirebaseFirestore.Transaction,
  ctx: FiscalContext,
  note: PurchaseNote,
  plan: PurchasePlan,
  actor: PurchaseActor,
  integrationLockRef: FirebaseFirestore.DocumentReference,
): EntryOutcome {
  const { parsed, accessKey } = note;
  const store = adminDb.doc(`stores/${ctx.storeId}`);
  const now = FieldValue.serverTimestamp();
  const origin = `NF-e ${parsed.nfeNumber} de ${parsed.supplierName}`;
  const entries = plan.items.filter((entry) => !entry.isSkipped);
  const stockItems: InboundStockItem[] = [];
  const toCheck: string[] = [];

  // Linhas da nota que caem no mesmo produto somam no mesmo saldo.
  const groups = new Map<string, PlannedItem[]>();
  for (const entry of entries) {
    const key = entry.variant?.id ?? `novo:${entry.item.gtin || entry.item.supplierCode || entry.item.name}`;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  for (const group of groups.values()) {
    const [first] = group;
    const units = round(group.reduce((sum, entry) => sum + entry.units, 0), 3);
    const unitCost = roundCost(group.reduce((sum, entry) => sum + entry.costBrl, 0) / units);
    const target = first.variant
      ? updateVariant(tx, store, first.variant, units, unitCost, now)
      : createProduct(tx, ctx, plan, note, first, units, unitCost, now);
    if (first.product) updateProductFacts(tx, store, first, origin, now);
    if (!first.variant && !target.active) toCheck.push(target.productName);

    let balance = first.variant ? Number(first.variant.stockQty) || 0 : 0;
    for (const entry of group) {
      const cost = roundCost(entry.costBrl / entry.units);
      entry.lots.forEach((lot, lotIndex) => {
        const suffix = `${accessKey}_i${entry.index}_r${lotIndex}`;
        const place = { variantId: target.id, productId: target.productId, productName: target.productName, variantLabel: target.label, batchCode: lot.batchCode };
        const nextBalance = round(balance + lot.quantity, 3);
        tx.set(store.collection('batches').doc(`lot_dfe_${suffix}`), {
          ...place,
          expiresAt: lot.expiresAt,
          quantity: lot.quantity,
          initialQty: lot.quantity,
          costPrice: cost,
          supplierName: parsed.supplierName.slice(0, 120),
          nfeNumber: parsed.nfeNumber.slice(0, 30),
          nfeKey: accessKey,
          manualEntry: false,
          excludeFromFiscal: false,
          status: isBatchExpired(lot.expiresAt) ? 'vencido' : 'ativo',
          createdAt: now,
          updatedAt: now,
        });
        tx.set(store.collection('stockMovements').doc(`mov_dfe_${suffix}`), {
          ...place,
          batchId: `lot_dfe_${suffix}`,
          movementType: 'entrada_xml',
          quantityDelta: lot.quantity,
          previousQty: balance,
          newQty: nextBalance,
          reason: `Entrada pela ${origin}`.slice(0, 240),
          nfeKey: accessKey,
          actorUid: actor.uid,
          actorName: actor.name.slice(0, 120),
          createdAt: now,
        });
        balance = nextBalance;
      });
      rememberSupplierItem(tx, plan.catalog, entry, target, parsed, actor, now);
      stockItems.push({
        name: entry.item.name.slice(0, 80),
        productName: target.productName.slice(0, 80),
        isNew: !entry.variant,
        units: entry.units,
        unitCostBrl: cost,
        taxes: (entry.taxes ? describeItemTaxes(entry.taxes, ctx.taxRegime) : '').slice(0, 200),
        notices: entry.notices.slice(0, 5).map((notice) => notice.slice(0, 240)),
      });
    }
  }

  const enteredAt = new Date().toISOString();
  tx.set(integrationLockRef, { accessKey, inboundDocId: note.inboundId ?? '', integratedItemsCount: entries.length, integratedAt: enteredAt, actorUid: actor.uid, createdAt: now });
  const { id: noticeId, ...notice } = buildInboundAcceptanceNotificationPayload({
    storeId: ctx.storeId,
    accessKey,
    nfeNumber: parsed.nfeNumber,
    nfeSerie: accessKey.slice(22, 25),
    supplierName: parsed.supplierName,
    totalBrl: noteTotal(parsed),
    itemsIntegratedCount: entries.length,
    batchesCreatedCount: entries.reduce((sum, entry) => sum + entry.lots.length, 0),
    acceptanceMode: actor.isAutomatic ? 'AUTO' : 'MANUAL',
    acceptedByName: actor.name,
    newProductsCount: toCheck.length,
    createdAtIso: enteredAt,
  });
  tx.set(store.collection('notifications').doc(noticeId), { ...notice, createdAt: now, updatedAt: now });
  if (note.inboundId) {
    tx.update(store.collection('fiscalInbound').doc(note.inboundId), {
      importedToStock: true,
      stockQueued: false,
      stockReview: false,
      stockQuestions: [],
      stockItems: stockItems.slice(0, MAX_LISTED),
      integratedItemsCount: entries.length,
      autoIntegratedAt: enteredAt,
      updatedAt: now,
    });
  }
  return { status: 'entered', itemsCount: entries.length, toCheck };
}

type Target = Pick<ProductVariant, 'id' | 'productId' | 'productName' | 'label' | 'active'>;
type StoreRef = FirebaseFirestore.DocumentReference;

function updateVariant(tx: FirebaseFirestore.Transaction, store: StoreRef, variant: ProductVariant, units: number, unitCost: number, now: FieldValue): Target {
  tx.update(store.collection('productVariants').doc(variant.id), {
    stockQty: round((Number(variant.stockQty) || 0) + units, 3),
    ...(unitCost > 0 ? { costPrice: unitCost, marginPercent: computeMarginPercent(unitCost, Number(variant.salePrice) || 0) } : {}),
    updatedAt: now,
  });
  return variant;
}

/** Só o que a compra prova entra no cadastro. NCM, preço e ajustes da loja ficam como estão. */
function updateProductFacts(tx: FirebaseFirestore.Transaction, store: StoreRef, entry: PlannedItem, origin: string, now: FieldValue): void {
  const { product, facts, item } = entry;
  if (!product) return;
  const learned = {
    ...(facts.stPaid !== undefined && (facts.stPaid !== product.stPaid || product.stPaidFrom === ST_FROM_OLD_RECORD) ? { stPaid: facts.stPaid, stPaidFrom: origin.slice(0, 160) } : {}),
    ...(product.taxByTable && !isCatalogued(product.ncm) && isCatalogued(item.ncm) ? { ncm: digitsOf(item.ncm) } : {}),
    ...(product.taxByTable && !product.cest && facts.cest ? { cest: facts.cest } : {}),
    ...(product.taxByTable && !product.origin && facts.origin ? { origin: facts.origin } : {}),
  };
  if (Object.keys(learned).length > 0) tx.update(store.collection('products').doc(product.id), { ...learned, updatedAt: now });
}

/** Vacina, soro e medicamento pedem conferência de receita e registro antes da venda. */
const NEEDS_CHECK = /^300[2-4]/;

function createProduct(
  tx: FirebaseFirestore.Transaction,
  ctx: FiscalContext,
  plan: PurchasePlan,
  note: PurchaseNote,
  entry: PlannedItem,
  units: number,
  unitCost: number,
  now: FieldValue,
): Target {
  const { item, facts, taxes } = entry;
  const { parsed } = note;
  const store = adminDb.doc(`stores/${ctx.storeId}`);
  const suffix = hashOf(`${note.accessKey}:${entry.index}`, 20);
  const { setup, problem } = storeTaxSetup(ctx);
  const group = taxes?.group ?? taxGroupsForNcm(item.ncm)[0] ?? 'geral';
  const category = categoryForPurchase(plan.categories, digitsOf(item.ncm), group);
  const rule = problem ? undefined : setup?.newProducts;
  const isReady = Boolean(rule?.active && taxes && taxes.missing.length === 0 && unitCost > 0 && !NEEDS_CHECK.test(digitsOf(item.ncm)));
  const salePrice = isReady ? round(unitCost * (1 + (rule?.markupPercent ?? 0) / 100), 2) : 0;
  const isBulk = isWeight(item.unit) && !entry.isSealed;
  const unit = entry.isSealed ? 'UN' : item.unit;
  const barcode = stockBarcode(item, entry.unitsPerPackage).slice(0, 20);
  // O código do fornecedor pode já ser o SKU de outro produto da loja.
  const isTaken = plan.catalog.bySku.some((variant) => sameText(variant.sku, item.supplierCode));
  const sku = item.supplierCode && !isTaken ? item.supplierCode.slice(0, 40) : `NFE-${parsed.nfeNumber}-${entry.index + 1}`.slice(0, 40);
  const target: Target = {
    id: `var_nfe_${suffix}`,
    productId: `prd_nfe_${suffix}`,
    productName: item.name.slice(0, 140),
    label: unit.slice(0, 60),
    active: isReady,
  };
  tx.set(
    store.collection('products').doc(target.productId),
    stripUndefined({
      name: target.productName,
      sku,
      categoryId: category.id,
      categoryName: category.name.slice(0, 60),
      subdivision: TAX_GROUPS[group].label.slice(0, 60),
      productType: 'Entrada por NF-e',
      // Marca e descrição aparecem na loja virtual; o fornecedor é assunto interno da loja.
      brand: '',
      supplier: parsed.supplierName.slice(0, 120),
      description: '',
      indication: '',
      imageUrl: '',
      restrictionType: 'livre',
      ncm: digitsOf(item.ncm).slice(0, 8),
      cest: facts.cest,
      cfop: '',
      csosn: '',
      origin: facts.origin.slice(0, 1),
      unit: unit.slice(0, 10),
      gtin: barcode,
      ibsCbsClass: '',
      taxByTable: true,
      stPaid: facts.stPaid,
      stPaidFrom: facts.stPaid === undefined ? undefined : `NF-e ${parsed.nfeNumber} de ${parsed.supplierName}`.slice(0, 160),
      active: isReady,
      createdAt: now,
      updatedAt: now,
    }),
  );
  tx.set(store.collection('productVariants').doc(target.id), {
    productId: target.productId,
    productName: target.productName,
    label: target.label,
    sku,
    barcode,
    packWeightKg: isBulk ? 1 : 0,
    isBulk,
    bulkSourceVariantId: '',
    costPrice: unitCost,
    salePrice,
    marginPercent: computeMarginPercent(unitCost, salePrice),
    stockQty: units,
    minStock: 2,
    reservedQty: 0,
    manualEntry: false,
    excludeFromFiscal: false,
    active: isReady,
    createdAt: now,
    updatedAt: now,
  });
  return target;
}

/** Na próxima nota do fornecedor, o mesmo código cai no mesmo produto, com a mesma conta de unidades. */
function rememberSupplierItem(
  tx: FirebaseFirestore.Transaction,
  catalog: Catalog,
  entry: PlannedItem,
  target: Target,
  parsed: ParsedNfeDocument,
  actor: PurchaseActor,
  now: FieldValue,
): void {
  const { item, index } = entry;
  const saved = catalog.links[index]?.variantId === target.id ? catalog.links[index] : undefined;
  const known = packageOf(saved, item);
  const units = entry.isConfirmed ? entry.unitsPerPackage : known?.units;
  if (known && known.gtin === item.gtin && known.units === units) return;
  const link = stripUndefined({
    supplierCnpj: parsed.supplierCnpj,
    supplierName: parsed.supplierName.slice(0, 120),
    supplierCode: item.supplierCode.slice(0, 60),
    productId: target.productId,
    variantId: target.id,
    packages: { ...saved?.packages, [item.unit.toUpperCase()]: { gtin: item.gtin, units } },
    updatedByUid: actor.uid,
    updatedByName: actor.name.slice(0, 120),
    updatedAt: now,
  });
  const { path } = catalog.linkRefs[index];
  tx.set(catalog.linkRefs[index], link);
  // Outra linha da nota com o mesmo código soma a embalagem dela a esta.
  catalog.linkRefs.forEach((ref, i) => {
    if (ref.path === path) catalog.links[i] = link;
  });
}

/** Lê o XML da nota captada. Devolve `null` quando ela é de outra empresa. */
export function readCapturedNote(ctx: FiscalContext, inbound: InboundDfeDocument): PurchaseNote | null {
  const xml = String(inbound.xmlContent ?? '');
  const parsed = parseNfeSupplierXml(xml);
  if (isForOtherCompany(ctx, parsed.destinationCnpj || inbound.destinationCnpj)) return null;
  return { accessKey: normalizeNfeAccessKey(parsed.nfeKey), parsed, xml, inboundId: inbound.id, isCaptured: true };
}

function isForOtherCompany(ctx: FiscalContext, rawCnpj: string | undefined): boolean {
  const destination = normalizeCnpj(rawCnpj ?? '');
  return !ctx.isDemo && ctx.issuer.cnpj.length === 14 && destination.length === 14 && destination !== ctx.issuer.cnpj;
}

/** Nota pedida pela loja: a que chegou da SEFAZ, pela chave, ou o arquivo que ela enviou. */
export async function openPurchase(ctx: FiscalContext, source: { accessKey?: string; xml?: string }): Promise<PurchaseNote> {
  let sent: ParsedNfeDocument | null = null;
  if (source.xml) {
    try {
      sent = parseNfeSupplierXml(source.xml);
    } catch (err) {
      throw new FiscalError(422, 'PURCHASE_XML_INVALID', err instanceof Error ? err.message : 'Não foi possível ler o XML.');
    }
  }
  const accessKey = normalizeNfeAccessKey(sent?.nfeKey ?? source.accessKey ?? '');
  if (!accessKey) throw new FiscalError(400, 'PURCHASE_SOURCE_MISSING', 'Informe a nota ou envie o arquivo XML.');
  const found = await adminDb.collection(`stores/${ctx.storeId}/fiscalInbound`).where('accessKey', '==', accessKey).limit(1).get();
  const captured = found.docs.map((d) => ({ ...(d.data() as InboundDfeDocument), id: d.id })).find((n) => !n.captureScope || n.captureScope === captureScope(ctx));

  // Entre o arquivo enviado e o que a SEFAZ entregou, vale o da SEFAZ.
  if (captured?.xmlContent) {
    const note = readCapturedNote(ctx, captured);
    if (note) return note;
    throw otherCompany();
  }
  if (!sent || !source.xml) {
    throw captured
      ? new FiscalError(409, 'PURCHASE_XML_MISSING', 'O XML completo ainda não chegou. Dê ciência na nota e espere a próxima busca, ou importe o arquivo em Estoque.')
      : new FiscalError(404, 'PURCHASE_NOT_FOUND', 'Nota não encontrada nesta loja.');
  }
  if (isForOtherCompany(ctx, sent.destinationCnpj)) throw otherCompany();
  return { accessKey, parsed: sent, xml: source.xml, inboundId: captured?.id ?? null, isCaptured: false };
}

const otherCompany = () => new FiscalError(422, 'PURCHASE_OTHER_COMPANY', 'Esta nota foi emitida para outra empresa, e não para o CNPJ desta loja.');

/** O que vai entrar no estoque, com as perguntas que só a loja responde. Nada é gravado. */
export async function previewPurchase(ctx: FiscalContext, note: PurchaseNote): Promise<PurchasePreview> {
  const [{ standing }, plan] = await Promise.all([
    readStanding(fromDb, ctx.storeId, note, stockEntryRef(ctx.storeId, note.accessKey)),
    planPurchase(fromDb, ctx, note, []),
  ]);
  if (standing !== 'open' && standing !== 'in_stock') throw standingError(standing);
  const { parsed } = note;
  return {
    accessKey: note.accessKey,
    number: parsed.nfeNumber,
    supplierName: parsed.supplierName,
    issuedAt: parsed.issuedAt,
    totalBrl: noteTotal(parsed),
    alreadyInStock: standing === 'in_stock',
    taxProblem: storeTaxSetup(ctx).problem,
    warnings: plan.warnings,
    items: plan.items.map(({ index, item, variant, unitsPerPackage, costBrl, taxes, question, notices }) => ({
      index,
      name: item.name,
      supplierCode: item.supplierCode,
      gtin: item.gtin,
      ncm: item.ncm,
      unit: item.unit,
      quantity: item.quantity,
      variantId: variant?.id ?? '',
      productName: variant?.productName ?? '',
      unitsPerPackage,
      costBrl,
      taxes: taxes ? describeItemTaxes(taxes, ctx.taxRegime) : '',
      ...(question ? { question } : {}),
      notices,
    })),
  };
}

function standingError(standing: Exclude<Standing, 'open'>): FiscalError {
  const reasons = {
    in_stock: ['PURCHASE_ALREADY_IN_STOCK', 'Esta nota já entrou no estoque.'],
    refused: ['PURCHASE_REFUSED', 'A loja recusou esta compra na SEFAZ, e por isso ela não entra no estoque.'],
    canceled: ['PURCHASE_CANCELED', 'O fornecedor cancelou esta nota, e por isso ela não entra no estoque.'],
    being_answered: ['PURCHASE_BEING_ANSWERED', 'A resposta desta nota está a caminho da SEFAZ. Tente de novo em alguns minutos.'],
  } as const;
  const [code, message] = reasons[standing];
  return new FiscalError(409, code, message);
}

export function readAnswers(raw: unknown, itemsCount: number): PurchaseAnswer[] {
  const answers = (Array.isArray(raw) ? raw : []).map((entry): PurchaseAnswer => {
    const { itemIndex, target, unitsPerPackage, isSealed } = (entry ?? {}) as Partial<PurchaseAnswer>;
    return { itemIndex: Number(itemIndex), target: String(target ?? ''), unitsPerPackage: round(Number(unitsPerPackage), FACTOR_PLACES), isSealed: isSealed === true };
  });
  const isValid = answers.every(
    ({ itemIndex, target, unitsPerPackage }) =>
      Number.isInteger(itemIndex) && itemIndex >= 0 && itemIndex < itemsCount && /^[\w-]{1,128}$/.test(target) && unitsPerPackage > 0 && unitsPerPackage <= 100_000,
  );
  if (!isValid || new Set(answers.map((answer) => answer.itemIndex)).size !== answers.length) {
    throw new FiscalError(422, 'PURCHASE_ANSWERS_INVALID', 'Escolha o produto e informe quantas unidades vêm em cada embalagem.');
  }
  return answers;
}

/** Entrada pedida por alguém da loja, com as respostas às perguntas da prévia. */
export async function confirmPurchase(
  ctx: FiscalContext,
  note: PurchaseNote,
  actor: PurchaseActor,
  choice: { answers: PurchaseAnswer[]; isConfirmed: boolean },
): Promise<{ itemsCount: number; toCheck: string[] }> {
  const outcome = await enterPurchase(ctx, note, actor, choice);
  if (outcome.status === 'entered') return { itemsCount: outcome.itemsCount, toCheck: outcome.toCheck };
  if (outcome.status !== 'asks_store') throw standingError(outcome.status);
  const open = outcome.plan.items.find((entry) => entry.question);
  throw open
    ? new FiscalError(422, 'PURCHASE_ANSWERS_MISSING', open.question!)
    : new FiscalError(422, 'PURCHASE_CONFIRMATION_REQUIRED', `${outcome.plan.warnings.join(' ')} Confirme para lançar assim mesmo.`);
}
