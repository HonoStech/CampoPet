import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { UserRole } from '../../types/domain.ts';
import { can, canOpenSection, homeSection, maxDiscountPercent, rolesManagedBy, ROLES_WITH } from '../permissions.ts';
import type { Permission, StoreSection } from '../permissions.ts';
import { isMaskedValue, maskAddress } from '../masking.ts';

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

test('CARGO-19: o custo do produto é só do dono, e o caixa dá até 5% de desconto', () => {
  assert.deepEqual(ROLES.filter((role) => can(role, 'editCost')), ['admin']);
  assert.deepEqual(ROLES.slice(0, 3).map(maxDiscountPercent), [30, 30, 5]);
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

test('MASCARA-01: o endereço não aparece', () => {
  const masked = maskAddress('Rua das Flores, 123, Centro');
  assert.equal(masked, '••••••••');
  assert.equal(maskAddress(undefined), '—');
  assert.ok(isMaskedValue(masked));
  assert.equal(maskAddress(masked), masked, 'mascarar duas vezes não muda');
});
