/** Segurança do servidor: porteiro, limite de pedidos, corpo malicioso, código do administrador, trilha, cofre e cabeçalhos. */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { after, before, beforeEach } from 'node:test';
import express from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { rotateVault } from '../../scripts/trocar-chave-do-cofre.ts';
import { clientKey, findBlockedRequest, isUnsafeBody, limitRequestRate } from '../../server/requestGuard.ts';
import { findSecretProblems } from '../../server/secretCheck.ts';
import { decryptSecret, encryptSecret, reencryptFromPreviousKey } from '../../server/secretVault.ts';
import { useProductionHeaders } from '../../server/securityHeaders.ts';
import { startFiscalIntegrationHarness, SYNTHETIC_STORE_1, SYNTHETIC_TOKENS, type FiscalIntegrationHarness } from './harness.ts';

type Json = Record<string, unknown>;

let h: FiscalIntegrationHarness;

before(async () => {
  h = await startFiscalIntegrationHarness();
});
beforeEach(() => h.resetAndSeed());
after(() => h.close());

const auditOf = async (path: string) =>
  (await (h.db as unknown as Firestore).collection(path).get()).docs.map((doc) => doc.data() as Json);

/** Sobe um servidor pequeno só com a peça em teste. */
async function serve(app: express.Express, run: (baseUrl: string) => Promise<void>) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/** O `fetch` arruma o endereço antes de enviar; aqui ele vai como o invasor escreveu. */
const rawGet = (path: string) =>
  new Promise<number>((resolve, reject) => {
    const { hostname, port } = new URL(h.baseUrl);
    http.get({ hostname, port, path }, (res) => resolve(res.resume().statusCode || 0)).on('error', reject);
  });

test('SEG-01: o porteiro recusa varredura, volta de pasta e injeção, e deixa passar o uso normal', async () => {
  for (const path of ['/.env', '/.git/config', '/wp-login.php', '/%2eenv', '/backup.sql', '/phpmyadmin/']) {
    assert.equal(await rawGet(path), 404, path);
  }
  for (const path of ['/api/../../etc/passwd', '/api/health?f=..%2f..%2fetc', '/api/health?q=%3Cscript%3E', '/api/health?q=%00', '/api/%252e%252e/x', '/api/health?q=1+union+select+1']) {
    assert.equal(await rawGet(path), 400, path);
  }
  assert.equal(findBlockedRequest('TRACE', '/'), 'method');
  assert.equal(findBlockedRequest('GET', `/?q=${'a'.repeat(5000)}`), 'long_url');

  for (const url of [
    '/', '/api/health', '/?loja=campo-forte', '/?q=ra%C3%A7%C3%A3o+50%25+off', '/api/public/catalog/loja_1?q=select+gold+union', '/assets/index-Bx.js',
    '/.well-known/assetlinks.json', '/node_modules/.vite/deps/react.js', '/?retorno=https%3A%2F%2Fcampopet.store%2Fplanos&status=approved', '/manifest.webmanifest',
    '/api/stores/loja_1/fiscal/documents?de=2026-12-01&ate=2026-12-31', '/?nome=Jos%C3%A9..+e+filhos',
  ]) {
    assert.equal(findBlockedRequest('GET', url), '', url);
  }
});

