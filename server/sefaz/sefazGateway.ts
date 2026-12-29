/** Comunicação direta com a SEFAZ do estado e o Ambiente Nacional, com o certificado A1 da loja. */
import {
  getSefazUrl,
  getSvcUrl,
  ibgeToUf,
  NFeCore,
  protocolarEvento,
  protocolarNFe,
  SefazRejectError,
  soapAction,
  soapEnvelope,
  svcDoTipoEmissao,
  UF_SVC,
  UFS_SEM_INUTILIZACAO,
} from '@brasil-fiscal/nfe';
import { getCalendarDateSaoPaulo } from '../../src/lib/fiscalAutomation.ts';
import { normalizeCnpj } from '../../src/lib/fiscalIdentifiers.ts';
import type { FiscalEnvironment } from '../../src/types/domain.ts';
import { FiscalError } from '../fiscalErrors.ts';
import type {
  ContingencyType,
  FiscalEmissionInput,
  FiscalEventResult,
  FiscalGateway,
  FiscalServiceStatus,
  InboundPage,
  ManifestEvent,
  PreparedNote,
  RemoteNote,
} from '../fiscalTypes.ts';
import { assertCertificateBelongsToStore, assertCertificateInForce, toCertificateProvider, type A1Certificate } from './certificate.ts';
import { readDistributedDocuments, type DistributedDocument } from './inboundXml.ts';
import { buildNfe, missingIssuerFields, type FiscalIssuer } from './nfeMapper.ts';
import { buildSignedNote } from './nfeXml.ts';
import { officialText } from './officialText.ts';
import {
  AUTHORIZED_CODES,
  CANCELED_CODES,
  DENIED_CODES,
  EVENT_CODES,
  isServiceUnavailable,
  SefazRejection,
} from './rejections.ts';
import { GovConnectionError, sefazTransport } from './transport.ts';

/** SEFAZ virtual que atende o estado na contingência da NF-e: 6 = SVC-AN, 7 = SVC-RS. */
export function contingencyTypeForUf(uf: string): 6 | 7 {
  return UF_SVC[uf] === 'SVC-RS' ? 7 : 6;
}

/**
 * `@brasil-fiscal/nfe` 2.0.9 aponta o SVC-AN para `sefazvirtual.fazenda.gov.br` (SVAN/MA) em vez de `svc.fazenda.gov.br`.
 * Corrige o host para o endereço oficial do SVC-AN (Portal Nacional da NF-e / NT 2013.007).
 */
