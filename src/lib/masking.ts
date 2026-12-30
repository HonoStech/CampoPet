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

/** Endereço some por inteiro: rua, número e bairro juntos já dizem onde a pessoa mora. */
export function maskAddress(address: string | null | undefined): string {
  const trimmed = String(address ?? '').trim();
  if (!trimmed) return '—';
  return isMaskedValue(trimmed) ? trimmed : '••••••••';
}
