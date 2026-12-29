/** Documentos da distribuição da SEFAZ (NF-e emitidas contra o CNPJ da loja) → notas recebidas do sistema. */
import { isTaxCollected } from '../../src/lib/ibsCbsRates.ts';
import { maskCnpj, maskDocument } from '../../src/lib/masking.ts';
import type { InboundDfeDocument } from '../../src/types/domain.ts';

const tag = (xml: string, name: string) => xml.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1]?.trim() || '';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Prazos da manifestação, contados da autorização da nota (NT 2020.001 v1.60 e Ato Conjunto RFB/CGIBS 12/2026, art. 12). */
const ACKNOWLEDGE_DAYS = 10;
const ANSWER_DAYS = 90;

function deadlines(authorizedAt: string): Pick<InboundDfeDocument, 'acknowledgeBy' | 'answerBy'> {
  const start = Date.parse(authorizedAt);
  if (!Number.isFinite(start)) return {};
  const after = (days: number) => new Date(start + days * DAY_MS).toISOString();
  return { acknowledgeBy: after(ACKNOWLEDGE_DAYS), answerBy: after(ANSWER_DAYS) };
}

/**
 * Vendas em que a mercadoria chega à loja junto com a nota. Transferência, consignação já recebida, entrega a terceiros,
 * combustível para uso próprio, devolução, remessa e bonificação têm outros códigos.
 */
const PURCHASE_CFOP = /^[56](10[1-9]|110|11[5-7]|40[1-5]|65[25])$/;

/** Compra comum pode entrar sozinha no estoque; as outras notas o lojista confere e lança. */
export function isOrdinaryPurchase(xml: string): boolean {
  const cfops = [...xml.matchAll(/<prod\b[^>]*>[\s\S]*?<CFOP>(\d{4})<\/CFOP>[\s\S]*?<\/prod>/g)].map((m) => m[1]);
  return cfops.length > 0 && tag(xml, 'tpNF') !== '0' && ['', '1'].includes(tag(xml, 'finNFe')) && cfops.every((cfop) => PURCHASE_CFOP.test(cfop));
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (text: string) =>
  text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ENTITIES[name]);

function buildNote(accessKey: string, nsu: string, fields: Partial<InboundDfeDocument> & { issuer: string }): InboundDfeDocument {
  const { issuer, ...rest } = fields;
  return {
    id: `dfe_${accessKey}`,
    accessKey,
    nsu,
    issuerName: 'Fornecedor',
    issuerCnpjMasked: issuer.length === 14 ? maskCnpj(issuer) : maskDocument(issuer),
    number: String(Number(accessKey.slice(25, 34))),
    serie: String(Number(accessKey.slice(22, 25))),
    issuedAt: '',
    totalBrl: 0,
    manifestStatus: 'pendente',
    xmlAvailable: false,
    importedToStock: false,
    provider: 'sefaz',
    ...rest,
  };
}

export interface DistributedDocument {
  nsu: string;
  schema: string;
  xml: string;
}

export function readDistributedDocuments(entries: DistributedDocument[], storeCnpj: string) {
  const documents: InboundDfeDocument[] = [];
  const canceledKeys: string[] = [];
  for (const { nsu, schema, xml } of entries) {
    if (schema.startsWith('resNFe')) {
      const accessKey = tag(xml, 'chNFe');
      if (accessKey.length !== 44) continue;
      documents.push(
        buildNote(accessKey, nsu, {
          issuer: tag(xml, 'CNPJ') || tag(xml, 'CPF'),
          issuerName: decode(tag(xml, 'xNome')) || 'Fornecedor',
          issuedAt: tag(xml, 'dhEmi').slice(0, 10),
          totalBrl: Number(tag(xml, 'vNF')) || 0,
          ...deadlines(tag(xml, 'dhRecbto') || tag(xml, 'dhEmi')),
        }),
      );
      // 2: uso denegado. 3: cancelada.
      if (['2', '3'].includes(tag(xml, 'cSitNFe'))) canceledKeys.push(accessKey);
    } else if (schema.startsWith('procNFe')) {
      const accessKey = xml.match(/Id="NFe([0-9A-Z]{44})"/)?.[1] || '';
      const issuer = xml.match(/<emit>.*?<\/emit>/s)?.[0] || '';
      const recipient = xml.match(/<dest>.*?<\/dest>/s)?.[0] || '';
      // A distribuição também traz notas em que a loja é só transportadora ou autorizada a baixar.
      if (accessKey.length !== 44 || tag(recipient, 'CNPJ') !== storeCnpj) continue;
      const issuedAt = tag(xml, 'dhEmi').slice(0, 10);
      const vNf = Number(tag(xml.match(/<ICMSTot>.*?<\/ICMSTot>/s)?.[0] || '', 'vNF')) || 0;
      const vNfTot = Number(tag(xml.match(/<total>.*?<\/total>/s)?.[0] || '', 'vNFTot')) || 0;
      documents.push(
        buildNote(accessKey, nsu, {
          issuer: tag(issuer, 'CNPJ') || tag(issuer, 'CPF'),
          issuerName: decode(tag(issuer, 'xNome')) || 'Fornecedor',
          destinationCnpj: storeCnpj,
          issuedAt,
          totalBrl: (isTaxCollected(issuedAt) && vNfTot > 0 ? vNfTot : vNf) || vNfTot,
          ...deadlines(tag(xml.match(/<infProt\b.*?<\/infProt>/s)?.[0] || '', 'dhRecbto') || tag(xml, 'dhEmi')),
          xmlAvailable: true,
          xmlContent: xml,
        }),
      );
    } else if (/evento/i.test(schema)) {
      const code = tag(xml, 'tpEvento');
      const accessKey = tag(xml, 'chNFe');
      if (accessKey.length === 44 && (code === '110111' || code === '110112')) canceledKeys.push(accessKey);
    }
  }
  return { documents, canceledKeys };
}
