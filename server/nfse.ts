/**
 * Nota de serviço (NFS-e) pelo sistema nacional: banho, tosa, hospedagem e atendimento veterinário.
 * O município define se a loja pode emitir por aqui e a alíquota do ISS; os dois vêm do próprio sistema nacional.
 */
import { GerarDanfseUseCase, gerarIdDps, NFSeCore, NFSeRejectError, NFSeXmlSigner, type DPSProps } from '@brasil-fiscal/nfse';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { isTaxCollected } from '../src/lib/ibsCbsRates.ts';
import { isValidCpfOrCnpj, normalizeCpfOrCnpj } from '../src/lib/fiscalIdentifiers.ts';
import { findPetService, PET_SERVICES, type PetService } from '../src/lib/petServices.ts';
import { formatBRL, roundBrl, todayIsoDate } from '../src/lib/utils.ts';
import type { CityServiceRules, ServiceInvoice } from '../src/types/domain.ts';
import { loadFiscalContext, type FiscalContext } from './fiscalContext.ts';
import { FiscalError } from './fiscalErrors.ts';
import { cityUfLabel } from './municipios.ts';
import { officialText, plainQuotes } from './sefaz/officialText.ts';
import { assertCertificateBelongsToStore, assertCertificateInForce, toCertificateProvider } from './sefaz/certificate.ts';
import { GovConnectionError, nfseTransport } from './sefaz/transport.ts';
import { stripUndefined } from './stripUndefined.ts';
import { xmlFolder } from './zipBuilder.ts';

const SERIE = '1';
const CITY_RULES_TTL_MS = 24 * 60 * 60_000;
const cityRulesCache = new Map<string, { at: number; rules: CityServiceRules }>();

type StoredServiceInvoice = Omit<ServiceInvoice, 'id'> & { xmlContent?: string; cancellationXml?: string };

function invoices(db: Firestore, storeId: string) {
  return db.collection(`stores/${storeId}/serviceInvoices`);
}

/** O arquivo XML não vai para a lista: só no download. */
function toInvoice(id: string, stored: StoredServiceInvoice): ServiceInvoice {
  const { xmlContent: _xml, cancellationXml: _cancellationXml, ...invoice } = stored;
  return { ...invoice, id };
}

const signer = new NFSeXmlSigner();
const xmlSigner: NonNullable<Parameters<typeof NFSeCore.create>[0]['xmlSigner']> = {
  sign: (xml, certificate) => signer.sign(plainQuotes(xml), certificate),
};

function openCore(ctx: FiscalContext): NFSeCore {
  if (!ctx.city) {
    throw new FiscalError(422, 'FISCAL_CITY_REQUIRED', 'Escolha o município da loja no Hub Fiscal antes de emitir nota de serviço.');
  }
  if (!ctx.certificate) {
    throw new FiscalError(409, 'FISCAL_CERTIFICATE_MISSING', 'Envie o certificado A1 da loja no Hub Fiscal antes de emitir nota de serviço.');
  }
  assertCertificateBelongsToStore(ctx.certificate, ctx.issuer.cnpj);
  assertCertificateInForce(ctx.certificate);
  return NFSeCore.create({
    pfx: Buffer.alloc(0),
    senha: '',
    ambiente: ctx.environment,
    codigoMunicipio: ctx.city.code,
    leiaute: '1.02',
    certificate: toCertificateProvider(ctx.certificate),
    xmlSigner,
    transport: nfseTransport(ctx.certificate),
  });
}

function readIssRate(data: unknown): number | null {
  // A resposta traz a alíquota em profundidades diferentes conforme a consulta.
  const search = (value: unknown, depth: number): number | null => {
    if (!value || typeof value !== 'object' || depth > 4) return null;
    for (const [key, inner] of Object.entries(value)) {
      if (
        /^(aliq|aliquota|paliq)$/i.test(key) &&
        (typeof inner === 'number' || (typeof inner === 'string' && inner.trim() !== ''))
      ) {
        const rate = Number(inner);
        if (Number.isFinite(rate)) return rate;
      }
      const nested = search(inner, depth + 1);
      if (nested !== null) return nested;
    }
    return null;
  };
  return search(data, 0);
}

