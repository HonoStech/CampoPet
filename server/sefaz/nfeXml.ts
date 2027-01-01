/** XML da NF-e/NFC-e: chave de acesso, QR Code, assinatura e conferência pelo esquema oficial. */
import crypto from 'node:crypto';
import {
  buildInfNFeSupl,
  DefaultXmlBuilder,
  DefaultXmlSigner,
  getNFCeConsultaUrl,
  getNFCeQRCodeUrl,
  type NFeProps,
  type ResponsavelTecnico,
} from '@brasil-fiscal/nfe';
import { getCalendarDateSaoPaulo } from '../../src/lib/fiscalAutomation.ts';
import { computeNfeAccessKeyDv } from '../../src/lib/fiscalIdentifiers.ts';
import { logStructured } from '../logger.ts';
import type { A1Certificate } from './certificate.ts';
import { plainQuotes } from './officialText.ts';
import { assertValidXml } from './xmlSchema.ts';

export interface SignedNote {
  /** `<NFe>` assinada, como vai para a SEFAZ. */
  xml: string;
  accessKey: string;
}

const PROCESS_VERSION = 'CampoPet 1.0';

/**
 * Dados da empresa que desenvolve o sistema, exigidos por parte dos estados (grupo infRespTec).
 * Cada estado dá o próprio código de segurança (CSRT). Ele não sai na nota, só o hash: não pode ir para log nem tela.
 */
export function readTechnicalContact(uf: string, env: NodeJS.ProcessEnv = process.env): ResponsavelTecnico | undefined {
  const contact = {
    cnpj: String(env.FISCAL_TECH_CNPJ || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase(),
    contato: String(env.FISCAL_TECH_NAME || '').trim(),
    email: String(env.FISCAL_TECH_EMAIL || '').trim(),
    telefone: String(env.FISCAL_TECH_PHONE || '').replace(/\D/g, ''),
  };
  if (!Object.values(contact).every(Boolean)) return undefined;
  const variable = `FISCAL_TECH_CSRT_${uf.trim().toUpperCase()}`;
  const raw = String(env[variable] || '').trim();
  const [, idCSRT, csrt] = raw.match(/^(\d{2}):(\S+)$/) ?? [];
  // O valor é segredo: o aviso diz só o nome da variável.
  if (raw && !csrt) logStructured('warn', 'fiscal.csrt.malformed', 'config', { variable, expected: '01:CODIGO' });
  return csrt ? { ...contact, idCSRT, csrt } : contact;
}

/** SHA-1 do CSRT seguido da chave de acesso (NT 2018.005). */
export const csrtHash = (csrt: string, accessKey: string): string =>
  crypto.createHash('sha1').update(csrt + accessKey, 'utf8').digest('base64');

const SEQUENTIAL_CODES = new Set([
  '01234567',
  '12345678',
  '23456789',
  '34567890',
  '45678901',
  '56789012',
  '67890123',
  '78901234',
  '89012345',
  '90123456',
]);

/** A SEFAZ recusa código numérico igual ao número da nota, repetido ou sequencial (rejeição 897). */
function randomNumericCode(noteNumber: number): string {
  const forbidden = String(noteNumber).padStart(8, '0').slice(-8);
  let code = '';
  do {
    code = String(crypto.randomInt(1, 100_000_000)).padStart(8, '0');
  } while (code === forbidden || /^(\d)\1{7}$/.test(code) || SEQUENTIAL_CODES.has(code));
  return code;
}

const readTag = (xml: string, tag: string) => xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1] || '';

/**
 * A biblioteca calcula o mês da chave no fuso do servidor e sorteia o código com um gerador previsível.
 * Aqui a chave usa a data de Brasília, a mesma do `dhEmi`, e um sorteio criptográfico.
 */
function replaceAccessKey(
  xml: string,
  props: NFeProps,
  fixed?: { yearMonth: string; code: string },
): { xml: string; accessKey: string } {
  const libraryKey = xml.match(/Id="NFe([0-9A-Z]{44})"/)?.[1];
  if (!libraryKey) throw new Error('XML da nota sem chave de acesso.');
  const issuedOn = getCalendarDateSaoPaulo(props.identificacao.dataEmissao ?? new Date());
  const code = fixed?.code ?? randomNumericCode(props.identificacao.numero);
  const yearMonth = fixed?.yearMonth ?? `${issuedOn.slice(2, 4)}${issuedOn.slice(5, 7)}`;
  const body = `${libraryKey.slice(0, 2)}${yearMonth}${libraryKey.slice(6, 35)}${code}`;
  const digit = String(computeNfeAccessKeyDv(body));
  return {
    accessKey: `${body}${digit}`,
    xml: xml
      .replace(`Id="NFe${libraryKey}"`, `Id="NFe${body}${digit}"`)
      .replace(/<cNF>\d+<\/cNF>/, `<cNF>${code}</cNF>`)
      .replace(/<cDV>\d<\/cDV>/, `<cDV>${digit}</cDV>`),
  };
}

/** Endereços que a biblioteca ainda traz antigos (rejeição 395). Fonte e data em docs/fiscal-fontes.md. */
const CURRENT_QR_CODE_URLS: Record<string, string> = {
  RN1: 'https://nfce.sefaz.rn.gov.br/consultarNFCe.aspx',
  RN2: 'https://hom.nfce.sefaz.rn.gov.br/consultarNFCe.aspx',
  RR1: 'https://www.sefaz.rr.gov.br/nfce/servlet/qrcode',
  RJ2: 'https://consultadfe.fazenda.rj.gov.br/consultaNFCe/QRCode',
};

