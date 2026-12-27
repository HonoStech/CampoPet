/** Loja de demonstração: mesma nota, sem assinatura e sem falar com nenhum órgão. */
import crypto from 'node:crypto';
import { maskCnpj } from '../../src/lib/masking.ts';
import type { InboundDfeDocument } from '../../src/types/domain.ts';
import type {
  FiscalEmissionInput,
  FiscalEmissionItem,
  FiscalEventResult,
  FiscalGateway,
  FiscalRecipientAddress,
  FiscalServiceStatus,
  InboundPage,
  ManifestEvent,
  PreparedNote,
  RemoteNote,
} from '../fiscalTypes.ts';
import { buildNfe, missingAddressFields, type FiscalIssuer } from './nfeMapper.ts';
import { buildUnsignedNote } from './nfeXml.ts';

const DEMO_CNPJ = '11222333000181';
const DEMO_CPF = '52998224725';
const DEMO_ADDRESS: FiscalRecipientAddress = {
  logradouro: 'Rua da Demonstração',
  numero: '100',
  bairro: 'Centro',
  codigoMunicipio: '3543402',
  cidade: 'Ribeirão Preto',
  uf: 'SP',
  cep: '14010000',
};

const demoProtocol = () => `1352600${crypto.randomInt(10_000_000, 99_999_999)}`;

function withProtocol(xml: string, accessKey: string, protocol: string): string {
  return `<nfeProc versao="4.00" xmlns="http://www.portalfiscal.inf.br/nfe">${xml.replace(/^<\?xml[^>]*\?>\s*/, '')}<protNFe versao="4.00"><infProt><tpAmb>2</tpAmb><chNFe>${accessKey}</chNFe><dhRecbto>${new Date().toISOString()}</dhRecbto><nProt>${protocol}</nProt><cStat>100</cStat><xMotivo>Nota de demonstracao, sem valor fiscal</xMotivo></infProt></protNFe></nfeProc>`;
}

function event(sefazCode: string, message: string): FiscalEventResult {
  return { protocol: demoProtocol(), sefazCode, message, xml: '' };
}

/** Compras de exemplo. Mesma chave a cada consulta: a nota não pode se multiplicar. */
function buildInboundExamples(storeCnpj: string): InboundDfeDocument[] {
  const item = (name: string, ncm: string, unit: string, qty: number, unitPrice: number): FiscalEmissionItem => ({
    name, ncm, unit, qty, unitPrice, cfop: '5102', csosn: '102', itemTotalBrl: Math.round(qty * unitPrice * 100) / 100,
  });
  const examples = [
    {
      nsu: '000000000000142', number: 48219, serie: '1', supplier: 'Distribuidora AgroPet Brasil Ltda', cnpj: DEMO_CNPJ, code: '10048219',
      items: [
        item('Racao Golden Formula Caes Adultos 15kg', '23091000', 'SC', 18, 135.5),
        item('Antipulgas NexGard 10 a 25kg cx c/ 3', '30049099', 'CX', 10, 98.15),
      ],
      daysAgo: 1, manifestStatus: 'pendente' as const,
    },
    {
      nsu: '000000000000143', number: 9104, serie: '2', supplier: 'Nutricao Rural & Sementes S/A', cnpj: '44555666000181', code: '10009104',
      items: [item('Sal Mineral Bovino 30kg', '23099090', 'SC', 30, 63)],
      daysAgo: 2, manifestStatus: 'ciencia' as const,
    },
  ];
  return examples.map((ex) => {
    const issuedAt = new Date(Date.now() - ex.daysAgo * 86_400_000);
    const totalBrl = Math.round(ex.items.reduce((sum, it) => sum + (it.itemTotalBrl || 0), 0) * 100) / 100;
    const props = buildNfe(
      {
        externalRef: ex.nsu, model: '55', serie: ex.serie, number: ex.number, customerName: 'Loja de demonstração',
        customerDocument: storeCnpj, customerAddress: DEMO_ADDRESS, paymentMethod: 'boleto', totalBrl, items: ex.items,
      },
      {
        issuer: {
          cnpj: ex.cnpj, razaoSocial: ex.supplier, nomeFantasia: ex.supplier, stateRegistration: '111111111111', crt: '1',
          address: DEMO_ADDRESS,
        },
        environment: 'homologacao',
        issuedAt,
      },
    );
    const { xml, accessKey } = buildUnsignedNote(props, { yearMonth: '2601', code: ex.code });
    return {
      id: `dfe_demo_${ex.number}`,
      accessKey,
      nsu: ex.nsu,
      issuerName: ex.supplier,
      issuerCnpjMasked: maskCnpj(ex.cnpj),
      destinationCnpj: storeCnpj,
      number: String(ex.number),
      serie: ex.serie,
      issuedAt: issuedAt.toISOString().slice(0, 10),
      totalBrl,
      manifestStatus: ex.manifestStatus,
      xmlAvailable: true,
      xmlContent: withProtocol(xml, accessKey, demoProtocol()),
      importedToStock: false,
      provider: 'sefaz',
    };
  });
}

