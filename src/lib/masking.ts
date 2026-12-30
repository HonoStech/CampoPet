/**
 * Utilitários compartilhados de mascaramento de dados sensíveis e PII (LGPD).
 * Compatível com browser (Vite) e Node.js 22 native TypeScript.
 */

export function isMaskedValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (
    trimmed.includes('••') ||
    trimmed.includes('***') ||
    trimmed.includes('**.*') ||
    trimmed.includes('[REDACTED') ||
    trimmed.startsWith('CONFIGURADO')
  ) {
    return true;
  }
  return false;
}

export function maskCnpj(cnpj: string | null | undefined): string {
  if (!cnpj) return '—';
  const trimmed = String(cnpj).trim();
  if (!trimmed) return '—';
  if (isMaskedValue(trimmed)) return trimmed;
  const alnum = trimmed.toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (alnum.length < 4) return '**.***.***/****-**';
  const lastTwo = alnum.slice(-2);
  return `**.***.***/****-${lastTwo}`;
}

export function maskCpf(cpf: string | null | undefined): string {
  if (!cpf) return '—';
  const trimmed = String(cpf).trim();
  if (!trimmed) return '—';
  if (isMaskedValue(trimmed)) return trimmed;
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 4) return '***.***.***-**';
  const lastTwo = digits.slice(-2);
  return `***.***.***-${lastTwo}`;
}

export function maskDocument(doc: string | null | undefined): string {
  if (!doc) return '—';
  const trimmed = String(doc).trim();
  if (!trimmed) return '—';
  if (isMaskedValue(trimmed)) return trimmed;
  const alnum = trimmed.toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (alnum.length >= 13) return maskCnpj(alnum);
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length >= 10) return maskCpf(digits);
  if (alnum.length >= 2) return `••••${alnum.slice(-2)}`;
  return '••••';
}

export function maskApiKey(key: string | null | undefined, visibleTail = 4): string {
  if (!key) return '';
  const trimmed = String(key).trim();
  if (!trimmed) return '';
  if (isMaskedValue(trimmed)) return trimmed;
  if (trimmed.length <= visibleTail) return '••••••••';
  return `••••••••${trimmed.slice(-visibleTail)}`;
}

export function maskEmail(email: string | null | undefined): string {
  if (!email) return '—';
  const trimmed = String(email).trim();
  if (!trimmed) return '—';
  if (isMaskedValue(trimmed)) return trimmed;
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0) return '•••@•••';
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1);
  const prefix = local.slice(0, Math.min(2, local.length));
  return `${prefix}***@${domain}`;
}

export function maskPhone(phone: string | null | undefined): string {
  if (!phone) return '—';
  const trimmed = String(phone).trim();
  if (!trimmed) return '—';
  if (isMaskedValue(trimmed)) return trimmed;
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 4) return '****';
  const tail = digits.slice(-4);
  if (digits.length >= 10) {
    const ddd = digits.length >= 12 && digits.startsWith('55') ? digits.slice(2, 4) : digits.slice(0, 2);
    return `(${ddd}) *****-${tail}`;
  }
  return `***-${tail}`;
}

/** Rótulos que o sistema grava quando ninguém se identificou: não são nome de pessoa. */
const GENERIC_NAME = /^(consumidor( final| balcão)?|diversos|cliente não identificado)$/i;

/** Primeira letra de cada palavra do nome: "Maria da Silva" vira "M•••• S••••". */
export function maskName(name: string | null | undefined): string {
  const trimmed = String(name ?? '').trim();
  if (!trimmed) return '—';
  if (isMaskedValue(trimmed) || GENERIC_NAME.test(trimmed)) return trimmed;
  const words = trimmed.split(/\s+/);
  const ends = words.length > 1 ? [words[0], words[words.length - 1]] : words;
  return ends.map((word) => `${word[0].toUpperCase()}••••`).join(' ');
}

/** Endereço some por inteiro: rua, número e bairro juntos já dizem onde a pessoa mora. */
export function maskAddress(address: string | null | undefined): string {
  const trimmed = String(address ?? '').trim();
  if (!trimmed) return '—';
  return isMaskedValue(trimmed) ? trimmed : '••••••••';
}
