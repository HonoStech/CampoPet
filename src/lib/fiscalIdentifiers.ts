/**
 * Validadores e normalizadores oficiais de identificadores fiscais brasileiros:
 * - CNPJ numérico e CNPJ alfanumérico (IN RFB nº 2.229/2024 — cálculo Módulo 11 via ASCII - 48)
 * - CPF (11 dígitos, Módulo 11)
 * - Chave de acesso NF-e / NFC-e (44 caracteres, suportando CNPJ numérico e alfanumérico)
 */

import { isMaskedValue } from './masking.ts';

const CNPJ_DV1_WEIGHTS = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
const CNPJ_DV2_WEIGHTS = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];

/**
 * Normaliza CNPJ preservando caracteres alfanuméricos válidos (0-9 e A-Z)
 * e removendo apenas pontuação/espaços. Nunca converte letras em dígitos.
 */
export function normalizeCnpj(raw: string | null | undefined): string {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[.\-\/\s]/g, '');
}

/**
 * Formata CNPJ de 14 caracteres (numérico ou alfanumérico) como XX.XXX.XXX/XXXX-DD.
 */
export function formatCnpj(raw: string | null | undefined): string {
  const clean = normalizeCnpj(raw);
  if (clean.length !== 14) return clean;
  return `${clean.slice(0, 2)}.${clean.slice(2, 5)}.${clean.slice(5, 8)}/${clean.slice(8, 12)}-${clean.slice(12, 14)}`;
}

/**
 * Converte caractere [0-9A-Z] para o valor numérico oficial da RFB (ASCII - 48).
 * '0'..'9' -> 0..9; 'A'..'Z' -> 17..42.
 */
export function cnpjCharToRfbValue(ch: string): number {
  const code = ch.charCodeAt(0);
  if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90)) {
    return code - 48;
  }
  return -1;
}

/**
 * Calcula os 2 dígitos verificadores (DV1 e DV2) para os 12 primeiros caracteres
 * de um CNPJ numérico ou alfanumérico conforme IN RFB nº 2.229/2024.
 */
export function computeCnpjCheckDigits(base12Raw: string): string {
  const base12 = normalizeCnpj(base12Raw);
  if (!/^[0-9A-Z]{12}$/.test(base12)) {
    throw new Error('Base do CNPJ deve conter exatamente 12 caracteres alfanuméricos (0-9 ou A-Z).');
  }

  let sum1 = 0;
  for (let i = 0; i < 12; i += 1) {
    const val = cnpjCharToRfbValue(base12[i]);
    if (val < 0) throw new Error('Caractere inválido no CNPJ.');
    sum1 += val * CNPJ_DV1_WEIGHTS[i];
  }
  const rem1 = sum1 % 11;
  const dv1 = rem1 < 2 ? 0 : 11 - rem1;

  const base13 = `${base12}${dv1}`;
  let sum2 = 0;
  for (let i = 0; i < 13; i += 1) {
    const val = cnpjCharToRfbValue(base13[i]);
    sum2 += val * CNPJ_DV2_WEIGHTS[i];
  }
  const rem2 = sum2 % 11;
  const dv2 = rem2 < 2 ? 0 : 11 - rem2;

  return `${dv1}${dv2}`;
}

/**
 * Valida CNPJ numérico (14 dígitos) ou alfanumérico (12 alfanuméricos [0-9A-Z] + 2 DVs numéricos)
 * usando o algoritmo oficial Módulo 11 (ASCII - 48) da Receita Federal.
 */
export function isValidCnpj(raw: string | null | undefined): boolean {
  const clean = normalizeCnpj(raw);
  if (!/^[0-9A-Z]{12}\d{2}$/.test(clean)) return false;
  // Rejeita sequências repetidas como 00000000000000, 11111111111111 ou AAAAAAAAAAAA00
  if (/^([0-9A-Z])\1{11}/.test(clean.slice(0, 12)) && clean.slice(0, 12) === '000000000000') {
    return false;
  }
  if (/^(\d)\1{13}$/.test(clean)) return false;

  const expectedDvs = computeCnpjCheckDigits(clean.slice(0, 12));
  return clean.slice(12, 14) === expectedDvs;
}

export function normalizeCpf(raw: string | null | undefined): string {
  return String(raw || '').replace(/\D/g, '');
}

/**
 * Valida CPF brasileiro (11 dígitos + 2 dígitos verificadores Módulo 11).
 */
export function isValidCpf(raw: string | null | undefined): boolean {
  const digits = normalizeCpf(raw);
  if (!/^\d{11}$/.test(digits)) return false;
  if (/^(\d)\1{10}$/.test(digits)) return false;

  let sum1 = 0;
  for (let i = 0; i < 9; i += 1) {
    sum1 += Number(digits[i]) * (10 - i);
  }
  const rem1 = (sum1 * 10) % 11;
  const dv1 = rem1 === 10 ? 0 : rem1;
  if (dv1 !== Number(digits[9])) return false;

  let sum2 = 0;
  for (let i = 0; i < 10; i += 1) {
    sum2 += Number(digits[i]) * (11 - i);
  }
  const rem2 = (sum2 * 10) % 11;
  const dv2 = rem2 === 10 ? 0 : rem2;
  return dv2 === Number(digits[10]);
}

