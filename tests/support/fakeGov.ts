/**
 * Órgãos fiscais de mentira, no formato das respostas reais: SEFAZ do estado, Ambiente Nacional e NFS-e nacional.
 * Confere o que a SEFAZ confere antes de responder: assinatura, chave de acesso, dono do certificado e numeração.
 */
import { createHash, createVerify, X509Certificate } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { canonicalize } from '@brasil-fiscal/core';
import type { A1Certificate } from '../../server/sefaz/certificate.ts';
import { GovConnectionError, type GovConnection, type GovResponse } from '../../server/sefaz/transport.ts';
import { computeNfeAccessKeyDv } from '../../src/lib/fiscalIdentifiers.ts';

export type GovService =
  | 'autorizacao'
  | 'consulta'
  | 'status'
  | 'evento'
  | 'inutilizacao'
  | 'distribuicao'
  | 'nfse-emitir'
  | 'nfse-consulta'
  | 'nfse-dps'
  | 'nfse-evento'
  | 'nfse-municipio';

export interface GovCall {
  service: GovService;
  method: 'GET' | 'POST';
  url: string;
  host: string;
  /** Conteúdo enviado: o envelope SOAP, ou o XML da NFS-e já descompactado. */
  xml: string;
  /** Chave de acesso tratada no pedido, quando há uma. */
  accessKey: string;
  certificateCnpj: string;
}

export interface FakeNote {
  accessKey: string;
  xml: string;
  protocol: string;
  receivedAt: string;
  isCanceled: boolean;
  events: string[];
}

export interface InboundEntry {
  schema: 'resNFe_v1.01' | 'procNFe_v4.00' | 'procEventoNFe_v1.00' | 'resEvento_v1.01';
  xml: string;
}

type Handler = (call: GovCall, answer: () => GovResponse) => GovResponse | Promise<GovResponse>;

export const readXmlTag = (xml: string, name: string) => xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([^<]*)</${name}>`))?.[1] || '';

/** Bloco `<name>…</name>` com o próprio elemento. */
export const readXmlBlock = (xml: string, name: string) => xml.match(new RegExp(`<${name}\\b.*?</${name}>`, 's'))?.[0] || '';
/** Itens da nota enviada. */
export const readXmlItems = (xml: string): string[] => xml.match(/<det\b.*?<\/det>/gs) || [];

const NFE = 'http://www.portalfiscal.inf.br/nfe';
const now = () => `${new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 19)}-03:00`;
const gzip = (text: string) => gzipSync(Buffer.from(text, 'utf8')).toString('base64');
const gunzip = (text: string) => gunzipSync(Buffer.from(text, 'base64')).toString('utf8');

/** Confere a assinatura de `element` como a SEFAZ faz: o resumo do conteúdo e a chave do certificado embutido. */
export function isSignatureValid(xml: string, element: string): boolean {
  const pick = (pattern: string, from: string) => from.match(new RegExp(pattern, 's'))?.[0] || '';
  const signed = pick(`<${element}\\b.*?</${element}>`, xml);
  const signature = pick('<Signature\\b.*?</Signature>', xml.slice(xml.indexOf(signed) + signed.length));
  const signedInfo = pick('<SignedInfo\\b.*?</SignedInfo>', signature);
  if (!signed || !signedInfo) return false;

  const inheritNamespace = (fragment: string, parentXml: string) => {
    if (/^<[^>]*\sxmlns=/.test(fragment)) return fragment;
    const namespace = [...parentXml.matchAll(/\sxmlns="([^"]+)"/g)].at(-1)?.[1] || '';
    return fragment.replace(/^<([\w.]+)/, `<$1 xmlns="${namespace}"`);
  };
  // Como manda o C14N, aspas dentro de um texto valem como o próprio caractere.
  const canonical = (fragment: string) =>
    canonicalize(fragment).replace(/>[^<]*</g, (text) => text.replace(/&quot;/g, '"').replace(/&apos;/g, "'"));
  const algorithm = signedInfo.includes('rsa-sha256') ? 'sha256' : 'sha1';
  const content = canonical(inheritNamespace(signed, xml.slice(0, xml.indexOf(signed))));
  const certificate = new X509Certificate(Buffer.from(readXmlTag(signature, 'X509Certificate'), 'base64'));
  return (
    signedInfo.includes(`URI="#${signed.match(/\sId="([^"]+)"/)?.[1]}"`) &&
    createHash(algorithm).update(content).digest('base64') === readXmlTag(signature, 'DigestValue') &&
    createVerify(`RSA-${algorithm}`)
      .update(canonical(inheritNamespace(signedInfo, signature.slice(0, signature.indexOf(signedInfo)))))
      .verify(certificate.publicKey, readXmlTag(signature, 'SignatureValue'), 'base64')
  );
}

