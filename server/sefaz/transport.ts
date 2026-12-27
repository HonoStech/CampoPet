/**
 * Conexão com os serviços do governo (SEFAZ, Ambiente Nacional e NFS-e): HTTPS com o certificado A1 da loja
 * e conferência obrigatória do certificado do servidor.
 */
import https from 'node:https';
import tls from 'node:tls';
import type { SefazTransport } from '@brasil-fiscal/core';
import type { NFSeTransport } from '@brasil-fiscal/nfse';
import { FiscalError } from '../fiscalErrors.ts';
import type { A1Certificate } from './certificate.ts';
import { GOV_SERVER_CAS } from './govServerCas.ts';

export interface GovRequest {
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface GovResponse {
  statusCode: number;
  body: Buffer;
}

export type GovConnection = (request: GovRequest, cert: A1Certificate) => Promise<GovResponse>;

/** Falha de comunicação. `sent` diz se o pedido pode ter chegado: aí o resultado precisa ser consultado antes de repetir. */
export class GovConnectionError extends FiscalError {
  readonly sent: boolean;

  constructor(message: string, sent: boolean, code = sent ? 'FISCAL_SEFAZ_NO_REPLY' : 'FISCAL_SEFAZ_UNAVAILABLE') {
    super(503, code, message, { recoverable: true });
    this.sent = sent;
  }
}

const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

function timeoutMs(): number {
  const configured = Number(process.env.FISCAL_HTTP_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 30_000;
}

export function trustedCas(): string[] {
  // As raízes públicas entram sempre: com `--use-openssl-ca`, a lista padrão do Node vem sem elas.
  const base = typeof tls.getCACertificates === 'function' ? tls.getCACertificates('default') : [];
  return [...new Set([...tls.rootCertificates, ...base, ...GOV_SERVER_CAS])];
}

/** Códigos do Node para certificado de servidor que não passou na conferência (assinatura, cadeia, nome ou validade). */
export const UNTRUSTED_SERVER =
  /^(CERT_|ERR_TLS_CERT_|UNABLE_TO_(GET_ISSUER|VERIFY|DECRYPT_CERT|DECODE_ISSUER)|SELF_SIGNED_|DEPTH_ZERO_|INVALID_CA|INVALID_PURPOSE|PATH_LENGTH_|HOSTNAME_MISMATCH)/;

function toConnectionError(err: NodeJS.ErrnoException, host: string, sent: boolean): FiscalError {
  if (UNTRUSTED_SERVER.test(err.code || '')) {
    return new GovConnectionError(
      `Não foi possível confirmar a identidade do servidor ${host}. Por segurança, nada foi enviado.`,
      false,
      'FISCAL_SEFAZ_UNTRUSTED',
    );
  }
  // O servidor recusa o certificado do cliente encerrando a conexão com um alerta TLS (40 a 49).
  if (/alert (bad certificate|certificate|handshake failure|unknown ca|access denied|unsupported certificate)/i.test(err.message)) {
    return new FiscalError(
      502,
      'FISCAL_CERTIFICATE_REFUSED',
      `O servidor ${host} recusou o certificado A1 da loja. Confira se ele é um e-CNPJ da ICP-Brasil dentro da validade.`,
    );
  }
  return new GovConnectionError(
    sent
      ? `${host} não respondeu a tempo. O envio pode ter sido recebido e será conferido antes de repetir.`
      : `Não foi possível conectar em ${host}. Nada foi enviado.`,
    sent,
  );
}

export function openGovConnection(options: { ca?: string[] } = {}): GovConnection {
  const ca = options.ca || trustedCas();
  return (request, cert) =>
    new Promise((resolve, reject) => {
      const url = new URL(request.url);
      if (url.protocol !== 'https:') {
        reject(new FiscalError(500, 'FISCAL_SEFAZ_URL_INVALID', 'O endereço do serviço fiscal precisa ser https.'));
        return;
      }
      let sent = false;
      const body = request.body === undefined ? undefined : Buffer.from(request.body, 'utf8');
      const agent = new https.Agent({
        key: cert.privateKeyPem,
        cert: [cert.certPem, ...cert.chainPem].join('\n'),
        ca,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        // Servidores estaduais ainda pedem o certificado renegociando a conexão, o que o TLS 1.3 não permite.
        maxVersion: 'TLSv1.2',
        proxyEnv: process.env,
      } as https.AgentOptions);
      const finish = (settle: () => void) => {
        clearTimeout(deadline);
        agent.destroy();
        settle();
      };
      const fail = (err: NodeJS.ErrnoException) => finish(() => reject(toConnectionError(err, url.hostname, sent)));
      const limitMs = timeoutMs();

      const req = https.request(
        url,
        {
          method: request.method,
          agent,
          // Vale para o túnel do proxy, que o Node só encerra por este prazo.
          timeout: limitMs,
          headers: { ...request.headers, ...(body ? { 'Content-Length': String(body.length) } : {}) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) res.destroy(new Error('resposta grande demais'));
            else chunks.push(chunk);
          });
          res.on('end', () => finish(() => resolve({ statusCode: res.statusCode || 0, body: Buffer.concat(chunks) })));
          res.on('error', fail);
        },
      );
      // Enquanto o proxy não abre o túnel, encerrar o pedido não avisa ninguém: a resposta sai daqui.
      const deadline = setTimeout(() => {
        fail(new Error('tempo esgotado'));
        req.destroy();
      }, limitMs);
      req.on('error', fail);
      req.on('socket', (socket) => {
        // Só depois do TLS concluído o pedido começa a sair. Atrás de proxy, o socket já chega com o TLS pronto.
        const markSent = () => {
          sent = request.method === 'POST';
        };
        if ((socket as tls.TLSSocket & { secureConnecting?: boolean }).secureConnecting === false) markSent();
        else socket.once('secureConnect', markSent);
      });
      req.end(body);
    });
}

