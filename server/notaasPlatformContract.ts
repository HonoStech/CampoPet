/**
 * Contrato oficial da API da Notaas (https://platform.notaas.com.br/api/v1/nfe).
 *
 * Funções puras: montam o corpo de `POST /nfe/emitir` e interpretam as respostas.
 * A emissão é assíncrona (202 + invoiceId); série, numeração, CSC, certificado e ambiente
 * são configurados no projeto da Notaas dono da chave `ntaas_…`.
 */
import {
  fromCents,
  getCalendarDateSaoPaulo,
  isValidCClassTrib,
  mapPaymentMethodToSefazCode,
  toCents,
} from '../src/lib/fiscalAutomation.ts';
import { normalizeCpfOrCnpj } from '../src/lib/fiscalIdentifiers.ts';
import {
  FIRST_FULL_CBS_YEAR,
  ibsCbsReductionPercent,
  resolveTaxYear,
  splitTaxIncludedItems,
} from '../src/lib/ibsCbsRates.ts';
import { FiscalError } from './fiscalErrors.ts';
import type { InboundDfeDocument } from '../src/types/domain.ts';
import type { FiscalEmissionInput, FiscalRecipientAddress } from './fiscalProvider.ts';

export const NOTAAS_PLATFORM_URL = 'https://platform.notaas.com.br';

/** Endereços usados por versões anteriores do CampoPet, que a Notaas não publica. */
const RETIRED_HOSTS = new Set(['api.notaas.com.br', 'homologacao.api.notaas.com.br']);

export type NotaasContract = 'platform' | 'gateway';

/**
 * Endereço da Notaas → contrato oficial. Um endereço próprio (gateway interno) mantém o contrato antigo,
 * a menos que NOTAAS_API_CONTRACT diga o contrário.
 */
export function resolveNotaasTarget(configuredUrl: string | undefined): { baseUrl: string; contract: NotaasContract } {
  let baseUrl = (configuredUrl || '').trim().replace(/\/+$/, '') || NOTAAS_PLATFORM_URL;
  let host = '';
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    throw new FiscalError(500, 'FISCAL_PROVIDER_URL_INVALID', 'A URL configurada para a Notaas é inválida.');
  }
  if (RETIRED_HOSTS.has(host)) {
    baseUrl = NOTAAS_PLATFORM_URL;
    host = 'platform.notaas.com.br';
  }
  const forced = String(process.env.NOTAAS_API_CONTRACT || '').trim().toLowerCase();
  if (forced === 'platform' || forced === 'gateway') return { baseUrl, contract: forced };
  const official = host === 'notaas.com.br' || host.endsWith('.notaas.com.br');
  return { baseUrl, contract: official ? 'platform' : 'gateway' };
}

const digitsOf = (value: unknown) => String(value ?? '').replace(/\D/g, '');

function normalizeAddress(address: FiscalRecipientAddress | undefined): FiscalRecipientAddress {
  const out: FiscalRecipientAddress = {
    logradouro: String(address?.logradouro || '').trim(),
    numero: String(address?.numero || '').trim() || 'S/N',
    bairro: String(address?.bairro || '').trim(),
    codigoMunicipio: digitsOf(address?.codigoMunicipio),
    cidade: String(address?.cidade || '').trim(),
    uf: String(address?.uf || '').trim().toUpperCase(),
    cep: digitsOf(address?.cep),
  };
  const missing = [
    !out.logradouro && 'logradouro',
    !out.bairro && 'bairro',
    out.codigoMunicipio.length !== 7 && 'código IBGE do município (7 dígitos)',
    !out.cidade && 'cidade',
    !/^[A-Z]{2}$/.test(out.uf) && 'UF',
    out.cep.length !== 8 && 'CEP',
  ].filter(Boolean);
  if (missing.length > 0) {
    throw new FiscalError(
      400,
      'FISCAL_RECIPIENT_ADDRESS_REQUIRED',
      `NF-e (Modelo 55) exige o endereço completo do destinatário. Falta: ${missing.join(', ')}.`,
    );
  }
  return out;
}