/** QR Code versão 3 (NT 2025.001): dispensa o CSC; sem conexão, leva a assinatura do certificado da loja. */
export function buildQrCodeUrl(xml: string, accessKey: string, uf: string, privateKeyPem: string): string {
  const environment = readTag(xml, 'tpAmb');
  const url = CURRENT_QR_CODE_URLS[uf + environment] || getNFCeQRCodeUrl(uf, environment === '1' ? 'producao' : 'homologacao');
  const base = `${accessKey}|3|${environment}`;
  if (readTag(xml, 'tpEmis') !== '9') return `${url}?p=${base}`;
  const recipient = xml.match(/<dest>.*?<\/dest>/s)?.[0] || '';
  const cnpj = readTag(recipient, 'CNPJ');
  const cpf = readTag(recipient, 'CPF');
  const payload = [
    base,
    readTag(xml, 'dhEmi').slice(8, 10),
    readTag(xml, 'vNF'),
    cnpj ? '1' : cpf ? '2' : '',
    cnpj || cpf,
  ].join('|');
  const signature = crypto.createSign('RSA-SHA1').update(payload, 'utf8').sign(privateKeyPem, 'base64');
  return `${url}?p=${payload}|${signature}`;
}

/** A nota completa, ainda sem assinatura. A loja de demonstração para aqui; `fixed` mantém a chave dos exemplos. */
export function buildUnsignedNote(props: NFeProps, fixed?: { yearMonth: string; code: string }): SignedNote {
  const technicalContact = readTechnicalContact(props.identificacao.uf);
  const built = new DefaultXmlBuilder().build({
    ...props,
    ...(technicalContact ? { responsavelTecnico: technicalContact } : {}),
  });
  const { xml: keyed, accessKey } = replaceAccessKey(built, props, fixed);
  let xml = keyed.replace(/<verProc>[^<]*<\/verProc>/, `<verProc>${PROCESS_VERSION}</verProc>`);
  // A biblioteca calcula este hash com a chave que ela gerou, e não com a definitiva (rejeição 978).
  if (technicalContact?.csrt) xml = xml.replace(/<hashCSRT>[^<]*</, `<hashCSRT>${csrtHash(technicalContact.csrt, accessKey)}<`);
  // Só operação a distância informa se houve intermediador (rejeição 435 no balcão).
  if (![2, 3, 4, 9].includes(props.identificacao.presencaComprador)) xml = xml.replace(/<indIntermed>\d<\/indIntermed>/, '');
  // No Simples vai só o grupo próprio (NT 2026.005, tabela 2.3); a biblioteca acrescenta o do regime regular zerado nos itens e nos totais (rejeição 1118).
  if (props.emitente.regimeTributario === 1 && xml.includes('<gTribSN>')) {
    xml = xml
      .replace(/<gIBSCBS>.*?<\/gIBSCBS>/gs, '')
      .replace(/<IBSCBSTot>(.*?)<\/IBSCBSTot>/gs, (_, inner: string) => {
        const cleaned = inner.replace(/<gIBS>.*?<\/gIBS>/gs, '').replace(/<gCBS>.*?<\/gCBS>/gs, '');
        return `<IBSCBSTot>${cleaned}</IBSCBSTot>`;
      });
  }
  // O fundo de pobreza da própria venda já está no preço; a biblioteca o soma de novo ao total da nota (rejeição 610).
  const icmsTotStart = xml.indexOf('<ICMSTot>');
  const povertyFund = icmsTotStart >= 0 ? Number(readTag(xml.slice(icmsTotStart), 'vFCP')) : 0;
  if (povertyFund > 0 && icmsTotStart >= 0) {
    xml = xml.replace(/<ICMSTot>(.*?)<\/ICMSTot>/s, (block, inner: string) => {
      const updated = inner.replace(/<vNF>([^<]*)<\/vNF>/, (_, total: string) => `<vNF>${(Number(total) - povertyFund).toFixed(2)}</vNF>`);
      return updated === inner ? block : `<ICMSTot>${updated}</ICMSTot>`;
    });
  }
  // Alguns autorizadores de NFC-e recusam acentos.
  if (props.identificacao.modelo === '65') xml = xml.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return { xml: plainQuotes(xml), accessKey };
}

/** Gera, assina e confere a nota. Falha aqui não gasta numeração: nada foi enviado. */
export async function buildSignedNote(props: NFeProps, cert: A1Certificate): Promise<SignedNote> {
  const { xml: unsigned, accessKey } = buildUnsignedNote(props);
  let xml = new DefaultXmlSigner().sign(unsigned, {
    pfx: Buffer.alloc(0),
    password: '',
    notAfter: cert.validUntil,
    privateKey: cert.privateKeyPem,
    certPem: cert.certPem,
  });
  if (props.identificacao.modelo === '65') {
    const { uf } = props.identificacao;
    const environment = props.identificacao.ambiente === 1 ? 'producao' : 'homologacao';
    const supplement = buildInfNFeSupl(buildQrCodeUrl(xml, accessKey, uf, cert.privateKeyPem), getNFCeConsultaUrl(uf, environment));
    xml = xml.replace('<Signature', () => `${supplement}<Signature`);
  }
  await assertValidXml(xml, 'nfe_v4.00.xsd');
  return { xml, accessKey };
}
