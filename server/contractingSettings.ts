/** Dados de quem presta o serviço e a chave que abre a contratação pelo site. Só o administrador geral mexe aqui. */
import { FieldValue } from 'firebase-admin/firestore';
import { isValidCpfOrCnpj, normalizeCpfOrCnpj } from '../src/lib/fiscalIdentifiers.ts';
import type { ContractingChecklistItem, ContractingSettings, ContractProvider } from '../src/types/domain.ts';
import { adminDb } from './firebaseAdmin.ts';
import { getMpSaasConfig } from './mercadoPagoSaas.ts';
import { PaymentError } from './paymentAdapters.ts';
import { isBillingSimulationAllowed } from './saasBilling.ts';

const settingsRef = () => adminDb.doc('platformSettings/contracting');
const CACHE_MS = 60_000;
let cached: { value: ContractingSettings; until: number } | null = null;

const line = (raw: unknown, max: number) => String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export function readProvider(raw: unknown): ContractProvider {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<keyof ContractProvider, unknown>;
  return {
    legalName: line(value.legalName, 140),
    document: normalizeCpfOrCnpj(line(value.document, 20)),
    address: line(value.address, 240),
    contactEmail: line(value.contactEmail, 160).toLowerCase(),
    contactPhone: line(value.contactPhone, 30),
    privacyContact: line(value.privacyContact, 200),
    forum: line(value.forum, 80),
  };
}

export async function loadContractingSettings(): Promise<ContractingSettings> {
  if (cached && cached.until > Date.now()) return cached.value;
  const saved = (await settingsRef().get()).data() as Partial<ContractingSettings> | undefined;
  const value: ContractingSettings = {
    provider: readProvider(saved?.provider),
    isEnabled: saved?.isEnabled === true,
    hasReadTerms: saved?.hasReadTerms === true,
    hasDataAddendum: saved?.hasDataAddendum === true,
    isSameCompany: saved?.isSameCompany === true,
  };
  cached = { value, until: Date.now() + CACHE_MS };
  return value;
}

export function forgetContractingSettings(): void {
  cached = null;
}

/** Tudo o que a lei e o Mercado Pago pedem antes de abrir a contratação. */
export function contractingChecklist(settings: ContractingSettings): ContractingChecklistItem[] {
  const { provider } = settings;
  const mp = getMpSaasConfig();
  const isPaymentReady = (ok: boolean) => ok || isBillingSimulationAllowed(null);
  return [
    {
      label: 'Dados da empresa que presta o serviço',
      isOk: Object.values(provider).every(Boolean) && isValidCpfOrCnpj(provider.document) && /^\S+@\S+\.\S+$/.test(provider.contactEmail),
      hint: 'Preencha todos os campos. Eles aparecem no contrato e no rodapé da página de planos.',
    },
    { label: 'Termos lidos e aprovados por você', isOk: settings.hasReadTerms, hint: 'Leia o texto, de preferência com um advogado, e marque a confirmação.' },
    {
      label: 'Adendo de dados do Google aceito',
      isOk: settings.hasDataAddendum,
      hint: 'Aceite o adendo de proteção de dados no painel do Google Cloud e marque a confirmação. O anexo de dados conta com ele.',
    },
    {
      label: 'Conta do Mercado Pago da mesma empresa',
      isOk: settings.isSameCompany,
      hint: 'Quem recebe o pagamento, quem assina o contrato e quem emite a nota do serviço precisam ser a mesma empresa.',
    },
    { label: 'Credencial do Mercado Pago', isOk: isPaymentReady(Boolean(mp.accessToken)), hint: 'Grave MERCADOPAGO_SAAS_ACCESS_TOKEN na hospedagem.' },
    {
      label: 'Assinatura dos avisos do Mercado Pago',
      isOk: isPaymentReady(Boolean(mp.webhookSecret)),
      hint: 'Cadastre o endereço de avisos no painel do Mercado Pago e grave a chave em MERCADOPAGO_WEBHOOK_SECRET.',
    },
    { label: 'Endereço público do site', isOk: isPaymentReady(mp.appUrl.startsWith('https://')), hint: 'Grave em APP_URL o endereço do site, com https.' },
  ];
}

export async function saveContractingSettings(raw: Record<string, unknown>, uid: string): Promise<ContractingSettings> {
  const next: ContractingSettings = {
    provider: readProvider(raw.provider),
    isEnabled: raw.isEnabled === true,
    hasReadTerms: raw.hasReadTerms === true,
    hasDataAddendum: raw.hasDataAddendum === true,
    isSameCompany: raw.isSameCompany === true,
  };
  const missing = contractingChecklist(next).filter((item) => !item.isOk);
  if (next.isEnabled && missing.length > 0) {
    throw new PaymentError(422, 'CONTRACTING_INCOMPLETE', `Antes de abrir a contratação, resolva: ${missing.map((item) => item.label).join('; ')}.`);
  }
  await settingsRef().set({ ...next, updatedByUid: uid, updatedAt: FieldValue.serverTimestamp() });
  forgetContractingSettings();
  return next;
}

/** Quem presta o serviço, com a contratação aberta; nulo enquanto faltar alguma coisa. */
export async function openProvider(): Promise<ContractProvider | null> {
  const settings = await loadContractingSettings();
  return settings.isEnabled && contractingChecklist(settings).every((item) => item.isOk) ? settings.provider : null;
}

export async function requireOpenContracting(): Promise<ContractProvider> {
  const provider = await openProvider();
  if (!provider) {
    throw new PaymentError(503, 'CONTRACTING_NOT_CONFIGURED', 'A contratação pelo site ainda não está aberta. Deixe seu contato que a gente retorna.');
  }
  return provider;
}
