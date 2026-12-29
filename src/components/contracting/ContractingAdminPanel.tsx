import React, { useEffect, useState } from 'react';
import { CheckCircle2, CircleAlert } from 'lucide-react';
import {
  fetchContractingAdmin,
  saveContractingAdmin,
  settleBillingIssueViaServer,
  type ContractingAdminResponse,
} from '../../lib/apiClient.ts';
import { classifyError } from '../../lib/errorHandling.ts';
import { formatCpfOrCnpj } from '../../lib/fiscalIdentifiers.ts';
import { formatBRL } from '../../lib/utils.ts';
import type { BillingIssue, ContractingSettings, ContractProvider } from '../../types/domain.ts';
import { formatDateTimeBR } from '../fiscal/panel.ts';
import { ALERT, BOX, INNER_BOX, INPUT, INPUT_LABEL, MAIN_BUTTON, NOTE, PAGE_TEXT, SIDE_BUTTON, SOFT_TEXT } from './styles.ts';
import { TermsViewer } from './TermsViewer.tsx';

const PROVIDER_FIELDS: Array<{ key: keyof ContractProvider; label: string; placeholder: string }> = [
  { key: 'legalName', label: 'Razão social (ou nome completo)', placeholder: 'Empresa que presta o serviço' },
  { key: 'document', label: 'CNPJ (ou CPF)', placeholder: '00.000.000/0000-00' },
  { key: 'address', label: 'Endereço completo', placeholder: 'Rua, número, bairro, cidade/UF, CEP' },
  { key: 'contactEmail', label: 'E-mail de atendimento', placeholder: 'atendimento@…' },
  { key: 'contactPhone', label: 'Telefone de atendimento', placeholder: '(00) 00000-0000' },
  { key: 'privacyContact', label: 'Contato para privacidade e dados pessoais', placeholder: 'Nome e e-mail do encarregado' },
  { key: 'forum', label: 'Foro (comarca)', placeholder: 'Cidade/UF' },
];

const CONFIRMATIONS: Array<{ key: 'hasReadTerms' | 'hasDataAddendum' | 'isSameCompany'; label: string }> = [
  { key: 'hasReadTerms', label: 'Li e aprovei o contrato: cancelamento sem multa, devolução do plano anual, preço da data em cada renovação por pagamento único e preço mantido no cartão com cobrança automática.' },
  { key: 'hasDataAddendum', label: 'Aceitei o adendo de proteção de dados no painel do Google Cloud.' },
  { key: 'isSameCompany', label: 'A conta do Mercado Pago, o contrato e a nota do serviço são da mesma empresa.' },
];

const ISSUE_LABEL: Record<BillingIssue['kind'], string> = {
  refund_due: 'Valor a devolver',
  annual_end: 'Plano anual encerrado antes do fim',
  dispute: 'Contestação no cartão',
  unknown_payment: 'Pagamento sem pedido',
  amount_mismatch: 'Valor pago menor que o cobrado',
  signup_review: 'Loja nova esperando o acesso do dono',
};

const canRefund = (issue: BillingIssue) => Boolean(issue.chargeId) && issue.kind !== 'dispute';