/**
 * Normaliza CPF ou CNPJ (suportando CNPJ alfanumérico sem destruir letras).
 */
export function normalizeCpfOrCnpj(raw: string | null | undefined): string {
  const cleaned = normalizeCnpj(raw);
  if (cleaned.length === 14) return cleaned;
  return normalizeCpf(raw);
}

/** CPF ou CNPJ com a pontuação, para a tela e para o papel. O que não é nenhum dos dois sai como foi gravado. */
export function formatDocument(raw: string | null | undefined): string {
  const document = normalizeCnpj(raw);
  if (document.length === 14) return formatCnpj(document);
  if (/^\d{11}$/.test(document)) return document.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
  return String(raw || '').trim();
}

/** Documento com o nome dele e a pontuação, a partir do valor já normalizado: "CNPJ 11.222.333/0001-81". */
export function formatCpfOrCnpj(document: string): string {
  return `${document.length === 11 ? 'CPF' : 'CNPJ'} ${formatDocument(document)}`;
}

function documentInXml(xml: string | undefined, party: 'emit' | 'dest'): string {
  const block = xml?.match(new RegExp(`<${party}>.*?</${party}>`, 's'))?.[0];
  return block?.match(/<(?:CNPJ|CPF)>([^<]+)</)?.[1] ?? '';
}

/** Notas emitidas até dezembro de 2026 gravaram o documento do cliente coberto: o número inteiro está no XML. */
export function noteCustomerDocument(note: { customerDocument?: string; xmlContent?: string }): string {
  const saved = note.customerDocument || '';
  return isMaskedValue(saved) ? documentInXml(note.xmlContent, 'dest') || saved : saved;
}

/** Quem emitiu a nota de compra. As recebidas até dezembro de 2026 só têm o número no XML ou na chave de acesso. */
export function noteIssuerDocument(note: { issuerDocument?: string; xmlContent?: string; accessKey: string }): string {
  // Da série 890 em diante, a chave pode levar o CNPJ da SEFAZ ou um CPF no lugar do CNPJ de quem vendeu.
  const inKey = Number(note.accessKey.slice(22, 25)) < 890 ? note.accessKey.slice(6, 20) : '';
  return note.issuerDocument || documentInXml(note.xmlContent, 'emit') || inKey;
}

/**
 * Valida CPF (11 dígitos) ou CNPJ (14 caracteres numéricos ou alfanuméricos).
 */
export function isValidCpfOrCnpj(raw: string | null | undefined): boolean {
  const cleaned = normalizeCnpj(raw);
  if (cleaned.length === 14) return isValidCnpj(cleaned);
  if (cleaned.length === 11 && /^\d{11}$/.test(cleaned)) return isValidCpf(cleaned);
  return false;
}

/**
 * Calcula o dígito verificador (44ª posição) de uma chave de acesso NF-e/NFC-e (43 chars base),
 * suportando CNPJ numérico e alfanumérico nas posições 7..20 (ASCII - 48, Módulo 11).
 */
export function computeNfeAccessKeyDv(base43Raw: string): number {
  const base43 = String(base43Raw || '').trim().toUpperCase();
  if (!/^\d{6}[0-9A-Z]{12}\d{25}$/.test(base43)) {
    throw new Error('Base da chave de acesso NF-e inválida (esperados 43 caracteres).');
  }
  let sum = 0;
  let weight = 2;
  for (let i = base43.length - 1; i >= 0; i -= 1) {
    const val = cnpjCharToRfbValue(base43[i]);
    if (val < 0) throw new Error('Caractere inválido na chave de acesso.');
    sum += val * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const mod = sum % 11;
  return mod === 0 || mod === 1 ? 0 : 11 - mod;
}

/**
 * Valida chave de acesso NF-e/NFC-e de 44 caracteres.
 * Aceita formato clássico (44 dígitos) e formato alfanumérico (CNPJ alfanumérico nas posições 7..20).
 * Quando strictDv=true, também exige que o 44º dígito bata com o Módulo 11 (ASCII - 48).
 */
export function isValidNfeAccessKey(
  raw: string | null | undefined,
  options?: { strictDv?: boolean },
): boolean {
  const clean = String(raw || '')
    .trim()
    .replace(/^NFe/i, '')
    .toUpperCase();
  // cUF(2) + AAMM(4) + CNPJ_BASE(12 alfanum) + CNPJ_DV(2 num) + mod(2) + serie(3) + nNF(9) + tpEmis(1) + cNF(8) + cDV(1)
  if (!/^\d{6}[0-9A-Z]{12}\d{26}$/.test(clean)) return false;

  // Se o CNPJ embutido contém letras (CNPJ alfanumérico), exige DV válido do CNPJ
  const embeddedCnpj = clean.slice(6, 20);
  if (/[A-Z]/.test(embeddedCnpj) && !isValidCnpj(embeddedCnpj)) {
    return false;
  }

  if (options?.strictDv) {
    const expectedDv = computeNfeAccessKeyDv(clean.slice(0, 43));
    if (Number(clean[43]) !== expectedDv) return false;
  }
  return true;
}

/**
 * Sanitiza uma chave de acesso NF-e preservando caracteres alfanuméricos válidos.
 */
export function normalizeNfeAccessKey(raw: string | null | undefined): string {
  return String(raw || '')
    .trim()
    .replace(/^NFe/i, '')
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '');
}
