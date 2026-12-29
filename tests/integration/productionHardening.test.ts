import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { DecodedIdToken } from 'firebase-admin/auth';
import type { Firestore } from 'firebase-admin/firestore';
import { createApiApp } from '../../server/app.ts';
import {
  resetFirebaseAdminForTests,
  setFirebaseAdminForTests,
} from '../../server/firebaseAdmin.ts';

process.env.NODE_ENV = 'test';
process.env.CAMPOPET_ALLOW_TEST_HARNESS = '1';

async function startTestServer() {
  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

test('M1: respostas 5xx ocultam mensagens internas de biblioteca Google e preservam correlationId', async () => {
  const failingDb = {
    doc() {
      return {
        async get() {
          throw new Error(
            'Could not load the default credentials. Browse to https://cloud.google.com/docs/authentication/getting-started for more information.',
          );
        },
      };
    },
    collection() {
      return {
        orderBy() {
          return this;
        },
        limit() {
          return this;
        },
        async get() {
          throw new Error('Could not load the default credentials.');
        },
      };
    },
  } as unknown as Firestore;

  setFirebaseAdminForTests({
    db: failingDb,
    auth: {
      async verifyIdToken() {
        throw new Error('Could not load the default credentials.');
      },
    } as unknown as import('firebase-admin/auth').Auth,
  });

  const srv = await startTestServer();
  try {
    const res = await fetch(`${srv.baseUrl}/api/public/stores/demo_campopet/catalog`);
    assert.equal(res.status, 500);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(typeof body.correlationId, 'string');
    assert.equal(typeof body.message, 'string');
    const serialized = JSON.stringify(body);
    assert.ok(!serialized.includes('Could not load the default credentials'));
    assert.ok(!serialized.includes('cloud.google.com'));
  } finally {
    await srv.close();
    resetFirebaseAdminForTests();
  }
});

test('A4 Passo 1: claim super_admin exige email_verified=true e libera acesso sem e-mail fixo', async () => {
  const docs = new Map<string, Record<string, unknown>>([
    [
      'stores/demo_campopet',
      {
        name: 'Loja Demo CampoPet',
        status: 'active',
        isDemo: true,
        organizationId: 'org_demo_campopet',
      },
    ],
    [
      'stores/store_subscriber',
      {
        name: 'Loja Assinante Real',
        status: 'active',
        isDemo: false,
        organizationId: 'org_subscriber',
      },
    ],
    [
      'organizations/org_demo_campopet',
      {
        name: 'Org Demo',
        planId: 'pro',
      },
    ],
    [
      'organizations/org_demo_campopet/billing/subscription',
      {
        planId: 'pro',
        status: 'active',
        billingCycle: 'monthly',
        addons: [],
      },
    ],
  ]);

  const fakeDb = {
    doc(docPath: string) {
      return {
        id: docPath.split('/').pop() || '',
        async get() {
          const data = docs.get(docPath);
          return {
            id: docPath.split('/').pop() || '',
            exists: Boolean(data),
            data: () => (data ? { ...data } : undefined),
          };
        },
        async set(data: Record<string, unknown>) {
          docs.set(docPath, { ...(docs.get(docPath) || {}), ...data });
        },
      };
    },
    collection() {
      return {
        where() {
          return this;
        },
        orderBy() {
          return this;
        },
        limit() {
          return this;
        },
        async get() {
          return { docs: [], empty: true, size: 0 };
        },
      };
    },
  } as unknown as Firestore;

  const tokens: Record<string, DecodedIdToken> = {
    'tok-claim-verified': {
      uid: 'uid_claim_only',
      email: 'gestor.claim@empresa-teste.example',
      email_verified: true,
      super_admin: true,
    } as unknown as DecodedIdToken,
    'tok-claim-unverified': {
      uid: 'uid_claim_unverified',
      email: 'gestor.nao.verificado@empresa-teste.example',
      email_verified: false,
      super_admin: true,
    } as unknown as DecodedIdToken,
    'tok-normal-user': {
      uid: 'uid_normal',
      email: 'usuario.comum@empresa-teste.example',
      email_verified: true,
    } as unknown as DecodedIdToken,
    'tok-legacy-email-no-claim': {
      uid: 'uid_legacy_no_claim',
      email: 'antigo.admin@empresa-teste.example',
      email_verified: true,
    } as unknown as DecodedIdToken,
  };

  setFirebaseAdminForTests({
    db: fakeDb,
    auth: {
      async verifyIdToken(token: string) {
        const decoded = tokens[token];
        if (!decoded) throw new Error('Invalid token');
        return decoded;
      },
    } as unknown as import('firebase-admin/auth').Auth,
  });

  const srv = await startTestServer();
  try {
    // Conta só com claim super_admin + e-mail verificado acessa rota administrativa da loja demo
    const okRes = await fetch(
      `${srv.baseUrl}/api/stores/demo_campopet/fiscal/config`,
      { headers: { Authorization: 'Bearer tok-claim-verified' } },
    );
    assert.equal(okRes.status, 200);

    // Conta com claim super_admin mas e-mail NÃO verificado é bloqueada
    const unverifiedRes = await fetch(
      `${srv.baseUrl}/api/stores/demo_campopet/fiscal/config`,
      { headers: { Authorization: 'Bearer tok-claim-unverified' } },
    );
    assert.equal(unverifiedRes.status, 403);

    // Conta sem claim super_admin não acessa rota administrativa da loja demo
    const normalRes = await fetch(
      `${srv.baseUrl}/api/stores/demo_campopet/fiscal/config`,
      { headers: { Authorization: 'Bearer tok-normal-user' } },
    );
    assert.equal(normalRes.status, 403);

    // Antigo e-mail de bootstrap sem claim super_admin também é bloqueado após A4 Passo 2
    const legacyEmailRes = await fetch(
      `${srv.baseUrl}/api/stores/demo_campopet/fiscal/config`,
      { headers: { Authorization: 'Bearer tok-legacy-email-no-claim' } },
    );
    assert.equal(legacyEmailRes.status, 403);

    // Super admin com claim continua sem acesso operacional a lojas assinantes
    const subStoreRes = await fetch(
      `${srv.baseUrl}/api/stores/store_subscriber/fiscal/config`,
      { headers: { Authorization: 'Bearer tok-claim-verified' } },
    );
    assert.equal(subStoreRes.status, 403);
  } finally {
    await srv.close();
    resetFirebaseAdminForTests();
  }
});

test('Publicado, o sistema não abre dentro de outro site', async () => {
  const previousEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  const srv = await startTestServer().finally(() => {
    process.env.NODE_ENV = previousEnv;
  });
  try {
    const res = await fetch(`${srv.baseUrl}/api/health`);
    // A política de conteúdo só avisa: quem bloqueia o quadro é este cabeçalho.
    assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
  } finally {
    await srv.close();
  }
});
