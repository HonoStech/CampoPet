import http from 'k6/http';
import { check, group, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * CampoPet — Cenário k6 01: Frontend (HTML, JS/CSS, WebP, manifest/SW)
 * Simula acesso mobile simultâneo até 1.000 VUs por 5 minutos (300 s).
 *
 * Somente leitura (GET). Não executa escritas nem envia dados pessoais.
 *
 * Variáveis de ambiente:
 *   K6_BASE_URL       URL de homologação/preview (obrigatória para rodar fora de localhost)
 *   K6_VUS            Pico de VUs (padrão: 1000)
 *   K6_DURATION       Duração do platô (padrão: 300s)
 *   K6_PUBLIC_STORE   storeId público opcional para testar /?loja=<id>
 */

const BASE_URL = (__ENV.K6_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const TARGET_VUS = Math.max(1, Number(__ENV.K6_VUS || 1000));
const HOLD_DURATION = __ENV.K6_DURATION || '300s';
const PUBLIC_STORE_ID = (__ENV.K6_PUBLIC_STORE || '').trim();

const htmlLatency = new Trend('fe_html_duration_ms', true);
const assetLatency = new Trend('fe_asset_duration_ms', true);
const healthLatency = new Trend('fe_health_duration_ms', true);
const status429 = new Counter('http_status_429');
const status5xx = new Counter('http_status_5xx');
const assetErrors = new Rate('fe_asset_error_rate');

export const options = {
  scenarios: {
    mobile_frontend_load: {
      executor: 'ramping-vus',
      startVUs: Math.min(25, TARGET_VUS),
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
    http_req_failed: ['rate<0.01'],
    fe_html_duration_ms: ['p(50)<250', 'p(95)<800', 'p(99)<1500'],
    fe_asset_duration_ms: ['p(95)<600', 'p(99)<1200'],
    fe_health_duration_ms: ['p(95)<300'],
    fe_asset_error_rate: ['rate<0.01'],
  },
};

const MOBILE_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Encoding': 'gzip, deflate, br',
};

function recordStatus(res) {
  if (res.status === 429) status429.add(1);
  if (res.status >= 500) status5xx.add(1);
}

function extractAssetPaths(html) {
  const paths = new Set();
  const re = /(?:src|href)=["'](\/(?:assets\/[^"'?#]+|manifest\.webmanifest|favicon\.svg))["']/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    paths.add(match[1]);
    if (paths.size >= 8) break;
  }
  return Array.from(paths);
}

export function setup() {
  const res = http.get(`${BASE_URL}/`, { headers: MOBILE_HEADERS, timeout: '10s' });
  const ok = check(res, { 'setup html 200': (r) => r.status === 200 });
  const assets = ok ? extractAssetPaths(res.body || '') : [];
  return { assets };
}

export default function (data) {
  group('html_entry', () => {
    const target = PUBLIC_STORE_ID
      ? `${BASE_URL}/?loja=${encodeURIComponent(PUBLIC_STORE_ID)}`
      : `${BASE_URL}/`;
    const res = http.get(target, { headers: MOBILE_HEADERS, timeout: '10s' });
    htmlLatency.add(res.timings.duration);
    recordStatus(res);
    check(res, {
      'html status 200': (r) => r.status === 200,
      'html non-empty': (r) => (r.body || '').length > 200,
    });
  });

  group('static_assets', () => {
    const assets = data.assets || [];
    if (assets.length === 0) return;
    const reqs = assets.map((p) => ['GET', `${BASE_URL}${p}`, null, { headers: MOBILE_HEADERS, timeout: '10s' }]);
    const responses = http.batch(reqs);
    for (const res of responses) {
      assetLatency.add(res.timings.duration);
      recordStatus(res);
      const ok = check(res, { 'asset status 200/304': (r) => r.status === 200 || r.status === 304 });
      assetErrors.add(!ok);
    }
  });

  group('health_check', () => {
    const res = http.get(`${BASE_URL}/api/health`, { timeout: '5s' });
    healthLatency.add(res.timings.duration);
    recordStatus(res);
    check(res, { 'health 200': (r) => r.status === 200 });
  });

  sleep(Math.random() * 1.5 + 0.5);
}
