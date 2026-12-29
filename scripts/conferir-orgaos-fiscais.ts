/**
 * Confere, deste computador, a conexão com os órgãos fiscais de cada estado. Não emite nem envia nota.
 *
 * Uso:
 *   npm run fiscal:conexao                    ambiente de testes (homologação)
 *   npm run fiscal:conexao -- --producao      ambiente de produção
 *   npm run fiscal:conexao -- --listar        só mostra os endereços, sem conectar
 *
 * Com o certificado A1 da empresa, também pergunta a cada SEFAZ se o serviço está no ar:
 *   FISCAL_TESTE_PFX=/caminho/certificado.pfx FISCAL_TESTE_SENHA=... npm run fiscal:conexao
 */
import { readFileSync } from 'node:fs';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TLSSocket } from 'node:tls';
import { getAnUrl, getSefazUrl, NFeCore } from '@brasil-fiscal/nfe';
import { getAdnBaseUrl, getAdnServicoUrl } from '@brasil-fiscal/nfse';
import { UF_NAMES } from '../src/lib/ufFiscalRules.ts';
import { readA1Certificate, toCertificateProvider } from '../server/sefaz/certificate.ts';
import { resolveSvcUrl } from '../server/sefaz/sefazGateway.ts';
import { sefazTransport, trustedCas, UNTRUSTED_SERVER } from '../server/sefaz/transport.ts';

const TIMEOUT_MS = 15_000;
const PARALLEL = 6;
const environment = process.argv.includes('--producao') ? 'producao' : 'homologacao';

/** Endereço → o que passa por ele. */
function listHosts(): Map<string, Set<string>> {
  const hosts = new Map<string, Set<string>>();
  const add = (url: string, use: string) => {
    const { host } = new URL(url);
    hosts.set(host, (hosts.get(host) || new Set()).add(use));
  };
  for (const uf of Object.keys(UF_NAMES)) {
    add(getSefazUrl(uf, environment, 'NFeAutorizacao'), `NF-e ${uf}`);
    add(getSefazUrl(uf, environment, 'NFCeAutorizacao'), `NFC-e ${uf}`);
    add(resolveSvcUrl(uf, environment, 'NFeAutorizacao'), `Contingência ${uf}`);
  }
  add(getAnUrl(environment, 'NFeDistribuicaoDFe'), 'Notas recebidas');
  add(getAnUrl(environment, 'RecepcaoEvento'), 'Manifestação');
  add(getAdnBaseUrl(environment), 'NFS-e');
  add(getAdnServicoUrl(environment, 'parametrizacao'), 'Regras de ISS por município');
  return hosts;
}

type Outcome = 'needs-certificate' | 'closed' | 'answered' | 'blocked' | 'untrusted' | 'silent';

/** Confere a identidade do servidor e se ele atende. Sem o certificado da empresa, é até onde dá para ir. */
function probeOnce(host: string): Promise<{ outcome: Outcome; detail: string }> {
  return new Promise((resolve) => {
    const agent = new https.Agent({ ca: trustedCas(), maxVersion: 'TLSv1.2', proxyEnv: process.env } as https.AgentOptions);
    let isTrusted = false;
    const done = (outcome: Outcome, detail: string) => {
      agent.destroy();
      resolve({ outcome, detail });
    };
    const req = https.get({ host, path: '/', agent, timeout: TIMEOUT_MS }, (res) => {
      res.resume();
      done('answered', `respondeu (HTTP ${res.statusCode}), identidade confirmada`);
      req.destroy();
    });
    req.on('socket', (socket) => {
      // Atrás de proxy, o socket já chega com o TLS pronto.
      if ((socket as TLSSocket).authorized) isTrusted = true;
      else socket.once('secureConnect', () => (isTrusted = true));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('tempo esgotado'), { code: 'tempo esgotado' })));
    req.on('error', (err: NodeJS.ErrnoException) => {
      const code = err.code || '';
      if (code === 'ERR_PROXY_TUNNEL') done('blocked', 'NÃO TESTADO: a rede deste computador bloqueia o endereço');
      else if (UNTRUSTED_SERVER.test(code)) done('untrusted', `ATENÇÃO: identidade do servidor não confirmada (${code})`);
      // Alerta TLS de certificado. Pode chegar antes de o Node conferir quem é o servidor.
      else if (/alert/i.test(err.message)) {
        done('needs-certificate', `exige o certificado da empresa; identidade ${isTrusted ? 'confirmada' : 'ainda não conferida'}`);
      } else if (isTrusted && /^(ECONNRESET|EPIPE)$/.test(code)) {
        done('closed', 'identidade confirmada; fechou a conexão sem responder, o comum quando falta o certificado da empresa');
      } else done('silent', `SEM RESPOSTA (${code || err.message})${isTrusted ? '; identidade confirmada' : ''}`);
    });
  });
}

/** Alguns órgãos derrubam uma conexão ou outra e atendem em seguida. */
async function probe(host: string): Promise<string> {
  let result = await probeOnce(host);
  for (let retry = 1; retry <= 2 && result.outcome === 'silent'; retry += 1) {
    await sleep(2_000);
    result = await probeOnce(host);
  }
  return result.detail;
}

async function askService(uf: string, model: '55' | '65', pfx: Buffer, password: string): Promise<string> {
  const certificate = readA1Certificate(pfx, password);
  const api = NFeCore.create({
    pfx: Buffer.alloc(0),
    senha: '',
    ambiente: environment,
    uf,
    certificate: toCertificateProvider(certificate),
    transport: sefazTransport(certificate),
  });
  try {
    const status = await api.statusServico({ uf, modelo: model });
    return `${status.cStat} ${status.xMotivo}`;
  } catch (err) {
    return `FALHOU: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function inParallel<T>(items: T[], run: (item: T) => Promise<string[]>): Promise<string[][]> {
  const rows: string[][] = [];
  const queue = items.map((item, index) => ({ item, index }));
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) rows[next.index] = await run(next.item);
    }),
  );
  return rows;
}

function printTable(header: string[], rows: string[][]) {
  console.log(`\n| ${header.join(' | ')} |\n|${header.map(() => '---').join('|')}|`);
  for (const row of rows) console.log(`| ${row.join(' | ')} |`);
}

const hosts = [...listHosts()].sort(([a], [b]) => a.localeCompare(b));
const useOf = (uses: Set<string>) => [...uses].join(', ');
if (process.argv.includes('--listar')) {
  printTable(['Endereço', 'Serve para'], hosts.map(([host, uses]) => [host, useOf(uses)]));
} else {
  console.log(`Ambiente: ${environment}. Conferido em ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })} (Brasília).`);
  printTable(['Endereço', 'Serve para', 'Resultado'], await inParallel(hosts, async ([host, uses]) => [host, useOf(uses), await probe(host)]));

  const file = process.env.FISCAL_TESTE_PFX;
  if (file) {
    const pfx = readFileSync(file);
    const password = process.env.FISCAL_TESTE_SENHA || '';
    const services = Object.keys(UF_NAMES).flatMap((uf) => (['55', '65'] as const).map((model) => ({ uf, model })));
    printTable(
      ['Estado', 'Modelo', 'Resposta da SEFAZ'],
      await inParallel(services, async ({ uf, model }) => [uf, model, await askService(uf, model, pfx, password)]),
    );
  } else {
    console.log('\nSem o certificado A1 a SEFAZ não diz se o serviço está no ar. Informe FISCAL_TESTE_PFX e FISCAL_TESTE_SENHA para perguntar.');
  }
}