/** Regras do município da loja, guardadas por um dia. */
export async function getCityServiceRules(db: Firestore, storeId: string): Promise<CityServiceRules> {
  const ctx = await loadFiscalContext(db, storeId);
  if (ctx.isDemo) {
    return { cityUf: ctx.city ? cityUfLabel(ctx.city) : '', blockedReason: '', services: PET_SERVICES.map((s) => ({ key: s.key, issRate: 5 })) };
  }
  return loadCityRules(ctx, openCore(ctx));
}

async function loadCityRules(ctx: FiscalContext, core: NFSeCore): Promise<CityServiceRules> {
  const cityCode = ctx.city?.code || '';
  const cityUf = ctx.city ? cityUfLabel(ctx.city) : '';
  const cacheKey = [ctx.environment, cityCode, ctx.taxRegime].join('|');
  const cached = cityRulesCache.get(cacheKey);
  if (cached && Date.now() - cached.at < CITY_RULES_TTL_MS) return cached.rules;

  const params = core.parametrosMunicipais;
  const codes = [...new Set(PET_SERVICES.map((s) => s.code))];
  try {
    const [agreement, ...rates] = await Promise.all([
      params.convenio(cityCode),
      ...codes.map((code) => params.aliquota(cityCode, `${code}000`, todayIsoDate())),
    ]);
    const rateByCode = new Map(codes.map((code, i) => [code, rates[i].encontrado ? readIssRate(rates[i].dados) : null]));
    // Simples (Resolução CGSN 191/2026) e MEI emitem pelo nacional; no regime regular, quem decide é o município.
    const isAccepted = ctx.taxRegime !== 'regime_regular' || agreement.dados?.aderenteEmissorNacional === 1;
    const rules: CityServiceRules = {
      cityUf,
      blockedReason: isAccepted
        ? ''
        : `${cityUf} não usa o emissor nacional para empresas do regime regular. Emita a nota de serviço no sistema da prefeitura.`,
      services: PET_SERVICES.map((s) => ({ key: s.key, issRate: rateByCode.get(s.code) ?? null })),
    };
    cityRulesCache.set(cacheKey, { at: Date.now(), rules });
    return rules;
  } catch (err) {
    throw toNfseError(err);
  }
}

function toNfseError(err: unknown): FiscalError {
  if (err instanceof FiscalError) return err;
  if (err instanceof NFSeRejectError) {
    const [first] = err.erros;
    const detail = [first?.descricao, first?.complemento].filter(Boolean).join(' ');
    return new FiscalError(422, 'FISCAL_NFSE_REJECTED', detail || `O sistema nacional recusou o pedido (HTTP ${err.statusCode}).`, {
      sefazCode: first?.codigo || '',
      sefazMessage: detail,
    });
  }
  return new FiscalError(502, 'FISCAL_NFSE_INVALID_REPLY', 'O sistema nacional de NFS-e respondeu de um jeito que o CampoPet não entendeu.', {
    recoverable: true,
  });
}

export interface IssueServiceInput {
  storeId: string;
  /** Escolhido pela tela: repetir o mesmo envio não gera outra nota. */
  requestId: string;
  serviceKey: string;
  description: string;
  totalBrl: number;
  customerName: string;
  customerDocument: string;
  customerEmail: string;
}

/** Alíquota inicial do Anexo III do Simples Nacional (LC 123/2006) para serviços pet/veterinários quando não houver taxa específica. */
const DEFAULT_SIMPLES_SERVICE_TAX_PERCENT = 6;
/** Carga federal aproximada de serviços no lucro presumido (Lei 12.741/2012) quando não houver tabela IBPT cadastrada. */
const DEFAULT_REGULAR_FEDERAL_TAX_PERCENT = 13.45;
const EMAIL_PATTERN = /^[!-ÿ]+@[!-ÿ]+\.[!-ÿ]+$/;

function sanitizeEmail(raw: string): string | undefined {
  const cleaned = officialText(raw).trim();
  if (!cleaned) return undefined;
  if (cleaned.length > 80 || /\s/.test(cleaned) || !EMAIL_PATTERN.test(cleaned)) {
    throw new FiscalError(422, 'FISCAL_SERVICE_EMAIL', 'E-mail do cliente inválido (máximo 80 caracteres, sem espaços).');
  }
  return cleaned;
}

