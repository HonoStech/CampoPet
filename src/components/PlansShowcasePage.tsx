import React, { useEffect, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Mail,
  Phone,
  Scale,
  Send,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  User,
} from 'lucide-react';
import { ADDON_CATALOG, PLAN_CATALOG, TRIAL_DURATION_DAYS } from '../lib/plans.ts';
import { fetchContractingStatus, fetchPublicTerms, submitPlatformContactLead } from '../lib/apiClient.ts';
import type { PlanSelection } from '../lib/contracting.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { formatCpfOrCnpj } from '../lib/fiscalIdentifiers.ts';
import { formatBRL } from '../lib/utils.ts';
import type { AddonId, BillingCycle, ContractProvider, ContractTerms, PlanId } from '../types/domain.ts';
import { BrandLogo } from './BrandLogo.tsx';
import { TermsViewer } from './contracting/TermsViewer.tsx';
import { EntryModeSwitcher } from './EntryModeSwitcher.tsx';
import { PWAInstallButton } from './PWAInstallButton.tsx';

interface PlansShowcasePageProps {
  onBack: () => void;
  onContract: (selection: PlanSelection) => void;
  onOpenPublicCustomerDemo?: () => void;
  onOpenPublicPdvDemo?: () => void;
}

const PLAN_ORDER: PlanId[] = ['starter', 'essential', 'pro'];
const PUBLIC_ADDON_ORDER: AddonId[] = [
  'addon_fiscal',
  'addon_extra_register',
  'addon_extra_store',
];

const COMPARISON_ROWS: Array<{
  label: string;
  starter: string;
  essential: string;
  pro: string;
}> = [
  {
    label: 'Caixas abertos ao mesmo tempo',
    starter: '1',
    essential: 'Até 3',
    pro: 'Sem limite',
  },
  {
    label: 'Pessoas com acesso, contando os convites em aberto',
    starter: 'Até 2',
    essential: 'Até 5',
    pro: 'Sem limite (teto técnico de 500)',
  },
  {
    label: 'Lojas (CNPJ)',
    starter: '1 (mais com adicional)',
    essential: '1 (mais com adicional)',
    pro: 'Até 10 (mais com adicional)',
  },
  {
    label: 'Venda sem internet e venda a granel por peso',
    starter: 'Incluído',
    essential: 'Incluído',
    pro: 'Incluído',
  },
  {
    label: 'Lotes e validade',
    starter: 'Incluído',
    essential: 'Incluído',
    pro: 'Incluído',
  },
  {
    label: 'Fiado',
    starter: 'Incluído',
    essential: 'Incluído',
    pro: 'Incluído',
  },
  {
    label: 'Notas fiscais: NFC-e e NF-e, manuais ou automáticas, e NFS-e manual',
    starter: 'Com adicional (150 por mês)',
    essential: '500 por mês',
    pro: '1.500 por mês',
  },
  {
    label: 'Busca automática das notas de compra',
    starter: 'Com adicional',
    essential: 'Incluído',
    pro: 'Incluído',
  },
  {
    label: 'Balança, etiqueta EAN-13 e cupom de 80 mm',
    starter: '—',
    essential: 'Incluído',
    pro: 'Incluído',
  },
  {
    label: 'Contas a pagar e a receber',
    starter: '—',
    essential: 'Incluído',
    pro: 'Incluído',
  },
  {
    label: 'Transferência de saldo entre lojas',
    starter: 'Com adicional de loja',
    essential: 'Com adicional de loja',
    pro: 'Incluído',
  },
  {
    label: 'Conferência do cadastro fiscal e Curva ABC',
    starter: '—',
    essential: '—',
    pro: 'Incluído',
  },
];

