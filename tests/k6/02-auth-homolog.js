import http from 'k6/http';
import { check, fail, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * CampoPet — Cenário k6 02: Autenticação em ambiente de homologação
 * Valida login sintético via Firebase Auth Identity Toolkit REST API (ou endpoint de staging).
 * Nunca grava credenciais no repositório — todas vêm de variáveis de ambiente.
 * Nunca loga tokens, senhas ou e-mails.
 *
 * Variáveis obrigatórias:
 *   K6_FIREBASE_WEB_API_KEY   Chave web pública do projeto de homologação
 *   K6_TEST_EMAIL             Conta sintética de teste (ex.: loadtest-01@homolog.local)
 *   K6_TEST_PASSWORD          Senha sintética da conta de teste
 *
 * Variáveis opcionais:
 *   K6_BASE_URL               URL da API de homologação para validar o token em /api/health ou /api/stores/:id/my-orders
 *   K6_TEST_STORE_ID          storeId sintético de homologação
 *   K6_AUTH_EMULATOR_URL      Se usar Auth Emulator (ex.: http://127.0.0.1:9099)
 *   K6_VUS                    Pico de VUs (padrão: 1000)
 *   K6_DURATION               Duração do platô (padrão: 300s)
 *   K6_ALLOW_REMOTE_PROD      Nunca rodar contra produção sem autorização explícita
 */

const BASE_URL = (__ENV.K6_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const AUTH_EMULATOR_URL = (__ENV.K6_AUTH_EMULATOR_URL || '').replace(/\/+$/, '');
const FIREBASE_WEB_API_KEY = (__ENV.K6_FIREBASE_WEB_API_KEY || '').trim();
const TEST_EMAIL = (__ENV.K6_TEST_EMAIL || '').trim();
const TEST_PASSWORD = (__ENV.K6_TEST_PASSWORD || '').trim();
const TEST_STORE_ID = (__ENV.K6_TEST_STORE_ID || '').trim();
const TARGET_VUS = Math.max(1, Number(__ENV.K6_VUS || 1000));
const HOLD_DURATION = __ENV.K6_DURATION || '300s';

const authLatency = new Trend('auth_signin_duration_ms', true);
const authFailRate = new Rate('auth_signin_error_rate');
const tokenVerifyLatency = new Trend('auth_verify_api_duration_ms', true);
const status429 = new Counter('auth_status_429');

export const options = {
  scenarios: {
    homolog_auth_flow: {
      executor: 'ramping-vus',
      startVUs: Math.min(10, TARGET_VUS),
      stages: [
        { duration: '30s', target: Math.ceil(TARGET_VUS * 0.2) },
        { duration: '30s', target: Math.ceil(TARGET_VUS * 0.5) },
        { duration: '30s', target: TARGET_VUS },
        { duration: HOLD_DURATION, target: TARGET_VUS },
        { duration: '30s', target: 0 },
      ],
      gracefulRampDown: '15s',
    },
  },
  thresholds: {
    auth_signin_error_rate: ['rate<0.02'],
    auth_signin_duration_ms: ['p(50)<350', 'p(95)<1200', 'p(99)<2500'],
    auth_verify_api_duration_ms: ['p(95)<900'],
  },
};

export function setup() {
  if (!FIREBASE_WEB_API_KEY || !TEST_EMAIL || !TEST_PASSWORD) {
    fail(
      'Defina K6_FIREBASE_WEB_API_KEY, K6_TEST_EMAIL e K6_TEST_PASSWORD (conta sintética de homologação).',
    );
  }
  const host = BASE_URL.toLowerCase();
  if (
    host.includes('campopet.com.br') &&
    __ENV.K6_ALLOW_REMOTE_PROD !== 'true'
  ) {
    fail('Bloqueado: não execute carga de autenticação contra domínio de produção.');
  }
}

function getSignInEndpoint() {
  if (AUTH_EMULATOR_URL) {
    return `${AUTH_EMULATOR_URL}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(FIREBASE_WEB_API_KEY)}`;
  }
  return `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(FIREBASE_WEB_API_KEY)}`;
}

export default function () {
  const payload = JSON.stringify({
    email: TEST_EMAIL,
    password: TEST_PASSWORD,
    returnSecureToken: true,
  });

  const signInRes = http.post(getSignInEndpoint(), payload, {
    headers: { 'Content-Type': 'application/json' },
    timeout: '10s',
    tags: { name: 'firebase_auth_signin' },
  });

  authLatency.add(signInRes.timings.duration);
  if (signInRes.status === 429) status429.add(1);

  const ok = check(signInRes, {
    'auth status 200': (r) => r.status === 200,
    'auth returned token': (r) => {
      try {
        const body = r.json();
        return typeof body?.idToken === 'string' && body.idToken.length > 20;
      } catch {
        return false;
      }
    },
  });
  authFailRate.add(!ok);

  if (ok && TEST_STORE_ID) {
    const idToken = signInRes.json().idToken;
    const verifyRes = http.get(
      `${BASE_URL}/api/stores/${encodeURIComponent(TEST_STORE_ID)}/my-orders`,
      {
        headers: { Authorization: `Bearer ${idToken}` },
        timeout: '10s',
        tags: { name: 'api_my_orders_auth_check' },
      },
    );
    tokenVerifyLatency.add(verifyRes.timings.duration);
    if (verifyRes.status === 429) status429.add(1);
    check(verifyRes, {
      'authenticated api not 401': (r) => r.status !== 401,
    });
  }

  sleep(Math.random() * 2 + 1);
}
