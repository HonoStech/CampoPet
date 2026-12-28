/** Municípios do IBGE, embutidos no sistema: escolher o município não depende de nenhum site. */
import { getMunicipio, getMunicipiosDaUf, UF_CODES } from '@brasil-fiscal/nfe';
import { UF_NAMES } from '../src/lib/ufFiscalRules.ts';
import { FiscalError } from './fiscalErrors.ts';

export interface Municipio {
  /** Código IBGE de 7 dígitos. */
  code: string;
  name: string;
  uf: string;
}

const UF_BY_CODE = new Map(Object.entries(UF_CODES).map(([uf, code]) => [code, uf]));
const byUf = new Map<string, Municipio[]>();

const plain = (text: string) =>
  text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .toLowerCase();

export function listMunicipios(uf: string): Municipio[] {
  const key = uf.trim().toUpperCase();
  if (!UF_NAMES[key]) throw new FiscalError(422, 'INVALID_UF', 'Escolha um estado válido.');
  let list = byUf.get(key);
  if (!list) {
    list = getMunicipiosDaUf(key)
      .map(({ codigo, nome }) => ({ code: codigo, name: nome, uf: key }))
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    byUf.set(key, list);
  }
  return list;
}

export function findMunicipio(code: string): Municipio | null {
  const uf = UF_BY_CODE.get(code.slice(0, 2));
  const name = code.length === 7 ? getMunicipio(code) : undefined;
  return uf && name ? { code, name, uf } : null;
}

/** Confere a escolha feita na tela. O nome gravado é sempre o oficial. */
export function requireMunicipio(code: unknown, uf?: string): Municipio {
  const found = findMunicipio(String(code ?? '').trim());
  if (!found) throw new FiscalError(422, 'INVALID_CITY', 'Escolha o município da loja na lista.');
  if (uf && uf.trim().toUpperCase() !== found.uf) {
    throw new FiscalError(422, 'CITY_UF_MISMATCH', `${found.name} fica em ${found.uf}, não em ${uf.trim().toUpperCase()}.`);
  }
  return found;
}

/** Texto usado no recibo, na vitrine e no Pix. */
export function cityUfLabel(city: Municipio): string {
  return `${city.name} / ${city.uf}`;
}

export function findMunicipioByName(uf: string, name: string): Municipio | null {
  const wanted = plain(name);
  if (!wanted || !UF_NAMES[uf]) return null;
  const found = listMunicipios(uf).filter((city) => plain(city.name) === wanted);
  return found.length === 1 ? found[0] : null;
}

/** Lê o texto livre das lojas antigas ("Uberlândia - MG"). Só vale quando há um único município possível. */
export function inferMunicipio(cityUf: string): Municipio | null {
  const match = cityUf.trim().match(/^(.+?)[\s/,–-]+([A-Za-z]{2})$/);
  return match ? findMunicipioByName(match[2].toUpperCase(), match[1]) : null;
}