function buildTotTribValores(ctx: FiscalContext, issRate: number | null) {
  // MEI (opSimpNac = 2) usa o padrão indTotTrib = 0; ME/EPP (opSimpNac = 3) nunca pode enviar indTotTrib (rejeição E0712).
  if (ctx.taxRegime === 'mei') return {};
  if (ctx.taxRegime === 'simples_nacional') {
    return { percentualTotalTributosSN: DEFAULT_SIMPLES_SERVICE_TAX_PERCENT };
  }
  const municipal = issRate !== null && issRate >= 0 && issRate <= 10 ? issRate : 5;
  return {
    totalTributosPercentuais: {
      federal: DEFAULT_REGULAR_FEDERAL_TAX_PERCENT,
      estadual: 0,
      municipal,
    },
  };
}

function buildDps(
  ctx: FiscalContext,
  service: PetService,
  input: IssueServiceInput,
  number: number,
  date: string,
  issRate: number | null,
): DPSProps {
  const document = normalizeCpfOrCnpj(input.customerDocument);
  const { issuer } = ctx;
  const municipalRegistration = String(ctx.settings.municipalRegistration || '').trim();
  const isRegular = ctx.taxRegime === 'regime_regular';
  const phoneDigits = (issuer.address.telefone || '').replace(/\D/g, '');
  const phone = phoneDigits.length >= 6 && phoneDigits.length <= 20 ? phoneDigits : undefined;
  return {
    serie: SERIE,
    numero: number,
    competencia: date,
    prestador: {
      cnpj: issuer.cnpj,
      inscricaoMunicipal: municipalRegistration || undefined,
      telefone: phone,
      optanteSimplesNacional: isRegular ? 1 : ctx.taxRegime === 'mei' ? 2 : 3,
      regimeApuracaoSN: ctx.taxRegime === 'simples_nacional' ? 1 : undefined,
      regimeEspecialTributacao: 0,
    },
    tomador: document
      ? {
          ...(document.length === 14 ? { cnpj: document } : { cpf: document }),
          nome: input.customerName,
          email: input.customerEmail || undefined,
        }
      : undefined,
    servico: {
      codigoMunicipioPrestacao: ctx.city?.code,
      codigoTributacaoNacional: service.code,
      codigoNbs: service.nbs,
      descricao: input.description,
    },
    valores: {
      valorServico: input.totalBrl,
      tributacaoISSQN: 1,
      retencaoISSQN: 1,
      ...buildTotTribValores(ctx, issRate),
    },
    ibsCbs: isRegular
      ? {
          finNFSe: '0',
          indDest: 0,
          cIndOp: '050101',
          cst: service.cst,
          cClassTrib: service.cClassTrib,
          indicadorConsumidorFinal: document.length === 14 ? 0 : 1,
        }
      : undefined,
  };
}

