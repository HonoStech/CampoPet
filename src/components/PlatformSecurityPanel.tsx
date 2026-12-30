import React, { useCallback, useEffect, useState } from 'react';
import { fetchPlatformSecurity, savePlatformSecurity, type PlatformSecurity } from '../lib/apiClient.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { readPlatformAudit, type PlatformAuditLog } from '../lib/platformAudit.ts';
import { AuditList } from './AuditList.tsx';
import { SecondFactorPanel } from './SecondFactorPanel.tsx';

const card =
  'space-y-4 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6 text-[#2C3618] dark:border-[#323A27] dark:bg-[#1D2218] dark:text-[#F4F1E6]';

/** Aba Segurança do administrador geral: o código da conta, a exigência para todos e a trilha da plataforma. */
export const PlatformSecurityPanel: React.FC = () => {
  const [security, setSecurity] = useState<PlatformSecurity | null>(null);
  const [logs, setLogs] = useState<PlatformAuditLog[]>([]);
  const [isSaving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const found = await fetchPlatformSecurity();
      setSecurity(found);
      if (!found.isRequired || found.hasSecondFactor) setLogs(await readPlatformAudit());
    } catch (err) {
      setError(classifyError(err).userMessage);
    }
  }, []);
  useEffect(() => void load(), [load]);

  const toggleRequired = async () => {
    if (!security) return;
    setSaving(true);
    setError('');
    try {
      await savePlatformSecurity(!security.isRequired);
      await load();
    } catch (err) {
      setError(classifyError(err).userMessage);
    } finally {
      setSaving(false);
    }
  };

  const isLockedOut = Boolean(security?.isRequired && !security.hasSecondFactor);

  return (
    <div className="space-y-4">
      {isLockedOut && (
        <p role="alert" className="rounded-xl border border-[#B55835]/30 bg-[#F8E9DF] px-4 py-3 text-sm text-[#964427] dark:bg-[#341E17] dark:text-[#F2A990]">
          O código de verificação é obrigatório para administradores gerais, e você entrou sem ele. Ligue o código abaixo, saia
          e entre de novo: as lojas e os convites só aparecem depois disso.
        </p>
      )}
      {error && (
        <p role="alert" className="rounded-lg border border-[#B55835]/30 bg-[#F8E9DF] px-4 py-3 text-sm text-[#964427] dark:bg-[#341E17] dark:text-[#F2A990]">
          {error}
        </p>
      )}

      <SecondFactorPanel />

      {security && !isLockedOut && (
        <section className={card}>
          <h2 className="text-base font-bold">Código obrigatório para administradores gerais</h2>
          <p className="max-w-2xl text-sm text-[#4E5C2E] dark:text-[#B4BEA3]">
            {security.isRequired
              ? 'Está obrigatório. Quem entra sem o código não vê nem muda nada das lojas.'
              : security.hasSecondFactor
                ? 'Você entrou com o código. Ao tornar obrigatório, os outros administradores gerais também vão precisar dele.'
                : 'Para tornar obrigatório, ligue o código na sua conta, saia e entre de novo com ele. Assim você não fica trancado do lado de fora.'}
          </p>
          <button
            type="button"
            disabled={isSaving || (!security.isRequired && !security.hasSecondFactor)}
            onClick={toggleRequired}
            className="cursor-pointer rounded-lg bg-[#3D4C20] px-4 py-2.5 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {security.isRequired ? 'Deixar de exigir' : 'Tornar obrigatório'}
          </button>
        </section>
      )}

      {security && !isLockedOut && (
        <section className={card}>
          <h2 className="text-base font-bold">Últimas ações dos administradores gerais</h2>
          <AuditList rows={logs} />
        </section>
      )}
    </div>
  );
};
