import { useCallback, useRef, useState } from 'react';
import { emitStoreFiscalDocViaServer } from '../lib/apiClient.ts';
import { AppOperationalError } from '../lib/errorHandling.ts';
import { withResendConfirmation } from '../lib/fiscalEmission.ts';
import type { FiscalDocument } from '../types/domain.ts';

type EmissionPayload = Omit<Parameters<typeof emitStoreFiscalDocViaServer>[2], 'clientTransactionId' | 'confirmResend'>;

interface EmissionAttempt {
  id: string;
  model: '55' | '65';
  payload: EmissionPayload;
  fingerprint: string;
  /** O envio ficou sem resposta: a nota pode ter saído. */
  unresolved: boolean;
}

const STILL_OPEN_CODES = ['FISCAL_RESEND_CONFIRMATION_REQUIRED', 'FISCAL_EMISSION_IN_PROGRESS'];

/** O servidor recusou antes de transmitir, então nenhuma nota ficou em aberto. */
function isRefusedBeforeSending(err: unknown): boolean {
  if (!(err instanceof AppOperationalError)) return false;
  const status = err.statusCode || 0;
  return status >= 400 && status < 500 && !STILL_OPEN_CODES.includes(err.code || '');
}

/**
 * Emissão feita por uma tela: uma nota, uma referência, mesmo com clique repetido ou correção depois de rejeitada.
 * Enquanto um envio está sem resposta, dados diferentes não viram outra nota sem o operador dizer que é outra.
 */
export function useFiscalEmission(storeId: string, prefix: string) {
  const attemptRef = useRef<EmissionAttempt | null>(null);
  const [needsDecision, setNeedsDecision] = useState(false);

  const send = useCallback(
    async (attempt: EmissionAttempt): Promise<FiscalDocument> => {
      attemptRef.current = attempt;
      setNeedsDecision(false);
      const request = (confirmResend: boolean) =>
        emitStoreFiscalDocViaServer(storeId, attempt.model, {
          ...attempt.payload,
          clientTransactionId: attempt.id,
          confirmResend,
        });
      try {
        const { document } = await withResendConfirmation(request);
        attemptRef.current = document.status === 'rejected' ? { ...attempt, unresolved: false } : null;
        return document;
      } catch (err) {
        // 422 é a resposta da SEFAZ para esta referência; outra recusa não diz nada sobre um envio anterior em aberto.
        const isRejection = err instanceof AppOperationalError && err.statusCode === 422;
        attempt.unresolved = isRejection ? false : attempt.unresolved || !isRefusedBeforeSending(err);
        throw err;
      }
    },
    [storeId],
  );

  /** Devolve `null` quando falta o operador decidir sobre o envio anterior. */
  const emit = useCallback(
    async (model: '55' | '65', payload: EmissionPayload): Promise<FiscalDocument | null> => {
      const fingerprint = JSON.stringify([model, payload]);
      const previous = attemptRef.current;
      if (previous?.unresolved && previous.fingerprint !== fingerprint) {
        setNeedsDecision(true);
        return null;
      }
      return send({
        id: previous?.id || `${prefix}_${crypto.randomUUID()}`,
        model,
        payload,
        fingerprint,
        unresolved: previous?.unresolved || false,
      });
    },
    [prefix, send],
  );

  /** Repete o envio anterior com os dados dele: o servidor consulta o provedor e devolve a nota, se ela saiu. */
  const resumePrevious = useCallback(async (): Promise<FiscalDocument | null> => {
    return attemptRef.current ? send(attemptRef.current) : null;
  }, [send]);

  const emitAsNew = useCallback(
    (model: '55' | '65', payload: EmissionPayload) => {
      attemptRef.current = null;
      return emit(model, payload);
    },
    [emit],
  );

  return { emit, resumePrevious, emitAsNew, needsDecision };
}