export async function issueServiceInvoice(db: Firestore, input: IssueServiceInput): Promise<ServiceInvoice> {
  const service = findPetService(input.serviceKey);
  const description = officialText(input.description).slice(0, 1000).trim();
  const totalBrl = roundBrl(Number(input.totalBrl));
  const customerName = officialText(input.customerName).slice(0, 150).trim();
  const customerEmail = sanitizeEmail(input.customerEmail || '') || '';
  if (!service) throw new FiscalError(422, 'FISCAL_SERVICE_INVALID', 'Escolha o serviço na lista.');
  if (description.length < 3) throw new FiscalError(422, 'FISCAL_SERVICE_DESCRIPTION', 'Descreva o serviço prestado.');
  if (!(totalBrl > 0) || totalBrl > 1_000_000) throw new FiscalError(422, 'FISCAL_SERVICE_VALUE', 'Informe o valor do serviço.');
  if (input.customerDocument && !isValidCpfOrCnpj(input.customerDocument)) {
    throw new FiscalError(422, 'INVALID_RECIPIENT_DOCUMENT', 'CPF ou CNPJ do cliente inválido.');
  }
  if (input.customerDocument && customerName.length < 2) {
    throw new FiscalError(422, 'FISCAL_RECIPIENT_REQUIRED', 'Informe o nome do cliente.');
  }

  const ref = invoices(db, input.storeId).doc(input.requestId);
  const assertSameRequest = (known: ServiceInvoice | StoredServiceInvoice) => {
    const isSame =
      known.serviceKey === service.key &&
      known.description === description &&
      known.totalBrl === totalBrl &&
      known.customerName === customerName &&
      known.customerDocument === normalizeCpfOrCnpj(input.customerDocument);
    if (!isSame) {
      throw new FiscalError(409, 'FISCAL_NFSE_REQUEST_REUSED', 'Este envio já foi usado em outra nota de serviço. Recarregue a página e emita de novo.');
    }
  };
  const known = (await ref.get()).data() as StoredServiceInvoice | undefined;
  if (known) {
    assertSameRequest(known);
    return known.status === 'processing' ? checkServiceInvoice(db, input.storeId, ref.id) : toInvoice(ref.id, known);
  }

  const ctx = await loadFiscalContext(db, input.storeId);
  if (ctx.settings.emissionPaused) throw new FiscalError(409, 'FISCAL_EMISSION_PAUSED', 'A emissão de notas está pausada no Hub Fiscal.');
  if (ctx.taxRegime === 'simples_nacional' && isTaxCollected(todayIsoDate())) {
    throw new FiscalError(
      409,
      'FISCAL_NFSE_LAYOUT_PENDING',
      'Desde 01/03/2027 a nota de serviço do Simples precisa informar IBS e CBS, e o leiaute que o sistema usa ainda não tem esses campos. Emita pelo site nfse.gov.br.',
    );
  }
  const core = ctx.isDemo ? null : openCore(ctx);
  let issRate: number | null = null;
  if (core) {
    const cityRules = await loadCityRules(ctx, core);
    if (cityRules.blockedReason) throw new FiscalError(409, 'FISCAL_NFSE_CITY_LOCAL', cityRules.blockedReason);
    issRate = cityRules.services.find((s) => s.key === service.key)?.issRate ?? null;
  }

  const date = todayIsoDate();
  const settingsRef = db.doc(`stores/${input.storeId}/settings/fiscal`);
  const counter = ctx.environment === 'producao' ? 'nfseNextNumber' : 'nfseNextNumberTest';
  // O número e a identificação ficam gravados antes do envio: é com eles que um envio sem resposta é conferido.
  const draft = await db.runTransaction(async (tx) => {
    const [settingsSnap, existing] = await tx.getAll(settingsRef, ref);
    if (existing.exists) return null;
    const number = Math.max(1, Number(settingsSnap.data()?.[counter]) || 1);
    const invoice: StoredServiceInvoice = {
      status: 'processing',
      environment: ctx.isDemo ? 'simulator' : ctx.environment === 'producao' ? 'production' : 'homologation',
      serie: SERIE,
      number,
      dpsId: gerarIdDps({
        codigoMunicipio: ctx.city?.code || '',
        tipoInscricao: 2,
        documento: ctx.issuer.cnpj,
        serie: SERIE,
        numeroDps: number,
      }),
      accessKey: '',
      serviceKey: service.key,
      serviceName: service.name,
      serviceCode: service.code,
      description,
      customerName,
      customerDocument: normalizeCpfOrCnpj(input.customerDocument),
      cityCode: ctx.city?.code || '',
      cityUf: ctx.city ? cityUfLabel(ctx.city) : '',
      totalBrl,
      message: '',
      errorCode: '',
      issuedAt: new Date().toISOString(),
    };
    tx.set(settingsRef, { [counter]: number + 1 }, { merge: true });
    tx.set(ref, { ...stripUndefined(invoice), createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
    return invoice;
  });
  if (!draft) {
    // Outro pedido com a mesma identificação chegou antes.
    const first = await getServiceInvoice(db, input.storeId, ref.id);
    assertSameRequest(first);
    return first;
  }

  if (!core) return settle(ref, { status: 'authorized', message: 'Nota de demonstração, sem valor fiscal.' });
  try {
    const sent = await core.emitir(
      buildDps(ctx, service, { ...input, description, totalBrl, customerName, customerEmail }, draft.number, date, issRate),
    );
    return await settle(ref, { status: 'authorized', accessKey: sent.chaveAcesso, xmlContent: sent.xmlNfse });
  } catch (err) {
    const failure = toNfseError(err);
    // Sem resposta clara, a nota pode existir: fica pendente até a consulta pela identificação da DPS.
    const isAmbiguous = failure.recoverable && !(err instanceof GovConnectionError && !err.sent);
    return settle(ref, {
      status: isAmbiguous ? 'processing' : 'rejected',
      message: failure.message.slice(0, 400),
      errorCode: failure.sefazCode || failure.code,
    });
  }
}

/** Situações que podem suceder cada uma. Uma resposta atrasada não desfaz o que já foi confirmado depois dela. */
const NEXT_STATUS: Record<ServiceInvoice['status'], ServiceInvoice['status'][]> = {
  processing: ['processing', 'authorized', 'rejected', 'canceled'],
  rejected: ['authorized'],
  authorized: ['canceled'],
  canceled: [],
};

/** Grava o resultado e devolve a nota como ficou. */
async function settle(
  ref: FirebaseFirestore.DocumentReference,
  changes: Partial<StoredServiceInvoice> & Pick<StoredServiceInvoice, 'status'>,
): Promise<ServiceInvoice> {
  const invoice = await ref.firestore.runTransaction(async (tx) => {
    const current = readStored(await tx.get(ref));
    if (!NEXT_STATUS[current.status].includes(changes.status)) return current;
    tx.set(ref, { ...stripUndefined(changes), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    return { ...current, ...changes };
  });
  return toInvoice(ref.id, invoice);
}

function readStored(snap: FirebaseFirestore.DocumentSnapshot): StoredServiceInvoice {
  if (!snap.exists) throw new FiscalError(404, 'FISCAL_DOCUMENT_NOT_FOUND', 'Nota de serviço não encontrada.');
  const { createdAt: _createdAt, updatedAt: _updatedAt, ...invoice } = snap.data() as StoredServiceInvoice & Record<string, unknown>;
  return invoice as StoredServiceInvoice;
}

async function readInvoice(db: Firestore, storeId: string, id: string) {
  const ref = invoices(db, storeId).doc(id);
  return { ref, invoice: readStored(await ref.get()) };
}

export async function hasServiceInvoice(db: Firestore, storeId: string, id: string): Promise<boolean> {
  return (await invoices(db, storeId).doc(id).get()).exists;
}

export async function getServiceInvoice(db: Firestore, storeId: string, id: string): Promise<ServiceInvoice> {
  const { invoice } = await readInvoice(db, storeId, id);
  return toInvoice(id, invoice);
}

export async function listServiceInvoices(db: Firestore, storeId: string): Promise<ServiceInvoice[]> {
  const snap = await invoices(db, storeId).orderBy('issuedAt', 'desc').limit(100).get();
  return snap.docs.map((d) => toInvoice(d.id, readStored(d)));
}

/** Pergunta ao sistema nacional se o envio sem resposta virou nota. */
export async function checkServiceInvoice(db: Firestore, storeId: string, id: string): Promise<ServiceInvoice> {
  const { ref, invoice } = await readInvoice(db, storeId, id);
  if (invoice.status !== 'processing') return toInvoice(id, invoice);
  const ctx = await loadFiscalContext(db, storeId);
  if ((ctx.environment === 'producao') !== (invoice.environment === 'production')) {
    throw new FiscalError(
      409,
      'FISCAL_ENVIRONMENT_MISMATCH',
      `Esta nota foi enviada em ${invoice.environment === 'production' ? 'produção' : 'homologação'}. Volte a loja para esse ambiente e consulte de novo.`,
    );
  }
  const core = openCore(ctx);
  try {
    // A consulta recebe a identificação sem o prefixo "DPS".
    const found = await core.consultarPorDps(invoice.dpsId.replace(/^DPS/, ''));
    if (!found.encontrada) {
      const isRecent = Date.now() - Date.parse(invoice.issuedAt) < 2 * 60_000;
      if (isRecent) return toInvoice(id, invoice);
      return await settle(ref, { status: 'rejected', message: 'O envio não chegou ao sistema nacional. Emita de novo.', errorCode: 'FISCAL_NFSE_NOT_FOUND' });
    }
    const note = await core.consultar(found.chaveAcesso);
    if (!note.encontrada || !note.xmlNfse) {
      // Consistência eventual no ADN: mantém em processamento com a chave encontrada para baixar o XML na próxima consulta.
      return await settle(ref, { status: 'processing', accessKey: found.chaveAcesso, message: '', errorCode: '' });
    }
    return await settle(ref, { status: 'authorized', accessKey: found.chaveAcesso, xmlContent: note.xmlNfse, message: '', errorCode: '' });
  } catch (err) {
    throw toNfseError(err);
  }
}

export async function cancelServiceInvoice(
  db: Firestore,
  input: { storeId: string; id: string; reasonCode: number; reason: string },
): Promise<ServiceInvoice> {
  const { ref, invoice } = await readInvoice(db, input.storeId, input.id);
  // O evento é assinado dentro da biblioteca, onde aspas invalidariam a assinatura.
  const reason = officialText(input.reason).replace(/"/g, '').replace(/'/g, '´');
  if (invoice.status === 'canceled') return toInvoice(input.id, invoice);
  if (invoice.status !== 'authorized') throw new FiscalError(409, 'FISCAL_CANCEL_NOT_ALLOWED', 'Só dá para cancelar uma nota de serviço autorizada.');
  if (reason.length < 15 || reason.length > 255) {
    throw new FiscalError(422, 'FISCAL_CANCEL_REASON', 'Escreva o motivo do cancelamento com 15 a 255 letras.');
  }
  const ctx = await loadFiscalContext(db, input.storeId);
  const canceled = { status: 'canceled' as const, canceledAt: new Date().toISOString(), message: `Cancelada: ${reason}`.slice(0, 400) };
  if (invoice.environment === 'simulator') return settle(ref, canceled);
  if ((ctx.environment === 'producao') !== (invoice.environment === 'production')) {
    throw new FiscalError(409, 'FISCAL_ENVIRONMENT_MISMATCH', 'Esta nota foi emitida em outro ambiente. Volte para ele antes de cancelar.');
  }
  const core = openCore(ctx);
  try {
    const result = await core.cancelar({
      chaveAcesso: invoice.accessKey,
      cMotivo: input.reasonCode === 1 || input.reasonCode === 2 ? input.reasonCode : 9,
      xMotivo: reason,
      autorCnpj: ctx.issuer.cnpj,
    });
    return await settle(ref, { ...canceled, cancellationXml: result.xmlEvento });
  } catch (err) {
    const failure = toNfseError(err);
    if (failure.sefazCode === 'E0822') {
      throw new FiscalError(409, 'FISCAL_CANCEL_EXPIRED', `O prazo de cancelamento definido por ${invoice.cityUf} acabou. Peça a análise na prefeitura.`);
    }
    // O cancelamento anterior pode ter valido e só a resposta se perdido: quem diz é a lista de eventos da nota.
    if (failure.code === 'FISCAL_NFSE_REJECTED') {
      const { eventos } = await core.consultarEventos(invoice.accessKey).catch(() => ({ eventos: [] as string[] }));
      const registered = eventos.find((xml) => /<e101101[\s>]/.test(xml));
      if (registered) return settle(ref, { ...canceled, cancellationXml: registered });
    }
    throw failure;
  }
}

export async function downloadServiceInvoice(
  db: Firestore,
  storeId: string,
  id: string,
  kind: 'xml' | 'pdf',
): Promise<{ contentType: string; filename: string; buffer: Buffer }> {
  const { invoice } = await readInvoice(db, storeId, id);
  if (!invoice.xmlContent) throw new FiscalError(404, 'FISCAL_XML_UNAVAILABLE', 'Esta nota de serviço ainda não tem XML autorizado.');
  const filename = `nfse-${invoice.accessKey || id}.${kind}`;
  if (kind === 'xml') {
    return { contentType: 'application/xml; charset=utf-8', filename, buffer: Buffer.from(invoice.xmlContent, 'utf8') };
  }
  // O PDF sai do XML guardado: a nota antiga continua disponível com o certificado vencido ou removido.
  const buffer = await new GerarDanfseUseCase().execute(invoice.xmlContent, invoice.status === 'canceled' ? { cancelada: true } : undefined);
  return { contentType: 'application/pdf', filename, buffer };
}

/** Arquivos das notas de serviço da competência, para o pacote mensal do contador. */
export async function listServiceInvoiceXmls(
  db: Firestore,
  storeId: string,
  isInMonth: (issuedAt: string) => boolean,
  range?: { startIso: string; endIso: string },
): Promise<{ name: string; content: string }[]> {
  const baseQuery = invoices(db, storeId);
  const snap = await (
    range
      ? baseQuery.where('issuedAt', '>=', range.startIso).where('issuedAt', '<', range.endIso)
      : baseQuery
  ).get();
  return snap.docs
    .map((d) => d.data() as StoredServiceInvoice)
    .filter((n) => n.xmlContent && isInMonth(n.issuedAt))
    .flatMap((n) => {
      const base = `${xmlFolder(n.environment)}nfse_num${n.number}_${n.accessKey}`;
      return [
        { name: `${base}.xml`, content: n.xmlContent || '' },
        ...(n.cancellationXml ? [{ name: `${base}_cancelamento.xml`, content: n.cancellationXml }] : []),
      ];
    });
}

export const serviceInvoiceSummary = (invoice: ServiceInvoice) =>
  `NFS-e nº ${invoice.number} · ${invoice.serviceName} · ${formatBRL(invoice.totalBrl)} · ${invoice.status}`;
