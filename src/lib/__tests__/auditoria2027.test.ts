import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { verifySaasMercadoPagoWebhookSignature } from '../../../server/mercadoPagoSaas.ts';
import { sendPage } from '../../../server/publicPages.ts';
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

test('verifySaasMercadoPagoWebhookSignature recusa sem segredo em produção (fail-closed)', () => {
  const prevEnv = process.env.NODE_ENV;
  const prevSecret = process.env.MERCADOPAGO_WEBHOOK_SECRET;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.MERCADOPAGO_WEBHOOK_SECRET;
    assert.equal(
      verifySaasMercadoPagoWebhookSignature({
        xSignature: undefined,
        xRequestId: undefined,
        dataId: '12345',
      }),
      false,
    );
    process.env.NODE_ENV = 'test';
    assert.equal(
      verifySaasMercadoPagoWebhookSignature({
        xSignature: undefined,
        xRequestId: undefined,
        dataId: '12345',
      }),
      true,
    );
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    if (prevSecret === undefined) delete process.env.MERCADOPAGO_WEBHOOK_SECRET;
    else process.env.MERCADOPAGO_WEBHOOK_SECRET = prevSecret;
  }
});

test('sendPage não guarda fallback index.html em cache fora de produção (LOJ-06)', async (t) => {
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  const dist = mkdtempSync(path.join(tmpdir(), 'campopet-pages-'));
  const app = express();
  app.get('/loja', (_req, res) => sendPage(res, dist, 'loja.html'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    rmSync(dist, { recursive: true });
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
  });

  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/loja`;
  assert.equal((await fetch(url)).status, 404);
  writeFileSync(path.join(dist, 'index.html'), 'entrada');
  assert.equal(await (await fetch(url)).text(), 'entrada');
  writeFileSync(path.join(dist, 'loja.html'), 'loja');
  assert.equal(await (await fetch(url)).text(), 'loja');
});
