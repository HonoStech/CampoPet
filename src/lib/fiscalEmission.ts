import {
  fetchStoredFiscalDocumentViaServer,
  issueFiscalDocViaServer,
  refreshFiscalDocumentStatusViaServer,
} from './apiClient.ts';
import { AppOperationalError } from './errorHandling.ts';
import type { FiscalDocument, StoreOrder } from '../types/domain.ts';

/** Envio anterior sem resposta e provedor sem consulta por referência: só o operador pode mandar de novo. */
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
  order: Pick<StoreOrder, 'id' | 'customerName' | 'paymentMethod' | 'fiscalDocId'>,
): Promise<FiscalDocument> {
  const { fiscalDocId } = order;
  if (fiscalDocId) {
    const { document } = await refreshFiscalDocumentStatusViaServer(storeId, fiscalDocId).catch(async (err) => {
      // Provedor fora do ar: a nota autorizada ou em processamento continua acessível pelo que está gravado.
      const stored = await fetchStoredFiscalDocumentViaServer(storeId, fiscalDocId).catch(() => null);
      if (stored?.document.status !== 'authorized' && stored?.document.status !== 'processing') throw err;
      return stored;
    });
    if (document.status === 'authorized' || document.status === 'processing') return document;
  }
  const { document } = await withResendConfirmation((confirmResend) =>
    issueFiscalDocViaServer({
      storeId,
      model: '65',
      orderOrSaleId: order.id,
      customerName: order.customerName || 'Consumidor Final',
      paymentMethod: order.paymentMethod,
      confirmResend,
    }),
  );
  return document;
}
