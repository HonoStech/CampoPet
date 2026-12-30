import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { UserRole } from '../../types/domain.ts';
import { can, canOpenSection, homeSection, rolesManagedBy, ROLES_WITH } from '../permissions.ts';
import type { Permission, StoreSection } from '../permissions.ts';
import { isMaskedValue, maskAddress, maskName } from '../masking.ts';

const ROLES: UserRole[] = ['admin', 'manager', 'cashier', 'stockist', 'customer'];
const allowed = (role: UserRole) => (Object.keys(ROLES_WITH) as Permission[]).filter((permission) => can(role, permission)).sort();

test('CARGO-01: cada cargo tem exatamente as permissões pedidas pelo dono do sistema', () => {
  assert.deepEqual(allowed('admin'), Object.keys(ROLES_WITH).sort());
  assert.deepEqual(allowed('manager'), [
    'controlled', 'customers', 'editCatalog', 'finance', 'manageNotes', 'receiveNotes', 'sell', 'settleCredit', 'team', 'viewStock',
  ]);
  assert.deepEqual(allowed('cashier'), ['sell', 'settleCredit', 'viewStock']);
  assert.deepEqual(allowed('stockist'), ['receiveNotes', 'viewStock']);
  assert.deepEqual(allowed('customer'), []);
  assert.equal(can(null, 'viewStock'), false);
});

test('CARGO-02: cada cargo abre só as suas seções, e a primeira tela é uma delas', () => {
  const sections: StoreSection[] = ['dashboard', 'pdv', 'orders', 'customers', 'catalog', 'stock', 'controlled', 'fiscal', 'financial', 'pro', 'billing', 'settings'];
  const opened = (role: UserRole) => sections.filter((section) => canOpenSection(role, section));
  assert.deepEqual(opened('admin'), sections);
  assert.deepEqual(opened('manager'), sections.filter((section) => section !== 'pro' && section !== 'billing'));
  assert.deepEqual(opened('cashier'), ['pdv', 'orders', 'stock', 'fiscal', 'financial']);
  assert.deepEqual(opened('stockist'), ['stock', 'fiscal']);
  assert.deepEqual(opened('customer'), []);
  assert.equal(canOpenSection('admin', 'inexistente'), false);
  for (const role of ROLES.slice(0, 4)) assert.ok(canOpenSection(role, homeSection(role)), role);
});

test('CARGO-03: o gerente só mexe em caixa e estoquista', () => {
  assert.deepEqual(rolesManagedBy('manager'), ['cashier', 'stockist']);
  assert.deepEqual(rolesManagedBy('admin'), ['admin', 'manager', 'cashier', 'stockist']);
  assert.deepEqual(rolesManagedBy('cashier'), []);
  assert.deepEqual(rolesManagedBy('stockist'), []);
});

test('MASCARA-01: nome e endereço não aparecem', () => {
  assert.equal(maskName('Maria da Silva'), 'M•••• S••••');
  assert.equal(maskName('  joão '), 'J••••');
  assert.equal(maskName(''), '—');
  assert.equal(maskName(null), '—');
  assert.equal(maskAddress('Rua das Flores, 123, Centro'), '••••••••');
  assert.equal(maskAddress(undefined), '—');
  for (const value of [maskName('Maria Silva'), maskAddress('Rua A')]) {
    assert.ok(isMaskedValue(value));
    assert.equal(maskName(value), value, 'mascarar duas vezes não muda');
  }
});

test('MASCARA-03: venda sem cliente continua legível', () => {
  for (const label of ['Consumidor Final', 'CONSUMIDOR FINAL', 'Consumidor Balcão', 'Diversos', 'Cliente não identificado']) assert.equal(maskName(label), label);
  assert.equal(maskName('Diversos Santos'), 'D•••• S••••');
});