export class DemoGateway implements FiscalGateway {
  private readonly issuer: FiscalIssuer;

  constructor(issuer: FiscalIssuer) {
    this.issuer = {
      ...issuer,
      cnpj: issuer.cnpj.length === 14 ? issuer.cnpj : DEMO_CNPJ,
      stateRegistration: issuer.stateRegistration.replace(/\D/g, '') || '111111111111',
      address: missingAddressFields(issuer.address).length > 0 ? DEMO_ADDRESS : issuer.address,
    };
  }

  assertReady(): void {}

  async prepare(input: FiscalEmissionInput): Promise<PreparedNote> {
    const issuedAt = new Date();
    const needsAddress = input.model === '55' && missingAddressFields(input.customerAddress).length > 0;
    const props = buildNfe(
      {
        ...input,
        customerDocument: input.customerDocument || (input.model === '55' ? DEMO_CPF : ''),
        ...(needsAddress ? { customerAddress: DEMO_ADDRESS } : {}),
      },
      { issuer: this.issuer, environment: 'homologacao', issuedAt },
    );
    const { xml, accessKey } = buildUnsignedNote(props);
    return { accessKey, signedXml: xml, issuedAt: issuedAt.toISOString() };
  }

  async send(note: PreparedNote): Promise<RemoteNote> {
    const protocol = demoProtocol();
    return {
      status: 'authorized',
      accessKey: note.accessKey,
      protocol,
      sefazCode: '100',
      sefazMessage: 'Nota de demonstração, sem valor fiscal',
      xmlContent: withProtocol(note.signedXml, note.accessKey, protocol),
    };
  }

  async query(): Promise<null> {
    return null;
  }

  async serviceStatus(): Promise<FiscalServiceStatus> {
    return { online: true, code: '107', message: 'Loja de demonstração: nenhum órgão é consultado.' };
  }

  async contingencyFor(): Promise<null> {
    return null;
  }

  async cancel(): Promise<FiscalEventResult> {
    return event('135', 'Cancelamento de demonstração registrado.');
  }

  async correct(): Promise<FiscalEventResult> {
    return event('135', 'Carta de correção de demonstração registrada.');
  }

  async inutilize(): Promise<FiscalEventResult> {
    return event('102', 'Inutilização de demonstração registrada.');
  }

  async searchInbound(): Promise<InboundPage> {
    return {
      lastNsu: '000000000000143',
      maxNsu: '000000000000143',
      documents: buildInboundExamples(this.issuer.cnpj),
      canceledKeys: [],
      hasMore: false,
      nextAllowedAtMs: 0,
      blockedNsu: '',
    };
  }

  async fetchInbound(): Promise<InboundPage> {
    return this.searchInbound();
  }

  async manifest(_accessKey: string, kind: ManifestEvent): Promise<FiscalEventResult> {
    return event('135', `Manifestação de demonstração registrada (${kind}).`);
  }
}
