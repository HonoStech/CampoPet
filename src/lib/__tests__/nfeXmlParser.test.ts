import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_NFE_XML_BYTES, parseNfeSupplierXml } from '../nfeXmlParser.ts';
import { purchaseCostBrl } from '../purchaseItem.ts';

const SAMPLE_SUPPLIER_NFE_XML = `<?xml version="1.0" encoding="UTF-8"?>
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

/** Loja do Simples não recupera imposto: o custo é o que foi pago. */
const unitCost = (doc: ReturnType<typeof parseNfeSupplierXml>, index: number) =>
  purchaseCostBrl(doc.items[index], { regime: 'simples_nacional', issuedAt: doc.issuedAt, hasPisCofinsCredit: false }) / doc.items[index].quantity;

describe('NF-e XML Parser (Entrada de Fornecedores)', () => {
  it('interpreta SAMPLE_SUPPLIER_NFE_XML com chave de 44 dígitos e lotes', () => {
    const doc = parseNfeSupplierXml(SAMPLE_SUPPLIER_NFE_XML);
    assert.equal(doc.nfeKey.length, 44);
    assert.equal(doc.nfeNumber, '48291');
    assert.equal(doc.issuedAt, '2026-12-10');
    assert.equal(doc.supplierCnpj, '12345678000195');
    assert.equal(doc.items.length, 2);
    assert.equal(doc.items[0].batchCode, 'LT2612-CA15');
    assert.equal(doc.items[0].expiresAt, '2027-08-20');
    assert.equal(doc.items[0].batches.length, 1);
    assert.equal(unitCost(doc, 1), 19.9);
  });

  it('suporta múltiplos blocos <rastro> e ajusta custo unitário com frete e desconto', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<nfeProc><NFe><infNFe Id="NFe35261212345678000195550010000482911000482915">
  <ide><nNF>999</nNF><dhEmi>2026-12-18T10:00:00-03:00</dhEmi></ide>
  <emit><CNPJ>12345678000195</CNPJ><xNome>Fornecedor Teste</xNome></emit>
  <det nItem="1"><prod>
    <cProd>P1</cProd><cEAN>SEM GTIN</cEAN><xProd>Racao 25kg</xProd>
    <NCM>23091000</NCM><CFOP>5102</CFOP><uCom>SC</uCom>
    <qCom>10</qCom><vUnCom>100.00</vUnCom><vProd>1000.00</vProd>
    <vFrete>120.00</vFrete><vDesc>20.00</vDesc>
    <rastro><nLote>L-A</nLote><qLote>4</qLote><dVal>2027-05-01</dVal></rastro>
    <rastro><nLote>L-B</nLote><qLote>6</qLote><dVal>2027-09-01</dVal></rastro>
  </prod></det>
</infNFe></NFe></nfeProc>`;

    const doc = parseNfeSupplierXml(xml);
    assert.equal(doc.items[0].gtin, '');
    // (1000 + 120 - 20) / 10 = 110
    assert.equal(unitCost(doc, 0), 110);
    assert.equal(doc.items[0].freightBrl, 120);
    assert.equal(doc.items[0].discountBrl, 20);
    assert.equal(doc.items[0].batches.length, 2);
    assert.equal(doc.items[0].batches[0].batchCode, 'L-A');
    assert.equal(doc.items[0].batches[0].quantity, 4);
    assert.equal(doc.items[0].batches[1].batchCode, 'L-B');
    assert.equal(doc.items[0].batches[1].quantity, 6);
  });

  it('rejeita chave de acesso inválida e XML acima de 2 MB', () => {
    const badKeyXml = SAMPLE_SUPPLIER_NFE_XML.replace(
      'NFe35261212345678000195550010000482911000482915',
      'NFe12345',
    );
    assert.throws(() => parseNfeSupplierXml(badKeyXml), /44 dígitos/);

    const oversized = `<?xml version="1.0"?><nfeProc>${' '.repeat(MAX_NFE_XML_BYTES + 10)}</nfeProc>`;
    assert.throws(() => parseNfeSupplierXml(oversized), /2 MB/);
  });

  it('acentos e símbolos escritos como código, tag vazia e protocolo de outra nota', () => {
    const read = (change: (xml: string) => string) => parseNfeSupplierXml(change(SAMPLE_SUPPLIER_NFE_XML));
    const doc = read((xml) =>
      xml.replace('Racao CampoForte', 'Ra&#231;&#xE3;o &lt;C&amp;F&gt;').replace('<NCM>23091000</NCM>', '<NCM>23091000</NCM><CEST/>').replace('<infNFe ', '<infNFe\n  '),
    );
    assert.deepEqual([doc.items[0].name.slice(0, 13), doc.items[0].cest, doc.isAuthorized], ['Ração <C&F> C', '', false]);
    const protocol = (key: string, status: string) =>
      read((xml) => xml.replace('</NFe>', `</NFe><protNFe><infProt><chNFe>${key}</chNFe><cStat>${status}</cStat></infProt></protNFe>`)).isAuthorized;
    assert.deepEqual([protocol(doc.nfeKey, '100'), protocol(doc.nfeKey, '110'), protocol(`${doc.nfeKey.slice(0, 43)}0`, '100')], [true, false, false]);
  });

  it('texto em CDATA vale como está escrito, sem a marca do CDATA', () => {
    const nameIn = (xProd: string) => parseNfeSupplierXml(SAMPLE_SUPPLIER_NFE_XML.replace(/<xProd>[^<]*<\/xProd>/, `<xProd>${xProd}</xProd>`)).items[0].name;
    assert.equal(nameIn('<![CDATA[Ração A & B]]>'), 'Ração A & B');
    assert.equal(nameIn('Ração <![CDATA[A &amp; B]]> &amp; C'), 'Ração A &amp; B & C');
  });

  it('arquivo feito para travar é recusado em bem menos de um segundo', () => {
    const start = performance.now();
    const noise = '<det '.repeat(200_000);
    assert.throws(() => parseNfeSupplierXml(`<nfeProc><infNFe Id="NFe35261212345678000195550010000482911000482915">${noise}</infNFe></nfeProc>`), /Nenhum item/);
    assert.throws(() => parseNfeSupplierXml(`<nfeProc>${'<infNFe>'.repeat(200_000)}</nfeProc>`), /infNFe/);
    assert.ok(performance.now() - start < 1_000);
  });

  it('nota com mais itens do que a SEFAZ permite é recusada', () => {
    const item = SAMPLE_SUPPLIER_NFE_XML.slice(SAMPLE_SUPPLIER_NFE_XML.indexOf('<det nItem="1">'), SAMPLE_SUPPLIER_NFE_XML.indexOf('<det nItem="2">'));
    assert.throws(() => parseNfeSupplierXml(SAMPLE_SUPPLIER_NFE_XML.replace(item, item.repeat(991))), /no máximo 990 itens/);
  });
});