test('SEG-02: quem passa do limite recebe 429 com o tempo de espera, e um caminho não gasta o limite do outro', async () => {
  const app = express();
  // Um centésimo do limite: 2 por minuto no catálogo público, 6 no resto.
  app.use('/api', limitRequestRate(0.01));
  app.use((_req, res) => void res.status(200).end());
  await serve(app, async (baseUrl) => {
    const statuses: number[] = [];
    for (let i = 0; i < 3; i += 1) statuses.push((await fetch(`${baseUrl}/api/public/plans`)).status);
    assert.deepEqual(statuses, [200, 200, 429]);
    const refused = await fetch(`${baseUrl}/api/public/plans`);
    assert.equal(((await refused.json()) as Json).error, 'RATE_LIMITED');
    const waitSec = Number(refused.headers.get('retry-after'));
    assert.ok(waitSec >= 1 && waitSec <= 60, `espera de ${waitSec}s`);
    assert.equal((await fetch(`${baseUrl}/api/org/billing`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/`)).status, 200, 'as páginas não entram na conta');
  });
  assert.equal(clientKey('::ffff:10.0.0.1'), '10.0.0.1');
  assert.equal(clientKey('2001:db8:1:2::9'), clientKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), 'o bloco inteiro da casa conta junto');
  assert.notEqual(clientKey('2001:db8:1:2::9'), clientKey('2001:db8:1:3::9'));
});

test('SEG-03: corpo com chave interna, lista solta, caractere nulo ou fundo demais é recusado antes da rota', async () => {
  const nested = (depth: number): unknown => (depth === 0 ? 1 : { a: nested(depth - 1) });
  for (const rawBody of [
    '{"email":"a@b.com","__proto__":{"role":"admin"}}',
    '{"a":{"constructor":{"prototype":{"x":1}}}}',
    '[1,2]',
    '{"email":"a\\u0000@b.com"}',
    JSON.stringify(nested(60)),
  ]) {
    const res = await h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/team/invites`, { token: SYNTHETIC_TOKENS.adminS1, rawBody });
    assert.equal(res.status, 400, rawBody.slice(0, 60));
    assert.equal(res.json?.error, 'INVALID_BODY');
  }
  assert.equal(isUnsafeBody({ items: [{ name: 'Ração', note: 'linha 1\nlinha 2', price: null }], xml: '<nfeProc/>' }), false);
  assert.equal(isUnsafeBody(undefined), false);
});

test('SEG-04: item com barra no código não leva a emissão da nota para outro documento do banco', async () => {
  const products = `stores/${SYNTHETIC_STORE_1}/products`;
  const issue = (ids: Json, n: number) =>
    h.request('POST', `/api/stores/${SYNTHETIC_STORE_1}/fiscal/nfce/emit`, {
      token: SYNTHETIC_TOKENS.cashierS1,
      body: {
        clientTransactionId: `tx_seg_000${n}`,
        orderOrSaleId: `sale_seg_000${n}`,
        customerName: 'CONSUMIDOR FINAL',
        paymentMethod: 'pix',
        totalBrl: 10,
        items: [{ name: 'Item avulso', unit: 'UN', qty: 1, unitPrice: 10, ...ids }],
      },
    });
  assert.equal((await issue({ productId: 'prod_racao_01' }, 1)).status, 201, 'o produto de verdade empresta a classificação dele');
  // Um documento guardado dentro de outro não é produto, mesmo que pareça.
  await h.db.doc(`${products}/prod_racao_01/copias/espelho`).set({ ...h.db.dumpDoc(`${products}/prod_racao_01`) });
  const nested = await issue({ productId: 'prod_racao_01/copias/espelho' }, 2);
  assert.ok(nested.status >= 400 && nested.status < 500, `respondeu ${nested.status}: ${nested.text}`);
  for (const [i, ids] of [{ variantId: 'x/notas' }, { productId: 'a/b' }, { productId: { a: 1 } }].entries()) {
    const res = await issue(ids, i + 3);
    assert.ok(res.status >= 400 && res.status < 500, `${JSON.stringify(ids)} respondeu ${res.status}: ${res.text}`);
  }
});

const superAdmin = (withCode: boolean) =>
  h.addAccount({
    uid: withCode ? 'uid_super_codigo' : 'uid_super',
    email: withCode ? 'com-codigo@plataforma.example' : 'sem-codigo@plataforma.example',
    super_admin: true,
    ...(withCode ? { firebase: { sign_in_second_factor: 'totp' } } : {}),
  });
const setRequired = (token: string, isRequired: unknown) => h.request('PUT', '/api/super-admin/security', { token, body: { isRequired } });

test('SEG-05: o código do administrador só vira obrigatório por quem entrou com ele, e a partir daí ninguém entra sem', async () => {
  const [plain, coded] = [superAdmin(false), superAdmin(true)];
  const leads = (token: string) => h.request('GET', '/api/super-admin/leads', { token });
  assert.equal((await leads(plain)).status, 200, 'enquanto não é obrigatório, tudo segue como antes');

  const trapped = await setRequired(plain, true);
  assert.equal(trapped.status, 409, 'quem não tem o código não pode se trancar do lado de fora');
  assert.equal(trapped.json?.error, 'SECOND_FACTOR_MISSING');
  assert.equal((await setRequired(coded, 'sim')).status, 400);
  assert.equal((await setRequired(SYNTHETIC_TOKENS.adminS1, true)).status, 403, 'dono de loja não mexe na plataforma');

  assert.equal((await setRequired(coded, true)).status, 200);
  for (const [method, path] of [['GET', '/api/super-admin/leads'], ['GET', '/api/super-admin/contracting'], ['PUT', '/api/super-admin/security']] as const) {
    const refused = await h.request(method, path, { token: plain, ...(method === 'PUT' ? { body: { isRequired: false } } : {}) });
    assert.deepEqual([refused.status, refused.json?.error], [403, 'SECOND_FACTOR_REQUIRED'], `${method} ${path}`);
  }
  assert.equal((await leads(coded)).status, 200);
  const status = await h.request('GET', '/api/super-admin/security', { token: plain });
  assert.deepEqual([status.json?.isRequired, status.json?.hasSecondFactor], [true, false], 'ele ainda descobre o que falta');
  assert.equal((await h.request('GET', '/api/super-admin/security', { token: SYNTHETIC_TOKENS.adminS1 })).status, 403);

  assert.equal((await setRequired(coded, false)).status, 200);
  assert.equal((await leads(plain)).status, 200);
  assert.deepEqual((await auditOf('platformAuditLogs')).map((entry) => entry.action), ['platform.second_factor', 'platform.second_factor']);
});

test('SEG-14: o código obrigatório vale também na loja de demonstração e no mesmo instante em todos os servidores', async () => {
  await h.db.doc('stores/demo_campopet').set({ name: 'CampoPet Demo', organizationId: 'org_demo_campopet', status: 'active', isDemo: true });
  const [plain, coded] = [superAdmin(false), superAdmin(true)];
  const demoRoutes = ['/api/stores/demo_campopet/payments/providers', '/api/stores/demo_campopet/fiscal/config'];
  const open = async (token: string, path: string) => {
    const res = await h.request('GET', path, { token });
    return [res.status, res.json?.error];
  };
  for (const path of demoRoutes) assert.deepEqual(await open(plain, path), [200, undefined], path);
  assert.deepEqual(await open(plain, '/api/super-admin/leads'), [200, undefined]);

  // Outro servidor ligou a exigência: este só fica sabendo pelo banco.
  await h.db.doc('platformSettings/security').set({ isSecondFactorRequired: true });
  for (const path of [...demoRoutes, '/api/super-admin/leads']) {
    assert.deepEqual(await open(plain, path), [403, 'SECOND_FACTOR_REQUIRED'], path);
    assert.deepEqual(await open(coded, path), [200, undefined], path);
  }
  assert.deepEqual(await open(SYNTHETIC_TOKENS.adminS1, `/api/stores/${SYNTHETIC_STORE_1}/payments/providers`), [200, undefined], 'a loja não depende disso');
});

test('SEG-06: o que o administrador geral faz fica na trilha da plataforma, com quem fez', async () => {
  const token = superAdmin(false);
  await h.db.doc('platformLeads/lead_1').set({ fullName: 'Ana', status: 'novo' });
  assert.equal((await h.request('PATCH', '/api/super-admin/leads/lead_1', { token, body: { status: 'contatado' } })).status, 200);
  assert.equal((await h.request('POST', '/api/super-admin/reset-api-keys', { token, body: { confirmReset: 'RESET_ALL_KEYS' } })).status, 200);
  assert.equal((await h.request('PUT', '/api/super-admin/contracting', { token, body: { provider: { legalName: 'CampoPet' } } })).status, 200);
  const entries = await auditOf('platformAuditLogs');
  assert.deepEqual(entries.map((entry) => entry.action).sort(), ['contracting.settings', 'lead.status', 'platform.api_keys_reset']);
  for (const entry of entries) {
    assert.equal(entry.actorUid, 'uid_super');
    assert.equal(entry.actorEmail, 'sem-codigo@plataforma.example');
    assert.ok(entry.createdAt, 'com a hora do servidor');
  }
  assert.equal((await h.request('PATCH', '/api/super-admin/leads/lead_1', { token: SYNTHETIC_TOKENS.adminS1, body: { status: 'novo' } })).status, 403);
  assert.equal((await auditOf('platformAuditLogs')).length, 3, 'pedido recusado não vira registro de ação feita');
});

test('SEG-07: trocar a chave Pix ou a credencial da loja fica na trilha, sem mostrar a chave', async () => {
  const save = (body: Json) =>
    h.request('PUT', `/api/stores/${SYNTHETIC_STORE_1}/payments/config`, { token: SYNTHETIC_TOKENS.adminS1, body: { activeProvider: 'mercadopago', ...body } });
  const secret = 'APP_USR-credencial-de-teste-123456';
  const saved = await save({ pixKey: 'dona@loja.example', credentials: { accessToken: secret } });
  assert.equal(saved.status, 200, saved.text);
  const payments = async () => (await auditOf(`stores/${SYNTHETIC_STORE_1}/auditLogs`)).filter((entry) => entry.action === 'payments.config');
  const [first] = await payments();
  assert.match(String(first.summary), /chave Pix trocada/);
  assert.match(String(first.summary), /credenciais trocadas/);
  assert.equal(first.actorEmail, 'admin.alpha@test.campopet.local');
  assert.equal(first.actorRole, 'admin');

  // A tela devolve a credencial mascarada: salvar outra coisa não é trocar a chave.
  assert.equal((await save({ pixDiscountPercent: 3, credentials: { accessToken: '••••••••3456' } })).status, 200);
  const all = await payments();
  assert.equal(all.length, 2);
  assert.equal(all.filter((entry) => /trocad/.test(String(entry.summary))).length, 1);
  assert.doesNotMatch(JSON.stringify(all), /APP_USR|dona@loja/, 'a trilha não guarda a chave');

  // Com a trilha fora do ar, o que já foi gravado continua valendo e a tela não mostra falha.
  const originalDoc = h.db.doc;
  h.db.doc = function (this: typeof h.db, path: string) {
    if (path.includes('/auditLogs/')) throw new Error('trilha fora do ar');
    return originalDoc.call(this, path);
  } as typeof originalDoc;
  try {
    const unlogged = await save({ pixDiscountPercent: 4 });
    assert.equal(unlogged.status, 200, unlogged.text);
  } finally {
    h.db.doc = originalDoc;
  }
  assert.equal((await payments()).length, 2);
});

test('SEG-08: a chave do cofre é trocada sem perder credencial, e a antiga deixa de servir no fim', async () => {
  const oldKey = process.env.APP_ENCRYPTION_KEY;
  const store = `stores/${SYNTHETIC_STORE_1}/private_secrets/payments`;
  await h.db.doc(store).set({
    activeProvider: 'mercadopago',
    accessTokenEncrypted: encryptSecret('token-da-loja'),
    providerVault: { efi: { secrets: { clientSecretEncrypted: encryptSecret('segredo-guardado') }, environment: 'sandbox' } },
  });
  const saved = () => h.db.dumpDoc(store) as { accessTokenEncrypted: string; providerVault: { efi: { secrets: { clientSecretEncrypted: string }; environment: string } } };
  const db = h.db as unknown as Firestore;
  try {
    process.env.APP_ENCRYPTION_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
    assert.throws(() => decryptSecret(saved().accessTokenEncrypted), 'só com a chave nova, o segredo antigo não abre');
    process.env.APP_ENCRYPTION_KEY_PREVIOUS = oldKey;
    assert.equal(decryptSecret(saved().accessTokenEncrypted), 'token-da-loja', 'durante a troca, as duas chaves abrem');

    const before = JSON.stringify(saved());
    const counted = await rotateVault(db, { isDryRun: true });
    assert.ok(counted.secrets >= 2);
    assert.equal(JSON.stringify(saved()), before, 'a conferência não grava');
    assert.deepEqual(await rotateVault(db, { isDryRun: false }), counted);
    assert.equal((await rotateVault(db, { isDryRun: false })).secrets, 0, 'repetir não muda nada');

    delete process.env.APP_ENCRYPTION_KEY_PREVIOUS;
    assert.equal(decryptSecret(saved().accessTokenEncrypted), 'token-da-loja');
    assert.equal(decryptSecret(saved().providerVault.efi.secrets.clientSecretEncrypted), 'segredo-guardado');
    assert.equal(saved().providerVault.efi.environment, 'sandbox');
  } finally {
    process.env.APP_ENCRYPTION_KEY = oldKey;
    delete process.env.APP_ENCRYPTION_KEY_PREVIOUS;
  }
});

test('SEG-15: sem a chave atual, a antiga não abre nem troca nada, e o erro mostrado é o da chave atual', () => {
  const { APP_ENCRYPTION_KEY: currentKey, NODE_ENV: mode } = process.env;
  const secret = encryptSecret('token-da-loja');
  try {
    // Nenhuma das duas chaves abre: o erro é o da chave atual, e não o da tentativa com a antiga.
    process.env.APP_ENCRYPTION_KEY = 'a1b2c3d4e5f60718a1b2c3d4e5f60718';
    const currentError = (() => {
      try {
        return decryptSecret(secret);
      } catch (err) {
        return (err as Error).message;
      }
    })();
    process.env.APP_ENCRYPTION_KEY_PREVIOUS = '18f7e6d5c4b3a29018f7e6d5c4b3a290';
    assert.throws(() => decryptSecret(secret), { message: currentError });
    assert.equal(reencryptFromPreviousKey(secret), null, 'segredo de outra chave não conta como pendente');

    delete process.env.APP_ENCRYPTION_KEY;
    process.env.APP_ENCRYPTION_KEY_PREVIOUS = currentKey;
    process.env.NODE_ENV = 'production';
    assert.throws(() => decryptSecret(secret), /APP_ENCRYPTION_KEY obrigatoria/);
    assert.throws(() => reencryptFromPreviousKey(secret), /APP_ENCRYPTION_KEY obrigatoria/, 'nulo diria que não há nada para trocar');
  } finally {
    process.env.APP_ENCRYPTION_KEY = currentKey;
    process.env.NODE_ENV = mode;
    delete process.env.APP_ENCRYPTION_KEY_PREVIOUS;
  }
});

test('SEG-09: o servidor avisa segredo ausente, curto ou repetido pelo nome, sem mostrar o valor', () => {
  const strong = 'k3Zx9QmB7vLw2TnR8sYc4HdF6gJp1WqA';
  assert.deepEqual(findSecretProblems({ APP_ENCRYPTION_KEY: strong, FISCAL_TICK_SECRET: 'Zp8vQ2mL9xRt4Kw7' }), []);
  const names = (env: Record<string, string>) => findSecretProblems(env).map(({ name }) => name);
  assert.deepEqual(names({}), ['APP_ENCRYPTION_KEY']);
  assert.deepEqual(names({ APP_ENCRYPTION_KEY: 'curta' }), ['APP_ENCRYPTION_KEY']);
  for (const weak of ['a'.repeat(40), '0'.repeat(64), 'x'.repeat(32), '1234567890'.repeat(4), '0123456789abcdef'.repeat(4), `troque-por-${strong}`, `xxxxxxxx-${strong}`]) {
    assert.deepEqual(names({ APP_ENCRYPTION_KEY: weak }), ['APP_ENCRYPTION_KEY'], weak);
  }
  // Uma em cada dezesseis chaves sorteadas começa com zero.
  for (const start of ['0', '00', 'x', '1234']) assert.deepEqual(names({ APP_ENCRYPTION_KEY: start + strong }), [], `chave sorteada que começa com ${start}`);
  assert.deepEqual(names({ APP_ENCRYPTION_KEY: strong, FISCAL_TICK_SECRET: strong }), ['FISCAL_TICK_SECRET']);
  assert.deepEqual(names({ APP_ENCRYPTION_KEY: strong, MERCADOPAGO_SAAS_ACCESS_TOKEN: 'x' }), ['MERCADOPAGO_WEBHOOK_SECRET']);
  assert.doesNotMatch(JSON.stringify(findSecretProblems({ APP_ENCRYPTION_KEY: 'curta-demais' })), /curta-demais/);
});

test('SEG-10: a página publicada sai com os cabeçalhos de proteção, e o navegador consegue contar o que barrou', async () => {
  const headersOf = async () => {
    const app = express();
    useProductionHeaders(app);
    app.use((_req, res) => void res.status(200).send('ok'));
    let headers = new Headers();
    await serve(app, async (baseUrl) => {
      headers = (await fetch(baseUrl)).headers;
    });
    return headers;
  };
  const headers = await headersOf();
  const enforced = String(headers.get('content-security-policy'));
  for (const rule of ["object-src 'none'", "base-uri 'self'", "frame-ancestors 'self'", "form-action 'self'"]) assert.ok(enforced.includes(rule), rule);
  assert.ok(!enforced.includes('script-src'), 'a lista de códigos só aponta até o dono ligar');
  assert.match(String(headers.get('content-security-policy-report-only')), /script-src 'self'.*report-uri \/api\/csp-report/);
  assert.match(String(headers.get('permissions-policy')), /camera=\(\).*geolocation=\(\).*microphone=\(\)/);
  assert.match(String(headers.get('strict-transport-security')), /max-age=31536000/);
  assert.equal(headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(headers.get('x-content-type-options'), 'nosniff');
  assert.equal(headers.get('x-powered-by') === 'Express', false);

  process.env.CSP_ENFORCE = 'true';
  try {
    const strict = await headersOf();
    assert.match(String(strict.get('content-security-policy')), /script-src 'self'/);
    assert.equal(strict.get('content-security-policy-report-only'), null);
  } finally {
    delete process.env.CSP_ENFORCE;
  }

  const report = await h.request('POST', '/api/csp-report', {
    rawBody: JSON.stringify({ 'csp-report': { 'effective-directive': 'script-src-elem', 'blocked-uri': 'https://x.example/a.js?cpf=1' } }),
    headers: { 'Content-Type': 'application/csp-report' },
  });
  assert.equal(report.status, 204);
});
