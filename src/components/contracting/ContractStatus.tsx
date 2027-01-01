import React, { useEffect, useState } from 'react';
import { CheckCircle2, Clock, Download, XCircle } from 'lucide-react';
import { confirmSandboxContractViaServer, downloadContractBlob, fetchContract, giveUpContractViaServer } from '../../lib/apiClient.ts';
import { describeAuthorizedCharge } from '../../lib/contracting.ts';
import { AppOperationalError, classifyError } from '../../lib/errorHandling.ts';
import { PLAN_CATALOG } from '../../lib/plans.ts';
import { formatBRL, formatDateTimeBR } from '../../lib/utils.ts';
import type { ContractView, ServiceContract } from '../../types/domain.ts';
import { saveBlob } from '../fiscal/panel.ts';
import { CheckoutLink } from './CheckoutLink.tsx';
import { SupportContact } from './SupportContact.tsx';
import { ALERT, BOX, MAIN_BUTTON, NOTE, PAGE_TEXT, SIDE_BUTTON, SOFT_TEXT } from './styles.ts';

interface ContractStatusProps {
  contractId: string;
  onNewOrder: () => void;
  /** Recarrega o sistema: a conta já é administradora da loja nova. */
  onEnterStore: () => void;
}

const CLOSED_TEXT: Record<NonNullable<ServiceContract['closedReason']>, string> = {
  expired: 'O prazo para pagar terminou. Se nada foi pago, você não deve nada. Se pagou depois do prazo, o valor será devolvido.',
  gave_up: 'Você desistiu deste pedido. Nada foi cobrado.',
  replaced: 'Você abriu outro pedido depois deste.',
  recurrence_canceled: 'A cobrança automática foi cancelada no Mercado Pago antes do primeiro pagamento. Nada foi cobrado.',
  cnpj_in_use: 'Este CNPJ ganhou outra loja no CampoPet enquanto você pagava. O valor pago será devolvido pelo mesmo meio de pagamento.',
  withdrawal: 'Você desistiu da compra. O valor volta pelo mesmo meio de pagamento.',
  refunded: 'O pagamento foi devolvido, e o plano foi encerrado.',
  charged_back: 'O banco devolveu o pagamento depois de uma contestação no cartão, e o plano foi encerrado.',
};

/** O que o Mercado Pago informou sobre a última tentativa de pagamento. */
function describeAttempt({ lastAttempt, cardAuthorizedAt }: ContractView['payment']): string {
  if (cardAuthorizedAt) return describeAuthorizedCharge(lastAttempt?.status);
  if (lastAttempt?.status === 'rejected') return 'O pagamento não foi aprovado e nada foi cobrado. Tente de novo ou escolha outro meio de pagamento.';
  if (lastAttempt?.status === 'cancelled') return 'O Pix ou o boleto anterior venceu. Abra o pagamento de novo para gerar outro.';
  if (lastAttempt?.method === 'ticket') return 'Boleto gerado. A confirmação leva até 3 dias úteis depois que você paga.';
  if (lastAttempt?.method === 'bank_transfer') return 'Pix gerado. Pague pelo aplicativo do banco. A confirmação chega em seguida.';
  if (lastAttempt) return 'O Mercado Pago está analisando o pagamento. A resposta costuma sair em minutos e pode levar até 2 dias úteis.';
  return 'Assim que o Mercado Pago confirmar o pagamento, a loja é criada e esta tela avisa. Você pode fechar e voltar depois.';
}

