/**
 * Dados do destinatário da NF-e a partir do cadastro do cliente.
 * O cadastro não guarda o código IBGE do município; ele vem do CEP (ViaCEP), a mesma base usada nas telas.
 */
import type { Firestore } from 'firebase-admin/firestore';
import type { Customer } from '../src/types/domain.ts';
import type { FiscalRecipientAddress } from './fiscalProvider.ts';

interface RecipientFiscalData {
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
  return {
    customerStateRegistration: stateRegistration || undefined,
    // Venda presencial a não contribuinte é operação interna, mesmo que ele more em outro estado.
    customerUf: stateRegistration && uf ? uf : undefined,
    customerAddress: {
      logradouro: customer.street || '',
      numero: customer.number || '',
      bairro: customer.neighborhood || '',
      codigoMunicipio: cep.length === 8 ? await lookupCityCode(cep) : '',
      cidade: customer.city || '',
      uf,
      cep,
    },
  };
}
