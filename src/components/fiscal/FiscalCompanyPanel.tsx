import React, { useState } from 'react';
import { updateStoreFiscalConfig, type FiscalConfigPayload } from '../../lib/apiClient.ts';
import { TAX_REGIME_LABELS, type FiscalEnvironment, type SanitizedFiscalConfigDTO, type TaxRegime } from '../../types/domain.ts';
import { formatCnpj } from '../../lib/fiscalIdentifiers.ts';
import { simplesRatesToSave } from '../../lib/fiscalScreens.ts';
import { lookupCep } from '../../lib/utils.ts';
import { CityPicker } from '../CityPicker.tsx';
import { CARD, FIELD, LABEL, PRIMARY, TEXT, TITLE, WARNING, type FiscalConfigPanelProps } from './panel.ts';

const toForm = (config: SanitizedFiscalConfigDTO) => ({
  environment: config.environment,
  cnpj: '',
  razaoSocial: config.razaoSocial,
  nomeFantasia: config.nomeFantasia,
  stateRegistration: config.stateRegistration,
  municipalRegistration: config.municipalRegistration,
  phone: config.phone,
  address: config.address,
  city: { uf: config.uf, code: config.cityCode, name: config.cityName },
  taxRegime: config.taxRegime,
  simplesIbs: config.simplesRates ? String(config.simplesRates.ibs) : '',
  simplesCbs: config.simplesRates ? String(config.simplesRates.cbs) : '',
  nfceSerie: config.nfceSerie,
  nfceNextNumber: config.nfceNextNumber,
  nfeSerie: config.nfeSerie,
  nfeNextNumber: config.nfeNextNumber,
});

type CompanyForm = ReturnType<typeof toForm>;

/** Só o que a pessoa mudou nesta tela: o resto pode ter sido alterado por outra pessoa enquanto ela estava aberta. */
function changesOf(form: CompanyForm, opened: CompanyForm): FiscalConfigPayload {
  const changed = <T extends object, K extends keyof T>(now: T, before: T, fields: K[]) =>
    Object.fromEntries(fields.filter((field) => now[field] !== before[field]).map((field) => [field, now[field]])) as Partial<Pick<T, K>>;
  const address = changed(form.address, opened.address, Object.keys(form.address) as Array<keyof CompanyForm['address']>);
  const { rates } = simplesRatesToSave(form, opened);
  return {
    ...changed(form, opened, [
      'environment', 'razaoSocial', 'nomeFantasia', 'stateRegistration', 'municipalRegistration', 'phone',
      'taxRegime', 'nfceSerie', 'nfceNextNumber', 'nfeSerie', 'nfeNextNumber',
    ]),
    ...(form.cnpj ? { cnpj: form.cnpj } : {}),
    ...(Object.keys(address).length > 0 ? { address } : {}),
    ...(form.city.code !== opened.city.code || form.city.uf !== opened.city.uf ? { uf: form.city.uf, cityCode: form.city.code } : {}),
    ...(rates ? { simplesRates: rates } : {}),
  };
}

interface FiscalCompanyPanelProps extends FiscalConfigPanelProps {
  isOwner: boolean;
}

