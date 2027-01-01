import React, { useEffect, useState } from 'react';
import { ArrowLeft, Check } from 'lucide-react';
import {
  createContractViaServer,
  fetchContractingStatus,
  fetchOwnContract,
  fetchPublicTerms,
  type AcceptancePayload,
} from '../../lib/apiClient.ts';
import type { PlanSelection } from '../../lib/contracting.ts';
import { AppOperationalError, classifyError, describeSignInError } from '../../lib/errorHandling.ts';
import { formatCnpj, isValidCnpj } from '../../lib/fiscalIdentifiers.ts';
import { signInWithGoogle } from '../../lib/signIn.ts';
import { redirectToMercadoPagoCheckout } from '../../lib/utils.ts';
import type { ContractTerms } from '../../types/domain.ts';
import { BrandLogo } from '../BrandLogo.tsx';
import { CityPicker, EMPTY_CITY, type CityValue } from '../CityPicker.tsx';
import { AcceptanceForm } from './AcceptanceForm.tsx';
import { ContractStatus } from './ContractStatus.tsx';
import { PayerEmailField } from './PayerEmailField.tsx';
import { OrderTotal, PlanOrder } from './PlanOrder.tsx';
import { ALERT, BOX, INPUT, INPUT_LABEL, MAIN_BUTTON, NOTE, PAGE_TEXT, SIDE_BUTTON, SOFT_TEXT, TEXT_LINK } from './styles.ts';

interface ContractingPageProps {
  initialSelection: PlanSelection;
  /** Pedido já aberto: quem volta do Mercado Pago cai direto no acompanhamento. */
  initialContractId?: string;
  accountEmail: string | null;
  /** A conta já trabalha em uma loja: contratar outra trocaria o acesso dela. */
  accountStoreRole: 'admin' | 'staff' | null;
  onExit: () => void;
  onSignOut: () => Promise<void>;
  onEnterStore: () => void;
}

const STEPS = [
  { id: 'order', label: 'Plano' },
  { id: 'company', label: 'Empresa' },
  { id: 'terms', label: 'Termos' },
  { id: 'status', label: 'Pagamento' },
] as const;
type Step = (typeof STEPS)[number]['id'];

interface CompanyForm {
  legalName: string;
  storeName: string;
  cnpj: string;
  city: CityValue;
  contactPhone: string;
}

const messageOf = (err: unknown) => classifyError(err).userMessage;

