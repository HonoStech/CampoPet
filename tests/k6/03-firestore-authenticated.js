import http from 'k6/http';
import { check, fail, group, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * CampoPet — Cenário k6 03: Operações Firestore autenticadas via API
 * Exercita leitura de catálogo público com cache, consulta autenticada de pedidos,
 * guardas de autorização (401/403) e, SOMENTE quando K6_ALLOW_SYNTHETIC_WRITES=true
 * em homologação, criação idempotente de pedidos sintéticos.
 *
 * Nunca loga tokens, e-mails ou dados fiscais.
 * Nunca execute escrita em produção.
 *
 * Variáveis de ambiente:
 *   K6_BASE_URL                 URL de homologação (obrigatória)
 *   K6_TEST_STORE_ID            storeId sintético de homologação (obrigatória)
 *   K6_ID_TOKEN                 Bearer token pré-gerado (opcional se usar credenciais abaixo)
 *   K6_FIREBASE_WEB_API_KEY     Para gerar token sintético no setup()
 *   K6_TEST_EMAIL               Conta sintética de homologação
 *   K6_TEST_PASSWORD            Senha sintética da conta de homologação
 *   K6_AUTH_EMULATOR_URL        URL opcional do Auth Emulator
 *   K6_ALLOW_SYNTHETIC_WRITES   "true" para habilitar POST /api/orders idempotente (padrão: false)
 *   K6_TEST_VARIANT_ID          variantId sintético para escrita controlada
 *   K6_VUS                      Pico de VUs (padrão: 1000)
 *   K6_DURATION                 Duração do platô (padrão: 300s)
 */

const BASE_URL = (__ENV.K6_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const STORE_ID = (__ENV.K6_TEST_STORE_ID || '').trim();
const STATIC_TOKEN = (__ENV.K6_ID_TOKEN || '').trim();
const API_KEY = (__ENV.K6_FIREBASE_WEB_API_KEY || '').trim();
const TEST_EMAIL = (__ENV.K6_TEST_EMAIL || '').trim();
const TEST_PASSWORD = (__ENV.K6_TEST_PASSWORD || '').trim();
const AUTH_EMULATOR_URL = (__ENV.K6_AUTH_EMULATOR_URL || '').replace(/\/+$/, '');
const ALLOW_WRITES = __ENV.K6_ALLOW_SYNTHETIC_WRITES === 'true';
const TEST_VARIANT_ID = (__ENV.K6_TEST_VARIANT_ID || '').trim();
const TARGET_VUS = Math.max(1, Number(__ENV.K6_VUS || 1000));
const HOLD_DURATION = __ENV.K6_DURATION || '300s';

const catalogLatency = new Trend('fs_public_catalog_duration_ms', true);
const myOrdersLatency = new Trend('fs_my_orders_duration_ms', true);
const writeOrderLatency = new Trend('fs_synthetic_order_duration_ms', true);
const cacheHits = new Counter('fs_catalog_cache_hit');
const status429 = new Counter('fs_http_429');
const status5xx = new Counter('fs_http_5xx');
const opErrors = new Rate('fs_operation_error_rate');

export const options = {
  scenarios: {
    authenticated_firestore_load: {
      executor: 'ramping-vus',
      startVUs: Math.min(20, TARGET_VUS),
      stages: [
        { duration: '30s', target: Math.ceil(TARGET_VUS * 0.25) },
        { duration: '30s', target: Math.ceil(TARGET_VUS * 0.6) },
        { duration: '30s', target: TARGET_VUS },
        { duration: HOLD_DURATION, target: TARGET_VUS },
        { duration: '30s', target: 0 },
      ],
      gracefulRampDown: '15s',
    },
  },
  thresholds: {
    fs_operation_error_rate: ['rate<0.02'],
    fs_public_catalog_duration_ms: ['p(50)<150', 'p(95)<500', 'p(99)<1000'],
    fs_my_orders_duration_ms: ['p(50)<250', 'p(95)<900', 'p(99)<1800'],
    fs_synthetic_order_duration_ms: ['p(95)<1500'],
  },
};

function trackStatus(res) {
  if (res.status === 429) status429.add(1);
  if (res.status >= 500) status5xx.add(1);
}

export function setup() {
  if (!STORE_ID) {
    fail('Defina K6_TEST_STORE_ID com o ID da loja sintética de homologação.');
  }
  const host = BASE_URL.toLowerCase();
  if (ALLOW_WRITES && !/(localhost|127\.0\.0\.1|homolog|staging|ais-dev)/.test(host)) {
    fail('Bloqueado: escritas sintéticas são permitidas apenas em homologação/local.');
  }

  if (STATIC_TOKEN) {
    return { idToken: STATIC_TOKEN };
  }

  if (API_KEY && TEST_EMAIL && TEST_PASSWORD) {
    const endpoint = AUTH_EMULATOR_URL
      ? `${AUTH_EMULATOR_URL}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(API_KEY)}`
      : `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(API_KEY)}`;
    const res = http.post(
      endpoint,
      JSON.stringify({ email: TEST_EMAIL, password: TEST_PASSWORD, returnSecureToken: true }),
      { headers: { 'Content-Type': 'application/json' }, timeout: '10s' },
    );
    if (res.status !== 200) {
      fail(`Falha ao autenticar conta sintética no setup (HTTP ${res.status}).`);
    }
    return { idToken: res.json().idToken };
  }

  fail('Defina K6_ID_TOKEN ou (K6_FIREBASE_WEB_API_KEY + K6_TEST_EMAIL + K6_TEST_PASSWORD).');
}

export default function (data) {
  const authHeaders = {
    Authorization: `Bearer ${data.idToken}`,
    'Content-Type': 'application/json',
  };

  group('public_catalog_cached', () => {
    const res = http.get(
      `${BASE_URL}/api/public/stores/${encodeURIComponent(STORE_ID)}/catalog`,
      { timeout: '10s', tags: { name: 'public_store_catalog' } },
    );
    catalogLatency.add(res.timings.duration);
    trackStatus(res);
    const cacheHeader = String(res.headers['X-Cache'] || res.headers['x-cache'] || '');
    if (cacheHeader === 'HIT' || cacheHeader === 'COALESCED') {
      cacheHits.add(1);
    }
    const ok = check(res, {
      'catalog 200 or 429': (r) => r.status === 200 || r.status === 429,
    });
    opErrors.add(!ok);
  });

  group('authenticated_my_orders', () => {
    const res = http.get(
      `${BASE_URL}/api/stores/${encodeURIComponent(STORE_ID)}/my-orders`,
      { headers: authHeaders, timeout: '10s', tags: { name: 'my_orders' } },
    );
    myOrdersLatency.add(res.timings.duration);
    trackStatus(res);
    const ok = check(res, {
      'my-orders 200': (r) => r.status === 200,
    });
    opErrors.add(!ok);
  });

  group('auth_guard_unauthenticated', () => {
    const res = http.get(
      `${BASE_URL}/api/org/billing?storeId=${encodeURIComponent(STORE_ID)}`,
      { timeout: '5s', tags: { name: 'billing_unauth_guard' } },
    );
    trackStatus(res);
    const ok = check(res, {
      'unauth billing returns 401': (r) => r.status === 401,
    });
    opErrors.add(!ok);
  });

  if (ALLOW_WRITES && TEST_VARIANT_ID && __ITER === 0 && __VU <= 20) {
    group('synthetic_order_idempotent', () => {
      const idempKey = `k6_synth_vu${__VU}_iter${__ITER}`;
      const body = JSON.stringify({
        storeId: STORE_ID,
        fulfillmentType: 'retirada',
        paymentMethod: 'pix',
        items: [{ variantId: TEST_VARIANT_ID, qty: 1 }],
      });
      const res = http.post(`${BASE_URL}/api/orders`, body, {
        headers: { ...authHeaders, 'Idempotency-Key': idempKey },
        timeout: '10s',
        tags: { name: 'synthetic_order_create' },
      });
      writeOrderLatency.add(res.timings.duration);
      trackStatus(res);
      const ok = check(res, {
        'synthetic order 200/201/409': (r) =>
          r.status === 200 || r.status === 201 || r.status === 409,
      });
      opErrors.add(!ok);
    });
  }

  sleep(Math.random() * 1.5 + 0.5);
}
