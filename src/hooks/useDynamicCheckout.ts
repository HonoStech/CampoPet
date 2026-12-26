import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createDynamicCheckoutIntentViaServer,
  fetchPublicCheckoutOptions,
  pollCheckoutIntentStatusViaServer,
  simulateDynamicCheckoutPaidViaServer,
} from '../lib/apiClient.ts';
import type {
  PaymentMethodKey,
  StoreCheckoutOptionsDTO,
  UnifiedCheckoutIntentResponse,
} from '../types/domain.ts';

export function useDynamicCheckout(storeId: string) {
  const [options, setOptions] = useState<StoreCheckoutOptionsDTO | null>(null);
  const [loadingOptions, setLoadingOptions] = useState(false);
  const [selectedMethod, setSelectedMethod] = useState<PaymentMethodKey>('pix');
  const [installments, setInstallments] = useState(1);
  const [activeIntent, setActiveIntent] = useState<UnifiedCheckoutIntentResponse | null>(null);
  const [creatingIntent, setCreatingIntent] = useState(false);
  const [pollingStatus, setPollingStatus] = useState(false);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const loadOptions = useCallback(async () => {
    if (!storeId) return;
    setLoadingOptions(true);
    try {
      const res = await fetchPublicCheckoutOptions(storeId);
      setOptions(res.options);
      if (res.options.enabledMethods.length > 0) {
        setSelectedMethod((prev) =>
          res.options.enabledMethods.includes(prev) ? prev : res.options.enabledMethods[0],
        );
      }
    } catch {
      setOptions({
        storeId,
        storeName: 'Loja CampoPet',
        activeProvider: 'custom_pix_manual',
        providerName: 'Pagamento na entrega',
        checkoutMode: 'manual',
        environment: 'production',
        // Sem resposta do servidor não há como saber quais meios a loja aceita.
        enabledMethods: ['pay_on_delivery'],
        maxInstallments: 1,
        pixDiscountPercent: 0,
        recurringDiscountPercent: 0,
        pixExpirationMinutes: 30,
        boletoDaysToExpire: 3,
        allowPayOnDelivery: true,
        isDemo: false,
      });
      setSelectedMethod('pay_on_delivery');
    } finally {
      setLoadingOptions(false);
    }
  }, [storeId]);

  useEffect(() => {
    void loadOptions();
  }, [loadOptions]);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    setPollingStatus(false);
  }, []);

  useEffect(() => () => stopPolling(), [stopPolling]);

  const startPolling = useCallback(
    (intent: UnifiedCheckoutIntentResponse, onPaid?: () => void) => {
      stopPolling();
      if (intent.status === 'paid' || intent.method === 'pay_on_delivery') return;
      setPollingStatus(true);
      // O Pix pode ser pago até o vencimento do QR Code; os demais métodos, em três minutos na tela.
      const stopAt = Math.max(Date.now() + 180_000, intent.pix ? new Date(intent.pix.expiresAt).getTime() + 60_000 : 0);
      pollTimerRef.current = window.setInterval(async () => {
        if (Date.now() > stopAt) {
          stopPolling();
          return;
        }
        try {
          const res = await pollCheckoutIntentStatusViaServer(storeId, intent.intentId);
          if (res.status === 'paid') {
            setActiveIntent((prev) => (prev ? { ...prev, status: 'paid' } : prev));
            stopPolling();
            if (onPaid) onPaid();
          } else if (res.status !== 'pending') {
            setActiveIntent((prev) => (prev ? { ...prev, status: res.status } : prev));
            stopPolling();
          }
        } catch {
          // ignora falha transitória de polling
        }
      }, 3_000);
    },
    [storeId, stopPolling],
  );

  const createIntent = useCallback(
    async (
      params: {
        orderId: string;
        method?: PaymentMethodKey;
        installments?: number;
        payerName?: string;
        payerDocument?: string;
      },
      onPaid?: () => void,
    ): Promise<UnifiedCheckoutIntentResponse> => {
      setCreatingIntent(true);
      setCheckoutError(null);
      try {
        const res = await createDynamicCheckoutIntentViaServer(storeId, {
          orderId: params.orderId,
          method: params.method || selectedMethod,
          installments: params.installments || installments,
          payerName: params.payerName,
          payerDocument: params.payerDocument,
        });
        setActiveIntent(res.intent);
        startPolling(res.intent, onPaid);
        return res.intent;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Erro ao iniciar cobrança.';
        setCheckoutError(msg);
        throw err;
      } finally {
        setCreatingIntent(false);
      }
    },
    [storeId, selectedMethod, installments, startPolling],
  );

  const simulateSandboxPaid = useCallback(
    async (onPaid?: () => void, targetIntent?: UnifiedCheckoutIntentResponse): Promise<boolean> => {
      // Logo após criar a cobrança, `activeIntent` ainda é o valor da renderização anterior.
      const intent = targetIntent || activeIntent;
      if (!intent) return false;
      setCreatingIntent(true);
      setCheckoutError(null);
      try {
        await simulateDynamicCheckoutPaidViaServer(
          storeId,
          intent.intentId,
          intent.orderId,
        );
        setActiveIntent((prev) => (prev ? { ...prev, status: 'paid' } : prev));
        stopPolling();
        if (onPaid) onPaid();
        return true;
      } catch (err) {
        setCheckoutError(err instanceof Error ? err.message : 'Erro ao simular confirmação.');
        return false;
      } finally {
        setCreatingIntent(false);
      }
    },
    [activeIntent, storeId, stopPolling],
  );

  const closeIntent = useCallback(() => {
    stopPolling();
    setActiveIntent(null);
    setCheckoutError(null);
  }, [stopPolling]);

  return {
    options,
    loadingOptions,
    selectedMethod,
    setSelectedMethod,
    installments,
    setInstallments,
    activeIntent,
    creatingIntent,
    pollingStatus,
    checkoutError,
    reloadOptions: loadOptions,
    createIntent,
    simulateSandboxPaid,
    closeIntent,
  };
}
