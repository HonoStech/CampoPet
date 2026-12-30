/** O que falta para a loja emitir notas. Cada passo fica pronto por um fato conferido aqui, e não por alguém marcar como feito. */
import { isUnansweredLegacyNote } from '../src/lib/fiscalAutomation.ts';
import { formatCnpj } from '../src/lib/fiscalIdentifiers.ts';
import { formatDateBR } from '../src/lib/utils.ts';
import type { FiscalDocument, FiscalSetupStep, SanitizedFiscalConfigDTO } from '../src/types/domain.ts';
import { adminDb } from './firebaseAdmin.ts';
import { loadFiscalContext, toFiscalConfigDTO } from './fiscalContext.ts';

export async function readFiscalSetup(storeId: string): Promise<FiscalSetupStep[]> {
  const ctx = await loadFiscalContext(adminDb, storeId);
  if (ctx.isDemo) return [];
  const config = toFiscalConfigDTO(ctx);
  const notes = adminDb.collection(`stores/${storeId}/fiscalDocuments`);
  const withStatus = (provider: FiscalDocument['provider'], status: FiscalDocument['status']) =>
    notes.where('provider', '==', provider).where('status', '==', status);

  const [authorized, canceled, devices, ...legacy] = await Promise.all([
    withStatus('sefaz', 'authorized').limit(1).get(),
    withStatus('sefaz', 'canceled').limit(1).get(),
    adminDb.collection(`stores/${storeId}/pushDevices`).limit(1).get(),
    withStatus('notaas', 'processing').get(),
    withStatus('notaas', 'pending_contingency').get(),
    withStatus('nnotas', 'processing').get(),
    withStatus('nnotas', 'pending_contingency').get(),
  ]);
  const legacyCount = legacy.flatMap((snap) => snap.docs).filter((d) => isUnansweredLegacyNote(d.data() as FiscalDocument)).length;
  const hasNote = !authorized.empty || !canceled.empty;
  const isInProduction = ctx.environment === 'producao';

  const steps: Array<FiscalSetupStep | false> = [
    {
      id: 'company',
      title: 'Preencher os dados da empresa',
      isDone: config.missingFields.length === 0,
      detail: config.missingFields.length === 0 ? `CNPJ ${formatCnpj(config.cnpj)}, ${config.cityUf}.` : `Falta: ${config.missingFields.join(', ')}.`,
    },
    { id: 'certificate', title: 'Enviar o certificado digital A1', ...describeCertificate(config.certificate) },
    {
      id: 'taxes',
      title: 'Configurar os impostos dos produtos',
      isDone: !config.taxSetupProblem,
      detail:
        config.taxSetupProblem ||
        (config.taxRegime === 'mei'
          ? 'O MEI não precisa configurar: o sistema já usa os códigos dele, CSOSN 102 e CFOP 5102.'
          : 'Tabela confirmada. Os produtos novos entram nela sozinhos.'),
    },
    {
      id: 'test_note',
      title: isInProduction ? 'Emitir a primeira nota' : 'Emitir uma nota de teste',
      isDone: hasNote,
      detail: hasNote
        ? 'A SEFAZ já autorizou nota desta loja pelo sistema.'
        : isInProduction
          ? 'A loja já está em produção: esta nota terá valor fiscal.'
          : 'Em homologação a nota não tem valor fiscal. Emita uma e confira com o contador.',
    },
    {
      id: 'production',
      title: 'Passar para produção',
      isDone: isInProduction,
      detail: isInProduction ? 'As notas têm valor fiscal.' : 'Só o proprietário passa, depois da nota de teste e da conferência do contador.',
    },
    config.taxRegime === 'simples_nacional' && {
      id: 'simples_rates',
      title: 'Informar o IBS e a CBS do Simples',
      isDone: config.simplesRates !== undefined,
      detail: config.simplesRates
        ? `IBS ${config.simplesRates.ibs}% e CBS ${config.simplesRates.cbs}%. Confira quando a faixa da empresa mudar.`
        : 'Obrigatórios nas notas a partir de 01/03/2027. O contador informa as alíquotas efetivas da faixa da empresa.',
    },
    legacyCount > 0 && {
      id: 'legacy_notes',
      title: 'Resolver as notas do serviço antigo',
      isDone: false,
      detail: `${legacyCount === 1 ? '1 nota ficou' : `${legacyCount} notas ficaram`} sem resposta. Informe o que consta no painel dele.`,
    },
    {
      id: 'issue',
      title: 'Ligar a emissão automática',
      isDone: config.automation.issue.enabled,
      isOptional: true,
      detail: config.automation.issue.suspendedReason || 'Pede a ciência do proprietário. Sem ela, alguém escolhe em cada venda.',
    },
    {
      id: 'inbound',
      title: 'Ligar a entrada automática de notas',
      isDone: config.automation.inbound.enabled,
      isOptional: true,
      detail: config.automation.inbound.suspendedReason || 'Pede a ciência do proprietário. Sem ela, alguém confere e lança cada nota.',
    },
    {
      id: 'devices',
      title: 'Receber avisos no celular',
      isDone: !devices.empty,
      isOptional: true,
      detail: devices.empty ? 'Avisa quando chega nota contra o CNPJ da loja. Cada aparelho é ligado uma vez.' : 'Há aparelho da loja recebendo os avisos.',
    },
  ];
  return steps.filter((step) => step !== false);
}

function describeCertificate({ status, validUntil }: SanitizedFiscalConfigDTO['certificate']): Pick<FiscalSetupStep, 'isDone' | 'detail'> {
  switch (status) {
    case 'missing':
      return { isDone: false, detail: 'É o arquivo .pfx ou .p12 da empresa, com a senha. Fica cifrado no servidor.' };
    case 'unreadable':
      return { isDone: false, detail: 'O certificado guardado não abre mais. Envie o arquivo de novo.' };
    case 'expired':
      return { isDone: false, detail: `Venceu em ${formatDateBR(validUntil)}. Envie o novo.` };
    case 'expiring_soon':
      return { isDone: true, detail: `Vence em ${formatDateBR(validUntil)}. Renove antes disso.` };
    case 'valid':
      return { isDone: true, detail: `Vale até ${formatDateBR(validUntil)}.` };
  }
}
