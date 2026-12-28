import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInboundAcceptanceNotificationPayload,
  evaluateInboundAutoAcceptance,
  mergePersistedInboundNote,
  normalizeInboundAcceptanceMode,
} from '../fiscalAutomation.ts';
import { buildSanitizedFiscalConfigDTO } from '../../../server/fiscalProvider.ts';
import type { InboundDfeDocument } from '../../types/domain.ts';

test('normalizeInboundAcceptanceMode defaults safely to MANUAL and preserves explicit MANUAL/AUTO or legacy boolean', () => {
  assert.equal(normalizeInboundAcceptanceMode(undefined, undefined), 'MANUAL');
  assert.equal(normalizeInboundAcceptanceMode(null, undefined), 'MANUAL');
  assert.equal(normalizeInboundAcceptanceMode('', undefined), 'MANUAL');
  assert.equal(normalizeInboundAcceptanceMode('INVALID', undefined), 'MANUAL');

  assert.equal(normalizeInboundAcceptanceMode('AUTO', false), 'AUTO');
  assert.equal(normalizeInboundAcceptanceMode('auto', false), 'AUTO');
  assert.equal(normalizeInboundAcceptanceMode('MANUAL', true), 'MANUAL');
  assert.equal(normalizeInboundAcceptanceMode('manual', true), 'MANUAL');

  // Legacy fallback only when explicit mode is absent
  assert.equal(normalizeInboundAcceptanceMode(undefined, true), 'AUTO');
  assert.equal(normalizeInboundAcceptanceMode(undefined, false), 'MANUAL');
});

