/**
 * Emissão automática e entrada automática de notas: só com a ciência do proprietário da loja.
 * Cada aceite e cada desligamento é um registro novo em `fiscalAutomationConsents`, que ninguém altera nem apaga.
 */
import crypto from 'node:crypto';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { formatCnpj } from '../src/lib/fiscalIdentifiers.ts';
import type { FiscalAutomationTerm, FiscalIssueTriggers } from '../src/types/domain.ts';
import { automationScope, loadFiscalContext, type FiscalContext } from './fiscalContext.ts';
import { FiscalError } from './fiscalErrors.ts';
import { cityUfLabel } from './municipios.ts';
import type { SigningActor } from './routes/storeAccess.ts';

export const CONSENT_VERSION = '2026-12-v4';

export type AutomationKind = 'issue' | 'inbound';

const TRIGGER_TEXT: Record<keyof FiscalIssueTriggers, string> = {
  counter: 'ao concluir a venda no caixa',
  delivery: 'quando o pedido sai para entrega',
  pickup: 'quando o cliente retira o pedido na loja',
};

export function readTriggers(raw: unknown): FiscalIssueTriggers {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof FiscalIssueTriggers, unknown>>;
  return { counter: value.counter !== false, delivery: value.delivery !== false, pickup: value.pickup !== false };
}

/** Texto que o proprietário lê, com os dados da loja dele. O aceite guarda esta cópia exata. */
export function buildAutomationTerm(ctx: FiscalContext, kind: AutomationKind, triggers: FiscalIssueTriggers): FiscalAutomationTerm {
  const store = `${ctx.issuer.razaoSocial || 'loja sem razão social'}, CNPJ ${ctx.issuer.cnpj ? formatCnpj(ctx.issuer.cnpj) : 'não informado'}, em ${ctx.city ? cityUfLabel(ctx.city) : 'município não escolhido'}`;
  const moments = (Object.keys(TRIGGER_TEXT) as (keyof FiscalIssueTriggers)[]).filter((k) => triggers[k]).map((k) => TRIGGER_TEXT[k]);
  const environment = ctx.environment === 'producao' ? 'PRODUÇÃO, com valor fiscal' : 'HOMOLOGAÇÃO, só para testes';
  const paragraphs =
    kind === 'issue'
      ? [
          `Com a emissão automática ligada, o CampoPet envia à SEFAZ as notas da loja ${store}, sem pedir confirmação a cada venda.`,
          `Quando a nota sai: ${moments.join('; ')}.`,
          `Ambiente atual: ${environment}. Em produção, cada nota tem valor fiscal e gera obrigações para a sua empresa.`,
          'As notas usam os dados do cadastro: NCM, tributação, preço e cliente. Confira esses dados com o seu contador. Dado errado gera nota errada.',
          'Nota emitida não se apaga. O cancelamento tem prazo, que depende do tipo de nota e do seu estado. Depois dele, é preciso fazer devolução ou outro ajuste.',
          'Se uma nota falhar, a venda continua valendo e a nota fica em Pendências. Acompanhe essa lista e corrija o que for pedido.',
          'Itens marcados como "Sem NF" não entram na nota. Essa escolha é da loja.',
          'Você pode voltar para a emissão manual quando quiser. As notas já emitidas continuam valendo.',
        ]
      : [
          `O CampoPet busca de hora em hora as notas emitidas contra o CNPJ da loja ${store}, e registra a ciência de cada uma na SEFAZ, sem pedir confirmação.`,
          'A ciência informa ao Fisco que você sabe que a nota existe. Ela não confirma que a compra é sua nem que a mercadoria chegou.',
          'Depois da ciência, a loja precisa confirmar ou recusar a compra em até 90 dias da autorização da nota. Sem resposta, o Fisco pode considerar a compra confirmada. O sistema avisa quando o prazo está acabando, mas não responde por você.',
          'Cada ciência registrada aparece em um aviso, no sistema e nos aparelhos com notificação ligada. Confira se a compra é sua.',
          'Quando o XML completo chega, os produtos das compras comuns entram no estoque. O custo do produto passa a ser o da nota, e a margem é refeita. O que a nota prova sobre os impostos, como o ICMS-ST já pago, vai para o cadastro.',
          'Produto que a loja ainda não tem é cadastrado e fica fora da venda até a loja dar o preço, salvo se o proprietário escolheu vender com a margem dele. Devolução, remessa, bonificação e compra com dúvida ficam para você conferir e lançar.',
          `Ambiente atual: ${environment}.`,
          'Você pode desligar quando quiser. As ciências já registradas continuam valendo.',
        ];
  const confirmations =
    kind === 'issue'
      ? [
          'Li e entendi que as notas serão enviadas em nome da minha empresa sem confirmação a cada venda.',
          'Conferi com meu contador, ou assumo a conferência, dos dados fiscais dos produtos e da loja.',
        ]
      : [
          'Autorizo o registro automático da ciência em nome da minha empresa.',
          'Entendi que preciso confirmar ou recusar cada compra em até 90 dias da autorização da nota.',
        ];
  const text = [...paragraphs, ...confirmations.map((c) => `[x] ${c}`)].join('\n\n');
  return {
    kind,
    version: CONSENT_VERSION,
    paragraphs,
    confirmations,
    hash: crypto.createHash('sha256').update(`${CONSENT_VERSION}\n${text}`).digest('hex'),
    text,
  };
}

