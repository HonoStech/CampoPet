import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeFiscalItemTotalCents,
  computeRegularRegimeIbsCbs,
  filterFiscalEligibleItems,
  getMonthlyXmlAvailability,
  getPreviousClosedMonth,
  inferUfFromAccessKey,
  resolveIcmsSituationCode,
  resolveOutboundSaleCfop,
  validateAndNormalizeFiscalTotals,
} from '../fiscalAutomation.ts';
import { parseNfeSupplierXml } from '../nfeXmlParser.ts';
import { buildZipBuffer, computeCrc32 } from '../../../server/zipBuilder.ts';

describe('Automação Fiscal — Itens Manuais (Sem NF), Download Mensal XML, CFOP e códigos do ICMS', () => {
  it('separa corretamente itens manuais marcados como excludeFromFiscal sem lançá-los na nota', () => {
    const split = filterFiscalEligibleItems(
      [
        { name: 'Ração Golden 15kg', qty: 2, unitPrice: 150, excludeFromFiscal: false },
        { name: 'Petisco Avulso Manual', qty: 1, unitPrice: 40, excludeFromFiscal: true },
        { name: 'Antipulgas 10kg', qty: 1, unitPrice: 100 },
      ],
      10,
    );

    assert.equal(split.fiscalItems.length, 2);
    assert.equal(split.excludedManualItems.length, 1);
    assert.equal(split.allExcluded, false);
    assert.equal(split.fiscalSubtotalBrl, 400);
    assert.equal(split.fiscalDiscountBrl, 40);
    assert.equal(split.fiscalTotalBrl, 360);
  });

  it('sinaliza allExcluded=true quando todos os itens do carrinho são manuais (sem NF)', () => {
    const split = filterFiscalEligibleItems([
      { name: 'Lote Manual 1', qty: 3, unitPrice: 25, excludeFromFiscal: true },
      { name: 'Lote Manual 2', qty: 1, unitPrice: 10, excludeFromFiscal: true },
    ]);

    assert.equal(split.fiscalItems.length, 0);
    assert.equal(split.excludedManualItems.length, 2);
    assert.equal(split.allExcluded, true);
    assert.equal(split.fiscalTotalBrl, 0);
  });

  it('libera download dos XMLs emitidos exclusivamente a partir do 1º dia do mês subsequente', () => {
    // Em 23/12/2026: dezembro/2026 está bloqueado até 01/01/2027; novembro/2026 está liberado desde 01/12/2026
    const dec23 = new Date('2026-12-23T15:00:00Z');
    const currentMonthStatus = getMonthlyXmlAvailability('2026-12', dec23);
    assert.equal(currentMonthStatus.isAvailable, false);
    assert.equal(currentMonthStatus.availableFromIso, '2027-01-01');
    assert.equal(currentMonthStatus.availableFromBr, '01/01/2027');

    const prevMonthStatus = getMonthlyXmlAvailability('2026-11', dec23);
    assert.equal(prevMonthStatus.isAvailable, true);
    assert.equal(prevMonthStatus.availableFromIso, '2026-12-01');

    // No 1º dia do mês subsequente (01/01/2027 em America/Sao_Paulo), 2026-12 é liberado
    const jan01 = new Date('2027-01-01T12:00:00Z');
    const unlockedStatus = getMonthlyXmlAvailability('2026-12', jan01);
    assert.equal(unlockedStatus.isAvailable, true);
    assert.equal(unlockedStatus.availableFromIso, '2027-01-01');

    // Virada de ano no cálculo do mês anterior fechado
    assert.equal(getPreviousClosedMonth(jan01), '2026-12');
    assert.equal(getPreviousClosedMonth(dec23), '2026-11');

    // Competência malformada deve rejeitar
    assert.throws(() => getMonthlyXmlAvailability('2026-13', dec23), /Competência inválida/);
  });

  it('gera arquivo ZIP válido (PKZIP 2.0 + CRC32) com XMLs mensais intactos', () => {
    const xmlA = '<?xml version="1.0"?><nfeProc><NFe>NOTA-1</NFe></nfeProc>';
    const xmlB = '<?xml version="1.0"?><nfeProc><NFe>NOTA-2</NFe></nfeProc>';
    const zip = buildZipBuffer([
      { name: 'mod65_serie001_num101.xml', content: xmlA },
      { name: 'mod55_serie001_num202.xml', content: xmlB },
    ]);

    // Assinatura PKZIP Local File Header (PK\x03\x04) e EOCD (PK\x05\x06)
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);
    assert.equal(zip.readUInt16LE(zip.length - 12), 2);
    assert.equal(zip.includes(Buffer.from('mod65_serie001_num101.xml', 'utf8')), true);
    assert.equal(zip.includes(Buffer.from(xmlA, 'utf8')), true);
    assert.equal(zip.includes(Buffer.from(xmlB, 'utf8')), true);
    assert.equal(computeCrc32(Buffer.from('123456789', 'utf8')), 0xcbf43926);
  });

  it('o CST ou CSOSN decide o CFOP da venda; o digitado fica quando não o contradiz', () => {
    const cfop = (csosn: string, rawCfop: string, extra: Partial<Parameters<typeof resolveOutboundSaleCfop>[0]> = {}) =>
      resolveOutboundSaleCfop({ csosn, rawCfop, model: '55', storeUf: 'SP', ...extra });
    // Rejeições 382 e 386: imposto já pago por substituição pede 5405; o resto, 5102.
    assert.deepEqual([cfop('500', '5102'), cfop('60', '5102'), cfop('102', '5405'), cfop('00', '5405')], ['5405', '5405', '5102', '5102']);
    assert.deepEqual([cfop('102', '5101'), cfop('500', '5656'), cfop('102', '2102'), cfop('500', '1403')], ['5101', '5656', '5102', '5405']);
    const outside = { customerUf: 'MG' };
    assert.deepEqual([cfop('102', '5102', outside), cfop('500', '5405', outside), cfop('102', '6102')], ['6102', '6404', '5102']);
    // Consumidor de outro estado: 6108 para revenda, com ou sem ST, e 6107 para o que a loja fabrica.
    const consumer = { customerUf: 'MG', toConsumer: true };
    assert.deepEqual([cfop('102', '5102', consumer), cfop('500', '5405', consumer), cfop('102', '1102', consumer), cfop('102', '5101', consumer), cfop('102', '5102', { toConsumer: true })], ['6108', '6108', '6108', '6107', '5102']);
    assert.deepEqual([cfop('60', '', { isReturn: true }), cfop('60', '', { isReturn: true, isEntry: true })], ['5411', '1411']);
    // Sem CST, vale o que o cadastro diz.
    assert.deepEqual([cfop('', '5405'), cfop('', '', { icmsSt: true }), cfop('', '')], ['5405', '5405', '5102']);
  });

  it('o MEI só usa os códigos que a SEFAZ aceita dele', () => {
    assert.deepEqual(['102', '300', '500', '60', '101', '900', ''].map((code) => resolveIcmsSituationCode(code, 'mei')), ['102', '300', '102', '102', '102', '900', '102']);
    assert.equal(resolveIcmsSituationCode('60', 'simples_nacional'), '500');
    assert.equal(resolveIcmsSituationCode('500', 'regime_regular'), '60');
  });

  it('a chave de acesso diz o estado de quem emitiu', () => {
    assert.equal(inferUfFromAccessKey('31261212345678000195550010000001011000001019'), 'MG');
    assert.equal(inferUfFromAccessKey(''), '');
  });

  it('extrai CNPJ destinatário e UF emitente no parser de NF-e de entrada', () => {
    const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
      <nfeProc><NFe><infNFe Id="NFe31261211222333000181550010000012341000001234">
        <ide><nNF>1234</nNF><serie>1</serie><dhEmi>2026-12-20T10:00:00-03:00</dhEmi></ide>
        <emit><CNPJ>11222333000181</CNPJ><xNome>Distribuidora Agro MG</xNome><enderEmit><UF>MG</UF></enderEmit></emit>
        <dest><CNPJ>44555666000199</CNPJ><xNome>CampoPet Loja Matriz</xNome></dest>
        <det nItem="1">
          <prod>
            <cProd>RAC15</cProd>
            <cEAN>7891234567890</cEAN>
            <xProd>Ração Premium 15kg</xProd>
            <NCM>23091000</NCM>
            <CFOP>6102</CFOP>
            <uCom>UN</uCom>
            <qCom>5.000</qCom>
            <vUnCom>120.00</vUnCom>
            <vProd>600.00</vProd>
          </prod>
        </det>
      </infNFe></NFe></nfeProc>`;

    const parsed = parseNfeSupplierXml(sampleXml);
    assert.equal(parsed.supplierUf, 'MG');
    assert.equal(parsed.destinationCnpj, '44555666000199');
    assert.equal(parsed.items.length, 1);
    assert.equal(parsed.items[0].ncm, '23091000');
  });

  it('preserva até 10 casas decimais no preço unitário (evita rejeição 629) e 4 casas nas alíquotas IBS/CBS', () => {
    assert.equal(computeFiscalItemTotalCents(1000, 0.00555), 555);
    assert.equal(computeFiscalItemTotalCents(1.255, 19.99), 2509);
    const rate = computeRegularRegimeIbsCbs({
      taxRegime: 'regime_regular',
      itemNetCents: 100_00,
      storeIbsPercent: 0.1234,
      storeCbsPercent: 8.8765,
      ibsCbsClass: '000001',
    });
    assert.deepEqual([rate?.pIBS, rate?.pCBS], [0.1234, 8.8765]);
  });

  it('FISCAL-RATEIO: o desconto da venda é dividido inteiro, mesmo com um último item de centavos', () => {
    for (const [last, discountBrl] of [[0.01, 11.97], [0.03, 10], [0.05, 5.55], [0.01, 119.89]]) {
      const items = [...Array.from({ length: 12 }, () => 9.99), last].map((unitPrice) => ({ name: 'Item', qty: 1, unitPrice }));
      const declaredTotalBrl = Math.round((12 * 9.99 + last - discountBrl) * 100) / 100;
      const result = validateAndNormalizeFiscalTotals({ items, discountBrl, declaredTotalBrl });
      assert.equal(result.discountBrl, discountBrl);
      assert.equal(result.items.reduce((sum, item) => sum + item.itemDiscountCents, 0), Math.round(discountBrl * 100));
      assert.ok(result.items.every((item) => item.itemDiscountCents >= 0 && item.itemNetCents >= 0));
    }
  });
});
