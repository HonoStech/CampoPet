/** Leitura do certificado A1 (.pfx) dentro do processo: a senha nunca vai para arquivo nem linha de comando. */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import forge from 'node-forge';
import type { CertificateData, CertificateProvider } from '@brasil-fiscal/core';
import { isValidCnpj, normalizeCnpj } from '../../src/lib/fiscalIdentifiers.ts';
import { FiscalError } from '../fiscalErrors.ts';

export interface A1Certificate {
  privateKeyPem: string;
  certPem: string;
  /** Certificados intermediários que vieram no arquivo; a SEFAZ precisa deles para montar a cadeia. */
  chainPem: string[];
  holderName: string;
  cnpj: string;
  issuerName: string;
  validFrom: Date;
  validUntil: Date;
  thumbprint: string;
}

const OID_ICP_CNPJ = '2.16.76.1.3.3';

function commonName(attributes: forge.pki.CertificateField[]): string {
  return String(attributes.find((a) => a.shortName === 'CN')?.value || '');
}

function firstPrimitiveText(node: unknown): string {
  const value = (node as { value?: unknown })?.value;
  if (typeof value === 'string') return value;
  return Array.isArray(value) ? value.map(firstPrimitiveText).find(Boolean) || '' : '';
}

/** O CNPJ fica no campo da ICP-Brasil do certificado; o nome ("EMPRESA:00000000000000") é a reserva. */
function readHolderCnpj(cert: forge.pki.Certificate, holder: string): string {
  const alt = cert.getExtension('subjectAltName') as { altNames?: Array<{ type: number; value: unknown }> } | null;
  for (const name of alt?.altNames || []) {
    if (name.type !== 0 || !Array.isArray(name.value)) continue;
    const [oid, content] = name.value as forge.asn1.Asn1[];
    if (typeof oid?.value !== 'string' || forge.asn1.derToOid(oid.value) !== OID_ICP_CNPJ) continue;
    const cnpj = normalizeCnpj(firstPrimitiveText(content));
    if (isValidCnpj(cnpj)) return cnpj;
  }
  const fromName = normalizeCnpj(holder.split(':').pop());
  return isValidCnpj(fromName) ? fromName : '';
}

/** Ordena a cadeia intermediária folha → raiz e omite CAs raiz autoassinadas (RFC 5246 §7.4.2). */
function orderIntermediateChain(own: forge.pki.Certificate, certs: forge.pki.Certificate[]): string[] {
  const isSelfSigned = (c: forge.pki.Certificate) => c.subject.hash === c.issuer.hash;
  const pool = certs.filter((c) => c !== own && !isSelfSigned(c));
  const ordered: forge.pki.Certificate[] = [];
  let current = own;
  while (pool.length > 0) {
    const idx = pool.findIndex((c) => c.subject.hash === current.issuer.hash);
    if (idx === -1) break;
    const [next] = pool.splice(idx, 1);
    ordered.push(next);
    current = next;
  }
  // Intermediárias restantes (caso algum PFX traga cross-certificado) vão depois das encadeadas.
  for (const leftover of pool) ordered.push(leftover);
  return ordered.map((c) => forge.pki.certificateToPem(c));
}

/**
 * Fallback seguro para `.pfx` gerados no OpenSSL 3 (PBES2) com senha acentuada/UTF-8 ou cifra fora do `node-forge`.
 * O arquivo vai por stdin e a senha por variável de ambiente dedicada (nunca em arquivo nem linha de comando).
 */
function parsePfxWithOpenssl(pfx: Buffer, password: string): { key: forge.pki.rsa.PrivateKey; certs: forge.pki.Certificate[] } {
  const run = (extraArgs: string[]) =>
    execFileSync('openssl', ['pkcs12', '-nodes', '-passin', 'env:CAMPOPET_PFX_PASS', ...extraArgs], {
      input: pfx,
      env: { PATH: process.env.PATH || '/usr/bin:/bin', CAMPOPET_PFX_PASS: password },
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 4 * 1024 * 1024,
    }).toString('utf8');

  let pem = '';
  try {
    pem = run([]);
  } catch (err) {
    const stderr = String((err as { stderr?: Buffer | string })?.stderr || '');
    if (/unsupported|legacy|RC2|0308010C/i.test(stderr)) {
      pem = run(['-legacy']);
    } else {
      throw new Error(stderr || (err instanceof Error ? err.message : 'Falha ao abrir PKCS#12 no OpenSSL.'));
    }
  }
  const keyPem = pem.match(/-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA )?PRIVATE KEY-----/)?.[0];
  const certPems = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
  if (!keyPem || certPems.length === 0) {
    throw new Error('PKCS#12 sem chave privada ou certificado.');
  }
  return {
    key: forge.pki.privateKeyFromPem(keyPem) as forge.pki.rsa.PrivateKey,
    certs: certPems.map((block) => forge.pki.certificateFromPem(block)),
  };
}