test('evaluateInboundAutoAcceptance enforces MANUAL mode blocking, strict 14-char CNPJ matching (numeric & alphanumeric), and manifest guards', () => {
  const storeCnpj = '12.345.678/0001-99';
  const sameCnpjDigits = '12345678000199';
  const otherCnpj = '98.765.432/0001-10';

  // 1. MANUAL mode blocks automatic acceptance even when CNPJ matches
  const blockedManual = evaluateInboundAutoAcceptance({
    acceptanceMode: 'MANUAL',
    storeCnpj,
    xmlDestinationCnpj: sameCnpjDigits,
    manifestStatus: 'pendente',
    importedToStock: false,
    hasXmlContent: true,
    isManualTrigger: false,
  });
  assert.equal(blockedManual.eligible, false);
  assert.equal(blockedManual.reasonCode, 'MANUAL_MODE_REQUIRED');
  assert.equal(blockedManual.shouldConfirmOperation, false);

  // 2. AUTO mode accepts when CNPJ matches (pendente -> shouldConfirmOperation: true)
  const autoEligiblePendente = evaluateInboundAutoAcceptance({
    acceptanceMode: 'AUTO',
    storeCnpj,
    xmlDestinationCnpj: sameCnpjDigits,
    manifestStatus: 'pendente',
    importedToStock: false,
    hasXmlContent: true,
  });
  assert.equal(autoEligiblePendente.eligible, true);
  assert.equal(autoEligiblePendente.reasonCode, 'ELIGIBLE');
  assert.equal(autoEligiblePendente.cnpjMatches, true);
  assert.equal(autoEligiblePendente.shouldConfirmOperation, true);

  // 3. AUTO mode accepts ciencia note and upgrades to formal confirmation
  const autoEligibleCiencia = evaluateInboundAutoAcceptance({
    acceptanceMode: 'AUTO',
    storeCnpj,
    xmlDestinationCnpj: sameCnpjDigits,
    manifestStatus: 'ciencia',
    importedToStock: false,
    hasXmlContent: true,
  });
  assert.equal(autoEligibleCiencia.eligible, true);
  assert.equal(autoEligibleCiencia.shouldConfirmOperation, true);

  // 4. Already confirmed note does not re-send confirmacao, still eligible to import stock if not imported yet
  const autoConfirmedNotImported = evaluateInboundAutoAcceptance({
    acceptanceMode: 'AUTO',
    storeCnpj,
    xmlDestinationCnpj: sameCnpjDigits,
    manifestStatus: 'confirmacao',
    importedToStock: false,
    hasXmlContent: true,
  });
  assert.equal(autoConfirmedNotImported.eligible, true);
  assert.equal(autoConfirmedNotImported.shouldConfirmOperation, false);

  // 5. Alphanumeric CNPJ (NT 2025.001 / Receita Federal 2026) normalized & matched strictly
  const alphaEligible = evaluateInboundAutoAcceptance({
    acceptanceMode: 'AUTO',
    storeCnpj: '12.ABC.345/0001-99',
    xmlDestinationCnpj: '12abc345000199',
    manifestStatus: 'pendente',
    importedToStock: false,
    hasXmlContent: true,
  });
  assert.equal(alphaEligible.eligible, true);
  assert.equal(alphaEligible.cnpjMatches, true);

  // 6. Mismatched CNPJ is strictly rejected in BOTH AUTO and MANUAL triggers
  const autoMismatch = evaluateInboundAutoAcceptance({
    acceptanceMode: 'AUTO',
    storeCnpj,
    xmlDestinationCnpj: otherCnpj,
    manifestStatus: 'pendente',
    importedToStock: false,
    hasXmlContent: true,
  });
  assert.equal(autoMismatch.eligible, false);
  assert.equal(autoMismatch.reasonCode, 'CNPJ_MISMATCH');

  const manualMismatch = evaluateInboundAutoAcceptance({
    acceptanceMode: 'MANUAL',
    storeCnpj,
    xmlDestinationCnpj: otherCnpj,
    manifestStatus: 'pendente',
    importedToStock: false,
    hasXmlContent: true,
    isManualTrigger: true,
  });
  assert.equal(manualMismatch.eligible, false);
  assert.equal(manualMismatch.reasonCode, 'CNPJ_MISMATCH');

  // 7. Missing store CNPJ or missing destination CNPJ is NEVER bypassed
  const missingStoreCnpj = evaluateInboundAutoAcceptance({
    acceptanceMode: 'AUTO',
    storeCnpj: '',
    xmlDestinationCnpj: sameCnpjDigits,
    manifestStatus: 'pendente',
    importedToStock: false,
    hasXmlContent: true,
  });
  assert.equal(missingStoreCnpj.eligible, false);
  assert.equal(missingStoreCnpj.reasonCode, 'STORE_CNPJ_MISSING');

  const missingDestCnpj = evaluateInboundAutoAcceptance({
    acceptanceMode: 'AUTO',
    storeCnpj,
    xmlDestinationCnpj: '',
    noteDestinationCnpj: '1234',
    manifestStatus: 'pendente',
    importedToStock: false,
    hasXmlContent: true,
  });
  assert.equal(missingDestCnpj.eligible, false);
  assert.equal(missingDestCnpj.reasonCode, 'NOTE_DEST_CNPJ_MISSING');

  // 8. Notes rejected by merchant (desconhecimento / nao_realizada) are never auto-accepted
  for (const rejectedStatus of ['desconhecimento', 'nao_realizada'] as const) {
    const res = evaluateInboundAutoAcceptance({
      acceptanceMode: 'AUTO',
      storeCnpj,
      xmlDestinationCnpj: sameCnpjDigits,
      manifestStatus: rejectedStatus,
      importedToStock: false,
      hasXmlContent: true,
    });
    assert.equal(res.eligible, false);
    assert.equal(res.reasonCode, 'REJECTED_BY_MERCHANT');
  }

  // 9. Already imported notes are skipped idempotently
  const alreadyImported = evaluateInboundAutoAcceptance({
    acceptanceMode: 'AUTO',
    storeCnpj,
    xmlDestinationCnpj: sameCnpjDigits,
    manifestStatus: 'confirmacao',
    importedToStock: true,
    hasXmlContent: true,
  });
  assert.equal(alreadyImported.eligible, false);
  assert.equal(alreadyImported.reasonCode, 'ALREADY_INTEGRATED');

  // 10. Summary resNFe (without full XML) cannot enter stock yet
  const noXml = evaluateInboundAutoAcceptance({
    acceptanceMode: 'AUTO',
    storeCnpj,
    noteDestinationCnpj: sameCnpjDigits,
    manifestStatus: 'pendente',
    importedToStock: false,
    hasXmlContent: false,
  });
  assert.equal(noXml.eligible, false);
  assert.equal(noXml.reasonCode, 'XML_UNAVAILABLE');
  assert.equal(noXml.shouldConfirmOperation, true);

  // 11. Manual trigger in MANUAL mode succeeds when CNPJ matches
  const manualEligible = evaluateInboundAutoAcceptance({
    acceptanceMode: 'MANUAL',
    storeCnpj,
    xmlDestinationCnpj: sameCnpjDigits,
    manifestStatus: 'pendente',
    importedToStock: false,
    hasXmlContent: true,
    isManualTrigger: true,
  });
  assert.equal(manualEligible.eligible, true);
  assert.equal(manualEligible.reasonCode, 'ELIGIBLE');
});

