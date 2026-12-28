import React, { useState } from 'react';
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
import { submitPlatformContactLead } from '../lib/apiClient.ts';
import { formatBRL } from '../lib/utils.ts';
import type { AddonId, BillingCycle, PlanId } from '../types/domain.ts';
import { BrandLogo } from './BrandLogo.tsx';
import { EntryModeSwitcher } from './EntryModeSwitcher.tsx';
import { PWAInstallButton } from './PWAInstallButton.tsx';

interface PlansShowcasePageProps {
  onBack: () => void;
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
    label: 'Frentes de caixa (PDV simultâneo)',
    starter: '1 caixa',
    essential: 'Até 3 caixas',
    pro: 'Ilimitados',
  },
  {
    label: 'Usuários ativos com controle de perfil',
    starter: 'Até 2 usuários',
    essential: 'Até 5 usuários (RBAC)',
    pro: 'Ilimitados',
  },
  {
    label: 'Lojas / CNPJs',
    starter: '1 unidade',
    essential: '1 unidade (+add-on)',
    pro: 'Até 10 unidades (+add-on)',
  },
  {
    label: 'PDV Offline-First & Fracionamento a Granel',
    starter: 'Incluso',
    essential: 'Incluso',
    pro: 'Incluso',
  },
  {
    label: 'Controle de Lotes & Validade FEFO',
    starter: 'Incluso',
    essential: 'Incluso',
    pro: 'Incluso',
  },
  {
    label: 'Crediário / Caderneta de Fiado',
    starter: 'Incluso',
    essential: 'Incluso',
    pro: 'Incluso',
  },
  {
    label: 'Emissão Fiscal NFC-e / NF-e (Notaas)',
    starter: 'Opcional (Add-on)',
    essential: '500 notas/mês',
    pro: '1.500+ notas/mês',
  },
  {
    label: 'Importação automática de XML de fornecedores',
    starter: 'Opcional (Add-on)',
    essential: 'Incluso',
    pro: 'Incluso',
  },
  {
    label: 'Balança EAN-13 & impressora térmica 58/80mm',
    starter: '—',
    essential: 'Incluso',
    pro: 'Incluso',
  },
  {
    label: 'Financeiro completo (Contas a Pagar/Receber)',
    starter: '—',
    essential: 'Incluso',
    pro: 'Incluso',
  },
  {
    label: 'Multi-Loja consolidado & transferências',
    starter: '—',
    essential: 'Opcional (Add-on)',
    pro: 'Incluso',
  },
  {
    label: 'Auditoria tributária, Curva ABC & API',
    starter: '—',
    essential: '—',
    pro: 'Incluso',
  },
];

export const PlansShowcasePage: React.FC<PlansShowcasePageProps> = ({
  onBack,
  onOpenPublicCustomerDemo,
  onOpenPublicPdvDemo,
}) => {
  const [billingCycle, setBillingCycle] = useState<BillingCycle>('annual');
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
            Teste grátis por {TRIAL_DURATION_DAYS} dias sem cartão de crédito
          </div>
          <h1 className="text-3xl font-bold leading-tight text-[#2C3618] sm:text-4xl">
            Escolha o plano ideal para a sua agropecuária ou pet shop
          </h1>
          <p className="text-base text-[#4E5C2E] leading-relaxed">
            Do pequeno balcão de ração à rede multi-loja: controle lotes FEFO, fracionamento a granel, crediário, PDV com balança Serial/USB e emissão fiscal NFC-e/NF-e em uma única plataforma.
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
                  Explore a vitrine on-line do cliente ou teste na prática o PDV com balança Serial/USB, inserção automática após 1,5 s e lançamento manual de fallback.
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
            const displayPrice =
              billingCycle === 'annual' ? plan.annualMonthlyPriceBrl : plan.monthlyPriceBrl;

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
                      {formatBRL(displayPrice)}
                    </span>
                    <span className="text-xs font-medium text-[#4E5C2E]">/mês</span>
                  </div>
                  {billingCycle === 'annual' ? (
                    <p className="mt-1 text-[11px] font-medium text-[#556B2F] tabular-nums">
                      Cobrado anualmente ({formatBRL(plan.annualTotalBrl)}/ano) · {plan.annualDiscountPercent}% off
                    </p>
                  ) : (
                    <p className="mt-1 text-[11px] text-[#4E5C2E]">
                      Ou {formatBRL(plan.annualMonthlyPriceBrl)}/mês no plano anual
                    </p>
                  )}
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
                  onClick={() => scrollToContact(plan.id)}
                  className={`mt-6 w-full rounded-lg py-2.5 text-sm font-semibold transition-colors cursor-pointer ${
                    isPopular
                      ? 'bg-[#3D4C20] text-[#FFFDF7] hover:bg-[#4B5D28]'
                      : 'border border-[#3D4C20]/40 bg-[#FAF6EC] text-[#2C3618] hover:bg-[#EBF0DB]'
                  }`}
                >
                  Quero saber mais sobre {plan.name}
                </button>
              </div>
            );
          })}
        </section>

        {/* Add-ons */}
        <section className="rounded-2xl border border-[#DFD6BE] bg-[#FFFDF7] p-6 space-y-4">
          <div>
            <h2 className="text-lg font-bold text-[#2C3618]">Módulos adicionais (Add-ons)</h2>
            <p className="text-xs text-[#4E5C2E] mt-1">
              Expanda sua operação sob demanda sem precisar mudar imediatamente de faixa de assinatura.
            </p>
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
          <h2 className="text-lg font-bold text-[#2C3618]">Comparativo rápido de vantagens</h2>
          <div
            className="overflow-x-auto focus:outline-none focus:ring-2 focus:ring-[#3D4C20]/40 rounded-lg"
            tabIndex={0}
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
              Informe seu nome completo e número de telefone para WhatsApp. Sua solicitação é registrada na área exclusiva da CampoPet e encaminhada diretamente para nosso e-mail comercial para retornarmos rapidamente.
            </p>
            <div className="space-y-2 rounded-xl border border-[#DFD6BE] bg-[#FAF6EC] p-4 text-xs text-[#4E5C2E]">
              <div className="flex items-start gap-2">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#3D4C20]" />
                <span>
                  Seus dados são usados exclusivamente para retorno comercial da CampoPet (LGPD).
                </span>
              </div>
              <div className="flex items-start gap-2">
                <Mail className="mt-0.5 h-4 w-4 shrink-0 text-[#3D4C20]" />
                <span>
                  E-mail comercial: <strong className="text-[#2C3618]">erik.honorato_rod@outlook.com</strong>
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
                      Starter — {formatBRL(PLAN_CATALOG.starter.monthlyPriceBrl)}/mês (ou{' '}
                      {formatBRL(PLAN_CATALOG.starter.annualMonthlyPriceBrl)}/mês anual)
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
    </div>
  );
};
