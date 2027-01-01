/** Confere, ao iniciar, se os segredos do servidor existem e são fortes. Só diz o nome da variável, nunca o valor. */
export interface SecretProblem {
  name: string;
  problem: string;
}

// Uma chave sorteada pode começar com um zero ou com "1234"; com oito zeros seguidos, não.
const PLACEHOLDER_RE = /^(?:changeme|change-me|troque|exemplo|example|teste?|senha|password|secret|segredo|x{8}|0{8}|0?1234567)/i;

export function findSecretProblems(env: Record<string, string | undefined> = process.env): SecretProblem[] {
  const read = (name: string) => (env[name] || '').trim();
  const problems: SecretProblem[] = [];
  const checkStrength = (name: string, minLength: number) => {
    const value = read(name);
    if (!value) return;
    if (value.length < minLength) problems.push({ name, problem: `Tem menos de ${minLength} caracteres. Gere outro com: openssl rand -hex 32` });
    else if (PLACEHOLDER_RE.test(value) || new Set(value).size < 8) problems.push({ name, problem: 'É fácil de adivinhar. Gere outro com: openssl rand -hex 32' });
  };

  if (!read('APP_ENCRYPTION_KEY') && !read('FISCAL_CERT_ENCRYPTION_KEY')) {
    problems.push({ name: 'APP_ENCRYPTION_KEY', problem: 'Não foi definida: o cofre das lojas não abre em produção.' });
  }
  checkStrength('APP_ENCRYPTION_KEY', 32);
  checkStrength('APP_ENCRYPTION_KEY_PREVIOUS', 32);
  checkStrength('FISCAL_CERT_ENCRYPTION_KEY', 32);
  checkStrength('FISCAL_TICK_SECRET', 16);
  if (read('MERCADOPAGO_SAAS_ACCESS_TOKEN') && !read('MERCADOPAGO_WEBHOOK_SECRET')) {
    problems.push({ name: 'MERCADOPAGO_WEBHOOK_SECRET', problem: 'Falta: sem ele, o aviso de pagamento do plano é recusado.' });
  }
  if (read('APP_ENCRYPTION_KEY') && read('APP_ENCRYPTION_KEY') === read('APP_ENCRYPTION_KEY_PREVIOUS')) {
    problems.push({ name: 'APP_ENCRYPTION_KEY_PREVIOUS', problem: 'É igual à chave atual: a troca não aconteceu.' });
  }
  if (read('APP_ENCRYPTION_KEY') && read('APP_ENCRYPTION_KEY') === read('FISCAL_TICK_SECRET')) {
    problems.push({ name: 'FISCAL_TICK_SECRET', problem: 'É igual à chave do cofre. Use um segredo para cada coisa.' });
  }
  return problems;
}