const SERVICE_BY_ROOT: [string, GovService][] = [
  ['<enviNFe', 'autorizacao'],
  ['<consSitNFe', 'consulta'],
  ['<consStatServ', 'status'],
  ['<envEvento', 'evento'],
  ['<inutNFe', 'inutilizacao'],
  ['<distDFeInt', 'distribuicao'],
];

function identify(method: 'GET' | 'POST', url: URL, body: string): { service: GovService; xml: string } {
  if (url.hostname.endsWith('nfse.gov.br')) {
    if (url.pathname.startsWith('/parametrizacao/')) return { service: 'nfse-municipio', xml: '' };
    if (/\/dps\/[^/]+$/.test(url.pathname)) return { service: 'nfse-dps', xml: '' };
    if (method === 'GET') return { service: 'nfse-consulta', xml: '' };
    const [packed] = Object.values(JSON.parse(body) as Record<string, string>);
    return { service: url.pathname.endsWith('/eventos') ? 'nfse-evento' : 'nfse-emitir', xml: gunzip(packed) };
  }
  const found = SERVICE_BY_ROOT.find(([root]) => body.includes(root));
  if (!found) throw new Error(`Pedido não reconhecido pela SEFAZ simulada: ${url.href}`);
  return { service: found[1], xml: body };
}

