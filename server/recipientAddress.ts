/**
 * Dados do destinatário da NF-e a partir do cadastro do cliente.
 * O cadastro guarda o nome da cidade: o código IBGE vem da tabela do sistema e, só se o nome não bater, do CEP (ViaCEP).
 */
import type { Firestore } from 'firebase-admin/firestore';
import type { Customer } from '../src/types/domain.ts';
import type { FiscalRecipientAddress } from './fiscalTypes.ts';
import { findMunicipio, findMunicipioByName } from './municipios.ts';

interface RecipientFiscalData {
  customerDocument?: string;
  customerStateRegistration?: string;
  customerUf?: string;
  customerAddress?: FiscalRecipientAddress;
}

async function lookupCityCode(cep: string): Promise<string> {
  try {
    const base = (process.env.VIACEP_BASE_URL || 'https://viacep.com.br').replace(/\/+$/, '');
    const res = await fetch(`${base}/ws/${cep}/json/`, { signal: AbortSignal.timeout(4_000) });
    const data = (await res.json()) as { ibge?: string };
    return String(data.ibge || '');
  } catch {
    // Sem o código, a própria validação da emissão diz ao operador o que falta.
    return '';
  }
}

export async function loadRecipientFiscalData(
  db: Firestore,
  storeId: string,
  customerId: string,
): Promise<RecipientFiscalData> {
  const snap = await db.doc(`stores/${storeId}/customers/${customerId}`).get();
  if (!snap.exists) return {};
  const customer = snap.data() as Partial<Customer>;
  const stateRegistration = String(customer.stateRegistration || '').replace(/\D/g, '');
  const uf = String(customer.state || '').trim().toUpperCase();
  const cep = String(customer.cep || '').replace(/\D/g, '');
  const city = findMunicipioByName(uf, customer.city || '');
  return {
    customerDocument: String(customer.document || '') || undefined,
    customerStateRegistration: stateRegistration || undefined,
    // Venda presencial a não contribuinte é operação interna, mesmo que ele more em outro estado.
    customerUf: stateRegistration && uf ? uf : undefined,
    customerAddress: {
      logradouro: customer.street || '',
      numero: customer.number || '',
      bairro: customer.neighborhood || '',
      codigoMunicipio: city?.code || (cep.length === 8 ? await lookupCityCode(cep) : ''),
      cidade: customer.city || '',
      uf,
      cep,
    },
  };
}

/** Endereço digitado pelo cliente na loja virtual. O nome da cidade é sempre o da tabela do IBGE; incompleto, não é gravado. */
export function readDeliveryAddress(raw: unknown): FiscalRecipientAddress | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Partial<Record<keyof FiscalRecipientAddress, unknown>>;
  const text = (field: keyof FiscalRecipientAddress, max: number) => String(value[field] ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const city = findMunicipio(text('codigoMunicipio', 7));
  const cep = text('cep', 10).replace(/\D/g, '');
  const logradouro = text('logradouro', 60);
  const numero = text('numero', 60);
  const bairro = text('bairro', 60);
  if (!city || cep.length !== 8 || !logradouro || !numero || !bairro) return null;
  return { logradouro, numero, bairro, cep, codigoMunicipio: city.code, cidade: city.name, uf: city.uf };
}
