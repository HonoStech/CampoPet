import assert from 'node:assert/strict';
import test from 'node:test';
import {
  mapFirebaseAuthError,
  normalizeAuthEmail,
  validateEmail,
  validateLoginForm,
  validateSignUpForm,
} from '../authValidation.ts';
import {
  PUBLIC_DEMO_ANIMALS,
  PUBLIC_DEMO_BATCHES,
  PUBLIC_DEMO_CATEGORIES,
  PUBLIC_DEMO_CUSTOMERS,
  PUBLIC_DEMO_ORDERS,
  PUBLIC_DEMO_PRODUCT_SEEDS,
  PUBLIC_DEMO_REGISTER_SESSIONS,
  PUBLIC_DEMO_STORE,
  PUBLIC_DEMO_SUBSCRIPTIONS,
  PUBLIC_DEMO_VARIANTS,
} from '../publicDemoFixtures.ts';
import {
  createScaleStabilityTracker,
  detectScaleCapabilities,
  parseHidScaleReport,
  parseManualWeightKg,
  parseScaleFrame,
  SCALE_STABILITY_MS,
} from '../scaleEngine.ts';

// --- 1. Motor de Balança Serial / USB ---

test('parseScaleFrame interpreta quadros Toledo, Filizola, gramas e vírgula', () => {
  const st = parseScaleFrame('ST,GS,+001.250kg');
  assert.ok(st);
  assert.equal(st.weightKg, 1.25);
  assert.equal(st.unit, 'kg');
  assert.equal(st.stableFlag, true);

  const us = parseScaleFrame('US,GS,+001.240kg');
  assert.ok(us);
  assert.equal(us.weightKg, 1.24);
  assert.equal(us.stableFlag, false);

  const p03 = parseScaleFrame('\x0201250\x03');
  assert.ok(p03);
  assert.equal(p03.weightKg, 1.25);
  assert.equal(p03.unit, 'g');

  const filizola = parseScaleFrame('P002.500');
  assert.ok(filizola);
  assert.equal(filizola.weightKg, 2.5);

  const comma = parseScaleFrame('1,350 kg');
  assert.ok(comma);
  assert.equal(comma.weightKg, 1.35);

  const grams = parseScaleFrame('850 g');
  assert.ok(grams);
  assert.equal(grams.weightKg, 0.85);
  assert.equal(grams.unit, 'g');

  // Códigos de erro e valores inválidos
  assert.equal(parseScaleFrame('NNNNN'), null);
  assert.equal(parseScaleFrame('IIIII'), null);
  assert.equal(parseScaleFrame('ERR 01'), null);
  assert.equal(parseScaleFrame('999.999 kg'), null);
  assert.equal(parseScaleFrame(''), null);
});

test('parseHidScaleReport interpreta relatórios binários USB HID Usage Page 0x8D', () => {
  // reportId=0x03, status=0x04(stable), unit=0x03(kg), scaling=-3(0xFD), weight=1250(0xE2, 0x04)
  const kgStable = new Uint8Array([0x03, 0x04, 0x03, 0xfd, 0xe2, 0x04]);
  const r1 = parseHidScaleReport(kgStable);
  assert.ok(r1);
  assert.equal(r1.weightKg, 1.25);
  assert.equal(r1.unit, 'kg');
  assert.equal(r1.stableFlag, true);

  // Sem reportId, status=0x03(in motion), unit=0x02(g), scaling=0, weight=750(0xEE, 0x02)
  const gUnstable = new Uint8Array([0x03, 0x02, 0x00, 0xee, 0x02]);
  const r2 = parseHidScaleReport(gUnstable);
  assert.ok(r2);
  assert.equal(r2.weightKg, 0.75);
  assert.equal(r2.unit, 'g');
  assert.equal(r2.stableFlag, false);

  // Sobrecarga (0x06) ou falha (0x01) devem retornar null
  assert.equal(parseHidScaleReport(new Uint8Array([0x03, 0x06, 0x03, 0xfd, 0xe2, 0x04])), null);
  assert.equal(parseHidScaleReport(new Uint8Array([0x03, 0x01, 0x03, 0xfd, 0x00, 0x00])), null);
});

