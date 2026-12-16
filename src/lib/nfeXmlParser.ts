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
  batchCode: string;
  expiresAt: string;
}

export interface ParsedNfeDocument {
  nfeKey: string;
  nfeNumber: string;
  issuedAt: string;
  supplierName: string;
  supplierCnpj: string;
  items: ParsedNfeItem[];
}

function getTagText(parent: Element | Document, tagName: string): string {
  const el = parent.getElementsByTagName(tagName)[0];
  return el?.textContent?.trim() ?? '';
}

export function parseNfeSupplierXml(xmlString: string): ParsedNfeDocument {
  if (!xmlString || !xmlString.trim().startsWith('<')) {
    throw new Error('O arquivo selecionado não contém um XML de NF-e válido.');
  }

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

  const rawId = infNFe.getAttribute('Id') ?? '';
  const nfeKey = rawId.replace(/^NFe/i, '');
  const ide = doc.getElementsByTagName('ide')[0];
  const emit = doc.getElementsByTagName('emit')[0];

  const nfeNumber = ide ? getTagText(ide, 'nNF') : '';
  const issuedAtRaw = ide ? getTagText(ide, 'dhEmi') || getTagText(ide, 'dEmi') : '';
  const issuedAt = issuedAtRaw ? issuedAtRaw.slice(0, 10) : '';
  const supplierName = emit ? getTagText(emit, 'xNome') : 'Fornecedor não identificado';
  const supplierCnpj = emit ? getTagText(emit, 'CNPJ') : '';

  const detNodes = Array.from(doc.getElementsByTagName('det'));
  if (detNodes.length === 0) {
    throw new Error('Nenhum item (<det>) encontrado nesta NF-e.');
  }

  const items: ParsedNfeItem[] = detNodes.map((det, idx) => {
    const prod = det.getElementsByTagName('prod')[0];
    if (!prod) {
      throw new Error(`Item #${idx + 1} sem bloco <prod>.`);
    }
    const rastro = prod.getElementsByTagName('rastro')[0];
    const gtinRaw = getTagText(prod, 'cEAN');
    const gtin = gtinRaw === 'SEM GTIN' ? '' : gtinRaw;

    return {
      itemNumber: det.getAttribute('nItem') ?? String(idx + 1),
      supplierCode: getTagText(prod, 'cProd'),
      gtin,
      name: getTagText(prod, 'xProd'),
      ncm: getTagText(prod, 'NCM'),
      cfop: getTagText(prod, 'CFOP'),
      unit: getTagText(prod, 'uCom') || 'UN',
      quantity: Number.parseFloat(getTagText(prod, 'qCom') || '0') || 0,
      unitCost: Number.parseFloat(getTagText(prod, 'vUnCom') || '0') || 0,
      batchCode: rastro ? getTagText(rastro, 'nLote') : `XML-${nfeNumber || '01'}-${idx + 1}`,
      expiresAt: rastro ? getTagText(rastro, 'dVal').slice(0, 10) : '',
    };
  });

  return {
    nfeKey,
    nfeNumber,
    issuedAt,
    supplierName,
    supplierCnpj,
    items,
  };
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
