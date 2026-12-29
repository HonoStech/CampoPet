import { isValidNfeAccessKey, normalizeCnpj, normalizeNfeAccessKey } from './fiscalIdentifiers.ts';

export const MAX_NFE_XML_BYTES = 2 * 1024 * 1024; // 2 MB
/** Limites do leiaute da NF-e 4.00. */
const MAX_ITEMS = 990;
const MAX_LOTS_PER_ITEM = 500;

export interface ParsedNfeBatch {
  batchCode: string;
  expiresAt: string;
  quantity: number;
}

/** Impostos como o fornecedor destacou. Servem ao custo e à prova da ST; nunca vão direto para a venda. */
export interface ParsedNfeItemTaxes {
  origin: string;
  /** CST (regime regular) ou CSOSN (Simples) do ICMS. */
  situation: string;
  icmsPercent: number;
  icmsBrl: number;
  /** Crédito que o fornecedor do Simples repassa. */
  simplesCreditBrl: number;
  /** ICMS-ST cobrado nesta nota, com o fundo de pobreza. */
  icmsStBrl: number;
  /** ICMS desonerado que o fornecedor tirou do total da nota: a loja não pagou este valor. */
  icmsReliefBrl: number;
  ipiBrl: number;
  importBrl: number;
  pisCofinsSituation: string;
  ibsCbsBrl: number;
  ibsCbsClass: string;
}

export interface ParsedNfeItem {
  itemNumber: string;
  supplierCode: string;
  gtin: string;
  name: string;
  ncm: string;
  cest: string;
  cfop: string;
  unit: string;
  quantity: number;
  unitPrice: number;
  /** Valor dos produtos antes de desconto, frete e impostos por fora. */
  totalBrl: number;
  discountBrl: number;
  freightBrl: number;
  insuranceBrl: number;
  otherBrl: number;
  /** Menor unidade de venda, quando a nota vem em caixa. */
  unitGtin: string;
  unitName: string;
  unitQuantity: number;
  countsInTotal: boolean;
  taxes: ParsedNfeItemTaxes;
  batchCode: string;
  expiresAt: string;
  batches: ParsedNfeBatch[];
}

export interface ParsedNfeDocument {
  nfeKey: string;
  nfeNumber: string;
  issuedAt: string;
  supplierName: string;
  supplierCnpj: string;
  supplierUf?: string;
  destinationCnpj?: string;
  /** Total da nota sem e com IBS e CBS por fora. */
  totalsBrl: number[];
  /** O arquivo traz o protocolo com que a SEFAZ autorizou esta nota. */
  isAuthorized: boolean;
  items: ParsedNfeItem[];
}

