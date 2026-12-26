import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_NFE_XML_BYTES,
  parseNfeSupplierXml,
  SAMPLE_SUPPLIER_NFE_XML,
} from '../nfeXmlParser.ts';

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
    assert.equal(doc.items[1].unitCost, 19.9);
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
    assert.equal(doc.items[0].unitCost, 110);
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
});