/** Confere o aceite: o texto lido é o de agora, tudo foi marcado e há um nome completo. Devolve o nome. */
export function readAcceptance(
  term: { hash: string; confirmations: string[] },
  input: { termHash?: string; confirmations?: unknown; declaredName?: string },
  changedMessage: string,
): string {
  if (input.termHash !== term.hash) throw new FiscalError(409, 'FISCAL_CONSENT_TERM_CHANGED', changedMessage);
  const accepted = Array.isArray(input.confirmations) ? input.confirmations : [];
  if (accepted.length !== term.confirmations.length || accepted.some((a) => a !== true)) {
    throw new FiscalError(422, 'FISCAL_CONSENT_REQUIRED', 'Marque todas as confirmações para continuar.');
  }
  const declaredName = String(input.declaredName || '').replace(/\s+/g, ' ').trim();
  if (!/^\S{2,}(\s+\S+)+$/.test(declaredName)) {
    throw new FiscalError(422, 'FISCAL_CONSENT_NAME_REQUIRED', 'Digite o seu nome completo para registrar o aceite.');
  }
  return declaredName.slice(0, 120);
}

/** Liga ou desliga a rotina. Ligar exige o texto lido por inteiro, aceito pelo proprietário. */
export async function setAutomation(
  db: Firestore,
  input: {
    storeId: string;
    kind: AutomationKind;
    enabled: boolean;
    triggers?: unknown;
    termHash?: string;
    confirmations?: unknown;
    declaredName?: string;
    actor: SigningActor;
  },
): Promise<void> {
  const ctx = await loadFiscalContext(db, input.storeId);
  const { actor, kind } = input;
  const current = ctx.settings.automation?.[kind];
  const storeRef = db.doc(`stores/${input.storeId}`);
  const consentRef = storeRef.collection('fiscalAutomationConsents').doc();
  const now = new Date().toISOString();
  const record: Record<string, unknown> = {
    scope: kind,
    uid: actor.uid,
    email: actor.email,
    role: actor.role,
    ip: actor.ip,
    userAgent: actor.userAgent,
    correlationId: actor.correlationId,
    cnpj: ctx.issuer.cnpj,
    uf: ctx.uf,
    cityCode: ctx.city?.code || '',
    environment: ctx.environment,
    previousConsentId: current?.consentId || '',
    acceptedAt: now,
    createdAt: FieldValue.serverTimestamp(),
  };
  let summary: string;
  let automation: Record<string, unknown>;

  if (!input.enabled) {
    if (!current?.enabled) return;
    Object.assign(record, { action: 'revoked', reason: 'Desligada pela loja.' });
    automation = { enabled: false };
    summary = kind === 'issue' ? 'Emissão automática desligada: as notas voltam a sair manualmente.' : 'Entrada automática de notas desligada.';
  } else {
    // Só quem responde pela empresa assume a ciência; o administrador da plataforma não aceita pelo lojista.
    if (actor.role !== 'admin') {
      throw new FiscalError(403, 'FISCAL_CONSENT_OWNER_ONLY', 'Só o proprietário da loja pode dar a ciência e ligar a rotina automática.');
    }
    const triggers = readTriggers(input.triggers);
    if (kind === 'issue' && !Object.values(triggers).some(Boolean)) {
      throw new FiscalError(422, 'FISCAL_CONSENT_NO_TRIGGER', 'Escolha ao menos um momento para a nota sair sozinha.');
    }
    ctx.gateway.assertReady();
    const term = buildAutomationTerm(ctx, kind, triggers);
    const declaredName = readAcceptance(term, input, 'O texto da ciência mudou. Leia de novo antes de aceitar.');
    Object.assign(record, {
      action: 'granted',
      termVersion: term.version,
      termText: term.text,
      termHash: term.hash,
      declaredName,
      ...(kind === 'issue' ? { triggers, models: ['55', '65'] } : {}),
    });
    automation = {
      enabled: true,
      consentId: consentRef.id,
      scope: automationScope(ctx),
      acceptedByName: declaredName,
      acceptedAt: now,
      ...(kind === 'issue' ? { triggers } : {}),
    };
    summary =
      kind === 'issue'
        ? `Emissão automática ligada com a ciência de ${declaredName} (${ctx.environment}).`
        : `Entrada automática de notas ligada com a ciência de ${declaredName} (${ctx.environment}).`;
  }

  const batch = db.batch();
  batch.create(consentRef, record);
  batch.set(storeRef.collection('settings').doc('fiscal'), { automation: { [kind]: automation }, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  batch.set(storeRef.collection('auditLogs').doc(`aud_${crypto.randomUUID().slice(0, 12)}`), {
    action: `fiscal.automation.${kind}.${input.enabled ? 'on' : 'off'}`,
    entityType: 'fiscalSettings',
    entityId: consentRef.id,
    summary: summary.slice(0, 240),
    actorUid: actor.uid,
    actorEmail: actor.email.slice(0, 160),
    actorRole: actor.role,
    createdAt: FieldValue.serverTimestamp(),
  });
  await batch.commit();
}
