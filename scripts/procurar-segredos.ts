/**
 * Procura chave, senha e certificado nos arquivos do projeto. Só diz o arquivo, a linha e o tipo: nunca mostra o valor.
 *
 * Uso: npm run seguranca:segredos
 * O teste SEG-11 roda a mesma busca em todo pull request.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const PATTERNS: Array<[kind: string, pattern: RegExp]> = [
  ['chave privada', /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----\s*(?:\\n)?\s*[A-Za-z0-9+/=]{40}/],
  ['conta de serviço do Google', /"private_key_id"\s*:\s*"[0-9a-f]{40}"/],
  ['credencial do Mercado Pago', /\b(?:APP_USR|TEST)-\d{10,}-\d{6}-[0-9a-f]{32}/],
  ['chave do GitHub', /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,})/],
  ['chave da AWS', /\bAKIA[0-9A-Z]{16}\b/],
  ['chave secreta de pagamento', /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}/],
  ['chave da OpenAI ou da Anthropic', /\bsk-(?:ant-|proj-)[A-Za-z0-9_-]{30,}/],
  ['chave do Slack', /\bxox[abprs]-[A-Za-z0-9-]{20,}/],
  ['chave do Google', /\bAIza[0-9A-Za-z_-]{35}/],
];

/** A chave web do Firebase vai para o navegador de todo mundo; quem protege os dados são as regras do banco. */
const PUBLIC_GOOGLE_KEY_FILES = ['firebase-applet-config.json'];
/** Certificado e arquivo de senhas não entram no Git nem vazios. */
const FORBIDDEN_FILE = /(?:^|\/)(?:\.env(?!\.example$)[^/]*|[^/]+\.(?:pfx|p12|pem|key|jks)|[^/]*service-?account[^/]*\.json)$/i;

export interface FoundSecret {
  file: string;
  line: number;
  kind: string;
}

export function findSecrets(file: string, text: string): FoundSecret[] {
  const found: FoundSecret[] = [];
  if (FORBIDDEN_FILE.test(file)) found.push({ file, line: 0, kind: 'arquivo de certificado ou senha' });
  for (const [kind, pattern] of PATTERNS) {
    if (kind === 'chave do Google' && PUBLIC_GOOGLE_KEY_FILES.includes(file)) continue;
    const match = pattern.exec(text);
    if (match) found.push({ file, line: text.slice(0, match.index).split('\n').length, kind });
  }
  return found;
}

export function findSecretsInProject(): FoundSecret[] {
  const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  return files.flatMap((file) => {
    try {
      return findSecrets(file, readFileSync(file, 'latin1'));
    } catch {
      // Apagado da pasta e ainda não do Git.
      return [];
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const found = findSecretsInProject();
  for (const { file, line, kind } of found) console.error(`${file}:${line}: ${kind}`);
  console.log(found.length === 0 ? 'Nenhuma chave, senha ou certificado nos arquivos.' : 'Tire o valor do arquivo e troque a chave: ela já vazou.');
  if (found.length > 0) process.exitCode = 1;
}