test('mergePersistedInboundNote never regresses importedToStock, manifestStatus, acceptance metadata, or taxAdjustments on DistDF-e refresh', () => {
  const incomingFresh: InboundDfeDocument = {
    id: 'inb_48219',
    provider: 'notaas',
    nsu: '000000000000101',
    accessKey: '35261209876543000188550010000482191000482191',
    number: '48219',
    serie: '001',
    issuerName: 'DISTRIBUIDORA AGROVET BRASIL LTDA',
    issuerCnpjMasked: '**.***.***/****-88',
    issuedAt: '2026-12-20T10:00:00.000Z',
    totalBrl: 3420.5,
    manifestStatus: 'pendente',
    xmlAvailable: true,
    importedToStock: false,
  };

  const persisted: Partial<InboundDfeDocument> = {
    manifestStatus: 'confirmacao',
    importedToStock: true,
    integratedItemsCount: 4,
    acceptanceModeApplied: 'AUTO',
    acceptedAt: '2026-12-24T10:00:00.000Z',
    acceptedByUid: 'uid_merchant_1',
    autoIntegratedAt: '2026-12-24T10:00:00.000Z',
    xmlContent: '<nfeProc>cached</nfeProc>',
    taxAdjustments: [
      {
        itemNumber: 1,
        productName: 'Racao Premium 15kg',
        ncm: '23091000',
        gtin: '789000000001',
        taxArea: 'racao_nutricao',
        taxAreaLabel: 'Ração e Nutrição Animal',
        emitterUf: 'SP',
        storeUf: 'SP',
        interstate: false,
        cfop: '1102',
        csosn: '102',
        icmsPercent: 18,
        pisPercent: 1.65,
        cofinsPercent: 7.6,
        ibsPercent: 0.1,
        cbsPercent: 0.9,
        monofasicoPisCofins: false,
        adjustmentNote: 'Alíquota aplicada por área',
      },
    ],
  };

  const merged = mergePersistedInboundNote(incomingFresh, persisted);
  assert.equal(merged.manifestStatus, 'confirmacao');
  assert.equal(merged.importedToStock, true);
  assert.equal(merged.integratedItemsCount, 4);
  assert.equal(merged.acceptanceModeApplied, 'AUTO');
  assert.equal(merged.acceptedAt, '2026-12-24T10:00:00.000Z');
  assert.equal(merged.acceptedByUid, 'uid_merchant_1');
  assert.equal(merged.xmlContent, '<nfeProc>cached</nfeProc>');
  assert.equal(merged.taxAdjustments?.length, 1);
});

test('buildInboundAcceptanceNotificationPayload creates deterministic, length-clamped payloads for AUTO and MANUAL modes', () => {
  const key = '35261209876543000188550010000482191000482191';
  const autoPayload = buildInboundAcceptanceNotificationPayload({
    storeId: 'store_abc',
    accessKey: key,
    nfeNumber: '48219',
    nfeSerie: '001',
    supplierName: 'Distribuidora AgroPet Brasil LTDA',
    totalBrl: 1250.75,
    itemsIntegratedCount: 3,
    batchesCreatedCount: 3,
    acceptanceMode: 'AUTO',
    createdAtIso: '2026-12-24T12:00:00.000Z',
  });

  assert.equal(autoPayload.id, `notif_nfe_${key.slice(-16)}`);
  assert.equal(autoPayload.type, 'inbound_nfe_auto_accepted');
  assert.equal(autoPayload.acceptanceMode, 'AUTO');
  assert.equal(autoPayload.read, false);
  assert.ok(autoPayload.title.includes('Aceite automático'));
  assert.ok(autoPayload.message.includes('aceita automaticamente'));
  assert.ok(autoPayload.title.length <= 160);
  assert.ok(autoPayload.message.length <= 500);

  const manualPayload = buildInboundAcceptanceNotificationPayload({
    storeId: 'store_abc',
    accessKey: key,
    nfeNumber: '48219',
    nfeSerie: '001',
    supplierName: 'X'.repeat(300),
    totalBrl: 99.9,
    itemsIntegratedCount: 1,
    batchesCreatedCount: 1,
    acceptanceMode: 'MANUAL',
  });
  assert.equal(manualPayload.type, 'inbound_nfe_manual_accepted');
  assert.equal(manualPayload.acceptanceMode, 'MANUAL');
  assert.equal(manualPayload.supplierName.length, 120);
  assert.ok(manualPayload.title.includes('Aceite manual'));
});

test('buildSanitizedFiscalConfigDTO exposes inboundAcceptanceMode synchronized with legacy autoIntegrateInboundNfe', () => {
  const defaultManual = buildSanitizedFiscalConfigDTO({
    storeId: 'store_1',
    storeData: { cnpj: '12345678000199', name: 'Loja 1' },
    fiscalDoc: {},
    secrets: {},
    origin: 'https://campopet.store',
  });
  assert.equal(defaultManual.inboundAcceptanceMode, 'MANUAL');
  assert.equal(defaultManual.autoIntegrateInboundNfe, false);

  const explicitAuto = buildSanitizedFiscalConfigDTO({
    storeId: 'store_2',
    storeData: { cnpj: '12345678000199', name: 'Loja 2' },
    fiscalDoc: { inboundAcceptanceMode: 'AUTO' },
    secrets: {},
    origin: 'https://campopet.store',
  });
  assert.equal(explicitAuto.inboundAcceptanceMode, 'AUTO');
  assert.equal(explicitAuto.autoIntegrateInboundNfe, true);

  const legacyAuto = buildSanitizedFiscalConfigDTO({
    storeId: 'store_3',
    storeData: { cnpj: '12345678000199', name: 'Loja 3' },
    fiscalDoc: { autoIntegrateInboundNfe: true },
    secrets: {},
    origin: 'https://campopet.store',
  });
  assert.equal(legacyAuto.inboundAcceptanceMode, 'AUTO');
  assert.equal(legacyAuto.autoIntegrateInboundNfe, true);
});