/** Só o administrador geral: quem presta o serviço, o que falta para abrir a contratação e as cobranças que pedem uma decisão. */
export const ContractingAdminPanel: React.FC = () => {
  const [data, setData] = useState<ContractingAdminResponse | null>(null);
  const [form, setForm] = useState<ContractingSettings | null>(null);
  const [isReading, setIsReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [feedback, setFeedback] = useState('');

  const load = async () => {
    const loaded = await fetchContractingAdmin();
    setData(loaded);
    setForm(loaded.settings);
  };

  const run = async (action: () => Promise<string | void>) => {
    setBusy(true);
    setErrorMsg('');
    setFeedback('');
    try {
      setFeedback((await action()) || '');
    } catch (err) {
      setErrorMsg(classifyError(err).userMessage);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void run(load);
  }, []);

  const alerts = (
    <>
      {errorMsg && (
        <p role="alert" className={ALERT}>
          {errorMsg}
        </p>
      )}
      {feedback && (
        <p role="status" className={NOTE}>
          {feedback}
        </p>
      )}
    </>
  );
  if (!data || !form) {
    return <div className={`space-y-3 text-sm ${BOX} ${PAGE_TEXT}`}>{errorMsg ? alerts : 'Carregando…'}</div>;
  }

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const saved = await saveContractingAdmin(form);
      await load();
      return saved.settings.isEnabled ? 'Salvo. A contratação pelo site está aberta.' : 'Salvo. A contratação pelo site está fechada.';
    });
  };

  const settle = (issue: BillingIssue, action: 'refund' | 'resolve') => {
    const question =
      action === 'refund'
        ? `Devolver ${issue.amountBrl ? formatBRL(issue.amountBrl) : 'o pagamento'} pelo Mercado Pago? A devolução não tem volta.`
        : 'Marcar como resolvida? Ela sai desta lista.';
    if (!window.confirm(question)) return;
    void run(async () => {
      const { issues } = await settleBillingIssueViaServer(issue.id, action);
      setData((current) => current && { ...current, issues });
      return action === 'refund' ? 'Devolução feita no Mercado Pago.' : 'Pendência resolvida.';
    });
  };

  return (
    <div className={`space-y-5 text-sm ${PAGE_TEXT}`}>
      {isReading && <TermsViewer terms={data.terms} onClose={() => setIsReading(false)} />}
      {alerts}

      {data.issues.length > 0 && (
        <section className={`space-y-3 ${BOX}`}>
          <h2 className="text-base font-bold">Cobranças que pedem uma decisão sua ({data.issues.length})</h2>
          {data.issues.map((issue) => (
            <div key={issue.id} className={`flex flex-wrap items-center justify-between gap-3 ${INNER_BOX}`}>
              <div className="min-w-0 flex-1">
                <p className="font-semibold">
                  {ISSUE_LABEL[issue.kind]}
                  {issue.amountBrl ? ` · ${formatBRL(issue.amountBrl)}` : ''}
                </p>
                <p className={`text-xs ${SOFT_TEXT}`}>
                  {issue.detail} Aberta em {formatDateTimeBR(issue.createdAt)}.{issue.chargeId && ` Pagamento nº ${issue.chargeId}.`}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                {canRefund(issue) && (
                  <button type="button" disabled={busy} onClick={() => settle(issue, 'refund')} className={MAIN_BUTTON}>
                    Devolver
                  </button>
                )}
                <button type="button" disabled={busy} onClick={() => settle(issue, 'resolve')} className={SIDE_BUTTON}>
                  Marcar como resolvida
                </button>
              </div>
            </div>
          ))}
        </section>
      )}

      <section className={`space-y-3 ${BOX}`}>
        <h2 className="text-base font-bold">Contratação pelo site: {data.settings.isEnabled ? 'aberta' : 'fechada'}</h2>
        <ul className="space-y-2">
          {data.checklist.map((item) => (
            <li key={item.label} className="flex items-start gap-2">
              {item.isOk ? (
                <CheckCircle2 aria-label="Pronto" className="mt-0.5 h-4 w-4 shrink-0 text-[#3D4C20] dark:text-[#A9BD78]" />
              ) : (
                <CircleAlert aria-label="Falta" className="mt-0.5 h-4 w-4 shrink-0 text-[#964427] dark:text-[#F0997B]" />
              )}
              <span>
                {item.label}
                {!item.isOk && <span className={`block text-xs ${SOFT_TEXT}`}>{item.hint}</span>}
              </span>
            </li>
          ))}
        </ul>
      </section>

      <form onSubmit={save} className={`space-y-4 ${BOX}`}>
        <h2 className="text-base font-bold">Quem presta o serviço</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          {PROVIDER_FIELDS.map(({ key, label, placeholder }) => (
            <label key={key} className={INPUT_LABEL}>
              {label}
              <input
                type="text"
                value={form.provider[key]}
                placeholder={placeholder}
                onChange={(e) => setForm({ ...form, provider: { ...form.provider, [key]: e.target.value } })}
                className={INPUT}
              />
            </label>
          ))}
        </div>
        <button type="button" onClick={() => setIsReading(true)} className={SIDE_BUTTON}>
          Ler o contrato
        </button>
        <p className={`text-xs ${SOFT_TEXT}`}>
          O exemplo usa o plano Essential mensal e os dados salvos. O que falta aparece entre colchetes.
          {data.settings.provider.document && ` Prestador: ${formatCpfOrCnpj(data.settings.provider.document)}.`}
        </p>
        <div className="space-y-2.5">
          {CONFIRMATIONS.map(({ key, label }) => (
            <label key={key} className="flex items-start gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={form[key]}
                onChange={(e) => setForm({ ...form, [key]: e.target.checked })}
                className="mt-0.5 h-4 w-4 shrink-0 accent-[#3D4C20]"
              />
              <span>{label}</span>
            </label>
          ))}
          <label className="flex items-start gap-2.5 font-semibold cursor-pointer">
            <input
              type="checkbox"
              checked={form.isEnabled}
              onChange={(e) => setForm({ ...form, isEnabled: e.target.checked })}
              className="mt-0.5 h-4 w-4 shrink-0 accent-[#3D4C20]"
            />
            <span>Abrir a contratação pelo site</span>
          </label>
        </div>
        <button type="submit" disabled={busy} className={MAIN_BUTTON}>
          {busy ? 'Aguarde…' : 'Salvar'}
        </button>
      </form>

      <section className={`space-y-2 ${BOX}`}>
        <h2 className="text-base font-bold">Avisos do Mercado Pago</h2>
        <p>No painel do Mercado Pago, em Suas integrações, abra a aplicação e cadastre em Webhooks, no modo produção:</p>
        <pre className={`overflow-x-auto text-xs ${INNER_BOX}`}>{data.webhookUrl}</pre>
        <p className={`text-xs ${SOFT_TEXT}`}>
          Marque os eventos Pagamentos, Planos e assinaturas e Chargebacks (contestações). Grave na hospedagem, em MERCADOPAGO_WEBHOOK_SECRET, a
          chave que o painel mostrar.
        </p>
      </section>
    </div>
  );
};