/** Dados da empresa que vão na nota, ambiente da SEFAZ e numeração. */
export const FiscalCompanyPanel: React.FC<FiscalCompanyPanelProps> = ({ storeId, config, busy, run, onConfig, isOwner }) => {
  const [form, setForm] = useState(() => toForm(config));
  /** Como o cadastro estava quando o formulário foi preenchido. */
  const [opened, setOpened] = useState(form);
  const [isEditingCnpj, setIsEditingCnpj] = useState(!config.hasCnpj);

  const text = (
    field: 'razaoSocial' | 'nomeFantasia' | 'stateRegistration' | 'municipalRegistration' | 'phone' | 'nfceSerie' | 'nfeSerie' | 'simplesIbs' | 'simplesCbs',
    label: string,
    props: React.InputHTMLAttributes<HTMLInputElement> = {},
  ) => (
    <label className={LABEL}>
      {label}
      <input type="text" {...props} value={form[field]} onChange={(e) => setForm({ ...form, [field]: e.target.value })} className={FIELD} />
    </label>
  );
  const addressText = (field: keyof typeof form.address, label: string, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <label className={LABEL}>
      {label}
      <input
        type="text"
        {...props}
        value={form.address[field]}
        onChange={(e) => setForm({ ...form, address: { ...form.address, [field]: e.target.value } })}
        className={FIELD}
      />
    </label>
  );
  const nextNumber = (field: 'nfceNextNumber' | 'nfeNextNumber', label: string) => (
    <label className={LABEL}>
      {label}
      <input
        type="number"
        min={1}
        value={form[field]}
        onChange={(e) => setForm({ ...form, [field]: Number(e.target.value) })}
        className={FIELD}
      />
    </label>
  );

  const fillFromCep = async () => {
    const { cep } = form.address;
    if (cep.replace(/\D/g, '').length !== 8) return;
    // Sem resposta do serviço de CEP, o endereço é digitado à mão.
    const found = await lookupCep(cep).catch(() => null);
    if (!found) return;
    setForm((prev) =>
      prev.address.cep !== cep
        ? prev
        : {
            ...prev,
            address: {
              ...prev.address,
              logradouro: found.street || prev.address.logradouro,
              bairro: found.neighborhood || prev.address.bairro,
            },
          },
    );
  };

  const isSwitchingToProduction = form.environment === 'producao' && config.environment !== 'producao';

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (
      isSwitchingToProduction &&
      !window.confirm('Passar para produção? A partir daí, cada nota emitida tem valor fiscal e gera imposto para a loja.')
    ) {
      return;
    }
    void run(async () => {
      const { problem } = simplesRatesToSave(form, opened);
      if (problem) return { problem };
      const { config: saved } = await updateStoreFiscalConfig(storeId, changesOf(form, opened));
      // O servidor pode ter avançado a numeração enquanto o formulário estava aberto.
      setForm(toForm(saved));
      setOpened(toForm(saved));
      setIsEditingCnpj(!saved.hasCnpj);
      onConfig(saved);
      const paused = config.automation.issue.enabled && !saved.automation.issue.enabled ? ' A emissão automática foi suspensa: leia o termo de novo na aba Manual ou automática.' : '';
      return `Cadastro fiscal salvo (${saved.environment === 'producao' ? 'produção' : 'homologação'}).${paused}`;
    });
  };

  if (!isOwner) {
    return (
      <section className={`${CARD} space-y-2`}>
        <h2 className={TITLE}>Dados da empresa</h2>
        <p className={TEXT}>Só o proprietário da loja muda os dados da empresa, a numeração e o ambiente da SEFAZ.</p>
        {config.missingFields.length > 0 && <p className={TEXT}>Para emitir, falta preencher: {config.missingFields.join(', ')}.</p>}
      </section>
    );
  }

  return (
    <form onSubmit={handleSubmit} className={`${CARD} space-y-4`}>
      <div>
        <h2 className={TITLE}>Dados da empresa</h2>
        <p className={`mt-1 ${TEXT}`}>Precisam ser iguais ao cadastro na Receita Federal e na SEFAZ do estado.</p>
      </div>

      {config.missingFields.length > 0 && (
        <p role="status" className={WARNING}>
          Para emitir, falta preencher: {config.missingFields.join(', ')}.
        </p>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          {isEditingCnpj ? (
            <label className={LABEL}>
              CNPJ
              <input
                type="text"
                value={form.cnpj}
                onChange={(e) => setForm({ ...form, cnpj: e.target.value })}
                placeholder="00.000.000/0001-00"
                className={FIELD}
              />
            </label>
          ) : (
            <div className={LABEL}>
              CNPJ
              <p className="mt-1 flex items-center justify-between gap-2 py-2 font-mono text-[#2C3618] dark:text-[#F4F1E6]">
                {formatCnpj(config.cnpj)}
                <button type="button" onClick={() => setIsEditingCnpj(true)} className="font-sans font-semibold underline cursor-pointer">
                  Trocar
                </button>
              </p>
            </div>
          )}
        </div>
        <label className={LABEL}>
          Regime tributário
          <select value={form.taxRegime} onChange={(e) => setForm({ ...form, taxRegime: e.target.value as TaxRegime })} className={FIELD}>
            {Object.entries(TAX_REGIME_LABELS).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {text('razaoSocial', 'Razão social')}
        {text('nomeFantasia', 'Nome fantasia')}
        {text('stateRegistration', 'Inscrição estadual')}
        {text('municipalRegistration', 'Inscrição municipal (só para nota de serviço)')}
      </div>

      <CityPicker value={form.city} onChange={(city) => setForm({ ...form, city })} required />
        {config.sefazHosts && form.city.code === config.cityCode && (
          <p className={TEXT}>
            Notas de {config.cityUf}: NF-e autorizada em {config.sefazHosts.nfe} e NFC-e em {config.sefazHosts.nfce}.
          </p>
        )}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {addressText('cep', 'CEP', { inputMode: 'numeric', onBlur: () => void fillFromCep() })}
        <div className="sm:col-span-2">{addressText('logradouro', 'Rua')}</div>
        {addressText('numero', 'Número')}
        {addressText('complemento', 'Complemento')}
        <div className="sm:col-span-2">{addressText('bairro', 'Bairro')}</div>
        {text('phone', 'Telefone', { inputMode: 'tel' })}
      </div>

      {form.taxRegime === 'simples_nacional' && (
        <fieldset className="space-y-2">
          <legend className={LABEL}>IBS e CBS dentro do Simples (%)</legend>
          <p className={TEXT}>
            Obrigatórios nas notas a partir de 01/03/2027. Peça ao contador as alíquotas efetivas da faixa da sua empresa.
          </p>
          <div className="grid grid-cols-2 gap-3">
            {text('simplesIbs', 'IBS (%)', { inputMode: 'decimal' })}
            {text('simplesCbs', 'CBS (%)', { inputMode: 'decimal' })}
          </div>
        </fieldset>
      )}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {text('nfceSerie', 'Série da NFC-e', { inputMode: 'numeric' })}
        {nextNumber('nfceNextNumber', 'Próxima NFC-e')}
        {text('nfeSerie', 'Série da NF-e', { inputMode: 'numeric' })}
        {nextNumber('nfeNextNumber', 'Próxima NF-e')}
      </div>
      <p className={TEXT}>
        Se a loja já emitia notas por outro sistema, use uma série nova ou continue do último número: a SEFAZ recusa número repetido.
      </p>

      <label className={LABEL}>
        Ambiente da SEFAZ
        <select
          value={form.environment}
          onChange={(e) => setForm({ ...form, environment: e.target.value as FiscalEnvironment })}
          className={FIELD}
        >
          <option value="homologacao">Homologação (teste, sem valor fiscal)</option>
          <option value="producao">Produção (com valor fiscal)</option>
        </select>
      </label>

      <button type="submit" disabled={busy} className={PRIMARY}>
        Salvar cadastro
      </button>
    </form>
  );
};
