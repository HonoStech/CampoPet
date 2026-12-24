import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  classifyItemTaxArea,
  computeInboundItemTaxAdjustment,
  filterFiscalEligibleItems,
  getMonthlyXmlAvailability,
  getPreviousClosedMonth,
  inferUfFromAccessKey,
  mergeTaxAreaRules,
} from '../fiscalAutomation.ts';
import { parseNfeSupplierXml } from '../nfeXmlParser.ts';
import { buildZipBuffer, computeCrc32 } from '../../../server/zipBuilder.ts';

describe('Automação Fiscal — Itens Manuais (Sem NF), Download Mensal XML e Alíquotas por Área/Item', () => {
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

  it('classifica áreas fiscais por NCM/descrição e ajusta alíquotas interestaduais, monofásicas e por item', () => {
    assert.equal(classifyItemTaxArea('23091000', 'Ração Premium Cães'), 'racao_nutricao');
    assert.equal(classifyItemTaxArea('30049099', 'Antipulgas Mastigável'), 'farmacia_veterinaria');
    assert.equal(classifyItemTaxArea('38089199', 'Inseticida Rural 1L'), 'agropecuaria_defensivos');
    assert.equal(classifyItemTaxArea('31059090', 'Adubo NPK 10-10-10'), 'sementes_insumos');
    assert.equal(classifyItemTaxArea('33051000', 'Shampoo Pet Neutro'), 'higiene_acessorios');
    assert.equal(inferUfFromAccessKey('31261212345678000195550010000001011000001019'), 'MG');

    // Farmácia veterinária em operação interestadual MG -> SP: ICMS limitado a 12%, CFOP 2403, PIS/COFINS monofásico 0%
    const vetInterstate = computeInboundItemTaxAdjustment({
      itemNumber: 1,
      productName: 'Antipulgas Bravecto 10-20kg',
      ncm: '30049099',
      storeUf: 'SP',
      emitterUf: 'MG',
      taxRegime: 'simples_nacional',
      storeIbsPercent: 0.1,
      storeCbsPercent: 0.9,
    });
    assert.equal(vetInterstate.taxArea, 'farmacia_veterinaria');
    assert.equal(vetInterstate.interstate, true);
    assert.equal(vetInterstate.cfop, '2403');
    assert.equal(vetInterstate.csosn, '500');
    assert.equal(vetInterstate.icmsPercent, 12);
    assert.equal(vetInterstate.pisPercent, 0);
    assert.equal(vetInterstate.cofinsPercent, 0);
    assert.equal(vetInterstate.monofasicoPisCofins, true);

    // Operação interestadual SP -> BA (Sul/Sudeste para Nordeste): teto ICMS 7%
    const spToBa = computeInboundItemTaxAdjustment({
      itemNumber: 2,
      productName: 'Ração Adulto 15kg',
      ncm: '23091000',
      storeUf: 'BA',
      emitterUf: 'SP',
      taxRegime: 'simples_nacional',
    });
    assert.equal(spToBa.icmsPercent, 7);
    assert.equal(spToBa.cfop, '2102');

    // Override por área e por item individual
    const customAreaRules = mergeTaxAreaRules([
      { area: 'racao_nutricao', icmsPercent: 14, cfopEntradaInterna: '1102' },
    ]);
    const itemOverrideAdj = computeInboundItemTaxAdjustment({
      itemNumber: 3,
      productName: 'Ração Especial',
      ncm: '23091000',
      storeUf: 'SP',
      emitterUf: 'SP',
      areaRules: customAreaRules,
      itemOverride: {
        icmsPercent: 9.5,
        cfop: '1403',
        csosn: '500',
        ibsPercent: 0.25,
        cbsPercent: 1.15,
      },
    });
    assert.equal(itemOverrideAdj.icmsPercent, 9.5);
    assert.equal(itemOverrideAdj.cfop, '1403');
    assert.equal(itemOverrideAdj.csosn, '500');
    assert.equal(itemOverrideAdj.ibsPercent, 0.25);
    assert.equal(itemOverrideAdj.cbsPercent, 1.15);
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
});
