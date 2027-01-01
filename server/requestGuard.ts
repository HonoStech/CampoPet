/** Porteiro do servidor: recusa varredura de robôs, corpo malicioso e excesso de pedidos antes de chegar às rotas. */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { logStructured, newCorrelationId } from './logger.ts';
import { createBoundedRateLimiter } from './rateLimiter.ts';

const MAX_URL_LENGTH = 4096;
const MAX_BODY_DEPTH = 32;
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

// Endereços que só robô procura: arquivos escondidos, WordPress, painéis de banco e códigos que o sistema não usa.
const SCANNER_PATH_RE =
  /(?:^|\/)\.(?!well-known(?:\/|$))[^/]*(?:\/|$)|^\/(?:wp-(?:admin|content|includes|login|json)|wordpress|xmlrpc|phpmyadmin|pma|adminer|cgi-bin|actuator|server-status|vendor\/phpunit)|\.(?:php\d?|aspx?|jspx?|cgi|env|sql|bak|old|swp|ini|pem|key|pfx|p12)$/i;
// O Vite (só em desenvolvimento) serve pastas que começam com ponto.
const DEV_ASSET_RE = /^\/(?:node_modules|@fs|@id|@vite)\//;
const INJECTION_RE = /<\s*script\b|\$\{\s*jndi:|\bunion\b[\s+]+(?:all[\s+]+)?select\b|\/etc\/passwd|(?:^|[/\\=])\.\.(?:[/\\?#]|$)/i;

const decode = (raw: string) => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};

/** Por que o endereço pedido é recusado, ou vazio quando está tudo certo. */
export function findBlockedRequest(method: string, url: string): '' | 'method' | 'long_url' | 'control_char' | 'injection' | 'scanner' {
  if (!ALLOWED_METHODS.has(method)) return 'method';
  if (url.length > MAX_URL_LENGTH) return 'long_url';
  // Até 4 rodadas para pegar codificação múltipla (%25252e → %252e → %2e → .).
  let plain = url;
  for (let i = 0; i < 4; i += 1) {
    const next = decode(plain);
    if (next === plain) break;
    plain = next;
  }
  if (/[\u0000-\u001f\u007f]/.test(plain)) return 'control_char';
  if (INJECTION_RE.test(plain)) return 'injection';
  const pathname = plain.split(/[?#]/, 1)[0];
  if (!DEV_ASSET_RE.test(pathname) && SCANNER_PATH_RE.test(pathname)) return 'scanner';
  return '';
}

const correlationOf = (req: Request) => (req as Request & { correlationId?: string }).correlationId || newCorrelationId();

export function blockSuspiciousRequests(): RequestHandler {
  // Uma varredura faz milhares de pedidos: o registro guarda uma amostra.
  const logLimit = createBoundedRateLimiter({ windowMs: 60_000, maxPerWindow: 20, maxKeys: 10 });
  return (req: Request, res: Response, next: NextFunction) => {
    const reason = findBlockedRequest(req.method, req.originalUrl);
    if (!reason) return next();
    const correlationId = correlationOf(req);
    if (logLimit.checkAndRecord(reason).allowed) {
      logStructured('warn', 'security.request_blocked', correlationId, { reason, method: req.method, path: req.path.slice(0, 120) });
    }
    if (reason === 'scanner' && !req.path.startsWith('/api')) {
      res.status(404).end();
      return;
    }
    res.status(reason === 'method' ? 405 : reason === 'long_url' ? 414 : 400).json({
      error: 'REQUEST_BLOCKED',
      message: 'Este pedido foi recusado por segurança.',
      correlationId,
    });
  };
}

/** Pedidos por minuto, por endereço de internet. Vale a primeira linha que combinar com o caminho. */
const LIMITS: { name: string; path: RegExp; perMinute: number }[] = [
  // O Mercado Pago avisa todas as lojas a partir de poucos endereços.
  { name: 'webhook', path: /^\/webhooks\//, perMinute: 1200 },
  { name: 'internal', path: /^\/internal\//, perMinute: 30 },
  { name: 'csp', path: /^\/csp-report$/, perMinute: 30 },
  { name: 'admin', path: /^\/super-admin\//, perMinute: 120 },
  { name: 'public', path: /^\/public\//, perMinute: 240 },
  // Uma loja com vários caixas sai pela mesma internet.
  { name: 'general', path: /^/, perMinute: 600 },
];

/** No IPv6 cada casa recebe um bloco inteiro: contar endereço por endereço deixaria um só cliente trocar à vontade. */
export function clientKey(ip: string | undefined): string {
  const address = (ip || 'unknown').replace(/^::ffff:/i, '');
  if (!address.includes(':')) return address;
  const [head, tail] = address.split('::');
  const first = head.split(':').filter(Boolean);
  const last = (tail || '').split(':').filter(Boolean);
  const zeros = tail === undefined ? [] : Array<string>(Math.max(0, 8 - first.length - last.length)).fill('0');
  return [...first, ...zeros, ...last].slice(0, 4).join(':');
}

export function limitRequestRate(multiplier = Number(process.env.API_RATE_LIMIT_MULTIPLIER) || 1): RequestHandler {
  const limits = LIMITS.map((limit) => ({
    ...limit,
    counter: createBoundedRateLimiter({ windowMs: 60_000, maxPerWindow: Math.max(1, Math.round(limit.perMinute * multiplier)), maxKeys: 20_000 }),
  }));
  const logLimit = createBoundedRateLimiter({ windowMs: 60_000, maxPerWindow: 5, maxKeys: 10 });
  return (req: Request, res: Response, next: NextFunction) => {
    const limit = limits.find(({ path }) => path.test(req.path));
    if (!limit) return next();
    const rate = limit.counter.checkAndRecord(clientKey(req.ip));
    if (rate.allowed) return next();
    const correlationId = correlationOf(req);
    if (logLimit.checkAndRecord(limit.name).allowed) {
      logStructured('warn', 'security.rate_limited', correlationId, { limit: limit.name, path: req.path.slice(0, 120) });
    }
    res.setHeader('Retry-After', String(rate.retryAfterSec));
    res.status(429).json({
      error: 'RATE_LIMITED',
      message: 'Muitas requisições. Aguarde alguns segundos e tente novamente.',
      correlationId,
    });
  };
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Nenhuma tela manda lista solta, chave interna do JavaScript, caractere nulo ou dezenas de níveis. */
export function isUnsafeBody(body: unknown): boolean {
  if (body === undefined || body === null) return false;
  if (typeof body !== 'object' || Array.isArray(body)) return true;
  const pending: { value: unknown; depth: number }[] = [{ value: body, depth: 1 }];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { value, depth } = next;
    if (typeof value === 'string') {
      if (value.includes('\u0000')) return true;
      continue;
    }
    if (typeof value !== 'object' || value === null) continue;
    if (depth > MAX_BODY_DEPTH) return true;
    for (const [key, child] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(key)) return true;
      pending.push({ value: child, depth: depth + 1 });
    }
  }
  return false;
}

export function rejectUnsafeBody(req: Request, res: Response, next: NextFunction): void {
  if (!isUnsafeBody(req.body)) return next();
  const correlationId = correlationOf(req);
  logStructured('warn', 'security.body_rejected', correlationId, { path: req.path.slice(0, 120) });
  res.status(400).json({ error: 'INVALID_BODY', message: 'O pedido chegou em um formato que o sistema não aceita.', correlationId });
}
