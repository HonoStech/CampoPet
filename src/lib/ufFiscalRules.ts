/** Regras fiscais que mudam de um estado para outro. */

export const UF_NAMES: Record<string, string> = {
  AC: 'Acre', AL: 'Alagoas', AM: 'Amazonas', AP: 'Amapá', BA: 'Bahia', CE: 'Ceará', DF: 'Distrito Federal',
  ES: 'Espírito Santo', GO: 'Goiás', MA: 'Maranhão', MG: 'Minas Gerais', MS: 'Mato Grosso do Sul', MT: 'Mato Grosso',
  PA: 'Pará', PB: 'Paraíba', PE: 'Pernambuco', PI: 'Piauí', PR: 'Paraná', RJ: 'Rio de Janeiro',
  RN: 'Rio Grande do Norte', RO: 'Rondônia', RR: 'Roraima', RS: 'Rio Grande do Sul', SC: 'Santa Catarina',
  SE: 'Sergipe', SP: 'São Paulo', TO: 'Tocantins',
};

const SOUTH_SOUTHEAST_EXCEPT_ES = new Set(['MG', 'PR', 'RJ', 'RS', 'SC', 'SP']);
/** Origens com conteúdo importado acima de 40%. */
const IMPORTED_ORIGINS = new Set(['1', '2', '3', '8']);

/** Alíquota de ICMS entre estados (Resoluções do Senado 22/1989 e 13/2012). */
export function interstateIcmsPercent(fromUf: string, toUf: string, origin?: string): number {
  if (IMPORTED_ORIGINS.has(String(origin ?? '').trim().slice(0, 1))) return 4;
  return SOUTH_SOUTHEAST_EXCEPT_ES.has(fromUf) && !SOUTH_SOUTHEAST_EXCEPT_ES.has(toUf) ? 7 : 12;
}
