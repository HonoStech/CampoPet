import http from 'k6/http';
import { check, group, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * Script oficial k6 de homologação CampoPet
 * Estágios solicitados: 50, 150 e 300 VUs
 *
 * Exemplos de uso:
 *   k6 run scripts/k6-homolog.js
 *   K6_BASE_URL=https://homolog.campopet.com.br K6_TARGET_VUS=150 k6 run scripts/k6-homolog.js
 *   K6_BASE_URL=https://homolog.campopet.com.br K6_FIREBASE_TOKEN="<ID_TOKEN>" k6 run scripts/k6-homolog.js
 */

const BASE_URL = (__ENV.K6_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const TARGET_VUS = Number(__ENV.K6_TARGET_VUS || 0);
const FIREBASE_TOKEN = (__ENV.K6_FIREBASE_TOKEN || '').trim();
const STORE_ID = (__ENV.K6_STORE_ID || 'demo_campopet').trim();
const TEST_VARIANT_ID = (__ENV.K6_VARIANT_ID || 'demo_var_1').trim();

const healthLatency = new Trend('campopet_health_ms');
const orderLatency = new Trend('campopet_order_ms');
const errorRate = new Rate('campopet_errors');
const timeoutCounter = new Counter('campopet_timeouts');

export const options = {
  stages:
    TARGET_VUS > 0
      ? [
          { duration: '30s', target: TARGET_VUS },
          { duration: '2m', target: TARGET_VUS },
          { duration: '30s', target: 0 },
        ]
      : [
          // Estágio 1: 50 VUs
          { duration: '30s', target: 50 },
          { duration: '2m', target: 50 },
          // Estágio 2: 150 VUs
          { duration: '30s', target: 150 },
          { duration: '2m', target: 150 },
          // Estágio 3: 300 VUs
          { duration: '30s', target: 300 },
          { duration: '2m', target: 300 },
          { duration: '30s', target: 0 },
        ],
  thresholds: {
    http_req_duration: ['p(95)<600', 'p(99)<1200'],
    campopet_errors: ['rate<0.02'],
  },
};

export default function () {
  const correlationId = `k6_${__VU}_${__ITER}`;

  group('health_and_shell', () => {
    const healthRes = http.get(`${BASE_URL}/api/health`, {
      headers: { 'X-Correlation-Id': correlationId },
      timeout: '5s',
    });
    healthLatency.add(healthRes.timings.duration);
    if (healthRes.status === 0) timeoutCounter.add(1);

    const okHealth = check(healthRes, {
      'health status 200': (r) => r.status === 200,
    });
    errorRate.add(!okHealth);

    const homeRes = http.get(`${BASE_URL}/`, { timeout: '5s' });
    if (homeRes.status === 0) timeoutCounter.add(1);
    const okHome = check(homeRes, {
      'shell status 200': (r) => r.status === 200,
    });
    errorRate.add(!okHome);
  });

  group('webhook_signature_guard', () => {
    const webhookRes = http.post(
      `${BASE_URL}/api/webhooks/mercadopago`,
      JSON.stringify({ id: `evt_${correlationId}`, type: 'payment', data: { id: '0' } }),
      {
        headers: {
          'Content-Type': 'application/json',
          'X-Correlation-Id': correlationId,
          'x-signature': 'ts=1700000000,v1=0000000000000000',
        },
        timeout: '5s',
      },
    );
    if (webhookRes.status === 0) timeoutCounter.add(1);
    const okRejected = check(webhookRes, {
      'webhook invalid sig rejected (401/503)': (r) => r.status === 401 || r.status === 503,
    });
    errorRate.add(!okRejected);
  });

  if (FIREBASE_TOKEN) {
    group('order_idempotent_transaction', () => {
      const payload = JSON.stringify({
        storeId: STORE_ID,
        idempotencyKey: `k6_${__VU}_${__ITER}_idem`,
        fulfillmentType: 'retirada',
        deliveryAddress: 'Retirada em loja homologação',
        paymentMethod: 'pix',
        isRecurring: false,
        items: [{ variantId: TEST_VARIANT_ID, qty: 1 }],
      });
      const res = http.post(`${BASE_URL}/api/orders`, payload, {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${FIREBASE_TOKEN}`,
          'X-Correlation-Id': correlationId,
        },
        timeout: '10s',
      });
      orderLatency.add(res.timings.duration);
      if (res.status === 0) timeoutCounter.add(1);
      const okOrder = check(res, {
        'order handled cleanly (200/201/409)': (r) =>
          r.status === 200 || r.status === 201 || r.status === 409,
      });
      errorRate.add(!okOrder);
    });
  }

  sleep(0.5);
}
