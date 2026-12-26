/**
 * Geração de BR Code Pix (EMV QRCPS-MPM) e normalização de chaves no padrão do DICT.
 */
import {
  isValidCnpj,
  isValidCpf,
  normalizeCnpj,
} from '../src/lib/fiscalIdentifiers.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Converte a chave digitada pelo lojista para o formato registrado no DICT.
 * CPF/CNPJ sem pontuação, celular com +55, e-mail e chave aleatória em minúsculas.
 * Um QR Code com chave formatada ("11.222.333/0001-81") é rejeitado pelos bancos.
 */
export function normalizePixKey(raw: string): string {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (value.includes('@') || UUID_RE.test(value)) return value.toLowerCase();

  const digits = value.replace(/\D/g, '');
  if (value.startsWith('+')) return `+${digits}`;
  if (/[a-z]/i.test(value)) {
    // CNPJ alfanumérico (NT 2025.001) ou chave desconhecida
    return isValidCnpj(value) ? normalizeCnpj(value) : value;
  }
  if (digits.length === 14) return digits;
  if (digits.length === 11 && !value.includes('(') && isValidCpf(digits)) return digits;
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) return `+${digits}`;
  if (digits.length === 10 || digits.length === 11) return `+55${digits}`;
  return value;
}

function cleanAscii(raw: string, maxLen: number, fallback: string): string {
  const normalized = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9 .\-@/]/g, '')
    .trim()
    .toUpperCase()
    .slice(0, maxLen)
    .trim();
  return normalized || fallback;
}

function crc16Ccitt(payload: string): string {
  let crc = 0xffff;
  for (let i = 0; i < payload.length; i += 1) {
    crc ^= payload.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

/** Identificador Pix: até 25 caracteres alfanuméricos em QR estático. */
export function buildPixTxid(orderNumber: string, uniqueId: string): string {
  const unique = uniqueId.replace(/[^A-Za-z0-9]/g, '').slice(-16);
  const prefix = orderNumber.replace(/[^A-Za-z0-9]/g, '').slice(0, 25 - unique.length);
  return `${prefix}${unique}` || 'CAMPOPET01';
}

export function generatePixEmvBrCode(params: {
  pixKey: string;
  merchantName: string;
  merchantCity: string;
  amountBrl: number;
  txid: string;
}): string {
  const key = normalizePixKey(params.pixKey);
  if (!key) {
    throw new Error('Chave Pix não informada para geração do QR Code.');
  }
  const cents = Math.round((Number(params.amountBrl) + Number.EPSILON) * 100);
  if (!Number.isFinite(cents) || cents < 1) {
    throw new Error('Valor inválido para geração do QR Code Pix.');
  }
  const tlv = (id: string, value: string): string =>
    `${id}${String(value.length).padStart(2, '0')}${value}`;
  const name = cleanAscii(params.merchantName, 25, 'LOJA');
  const city = cleanAscii(params.merchantCity, 15, 'SAO PAULO');
  const txid = params.txid.replace(/[^A-Za-z0-9]/g, '').slice(0, 25) || '***';
  const amount = (cents / 100).toFixed(2);

  const merchantAccount = tlv('26', `${tlv('00', 'br.gov.bcb.pix')}${tlv('01', key)}`);
  const withoutCrc =
    `${tlv('00', '01')}${merchantAccount}${tlv('52', '0000')}${tlv('53', '986')}` +
    `${tlv('54', amount)}${tlv('58', 'BR')}${tlv('59', name)}${tlv('60', city)}` +
    `${tlv('62', tlv('05', txid))}6304`;
  return `${withoutCrc}${crc16Ccitt(withoutCrc)}`;
}
