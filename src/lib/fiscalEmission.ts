import {
  fetchStoredFiscalDocumentViaServer,
  issueFiscalDocViaServer,
  refreshFiscalDocumentStatusViaServer,
} from './apiClient.ts';
import { AppOperationalError } from './errorHandling.ts';
import { isUnansweredLegacyNote } from './fiscalAutomation.ts';
import type { DeliveryFiscalAddress, FiscalDocument, StoreOrder } from '../types/domain.ts';

/** Dados que o operador completa quando o pedido não os trouxe. */
export interface OrderNoteRecipient {
  model: '65' | '55';
  customerName: string;
  customerDocument: string;
  customerAddress: DeliveryFiscalAddress;
}

/**
 * Nota de entrega só é aceita com CPF ou CNPJ e endereço em campos. Depois de uma recusa, os dados abrem de novo
 * para conferência: o erro pode estar neles.
 */
export const needsRecipientReview = (
  order: Pick<StoreOrder, 'fulfillmentType' | 'customerDocument' | 'deliveryFiscalAddress' | 'fiscalDocId' | 'fiscalDocStatus'>,
) => {
  if (order.fulfillmentType !== 'entrega') return false;
  if (order.fiscalDocStatus === 'rejected') return true;
  return !order.fiscalDocId && !(order.customerDocument && order.deliveryFiscalAddress);
};

/** Envio anterior sem resposta e sem como consultar: só o operador pode mandar de novo. */
export async function withResendConfirmation<T>(request: (confirmResend: boolean) => Promise<T>): Promise<T> {
  try {
    return await request(false);
  } catch (err) {
    const needsConfirmation = err instanceof AppOperationalError && err.code === 'FISCAL_RESEND_CONFIRMATION_REQUIRED';
    if (!needsConfirmation || !window.confirm(`${err.userMessage}\n\nReenviar agora?`)) throw err;
    return request(true);
  }
}

/**
 * Nota de um pedido. Se ele já tem nota, consulta primeiro (consulta não gasta a cota do mês);
 * só emite a que não saiu, foi rejeitada ou foi cancelada.
 */
export async function issueOrResumeOrderNote(
  storeId: string,
  order: Pick<StoreOrder, 'id' | 'customerName' | 'noteRecipientName' | 'paymentMethod' | 'fiscalDocId'>,
  recipient?: OrderNoteRecipient,
): Promise<FiscalDocument> {
  const { fiscalDocId } = order;
  if (fiscalDocId) {
    const { document } = await refreshFiscalDocumentStatusViaServer(storeId, fiscalDocId).catch(async (err) => {
      // SEFAZ fora do ar: a nota autorizada ou em processamento continua acessível pelo que está gravado.
      const stored = await fetchStoredFiscalDocumentViaServer(storeId, fiscalDocId).catch(() => null);
      if (stored?.document.status !== 'authorized' && stored?.document.status !== 'processing') throw err;
      return stored;
    });
    // A do serviço antigo não vai se resolver sozinha: segue para o aviso que explica o que conferir.
    if (document.status === 'authorized' || (document.status === 'processing' && !isUnansweredLegacyNote(document))) return document;
  }
  const { document } = await withResendConfirmation((confirmResend) =>
    issueFiscalDocViaServer({
      storeId,
      model: recipient?.model || '65',
      orderOrSaleId: order.id,
      customerName: recipient?.customerName || order.noteRecipientName || order.customerName || 'Consumidor Final',
      customerDocument: recipient?.customerDocument,
      customerAddress: recipient?.customerAddress,
      paymentMethod: order.paymentMethod,
      confirmResend,
    }),
  );
  return document;
}
