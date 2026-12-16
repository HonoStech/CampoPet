import React, { useState } from 'react';
import { ArrowRight, ShieldCheck, Store } from 'lucide-react';
import { signInWithGoogle } from '../lib/firebase.ts';
import { PWAInstallButton } from './PWAInstallButton.tsx';

export const LoginScreen: React.FC = () => {
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleLogin = async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      await signInWithGoogle();
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Não foi possível entrar agora.';
      setErrorMsg(msg);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#FAF6EC] flex flex-col">
      <header className="border-b border-[#DFD6BE] bg-[#FFFDF7] px-6 py-4">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-8">
          <span className="text-lg font-bold tracking-tight text-[#3D4C20] whitespace-nowrap shrink-0">
            CampoPet
          </span>
          <div className="flex items-center gap-3 shrink-0">
            <PWAInstallButton />
          </div>
        </div>
      </header>

      <main className="mx-auto grid w-full max-w-6xl flex-1 grid-cols-1 items-stretch gap-8 px-6 py-10 lg:grid-cols-12">
        <div className="flex flex-col justify-center lg:col-span-5">
          <p className="text-xs font-medium tracking-wide text-[#556B2F]">
            Agropecuária e Pet Shop · Simples Nacional
          </p>
          <h1 className="mt-3 text-3xl font-bold leading-tight text-[#2C3618] sm:text-4xl">
            Gestão do balcão ao campo, simples no computador e no celular.
          </h1>
          <p className="mt-4 text-base leading-relaxed text-[#4E5C2E]">
            Controle de clientes, pets e propriedades rurais, catálogo editável por espécie, conversão de saco fechado para granel, lotes FEFO e retenção de receitas SIPEAGRO em um único painel.
          </p>

          <div className="mt-7 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6">
            <div className="flex items-center gap-2.5 text-sm font-semibold text-[#2C3618]">
              <Store className="h-4 w-4 text-[#3D4C20]" />
              Acesso ao painel CampoPet
            </div>
            <p className="mt-1.5 text-sm text-[#4E5C2E]">
              Entre com sua conta Google para acessar o painel da sua unidade, a gestão de lojas (Administrador Geral) ou navegar pela Loja e Cliente Demonstração.
            </p>

            {errorMsg && (
              <div className="mt-4 rounded-lg border border-[#B55835]/30 bg-[#F8E9DF] px-3.5 py-2.5 text-sm text-[#964427]">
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
                Estoque e dados fiscais isolados por unidade; o Administrador Geral gerencia apenas as lojas usuárias sem acesso fiscal.
              </span>
            </div>
          </div>
        </div>

        <div className="lg:col-span-7 flex">
          <div className="relative w-full overflow-hidden rounded-xl border border-[#DFD6BE] bg-[#F1EBDB] min-h-[320px]">
            <img
              src="/src/assets/images/hero_campo_pet_1797277354149.jpg"
              alt="Interior da loja CampoPet com rações, plantas e cão Golden Retriever"
              referrerPolicy="no-referrer"
              className="h-full w-full object-cover"
            />
            <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/35 to-transparent p-6 text-[#FFFDF7]">
              <p className="text-sm font-medium">
                Fase 1 disponível · Acesso, Clientes, Catálogo, Estoque a Granel e Lotes FEFO
              </p>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
};