function buildRecipient(input: FiscalEmissionInput): Record<string, unknown> | undefined {
  const document = normalizeCpfOrCnpj(input.customerDocument || '');
  if (input.model === '65' && !document) return undefined;
  const stateRegistration = digitsOf(input.customerStateRegistration);
  return {
    ...(document.length === 14 ? { cnpj: document } : { cpf: document }),
    nome: (input.customerName || 'CONSUMIDOR FINAL').trim().slice(0, 60),
    ...(input.model === '55'
      ? {
          ...(stateRegistration ? { ie: stateRegistration } : {}),
          // 1 = contribuinte com IE; 9 = não contribuinte.
          indicadorIE: stateRegistration ? 1 : 9,
          endereco: normalizeAddress(input.customerAddress),
        }
      : {}),
  };
}

/**
 * O cadastro guarda uma única alíquota de IBS. No ano-teste de 2026 ela é toda estadual;
 * a partir de 2027 a transição divide o IBS em partes iguais entre estado e município.
 */
export function splitIbsRate(totalPercent: number, year: number): { state: number; city: number } {
  if (year <= 2026) return { state: totalPercent, city: 0 };
  const state = Math.round((totalPercent / 2) * 10_000) / 10_000;
  return { state, city: Math.round((totalPercent - state) * 10_000) / 10_000 };
}

/** Divide um valor entre os itens na proporção do total de cada um, sem perder centavos. */
export function allocateByWeight(amountBrl: number, weights: number[]): number[] {
  let remaining = toCents(amountBrl);
  let weightLeft = weights.reduce((acc, w) => acc + toCents(w), 0);
  return weights.map((w) => {
    const cents = weightLeft > 0 ? Math.round((remaining * toCents(w)) / weightLeft) : 0;
    remaining -= cents;
    weightLeft -= toCents(w);
    return fromCents(cents);
  });
}

/** CST de ICMS que a Notaas só aceita acompanhado de alíquota. */
const CST_REQUIRES_RATE = new Set(['00', '10', '20']);

/** De 2027 em diante, no regime regular: preço de prateleira → valores da nota sem IBS/CBS. */
function toTaxExclusiveItems(input: FiscalEmissionInput, year: number, additions: number[], weights: number[]) {
  const freight = allocateByWeight(input.freightBrl || 0, weights);
  const cbs = input.items.find((it) => it.ibsCbs)?.ibsCbs?.pCBS ?? 0;
  const ibs = splitIbsRate(input.items.find((it) => it.ibsCbs)?.ibsCbs?.pIBS ?? 0, year);
  return splitTaxIncludedItems(
    input.items.map((it, idx) => {
      const classTrib = String(it.ibsCbsClass || '').trim();
      const reductionPercent = ibsCbsReductionPercent(classTrib);
      if (isValidCClassTrib(classTrib) && reductionPercent === undefined) {
        throw new FiscalError(
          422,
          'FISCAL_CCLASSTRIB_NOT_SUPPORTED',
          `O CampoPet ainda não calcula a redução de IBS/CBS da classificação ${classTrib} (item #${idx + 1}, ${it.name}). Emita esta nota no painel da Notaas ou confirme com o contador se o código é este.`,
        );
      }
      const situation = it.csosn || '00';
      return {
        grossCents: toCents(it.itemTotalBrl ?? 0),
        discountCents: toCents(it.discountBrl || 0),
        freightCents: toCents(freight[idx]),
        additionsCents: toCents(additions[idx]),
        icmsPercent: CST_REQUIRES_RATE.has(situation) ? it.icmsPercent || 0 : 0,
        reductionPercent: reductionPercent ?? 0,
      };
    }),
    { ibsState: ibs.state, ibsCity: ibs.city, cbs },
  );
}

