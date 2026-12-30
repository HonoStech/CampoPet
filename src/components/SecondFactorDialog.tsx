import React, { useId, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { describeSignInError } from '../lib/errorHandling.ts';
import type { CodeRequest } from '../lib/secondFactor.ts';
import { Dialog } from './Dialog.tsx';

interface CodeFieldProps {
  value: string;
  onChange: (code: string) => void;
  isLocked: boolean;
}

/** Os seis números do aplicativo autenticador. */
export const CodeField: React.FC<CodeFieldProps> = ({ value, onChange, isLocked }) => {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="block text-xs font-semibold">
        Código de 6 números
      </label>
      <input
        id={id}
        type="text"
        inputMode="numeric"
        autoComplete="one-time-code"
        autoFocus
        required
        // Com `disabled`, o campo perderia o foco e fecharia o teclado do celular a cada tentativa.
        readOnly={isLocked}
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 6))}
        placeholder="000000"
        className="mt-1 w-full max-w-56 rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2.5 text-center font-mono text-xl tracking-[0.3em] text-[#2C3618] dark:border-[#323A27] dark:bg-[#161B12] dark:text-[#F4F1E6]"
      />
    </div>
  );
};

/** Pedido do código no meio do login. Aparece sobre qualquer tela em que a pessoa esteja entrando. */
export default function SecondFactorDialog({ request }: { request: CodeRequest }) {
  const [code, setCode] = useState('');
  const [isChecking, setChecking] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    setChecking(true);
    setError('');
    try {
      await request.submit(code);
    } catch (err) {
      setError(describeSignInError(err));
      setCode('');
      form.querySelector('input')?.focus();
    } finally {
      setChecking(false);
    }
  };

  return (
    <Dialog label="Código de verificação" onClose={request.cancel} isLocked={isChecking} className="max-w-sm">
      <form onSubmit={submit} className="space-y-4 p-6">
        <div className="flex items-start gap-3">
          <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-[#3D4C20] dark:text-[#B4BEA3]" />
          <div>
            <h2 className="text-base font-bold">Falta o código</h2>
            <p className="mt-1 text-sm text-[#4E5C2E] dark:text-[#B4BEA3]">
              Abra o aplicativo autenticador no celular e digite o código do CampoPet que aparece agora.
            </p>
          </div>
        </div>
        <CodeField value={code} onChange={setCode} isLocked={isChecking} />
        {error && (
          <p role="alert" className="text-sm text-[#964427] dark:text-[#F2A990]">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={request.cancel}
            disabled={isChecking}
            className="cursor-pointer rounded-lg border border-[#DFD6BE] px-4 py-2.5 text-sm font-medium disabled:opacity-60 dark:border-[#323A27]"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={isChecking || code.length !== 6}
            className="cursor-pointer rounded-lg bg-[#3D4C20] px-4 py-2.5 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60"
          >
            {isChecking ? 'Conferindo...' : 'Entrar'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
