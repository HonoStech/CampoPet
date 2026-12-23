export const MAX_NFE_XML_BYTES = 2 * 1024 * 1024; // 2 MB

export interface ParsedNfeBatch {
  batchCode: string;
  expiresAt: string;
  quantity: number;
}

export interface ParsedNfeItem {
  itemNumber: string;
  supplierCode: string;
  gtin: string;
  name: string;
  ncm: string;
  cfop: string;
  unit: string;
  quantity: number;
  unitCost: number;
  freightBrl: number;
  discountBrl: number;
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
  items: ParsedNfeItem[];
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 10000) / 10000;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function getTagTextDom(parent: Element | Document, tagName: string): string {
  const el = parent.getElementsByTagName(tagName)[0];
  return el?.textContent?.trim() ?? '';
}

function extractFirstTag(xml: string, tagName: string): string {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`, 'i');
  const m = xml.match(re);
  return m ? decodeXmlEntities(m[1].trim()) : '';
}

function extractAllBlocks(xml: string, tagName: string): Array<{ attrs: string; body: string }> {
  const re = new RegExp(`<${tagName}(\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`, 'gi');
  const out: Array<{ attrs: string; body: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    out.push({ attrs: m[1] || '', body: m[2] || '' });
  }
  return out;
}

function parseNfeKeyAndValidate(rawId: string): string {
  const nfeKey = rawId.replace(/^NFe/i, '').trim();
  if (!/^\d{44}$/.test(nfeKey)) {
    throw new Error('Chave de acesso da NF-e inválida (esperados 44 dígitos numéricos).');
  }
  return nfeKey;
}

function buildParsedItem(params: {
  itemNumber: string;
  supplierCode: string;
  gtinRaw: string;
  name: string;
  ncm: string;
  cfop: string;
  unit: string;
  quantity: number;
  vProd: number;
  vUnCom: number;
  vFrete: number;
  vDesc: number;
  nfeNumber: string;
  idx: number;
  rastros: Array<{ nLote: string; dVal: string; qLote: number }>;
}): ParsedNfeItem {
  const gtin = params.gtinRaw === 'SEM GTIN' ? '' : params.gtinRaw;
  const effectiveTotal =
    params.vProd > 0
      ? params.vProd + params.vFrete - params.vDesc
      : params.quantity * params.vUnCom + params.vFrete - params.vDesc;
  const unitCost =
    params.quantity > 0
      ? roundMoney(Math.max(0, effectiveTotal / params.quantity))
      : roundMoney(Math.max(0, params.vUnCom));

  const batches: ParsedNfeBatch[] =
    params.rastros.length > 0
      ? params.rastros.map((r, rIdx) => ({
          batchCode: r.nLote || `XML-${params.nfeNumber || '01'}-${params.idx + 1}-${rIdx + 1}`,
          expiresAt: r.dVal ? r.dVal.slice(0, 10) : '',
          quantity:
            r.qLote > 0
              ? r.qLote
              : params.rastros.length === 1
                ? params.quantity
                : 0,
        }))
      : [
          {
            batchCode: `XML-${params.nfeNumber || '01'}-${params.idx + 1}`,
            expiresAt: '',
            quantity: params.quantity,
          },
        ];

  return {
    itemNumber: params.itemNumber,
    supplierCode: params.supplierCode,
    gtin,
    name: params.name,
    ncm: params.ncm,
    cfop: params.cfop,
    unit: params.unit || 'UN',
    quantity: params.quantity,
    unitCost,
    freightBrl: roundMoney(params.vFrete),
    discountBrl: roundMoney(params.vDesc),
    batchCode: batches[0].batchCode,
    expiresAt: batches[0].expiresAt,
    batches,
  };
}

export function parseNfeSupplierXml(xmlString: string): ParsedNfeDocument {
  if (!xmlString || !xmlString.trim().startsWith('<')) {
    throw new Error('O arquivo selecionado não contém um XML de NF-e válido.');
  }

  const byteSize =
    typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(xmlString).length
      : xmlString.length;
  if (byteSize > MAX_NFE_XML_BYTES) {
    throw new Error('O arquivo XML excede o limite máximo permitido de 2 MB.');
  }

  // Navegador: usa DOMParser nativo para validação rigorosa da árvore XML
  if (typeof DOMParser !== 'undefined') {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlString, 'application/xml');
    const parseError = doc.getElementsByTagName('parsererror')[0];
    if (parseError) {
      throw new Error('Erro ao ler a estrutura XML da NF-e do fornecedor.');
    }

    const infNFe = doc.getElementsByTagName('infNFe')[0];
    if (!infNFe) {
      throw new Error('Tag <infNFe> não encontrada. Verifique se o arquivo é uma NF-e modelo 55.');
    }

    const nfeKey = parseNfeKeyAndValidate(infNFe.getAttribute('Id') ?? '');
    const ide = doc.getElementsByTagName('ide')[0];
    const emit = doc.getElementsByTagName('emit')[0];

    const nfeNumber = ide ? getTagTextDom(ide, 'nNF') : '';
    const issuedAtRaw = ide ? getTagTextDom(ide, 'dhEmi') || getTagTextDom(ide, 'dEmi') : '';
    const issuedAt = issuedAtRaw ? issuedAtRaw.slice(0, 10) : '';
    const supplierName = emit ? getTagTextDom(emit, 'xNome') : 'Fornecedor não identificado';
    const supplierCnpj = emit ? getTagTextDom(emit, 'CNPJ') : '';

    const detNodes = Array.from(doc.getElementsByTagName('det'));
    if (detNodes.length === 0) {
      throw new Error('Nenhum item (<det>) encontrado nesta NF-e.');
    }

    const items: ParsedNfeItem[] = detNodes.map((det, idx) => {
      const prod = det.getElementsByTagName('prod')[0];
      if (!prod) {
        throw new Error(`Item #${idx + 1} sem bloco <prod>.`);
      }
      const rastroNodes = Array.from(prod.getElementsByTagName('rastro'));
      const rastros = rastroNodes.map((r) => ({
        nLote: getTagTextDom(r, 'nLote'),
        dVal: getTagTextDom(r, 'dVal'),
        qLote: Number.parseFloat(getTagTextDom(r, 'qLote') || '0') || 0,
      }));

      return buildParsedItem({
        itemNumber: det.getAttribute('nItem') ?? String(idx + 1),
        supplierCode: getTagTextDom(prod, 'cProd'),
        gtinRaw: getTagTextDom(prod, 'cEAN'),
        name: getTagTextDom(prod, 'xProd'),
        ncm: getTagTextDom(prod, 'NCM'),
        cfop: getTagTextDom(prod, 'CFOP'),
        unit: getTagTextDom(prod, 'uCom'),
        quantity: Number.parseFloat(getTagTextDom(prod, 'qCom') || '0') || 0,
        vProd: Number.parseFloat(getTagTextDom(prod, 'vProd') || '0') || 0,
        vUnCom: Number.parseFloat(getTagTextDom(prod, 'vUnCom') || '0') || 0,
        vFrete: Number.parseFloat(getTagTextDom(prod, 'vFrete') || '0') || 0,
        vDesc: Number.parseFloat(getTagTextDom(prod, 'vDesc') || '0') || 0,
        nfeNumber,
        idx,
        rastros,
      });
    });

    return { nfeKey, nfeNumber, issuedAt, supplierName, supplierCnpj, items };
  }

  // Fallback Node.js (testes unitários sem DOMParser global)
  const infMatch = xmlString.match(/<infNFe([^>]*)>([\s\S]*?)<\/infNFe>/i);
  if (!infMatch) {
    throw new Error('Tag <infNFe> não encontrada. Verifique se o arquivo é uma NF-e modelo 55.');
  }
  const idAttrMatch = infMatch[1].match(/\bId\s*=\s*["']([^"']+)["']/i);
  const nfeKey = parseNfeKeyAndValidate(idAttrMatch?.[1] ?? '');

  const infBody = infMatch[2];
  const ideBlock = extractAllBlocks(infBody, 'ide')[0]?.body || '';
  const emitBlock = extractAllBlocks(infBody, 'emit')[0]?.body || '';

  const nfeNumber = extractFirstTag(ideBlock, 'nNF');
  const issuedAtRaw = extractFirstTag(ideBlock, 'dhEmi') || extractFirstTag(ideBlock, 'dEmi');
  const issuedAt = issuedAtRaw ? issuedAtRaw.slice(0, 10) : '';
  const supplierName = extractFirstTag(emitBlock, 'xNome') || 'Fornecedor não identificado';
  const supplierCnpj = extractFirstTag(emitBlock, 'CNPJ');

  const detBlocks = extractAllBlocks(infBody, 'det');
  if (detBlocks.length === 0) {
    throw new Error('Nenhum item (<det>) encontrado nesta NF-e.');
  }

  const items: ParsedNfeItem[] = detBlocks.map((det, idx) => {
    const prodBlock = extractAllBlocks(det.body, 'prod')[0]?.body;
    if (!prodBlock) {
      throw new Error(`Item #${idx + 1} sem bloco <prod>.`);
    }
    const nItemMatch = det.attrs.match(/\bnItem\s*=\s*["']([^"']+)["']/i);
    const rastroBlocks = extractAllBlocks(prodBlock, 'rastro');
    const rastros = rastroBlocks.map((r) => ({
      nLote: extractFirstTag(r.body, 'nLote'),
      dVal: extractFirstTag(r.body, 'dVal'),
      qLote: Number.parseFloat(extractFirstTag(r.body, 'qLote') || '0') || 0,
    }));

    return buildParsedItem({
      itemNumber: nItemMatch?.[1] ?? String(idx + 1),
      supplierCode: extractFirstTag(prodBlock, 'cProd'),
      gtinRaw: extractFirstTag(prodBlock, 'cEAN'),
      name: extractFirstTag(prodBlock, 'xProd'),
      ncm: extractFirstTag(prodBlock, 'NCM'),
      cfop: extractFirstTag(prodBlock, 'CFOP'),
      unit: extractFirstTag(prodBlock, 'uCom'),
      quantity: Number.parseFloat(extractFirstTag(prodBlock, 'qCom') || '0') || 0,
      vProd: Number.parseFloat(extractFirstTag(prodBlock, 'vProd') || '0') || 0,
      vUnCom: Number.parseFloat(extractFirstTag(prodBlock, 'vUnCom') || '0') || 0,
      vFrete: Number.parseFloat(extractFirstTag(prodBlock, 'vFrete') || '0') || 0,
      vDesc: Number.parseFloat(extractFirstTag(prodBlock, 'vDesc') || '0') || 0,
      nfeNumber,
      idx,
      rastros,
    });
  });

  return { nfeKey, nfeNumber, issuedAt, supplierName, supplierCnpj, items };
}

