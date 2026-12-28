/** Certificado A1 de mentira, gerado na hora: nenhum segredo real entra no repositório. */
import forge from 'node-forge';

export interface TestCertificateOptions {
  cnpj: string;
  holder?: string;
  password?: string;
  validFrom?: Date;
  validUntil?: Date;
  algorithm?: '3des' | 'aes256';
  serialNumber?: string;
}

let sharedKeys: forge.pki.rsa.KeyPair | null = null;

/** Gerar a chave é o passo lento; todos os certificados de teste usam a mesma. */
function testKeys(): forge.pki.rsa.KeyPair {
  sharedKeys ??= forge.pki.rsa.generateKeyPair({ bits: 2048 });
  return sharedKeys;
}

export function createTestPfx(options: TestCertificateOptions): Buffer {
  const { cnpj, holder = 'LOJA DE TESTE LTDA', password = 'senha-de-teste' } = options;
  const keys = testKeys();
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = options.serialNumber || '01';
  cert.validity.notBefore = options.validFrom || new Date(Date.now() - 24 * 3600 * 1000);
  cert.validity.notAfter = options.validUntil || new Date(Date.now() + 300 * 24 * 3600 * 1000);
  const subject = [
    { name: 'countryName', value: 'BR' },
    { name: 'organizationName', value: 'ICP-Brasil' },
    { name: 'commonName', value: `${holder}:${cnpj}` },
  ];
  cert.setSubject(subject);
  cert.setIssuer([{ name: 'commonName', value: 'AC DE TESTE' }]);
  cert.setExtensions([{ name: 'keyUsage', digitalSignature: true, nonRepudiation: true, keyEncipherment: true }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const p12 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], password, { algorithm: options.algorithm || '3des' });
  return Buffer.from(forge.asn1.toDer(p12).getBytes(), 'binary');
}
