import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { formatDocument, isValidCpfOrCnpj, noteCustomerDocument, noteIssuerDocument } from '../fiscalIdentifiers.ts';

const CPF = '52998224725';
const SUPPLIER = '12345678000195';
/** Chave com o CNPJ do fornecedor. A série 890 é de nota avulsa, em que esse lugar é da SEFAZ. */
const keyWithSeries = (series: string) => `312612${SUPPLIER}55${series}0000010011000001019`;

test('DOC-01: CPF e CNPJ saem inteiros e com pontuação; o que não é nenhum dos dois sai como foi gravado', () => {
  assert.equal(formatDocument(CPF), '529.982.247-25');
  assert.equal(formatDocument('529.982.247-25'), '529.982.247-25');
  assert.equal(formatDocument(SUPPLIER), '12.345.678/0001-95');
  assert.equal(formatDocument('12abc34501de35'), '12.ABC.345/01DE-35');
  assert.equal(formatDocument(' AB-123 '), 'AB-123');
  assert.equal(formatDocument('***.***.***-25'), '***.***.***-25');
  assert.equal(formatDocument(null), '');
});

test('DOC-02: a nota antiga, gravada com o documento coberto, recupera o número do XML', () => {
  const xmlContent = `<NFe><emit><CNPJ>${SUPPLIER}</CNPJ></emit><dest><CPF>${CPF}</CPF></dest></NFe>`;
  assert.equal(noteCustomerDocument({ customerDocument: CPF }), CPF);
  assert.equal(noteCustomerDocument({ customerDocument: '***.***.***-25', xmlContent }), CPF);
  assert.equal(noteCustomerDocument({ customerDocument: '***.***.***-25', xmlContent: '' }), '***.***.***-25');
  assert.equal(noteCustomerDocument({ customerDocument: '' }), '');
});

test('DOC-03: a nota de compra antiga recupera quem vendeu pelo XML ou pela chave, sem confundir com a SEFAZ', () => {
  assert.equal(noteIssuerDocument({ issuerDocument: SUPPLIER, accessKey: keyWithSeries('890') }), SUPPLIER);
  assert.equal(noteIssuerDocument({ accessKey: keyWithSeries('001') }), SUPPLIER);
  assert.equal(noteIssuerDocument({ accessKey: keyWithSeries('890') }), '');
  assert.equal(noteIssuerDocument({ accessKey: keyWithSeries('890'), xmlContent: `<emit><CPF>${CPF}</CPF></emit>` }), CPF);
});

/** Números inventados, usados em teste e na loja de demonstração. Não ponha aqui o documento de uma pessoa ou empresa de verdade. */
const INVENTED = new Set([CPF, SUPPLIER, '11222333000181', '45997418000153', '11444777000161', '11144477735', '12345678909']);
const ROOT = join(import.meta.dirname, '../../..');
const FOLDERS = ['src', 'server', 'scripts', 'tests', 'docs', 'public', 'functions'];
const TEXT_FILE = /\.(tsx?|m?js|json|html|md|rules|ya?ml|sh|css)$/;
const DOCUMENT = /(?<![\w.])(\d{3}\.\d{3}\.\d{3}-\d{2}|\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}|\d{11}|\d{14})(?!\w)/g;

test('DOC-04: nenhum CPF ou CNPJ de verdade fica escrito no código', () => {
  const files = [
    ...readdirSync(ROOT),
    ...FOLDERS.flatMap((folder) => readdirSync(join(ROOT, folder), { recursive: true, encoding: 'utf8' }).map((file) => join(folder, file))),
  ].filter((file) => TEXT_FILE.test(file) && !file.includes('node_modules'));
  assert.ok(files.length > 200, 'a busca precisa passar pelo projeto inteiro');
  const found = files.flatMap((file) =>
    [...readFileSync(join(ROOT, file), 'utf8').matchAll(DOCUMENT)]
      .map(([number]) => number)
      .filter((number) => isValidCpfOrCnpj(number) && !INVENTED.has(number.replace(/\D/g, '')))
      .map((number) => `${file}: ${number}`),
  );
  assert.deepEqual(found, []);
});
