import React, { useEffect, useState } from 'react';
import {
  Barcode,
  CheckCircle2,
  Clock,
  Copy,
  CreditCard,
  ExternalLink,
  QrCode,
  ShieldCheck,
  Truck,
  X,
} from 'lucide-react';
import { formatBRL } from '../lib/utils.ts';
import type { UnifiedCheckoutIntentResponse } from '../types/domain.ts';

interface DynamicCheckoutModalProps {
  intent: UnifiedCheckoutIntentResponse | null;
  polling: boolean;
  busy: boolean;
  errorMsg: string | null;
  onSimulatePaid?: () => void;
  onClose: () => void;
}

export const DynamicCheckoutModal: React.FC<DynamicCheckoutModalProps> = ({
  intent,
  polling,
  busy,
  errorMsg,
  onSimulatePaid,
  onClose,
}) => {
  const [copied, setCopied] = useState(false);
  const [remainingSec, setRemainingSec] = useState<number>(0);

  useEffect(() => {
    if (!intent?.pix?.expiresAt) return;
    const compute = () => {
      const diff = Math.max(0, Math.floor((new Date(intent.pix!.expiresAt).getTime() - Date.now()) / 1000));
      setRemainingSec(diff);
    };
    compute();
    const t = window.setInterval(compute, 1000);
    return () => window.clearInterval(t);
  }, [intent?.pix?.expiresAt]);

  if (!intent) return null;

  const handleCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // fallback silencioso
    }
  };

  const mins = String(Math.floor(remainingSec / 60)).padStart(2, '0');
  const secs = String(remainingSec % 60).padStart(2, '0');

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs">
      <div className="w-full max-w-md rounded-2xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 shadow-2xl space-y-4">
        <div className="flex items-start justify-between gap-3 border-b border-[#DFD6BE] pb-3">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-wide text-[#5B673D]">
              Checkout Seguro · {intent.providerName}
            </p>
            <h3 className="text-base font-bold text-[#2C3618]">
              Pedido {intent.orderNumber || intent.orderId}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[#5B673D] hover:bg-[#EFE9D8] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Valor consolidado no servidor */}
        <div className="rounded-xl bg-[#F7F3E7] p-3.5 flex items-center justify-between">
          <div>
            <p className="text-[11px] text-[#5B673D]">Total a pagar</p>
            <p className="text-lg font-extrabold text-[#2C3618] tabular-nums">
              {formatBRL(intent.amountBrl)}
            </p>
            {intent.discountBrl > 0 && (
              <p className="text-[11px] font-semibold text-emerald-700">
                Inclui desconto de {formatBRL(intent.discountBrl)}
              </p>
            )}
          </div>
          <span
            className={`rounded-lg px-2.5 py-1 text-xs font-bold ${
              intent.status === 'paid'
                ? 'bg-emerald-100 text-emerald-800'
                : 'bg-amber-100 text-amber-800'
            }`}
          >
            {intent.status === 'paid'
              ? 'Pagamento Confirmado'
              : intent.status === 'pending'
                ? 'Aguardando Pagamento'
                : 'Cobrança Encerrada'}
          </span>
        </div>

        {errorMsg && (
          <div className="rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-800">
            {errorMsg}
          </div>
        )}

        {intent.status === 'paid' ? (
          <div className="rounded-xl border border-emerald-300 bg-emerald-50 p-5 text-center space-y-2">
            <CheckCircle2 className="mx-auto h-10 w-10 text-emerald-600" />
            <p className="text-sm font-bold text-emerald-900">Pagamento confirmado com sucesso!</p>
            <p className="text-xs text-emerald-800">
              A loja já recebeu a confirmação e seu pedido entrou em preparo.
            </p>
            <button
              type="button"
              onClick={onClose}
              className="mt-2 w-full rounded-xl bg-[#3D4C20] py-2.5 text-xs font-semibold text-white cursor-pointer"
            >
              Acompanhar meu pedido
            </button>
          </div>
        ) : intent.status !== 'pending' ? (
          <div className="rounded-xl border border-rose-300 bg-rose-50 p-4 text-center text-xs text-rose-900">
            Esta cobrança não vale mais. Feche esta janela e gere uma nova em Meus Pedidos.
          </div>
        ) : (
          <>
            {/* Agências que recebem Pix e boleto em página própria */}
            {(intent.method === 'pix' || intent.method === 'boleto') &&
              !intent.pix &&
              !intent.boleto &&
              intent.redirectUrl && (
                <a
                  href={intent.redirectUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-[#3D4C20] py-2.5 text-xs font-semibold text-white hover:bg-[#2F3B18]"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Pagar em {intent.providerName}
                </a>
              )}

            {/* PIX */}
            {intent.method === 'pix' && intent.pix && (
              <div className="space-y-3">
                <div className="flex items-center justify-between text-xs text-[#4E5C2E]">
                  <span className="flex items-center gap-1.5 font-semibold">
                    <QrCode className="h-4 w-4 text-[#3D4C20]" />
                    Pix Copia e Cola
                  </span>
                  <span className="flex items-center gap-1 font-mono text-[11px]">
                    <Clock className="h-3.5 w-3.5" /> Expira em {mins}:{secs}
                  </span>
                </div>

                {intent.pix.qrCodeBase64 && (
                  <div className="flex justify-center rounded-xl border border-[#DFD6BE] bg-white p-3">
                    <img
                      src={
                        intent.pix.qrCodeBase64.startsWith('data:') || intent.pix.qrCodeBase64.startsWith('http')
                          ? intent.pix.qrCodeBase64
                          : `data:image/png;base64,${intent.pix.qrCodeBase64}`
                      }
                      alt="QR Code Pix"
                      className="h-44 w-44 object-contain"
                    />
                  </div>
                )}

                <div className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-2.5 font-mono text-[10px] break-all text-[#2C3618] max-h-24 overflow-y-auto">
                  {intent.pix.qrCodeText}
                </div>

                <button
                  type="button"
                  onClick={() => handleCopy(intent.pix!.qrCodeText)}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-[#3D4C20] py-2.5 text-xs font-semibold text-white hover:bg-[#2F3B18] cursor-pointer"
                >
                  <Copy className="h-3.5 w-3.5" />
                  {copied ? 'Código Pix copiado!' : 'Copiar código Pix Copia e Cola'}
                </button>

                {intent.pix.isManual ? (
                  <p className="text-center text-[11px] text-[#5B673D]">
                    A loja confere o recebimento e libera o pedido. Guarde o comprovante.
                  </p>
                ) : (
                  polling && (
                    <p className="text-center text-[11px] text-[#5B673D]">
                      Verificando confirmação automática com {intent.providerName}...
                    </p>
                  )
                )}
              </div>
            )}

            {/* BOLETO */}
            {intent.method === 'boleto' && intent.boleto && (
              <div className="space-y-3">
                <p className="flex items-center gap-1.5 text-xs font-semibold text-[#2C3618]">
                  <Barcode className="h-4 w-4 text-[#3D4C20]" />
                  Boleto Bancário · Vencimento {intent.boleto.dueDate}
                </p>
                <div className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3 font-mono text-xs break-all text-[#2C3618]">
                  {intent.boleto.digitableLine}
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => handleCopy(intent.boleto!.digitableLine)}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#3D4C20] py-2.5 text-xs font-semibold text-white cursor-pointer"
                  >
                    <Copy className="h-3.5 w-3.5" />
                    {copied ? 'Linha copiada!' : 'Copiar linha digitável'}
                  </button>
                  {intent.boleto.pdfUrl && (
                    <a
                      href={intent.boleto.pdfUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded-xl border border-[#DFD6BE] px-3 py-2.5 text-xs font-semibold text-[#2C3618]"
                    >
                      <ExternalLink className="h-3.5 w-3.5" /> PDF
                    </a>
                  )}
                </div>
              </div>
            )}

            {/* CARTÃO / CHECKOUT HOSPEDADO */}
            {(intent.method === 'credit_card' || intent.method === 'debit_card') && (
              <div className="space-y-3">
                <p className="flex items-center gap-1.5 text-xs font-semibold text-[#2C3618]">
                  <CreditCard className="h-4 w-4 text-[#3D4C20]" />
                  {intent.method === 'credit_card' ? 'Cartão de Crédito' : 'Cartão de Débito'}
                  {intent.card?.installments ? ` (${intent.card.installments}x)` : ''}
                </p>
                <p className="text-xs text-[#5B673D]">
                  {intent.card?.statusDetail || intent.message}
                </p>
                {intent.redirectUrl && (
                  <a
                    href={intent.redirectUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-[#3D4C20] py-2.5 text-xs font-semibold text-white hover:bg-[#2F3B18]"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    Abrir Checkout Seguro ({intent.providerName})
                  </a>
                )}
              </div>
            )}

            {/* PAGAR NA ENTREGA */}
            {intent.method === 'pay_on_delivery' && (
              <div className="rounded-xl border border-[#DFD6BE] bg-[#FAF6EC] p-4 text-center space-y-2">
                <Truck className="mx-auto h-7 w-7 text-[#3D4C20]" />
                <p className="text-xs font-semibold text-[#2C3618]">
                  {intent.message || 'Pedido confirmado para pagamento na entrega ou retirada.'}
                </p>
                <button
                  type="button"
                  onClick={onClose}
                  className="w-full rounded-xl bg-[#3D4C20] py-2 text-xs font-semibold text-white cursor-pointer"
                >
                  Concluir
                </button>
              </div>
            )}

            {/* Botão Sandbox/Demo explícito */}
            {intent.canSimulateSandbox && onSimulatePaid && intent.method !== 'pay_on_delivery' && (
              <button
                type="button"
                disabled={busy}
                onClick={onSimulatePaid}
                className="w-full rounded-xl border border-emerald-400 bg-emerald-50 py-2 text-xs font-semibold text-emerald-900 hover:bg-emerald-100 cursor-pointer"
              >
                {busy ? 'Confirmando...' : 'Simular Pagamento Aprovado (Sandbox / Demo)'}
              </button>
            )}
          </>
        )}

        <p className="flex items-center justify-center gap-1.5 text-[10px] text-[#5B673D]">
          <ShieldCheck className="h-3.5 w-3.5 text-[#3D4C20]" />
          Transação protegida · Seus dados bancários não ficam armazenados no aplicativo.
        </p>
      </div>
    </div>
  );
};