export const SAMPLE_SUPPLIER_NFE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00">
  <NFe>
    <infNFe Id="NFe35261212345678000195550010000482911000482915" versao="4.00">
      <ide>
        <nNF>48291</nNF>
        <dhEmi>2026-12-10T09:15:00-03:00</dhEmi>
      </ide>
      <emit>
        <CNPJ>12345678000195</CNPJ>
        <xNome>NutriCampo Distribuidora Agropecuaria Ltda</xNome>
      </emit>
      <det nItem="1">
        <prod>
          <cProd>RAC-AD-15</cProd>
          <cEAN>7898123450011</cEAN>
          <xProd>Racao CampoForte Caes Adultos Frango e Arroz 15kg</xProd>
          <NCM>23091000</NCM>
          <CFOP>5102</CFOP>
          <uCom>SC</uCom>
          <qCom>8.0000</qCom>
          <vUnCom>118.50</vUnCom>
          <rastro>
            <nLote>LT2612-CA15</nLote>
            <dVal>2027-08-20</dVal>
          </rastro>
        </prod>
      </det>
      <det nItem="2">
        <prod>
          <cProd>VET-VER-01</cProd>
          <cEAN>7898123450099</cEAN>
          <xProd>Vermifugo VetPlus Amplo Espectro 4 Comprimidos</xProd>
          <NCM>30049099</NCM>
          <CFOP>5102</CFOP>
          <uCom>CX</uCom>
          <qCom>15.0000</qCom>
          <vUnCom>19.90</vUnCom>
          <rastro>
            <nLote>VP-9942A</nLote>
            <dVal>2027-11-30</dVal>
          </rastro>
        </prod>
      </det>
    </infNFe>
  </NFe>
</nfeProc>`;