/** Contratação de uma loja nova: plano, conta do Google, empresa, termos e pagamento no Mercado Pago. */
export const ContractingPage: React.FC<ContractingPageProps> = ({
  initialSelection,
  initialContractId = '',
  accountEmail,
  accountStoreRole,
  onExit,
  onSignOut,
  onEnterStore,
}) => {
  const [step, setStep] = useState<Step>(initialContractId ? 'status' : 'order');
  const [contractId, setContractId] = useState(initialContractId);
  const [selection, setSelection] = useState(initialSelection);
  const [company, setCompany] = useState<CompanyForm>({ legalName: '', storeName: '', cnpj: '', city: EMPTY_CITY, contactPhone: '' });
  const [typedPayerEmail, setTypedPayerEmail] = useState<string | null>(null);
  const payerEmail = typedPayerEmail ?? accountEmail ?? '';
  const [isOpen, setIsOpen] = useState<boolean | null>(null);
  const [openingAttempt, setOpeningAttempt] = useState(0);
  const [openingError, setOpeningError] = useState('');
  const [openContractId, setOpenContractId] = useState('');
  const [terms, setTerms] = useState<ContractTerms | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    fetchContractingStatus()
      .then((status) => setIsOpen(status.isOpen))
      .catch((err: unknown) => setOpeningError(messageOf(err)));
  }, [openingAttempt]);

  // Quem fechou a aba no meio do pagamento reencontra o pedido ao entrar.
  useEffect(() => {
    if (!accountEmail || accountStoreRole) return;
    let isStale = false;
    fetchOwnContract()
      .then(({ view }) => !isStale && setOpenContractId(view?.contract.status === 'awaiting_payment' ? view.contract.id : ''))
      .catch(() => undefined);
    return () => {
      isStale = true;
    };
  }, [accountEmail, accountStoreRole]);

  const goTo = (next: Step) => {
    setErrorMsg('');
    setStep(next);
    window.scrollTo({ top: 0 });
  };

  const run = async (action: () => Promise<void>, describe: (err: unknown) => string = messageOf) => {
    setBusy(true);
    setErrorMsg('');
    try {
      await action();
    } catch (err) {
      setErrorMsg(describe(err));
    } finally {
      setBusy(false);
    }
  };

  const signIn = () => run(async () => void (await signInWithGoogle()), describeSignInError);

  const loadTerms = async () => setTerms((await fetchPublicTerms(selection)).terms);

  const submitCompany = (e: React.FormEvent) => {
    e.preventDefault();
    const phoneDigits = company.contactPhone.replace(/\D/g, '').length;
    if (!isValidCnpj(company.cnpj)) return setErrorMsg('O CNPJ informado não é válido. Confira os números.');
    if (phoneDigits < 10 || phoneDigits > 13) return setErrorMsg('Informe um telefone com DDD.');
    return void run(async () => {
      await loadTerms();
      goTo('terms');
    });
  };

  const accept = (acceptance: AcceptancePayload) =>
    run(async () => {
      try {
        const created = await createContractViaServer({
          ...selection,
          ...acceptance,
          payerEmail,
          company: {
            legalName: company.legalName,
            storeName: company.storeName,
            cnpj: company.cnpj,
            cityCode: company.city.code,
            contactPhone: company.contactPhone,
          },
        });
        setContractId(created.contractId);
        goTo('status');
        if (created.checkoutUrl) redirectToMercadoPagoCheckout(created.checkoutUrl);
      } catch (err) {
        // O texto mudou enquanto a pessoa lia: mostra o novo, sem nada marcado.
        if (err instanceof AppOperationalError && err.code === 'TERMS_CHANGED') await loadTerms();
        throw err;
      }
    });

  const alert = errorMsg && (
    <p role="alert" className={ALERT}>
      {errorMsg}
    </p>
  );
  const stepIndex = STEPS.findIndex((s) => s.id === step);

  let content: React.ReactNode;
  if (accountEmail && accountStoreRole && step !== 'status') {
    content = (
      <section className={`space-y-3 text-sm ${BOX}`}>
        <h2 className="text-lg font-bold">Esta conta já é usada no CampoPet</h2>
        <p>
          {accountStoreRole === 'admin'
            ? `Você entrou como ${accountEmail}, que administra uma loja. Para mudar ou renovar o plano dela, abra Meu Plano & Uso.`
            : `Você entrou como ${accountEmail}, que já tem outro acesso no sistema. Para contratar uma loja nova, entre com outra conta do Google.`}
        </p>
        <div className="flex flex-wrap gap-2.5">
          <button type="button" onClick={onEnterStore} className={MAIN_BUTTON}>
            Abrir o sistema
          </button>
          <button type="button" onClick={() => void onSignOut()} className={SIDE_BUTTON}>
            Trocar de conta
          </button>
        </div>
      </section>
    );
  } else if (step === 'status') {
    content = accountEmail ? (
      <ContractStatus
        key={contractId}
        contractId={contractId}
        onNewOrder={() => {
          setOpenContractId('');
          goTo('order');
        }}
        onEnterStore={onEnterStore}
      />
    ) : (
      <section className={`space-y-3 text-sm ${BOX}`}>
        <h2 className="text-lg font-bold">Entre para acompanhar o pedido</h2>
        <p>Use a mesma conta do Google que fez o pedido.</p>
        {alert}
        <button type="button" disabled={busy} onClick={() => void signIn()} className={MAIN_BUTTON}>
          Entrar com o Google
        </button>
      </section>
    );
  } else if (isOpen === false) {
    content = (
      <section className={`space-y-3 text-sm ${BOX}`}>
        <h2 className="text-lg font-bold">A contratação pelo site ainda não está aberta</h2>
        <p>Deixe seu contato na página de planos que a gente retorna.</p>
        <button type="button" onClick={onExit} className={MAIN_BUTTON}>
          Ver os planos
        </button>
      </section>
    );
  } else if (step === 'order') {
    content = (
      <section className={`space-y-4 ${BOX}`}>
        <h2 className="text-lg font-bold">Escolha o plano</h2>
        <PlanOrder selection={selection} onChange={setSelection} />
        {alert}
        {isOpen === null && openingError ? (
          <>
            <p role="alert" className={ALERT}>
              {openingError}
            </p>
            <button
              type="button"
              onClick={() => {
                setOpeningError('');
                setOpeningAttempt((n) => n + 1);
              }}
              className={`w-full ${MAIN_BUTTON}`}
            >
              Tentar de novo
            </button>
          </>
        ) : accountEmail ? (
          <button type="button" disabled={isOpen === null} onClick={() => goTo('company')} className={`w-full ${MAIN_BUTTON}`}>
            Continuar
          </button>
        ) : (
          <>
            <button type="button" disabled={busy || isOpen === null} onClick={() => void signIn()} className={`w-full ${MAIN_BUTTON}`}>
              {busy ? 'Abrindo o Google…' : 'Entrar com o Google para continuar'}
            </button>
            <p className={`text-xs ${SOFT_TEXT}`}>A conta usada aqui será a do proprietário, que administra a loja e o plano. Nada é cobrado nesta etapa.</p>
          </>
        )}
      </section>
    );
  } else if (step === 'company') {
    const set = (change: Partial<CompanyForm>) => setCompany({ ...company, ...change });
    content = (
      <form onSubmit={submitCompany} className={`space-y-4 ${BOX}`}>
        <h2 className="text-lg font-bold">Dados da empresa</h2>
        <label className={INPUT_LABEL}>
          CNPJ
          <input
            type="text"
            required
            maxLength={18}
            value={company.cnpj}
            onChange={(e) => set({ cnpj: e.target.value })}
            onBlur={() => set({ cnpj: formatCnpj(company.cnpj) })}
            className={INPUT}
          />
        </label>
        <label className={INPUT_LABEL}>
          Razão social
          <input
            type="text"
            required
            minLength={3}
            maxLength={120}
            autoComplete="organization"
            value={company.legalName}
            onChange={(e) => set({ legalName: e.target.value })}
            className={INPUT}
          />
        </label>
        <label className={INPUT_LABEL}>
          Nome da loja (como aparece para os clientes)
          <input type="text" maxLength={120} value={company.storeName} onChange={(e) => set({ storeName: e.target.value })} className={INPUT} />
        </label>
        <CityPicker value={company.city} onChange={(city) => set({ city })} required fieldClassName={INPUT} labelClassName={INPUT_LABEL} />
        <label className={INPUT_LABEL}>
          Telefone com DDD
          <input
            type="tel"
            required
            maxLength={30}
            autoComplete="tel"
            value={company.contactPhone}
            onChange={(e) => set({ contactPhone: e.target.value })}
            className={INPUT}
          />
        </label>
        <PayerEmailField selection={selection} value={payerEmail} onChange={setTypedPayerEmail} />
        {alert}
        <div className="flex flex-wrap gap-2.5">
          <button type="button" disabled={busy} onClick={() => goTo('order')} className={SIDE_BUTTON}>
            Voltar
          </button>
          <button type="submit" disabled={busy} className={`flex-1 ${MAIN_BUTTON}`}>
            {busy ? 'Abrindo os termos…' : 'Continuar para os termos'}
          </button>
        </div>
      </form>
    );
  } else {
    content = (
      <section className={`space-y-4 ${BOX}`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-bold">Termos de uso e segurança de dados</h2>
          <button type="button" disabled={busy} onClick={() => goTo('company')} className={`text-sm ${TEXT_LINK}`}>
            Voltar e corrigir os dados
          </button>
        </div>
        <p className={`text-sm ${SOFT_TEXT}`}>
          Contratante: {company.legalName}, CNPJ {formatCnpj(company.cnpj)}, {company.city.name}/{company.city.uf}.
        </p>
        {terms && <AcceptanceForm key={terms.hash} terms={terms} busy={busy} errorMsg={errorMsg} onAccept={(acceptance) => void accept(acceptance)} />}
      </section>
    );
  }

  return (
    <div className={`min-h-screen bg-[#FAF6EC] dark:bg-[#141710] ${PAGE_TEXT}`}>
      <header className="border-b border-[#DFD6BE] bg-[#FFFDF7] px-4 py-3.5 dark:border-[#323A27] dark:bg-[#1D2218] sm:px-6">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3">
          <BrandLogo size="md" />
          <div className={`flex flex-wrap items-center gap-x-4 gap-y-1 text-xs ${SOFT_TEXT}`}>
            {accountEmail && (
              <span>
                {accountEmail}{' '}
                <button type="button" disabled={busy} onClick={() => void onSignOut()} className={TEXT_LINK}>
                  Sair
                </button>
              </span>
            )}
            <button type="button" disabled={busy} onClick={onExit} className={`inline-flex items-center gap-1 ${TEXT_LINK}`}>
              <ArrowLeft className="h-3.5 w-3.5" />
              Voltar aos planos
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl space-y-5 px-4 py-6 sm:px-6">
        <h1 className="text-2xl font-bold">Contratar o CampoPet</h1>
        <ol className="flex flex-wrap gap-x-5 gap-y-1.5 text-xs font-semibold">
          {STEPS.map((s, i) => (
            <li key={s.id} aria-current={i === stepIndex ? 'step' : undefined} className={`flex items-center gap-1.5 ${i > stepIndex ? SOFT_TEXT : ''}`}>
              <span
                className={`flex h-5 w-5 items-center justify-center rounded-full border text-[11px] ${
                  i <= stepIndex ? 'border-[#3D4C20] bg-[#3D4C20] text-[#FFFDF7]' : 'border-[#DFD6BE] dark:border-[#323A27]'
                }`}
              >
                {i < stepIndex ? <Check className="h-3 w-3" /> : i + 1}
              </span>
              {s.label}
            </li>
          ))}
        </ol>

        {openContractId && step !== 'status' && (
          <p className={NOTE}>
            Você já tem um pedido aguardando pagamento.{' '}
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setContractId(openContractId);
                goTo('status');
              }}
              className={TEXT_LINK}
            >
              Ver o pedido
            </button>
            . Se fizer outro, o anterior deixa de valer.
          </p>
        )}

        {step === 'status' ? (
          content
        ) : (
          <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
            {content}
            <aside className={`lg:sticky lg:top-4 ${BOX}`}>
              <h2 className="mb-3 text-sm font-bold">Resumo do pedido</h2>
              <OrderTotal selection={selection} />
            </aside>
          </div>
        )}
      </main>
    </div>
  );
};
