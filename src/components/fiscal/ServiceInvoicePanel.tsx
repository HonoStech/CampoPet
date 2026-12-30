import React, { useCallback, useEffect, useState } from 'react';
import {
  cancelServiceInvoiceViaServer,
  checkServiceInvoiceViaServer,
  downloadServiceInvoiceBlob,
  fetchCityServiceRulesViaServer,
  fetchServiceInvoicesViaServer,
  issueServiceInvoiceViaServer,
} from '../../lib/apiClient.ts';
import { AppOperationalError, classifyError } from '../../lib/errorHandling.ts';
import { maskDocument } from '../../lib/masking.ts';
import { PET_SERVICES } from '../../lib/petServices.ts';
import { formatBRL, parseBrlInput } from '../../lib/utils.ts';
import type { CityServiceRules, SanitizedFiscalConfigDTO, ServiceInvoice, ServiceInvoiceStatus } from '../../types/domain.ts';
import { CARD, DANGER, FIELD, formatDateTimeBR, LABEL, PRIMARY, saveBlob, SECONDARY, TEXT, TITLE, WARNING, type FiscalPanelProps } from './panel.ts';
import { usePrivacy } from '../Privacy.tsx';

const STATUS_TEXT: Record<ServiceInvoiceStatus, string> = {
  processing: 'Aguardando resposta',
  authorized: 'Autorizada',
  rejected: 'Recusada',
  canceled: 'Cancelada',
};

const CANCEL_REASONS = [
  { code: 1, label: 'Erro na emissão' },
  { code: 2, label: 'Serviço não prestado' },
  { code: 9, label: 'Outro motivo' },
];

const EMPTY_FORM = { serviceKey: PET_SERVICES[0].key, description: '', total: '', customerName: '', customerDocument: '', customerEmail: '' };

/**
 * Envio de cada loja que ainda não virou nota. Fica fora da tela para sobreviver à troca de aba: repetir com os mesmos
 * dados usa a mesma identificação e não gera outra nota.
 */
const openRequests = new Map<string, { id: string; content: string }>();

/** A tela aberta agora. A resposta pode chegar depois da troca de aba, e é a tela atual que limpa o formulário e a lista. */
let openPanel: { storeId: string; settle: (invoice: ServiceInvoice) => void; reload: () => Promise<void> } | null = null;

const readOpenForm = (storeId: string): typeof EMPTY_FORM => {
  const open = openRequests.get(storeId);
  return open ? (JSON.parse(open.content) as typeof EMPTY_FORM) : EMPTY_FORM;
};

interface ServiceInvoicePanelProps extends FiscalPanelProps {
  config: SanitizedFiscalConfigDTO;
}

