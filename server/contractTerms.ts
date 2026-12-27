/** Termos de uso e anexo de dados preenchidos com o plano escolhido e com os dados de quem presta o serviço. */
import crypto from 'node:crypto';
import { quotePlan, type PlanPaymentMethod, type PlanSelection } from '../src/lib/contracting.ts';
import { computeEffectiveQuotas } from '../src/lib/entitlements.ts';
import { formatCpfOrCnpj } from '../src/lib/fiscalIdentifiers.ts';
import { ADDON_CATALOG, PLAN_CATALOG } from '../src/lib/plans.ts';
import type { ContractProvider, ContractTerms } from '../src/types/domain.ts';
import { COMMON_TERMS, DATA_ANNEX_TEXT, FEATURE_TERMS, TERMS_TEXT, TERMS_VERSION } from './contractTermText.ts';

const brl = (value: number) => `R$ ${value.toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+,)/g, '.')}`;
const list = (lines: string[]) => lines.map((line) => `- ${line}`).join('\n');

function limitLines(selection: PlanSelection): string[] {
  const quotas = computeEffectiveQuotas({ ...selection, status: 'active' });
  return [
    quotas.maxRegisters === -1
      ? 'Caixas abertos ao mesmo tempo: sem limite.'
      : `Caixas abertos ao mesmo tempo: até ${quotas.maxRegisters}, somando todas as lojas da empresa.`,
    quotas.maxUsers === -1
      ? 'Pessoas com acesso ativo: sem limite, com o teto técnico de 500.'
      : `Pessoas com acesso ativo: até ${quotas.maxUsers}, somando todas as lojas da empresa.`,
    `Lojas (CNPJs) na mesma conta: até ${quotas.maxStores}.`,
    quotas.fiscalMonthlyQuota > 0
      ? `Notas autorizadas por mês do calendário, no horário de Brasília: até ${quotas.fiscalMonthlyQuota.toLocaleString('pt-BR')}, somando NFC-e, NF-e e NFS-e de todas as lojas. Devolução e nota cancelada depois de autorizada contam. Nota recusada e nota de teste não contam.`
      : 'Notas fiscais: não incluídas. Dependem do adicional fiscal.',
  ];
}

export function buildContractTerms(selection: PlanSelection, paymentMethod: PlanPaymentMethod, provider: ContractProvider): ContractTerms {
  const quote = quotePlan(selection);
  const quotas = computeEffectiveQuotas({ ...selection, status: 'active' });
  const isAnnual = selection.billingCycle === 'annual';
  const addons = Object.values(ADDON_CATALOG).filter((def) => selection.addons[def.id]);
  const contact = `${provider.contactEmail} ou ${provider.contactPhone}`;
  const values: Record<string, string> = {
    plano: PLAN_CATALOG[selection.planId].name,
    ciclo: isAnnual ? 'anual (12 meses)' : 'mensal (1 mês)',
    valor_mensal: brl(quote.monthlyBrl),
    valor_cobrado: brl(quote.chargeBrl),
    itens: list([...[...quotas.features].map((feature) => FEATURE_TERMS[feature]), ...COMMON_TERMS]),
    limites: list(limitLines(selection)),
    adicionais: addons.length
      ? list(
          addons.map((def) => {
            const qty = selection.addons[def.id] || 0;
            return `${def.name}${qty > 1 ? ` (${qty})` : ''}: ${def.description} ${brl(def.monthlyPriceBrl * qty)} por mês.`;
          }),
        )
      : '- Nenhum.',
    prestador_nome: provider.legalName,
    prestador_documento: formatCpfOrCnpj(provider.document),
    prestador_endereco: provider.address,
    prestador_contato: contact,
    encarregado: provider.privacyContact,
    foro: provider.forum,
  };
  const fill = (text: string) =>
    text.replace(/\{\{(\w+)\}\}/g, (_mark, name: string) => {
      if (!values[name]) throw new Error(`Termo sem o dado "${name}".`);
      return values[name];
    });

  const text = fill(TERMS_TEXT);
  const annex = fill(DATA_ANNEX_TEXT);
  const confirmations = [
    `Li e aceito os Termos de Uso e Contrato de Assinatura. Contrato o plano ${values.plano}, período ${values.ciclo}, com total de ${values.valor_cobrado} cobrado agora.`,
    'Li e aceito o Anexo de Segurança e Proteção de Dados. Entendo que a loja decide sobre os dados dos clientes dela e que o CampoPet trata esses dados por ordem da loja.',
    'Li os pontos em destaque: forma de cobrança, bloqueio depois de 5 dias de atraso, cancelamento, notas que o sistema não emite e limite de responsabilidade. Sei que a loja responde pelos dados fiscais, pelo certificado A1 e pela conferência com o contador.',
    'Tenho 18 anos ou mais e poderes para contratar em nome da empresa informada acima.',
    ...(paymentMethod === 'cartao_recorrente'
      ? [`Autorizo a cobrança automática de ${values.valor_cobrado} no meu cartão a cada período, ${values.ciclo}, até eu cancelar.`]
      : []),
  ];
  const hash = crypto.createHash('sha256').update([TERMS_VERSION, text, annex, ...confirmations].join('\n')).digest('hex');
  return { version: TERMS_VERSION, hash, text, annex, confirmations };
}
