import React, { useState } from 'react';
import { ArrowRight, ShieldCheck, Store } from 'lucide-react';
import { signInWithGoogle } from '../lib/firebase.ts';
import { BrandLogo } from './BrandLogo.tsx';
import { EntryModeSwitcher } from './EntryModeSwitcher.tsx';
import { PWAInstallButton } from './PWAInstallButton.tsx';
import heroCampoPetImg from '../assets/images/hero_campo_pet_1797277354149.jpg';
import heroCampoPetWebp from '../assets/images/hero_campo_pet_1797277354149.webp';
import heroCampoPet480Webp from '../assets/images/hero_campo_pet_1797277354149_480.webp';

interface LoginScreenProps {
  onOpenPlansInfo?: () => void;
}

export const LoginScreen: React.FC<LoginScreenProps> = ({ onOpenPlansInfo }) => {
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleLogin = async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      await signInWithGoogle();
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code || '')
          : '';
      if (code === 'auth/popup-closed-by-user') {
        setErrorMsg('Janela de login fechada antes da conclusão. Tente novamente.');
      } else if (code === 'auth/popup-blocked') {
        setErrorMsg(
          'O navegador bloqueou a janela do Google. Permita pop-ups para entrar.',
        );
      } else if (code === 'auth/network-request-failed') {
        setErrorMsg('Sem conexão no momento. Verifique sua internet e tente novamente.');
      } else {
        setErrorMsg(
          err instanceof Error
            ? err.message
            : 'Não foi possível entrar com o Google agora.',
        );
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#FAF6EC] flex flex-col">
      <header className="border-b border-[#DFD6BE] bg-[#FFFDF7] px-4 py-3.5 sm:px-6">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3">
          <BrandLogo size="md" />
          <div className="flex flex-wrap items-center gap-3">
            {onOpenPlansInfo && (
              <EntryModeSwitcher
                active="login"
                onChange={(mode) => {
                  if (mode === 'plans') onOpenPlansInfo();
                }}
              />
            )}
            <div className="hidden md:block">
              <PWAInstallButton />
            </div>
          </div>
        </div>
      </header>

      <main className="mx-auto grid w-full max-w-6xl flex-1 grid-cols-1 items-stretch gap-8 px-4 py-8 sm:px-6 lg:grid-cols-12 lg:py-10">
        <div className="flex flex-col justify-center lg:col-span-5">
          <p className="text-xs font-medium tracking-wide text-[#556B2F]">
            Agropecuária e Pet Shop · Simples Nacional
          </p>
          <h1 className="mt-3 text-3xl font-bold leading-tight text-[#2C3618] sm:text-4xl">
            Gestão do balcão ao campo, simples no computador e no celular.
          </h1>
          <p className="mt-3 text-sm leading-relaxed text-[#4E5C2E] sm:text-base">
            Controle de clientes, pets e propriedades rurais, catálogo editável, venda a granel integrada à balança, lotes FEFO e retenção de receitas SIPEAGRO em um único painel.
          </p>

          <div className="mt-6 rounded-2xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 sm:p-6">
            <div className="flex items-center gap-3 text-sm font-semibold text-[#2C3618]">
              <BrandLogo size="sm" />
              <span className="inline-flex items-center gap-1.5">
                <Store className="h-4 w-4 text-[#3D4C20]" />
                Acesso ao painel
              </span>
            </div>
            <p className="mt-1.5 text-sm text-[#4E5C2E]">
              Entre com sua conta Google para acessar o painel da sua unidade ou gerenciar lojas (Administrador Geral).
            </p>

            {errorMsg && (
              <div
                role="alert"
                className="mt-4 rounded-lg border border-[#B55835]/30 bg-[#F8E9DF] px-3.5 py-2.5 text-xs font-medium text-[#964427]"
              >
                {errorMsg}
              </div>
            )}

            <button
              type="button"
              onClick={handleLogin}
              disabled={loading}
              className="mt-5 flex w-full items-center justify-center gap-2.5 rounded-lg bg-[#3D4C20] px-5 py-3 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 transition-colors cursor-pointer whitespace-nowrap"
            >
              {loading ? 'Conectando...' : 'Entrar com Google'}
              <ArrowRight className="h-4 w-4" />
            </button>

            <div className="mt-4 flex items-start gap-2 text-xs text-[#4E5C2E]">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#556B2F]" />
              <span>
                Estoque e dados fiscais isolados por unidade. Prefere testar antes? Clique em{' '}
                <strong className="text-[#2C3618]">Planos e demonstração</strong> no topo.
              </span>
            </div>
          </div>
        </div>

        <div className="lg:col-span-7 flex">
          <div className="relative w-full overflow-hidden rounded-2xl border border-[#DFD6BE] bg-[#F1EBDB] min-h-[300px]">
            <picture className="block h-full w-full">
              <source
                type="image/webp"
                srcSet={`${heroCampoPet480Webp} 480w, ${heroCampoPetWebp} 800w`}
                sizes="(max-width: 1023px) 100vw, 58vw"
              />
              <img
                src={heroCampoPetImg}
                alt="Interior da loja CampoPet com rações, plantas e cão Golden Retriever"
                width={800}
                height={447}
                decoding="async"
                fetchPriority="high"
                referrerPolicy="no-referrer"
                className="h-full w-full object-cover"
              />
            </picture>
            <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/35 to-transparent p-6 text-[#FFFDF7]">
              <p className="text-sm font-medium">
                PDV com balança Serial/USB · Granel FEFO · Vitrine On-line e Assinatura de Ração
              </p>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
};