export function readA1Certificate(pfx: Buffer, password: string): A1Certificate {
  let key: forge.pki.rsa.PrivateKey | undefined;
  let certs: forge.pki.Certificate[] = [];

  try {
    const bags = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(pfx.toString('binary')), false, password);
    const all = (type: string) => bags.getBags({ bagType: type })[type] || [];
    key = [...all(forge.pki.oids.pkcs8ShroudedKeyBag), ...all(forge.pki.oids.keyBag)].find((b) => b.key)
      ?.key as forge.pki.rsa.PrivateKey | undefined;
    certs = all(forge.pki.oids.certBag).flatMap((b) => (b.cert ? [b.cert] : []));
  } catch (forgeErr) {
    const forgeMessage = forgeErr instanceof Error ? forgeErr.message : '';
    // Com senha acentuada, a biblioteca erra a chave do formato novo e pode "decifrar" lixo: o erro dela varia de
    // arquivo para arquivo. Só a senha recusada pela conferência do arquivo é resposta certa.
    const canTryOpenssl = !/mac could not be verified/i.test(forgeMessage);
    let finalMessage = forgeMessage;
    if (canTryOpenssl) {
      try {
        const parsed = parsePfxWithOpenssl(pfx, password);
        key = parsed.key;
        certs = parsed.certs;
      } catch (opensslErr) {
        finalMessage = opensslErr instanceof Error ? opensslErr.message : forgeMessage;
      }
    }
    if (!key) {
      const wrongPassword = /password|mac could not be verified|mac verify failure|failed to decrypt/i.test(finalMessage);
      throw new FiscalError(
        400,
        wrongPassword ? 'FISCAL_CERTIFICATE_PASSWORD' : 'FISCAL_CERTIFICATE_INVALID',
        wrongPassword
          ? 'A senha do certificado A1 não confere.'
          : 'O arquivo não é um certificado A1 válido. Envie o .pfx ou .p12 recebido da certificadora.',
      );
    }
  }

  const own = key
    ? certs.find((c) => (c.publicKey as forge.pki.rsa.PublicKey).n?.equals(key.n))
    : undefined;
  if (!key || !own) {
    throw new FiscalError(
      400,
      'FISCAL_CERTIFICATE_INVALID',
      'O arquivo não traz a chave privada do certificado. Exporte o A1 com a chave privada e envie de novo.',
    );
  }

  const certPem = forge.pki.certificateToPem(own);
  const holder = commonName(own.subject.attributes);
  return {
    privateKeyPem: forge.pki.privateKeyToPem(key),
    certPem,
    chainPem: orderIntermediateChain(own, certs),
    holderName: holder.split(':')[0],
    cnpj: readHolderCnpj(own, holder),
    issuerName: commonName(own.issuer.attributes),
    validFrom: own.validity.notBefore,
    validUntil: own.validity.notAfter,
    thumbprint: new crypto.X509Certificate(certPem).fingerprint.replace(/:/g, ''),
  };
}

/** Matriz e filiais compartilham o certificado: o que precisa bater é a raiz do CNPJ. */
export function assertCertificateBelongsToStore(cert: A1Certificate, storeCnpj: string): void {
  const store = normalizeCnpj(storeCnpj);
  if (!cert.cnpj) {
    throw new FiscalError(
      400,
      'FISCAL_CERTIFICATE_NOT_ECNPJ',
      'Este certificado não é de empresa. Para emitir notas é preciso um e-CNPJ A1 da ICP-Brasil.',
    );
  }
  if (cert.cnpj.slice(0, 8) !== store.slice(0, 8)) {
    throw new FiscalError(
      400,
      'FISCAL_CERTIFICATE_CNPJ_MISMATCH',
      'O CNPJ do certificado é de outra empresa. Use o certificado A1 do CNPJ desta loja.',
    );
  }
}

export function assertCertificateInForce(cert: A1Certificate, now: Date = new Date()): void {
  if (cert.validUntil <= now) {
    throw new FiscalError(
      400,
      'FISCAL_CERTIFICATE_EXPIRED',
      `O certificado A1 venceu em ${cert.validUntil.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })}. Instale o certificado renovado.`,
    );
  }
  if (cert.validFrom > now) {
    throw new FiscalError(400, 'FISCAL_CERTIFICATE_NOT_YET_VALID', 'O certificado A1 ainda não começou a valer.');
  }
}

/** Entrega o certificado já aberto à biblioteca fiscal; o leitor dela chamaria o openssl com a senha à vista. */
export function toCertificateProvider(cert: A1Certificate): CertificateProvider {
  const data: CertificateData = {
    pfx: Buffer.alloc(0),
    password: '',
    notAfter: cert.validUntil,
    privateKey: cert.privateKeyPem,
    certPem: cert.certPem,
  };
  return { load: async () => data };
}
