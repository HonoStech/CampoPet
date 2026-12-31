import { formatDocument } from '../lib/fiscalIdentifiers.ts';
import { formatBRL, formatKg, lineTotalBrl } from '../lib/utils.ts';
import type { FiscalDocument } from '../types/domain.ts';

export interface SaleReceiptData {
  orderNumber: string;
  createdAtIso: string;
  customerName: string;
  customerDocument?: string;
  paymentMethod: string;
  items: Array<{ name: string; label: string; qty: number; unitPrice: number; isBulk: boolean }>;
  subtotalBrl: number;
  discountBrl: number;
  totalBrl: number;
  cashReceivedBrl?: number;
  changeBrl?: number;
  offlinePending?: boolean;
  fiscalDoc?: FiscalDocument | null;
  fiscalWarning?: string;
}

interface SaleReceiptProps {
  receipt: SaleReceiptData;
  storeTitle: string;
  storeCnpj?: string;
  storeCityUf?: string;
}

/** O comprovante da venda, como sai na impressora térmica. */
export function SaleReceipt({ receipt, storeTitle, storeCnpj, storeCityUf }: SaleReceiptProps) {
  return (
    <div className="print-thermal space-y-2 font-mono text-xs">
      <div className="border-b border-dashed border-gray-400 pb-2 text-center">
        <p className="text-sm font-bold">{storeTitle}</p>
        {storeCnpj && <p className="text-[11px]">CNPJ: {formatDocument(storeCnpj)}</p>}
        {storeCityUf && <p className="text-[11px]">{storeCityUf}</p>}
        <p className="mt-1 font-bold">COMPROVANTE DE VENDA · {receipt.orderNumber}</p>
        {receipt.offlinePending && (
          <p className="text-[10px] font-bold">
            *** EMITIDO EM MODO OFFLINE (AGUARDANDO SYNC) ***
          </p>
        )}
      </div>

      <div className="space-y-1 border-b border-dashed border-gray-400 pb-2">
        {receipt.items.map((item, idx) => (
          <div key={`${item.name}-${idx}`} className="flex justify-between gap-2">
            <span className="truncate">
              {item.isBulk ? formatKg(item.qty) : `${item.qty}x`} {item.name}
            </span>
            <span className="tabular-nums shrink-0">
              {formatBRL(lineTotalBrl(item.qty, item.unitPrice))}
            </span>
          </div>
        ))}
      </div>

      <div className="space-y-0.5 border-b border-dashed border-gray-400 pb-2">
        <div className="flex justify-between">
          <span>SUBTOTAL</span>
          <span className="tabular-nums">{formatBRL(receipt.subtotalBrl)}</span>
        </div>
        {receipt.discountBrl > 0 && (
          <div className="flex justify-between">
            <span>DESCONTO</span>
            <span className="tabular-nums">-{formatBRL(receipt.discountBrl)}</span>
          </div>
        )}
        <div className="flex justify-between text-sm font-bold">
          <span>TOTAL</span>
          <span className="tabular-nums">{formatBRL(receipt.totalBrl)}</span>
        </div>
        <div className="flex justify-between text-[11px]">
          <span>PAGAMENTO ({receipt.paymentMethod})</span>
          <span>{formatBRL(receipt.cashReceivedBrl || receipt.totalBrl)}</span>
        </div>
        {receipt.changeBrl !== undefined && receipt.changeBrl > 0 && (
          <div className="flex justify-between text-[11px]">
            <span>TROCO</span>
            <span>{formatBRL(receipt.changeBrl)}</span>
          </div>
        )}
      </div>

      <div className="text-[11px]">
        <p>Cliente: {receipt.customerName}</p>
        {receipt.customerDocument && <p>CPF/CNPJ: {formatDocument(receipt.customerDocument)}</p>}
        {receipt.fiscalDoc && (
          <p className="mt-1 break-all">
            {receipt.fiscalDoc.model === '65' ? 'NFC-e' : 'NF-e'} nº {receipt.fiscalDoc.number}
            {receipt.fiscalDoc.status !== 'authorized' && ' (emitida em contingência)'} · Chave: {receipt.fiscalDoc.accessKey}
          </p>
        )}
        {receipt.fiscalWarning && (
          <p className="mt-1 text-[10px] text-amber-800">
            Aviso fiscal: {receipt.fiscalWarning}
          </p>
        )}
      </div>
    </div>
  );
}