/** Nota de serviço (banho e tosa, hospedagem, consulta) pelo sistema nacional da NFS-e. */
export const ServiceInvoicePanel: React.FC<ServiceInvoicePanelProps> = ({ storeId, config, busy, errorMsg, run }) => {
  const privacy = usePrivacy();
  const [rules, setRules] = useState<CityServiceRules | null>(null);
  const [rulesError, setRulesError] = useState('');
  const [invoices, setInvoices] = useState<ServiceInvoice[]>([]);
  const [form, setForm] = useState(() => readOpenForm(storeId));
  const [canceling, setCanceling] = useState<ServiceInvoice | null>(null);
  const [cancelReason, setCancelReason] = useState({ code: 1, text: '' });

  /** Com resposta, a identificação do envio não serve mais: o próximo serviço é outra nota. */
  const settleRequest = useCallback(
    (invoice: ServiceInvoice) => {
      const open = openRequests.get(storeId);
      if (open?.id !== invoice.id || invoice.status === 'processing') return;
      openRequests.delete(storeId);
      // O operador pode já estar digitando o próximo cliente.
      if (invoice.status === 'authorized') setForm((current) => (JSON.stringify(current) === open.content ? EMPTY_FORM : current));
    },
    [storeId],
  );

  const loadInvoices = useCallback(async () => {
    setInvoices((await fetchServiceInvoicesViaServer(storeId)).invoices);
  }, [storeId]);

  useEffect(() => {
    let isStale = false;
    fetchCityServiceRulesViaServer(storeId)
      .then((res) => {
        if (isStale) return;
        setRules(res.rules);
        setRulesError('');
      })
      .catch((err: unknown) => !isStale && setRulesError(classifyError(err).userMessage));
    fetchServiceInvoicesViaServer(storeId)
      .then((res) => {
        if (isStale) return;
        setInvoices(res.invoices);
        // A resposta pode ter chegado com esta aba fechada.
        res.invoices.forEach(settleRequest);
      })
      .catch((err: unknown) => !isStale && setRulesError(classifyError(err).userMessage));
    return () => {
      isStale = true;
    };
  }, [storeId, settleRequest, config.cityCode, config.environment, config.taxRegime]);

  useEffect(() => {
    const panel = { storeId, settle: settleRequest, reload: loadInvoices };
    openPanel = panel;
    return () => {
      if (openPanel === panel) openPanel = null;
    };
  }, [storeId, settleRequest, loadInvoices]);

  /** Sem a tela desta loja aberta, o envio continua guardado e é resolvido quando ela abrir. */
  const deliver = (invoice: ServiceInvoice) => {
    if (openPanel?.storeId === storeId) openPanel.settle(invoice);
  };
  const reloadList = async () => {
    if (openPanel?.storeId === storeId) await openPanel.reload();
  };

  const service = PET_SERVICES.find((s) => s.key === form.serviceKey);
  const issRate = rules?.services.find((s) => s.key === form.serviceKey)?.issRate ?? null;
  const total = parseBrlInput(form.total);

  const input = (field: keyof typeof EMPTY_FORM, label: string, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <label className={LABEL}>
      {label}
      <input type="text" {...props} value={form[field]} onChange={(e) => setForm({ ...form, [field]: e.target.value })} className={FIELD} />
    </label>
  );

  const describe = (invoice: ServiceInvoice) => {
    if (invoice.status === 'authorized') return `Nota de serviço nº ${invoice.number} autorizada.`;
    if (invoice.status === 'canceled') return `Nota de serviço nº ${invoice.number} cancelada.`;
    return { problem: invoice.message || 'A nota de serviço ainda não teve resposta. Consulte de novo em alguns minutos.' };
  };

  const handleIssue = (e: React.FormEvent) => {
    e.preventDefault();
    if (total === null) return;
    const content = JSON.stringify(form);
    const open = openRequests.get(storeId);
    const isRepeat = open?.content === content;
    if (open && !isRepeat && !window.confirm('O envio anterior ainda está sem resposta e pode ter virado nota. Esta é a nota de outro serviço?')) return;
    const request = isRepeat ? open : { id: crypto.randomUUID(), content };
    openRequests.set(storeId, request);
    void run(async () => {
      try {
        const { invoice } = await issueServiceInvoiceViaServer(storeId, {
          requestId: request.id,
          serviceKey: form.serviceKey,
          description: form.description,
          totalBrl: total,
          customerName: form.customerName,
          customerDocument: form.customerDocument,
          customerEmail: form.customerEmail,
        });
        deliver(invoice);
        return describe(invoice);
      } catch (err) {
        // Recusado antes de sair: nada ficou em aberto. Na repetição, a recusa não diz nada sobre o primeiro envio.
        const status = err instanceof AppOperationalError ? err.statusCode || 0 : 0;
        if (!isRepeat && status >= 400 && status < 500 && openRequests.get(storeId)?.id === request.id) openRequests.delete(storeId);
        throw err;
      } finally {
        await reloadList();
      }
    });
  };

  const handleCheck = (invoice: ServiceInvoice) =>
    void run(async () => {
      try {
        const checked = (await checkServiceInvoiceViaServer(storeId, invoice.id)).invoice;
        deliver(checked);
        return describe(checked);
      } finally {
        await reloadList();
      }
    });

  const handleDownload = (invoice: ServiceInvoice, kind: 'xml' | 'pdf') =>
    void run(async () => {
      saveBlob(await downloadServiceInvoiceBlob(storeId, invoice.id, kind), `nfse-${invoice.accessKey || invoice.id}.${kind}`);
    });

  const handleCancel = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canceling) return;
    void run(async () => {
      const { invoice } = await cancelServiceInvoiceViaServer(storeId, canceling.id, { reasonCode: cancelReason.code, reason: cancelReason.text });
      setCanceling(null);
      await loadInvoices();
      return describe(invoice);
    });
  };

  return (
    <div className="grid gap-5 lg:grid-cols-[2fr_3fr]">
      <form onSubmit={handleIssue} className={`${CARD} space-y-3 self-start`}>
        <div>
          <h2 className={TITLE}>Emitir nota de serviço (NFS-e)</h2>
          <p className={`mt-1 ${TEXT}`}>
            {rules?.cityUf || config.cityUf
              ? `O imposto (ISS) é o de ${rules?.cityUf || config.cityUf}, consultado no sistema nacional da NFS-e.`
              : 'Escolha o município da loja na aba Empresa e certificado.'}
          </p>
        </div>
        {rulesError && (
          <p role="alert" className={WARNING}>
            {rulesError}
          </p>
        )}
        {rules?.blockedReason ? (
          <p role="status" className={WARNING}>
            {rules.blockedReason}
          </p>
        ) : (
          <>
            <label className={LABEL}>
              Serviço
              <select value={form.serviceKey} onChange={(e) => setForm({ ...form, serviceKey: e.target.value })} className={FIELD}>
                {PET_SERVICES.map((s) => (
                  <option key={s.key} value={s.key}>
                    {s.name}
                  </option>
                ))}
              </select>
              <span className="mt-1 block text-[11px] font-normal">
                Item {service?.lc116} da lista de serviços.
                {issRate !== null && ` ISS no município: ${issRate.toLocaleString('pt-BR')}%.`}
                {rules && issRate === null && ' ISS do município não confirmado: confira a alíquota com o contador.'} {service?.hint}
              </span>
            </label>
            <label className={LABEL}>
              O que foi feito
              <textarea
                rows={3}
                required
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                placeholder="Banho e tosa higiênica, cão de porte médio"
                className={FIELD}
              />
            </label>
            {input('total', 'Valor (R$)', { inputMode: 'decimal', required: true, placeholder: '80,00' })}
            {input('customerName', 'Cliente')}
            {input('customerDocument', 'CPF ou CNPJ do cliente', { inputMode: 'numeric' })}
            {input('customerEmail', 'E-mail do cliente', { type: 'email' })}
            {form.total && total === null && <p className={WARNING}>Escreva o valor assim: 80,00.</p>}
            <button type="submit" disabled={busy || !total} className={PRIMARY}>
              Emitir nota de serviço{total ? ` de ${formatBRL(total)}` : ''}
            </button>
          </>
        )}
      </form>

      <section className={`${CARD} space-y-3`}>
        <h2 className={TITLE}>Notas de serviço emitidas</h2>
        {invoices.length === 0 && <p className={`py-6 text-center ${TEXT}`}>Nenhuma nota de serviço emitida ainda.</p>}
        <ul className="space-y-2.5">
          {invoices.map((invoice) => (
            <li
              key={invoice.id}
              className="space-y-2 rounded-xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FCF9F0] dark:bg-[#161A12] p-3.5 text-xs text-[#2C3618] dark:text-[#F4F1E6]"
            >
              <p className="font-semibold">
                NFS-e nº {invoice.number} · {invoice.serviceName} · {formatBRL(invoice.totalBrl)}
              </p>
              <p className={TEXT}>
                {STATUS_TEXT[invoice.status]}
                {invoice.environment !== 'production' && ' · sem valor fiscal'} · {invoice.customerName ? privacy.name(invoice.customerName) : 'Cliente não identificado'}
                {invoice.customerDocument && ` (${privacy.document(invoice.customerDocument)})`} · {formatDateTimeBR(invoice.issuedAt)}
              </p>
              {invoice.message && <p className={invoice.status === 'rejected' ? 'text-rose-700 dark:text-rose-300' : TEXT}>{invoice.message}</p>}
              <div className="flex flex-wrap gap-2">
                {invoice.status === 'processing' && (
                  <button type="button" disabled={busy} onClick={() => handleCheck(invoice)} className={SECONDARY}>
                    Consultar
                  </button>
                )}
                {invoice.accessKey && invoice.environment !== 'simulator' && (
                  <>
                    <button type="button" disabled={busy} onClick={() => handleDownload(invoice, 'pdf')} className={SECONDARY}>
                      PDF
                    </button>
                    <button type="button" disabled={busy} onClick={() => handleDownload(invoice, 'xml')} className={SECONDARY}>
                      XML
                    </button>
                  </>
                )}
                {invoice.status === 'authorized' && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setCancelReason({ code: 1, text: '' });
                      setCanceling(invoice);
                    }}
                    className={DANGER}
                  >
                    Cancelar
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>

      {canceling && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label="Cancelar nota de serviço">
          <form onSubmit={handleCancel} className={`${CARD} w-full max-w-md space-y-3`}>
            <h2 className={TITLE}>Cancelar a NFS-e nº {canceling.number}</h2>
            <p className={TEXT}>O prazo de cancelamento é definido por {canceling.cityUf}.</p>
            <label className={LABEL}>
              Motivo
              <select value={cancelReason.code} onChange={(e) => setCancelReason({ ...cancelReason, code: Number(e.target.value) })} className={FIELD}>
                {CANCEL_REASONS.map((reason) => (
                  <option key={reason.code} value={reason.code}>
                    {reason.label}
                  </option>
                ))}
              </select>
            </label>
            <label className={LABEL}>
              Explique em pelo menos 15 letras
              <textarea rows={3} value={cancelReason.text} onChange={(e) => setCancelReason({ ...cancelReason, text: e.target.value })} className={FIELD} />
            </label>
            {errorMsg && (
              <p role="alert" className="text-xs text-rose-700 dark:text-rose-300">
                {errorMsg}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setCanceling(null)} className={SECONDARY}>
                Voltar
              </button>
              <button type="submit" disabled={busy || cancelReason.text.trim().length < 15} className={DANGER}>
                Cancelar a nota
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