let connection: GovConnection | null = null;

/** Troca a conexão real por uma simulada. Usado só nos testes. */
export function overrideGovConnection(next: GovConnection | null): void {
  connection = next;
}

export function govConnection(): GovConnection {
  connection ??= openGovConnection();
  return connection;
}

function assertHttpOk(res: GovResponse, host: string, sent: boolean): void {
  if (res.statusCode === 403 || res.statusCode === 401) {
    throw new FiscalError(
      502,
      'FISCAL_CERTIFICATE_REFUSED',
      `O servidor ${host} não aceitou o certificado A1 da loja (HTTP ${res.statusCode}).`,
    );
  }
  if (res.statusCode >= 500 || res.statusCode === 429 || res.statusCode === 408) {
    throw new GovConnectionError(`${host} está fora do ar no momento (HTTP ${res.statusCode}).`, sent);
  }
}

export function sefazTransport(cert: A1Certificate): SefazTransport {
  return {
    async send({ url, soapAction, xml }) {
      const res = await govConnection()(
        {
          method: 'POST',
          url,
          headers: { 'Content-Type': `application/soap+xml; charset=utf-8; action="${soapAction}"` },
          body: xml,
        },
        cert,
      );
      const text = res.body.toString('utf8');
      // Erro SOAP também chega como HTTP 500; se há resposta da SEFAZ no corpo, é ela que vale.
      if (!/<cStat>/.test(text)) assertHttpOk(res, new URL(url).hostname, true);
      return { xml: text, statusCode: res.statusCode };
    },
  };
}

export function nfseTransport(cert: A1Certificate): NFSeTransport {
  const call = async (method: 'GET' | 'POST', url: string, body?: unknown) => {
    const res = await govConnection()(
      {
        method,
        url,
        headers: {
          Accept: 'application/json, application/pdf',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      cert,
    );
    assertHttpOk(res, new URL(url).hostname, method === 'POST');
    return res;
  };
  return {
    postJson: async (url, body) => {
      const res = await call('POST', url, body);
      return { statusCode: res.statusCode, body: res.body.toString('utf8') };
    },
    get: async (url) => {
      const res = await call('GET', url);
      return { statusCode: res.statusCode, body: res.body.toString('utf8') };
    },
    getBinary: (url) => call('GET', url),
  };
}
