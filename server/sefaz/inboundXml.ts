/** Documentos da distribuição da SEFAZ (NF-e emitidas contra o CNPJ da loja) → notas recebidas do sistema. */
import { maskCnpj, maskDocument } from '../../src/lib/masking.ts';
import type { InboundDfeDocument } from '../../src/types/domain.ts';

const tag = (xml: string, name: string) => xml.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1]?.trim() || '';

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (text: string) => text.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ENTITIES[name]);

function buildNote(accessKey: string, nsu: string, fields: Partial<InboundDfeDocument> & { issuer: string }): InboundDfeDocument {
  const { issuer, ...rest } = fields;
  return {
    id: `dfe_${accessKey.slice(-12)}`,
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
        }),
      );
      if (tag(xml, 'cSitNFe') === '3') canceledKeys.push(accessKey);
    } else if (schema.startsWith('procNFe')) {
      const accessKey = xml.match(/Id="NFe([0-9A-Z]{44})"/)?.[1] || '';
      const issuer = xml.match(/<emit>.*?<\/emit>/s)?.[0] || '';
      const recipient = xml.match(/<dest>.*?<\/dest>/s)?.[0] || '';
      // A distribuição também traz notas em que a loja é só transportadora ou autorizada a baixar.
      if (accessKey.length !== 44 || tag(recipient, 'CNPJ') !== storeCnpj) continue;
      documents.push(
        buildNote(accessKey, nsu, {
          issuer: tag(issuer, 'CNPJ') || tag(issuer, 'CPF'),
          issuerName: decode(tag(issuer, 'xNome')) || 'Fornecedor',
          destinationCnpj: storeCnpj,
          issuedAt: tag(xml, 'dhEmi').slice(0, 10),
          totalBrl: Number(tag(xml.match(/<ICMSTot>.*?<\/ICMSTot>/s)?.[0] || '', 'vNF')) || 0,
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
