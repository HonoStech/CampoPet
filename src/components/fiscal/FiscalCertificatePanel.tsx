import React, { useState } from 'react';
import { Upload } from 'lucide-react';
import { fetchStoreFiscalConfig, removeFiscalCertificateViaServer, uploadFiscalCertificateViaServer } from '../../lib/apiClient.ts';
import { formatCnpj } from '../../lib/fiscalIdentifiers.ts';
import { formatDateBR } from '../../lib/utils.ts';
import type { SanitizedFiscalConfigDTO } from '../../types/domain.ts';
import { CARD, DANGER, FIELD, LABEL, PRIMARY, TEXT, TITLE, WARNING, type FiscalConfigPanelProps } from './panel.ts';

const STATUS_TEXT: Record<SanitizedFiscalConfigDTO['certificate']['status'], string> = {
  missing: 'Nenhum certificado enviado. Sem ele a loja não emite notas.',
  unreadable: 'O certificado guardado não pôde ser aberto. Envie o arquivo de novo.',
  expired: 'O certificado venceu. Envie um novo para voltar a emitir.',
  expiring_soon: 'O certificado vence em breve. Renove com a certificadora e envie o arquivo novo.',
  valid: '',
};

const readFileBase64 = async (file: File): Promise<string> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

interface FiscalCertificatePanelProps extends FiscalConfigPanelProps {
  isOwner: boolean;
}

/** Certificado A1 da loja: assina as notas e identifica a empresa na SEFAZ. */
export const FiscalCertificatePanel: React.FC<FiscalCertificatePanelProps> = ({ storeId, config, busy, run, onConfig, isOwner }) => {
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState('');
  const { certificate } = config;

  const handleUpload = (e: React.FormEvent) => {
    e.preventDefault();
    if (!file) return;
    void run(async () => {
      const res = await uploadFiscalCertificateViaServer(storeId, { pfxBase64: await readFileBase64(file), password });
      setFile(null);
      setPassword('');
      onConfig((await fetchStoreFiscalConfig(storeId)).config);
      return `Certificado de ${res.certificate.subject} guardado. Vale até ${formatDateBR(res.certificate.validUntil)}.`;
    });
  };

  const handleRemove = () => {
    if (!window.confirm('Remover o certificado? A loja para de emitir notas até você enviar outro.')) return;
    void run(async () => {
      onConfig((await removeFiscalCertificateViaServer(storeId)).config);
      return 'Certificado removido.';
    });
  };

  return (
    <section className={`${CARD} space-y-4`}>
      <div>
        <h2 className={TITLE}>Certificado digital A1</h2>
        <p className={`mt-1 ${TEXT}`}>
          Arquivo .pfx ou .p12 do CNPJ da loja, comprado de uma certificadora. Ele e a senha ficam criptografados no servidor e não voltam para a tela.
        </p>
      </div>

      {certificate.installed && (
        <dl className="space-y-1 text-xs text-[#2C3618] dark:text-[#F4F1E6]">
          <div>
            <dt className="inline font-semibold">Titular: </dt>
            <dd className="inline">{certificate.subject}</dd>
          </div>
          <div>
            <dt className="inline font-semibold">CNPJ: </dt>
            <dd className="inline font-mono">{formatCnpj(certificate.cnpj) || 'não informado no certificado'}</dd>
          </div>
          <div>
            <dt className="inline font-semibold">Vale até: </dt>
            <dd className="inline">{certificate.validUntil ? formatDateBR(certificate.validUntil) : 'não informado'}</dd>
          </div>
        </dl>
      )}
      {STATUS_TEXT[certificate.status] && !config.isDemo && (
        <p role="status" className={WARNING}>
          {STATUS_TEXT[certificate.status]}
        </p>
      )}

      <form onSubmit={handleUpload} className="space-y-3">
        <label className="flex cursor-pointer flex-col items-center rounded-xl border-2 border-dashed border-[#DFD6BE] dark:border-[#323A27] p-5 text-center text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#F7F3E7] dark:hover:bg-[#161A12]">
          <Upload className="mb-1.5 h-5 w-5" />
          {file?.name || (certificate.installed ? 'Escolher outro arquivo' : 'Escolher o arquivo do certificado')}
          <input type="file" accept=".pfx,.p12" onChange={(e) => setFile(e.target.files?.[0] || null)} className="sr-only" />
        </label>
        <label className={LABEL}>
          Senha do certificado
          <input
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className={FIELD}
          />
        </label>
        <div className="flex flex-wrap gap-2">
          <button type="submit" disabled={busy || !file || !password} className={PRIMARY}>
            Enviar certificado
          </button>
          {certificate.installed && isOwner && (
            <button type="button" disabled={busy} onClick={handleRemove} className={DANGER}>
              Remover certificado
            </button>
          )}
        </div>
        {certificate.installed && !isOwner && <p className={TEXT}>Só o proprietário da loja remove o certificado.</p>}
      </form>
    </section>
  );
};
