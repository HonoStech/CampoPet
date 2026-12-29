/** Dados de entrada da emissão, comuns ao gerador do XML e ao serviço fiscal. */
import type { RegularRegimeIbsCbsItem } from '../src/lib/fiscalAutomation.ts';
import type { FiscalDocumentStatus, InboundDfeDocument, PisCofinsKind, TaxRegime } from '../src/types/domain.ts';

export interface FiscalEmissionItem {
  productId?: string;
  variantId?: string;
  productName?: string;
  label?: string;
  sku?: string;
  name: string;
  ncm: string;
  cfop: string;
  unit: string;
  qty: number;
  unitPrice: number;
  discountBrl?: number;
  itemTotalBrl?: number;
  /** Origem da mercadoria (0 a 8). */
  origin?: string;
  gtin?: string;
  /** CSOSN (Simples) ou CST (regime regular), já convertido para o regime da loja. */
  csosn?: string;
  cest?: string;
  icmsPercent?: number;
  /** Redução da base do ICMS (CST 20), fundo de pobreza (FCP) e código do benefício no estado. */
  icmsReductionPercent?: number;
  fcpPercent?: number;
  cBenef?: string;
  pisPercent?: number;
  cofinsPercent?: number;
  pisCofins?: PisCofinsKind;
  /** Notas e cadastros anteriores à tabela de impostos: equivale a `pisCofins: 'monofasico'`. */
  monofasicoPisCofins?: boolean;
  ibsPercent?: number;
  cbsPercent?: number;
  ibsCbsClass?: string;
  ibsCbs?: RegularRegimeIbsCbsItem;
  /** Versão da tabela de impostos que calculou o item. */
  taxVersion?: number;
  excludeFromFiscal?: boolean;
  /** Na devolução: posição do item na nota original. */
  originalItemNumber?: number;
}

export interface FiscalRecipientAddress {
  logradouro: string;
  numero: string;
  bairro: string;
  /** Código IBGE de 7 dígitos. */
  codigoMunicipio: string;
  cidade: string;
  uf: string;
  cep: string;
}

export interface FiscalEmissionInput {
  externalRef: string;
  model: '55' | '65';
  serie: string;
  number: number;
  customerName: string;
  customerDocument: string;
  customerStateRegistration?: string;
  customerUf?: string;
  customerAddress?: FiscalRecipientAddress;
  /** Mercadoria levada até a casa do cliente. */
  isDelivery?: boolean;
  paymentMethod: string;
  subtotalBrl?: number;
  discountBrl?: number;
  freightBrl?: number;
  additionsBrl?: number;
  totalBrl: number;
  taxRegime?: TaxRegime;
  /** Alíquotas efetivas de IBS e CBS dentro do Simples, informadas pelo contador. */
  simplesRates?: { ibs: number; cbs: number };
  operationNature?: string;
  isReturn?: boolean;
  /** Nota de entrada (tpNF 0): devolução de venda da própria loja. */
  isEntry?: boolean;
  referenceAccessKey?: string;
  /** Em 2027+, a loja optou por excluir IBS e CBS da base do ICMS (ou espelha nota original que os excluiu). */
  excludeIbsCbsFromIcmsBase?: boolean;
  /** Processo judicial ou administrativo citado em infAdFisco quando a loja exclui IBS e CBS da base do ICMS. */
  icmsBaseProcessNumber?: string;
  /** Itens já vêm sem IBS/CBS no preço unitário (ex.: devolução de compra a partir de 01/03/2027). */
  pricesExcludeIbsCbs?: boolean;
  items: FiscalEmissionItem[];
}

/** Emissão fora do caminho normal: 9 = NFC-e sem conexão; 6 e 7 = SEFAZ virtual de contingência. */
export type ContingencyType = 6 | 7 | 9;

/** Nota pronta para envio. Fica gravada antes de sair: é por ela que se descobre o fim de um envio sem resposta. */
export interface PreparedNote {
  accessKey: string;
  signedXml: string;
  issuedAt: string;
  contingency?: ContingencyType;
}

/** Situação da nota na SEFAZ. */
export interface RemoteNote {
  status: FiscalDocumentStatus;
  accessKey: string;
  protocol: string;
  sefazCode: string;
  sefazMessage: string;
  xmlContent: string;
}

export interface FiscalEventResult {
  protocol: string;
  sefazCode: string;
  message: string;
  /** XML do evento com o protocolo da SEFAZ, para guardar junto da nota. */
  xml: string;
}

export interface InboundPage {
  lastNsu: string;
  maxNsu: string;
  documents: InboundDfeDocument[];
  /** Chaves canceladas pelo fornecedor. */
  canceledKeys: string[];
  hasMore: boolean;
  /** A SEFAZ só aceita nova consulta depois deste instante. */
  nextAllowedAtMs: number;
  /** Preenchido quando a SEFAZ bloqueou a consulta: última posição que ela entregou para este CNPJ, a qualquer sistema. */
  blockedNsu: string;
}

export interface FiscalServiceStatus {
  online: boolean;
  code: string;
  message: string;
}

export type ManifestEvent = 'ciencia' | 'confirmacao' | 'desconhecimento' | 'nao_realizada';

/** O que o serviço fiscal precisa dos órgãos do governo. A loja de demonstração tem uma versão local. */
export interface FiscalGateway {
  /** Recusa, antes de gastar numeração, a loja sem cadastro ou certificado em ordem. */
  assertReady(): void;
  prepare(input: FiscalEmissionInput, contingency?: { type: ContingencyType; reason: string }): Promise<PreparedNote>;
  send(note: PreparedNote): Promise<RemoteNote>;
  /** `null` quando a nota não consta na SEFAZ. */
  query(accessKey: string, signedXml?: string): Promise<RemoteNote | null>;
  serviceStatus(model: '55' | '65'): Promise<FiscalServiceStatus>;
  /** Como emitir quando a SEFAZ do estado não responde; `null` quando só resta esperar. */
  contingencyFor(model: '55' | '65'): Promise<ContingencyType | null>;
  cancel(note: { accessKey: string; protocol: string }, reason: string): Promise<FiscalEventResult>;
  correct(accessKey: string, text: string, sequence: number): Promise<FiscalEventResult>;
  inutilize(range: {
    model: '55' | '65';
    serie: string;
    startNumber: number;
    endNumber: number;
    reason: string;
  }): Promise<FiscalEventResult>;
  /** Uma página das notas emitidas contra o CNPJ da loja, depois da posição dada. */
  searchInbound(lastNsu: string): Promise<InboundPage>;
  /** Só o documento desta posição. */
  fetchInbound(nsu: string): Promise<InboundPage>;
  manifest(accessKey: string, event: ManifestEvent, justification?: string): Promise<FiscalEventResult>;
}