/** Prefixo `env:`, usado por parte dos estados, para garantir que a leitura não depende do prefixo. */
export function soapReply(operation: string, content: string, statusCode = 200): GovResponse {
  return {
    statusCode,
    body: Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?><env:Envelope xmlns:env="http://www.w3.org/2003/05/soap-envelope"><env:Body><nfeResultMsg xmlns="${NFE}/wsdl/${operation}">${content}</nfeResultMsg></env:Body></env:Envelope>`,
      'utf8',
    ),
  };
}

export const jsonReply = (statusCode: number, body: unknown): GovResponse => ({
  statusCode,
  body: Buffer.from(JSON.stringify(body), 'utf8'),
});

/** Bloqueio por excesso de consultas, com a última posição já entregue a este CNPJ. */
export function blockedInboundReply(lastNsu: number): GovResponse {
  const nsu = String(lastNsu).padStart(15, '0');
  return soapReply(
    'NFeDistribuicaoDFe',
    `<nfeDistDFeInteresseResult><retDistDFeInt versao="1.01" xmlns="${NFE}"><tpAmb>2</tpAmb><verAplic>TESTE</verAplic><cStat>656</cStat><xMotivo>Rejeicao: Consumo Indevido (Deve ser utilizado o ultNSU nas solicitacoes subsequentes. Tente apos 1 hora)</xMotivo><dhResp>${now()}</dhResp><ultNSU>${nsu}</ultNSU><maxNSU>${nsu}</maxNSU></retDistDFeInt></nfeDistDFeInteresseResult>`,
  );
}

/** Resposta de autorização com uma situação qualquer: rejeição, denegação, lote em fila. */
export function authorizationReply(code: string, message: string, accessKey = ''): GovResponse {
  const isLotOnly = !accessKey;
  const protocol = isLotOnly
    ? ''
    : `<protNFe versao="4.00"><infProt><tpAmb>2</tpAmb><verAplic>TESTE</verAplic><chNFe>${accessKey}</chNFe><dhRecbto>${now()}</dhRecbto><cStat>${code}</cStat><xMotivo>${message}</xMotivo></infProt></protNFe>`;
  const [lotCode, lotMessage] = isLotOnly ? [code, message] : ['104', 'Lote processado'];
  return soapReply(
    'NFeAutorizacao4',
    `<retEnviNFe versao="4.00" xmlns="${NFE}"><tpAmb>2</tpAmb><verAplic>TESTE</verAplic><cStat>${lotCode}</cStat><xMotivo>${lotMessage}</xMotivo><cUF>35</cUF><dhRecbto>${now()}</dhRecbto>${protocol}</retEnviNFe>`,
  );
}

export class FakeGov {
  calls: GovCall[] = [];
  notes = new Map<string, FakeNote>();
  inbound: InboundEntry[] = [];
  serviceNotes = new Map<string, { accessKey: string; xml: string; isCanceled: boolean; cancellationXml?: string }>();
  /** Município que não aderiu ao emissor nacional. */
  cityAcceptsNational = true;
  issRate: number | null = 5;
  /** Troca a resposta de qualquer serviço. `answer()` processa o pedido normalmente. */
  handler: Handler | null = null;
  private sequence = 0;

  reset(): void {
    this.calls = [];
    this.notes.clear();
    this.inbound = [];
    this.serviceNotes.clear();
    this.cityAcceptsNational = true;
    this.issRate = 5;
    this.handler = null;
    this.sequence = 0;
  }

  count(service: GovService): number {
    return this.calls.filter((c) => c.service === service).length;
  }

  /** XML das notas enviadas, na ordem. */
  get sentNotes(): string[] {
    return this.calls.filter((c) => c.service === 'autorizacao').map((c) => c.xml);
  }

  get lastNote(): string {
    return this.sentNotes.at(-1) || '';
  }

  /** Troca só a resposta da autorização: as demais seguem normais. */
  onAuthorization(reply: (call: GovCall, answer: () => GovResponse) => GovResponse | Promise<GovResponse>): void {
    this.handler = (call, answer) => (call.service === 'autorizacao' ? reply(call, answer) : answer());
  }

  readonly connect: GovConnection = async (request, cert) => {
    const url = new URL(request.url);
    const { service, xml } = identify(request.method, url, request.body || '');
    const accessKey = xml.match(/Id="NFe([0-9A-Z]{44})"/)?.[1] || readXmlTag(xml, 'chNFe');
    const call: GovCall = {
      service,
      method: request.method,
      url: request.url,
      host: url.hostname,
      xml,
      accessKey,
      certificateCnpj: cert.cnpj,
    };
    this.calls.push(call);
    const answer = () => this.answer(call, cert);
    return this.handler ? this.handler(call, answer) : answer();
  };

  private answer(call: GovCall, cert: A1Certificate): GovResponse {
    switch (call.service) {
      case 'autorizacao':
        return this.authorize(call, cert);
      case 'consulta':
        return this.consult(call.accessKey);
      case 'status':
        return soapReply(
          'NFeStatusServico4',
          `<retConsStatServ versao="4.00" xmlns="${NFE}"><tpAmb>2</tpAmb><verAplic>TESTE</verAplic><cStat>107</cStat><xMotivo>Servico em Operacao</xMotivo><cUF>35</cUF><dhRecbto>${now()}</dhRecbto><tMed>1</tMed></retConsStatServ>`,
        );
      case 'evento':
        return this.registerEvent(call);
      case 'inutilizacao': {
        const isValid = isSignatureValid(call.xml, 'infInut');
        const result = isValid
          ? '<cStat>102</cStat><xMotivo>Inutilizacao de numero homologado</xMotivo>'
          : '<cStat>297</cStat><xMotivo>Rejeicao: Assinatura difere do calculado</xMotivo>';
        return soapReply(
          'NFeInutilizacao4',
          `<retInutNFe versao="4.00" xmlns="${NFE}"><infInut><tpAmb>2</tpAmb><verAplic>TESTE</verAplic>${result}<cUF>${readXmlTag(call.xml, 'cUF')}</cUF><dhRecbto>${now()}</dhRecbto>${isValid ? `<nProt>${this.protocol()}</nProt>` : ''}</infInut></retInutNFe>`,
        );
      }
      case 'distribuicao':
        return this.distribute(call);
      default:
        return this.answerServiceNote(call);
    }
  }

  private protocol(): string {
    this.sequence += 1;
    return `1352700000${String(this.sequence).padStart(5, '0')}`;
  }

  private authorize(call: GovCall, cert: A1Certificate): GovResponse {
    const { accessKey } = call;
    const xml = call.xml.match(/<NFe\b.*<\/NFe>/s)?.[0] || '';
    const field = (name: string) => readXmlTag(xml, name);
    const reject = (code: string, message: string) => authorizationReply(code, `Rejeicao: ${message}`, accessKey);

    if (!isSignatureValid(xml, 'infNFe')) return reject('297', 'Assinatura difere do calculado');
    const base = [
      field('cUF'),
      field('dhEmi').slice(2, 7).replace('-', ''),
      readXmlTag(readXmlBlock(xml, 'emit'), 'CNPJ'),
      field('mod'),
      field('serie').padStart(3, '0'),
      field('nNF').padStart(9, '0'),
      field('tpEmis'),
      field('cNF'),
    ].join('');
    if (accessKey !== `${base}${computeNfeAccessKeyDv(base)}`) return reject('502', 'Chave de Acesso difere da concatenacao dos campos');
    if (base.slice(6, 14) !== cert.cnpj.slice(0, 8)) return reject('213', 'CNPJ-Base do Emitente difere do CNPJ-Base do Certificado Digital');

    const known = this.notes.get(accessKey);
    if (known) return authorizationReply('204', `Duplicidade de NF-e [nRec:0][nProt:${known.protocol}]`, accessKey);
    const sameNumber = [...this.notes.keys()].find((key) => key.slice(6, 34) === accessKey.slice(6, 34));
    if (sameNumber) return reject('539', `Duplicidade de NF-e, com diferenca na Chave de Acesso [chNFe:${sameNumber}]`);

    const note: FakeNote = { accessKey, xml, protocol: this.protocol(), receivedAt: now(), isCanceled: false, events: [] };
    this.notes.set(accessKey, note);
    return soapReply(
      'NFeAutorizacao4',
      `<retEnviNFe versao="4.00" xmlns="${NFE}"><tpAmb>2</tpAmb><verAplic>TESTE</verAplic><cStat>104</cStat><xMotivo>Lote processado</xMotivo><cUF>35</cUF><dhRecbto>${now()}</dhRecbto>${this.protocolXml(note)}</retEnviNFe>`,
    );
  }

  private protocolXml(note: FakeNote): string {
    const digest = note.xml.match(/<DigestValue>([^<]+)</)?.[1] || '';
    return `<protNFe versao="4.00"><infProt><tpAmb>2</tpAmb><verAplic>TESTE</verAplic><chNFe>${note.accessKey}</chNFe><dhRecbto>${note.receivedAt}</dhRecbto><nProt>${note.protocol}</nProt><digVal>${digest}</digVal><cStat>100</cStat><xMotivo>Autorizado o uso da NF-e</xMotivo></infProt></protNFe>`;
  }

  private consult(accessKey: string): GovResponse {
    const note = this.notes.get(accessKey);
    const [code, message] = !note
      ? ['217', 'Rejeicao: NF-e nao consta na base de dados da SEFAZ']
      : note.isCanceled
        ? ['101', 'Cancelamento de NF-e homologado']
        : ['100', 'Autorizado o uso da NF-e'];
    return soapReply(
      'NFeConsultaProtocolo4',
      `<retConsSitNFe versao="4.00" xmlns="${NFE}"><tpAmb>2</tpAmb><verAplic>TESTE</verAplic><cStat>${code}</cStat><xMotivo>${message}</xMotivo><cUF>35</cUF><dhRecbto>${now()}</dhRecbto><chNFe>${accessKey}</chNFe>${note ? this.protocolXml(note) + note.events.join('') : ''}</retConsSitNFe>`,
    );
  }

  private registerEvent(call: GovCall): GovResponse {
    const type = readXmlTag(call.xml, 'tpEvento');
    const sequence = readXmlTag(call.xml, 'nSeqEvento');
    const event = call.xml.match(/<evento\b.*<\/evento>/s)?.[0] || '';
    const note = this.notes.get(call.accessKey);
    const isRecipientEvent = type.startsWith('2');
    const registered = note?.events.some((e) => e.includes(`<tpEvento>${type}</tpEvento><nSeqEvento>${sequence}<`));

    let code = '135';
    let message = 'Evento registrado e vinculado a NF-e';
    if (!isSignatureValid(event, 'infEvento')) [code, message] = ['297', 'Rejeicao: Assinatura difere do calculado'];
    else if (!note && !isRecipientEvent) [code, message] = ['494', 'Rejeicao: Chave de Acesso inexistente'];
    else if (registered) [code, message] = ['573', 'Rejeicao: Duplicidade de Evento'];
    else if (type === '110111' && readXmlTag(event, 'nProt') !== note?.protocol) {
      [code, message] = ['222', 'Rejeicao: Protocolo de Autorizacao de Uso difere do cadastrado'];
    }

    const isRegistered = code === '135';
    const answer = `<retEvento versao="1.00"><infEvento><tpAmb>2</tpAmb><verAplic>TESTE</verAplic><cOrgao>${readXmlTag(event, 'cOrgao')}</cOrgao><cStat>${code}</cStat><xMotivo>${message}</xMotivo><chNFe>${call.accessKey}</chNFe><tpEvento>${type}</tpEvento><nSeqEvento>${sequence}</nSeqEvento><dhRegEvento>${now()}</dhRegEvento>${isRegistered ? `<nProt>${this.protocol()}</nProt>` : ''}</infEvento></retEvento>`;
    if (note && isRegistered) {
      note.events.push(`<procEventoNFe versao="1.00">${event}${answer}</procEventoNFe>`);
      if (type === '110111') note.isCanceled = true;
    }
    return soapReply(
      'NFeRecepcaoEvento4',
      `<retEnvEvento versao="1.00" xmlns="${NFE}"><idLote>1</idLote><tpAmb>2</tpAmb><verAplic>TESTE</verAplic><cOrgao>35</cOrgao><cStat>128</cStat><xMotivo>Lote de Evento Processado</xMotivo>${answer}</retEnvEvento>`,
    );
  }

  /** Até 50 documentos por consulta, na ordem do NSU: a posição na lista, a partir de 1. */
  private distribute(call: GovCall): GovResponse {
    // `consNSU` pede um documento só; `distNSU`, os 50 seguintes.
    const single = Number(readXmlTag(readXmlBlock(call.xml, 'consNSU'), 'NSU') || 0);
    const last = single ? single - 1 : Number(readXmlTag(call.xml, 'ultNSU') || 0);
    const page = this.inbound.slice(last, last + (single ? 1 : 50));
    const nsu = (value: number) => String(value).padStart(15, '0');
    const [code, message] = page.length ? ['138', 'Documento(s) localizado(s)'] : ['137', 'Nenhum documento localizado'];
    const docs = page.map((d, i) => `<docZip NSU="${nsu(last + i + 1)}" schema="${d.schema}.xsd">${gzip(d.xml)}</docZip>`).join('');
    return soapReply(
      'NFeDistribuicaoDFe',
      `<nfeDistDFeInteresseResult><retDistDFeInt versao="1.01" xmlns="${NFE}"><tpAmb>2</tpAmb><verAplic>TESTE</verAplic><cStat>${code}</cStat><xMotivo>${message}</xMotivo><dhResp>${now()}</dhResp><ultNSU>${nsu(last + page.length)}</ultNSU><maxNSU>${nsu(this.inbound.length)}</maxNSU>${docs ? `<loteDistDFeInt>${docs}</loteDistDFeInt>` : ''}</retDistDFeInt></nfeDistDFeInteresseResult>`,
    );
  }

  private answerServiceNote(call: GovCall): GovResponse {
    const { pathname } = new URL(call.url);
    const errorReply = (status: number, codigo: string, descricao: string) => jsonReply(status, { erros: [{ codigo, descricao }] });
    if (call.service === 'nfse-municipio') {
      if (pathname.endsWith('/convenio')) {
        return jsonReply(200, { parametrosConvenio: { aderenteAmbienteNacional: 1, aderenteEmissorNacional: this.cityAcceptsNational ? 1 : 0 } });
      }
      if (this.issRate === null) return jsonReply(404, { mensagem: 'Alíquota não encontrada' });
      return jsonReply(200, { aliquotas: { 'servico': [{ incidencia: '1', aliq: this.issRate }] } });
    }
    if (call.service === 'nfse-emitir') {
      const id = call.xml.match(/Id="(DPS[0-9A-Z]{42})"/)?.[1] || '';
      if (!isSignatureValid(call.xml, 'infDPS')) return errorReply(400, 'E0714', 'Assinatura da DPS inválida.');
      if (this.serviceNotes.has(id)) return errorReply(400, 'E0014', 'Conjunto de Série, Número, Código do Município Emissor e CNPJ já existe.');
      this.sequence += 1;
      const accessKey = `${id.slice(3, 10)}22${id.slice(11, 25)}${String(this.sequence).padStart(13, '0')}2612${String(this.sequence).padStart(9, '0')}1`.padEnd(50, '0').slice(0, 50);
      const xml = `<?xml version="1.0" encoding="UTF-8"?><NFSe versao="1.02" xmlns="http://www.sped.fazenda.gov.br/nfse"><infNFSe Id="NFS${accessKey}"><xLocEmi>Ribeirão Preto</xLocEmi><nNFSe>${this.sequence}</nNFSe><cStat>100</cStat><dhProc>${now()}</dhProc><valores><vLiq>${readXmlTag(call.xml, 'vServ')}</vLiq></valores>${call.xml.replace(/<\?xml[^>]*\?>/, '')}</infNFSe></NFSe>`;
      this.serviceNotes.set(id, { accessKey, xml, isCanceled: false });
      return jsonReply(201, { tipoAmbiente: 2, idDps: id, chaveAcesso: accessKey, nfseXmlGZipB64: gzip(xml) });
    }
    if (call.service === 'nfse-dps') {
      const found = this.serviceNotes.get(`DPS${pathname.split('/').at(-1)}`);
      return found ? jsonReply(200, { chaveAcesso: found.accessKey }) : errorReply(404, 'E2220', 'DPS não encontrada.');
    }
    const accessKey = pathname.match(/nfse\/([0-9A-Z]{50})/)?.[1];
    const note = [...this.serviceNotes.values()].find((n) => n.accessKey === accessKey);
    if (!note) return errorReply(404, 'E2220', 'NFS-e não encontrada.');
    if (call.service === 'nfse-consulta' && pathname.endsWith('/eventos')) {
      return note.cancellationXml ? jsonReply(200, { eventos: [{ eventoXmlGZipB64: gzip(note.cancellationXml) }] }) : errorReply(404, 'E2220', 'Sem eventos.');
    }
    if (call.service === 'nfse-consulta') return jsonReply(200, { chaveAcesso: note.accessKey, nfseXmlGZipB64: gzip(note.xml) });
    if (!isSignatureValid(call.xml, 'infPedReg')) return errorReply(400, 'E0714', 'Assinatura do evento inválida.');
    if (note.isCanceled) return errorReply(400, 'E0840', 'Evento já registrado para a NFS-e.');
    note.isCanceled = true;
    note.cancellationXml = call.xml;
    return jsonReply(201, { eventoXmlGZipB64: gzip(call.xml) });
  }
}

/** Queda de conexão. `sent` diz se o pedido chegou a sair. */
export const connectionLost = (sent: boolean) =>
  new GovConnectionError(sent ? 'O servidor não respondeu a tempo.' : 'Não foi possível conectar.', sent);