export function buildNotaasEmissionBody(input: FiscalEmissionInput): Record<string, unknown> {
  const regular = input.taxRegime === 'regime_regular';
  const isReturn = Boolean(input.isReturn);
  const paymentCode = isReturn ? '90' : mapPaymentMethodToSefazCode(input.paymentMethod);

  const year = resolveTaxYear(getCalendarDateSaoPaulo(), isReturn ? input.referenceAccessKey : undefined);
  const weights = input.items.map((it) => it.itemTotalBrl ?? 0);
  // A API só aceita "outras despesas" por item.
  const additions = allocateByWeight(input.additionsBrl || 0, weights);
  const taxExclusive =
    regular && year >= FIRST_FULL_CBS_YEAR ? toTaxExclusiveItems(input, year, additions, weights) : null;

  const items = input.items.map((it, idx) => {
    const label = `item #${idx + 1} (${it.name})`;
    const net = taxExclusive?.[idx];
    const situation = it.csosn || (regular ? '00' : '102');
    if (regular && CST_REQUIRES_RATE.has(situation) && typeof it.icmsPercent !== 'number') {
      throw new FiscalError(
        400,
        'FISCAL_ICMS_RATE_REQUIRED',
        `Informe a alíquota de ICMS do ${label}: o CST ${situation} do regime regular exige alíquota.`,
      );
    }
    if (regular && it.ibsCbs && !isValidCClassTrib(it.ibsCbsClass)) {
      throw new FiscalError(
        400,
        'FISCAL_CCLASSTRIB_REQUIRED',
        `Informe a classificação IBS/CBS (cClassTrib, 6 dígitos) do ${label} no cadastro do produto.`,
      );
    }
    const ibs = splitIbsRate(it.ibsCbs?.pIBS ?? 0, year);
    const classTrib = String(it.ibsCbsClass || '').trim();
    // PIS/COFINS foi extinto em 2027 (LC 214/2025, art. 542). Sem o CST 08, a API assume alíquota de 0,65% e 3%.
    const isPisCofinsExtinct = year >= FIRST_FULL_CBS_YEAR;
    // Monofásico: PIS/COFINS já recolhidos na indústria (CST 04, sem alíquota).
    const pisCofins = isPisCofinsExtinct
      ? regular
        ? { cstPis: '08', cstCofins: '08' }
        : {}
      : it.monofasicoPisCofins
        ? { cstPis: '04', cstCofins: '04' }
        : regular
        ? {
            cstPis: '01',
            cstCofins: '01',
            ...(typeof it.pisPercent === 'number' ? { aliquotaPis: it.pisPercent } : {}),
            ...(typeof it.cofinsPercent === 'number' ? { aliquotaCofins: it.cofinsPercent } : {}),
          }
        : {};
    return {
      codigo: String(it.sku || it.productId || `ITEM-${idx + 1}`).slice(0, 60),
      descricao: it.name.slice(0, 120),
      ncm: it.ncm,
      ...(digitsOf(it.cest).length === 7 ? { cest: digitsOf(it.cest) } : {}),
      cfop: it.cfop,
      unidade: it.unit,
      quantidade: it.qty,
      ...(net
        ? {
            valorUnitario: Number((fromCents(net.productCents) / it.qty).toFixed(10)),
            valorTotal: fromCents(net.productCents),
            ...(net.discountCents ? { desconto: fromCents(net.discountCents) } : {}),
            ...(net.additionsCents ? { outrasDespesas: fromCents(net.additionsCents) } : {}),
            ...(net.freightCents ? { valorFrete: fromCents(net.freightCents) } : {}),
            ...(CST_REQUIRES_RATE.has(situation) ? { baseCalculoIcms: fromCents(net.baseCents) } : {}),
          }
        : {
            valorUnitario: it.unitPrice,
            valorTotal: it.itemTotalBrl,
            ...(it.discountBrl ? { desconto: it.discountBrl } : {}),
            ...(additions[idx] ? { outrasDespesas: additions[idx] } : {}),
          }),
      ...(regular
        ? { cst: situation, ...(CST_REQUIRES_RATE.has(situation) ? { aliquotaIcms: it.icmsPercent } : {}) }
        : { csosn: situation }),
      ...pisCofins,
      ...(isReturn
        ? {
            nfeReferenciada: {
              chaveAcesso: input.referenceAccessKey,
              ...(it.originalItemNumber ? { nItem: it.originalItemNumber } : {}),
            },
          }
        : {}),
      ...(regular && it.ibsCbs
        ? {
            ibscbs: {
              cst: classTrib.slice(0, 3),
              cClassTrib: classTrib,
              aliquotaIbsEstadual: ibs.state,
              aliquotaIbsMunicipal: ibs.city,
              aliquotaCbs: it.ibsCbs.pCBS,
            },
          }
        : {}),
    };
  });

  const recipient = buildRecipient(input);
  return {
    modelo: Number(input.model),
    finalidade: isReturn ? 4 : 1,
    ...(input.isEntry ? { tipoOperacao: 0 } : {}),
    naturezaOperacao: input.operationNature || (isReturn ? 'DEVOLUCAO DE MERCADORIA' : 'VENDA DE MERCADORIA'),
    ...(recipient ? { dest: recipient } : {}),
    items,
    ...(input.freightBrl && !taxExclusive ? { valorFrete: input.freightBrl } : {}),
    pagamentos: [
      {
        tipoPagamento: paymentCode,
        valor: isReturn ? 0 : input.totalBrl,
        ...(paymentCode === '99' ? { descricaoPagamento: (input.paymentMethod || 'Outros').slice(0, 60) } : {}),
      },
    ],
  };
}

