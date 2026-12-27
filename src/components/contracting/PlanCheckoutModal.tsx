import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { createSaasCheckoutViaServer, fetchStoreTerms, type AcceptancePayload } from '../../lib/apiClient.ts';
import { encodeSelection, type PlanPaymentMethod, type PlanSelection } from '../../lib/contracting.ts';
import { AppOperationalError, classifyError } from '../../lib/errorHandling.ts';
import type { BillingInvoice, ContractTerms } from '../../types/domain.ts';
import { AcceptanceForm } from './AcceptanceForm.tsx';
import { OrderTotal, PlanOrder } from './PlanOrder.tsx';
import { ALERT, INNER_BOX, INPUT_LABEL, MAIN_BUTTON, PAGE_TEXT, SOFT_TEXT } from './styles.ts';

interface PlanCheckoutModalProps {
  storeId: string;
  initialSelection: PlanSelection;
  onClose: () => void;
  onOrdered: (invoice: BillingInvoice) => void;
}

const METHODS: Array<{ id: PlanPaymentMethod; label: string; hint: string }> = [
  { id: 'checkout_pro', label: 'Pagamento único', hint: 'Pix, cartão, boleto ou saldo, na página do Mercado Pago. Não renova sozinho.' },
  { id: 'cartao_recorrente', label: 'Cartão com cobrança automática', hint: 'O Mercado Pago cobra a cada período, até você cancelar.' },
];

/** Contratar, renovar ou trocar o plano de uma loja que já usa o sistema. O termo só aparece quando ainda não foi aceito. */
export const PlanCheckoutModal: React.FC<PlanCheckoutModalProps> = ({ storeId, initialSelection, onClose, onOrdered }) => {
  const [selection, setSelection] = useState(initialSelection);
  const [method, setMethod] = useState<PlanPaymentMethod>('checkout_pro');
  const [loaded, setLoaded] = useState<{ key: string; terms: ContractTerms | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const key = `${encodeSelection(selection)}|${method}|${attempt}`;
  const isReady = loaded?.key === key;

  useEffect(() => {
    const closeOnEscape = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);

  useEffect(() => {
    let isStale = false;
    // Cada clique em + ou − muda o texto: espera a pessoa terminar de escolher.
    const timer = setTimeout(() => {
      fetchStoreTerms(storeId, selection, method)
        .then(({ terms }) => !isStale && setLoaded({ key, terms }))
        .catch((err: unknown) => !isStale && setErrorMsg(classifyError(err).userMessage));
    }, 300);
    return () => {
      isStale = true;
      clearTimeout(timer);
    };
  }, [storeId, selection, method, key]);

  const change = (apply: () => void) => {
    setErrorMsg('');
    apply();
  };

  const order = async (acceptance?: AcceptancePayload) => {
    setBusy(true);
    setErrorMsg('');
    try {
      const { planId, billingCycle, addons } = selection;
      const { invoice } = await createSaasCheckoutViaServer({ storeId, targetPlanId: planId, billingCycle, addons, paymentMethod: method, ...acceptance });
      onOrdered(invoice);
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
      if (err instanceof AppOperationalError && err.code === 'TERMS_CHANGED') setAttempt((n) => n + 1);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 sm:p-4" role="dialog" aria-modal="true" aria-label="Contratar o plano">
      <div
        className={`max-h-[94vh] w-full max-w-3xl space-y-5 overflow-y-auto rounded-2xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 dark:border-[#323A27] dark:bg-[#1D2218] ${PAGE_TEXT}`}
      >
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-lg font-bold">Contratar o plano</h2>
          <button type="button" onClick={onClose} aria-label="Fechar" className="rounded-lg p-1.5 hover:bg-[#F1EBDB] dark:hover:bg-[#252B1E] cursor-pointer">
            <X className="h-4 w-4" />
          </button>
        </div>

        <PlanOrder selection={selection} onChange={(next) => change(() => setSelection(next))} />

        <fieldset>
          <legend className={INPUT_LABEL}>Forma de pagamento</legend>
          <div className="mt-1.5 grid gap-2 text-sm sm:grid-cols-2">
            {METHODS.map((option) => (
              <label key={option.id} className={`flex items-start gap-2.5 cursor-pointer ${INNER_BOX}`}>
                <input
                  type="radio"
                  name="pagamento"
                  checked={method === option.id}
                  onChange={() => change(() => setMethod(option.id))}
                  className="mt-0.5 h-4 w-4 shrink-0 accent-[#3D4C20]"
                />
                <span>
                  <span className="font-semibold">{option.label}</span>
                  <span className={`block text-xs ${SOFT_TEXT}`}>{option.hint}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <div className={INNER_BOX}>
          <OrderTotal selection={selection} paymentMethod={method} />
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
    </div>
  );
};