const round4 = (value: number) => Math.round((value + Number.EPSILON) * 10000) / 10000;

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
const decodeXmlEntities = (text: string) =>
  text.replace(/&(?:#(\d{1,6})|#x([\da-f]{1,5})|(lt|gt|quot|apos|amp));/gi, (_, decimal?: string, hex?: string, name?: string) =>
    name ? ENTITIES[name.toLowerCase()] : String.fromCodePoint(Number(decimal ?? `0x${hex}`)),
  );

/** Texto de uma tag, lido uma vez só: o que está em CDATA vale como está escrito. */
export function decodeXmlText(raw: string): string {
  const [start, ...sections] = raw.split('<![CDATA[');
  return sections.reduce((text, section) => {
    const end = section.indexOf(']]>');
    return end < 0 ? text + section : text + section.slice(0, end) + decodeXmlEntities(section.slice(end + 3));
  }, decodeXmlEntities(start));
}

interface XmlNode {
  all(tag: string): XmlNode[];
  text(tag: string): string;
  attr(name: string): string;
}

/** Leitura sem voltar atrás: um arquivo malformado ou feito para isso não pode prender o servidor. */
function* elements(xml: string, tag: string): Generator<{ attrs: string; body: string }> {
  const open = new RegExp(`<${tag}(\\s[^<>]*)?>`, 'g');
  const close = `</${tag}>`;
  for (let start = open.exec(xml); start; start = open.exec(xml)) {
    const attrs = start[1] ?? '';
    if (attrs.endsWith('/')) continue;
    const end = xml.indexOf(close, open.lastIndex);
    if (end < 0) return;
    yield { attrs, body: xml.slice(open.lastIndex, end) };
    open.lastIndex = end + close.length;
  }
}

const xmlNode = (attrs: string, body: string): XmlNode => ({
  all: (tag) => [...elements(body, tag)].map((found) => xmlNode(found.attrs, found.body)),
  text: (tag) => {
    for (const found of elements(body, tag)) return decodeXmlText(found.body.trim());
    return '';
  },
  attr: (name) => new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`).exec(attrs)?.[1] ?? '',
});

function assertSafeXmlEnvelope(xmlString: string): void {
  if (!xmlString || typeof xmlString !== 'string' || !xmlString.trim().startsWith('<')) {
    throw new Error('O arquivo selecionado não contém um XML de NF-e válido.');
  }

  const byteSize =
    typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(xmlString).length
      : Buffer.byteLength(xmlString, 'utf8');
  if (byteSize > MAX_NFE_XML_BYTES) {
    throw new Error('O arquivo XML excede o limite máximo permitido de 2 MB.');
  }

  // Proteção XXE / expansão de entidades externas em XML não confiável
  if (/<!\s*(DOCTYPE|ENTITY)\b/i.test(xmlString)) {
    throw new Error('XML rejeitado por segurança: declarações DOCTYPE/ENTITY não são permitidas.');
  }

  // Checagem estrutural básica para detectar XML truncado/malformado também no ambiente Node
  const trimmed = xmlString.trim();
  if (!trimmed.endsWith('>')) {
    throw new Error('Estrutura XML malformada ou truncada.');
  }
}

function parseNfeKeyAndValidate(rawId: string): string {
  const nfeKey = normalizeNfeAccessKey(rawId);
  if (!isValidNfeAccessKey(nfeKey)) {
    throw new Error(
      'Chave de acesso da NF-e inválida (esperados 44 dígitos ou caracteres alfanuméricos conforme padrão RFB).',
    );
  }
  return nfeKey;
}

const EMPTY = xmlNode('', '');
const amount = (node: XmlNode, tag: string) => Number.parseFloat(node.text(tag) || '0') || 0;
const barcode = (raw: string) => (/^\d+$/.test(raw) ? raw : '');

function readTaxes(det: XmlNode): ParsedNfeItemTaxes {
  const group = (tag: string) => det.all(tag)[0] ?? EMPTY;
  const icms = group('ICMS');
  const ibsCbs = group('IBSCBS');
  return {
    origin: icms.text('orig') || '0',
    situation: icms.text('CSOSN') || icms.text('CST'),
    icmsPercent: amount(icms, 'pICMS'),
    icmsBrl: amount(icms, 'vICMS'),
    simplesCreditBrl: amount(icms, 'vCredICMSSN'),
    icmsStBrl: round4(amount(icms, 'vICMSST') + amount(icms, 'vFCPST')),
    icmsReliefBrl: icms.text('indDeduzDeson') === '1' ? amount(icms, 'vICMSDeson') : 0,
    ipiBrl: amount(group('IPI'), 'vIPI'),
    importBrl: amount(group('II'), 'vII'),
    pisCofinsSituation: group('PIS').text('CST'),
    ibsCbsBrl: round4(amount(ibsCbs, 'vIBS') + amount(ibsCbs, 'vCBS')),
    ibsCbsClass: ibsCbs.text('cClassTrib'),
  };
}

const isClose = (a: number, b: number) => Math.abs(a - b) <= 0.005;

function readBatches(prod: XmlNode, name: string, quantity: number, nfeNumber: string, idx: number): ParsedNfeBatch[] {
  const where = `Item #${idx + 1} (${name})`;
  const fallbackCode = `XML-${nfeNumber || '01'}-${idx + 1}`;
  const lots = prod.all('rastro');
  if (lots.length > MAX_LOTS_PER_ITEM) throw new Error(`${where}: uma NF-e aceita até ${MAX_LOTS_PER_ITEM} lotes por item.`);
  if (lots.length === 0) return [{ batchCode: fallbackCode, expiresAt: '', quantity: round4(quantity) }];

  const batches = lots.map((lot, lotIdx) => {
    const batchCode = lot.text('nLote') || `${fallbackCode}-${lotIdx + 1}`;
    const rawQty = lot.text('qLote');
    const expiresAt = lot.text('dVal').slice(0, 10);
    if (!rawQty && lots.length > 1) {
      throw new Error(`${where}: múltiplos blocos <rastro> exigem <qLote> positivo em todos os lotes.`);
    }
    if (rawQty && !(Number.parseFloat(rawQty) > 0)) {
      throw new Error(`${where}: lote "${batchCode}" possui quantidade (<qLote>) inválida.`);
    }
    if (expiresAt && !/^\d{4}-\d{2}-\d{2}$/.test(expiresAt)) {
      throw new Error(`${where}: data de validade (<dVal>) inválida no lote "${batchCode}".`);
    }
    return { batchCode, expiresAt, quantity: rawQty ? Number.parseFloat(rawQty) : quantity };
  });
  // O fornecedor pode contar o lote na menor unidade, e não em caixas.
  const sum = batches.reduce((total, lot) => total + lot.quantity, 0);
  const unitQuantity = amount(prod, 'qTrib');
  const scale = isClose(sum, quantity) ? 1 : isClose(sum, unitQuantity) ? quantity / unitQuantity : 0;
  if (!scale) {
    throw new Error(`${where}: soma das quantidades dos lotes <rastro> (${round4(sum)}) diverge da quantidade do item (${quantity}).`);
  }
  // Sem arredondar: 8 de 24 unidades de uma caixa é um terço dela, e só volta a ser 8 com todas as casas.
  return batches.map((lot) => ({ ...lot, quantity: lot.quantity * scale }));
}

function readItem(det: XmlNode, idx: number, nfeNumber: string): ParsedNfeItem {
  const prod = det.all('prod')[0];
  if (!prod) throw new Error(`Item #${idx + 1} sem bloco <prod>.`);
  const name = prod.text('xProd');
  const quantity = Number.parseFloat(prod.text('qCom') || '0');
  const unitPrice = Number.parseFloat(prod.text('vUnCom') || '0');
  const goodsBrl = Number.parseFloat(prod.text('vProd') || '0');
  if (!name) throw new Error(`Item #${idx + 1} sem descrição (<xProd>).`);
  if (!Number.isFinite(quantity) || quantity <= 0) {
    throw new Error(`Item #${idx + 1} (${name}) possui quantidade inválida (<qCom>).`);
  }
  if (!Number.isFinite(unitPrice) || unitPrice < 0 || !Number.isFinite(goodsBrl) || goodsBrl < 0) {
    throw new Error(`Item #${idx + 1} (${name}) possui valor unitário/total negativo ou inválido.`);
  }
  const batches = readBatches(prod, name, quantity, nfeNumber, idx);
  return {
    itemNumber: det.attr('nItem') || String(idx + 1),
    supplierCode: prod.text('cProd'),
    gtin: barcode(prod.text('cEAN')),
    name,
    ncm: prod.text('NCM'),
    cest: prod.text('CEST'),
    cfop: prod.text('CFOP'),
    unit: prod.text('uCom') || 'UN',
    quantity: round4(quantity),
    unitPrice,
    totalBrl: goodsBrl > 0 ? goodsBrl : round4(quantity * unitPrice),
    discountBrl: amount(prod, 'vDesc'),
    freightBrl: amount(prod, 'vFrete'),
    insuranceBrl: amount(prod, 'vSeg'),
    otherBrl: amount(prod, 'vOutro'),
    unitGtin: barcode(prod.text('cEANTrib')),
    unitName: prod.text('uTrib'),
    unitQuantity: amount(prod, 'qTrib'),
    countsInTotal: prod.text('indTot') !== '0',
    taxes: readTaxes(det),
    batchCode: batches[0].batchCode,
    expiresAt: batches[0].expiresAt,
    batches,
  };
}

export function parseNfeSupplierXml(xmlString: string): ParsedNfeDocument {
  assertSafeXmlEnvelope(xmlString);
  const file = xmlNode('', xmlString);
  const infNFe = file.all('infNFe')[0];
  if (!infNFe) {
    throw new Error('Tag <infNFe> não encontrada. Verifique se o arquivo é uma NF-e modelo 55.');
  }
  const nfeKey = parseNfeKeyAndValidate(infNFe.attr('Id'));
  const block = (tag: string) => infNFe.all(tag)[0] ?? EMPTY;
  const ide = block('ide');
  const emit = block('emit');
  const total = block('total');
  const nfeNumber = ide.text('nNF');
  const details = infNFe.all('det');
  if (details.length === 0) {
    throw new Error('Nenhum item (<det>) encontrado nesta NF-e.');
  }
  if (details.length > MAX_ITEMS) throw new Error(`Uma NF-e tem no máximo ${MAX_ITEMS} itens. Confira o arquivo.`);
  const protocol = file.all('protNFe')[0] ?? EMPTY;
  return {
    nfeKey,
    nfeNumber,
    issuedAt: (ide.text('dhEmi') || ide.text('dEmi')).slice(0, 10),
    supplierName: emit.text('xNome') || 'Fornecedor não identificado',
    supplierCnpj: normalizeCnpj(emit.text('CNPJ')),
    supplierUf: emit.text('UF').toUpperCase().slice(0, 2) || undefined,
    destinationCnpj: normalizeCnpj(block('dest').text('CNPJ')) || undefined,
    totalsBrl: [amount(total, 'vNF'), amount(total, 'vNFTot')].filter((value) => value > 0),
    isAuthorized: ['100', '150'].includes(protocol.text('cStat')) && protocol.text('chNFe') === nfeKey,
    items: details.map((det, idx) => readItem(det, idx, nfeNumber)),
  };
}