/** Acompanha o pedido até o pagamento ser confirmado. */
export const ContractStatus: React.FC<ContractStatusProps> = ({ contractId, onNewOrder, onEnterStore }) => {
  const [view, setView] = useState<ContractView | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let isStale = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;
    const check = async () => {
      try {
        const next = await fetchContract(contractId);
        if (isStale) return;
        setView(next.view);
        setErrorMsg('');
        if (next.view.contract.status !== 'awaiting_payment') return;
      } catch (err) {
        if (isStale) return;
        setErrorMsg(classifyError(err).userMessage);
        // Contrato de outra conta não muda com o tempo.
        if (err instanceof AppOperationalError && err.statusCode === 404) return;
      }
      tries += 1;
      timer = setTimeout(check, tries < 50 ? 6_000 : 30_000);
    };
    void check();
    return () => {
      isStale = true;
      clearTimeout(timer);
    };
  }, [contractId]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setErrorMsg('');
    try {
      await action();
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setBusy(false);
    }
  };

  const alert = errorMsg && (
    <p role="alert" className={ALERT}>
      {errorMsg}
    </p>
  );
  if (!view) {
    return (
      <section className={`space-y-3 ${BOX}`}>
        {alert || <p className={`text-sm ${SOFT_TEXT}`}>Consultando o pedido…</p>}
        {errorMsg && (
          <button type="button" onClick={onNewOrder} className={SIDE_BUTTON}>
            Fazer um pedido
          </button>
        )}
      </section>
    );
  }

  const { contract, payment, hasPendingInvite } = view;
  const plan = `Plano ${PLAN_CATALOG[contract.planId].name}, ${contract.billingCycle === 'annual' ? 'anual' : 'mensal'}, ${formatBRL(payment.amountBrl)}`;
  const copyButton = (
    <button
      type="button"
      disabled={busy}
      onClick={() => void run(async () => saveBlob(await downloadContractBlob(contract.id), `contrato-campopet-${contract.id}.pdf`))}
      className={SIDE_BUTTON}
    >
      <Download className="h-4 w-4" />
      Baixar a cópia do contrato
    </button>
  );

  return (
    <section aria-live="polite" className={`space-y-4 text-sm ${BOX} ${PAGE_TEXT}`}>
      {contract.status === 'awaiting_payment' ? (
        <>
          <h2 className="flex items-center gap-2 text-lg font-bold">
            <Clock className="h-5 w-5 shrink-0" />
            Aguardando o pagamento
          </h2>
          <p>
            {plan} · {contract.company.storeName}
          </p>
          <p className={NOTE}>{describeAttempt(payment)}</p>
          {payment.checkoutUrl && payment.checkoutExpiresAt && (
            <p className={`text-xs ${SOFT_TEXT}`}>O link de pagamento vale até {formatDateTimeBR(payment.checkoutExpiresAt)}.</p>
          )}
          {alert}
          <div className="flex flex-wrap gap-2.5">
            <CheckoutLink url={payment.checkoutUrl} className={MAIN_BUTTON} />
            {payment.isSimulated && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void run(async () => setView((await confirmSandboxContractViaServer(contract.id)).view))}
                className={MAIN_BUTTON}
              >
                Confirmar pagamento (simulação)
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (window.confirm('Desistir deste pedido? O link de pagamento deixa de valer.')) {
                  void run(async () => setView((await giveUpContractViaServer(contract.id)).view));
                }
              }}
              className={SIDE_BUTTON}
            >
              Desistir do pedido
            </button>
            {copyButton}
          </div>
        </>
      ) : contract.status === 'active' ? (
        <>
          <h2 className="flex items-center gap-2 text-lg font-bold">
            <CheckCircle2 className="h-5 w-5 shrink-0 text-[#3D4C20] dark:text-[#A9BD78]" />
            Pagamento confirmado
          </h2>
          <p>
            {plan}. A loja {contract.company.storeName} está pronta.
          </p>
          {hasPendingInvite ? (
            <p className={NOTE}>
              Sua conta do Google está ligada a outra loja. Peça a quem administra essa loja para retirar o seu acesso e entre de novo: a loja nova abre
              sozinha.
              <SupportContact />
            </p>
          ) : (
            <p className={NOTE}>
              Para emitir notas, envie o certificado digital A1 no menu Fiscal (NFC-e/NF-e) e confira os dados com o contador. O prazo para desistir da compra aparece em
              Meu Plano &amp; Uso.
            </p>
          )}
          {alert}
          <div className="flex flex-wrap gap-2.5">
            {!hasPendingInvite && (
              <button type="button" onClick={onEnterStore} className={MAIN_BUTTON}>
                Entrar na loja
              </button>
            )}
            {copyButton}
          </div>
        </>
      ) : (
        <>
          <h2 className="flex items-center gap-2 text-lg font-bold">
            <XCircle className="h-5 w-5 shrink-0 text-[#964427] dark:text-[#F0997B]" />
            Pedido encerrado
          </h2>
          <p>{plan}</p>
          <p className={NOTE}>{CLOSED_TEXT[contract.closedReason || 'replaced']}</p>
          {alert}
          <div className="flex flex-wrap gap-2.5">
            <button type="button" onClick={onNewOrder} className={MAIN_BUTTON}>
              Fazer outro pedido
            </button>
            {copyButton}
          </div>
        </>
      )}
    </section>
  );
};
