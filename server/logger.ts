import crypto from 'node:crypto';

export type LogLevel = 'info' | 'warn' | 'error';

export function maskEmail(value: string): string {
  const trimmed = value.trim();
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0) return '[REDACTED_EMAIL]';
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1);
  const visible = local.slice(0, 2);
  return `${visible}***@${domain}`;
}

export function maskPhone(value: string): string {
  const digits = value.replace(/\D/g, '');
  if (digits.length < 4) return '****';
  return `***-${digits.slice(-4)}`;
}

export function maskDocument(value: string): string {
  const digits = value.replace(/\D/g, '');
  if (digits.length >= 13) return `**.***.***/****-${digits.slice(-2)}`;
  if (digits.length >= 4) return `***.***.***-${digits.slice(-2)}`;
  return '***';
}

export function maskUid(value: string): string {
  if (!value || value.length < 6) return '***';
  return `${value.slice(0, 4)}...${value.slice(-3)}`;
}

const SENSITIVE_KEYS = new Set([
  'authorization',
  'password',
  'senha',
  'secret',
  'token',
  'accesstoken',
  'access_token',
  'clientsecret',
  'client_secret',
  'webhooksecret',
  'webhook_secret',
  'certificatepassword',
  'certpassword',
  'pfx',
  'pfxbase64',
  'pfx_base64',
  'pfxencrypted',
  'privatekey',
  'private_key',
  'privatekeypem',
  'certificate',
  'certificatepem',
  'certpem',
  'csc',
  'csctoken',
  'csc_token',
  'cardtoken',
  'card_token',
  'cvv',
  'pan',
  'mercadopago_access_token',
  'apikey',
  'api_key',
  'secretkey',
  'secret_key',
  'publickey',
  'app_encryption_key',
  'x-api-key',
]);

const SENSITIVE_SUBSTRINGS = [
  'password',
  'senha',
  'secret',
  'token',
  'apikey',
  'api_key',
  'privatekey',
  'private_key',
  'pfx',
  'certificate',
  'authorization',
];

function isSensitiveKeyName(key: string): boolean {
  const lower = key.toLowerCase();
  if (SENSITIVE_KEYS.has(lower)) return true;
  if (lower === 'csc' || lower.endsWith('_csc') || lower.endsWith('csc')) return true;
  return SENSITIVE_SUBSTRINGS.some((needle) => lower.includes(needle));
}

function redactInlineString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes('@') && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return maskEmail(trimmed);
  }
  let sanitized = raw
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]')
    .replace(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, (m) => maskDocument(m))
    .replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, (m) => maskDocument(m))
    .replace(/-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g, '[REDACTED_PEM]');
  if (sanitized.length > 240) {
    sanitized = `${sanitized.slice(0, 240)}...`;
  }
  return sanitized;
}

export function sanitizeForLog(input: unknown, depth = 0): unknown {
  if (depth > 5) return '[TRUNCATED]';
  if (input === null || input === undefined) return input;
  if (typeof input === 'string') {
    return redactInlineString(input);
  }
  if (typeof input === 'number' || typeof input === 'boolean') return input;
  if (Array.isArray(input)) {
    return input.slice(0, 20).map((item) => sanitizeForLog(item, depth + 1));
  }
  if (typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      const lower = k.toLowerCase();
      if (isSensitiveKeyName(k)) {
        out[k] = '[REDACTED]';
      } else if (lower.includes('email') && typeof v === 'string') {
        out[k] = maskEmail(v);
      } else if ((lower.includes('phone') || lower.includes('whatsapp')) && typeof v === 'string') {
        out[k] = maskPhone(v);
      } else if (
        (lower.includes('cpf') || lower.includes('cnpj') || lower === 'document' || lower.endsWith('document')) &&
        typeof v === 'string'
      ) {
        out[k] = maskDocument(v);
      } else if ((lower === 'uid' || lower.endsWith('uid')) && typeof v === 'string') {
        out[k] = maskUid(v);
      } else {
        out[k] = sanitizeForLog(v, depth + 1);
      }
    }
    return out;
  }
  return String(input);
}

export function newCorrelationId(): string {
  return `srv_${crypto.randomUUID().slice(0, 12)}`;
}

function resolveOkSampleRate(): number {
  const raw = process.env.LOG_SAMPLE_OK_RATE;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
      return parsed;
    }
  }
  return process.env.NODE_ENV === 'production' ? 0.1 : 1;
}

const HTTP_OK_SAMPLE_RATE = resolveOkSampleRate();
const SLOW_REQUEST_MS = 500;

export function logHttpRequest(entry: {
  correlationId: string;
  method: string;
  path: string;
  statusCode: number;
  durationMs: number;
}): void {
  const isError = entry.statusCode >= 500;
  const isClientError = entry.statusCode >= 400;
  const isSlow = entry.durationMs >= SLOW_REQUEST_MS;
  if (!isClientError && !isSlow) {
    if (HTTP_OK_SAMPLE_RATE <= 0) return;
    if (HTTP_OK_SAMPLE_RATE < 1 && Math.random() > HTTP_OK_SAMPLE_RATE) return;
  }
  const level: LogLevel = isError ? 'error' : isClientError || isSlow ? 'warn' : 'info';
  const safePath = redactInlineString(entry.path.length > 160 ? entry.path.slice(0, 160) : entry.path);
  const line = `${JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event: 'http.request',
    correlationId: entry.correlationId,
    method: entry.method,
    path: safePath,
    statusCode: entry.statusCode,
    durationMs: entry.durationMs,
  })}\n`;
  if (isError) {
    process.stderr.write(line);
  } else {
    process.stdout.write(line);
  }
}

export function logStructured(
  level: LogLevel,
  event: string,
  correlationId: string,
  details: Record<string, unknown> = {},
): void {
  const payload = {
    ts: new Date().toISOString(),
    level,
    event,
    correlationId,
    ...(sanitizeForLog(details) as Record<string, unknown>),
  };
  const line = JSON.stringify(payload);
  if (level === 'error') {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}
