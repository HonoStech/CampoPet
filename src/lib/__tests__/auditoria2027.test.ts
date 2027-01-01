import assert from 'node:assert/strict';
import test from 'node:test';
import { findBlockedRequest } from '../../../server/requestGuard.ts';
import { findSecretProblems } from '../../../server/secretCheck.ts';

test('findSecretProblems rejeita APP_ENCRYPTION_KEY_PREVIOUS curta ou fraca', () => {
  const validCurrent = 'k9f8e7d6c5b4a3210987654321fedcba9876543210abcdef';
  const shortPrev = findSecretProblems({
    APP_ENCRYPTION_KEY: validCurrent,
    APP_ENCRYPTION_KEY_PREVIOUS: 'curta',
  });
  assert.ok(shortPrev.some((p) => p.name === 'APP_ENCRYPTION_KEY_PREVIOUS'));

  const weakPrev = findSecretProblems({
    APP_ENCRYPTION_KEY: validCurrent,
    APP_ENCRYPTION_KEY_PREVIOUS: 'changeme-changeme-changeme-changeme-1234',
  });
  assert.ok(weakPrev.some((p) => p.name === 'APP_ENCRYPTION_KEY_PREVIOUS'));

  const strongPrev = findSecretProblems({
    APP_ENCRYPTION_KEY: validCurrent,
    APP_ENCRYPTION_KEY_PREVIOUS: 'a1b2c3d4e5f60718293a4b5c6d7e8f901122334455667788',
  });
  assert.ok(!strongPrev.some((p) => p.name === 'APP_ENCRYPTION_KEY_PREVIOUS'));
});

test('findBlockedRequest bloqueia travessia com codificação tripla', () => {
  assert.equal(findBlockedRequest('GET', '/api/files/%25252e%25252e%25252fetc%25252fpasswd'), 'injection');
  assert.equal(findBlockedRequest('GET', '/api/public/stores/demo_campopet/catalog'), '');
});
