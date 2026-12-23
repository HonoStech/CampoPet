import http from 'k6/http';
import { check, group, sleep } from 'k6';
import { Rate, Trend } from 'k6/metrics';

const BASE_URL = (__ENV.K6_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const AUTH_TOKEN = (__ENV.K6_AUTH_TOKEN || '').trim();
const SCENARIO = (__ENV.K6_SCENARIO || 'load').toLowerCase();

const apiSuccessRate = new Rate('campopet_api_success');
const healthDuration = new Trend('campopet_health_duration_ms', true);
const webhookPingDuration = new Trend('campopet_webhook_ping_duration_ms', true);

const expectedAuthStatus = AUTH_TOKEN
  ? http.expectedStatuses(200)
  : http.expectedStatuses(401);

export const options =
  SCENARIO === 'smoke'
    ? {
        scenarios: {
          smoke_validation: {
            executor: 'constant-vus',
            vus: Number(__ENV.LOAD_VUS || 10),
            duration: __ENV.LOAD_DURATION || '5s',
          },
        },
        thresholds: {
          http_req_failed: ['rate<0.01'],
          http_req_duration: ['p(95)<1500'],
          campopet_api_success: ['rate>0.99'],
        },
      }
    : {
        scenarios: {
          sustained_300_users_15m: {
            executor: 'constant-vus',
            vus: Number(__ENV.LOAD_VUS || 300),
            duration: __ENV.LOAD_DURATION || '15m',
          },
        },
        thresholds: {
          http_req_failed: ['rate<0.02'],
          http_req_duration: ['p(95)<2000', 'p(99)<4000'],
          campopet_api_success: ['rate>0.98'],
        },
      };

export default function () {
  group('01_health_check', () => {
    const res = http.get(`${BASE_URL}/api/health`, {
      tags: { endpoint: 'health' },
      timeout: '10s',
    });
    healthDuration.add(res.timings.duration);
    const ok = check(res, {
      'health status 200': (r) => r.status === 200,
      'health status ok': (r) => {
        try {
          return r.json('status') === 'ok';
        } catch {
          return false;
        }
      },
    });
    apiSuccessRate.add(ok);
  });

  group('02_spa_entry', () => {
    const res = http.get(`${BASE_URL}/`, {
      tags: { endpoint: 'spa_root' },
      timeout: '15s',
    });
    const ok = check(res, {
      'spa root 200': (r) => r.status === 200,
      'spa html returned': (r) => Boolean(r.body && String(r.body).includes('<!doctype html>')),
    });
    apiSuccessRate.add(ok);
  });

  group('03_mercadopago_webhook_ping', () => {
    const payload = JSON.stringify({
      type: 'ping',
      action: 'k6.load_test',
      data: { external_reference: 'k6_noop' },
    });
    const res = http.post(`${BASE_URL}/api/webhooks/mercadopago`, payload, {
      headers: { 'Content-Type': 'application/json' },
      tags: { endpoint: 'webhook_ping' },
      timeout: '10s',
    });
    webhookPingDuration.add(res.timings.duration);
    const ok = check(res, {
      'webhook ping 200': (r) => r.status === 200,
      'webhook ping ignored ok': (r) => {
        try {
          return r.json('ok') === true;
        } catch {
          return false;
        }
      },
    });
    apiSuccessRate.add(ok);
  });

  group('04_billing_auth_guard', () => {
    const headers = AUTH_TOKEN ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {};
    const res = http.get(`${BASE_URL}/api/org/billing?storeId=demo_campopet`, {
      headers,
      responseCallback: expectedAuthStatus,
      tags: { endpoint: 'billing_guard' },
      timeout: '10s',
    });
    const ok = check(res, {
      'billing guard expected status': (r) =>
        AUTH_TOKEN ? r.status === 200 : r.status === 401,
    });
    apiSuccessRate.add(ok);
  });

  sleep(0.75 + Math.random() * 0.75);
}