test('parseManualWeightKg aceita vírgula/ponto e rejeita entradas inválidas', () => {
  assert.equal(parseManualWeightKg('1,250'), 1.25);
  assert.equal(parseManualWeightKg('0.75'), 0.75);
  assert.equal(parseManualWeightKg(' 2,500 '), 2.5);
  assert.equal(parseManualWeightKg('0'), null);
  assert.equal(parseManualWeightKg('-1.2'), null);
  assert.equal(parseManualWeightKg('abc'), null);
  assert.equal(parseManualWeightKg('450'), null);
});

test('createScaleStabilityTracker insere uma única vez após 1,5 s estável e re-arma ao zerar', () => {
  assert.equal(SCALE_STABILITY_MS, 1500);
  const tracker = createScaleStabilityTracker({
    stabilityMs: 1500,
    toleranceKg: 0.005,
    minWeightKg: 0.01,
  });

  // Inicialmente sem peso
  assert.equal(tracker.update({ weightKg: 0, stableFlag: true, nowMs: 0 }).status, 'idle');

  // Oscilando (US) não inicia contagem
  const unstable = tracker.update({ weightKg: 1.2, stableFlag: false, nowMs: 100 });
  assert.equal(unstable.status, 'unstable');
  assert.equal(unstable.shouldCommit, false);

  // Primeiro instante estável
  const s0 = tracker.update({ weightKg: 1.25, stableFlag: true, nowMs: 1000 });
  assert.equal(s0.status, 'stabilizing');
  assert.equal(s0.shouldCommit, false);
  assert.equal(s0.progress, 0);

  // Micro-variação dentro da tolerância (±5 g) mantém contagem
  const sMid = tracker.update({ weightKg: 1.253, stableFlag: true, nowMs: 1750 });
  assert.equal(sMid.status, 'stabilizing');
  assert.equal(sMid.shouldCommit, false);
  assert.equal(Math.round(sMid.progress * 100), 50);

  // Variação maior (> 5 g) reinicia a contagem de 1,5 s
  const sJump = tracker.update({ weightKg: 1.32, stableFlag: true, nowMs: 2000 });
  assert.equal(sJump.status, 'stabilizing');
  assert.equal(sJump.elapsedMs, 0);
  assert.equal(sJump.shouldCommit, false);

  // Ainda antes de 1,5 s desde o salto (2000 + 1499 = 3499)
  const sBefore = tracker.update({ weightKg: 1.32, stableFlag: true, nowMs: 3499 });
  assert.equal(sBefore.shouldCommit, false);

  // Exatamente 1,5 s após estabilizar em 1,32 kg (2000 + 1500 = 3500) -> dispara UMA vez
  const sCommit = tracker.update({ weightKg: 1.32, stableFlag: true, nowMs: 3500 });
  assert.equal(sCommit.status, 'committed');
  assert.equal(sCommit.shouldCommit, true);
  assert.equal(sCommit.committedWeightKg, 1.32);

  // Leituras seguintes sem retirar da balança NÃO duplicam o lançamento
  const sDup = tracker.update({ weightKg: 1.32, stableFlag: true, nowMs: 5000 });
  assert.equal(sDup.status, 'committed');
  assert.equal(sDup.shouldCommit, false);

  // Retirou o produto (peso zerou) -> re-arma para próxima pesagem
  const sZero = tracker.update({ weightKg: 0, stableFlag: true, nowMs: 5500 });
  assert.equal(sZero.status, 'idle');
  assert.equal(sZero.committed, false);

  tracker.update({ weightKg: 0.8, stableFlag: true, nowMs: 6000 });
  const sNext = tracker.update({ weightKg: 0.8, stableFlag: true, nowMs: 7500 });
  assert.equal(sNext.shouldCommit, true);
  assert.equal(sNext.committedWeightKg, 0.8);
});

