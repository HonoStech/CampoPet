/** Códigos de resposta da SEFAZ (cStat): o que cada um significa para a nota e o que dizer ao lojista. */
import { descreverCStat, tipoCStat } from '@brasil-fiscal/nfe';
import { FiscalError } from '../fiscalErrors.ts';

/** O que fazer em cada rejeição comum. Os demais códigos usam o texto do manual da SEFAZ. */
const GUIDANCE: Record<string, string> = {
  '203': 'A SEFAZ ainda não liberou esta empresa para emitir. Peça o credenciamento da inscrição estadual no site da SEFAZ do seu estado.',
  '204': 'Esta nota já consta na SEFAZ. Consulte a situação dela.',
  '209': 'A inscrição estadual da loja é inválida. Corrija no Hub Fiscal.',
  '210': 'A inscrição estadual do cliente é inválida. Corrija o cadastro dele.',
  '213': 'O CNPJ do certificado A1 não é o da loja. Instale o certificado desta empresa.',
  '217': 'A nota não consta na SEFAZ.',
  '225': 'O XML não segue o modelo oficial. Confira o cadastro da loja e dos produtos.',
  '230': 'A inscrição estadual da loja não está cadastrada na SEFAZ. Confira o número e o estado no Hub Fiscal.',
  '231': 'A inscrição estadual não pertence ao CNPJ da loja. Corrija no Hub Fiscal.',
  '232': 'O cliente é contribuinte do ICMS: informe a inscrição estadual dele.',
  '233': 'A inscrição estadual do cliente não está cadastrada na SEFAZ. Confira o número.',
  '234': 'A inscrição estadual não pertence ao CNPJ do cliente. Corrija o cadastro dele.',
  '245': 'O CNPJ da loja não está cadastrado na SEFAZ do estado. Confira o CNPJ e o município no Hub Fiscal.',
  '280': 'O certificado A1 é inválido. Instale outro arquivo no Hub Fiscal.',
  '281': 'O certificado A1 está vencido. Instale o certificado renovado no Hub Fiscal.',
  '301': 'Uso denegado: a loja está irregular no cadastro da SEFAZ. Fale com o contador.',
  '302': 'Uso denegado: o cliente está irregular no cadastro da SEFAZ.',
  '303': 'Uso denegado: o cliente não pode operar no estado da loja.',
  '501': 'O prazo para cancelar esta nota acabou. Emita uma nota de devolução.',
  '220': 'O prazo para cancelar esta nota acabou. Emita uma nota de devolução.',
  '539': 'Este número já foi usado em outra nota na SEFAZ. Confira a última nota emitida e ajuste o próximo número no Hub Fiscal.',
  '563': 'Esta faixa de números já está inutilizada na SEFAZ.',
  '573': 'Este evento já foi registrado na SEFAZ.',
  '575': 'Esta nota não é destinada ao CNPJ da loja.',
  '594': 'A SEFAZ já recebeu o limite de respostas para esta nota.',
  '596': 'O prazo acabou: a ciência vale por 10 dias, e a confirmação ou a recusa, por 90 dias depois da autorização da nota.',
  '650': 'O fornecedor cancelou esta nota. Não há o que responder.',
  '651': 'O fornecedor cancelou esta nota. Não há o que responder.',
  '655': 'Esta nota já tem confirmação ou recusa registrada na SEFAZ.',
  '656': 'A SEFAZ bloqueou as consultas por excesso. Aguarde 1 hora.',
  '702': 'A SEFAZ do estado da loja não aceita NFC-e nesta situação. Use a NF-e.',
  '704': 'A NFC-e chegou atrasada à SEFAZ. Emita de novo.',
  '778': 'O NCM do produto não existe na tabela oficial. Corrija o cadastro do produto.',
  '806': 'Falta o CEST do produto com substituição tributária. Corrija o cadastro do produto.',
  '805': 'O estado do cliente não aceita contribuinte isento de inscrição estadual. Confira o cadastro dele.',
  '897': 'A SEFAZ recusou a chave gerada. Emita de novo.',
  '998': 'A SEFAZ deste estado não oferece mais este serviço.',
};

export function mapSefazRejection(cStat?: string | number | null, xMotivo?: string | null): string {
  const code = String(cStat ?? '').trim();
  const reason = String(xMotivo ?? '').trim();
  const guidance = GUIDANCE[code];
  if (guidance) return `${guidance} (SEFAZ ${code}${reason ? `: ${reason}` : ''})`;
  const text = reason || descreverCStat(code)?.mensagem;
  if (code && text) return `A SEFAZ recusou: ${text} (código ${code}).`;
  return text || 'A SEFAZ não aceitou o documento. Confira os dados fiscais da loja e dos produtos.';
}

/** 100 e 150: autorizada no prazo e fora dele. */
export const AUTHORIZED_CODES = new Set(['100', '150']);
/** 101, 151 e 155: cancelada no prazo e fora dele. */
export const CANCELED_CODES = new Set(['101', '151', '155']);
/** Evento registrado; 155 é o cancelamento aceito fora do prazo. */
export const EVENT_CODES = new Set(['135', '136', '155']);
/** Uso denegado: a nota não vale e o número fica gasto. */
export const DENIED_CODES = new Set(['110', '205', '301', '302', '303']);
/** Recusa definitiva da ciência: repetir não muda a resposta. */
export const FINAL_ACKNOWLEDGE_CODES = new Set(['575', '594', '596', '650', '655']);
/** O número não pode ser usado de novo por esta venda. */
export const SPENT_NUMBER_CODES = new Set([...DENIED_CODES, '206', '218', '539', '563']);
/** A SEFAZ respondeu sem processar o pedido: serviço parado, contingência não ativada ou excesso de consultas. */
const NOT_PROCESSED_CODES = new Set(['108', '109', '113', '114', '656']);

export function isServiceUnavailable(code: string): boolean {
  return NOT_PROCESSED_CODES.has(code) || tipoCStat(code) === 'indisponivel';
}

/** Recusa definitiva da SEFAZ: precisa de correção, não de nova tentativa. */
export class SefazRejection extends FiscalError {
  constructor(sefazCode: string, sefazMessage: string, code = 'FISCAL_SEFAZ_REJECTED') {
    super(422, code, mapSefazRejection(sefazCode, sefazMessage), { sefazCode, sefazMessage });
  }
}
