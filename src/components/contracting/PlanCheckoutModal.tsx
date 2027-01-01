import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { createSaasCheckoutViaServer, fetchStoreTerms, type AcceptancePayload } from '../../lib/apiClient.ts';
import { encodeSelection, type PlanSelection } from '../../lib/contracting.ts';
import { AppOperationalError, classifyError } from '../../lib/errorHandling.ts';
import type { BillingInvoice, ContractTerms } from '../../types/domain.ts';
import { Dialog } from '../Dialog.tsx';
import { AcceptanceForm } from './AcceptanceForm.tsx';
import { PayerEmailField } from './PayerEmailField.tsx';
import { OrderTotal, PlanOrder } from './PlanOrder.tsx';
import { ALERT, INNER_BOX, MAIN_BUTTON } from './styles.ts';

interface PlanCheckoutModalProps {
  storeId: string;
  initialSelection: PlanSelection;
  /** E-mail de quem entrou, sugerido para a cobrança automática. */
  accountEmail: string;
  onClose: () => void;
  onOrdered: (invoice: BillingInvoice) => void;
}

/** Contratar, renovar ou trocar o plano de uma loja que já usa o sistema. O termo só aparece quando ainda não foi aceito. */
export const PlanCheckoutModal: React.FC<PlanCheckoutModalProps> = ({ storeId, initialSelection, accountEmail, onClose, onOrdered }) => {
  const [selection, setSelection] = useState(initialSelection);
  const [payerEmail, setPayerEmail] = useState(accountEmail);
  const [loaded, setLoaded] = useState<{ key: string; terms: ContractTerms | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const key = `${encodeSelection(selection)}|${attempt}`;
  const isReady = loaded?.key === key;

  useEffect(() => {
    let isStale = false;
    // Cada clique em + ou − muda o texto: espera a pessoa terminar de escolher.
    const timer = setTimeout(() => {
      fetchStoreTerms(storeId, selection)
        .then(({ terms }) => !isStale && setLoaded({ key, terms }))
        .catch((err: unknown) => !isStale && setErrorMsg(classifyError(err).userMessage));
    }, 300);
    return () => {
      isStale = true;
      clearTimeout(timer);
    };
  }, [storeId, selection, key]);

  const change = (apply: () => void) => {
    setErrorMsg('');
    apply();
  };

  const order = async (acceptance?: AcceptancePayload) => {
    setBusy(true);
    setErrorMsg('');
    try {
      const { planId, billingCycle, addons } = selection;
      const { invoice } = await createSaasCheckoutViaServer({ storeId, targetPlanId: planId, billingCycle, addons, payerEmail, ...acceptance });
      onOrdered(invoice);
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
      if (err instanceof AppOperationalError && err.code === 'TERMS_CHANGED') setAttempt((n) => n + 1);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog label="Contratar o plano" onClose={onClose} isLocked={busy}>
      <div className="space-y-5 p-5">
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-lg font-bold">Contratar o plano</h2>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label="Fechar"
            className="rounded-lg p-1.5 hover:bg-[#F1EBDB] disabled:opacity-50 dark:hover:bg-[#252B1E] cursor-pointer disabled:cursor-default"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <PlanOrder selection={selection} onChange={(next) => change(() => setSelection(next))} />

        <PayerEmailField selection={selection} value={payerEmail} onChange={setPayerEmail} />

        <div className={INNER_BOX}>
          <OrderTotal selection={selection} />
        </div>

        {isReady && loaded.terms ? (
          <AcceptanceForm key={loaded.terms.hash} terms={loaded.terms} busy={busy} errorMsg={errorMsg} onAccept={(acceptance) => void order(acceptance)} />
        ) : (
          <>
            {errorMsg && (
              <p role="alert" className={ALERT}>
                {errorMsg}
              </p>
            )}
            {!isReady && errorMsg ? (
              <button type="button" onClick={() => change(() => setAttempt((n) => n + 1))} className={`w-full ${MAIN_BUTTON}`}>
                Tentar de novo
              </button>
            ) : (
              <button type="button" disabled={!isReady || busy} onClick={() => void order()} className={`w-full ${MAIN_BUTTON}`}>
                {busy ? 'Abrindo o pagamento…' : isReady ? 'Ir para o pagamento' : 'Preparando os termos…'}
              </button>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
};
