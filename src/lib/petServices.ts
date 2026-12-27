/**
 * Serviços de pet shop e clínica com o código nacional (LC 116) e a classificação de IBS/CBS.
 * Fontes em `docs/fiscal-fontes.md`. É ponto de partida: quem confirma o enquadramento é o contador da loja.
 */
export interface PetService {
  key: string;
  name: string;
  /** Código de tributação nacional, 6 dígitos. */
  code: string;
  lc116: string;
  nbs: string;
  cst: string;
  cClassTrib: string;
  hint?: string;
}

const GROOMING = { code: '050801', lc116: '5.08', nbs: '114056000', cst: '000', cClassTrib: '000001' };

export const PET_SERVICES: PetService[] = [
  { key: 'banho_tosa', name: 'Banho e tosa', ...GROOMING },
  { key: 'hospedagem', name: 'Hospedagem, hotel e creche', ...GROOMING },
  { key: 'adestramento', name: 'Adestramento', ...GROOMING },
  {
    key: 'consulta_profissional',
    name: 'Consulta veterinária (profissional)',
    code: '050101',
    lc116: '5.01',
    nbs: '114051200',
    cst: '200',
    cClassTrib: '200052',
    hint: 'Atendimento feito pelo próprio médico-veterinário. Confirme com o contador: em clínica, o código costuma ser o 5.02.',
  },
  {
    key: 'atendimento_clinica',
    name: 'Consulta, procedimento ou cirurgia em clínica',
    code: '050202',
    lc116: '5.02',
    nbs: '114051200',
    cst: '000',
    cClassTrib: '000001',
    hint: 'Confirme com o contador: a escolha entre 5.01 e 5.02 muda o imposto.',
  },
];

export const findPetService = (key: string) => PET_SERVICES.find((s) => s.key === key) || null;