test('detectScaleCapabilities retorna estrutura segura mesmo fora do navegador', () => {
  const caps = detectScaleCapabilities();
  assert.equal(typeof caps.serial, 'boolean');
  assert.equal(typeof caps.hid, 'boolean');
  assert.equal(typeof caps.usb, 'boolean');
  assert.equal(typeof caps.anyHardwareApi, 'boolean');
});

// --- 2. Validação e erros de autenticação por E-mail/Senha ---

test('validação de login e cadastro por e-mail', () => {
  assert.equal(normalizeAuthEmail('  Cliente@Loja.COM.BR '), 'cliente@loja.com.br');
  assert.equal(validateEmail('cliente@loja.com.br').valid, true);
  assert.equal(validateEmail('invalido').valid, false);
  assert.equal(validateLoginForm('cliente@loja.com.br', '123456').valid, true);
  assert.equal(validateLoginForm('cliente@loja.com.br', '123').valid, false);

  assert.equal(
    validateSignUpForm({
      displayName: 'Carlos Almeida',
      email: 'carlos@agro.com.br',
      password: 'Password123',
      confirmPassword: 'Password123',
    }).valid,
    true,
  );
  assert.equal(
    validateSignUpForm({
      displayName: 'C',
      email: 'carlos@agro.com.br',
      password: 'Password123',
      confirmPassword: 'Password123',
    }).valid,
    false,
  );
  assert.equal(
    validateSignUpForm({
      displayName: 'Carlos Almeida',
      email: 'carlos@agro.com.br',
      password: 'Password123',
      confirmPassword: 'Diferente',
    }).valid,
    false,
  );
});

test('mapFirebaseAuthError traduz códigos Firebase para mensagens claras em português', () => {
  assert.match(mapFirebaseAuthError({ code: 'auth/invalid-credential' }), /E-mail ou senha/);
  assert.match(mapFirebaseAuthError({ code: 'auth/email-already-in-use' }), /Já existe uma conta/);
  assert.match(mapFirebaseAuthError({ code: 'auth/weak-password' }), /6 caracteres/);
  assert.match(mapFirebaseAuthError({ code: 'auth/operation-not-allowed' }), /Sign-in method/);
  assert.match(mapFirebaseAuthError({ code: 'auth/too-many-requests' }), /Muitas tentativas/);
});

// --- 3. Integridade dos dados do Modo Demonstração público ---

test('publicDemoFixtures contém produtos, variantes a granel, lotes e caixa aberto', () => {
  assert.equal(PUBLIC_DEMO_STORE.isDemo, true);
  assert.ok(PUBLIC_DEMO_CATEGORIES.length >= 4);
  assert.ok(PUBLIC_DEMO_PRODUCT_SEEDS.length >= 5);
  assert.ok(PUBLIC_DEMO_CUSTOMERS.length >= 1);
  assert.ok(PUBLIC_DEMO_ANIMALS.length >= 1);
  assert.ok(PUBLIC_DEMO_ORDERS.length >= 1);
  assert.ok(PUBLIC_DEMO_SUBSCRIPTIONS.length >= 1);
  assert.ok(PUBLIC_DEMO_REGISTER_SESSIONS.some((s) => s.status === 'open'));

  const bulkVariants = PUBLIC_DEMO_VARIANTS.filter((v) => v.isBulk && v.active);
  assert.ok(bulkVariants.length >= 2, 'Deve haver variantes a granel para testar a balança no PDV Demo');

  for (const variant of bulkVariants) {
    assert.ok(variant.salePrice > 0);
    assert.ok(
      PUBLIC_DEMO_BATCHES.some((b) => b.variantId === variant.id && b.status === 'ativo'),
      `Variante a granel ${variant.id} deve ter lote ativo para FEFO`,
    );
  }
});
