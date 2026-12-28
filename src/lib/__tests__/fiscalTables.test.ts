/** Tabelas oficiais embutidas no sistema: municípios, estados e endereços da SEFAZ. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { getAnUrl, getEventoUrl, getSefazUrl, getSvcUrl, UF_CODES } from '@brasil-fiscal/nfe';
import { getAdnBaseUrl } from '@brasil-fiscal/nfse';
import { findMunicipio, inferMunicipio, listMunicipios, requireMunicipio } from '../../../server/municipios.ts';
import { officialText, plainQuotes } from '../../../server/sefaz/officialText.ts';
import { UF_NAMES } from '../ufFiscalRules.ts';

const UFS = Object.keys(UF_NAMES);

test('municípios: 5.571 códigos únicos, em 27 estados, com o dígito verificador certo', () => {
  assert.equal(UFS.length, 27);
  const all = UFS.flatMap((uf) => listMunicipios(uf));
  assert.equal(all.length, 5571);
  assert.equal(new Set(all.map((city) => city.code)).size, 5571);
  // O IBGE publica nove códigos cujo dígito não segue a conta.
  const officialExceptions = new Set(['4305871', '2201919', '2202251', '2201988', '2611533', '3117836', '3152131', '5203939', '5203962']);
  for (const { code, name, uf } of all) {
    assert.match(code, /^\d{7}$/);
    assert.equal(code.slice(0, 2), UF_CODES[uf], name);
    const sum = [...code.slice(0, 6)].reduce((total, digit, i) => {
      const value = Number(digit) * (i % 2 ? 2 : 1);
      return total + Math.floor(value / 10) + (value % 10);
    }, 0);
    if (!officialExceptions.has(code)) assert.equal(Number(code[6]), (10 - (sum % 10)) % 10, `${name} ${code}`);
  }
});

test('município: texto antigo só vira código quando não há dúvida, e a escolha é conferida com o estado', () => {
  assert.equal(inferMunicipio('Ribeirão Preto / SP')?.code, '3543402');
  assert.equal(inferMunicipio('Ribeirao Preto-SP')?.code, '3543402');
  assert.equal(inferMunicipio('Uberlandia'), null, 'sem estado');
  assert.equal(inferMunicipio('Bom Jesus'), null, 'há vários no país');
  assert.equal(findMunicipio('354340'), null);
  assert.throws(() => requireMunicipio('3550308', 'MG'), /São Paulo fica em SP/);
  assert.throws(() => requireMunicipio('9999999'), /Escolha o município/);
});

test('endereços da SEFAZ: todo estado tem os seus, e teste nunca se mistura com produção', () => {
  const services = ['NFeAutorizacao', 'NFeConsultaProtocolo', 'NFeStatusServico', 'NFCeAutorizacao', 'NFCeConsultaProtocolo'] as const;
  const list = (environment: 'homologacao' | 'producao') => [
    ...UFS.flatMap((uf) => [
      ...services.map((service) => getSefazUrl(uf, environment, service)),
      getEventoUrl(uf, environment, '55'),
      getEventoUrl(uf, environment, '65'),
      getSvcUrl(uf, environment, 'NFeAutorizacao'),
    ]),
    getAnUrl(environment, 'NFeDistribuicaoDFe'),
    getAnUrl(environment, 'RecepcaoEvento'),
    getAdnBaseUrl(environment),
  ];
  const [testing, production] = [list('homologacao'), list('producao')];
  for (const url of [...testing, ...production]) assert.match(url, /^https:\/\/[\w.-]+\.gov\.br\//);
  const productionHosts = new Set(production.map((url) => new URL(url).host));
  assert.deepEqual(testing.filter((url) => productionHosts.has(new URL(url).host)), []);
});

test('texto da nota: aceita o que se digita no celular e não altera as aspas assinadas', () => {
  assert.equal(officialText('  “Ração”  d’água – 1/2"\n🐶 café '), '"Ração" d\'água - 1/2" café');
  assert.equal(officialText('Cafe\u0301'), 'Café');
  assert.equal(officialText(undefined), '');
  assert.equal(plainQuotes('<a b="&quot;">x &quot;y&quot; &amp; d&apos;z</a>'), '<a b="&quot;">x "y" &amp; d\'z</a>');
});