/** Eventos da Manifestação do Destinatário. */
export const MANIFEST_EVENT_CODES = {
  confirmacao: '210200',
  ciencia: '210210',
  desconhecimento: '210220',
  nao_realizada: '210240',
} as const;

function readManifestStatus(events: unknown): InboundDfeDocument['manifestStatus'] {
  const registered = (Array.isArray(events) ? events : [])
    .map((e) => e as Record<string, unknown>)
    .filter((e) => e.registered === true && e.autor === 'destinatario')
    .sort((a, b) => String(a.dhRegEvento || '').localeCompare(String(b.dhRegEvento || '')))
    .map((e) => String(e.tpEvento));
  // A ciência é provisória: qualquer evento conclusivo vale mais, e entre conclusivos vale o último.
  const code = registered.filter((c) => c !== MANIFEST_EVENT_CODES.ciencia).pop() ?? registered.pop();
  const found = Object.entries(MANIFEST_EVENT_CODES).find(([, value]) => value === code);
  return (found?.[0] as InboundDfeDocument['manifestStatus']) ?? 'pendente';
}

/** Item de `GET /recebidas` → nota de entrada. Só interessam as NF-e em que a loja é a destinatária. */
export function toNotaasInboundDocument(entry: unknown): Omit<InboundDfeDocument, 'issuerCnpjMasked'> & { issuerDocument: string } | null {
  const r = (entry || {}) as Record<string, unknown>;
  const accessKey = digitsOf(r.chaveAcesso);
  if (r.tipo !== 'nfe' || r.papelEmpresa !== 'dest' || accessKey.length !== 44) return null;
  const issuer = (r.emitente || {}) as Record<string, unknown>;
  return {
    id: `dfe_${accessKey.slice(-12)}`,
    accessKey,
    nsu: String(r.nsu || '0'),
    issuerName: String(issuer.nome || 'Fornecedor'),
    issuerDocument: String(issuer.documento || ''),
    number: String(r.numero || Number(accessKey.slice(25, 34))),
    serie: String(r.serie || Number(accessKey.slice(22, 25))),
    issuedAt: String(r.dhEmissao || '').slice(0, 10),
    totalBrl: Number(r.valorTotal || 0),
    manifestStatus: readManifestStatus(r.eventos),
    xmlAvailable: r.nivelDetalhe === 'completo',
    importedToStock: false,
    provider: 'notaas',
  };
}