export const PlansShowcasePage: React.FC<PlansShowcasePageProps> = ({
  onBack,
  onContract,
  onOpenPublicCustomerDemo,
  onOpenPublicPdvDemo,
}) => {
  const [billingCycle, setBillingCycle] = useState<BillingCycle>('annual');
  /** Quem presta o serviço. Só existe com a contratação pelo site aberta. */
  const [provider, setProvider] = useState<ContractProvider | null>(null);
  const [terms, setTerms] = useState<ContractTerms | null>(null);
  const [termsError, setTermsError] = useState('');
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [interestedPlan, setInterestedPlan] = useState<'starter' | 'essential' | 'pro' | 'indeciso'>('essential');
  const [companyWebsite, setCompanyWebsite] = useState(''); // honeypot anti-spam
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submittedInfo, setSubmittedInfo] = useState<{
    leadId: string;
    destinationEmail: string;
    emailDelivered: boolean;
    fullName: string;
    phone: string;
    interestedPlan: string;
  } | null>(null);

  // Sem resposta, a página continua com o formulário de contato.
  useEffect(() => {
    fetchContractingStatus()
      .then((status) => setProvider(status.isOpen ? status.provider : null))
      .catch(() => undefined);
  }, []);

  const openTerms = async (planId: PlanId) => {
    setTermsError('');
    try {
      setTerms((await fetchPublicTerms({ planId, billingCycle, addons: {} })).terms);
    } catch (err) {
      setTermsError(classifyError(err).userMessage);
    }
  };

  const handleSubmitContact = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const cleanName = fullName.trim();
    const phoneDigits = phone.replace(/\D/g, '');

    if (cleanName.length < 3) {
      setErrorMsg('Informe seu nome completo.');
      return;
    }
    if (phoneDigits.length < 10 || phoneDigits.length > 13) {
      setErrorMsg('Informe um número de telefone válido com DDD (10 ou 11 dígitos).');
      return;
    }

    setSubmitting(true);
    try {
      const res = await submitPlatformContactLead({
        fullName: cleanName,
        phone: phone.trim(),
        interestedPlan,
        website: companyWebsite,
      });
      setSubmittedInfo({
        leadId: res.leadId,
        destinationEmail: res.destinationEmail,
        emailDelivered: res.emailDelivered,
        fullName: cleanName,
        phone: phone.trim(),
        interestedPlan,
      });
      setFullName('');
      setPhone('');
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Não foi possível enviar sua solicitação agora. Tente novamente.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  const scrollToContact = (plan?: PlanId) => {
    if (plan) setInterestedPlan(plan);
    const el = document.getElementById('contato-campopet');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const mailtoHref = submittedInfo
    ? `mailto:${submittedInfo.destinationEmail}?subject=${encodeURIComponent(
        `Contato CampoPet — ${submittedInfo.fullName}`,
      )}&body=${encodeURIComponent(
        `Olá equipe CampoPet!\n\nNome completo: ${submittedInfo.fullName}\nTelefone / WhatsApp: ${submittedInfo.phone}\nPlano de interesse: ${submittedInfo.interestedPlan}\nProtocolo: ${submittedInfo.leadId}`,
      )}`
    : '';

  return (
    <div className="min-h-screen bg-[#FAF6EC] flex flex-col">
      {terms && <TermsViewer terms={terms} onClose={() => setTerms(null)} />}
      <header className="sticky top-0 z-20 border-b border-[#DFD6BE] bg-[#FFFDF7]/95 backdrop-blur px-4 py-3.5 sm:px-6">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3">
          <BrandLogo size="md" />

          <div className="flex flex-wrap items-center gap-3">
            <EntryModeSwitcher
              active="plans"
              onChange={(mode) => {
                if (mode === 'login') onBack();
              }}
            />
            <button
              type="button"
              onClick={() => scrollToContact()}
              className="hidden sm:inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3.5 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] transition-colors cursor-pointer whitespace-nowrap"
            >
              <Phone className="h-3.5 w-3.5" />
              Falar com a CampoPet
            </button>
            <div className="hidden md:block">
              <PWAInstallButton />
            </div>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 space-y-12 px-4 py-8 sm:px-6 sm:py-10">
        {/* Hero */}
        <section className="text-center max-w-3xl mx-auto space-y-4">
          <div className="inline-flex items-center gap-2 rounded-full border border-[#556B2F]/30 bg-[#EBF0DB] px-3.5 py-1 text-xs font-semibold text-[#3D4C20]">
            <Sparkles className="h-3.5 w-3.5" />
            Teste grátis de {TRIAL_DURATION_DAYS} dias, sem cartão: peça pelo formulário
          </div>
          <h1 className="text-3xl font-bold leading-tight text-[#2C3618] sm:text-4xl">
            Escolha o plano ideal para a sua agropecuária ou pet shop
          </h1>
          <p className="text-base text-[#4E5C2E] leading-relaxed">
            Venda no balcão e pela internet, venda a granel com balança, lotes e validade, fiado e notas fiscais em um sistema só.
          </p>

          {/* Toggle Mensal / Anual */}
          <div className="pt-2 flex justify-center">
            <div className="inline-flex items-center rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-1">
              <button
                type="button"
                onClick={() => setBillingCycle('monthly')}
                className={`rounded-lg px-4 py-2 text-xs font-semibold transition-colors cursor-pointer ${
                  billingCycle === 'monthly'
                    ? 'bg-[#3D4C20] text-[#FFFDF7]'
                    : 'text-[#4E5C2E] hover:text-[#2C3618]'
                }`}
              >
                Cobrança Mensal
              </button>
              <button
                type="button"
                onClick={() => setBillingCycle('annual')}
                className={`rounded-lg px-4 py-2 text-xs font-semibold transition-colors cursor-pointer ${
                  billingCycle === 'annual'
                    ? 'bg-[#3D4C20] text-[#FFFDF7]'
                    : 'text-[#4E5C2E] hover:text-[#2C3618]'
                }`}
              >
                Cobrança Anual (2 meses grátis)
              </button>
            </div>
          </div>
        </section>

        {/* Modo Demonstração aberto para todos */}
        {(onOpenPublicCustomerDemo || onOpenPublicPdvDemo) && (
          <section className="rounded-2xl border border-[#3D4C20]/30 bg-[#FFFDF7] p-5 sm:p-6">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
              <div className="max-w-xl">
                <p className="text-xs font-semibold uppercase tracking-wide text-[#556B2F]">
                  Acesso aberto · Sem cadastro
                </p>
                <h2 className="mt-1 text-xl font-bold text-[#2C3618]">
                  Teste o modo demonstração agora mesmo
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-[#4E5C2E]">
                  Veja a loja on-line como o cliente vê, ou venda no caixa com a balança ligada ao computador ou digitando o peso.
                </p>
              </div>
              <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap">
                {onOpenPublicCustomerDemo && (
                  <button
                    type="button"
                    onClick={onOpenPublicCustomerDemo}
                    className="inline-flex items-center justify-center gap-2 rounded-xl border border-[#3D4C20]/35 bg-[#EBF0DB] px-4 py-2.5 text-sm font-semibold text-[#2C3618] hover:bg-[#DFE8C6] transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <ShoppingBag className="h-4 w-4 text-[#3D4C20]" />
                    Abrir Vitrine Demo (Cliente)
                  </button>
                )}
                {onOpenPublicPdvDemo && (
                  <button
                    type="button"
                    onClick={onOpenPublicPdvDemo}
                    className="inline-flex items-center justify-center gap-2 rounded-xl bg-[#3D4C20] px-4 py-2.5 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <Scale className="h-4 w-4" />
                    Testar PDV com Balança Demo
                  </button>
                )}
              </div>
            </div>
          </section>
        )}

        {/* Cards dos planos */}
        <section className="grid grid-cols-1 gap-6 lg:grid-cols-3 items-stretch">
          {PLAN_ORDER.map((planId) => {
            const plan = PLAN_CATALOG[planId];
            const isPopular = planId === 'essential';
            const isAnnual = billingCycle === 'annual';

            return (
              <div
                key={plan.id}
                className={`flex flex-col rounded-2xl border p-6 transition-colors ${
                  isPopular
                    ? 'border-[#3D4C20] bg-[#FFFDF7] ring-2 ring-[#3D4C20]/15'
                    : 'border-[#DFD6BE] bg-[#FFFDF7]'
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h2 className="text-xl font-bold text-[#2C3618]">{plan.name}</h2>
                    <p className="mt-1 text-xs leading-relaxed text-[#4E5C2E]">
                      {plan.tagline}
                    </p>
                  </div>
                  {plan.badge && (
                    <span className="shrink-0 rounded-md bg-[#EBF0DB] px-2.5 py-1 text-[11px] font-bold text-[#3D4C20]">
                      {plan.badge}
                    </span>
                  )}
                </div>

                <div className="mt-6 border-y border-[#DFD6BE] py-5">
                  <div className="flex items-baseline gap-1.5">
                    <span className="text-3xl font-bold text-[#2C3618] tabular-nums">
                      {formatBRL(isAnnual ? plan.annualTotalBrl : plan.monthlyPriceBrl)}
                    </span>
                    <span className="text-xs font-medium text-[#4E5C2E]">{isAnnual ? 'por ano' : 'por mês'}</span>
                  </div>
                  <p className="mt-1 text-xs text-[#4E5C2E] tabular-nums">
                    {isAnnual
                      ? `Dá ${formatBRL(plan.annualMonthlyPriceBrl)} por mês, pago de uma vez.`
                      : `Ou ${formatBRL(plan.annualTotalBrl)} por ano, pago de uma vez.`}
                  </p>
                </div>

                <ul className="mt-5 flex-1 space-y-2.5 text-sm text-[#2C3618]">
                  {plan.highlights.map((item) => (
                    <li key={item} className="flex items-start gap-2.5">
                      <Check className="mt-0.5 h-4 w-4 shrink-0 text-[#3D4C20]" />
                      <span className="text-xs leading-relaxed">{item}</span>
                    </li>
                  ))}
                </ul>

                <button
                  type="button"
                  onClick={() => (provider ? onContract({ planId, billingCycle, addons: {} }) : scrollToContact(planId))}
                  className={`mt-6 w-full rounded-lg py-2.5 text-sm font-semibold transition-colors cursor-pointer ${
                    isPopular
                      ? 'bg-[#3D4C20] text-[#FFFDF7] hover:bg-[#4B5D28]'
                      : 'border border-[#3D4C20]/40 bg-[#FAF6EC] text-[#2C3618] hover:bg-[#EBF0DB]'
                  }`}
                >
                  {provider ? `Contratar ${plan.name}` : `Quero saber mais sobre ${plan.name}`}
                </button>
                {provider && (
                  <p className="mt-3 flex flex-wrap justify-center gap-x-4 gap-y-1 text-xs font-semibold text-[#3D4C20]">
                    <button type="button" onClick={() => void openTerms(planId)} className="underline cursor-pointer">
                      Ler o contrato
                    </button>
                    <button type="button" onClick={() => scrollToContact(planId)} className="underline cursor-pointer">
                      Tirar dúvidas
                    </button>
                  </p>
                )}
              </div>
            );
          })}
        </section>

        {termsError && (
          <p role="alert" className="rounded-lg border border-[#B55835]/30 bg-[#F8E9DF] px-3.5 py-2.5 text-xs font-medium text-[#964427]">
            {termsError}
          </p>
        )}

        {/* Add-ons */}
        <section className="rounded-2xl border border-[#DFD6BE] bg-[#FFFDF7] p-6 space-y-4">
          <div>
            <h2 className="text-lg font-bold text-[#2C3618]">Adicionais</h2>
            <p className="text-xs text-[#4E5C2E] mt-1">Some ao plano só o que falta, sem mudar de plano.</p>
          </div>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            {PUBLIC_ADDON_ORDER.map((aid) => {
              const addon = ADDON_CATALOG[aid];
              return (
                <div
                  key={addon.id}
                  className="rounded-xl border border-[#DFD6BE] bg-[#FAF6EC] p-4 flex flex-col justify-between gap-3"
                >
                  <div>
                    <p className="text-sm font-bold text-[#2C3618]">{addon.name}</p>
                    <p className="mt-1 text-xs leading-relaxed text-[#4E5C2E]">
                      {addon.description}
                    </p>
                  </div>
                  <p className="text-sm font-bold text-[#3D4C20] tabular-nums">
                    +{formatBRL(addon.monthlyPriceBrl)}/mês
                  </p>
                </div>
              );
            })}
          </div>
        </section>

        {/* Tabela comparativa */}
        <section className="rounded-2xl border border-[#DFD6BE] bg-[#FFFDF7] p-6 space-y-4">
          <h2 className="text-lg font-bold text-[#2C3618]">Compare os planos</h2>
          <div
            className="overflow-x-auto rounded-lg focus:outline-none focus:ring-2 focus:ring-[#3D4C20]/40"
            tabIndex={0}
            role="region"
            aria-label="Tabela comparativa de planos CampoPet"
          >
            <table className="w-full min-w-[620px] text-left text-xs">
              <thead>
                <tr className="border-b border-[#DFD6BE] text-[#4E5C2E]">
                  <th className="py-3 pr-4 font-semibold">Recurso</th>
                  <th className="py-3 px-4 font-semibold">Starter</th>
                  <th className="py-3 px-4 font-bold text-[#3D4C20]">Essential</th>
                  <th className="py-3 pl-4 font-semibold">Pro</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#DFD6BE]/70 text-[#2C3618]">
                {COMPARISON_ROWS.map((row) => (
                  <tr key={row.label}>
                    <td className="py-3 pr-4 font-medium">{row.label}</td>
                    <td className="py-3 px-4 text-[#4E5C2E]">{row.starter}</td>
                    <td className="py-3 px-4 font-semibold text-[#3D4C20]">{row.essential}</td>
                    <td className="py-3 pl-4 text-[#4E5C2E]">{row.pro}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* Área de contato */}
        <section
          id="contato-campopet"
          className="grid grid-cols-1 gap-8 rounded-2xl border border-[#3D4C20]/30 bg-[#FFFDF7] p-6 sm:p-8 lg:grid-cols-12"
        >
          <div className="lg:col-span-5 space-y-4">
            <div className="inline-flex items-center gap-2 rounded-md bg-[#EBF0DB] px-2.5 py-1 text-xs font-semibold text-[#3D4C20]">
              <Mail className="h-3.5 w-3.5" />
              Atendimento CampoPet
            </div>
            <h2 className="text-2xl font-bold text-[#2C3618]">
              Quer mais informações sobre os planos?
            </h2>
            <p className="text-sm leading-relaxed text-[#4E5C2E]">
              Deixe seu nome e um telefone com WhatsApp. A gente retorna para tirar dúvidas ou liberar o teste grátis.
            </p>
            <div className="space-y-2 rounded-xl border border-[#DFD6BE] bg-[#FAF6EC] p-4 text-xs text-[#4E5C2E]">
              <div className="flex items-start gap-2">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#3D4C20]" />
                <span>
                  Usamos seus dados só para responder a este contato.
                </span>
              </div>
              <div className="flex items-start gap-2">
                <Mail className="mt-0.5 h-4 w-4 shrink-0 text-[#3D4C20]" />
                <span>
                  E-mail: <strong className="text-[#2C3618]">{provider?.contactEmail || 'erik.honorato_rod@outlook.com'}</strong>
                </span>
              </div>
            </div>
          </div>

          <div className="lg:col-span-7">
            {submittedInfo ? (
              <div className="rounded-xl border border-[#556B2F]/40 bg-[#EBF0DB] p-6 space-y-4">
                <div className="flex items-center gap-2.5 text-[#3D4C20]">
                  <CheckCircle2 className="h-6 w-6 shrink-0" />
                  <h3 className="text-lg font-bold">Contato enviado com sucesso!</h3>
                </div>
                <p className="text-sm text-[#2C3618] leading-relaxed">
                  Obrigado, <strong>{submittedInfo.fullName}</strong>. Recebemos seu telefone (<strong>{submittedInfo.phone}</strong>) e registramos sua solicitação na aba exclusiva da CampoPet (protocolo <span className="font-mono">{submittedInfo.leadId}</span>).
                </p>
                <p className="text-xs text-[#4E5C2E]">
                  {submittedInfo.emailDelivered
                    ? `Uma cópia também foi encaminhada por e-mail para ${submittedInfo.destinationEmail}.`
                    : `Sua solicitação já está salva para o e-mail ${submittedInfo.destinationEmail} e no painel administrativo CampoPet.`}
                </p>
                <div className="flex flex-wrap gap-3 pt-1">
                  <a
                    href={mailtoHref}
                    className="inline-flex items-center gap-2 rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28]"
                  >
                    <Mail className="h-3.5 w-3.5" />
                    Abrir também no meu e-mail
                  </a>
                  <button
                    type="button"
                    onClick={() => setSubmittedInfo(null)}
                    className="rounded-lg border border-[#3D4C20]/30 bg-[#FFFDF7] px-4 py-2 text-xs font-semibold text-[#2C3618] hover:bg-[#FAF6EC] cursor-pointer"
                  >
                    Enviar outro contato
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={handleSubmitContact} className="space-y-4">
                {/* Honeypot anti-spam invisível */}
                <input
                  type="text"
                  tabIndex={-1}
                  autoComplete="off"
                  value={companyWebsite}
                  onChange={(e) => setCompanyWebsite(e.target.value)}
                  className="hidden"
                  aria-hidden="true"
                />

                <div>
                  <label
                    htmlFor="lead-full-name"
                    className="block text-xs font-semibold text-[#2C3618]"
                  >
                    Nome completo *
                  </label>
                  <div className="relative mt-1.5">
                    <User className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#687745]" />
                    <input
                      id="lead-full-name"
                      type="text"
                      required
                      maxLength={140}
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      placeholder="Ex.: Carlos Eduardo Almeida"
                      className="w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] py-2.5 pl-9 pr-3 text-sm text-[#2C3618] placeholder:text-[#687745] focus:border-[#3D4C20] focus:outline-none"
                    />
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="lead-phone"
                    className="block text-xs font-semibold text-[#2C3618]"
                  >
                    Número de telefone para WhatsApp *
                  </label>
                  <div className="relative mt-1.5">
                    <Phone className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#687745]" />
                    <input
                      id="lead-phone"
                      type="tel"
                      required
                      maxLength={30}
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      placeholder="Ex.: (16) 99999-9999"
                      className="w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] py-2.5 pl-9 pr-3 text-sm text-[#2C3618] placeholder:text-[#687745] focus:border-[#3D4C20] focus:outline-none"
                    />
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="lead-plan"
                    className="block text-xs font-semibold text-[#2C3618]"
                  >
                    Plano de interesse
                  </label>
                  <select
                    id="lead-plan"
                    value={interestedPlan}
                    onChange={(e) =>
                      setInterestedPlan(
                        e.target.value as 'starter' | 'essential' | 'pro' | 'indeciso',
                      )
                    }
                    className="mt-1.5 w-full rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2.5 text-sm text-[#2C3618] focus:border-[#3D4C20] focus:outline-none"
                  >
                    <option value="starter">
                      Starter — {formatBRL(PLAN_CATALOG.starter.monthlyPriceBrl)}/mês
                    </option>
                    <option value="essential">
                      Essential — {formatBRL(PLAN_CATALOG.essential.monthlyPriceBrl)}/mês (Mais Popular)
                    </option>
                    <option value="pro">
                      Pro — {formatBRL(PLAN_CATALOG.pro.monthlyPriceBrl)}/mês (Multi-Loja)
                    </option>
                    <option value="indeciso">Ainda estou escolhendo / Quero demonstração</option>
                  </select>
                </div>

                {errorMsg && (
                  <div className="rounded-lg border border-[#B55835]/30 bg-[#F8E9DF] px-3.5 py-2.5 text-xs font-medium text-[#964427]">
                    {errorMsg}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[#3D4C20] px-5 py-3 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 transition-colors cursor-pointer"
                >
                  <Send className="h-4 w-4" />
                  {submitting ? 'Enviando contato...' : 'Enviar para mais informações'}
                </button>
              </form>
            )}
          </div>
        </section>
      </main>

      {provider && (
        <footer className="border-t border-[#DFD6BE] bg-[#FFFDF7] px-4 py-6 text-xs leading-relaxed text-[#4E5C2E] sm:px-6">
          <div className="mx-auto max-w-6xl">
            <p>
              <strong className="text-[#2C3618]">{provider.legalName}</strong> · {formatCpfOrCnpj(provider.document)} · {provider.address}
            </p>
            <p>
              Atendimento: {provider.contactEmail} · {provider.contactPhone}. Privacidade e dados pessoais: {provider.privacyContact}.
            </p>
          </div>
        </footer>
      )}
    </div>
  );
};
