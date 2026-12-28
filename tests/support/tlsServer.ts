/** Servidor HTTPS e proxy locais, para testar a conexão com o governo sem sair da máquina. */
import { constants } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import type { TLSSocket } from 'node:tls';
import forge from 'node-forge';

export interface TlsServer {
  url: string;
  /** Pedidos que chegaram inteiros, com o titular do certificado apresentado pelo cliente. */
  received: { method: string; body: string; clientName: string }[];
  close(): Promise<void>;
}

const listen = (server: net.Server) =>
  new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));

/** Autoridade certificadora de mentira e um certificado de servidor emitido por ela. */
export function createServerIdentity(host = 'localhost', validUntil = new Date('2040-01-01')) {
  const make = (name: string, issuer?: { cert: forge.pki.Certificate; key: forge.pki.rsa.PrivateKey }) => {
    const keys = forge.pki.rsa.generateKeyPair({ bits: 2048 });
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = issuer ? '02' : '01';
    cert.validity.notBefore = new Date('2025-01-01');
    cert.validity.notAfter = validUntil;
    cert.setSubject([{ name: 'commonName', value: name }]);
    cert.setIssuer(issuer ? issuer.cert.subject.attributes : cert.subject.attributes);
    cert.setExtensions(
      issuer
        ? [{ name: 'subjectAltName', altNames: [{ type: 2, value: name }] }]
        : [{ name: 'basicConstraints', cA: true }, { name: 'keyUsage', keyCertSign: true }],
    );
    cert.sign(issuer?.key || keys.privateKey, forge.md.sha256.create());
    return { cert, key: keys.privateKey };
  };
  const authority = make('Autoridade de teste');
  const server = make(host, authority);
  return {
    ca: forge.pki.certificateToPem(authority.cert),
    cert: forge.pki.certificateToPem(server.cert),
    key: forge.pki.privateKeyToPem(server.key),
  };
}

export async function startTlsServer(
  identity: { cert: string; key: string },
  reply: ((req: http.IncomingMessage, res: http.ServerResponse) => void) | null,
  options: { asksCertificateLater?: boolean } = {},
): Promise<TlsServer> {
  const received: TlsServer['received'] = [];
  const server = https.createServer(
    {
      ...identity,
      requestCert: !options.asksCertificateLater,
      rejectUnauthorized: false,
      maxVersion: 'TLSv1.2',
      // Sem isto, a renegociação reaproveita a sessão e o certificado não é pedido.
      secureOptions: constants.SSL_OP_NO_TICKET | constants.SSL_OP_NO_SESSION_RESUMPTION_ON_RENEGOTIATION,
    },
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', async () => {
        if (options.asksCertificateLater) {
          await new Promise((resolve) => (req.socket as TLSSocket).renegotiate({ requestCert: true, rejectUnauthorized: false }, resolve));
        }
        const holder = (req.socket as TLSSocket).getPeerCertificate()?.subject?.CN;
        received.push({ method: req.method || '', body: Buffer.concat(chunks).toString('utf8'), clientName: String(holder || '') });
        // Sem resposta definida, o servidor recebe e fica calado.
        reply?.(req, res);
      });
    },
  );
  const port = await listen(server);
  return {
    url: `https://localhost:${port}/servico`,
    received,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Servidor que encerra a conexão com um alerta TLS, como fazem os da SEFAZ quando não aceitam o certificado do cliente. */
export async function startAlertServer(alertCode: number) {
  const server = net.createServer((socket) => {
    socket.on('error', () => socket.destroy());
    // Registro TLS 1.2 do tipo alerta (21), 2 bytes: fatal (2) e o código.
    socket.once('data', () => socket.end(Buffer.from([21, 3, 3, 0, 2, 2, alertCode])));
  });
  const port = await listen(server);
  return { url: `https://localhost:${port}/servico`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** Proxy de saída como o de uma hospedagem: só repassa o túnel, sem ver o conteúdo. */
export async function startProxy(options: { isBlocked?: boolean; isSilent?: boolean } = {}) {
  const tunnels: string[] = [];
  const sockets = new Set<net.Socket>();
  const proxy = http.createServer();
  proxy.on('connect', (req, client: net.Socket) => {
    tunnels.push(req.url || '');
    if (options.isBlocked) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    if (options.isSilent) {
      sockets.add(client);
      client.on('error', () => client.destroy());
      return;
    }
    const [host, port] = String(req.url).split(':');
    const upstream = net.connect(Number(port), host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(client);
      client.pipe(upstream);
    });
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
    }
  });
  const port = await listen(proxy);
  return {
    url: `http://127.0.0.1:${port}`,
    tunnels,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        proxy.closeAllConnections();
        proxy.close(() => resolve());
      }),
  };
}
