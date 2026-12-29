/**
 * Contrato de compatibilidade da API Platform Notaas usado pelo adaptador legado em
 * `server/fiscalProvider.ts` enquanto a migração para emissão direta na SEFAZ é concluída.
 */
import type { InboundDfeDocument } from '../src/types/domain.ts';
import type { FiscalEmissionInput } from './fiscalProvider.ts';
import { FiscalError } from './fiscalErrors.ts';

export type NotaasContract = 'platform' | 'legacy';

export const MANIFEST_EVENT_CODES: Record<
  'ciencia' | 'confirmacao' | 'desconhecimento' | 'nao_realizada',
  string
> = {
  ciencia: '210210',
  confirmacao: '210200',
  desconhecimento: '210220',
  nao_realizada: '210240',
};

const DEFAULT_PLATFORM_BASE_URL = 'https://platform.notaas.com.br';

export function resolveNotaasTarget(rawUrl?: string): { baseUrl: string; contract: NotaasContract } {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) {
    return { baseUrl: DEFAULT_PLATFORM_BASE_URL, contract: 'platform' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new FiscalError(
      400,
      'FISCAL_INVALID_BASE_URL',
      'URL base do provedor fiscal inválida.',
    );
  }
  const isPlatform =
    parsed.hostname.includes('platform.notaas') ||
    parsed.pathname.includes('/platform');
  return {
    baseUrl: `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, ''),
    contract: isPlatform ? 'platform' : 'legacy',
  };
}

export function buildNotaasEmissionBody(input: FiscalEmissionInput): Record<string, unknown> {
  const recipientDoc = String(input.customerDocument || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  const isCnpj = recipientDoc.length === 14;
  return {
    referenciaExterna: input.externalRef,
    modelo: Number(input.model),
    serie: Number(input.serie || 1),
    numero: input.number,
    naturezaOperacao: input.operationNature || 'Venda de mercadoria',
    ...(input.isReturn ? { finalidade: 4, chaveReferenciada: input.referenceAccessKey } : {}),
    destinatario: {
      nome: input.customerName || 'CONSUMIDOR FINAL',
      ...(recipientDoc ? (isCnpj ? { cnpj: recipientDoc } : { cpf: recipientDoc }) : {}),
      ...(input.customerStateRegistration ? { ie: input.customerStateRegistration } : {}),
      ...(input.customerAddress
        ? {
            endereco: {
              logradouro: input.customerAddress.logradouro,
              numero: input.customerAddress.numero,
              bairro: input.customerAddress.bairro,
              codigoMunicipio: input.customerAddress.codigoMunicipio,
              municipio: input.customerAddress.cidade,
              uf: input.customerAddress.uf,
              cep: String(input.customerAddress.cep || '').replace(/\D/g, ''),
            },
          }
        : {}),
    },
    itens: input.items.map((item, idx) => ({
      numeroItem: idx + 1,
      codigo: item.sku || item.variantId || item.productId || String(idx + 1),
      descricao: item.name,
      ncm: String(item.ncm || '').replace(/\D/g, ''),
      cfop: String(item.cfop || '').replace(/\D/g, ''),
      unidade: item.unit || 'UN',
      quantidade: item.qty,
      valorUnitario: item.unitPrice,
      valorTotal: item.itemTotalBrl ?? Math.round(item.qty * item.unitPrice * 100) / 100,
      ...(item.discountBrl ? { valorDesconto: item.discountBrl } : {}),
      ...(item.csosn ? { csosn: item.csosn } : {}),
    })),
    pagamento: {
      forma: input.paymentMethod,
      valor: input.totalBrl,
    },
  };
}

export function toNotaasInboundDocument(
  rawEntry: unknown,
): (Omit<InboundDfeDocument, 'issuerCnpjMasked'> & { issuerDocument: string }) | null {
  if (!rawEntry || typeof rawEntry !== 'object') return null;
  const entry = rawEntry as Record<string, unknown>;
  const accessKey = String(entry.chaveAcesso || entry.accessKey || entry.chave || '').replace(/\D/g, '');
  if (!accessKey) return null;
  const rawStatus = String(entry.manifestacao || entry.manifestStatus || 'pendente').toLowerCase();
  const manifestStatus: InboundDfeDocument['manifestStatus'] =
    rawStatus === 'ciencia' ||
    rawStatus === 'confirmacao' ||
    rawStatus === 'desconhecimento' ||
    rawStatus === 'nao_realizada'
      ? rawStatus
      : 'pendente';
  return {
    id: `nfe_${accessKey}`,
    accessKey,
    nsu: String(entry.nsu || '0'),
    issuerName: String(entry.emitenteNome || entry.issuerName || entry.xNome || 'Fornecedor'),
    issuerDocument: String(entry.emitenteCnpj || entry.issuerDocument || entry.cnpjEmit || '').replace(/[^a-zA-Z0-9]/g, ''),
    number: String(entry.numero || entry.number || (accessKey.length === 44 ? Number(accessKey.slice(25, 34)) : '')),
    serie: String(entry.serie || (accessKey.length === 44 ? accessKey.slice(22, 25) : '001')),
    issuedAt: String(entry.dhEmissao || entry.issuedAt || new Date().toISOString()),
    totalBrl: Number(entry.valorTotal ?? entry.totalBrl ?? 0),
    manifestStatus,
    xmlAvailable: Boolean(entry.xmlDisponivel ?? entry.xmlAvailable ?? entry.xml),
    provider: 'notaas',
  };
}