export function fixSvcAnUrl(url: string): string {
  return url.replace(/\/\/(www|hom)\.sefazvirtual\.fazenda\.gov\.br\//i, '//$1.svc.fazenda.gov.br/');
}

export function resolveSvcUrl(
  uf: string,
  environment: FiscalEnvironment,
  service: Parameters<typeof getSvcUrl>[2],
  svc?: 'SVC-AN' | 'SVC-RS',
): string {
  const target = svc ?? UF_SVC[uf];
  const url = getSvcUrl(uf, environment, service, target);
  return target === 'SVC-AN' ? fixSvcAnUrl(url) : url;
}

/** Servidores que autorizam as notas do estado, para a loja saber com quem o sistema fala. */
export function authorizationHosts(uf: string, environment: FiscalEnvironment): { nfe: string; nfce: string } {
  const host = (service: 'NFeAutorizacao' | 'NFCeAutorizacao') => new URL(getSefazUrl(uf, environment, service)).host;
  return { nfe: host('NFeAutorizacao'), nfce: host('NFCeAutorizacao') };
}

/** AC, BA e SP desligaram a inutilização em novembro de 2026 (NT 2023.002 v1.02). */
export function hasInutilization(uf: string): boolean {
  return !UFS_SEM_INUTILIZACAO.has(uf);
}

/** 1 hora + 1 minuto de margem contra diferença de relógio com o Ambiente Nacional (evita cStat 656). */
const DIST_COOLDOWN_MS = 61 * 60 * 1000;
/** Páginas de 50 notas por consulta; o que passar disso vem na próxima. */

/** Texto digitado pelo lojista em um evento. A biblioteca o coloca no XML como veio. */
const eventText = (value: string): string =>
  officialText(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const readTag = (xml: string, tag: string) => xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1]?.trim() || '';

/** Cada autorizador usa um prefixo diferente no envelope SOAP (ou nenhum); a biblioteca só conhece três. */
export const normalizeEnvelope = (xml: string) => xml.replace(/<(\/?)(?:[\w.-]+:)?(Envelope|Header|Body)\b/g, '<$1soap:$2');

export interface SefazGatewayConfig {
  issuer: FiscalIssuer;
  environment: FiscalEnvironment;
  certificate: A1Certificate | null;
}

interface Exchange {
  sent: boolean;
  requestXml: string;
  responseXml: string;
}

export class SefazGateway implements FiscalGateway {
  private readonly config: SefazGatewayConfig;

  constructor(config: SefazGatewayConfig) {
    this.config = config;
  }

  private get uf(): string {
    return this.config.issuer.address.uf;
  }

  private get cnpj(): string {
    return normalizeCnpj(this.config.issuer.cnpj);
  }

  private certificate(): A1Certificate {
    const { certificate } = this.config;
    if (!certificate) {
      throw new FiscalError(400, 'FISCAL_CERTIFICATE_MISSING', 'Instale o certificado A1 da loja no Hub Fiscal antes de emitir notas.');
    }
    assertCertificateBelongsToStore(certificate, this.cnpj);
    assertCertificateInForce(certificate);
    return certificate;
  }

  assertReady(): void {
    const missing = missingIssuerFields(this.config.issuer);
    if (missing.length > 0) {
      throw new FiscalError(
        400,
        'FISCAL_ISSUER_INCOMPLETE',
        `Complete o cadastro fiscal da loja no Hub Fiscal. Falta: ${missing.join(', ')}.`,
      );
    }
    this.certificate();
  }

  /** Único ponto que fala com a SEFAZ: traduz falhas de rede, respostas ilegíveis e rejeições. */
  private async call<T>(
    run: (api: NFeCore, exchange: Exchange) => Promise<T>,
    adapt = (xml: string) => xml,
    options?: { isSvcAn?: boolean },
  ): Promise<T> {
    const certificate = this.certificate();
    const transport = sefazTransport(certificate);
    const exchange: Exchange = { sent: false, requestXml: '', responseXml: '' };
    const api = NFeCore.create({
      pfx: Buffer.alloc(0),
      senha: '',
      ambiente: this.config.environment,
      uf: this.uf,
      certificate: toCertificateProvider(certificate),
      transport: {
        send: async (request) => {
          const url = options?.isSvcAn ? fixSvcAnUrl(request.url) : request.url;
          const xml = adapt(request.xml);
          exchange.requestXml = xml;
          const response = await transport.send({ ...request, url, xml });
          exchange.sent = true;
          exchange.responseXml = normalizeEnvelope(response.xml);
          return { ...response, xml: exchange.responseXml };
        },
      },
    });
    try {
      return await run(api, exchange);
    } catch (err) {
      if (err instanceof FiscalError) throw err;
      if (err instanceof SefazRejectError) {
        if (isServiceUnavailable(err.cStat)) throw this.unavailable(err.cStat, err.xMotivo);
        throw new SefazRejection(err.cStat, err.xMotivo);
      }
      // A resposta chegou, mas não dá para ler: o pedido pode ter sido processado.
      if (exchange.sent) {
        throw new GovConnectionError('A SEFAZ respondeu fora do padrão. A situação será conferida antes de repetir o envio.', true);
      }
      throw err;
    }
  }

  private unavailable(code: string, message: string): GovConnectionError {
    const err = new GovConnectionError(`A SEFAZ não processou o pedido: ${message} (código ${code}).`, false);
    err.sefazCode = code;
    err.sefazMessage = message;
    return err;
  }

  async prepare(
    input: FiscalEmissionInput,
    contingency?: { type: ContingencyType; reason: string },
  ): Promise<PreparedNote> {
    this.assertReady();
    const issuedAt = new Date();
    const props = buildNfe(input, {
      issuer: this.config.issuer,
      environment: this.config.environment,
      issuedAt,
      ...(contingency ? { contingency: { ...contingency, since: issuedAt } } : {}),
    });
    const { xml, accessKey } = await buildSignedNote(props, this.certificate());
    return {
      accessKey,
      signedXml: xml,
      issuedAt: issuedAt.toISOString(),
      ...(contingency ? { contingency: contingency.type } : {}),
    };
  }

  private authorizationUrl(accessKey: string): string {
    const uf = ibgeToUf(accessKey.slice(0, 2));
    const svc = svcDoTipoEmissao(accessKey[34]);
    if (svc) return resolveSvcUrl(uf, this.config.environment, 'NFeAutorizacao', svc);
    return getSefazUrl(uf, this.config.environment, accessKey.slice(20, 22) === '65' ? 'NFCeAutorizacao' : 'NFeAutorizacao');
  }

  /** Envia a nota já assinada e gravada. A biblioteca só envia o que ela mesma monta, com outra chave a cada vez. */
  async send(note: PreparedNote): Promise<RemoteNote> {
    const { accessKey, signedXml } = note;
    const certificate = this.certificate();
    const lot = String(Date.now()).slice(-15);
    const { xml: raw } = await sefazTransport(certificate).send({
      url: this.authorizationUrl(accessKey),
      soapAction: soapAction('NFeAutorizacao4', 'nfeAutorizacaoLote'),
      xml: soapEnvelope(
        'NFeAutorizacao4',
        `<enviNFe versao="4.00" xmlns="http://www.portalfiscal.inf.br/nfe"><idLote>${lot}</idLote><indSinc>1</indSinc>${signedXml.replace(/^<\?xml[^>]*\?>\s*/, '')}</enviNFe>`,
      ),
      pfx: Buffer.alloc(0),
      password: '',
    });
    const protocolXml = raw.match(/<protNFe\b.*?<\/protNFe>/s)?.[0] || '';
    const answer = protocolXml || raw;
    const code = readTag(answer, 'cStat');
    const message = readTag(answer, 'xMotivo');
    if (!code) {
      throw new GovConnectionError('A SEFAZ respondeu fora do padrão. A situação será conferida antes de repetir o envio.', true);
    }
    const result = { accessKey, protocol: readTag(protocolXml, 'nProt'), sefazCode: code, sefazMessage: message };
    if (AUTHORIZED_CODES.has(code)) {
      return { ...result, status: 'authorized', xmlContent: protocolarNFe(signedXml, protocolXml) };
    }
    if (code === '103' || code === '105') return { ...result, status: 'processing', xmlContent: '' };
    // Mesma chave já recebida: a primeira resposta se perdeu.
    if (code === '204') {
      const known = await this.query(accessKey, signedXml);
      if (known) return known;
    }
    if (isServiceUnavailable(code)) throw this.unavailable(code, message);
    // Erro interno da SEFAZ: não diz se a nota foi gravada.
    if (code === '999') throw new GovConnectionError(`Falha interna da SEFAZ: ${message}`, true);
    // Uso denegado (110/205/301/302/303): guarda o nfeProc protocolado (Ajuste SINIEF 07/05, Cláusula 10ª).
    const deniedXml = DENIED_CODES.has(code) && protocolXml ? protocolarNFe(signedXml, protocolXml) : '';
    return { ...result, status: 'rejected', xmlContent: deniedXml };
  }

  async query(accessKey: string, signedXml?: string): Promise<RemoteNote | null> {
    const isSvcAn = svcDoTipoEmissao(accessKey[34]) === 'SVC-AN';
    try {
      const found = await this.call((api) => api.consultarProtocolo(accessKey, signedXml), undefined, { isSvcAn });
      const code = found.codigoStatus;
      return {
        status: AUTHORIZED_CODES.has(code) ? 'authorized' : CANCELED_CODES.has(code) ? 'canceled' : 'rejected',
        accessKey,
        protocol: found.protocolo || '',
        sefazCode: code,
        sefazMessage: found.motivo,
        xmlContent: found.xmlProtocolado || (signedXml && found.protNFe ? protocolarNFe(signedXml, found.protNFe) : ''),
      };
    } catch (err) {
      // 217: não consta. 561, 562 e 613: o número existe com outra chave, ou seja, esta não foi aceita.
      if (err instanceof SefazRejection && ['217', '561', '562', '613'].includes(err.sefazCode || '')) return null;
      throw err;
    }
  }

  async serviceStatus(model: '55' | '65'): Promise<FiscalServiceStatus> {
    const status = await this.call((api) => api.statusServico({ uf: this.uf, modelo: model }));
    return { online: status.cStat === '107', code: status.cStat, message: status.xMotivo };
  }

  /**
   * NFC-e sai sem conexão e é transmitida depois. A NF-e vai para a SEFAZ virtual de contingência, mas só quando ela
   * está ativa: quem a ativa é o estado.
   */
  async contingencyFor(model: '55' | '65'): Promise<ContingencyType | null> {
    if (model === '65') return 9;
    const type = contingencyTypeForUf(this.uf);
    const svc = type === 7 ? 'SVC-RS' : 'SVC-AN';
    try {
      const status = await this.call((api) => api.statusServico({ uf: this.uf, modelo: '55', svc }), undefined, {
        isSvcAn: svc === 'SVC-AN',
      });
      return status.cStat === '107' ? type : null;
    } catch {
      return null;
    }
  }

  /** Eventos aceitos fora do prazo ou repetidos chegam como erro na biblioteca, mas valem para a SEFAZ. */
  private async event(
    send: (api: NFeCore) => Promise<{ cStat: string; xMotivo: string; nProt?: string; xmlProtocolado?: string; retEvento?: string }>,
  ): Promise<FiscalEventResult> {
    return this.call(async (api, exchange) => {
      const readAnswer = () => exchange.responseXml.match(/<retEvento\b.*?<\/retEvento>/s)?.[0] || '';
      try {
        const done = await send(api);
        // Na manifestação a biblioteca não devolve o protocolo; ele vem na resposta da SEFAZ.
        const protocol = done.nProt || readTag(readAnswer(), 'nProt');
        return { protocol, sefazCode: done.cStat, message: done.xMotivo, xml: done.xmlProtocolado || done.retEvento || '' };
      } catch (err) {
        if (!(err instanceof SefazRejectError) || !EVENT_CODES.has(err.cStat)) throw err;
        const answer = readAnswer();
        const signedEvent = exchange.requestXml.match(/<evento\b.*?<\/evento>/s)?.[0] || '';
        const xml = signedEvent && answer ? protocolarEvento(signedEvent, answer) : answer;
        return { protocol: readTag(answer, 'nProt'), sefazCode: err.cStat, message: err.xMotivo, xml };
      }
    });
  }

  async cancel(note: { accessKey: string; protocol: string }, reason: string): Promise<FiscalEventResult> {
    try {
      return await this.event((api) =>
        api.cancelar({ chaveAcesso: note.accessKey, cnpj: this.cnpj, protocolo: note.protocol, justificativa: eventText(reason) }),
      );
    } catch (err) {
      // 573: o cancelamento anterior chegou e só a resposta se perdeu.
      if (err instanceof SefazRejection && err.sefazCode === '573') {
        const current = await this.query(note.accessKey);
        if (current?.status === 'canceled') {
          return { protocol: current.protocol || '', sefazCode: current.sefazCode, message: current.sefazMessage, xml: '' };
        }
      }
      throw err;
    }
  }

  correct(accessKey: string, text: string, sequence: number): Promise<FiscalEventResult> {
    return this.event((api) => api.cartaCorrecao({ chaveAcesso: accessKey, cnpj: this.cnpj, correcao: eventText(text), sequencia: sequence }));
  }

  async inutilize(range: {
    model: '55' | '65';
    serie: string;
    startNumber: number;
    endNumber: number;
    reason: string;
  }): Promise<FiscalEventResult> {
    if (!hasInutilization(this.uf)) {
      throw new FiscalError(
        422,
        'FISCAL_INUTILIZATION_ENDED',
        `A SEFAZ de ${this.uf} desligou a inutilização em novembro de 2026. Números não usados não precisam mais ser informados.`,
      );
    }
    const done = await this.call((api) =>
      api.inutilizar({
        cnpj: this.cnpj,
        uf: this.uf,
        ano: Number(getCalendarDateSaoPaulo().slice(0, 4)),
        serie: Number(range.serie),
        numeroInicial: range.startNumber,
        numeroFinal: range.endNumber,
        justificativa: eventText(range.reason),
        modelo: range.model,
      }),
    );
    return { protocol: done.nProt || '', sefazCode: done.cStat, message: done.xMotivo, xml: done.xmlProtocolado || '' };
  }

  searchInbound(lastNsu: string): Promise<InboundPage> {
    return this.readInbound(lastNsu || '0');
  }

  fetchInbound(nsu: string): Promise<InboundPage> {
    // A biblioteca só pergunta "o que veio depois de"; o serviço também aceita "qual é este".
    return this.readInbound(nsu, (xml) => xml.replace(/<distNSU><ultNSU>(\d+)<\/ultNSU><\/distNSU>/, '<consNSU><NSU>$1</NSU></consNSU>'));
  }

  private async readInbound(nsu: string, adapt?: (xml: string) => string): Promise<InboundPage> {
    let blockedNsu = '';
    const answer = await this.call(async (api, exchange) => {
      try {
        return await api.distribuicaoPorNSU(this.cnpj, nsu);
      } catch (err) {
        if (!(err instanceof SefazRejectError) || err.cStat !== '656') throw err;
        // Excesso de consultas: a posição continua a da loja, e a resposta diz até onde este CNPJ já foi consultado.
        blockedNsu = readTag(exchange.responseXml, 'ultNSU') || '0';
        return { cStat: '656', xMotivo: err.xMotivo, ultNSU: nsu, maxNSU: nsu, documentos: [] };
      }
    }, adapt);
    const hasMore = answer.cStat === '138' && BigInt(answer.ultNSU) < BigInt(answer.maxNSU);
    return {
      lastNsu: answer.ultNSU,
      maxNsu: answer.maxNSU,
      ...readDistributedDocuments([...answer.documentos], this.cnpj),
      hasMore,
      nextAllowedAtMs: hasMore ? 0 : Date.now() + DIST_COOLDOWN_MS,
      blockedNsu,
    };
  }

  manifest(accessKey: string, event: ManifestEvent, justification?: string): Promise<FiscalEventResult> {
    const input = { chaveAcesso: accessKey, cnpj: this.cnpj };
    // No desconhecimento a justificativa é opcional para a SEFAZ, mas a biblioteca a exige.
    const reason = eventText(justification || 'Operação não reconhecida pelo destinatário');
    return this.event((api) => {
      if (event === 'ciencia') return api.manifestar.ciencia(input);
      if (event === 'confirmacao') return api.manifestar.confirmar(input);
      if (event === 'desconhecimento') return api.manifestar.desconhecer({ ...input, justificativa: reason });
      return api.manifestar.naoRealizada({ ...input, justificativa: reason });
    }).catch((err: unknown) => {
      // Repetir a mesma manifestação não muda nada: já está registrada.
      if (err instanceof SefazRejection && err.sefazCode === '573') {
        return { protocol: '', sefazCode: '573', message: err.sefazMessage || '', xml: '' };
      }
      throw err;
    });
  }
}

