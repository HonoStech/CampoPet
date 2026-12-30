import React, { useEffect, useState } from 'react';
import { ShieldCheck, Smartphone } from 'lucide-react';
import { describeSignInError } from '../lib/errorHandling.ts';
import { doOrConfirmAccount, errorCode } from '../lib/secondFactor.ts';
import type { CodeSetup } from '../lib/secondFactorAuth.ts';
import { CodeField } from './SecondFactorDialog.tsx';

const loadModule = () => import('../lib/secondFactorAuth.ts');

const primaryButton =
  'cursor-pointer rounded-lg bg-[#3D4C20] px-4 py-2.5 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60';
const plainButton =
  'cursor-pointer rounded-lg border border-[#DFD6BE] px-4 py-2.5 text-sm font-medium disabled:opacity-60 dark:border-[#323A27]';

function describe(error: unknown): string {
  // O dono da plataforma ainda não ligou o recurso no Google (docs/seguranca.md).
  if (errorCode(error) === 'auth/operation-not-allowed') {
    return 'A verificação em duas etapas ainda não foi liberada na plataforma. Fale com o suporte do CampoPet.';
  }
  return describeSignInError(error);
}

/** Liga e desliga o código do aplicativo autenticador na conta de quem está usando o sistema. */
export const SecondFactorPanel: React.FC = () => {
  const [isOn, setOn] = useState<boolean | null>(null);
  const [setup, setSetup] = useState<CodeSetup | null>(null);
  const [code, setCode] = useState('');
  const [isBusy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  // O Google pediu para confirmar a conta antes; depois disso, a tela continua daqui.
  const [waiting, setWaiting] = useState<(() => Promise<void>) | null>(null);

  useEffect(() => {
    loadModule()
      .then((module) => setOn(module.isCodeOn()))
      .catch((err) => setError(describe(err)));
  }, []);

  const run = async (action: () => Promise<void>, afterConfirm = action) => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const next = await doOrConfirmAccount(action, afterConfirm);
      setWaiting(() => next);
    } catch (err) {
      setError(describe(err));
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    setCode('');
    setSetup(await (await loadModule()).startCodeSetup());
  };
  const confirm = async () => {
    if (!setup) return;
    try {
      await setup.confirm(code);
    } finally {
      setCode('');
    }
    setSetup(null);
    setOn(true);
    setMessage('Código ligado. No próximo login, o CampoPet pede os 6 números do aplicativo.');
  };
  // Enquanto a pessoa confirmava a conta, o código que ela digitou venceu.
  const askNewCode = async () => setMessage('Conta confirmada. Digite o código que está no aplicativo agora.');
  const turnOff = async () => {
    await (await loadModule()).turnCodeOff();
    setOn(false);
    setMessage('Código desligado. Se o sistema pedir, entre de novo com o Google.');
  };

  return (
    <section className="space-y-4 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6 text-[#2C3618] dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#F4F1E6]">
      <div className="flex items-start gap-3">
        <Smartphone className="mt-0.5 h-5 w-5 shrink-0 text-[#3D4C20] dark:text-[#B4BEA3]" />
        <div>
          <h2 className="text-base font-bold">Verificação em duas etapas da sua conta</h2>
          <p className="mt-1 max-w-2xl text-sm text-[#4E5C2E] dark:text-[#B4BEA3]">
            Além da conta Google, o CampoPet pede um código que muda a cada 30 segundos no seu celular. Quem descobrir a sua
            senha não entra sem ele. Funciona com o Google Authenticator, o Microsoft Authenticator e parecidos.
          </p>
        </div>
      </div>

      {message && (
        <p role="status" className="rounded-lg bg-[#EBF0DB] px-4 py-3 text-sm text-[#3D4C20] dark:bg-[#272E20] dark:text-[#D5DFC1]">
          {message}
        </p>
      )}
      {error && (
        <p role="alert" className="rounded-lg bg-[#F8E9DF] px-4 py-3 text-sm text-[#964427] dark:bg-[#341E17] dark:text-[#F2A990]">
          {error}
        </p>
      )}

      {waiting ? (
        <div className="space-y-3">
          <p className="text-sm">Por segurança, confirme a sua conta Google antes de mudar isto.</p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={isBusy}
              onClick={() =>
                run(async () => {
                  await (await loadModule()).confirmGoogleAccount();
                  await waiting();
                }, waiting)
              }
              className={primaryButton}
            >
              Confirmar minha conta
            </button>
            <button type="button" disabled={isBusy} onClick={() => setWaiting(null)} className={plainButton}>
              Cancelar
            </button>
          </div>
        </div>
      ) : setup ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const form = e.currentTarget;
            void run(confirm, askNewCode).then(() => form.querySelector('input')?.focus());
          }}
          className="space-y-4"
        >
          <ol className="list-decimal space-y-4 pl-5 text-sm">
            <li>
              No aplicativo autenticador, toque em adicionar conta e aponte a câmera para esta imagem.
              <img src={setup.qrImage} alt="QR Code para o aplicativo autenticador" width={220} height={220} className="mt-2 rounded-lg bg-white" />
              <span className="mt-2 block text-xs text-[#4E5C2E] dark:text-[#B4BEA3]">
                Não consegue ler a imagem? Digite esta chave no aplicativo:{' '}
                <code className="break-all font-semibold select-all">{setup.key}</code>
              </span>
            </li>
            <li>
              Guarde a chave acima em um lugar seguro, longe do computador da loja. Se perder o celular, é com ela que você
              volta a ter o código em outro aparelho.
            </li>
            <li>
              Digite o código que apareceu no aplicativo.
              <div className="mt-2">
                <CodeField value={code} onChange={setCode} isLocked={isBusy} />
              </div>
            </li>
          </ol>
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={isBusy || code.length !== 6} className={primaryButton}>
              {isBusy ? 'Conferindo...' : 'Ligar o código'}
            </button>
            <button type="button" disabled={isBusy} onClick={() => setSetup(null)} className={plainButton}>
              Cancelar
            </button>
          </div>
        </form>
      ) : isOn ? (
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#3D4C20] dark:text-[#D5DFC1]">
            <ShieldCheck className="h-4 w-4" />
            Ligada
          </span>
          <button
            type="button"
            disabled={isBusy}
            onClick={() => {
              if (window.confirm('Desligar o código? Sua conta volta a depender só do login do Google.')) void run(turnOff);
            }}
            className={plainButton}
          >
            Desligar
          </button>
        </div>
      ) : (
        <button type="button" disabled={isBusy || isOn === null} onClick={() => run(start)} className={primaryButton}>
          {isBusy ? 'Preparando...' : 'Ligar a verificação'}
        </button>
      )}
    </section>
  );
};
