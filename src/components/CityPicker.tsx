import React, { useEffect, useId, useState } from 'react';
import { fetchCitiesOfUf, type CityOption } from '../lib/apiClient.ts';
import { UF_NAMES } from '../lib/ufFiscalRules.ts';
import { normalizeSearchText } from '../lib/utils.ts';

export interface CityValue {
  uf: string;
  /** Código IBGE de 7 dígitos; vazio enquanto só o estado foi escolhido. */
  code: string;
  name: string;
}

export const EMPTY_CITY: CityValue = { uf: '', code: '', name: '' };

export const cityLabel = (city: CityValue) => (city.code ? `${city.name} / ${city.uf}` : '');

const FIELD =
  'mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-sm text-[#2C3618] dark:text-[#F4F1E6] disabled:opacity-60';

const LABEL = 'block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]';

interface CityPickerProps {
  value: CityValue;
  onChange: (next: CityValue) => void;
  disabled?: boolean;
  required?: boolean;
  fieldClassName?: string;
  labelClassName?: string;
}

/** Estado e município da lista oficial do IBGE: o código vai na nota e define as regras do município. */
export const CityPicker: React.FC<CityPickerProps> = ({
  value,
  onChange,
  disabled,
  required,
  fieldClassName = FIELD,
  labelClassName = LABEL,
}) => {
  const id = useId();
  const [loaded, setLoaded] = useState<{ uf: string; cities: CityOption[]; error: string }>({ uf: '', cities: [], error: '' });
  const [attempt, setAttempt] = useState(0);
  const [search, setSearch] = useState('');
  const { uf } = value;

  useEffect(() => {
    if (!uf) return;
    let isStale = false;
    fetchCitiesOfUf(uf)
      .then((cities) => !isStale && setLoaded({ uf, cities, error: '' }))
      .catch((err: unknown) => {
        if (!isStale) setLoaded({ uf, cities: [], error: err instanceof Error ? err.message : 'Falha ao carregar os municípios.' });
      });
    return () => {
      isStale = true;
    };
  }, [uf, attempt]);

  const isLoading = Boolean(uf) && loaded.uf !== uf;
  const cities = loaded.uf === uf ? loaded.cities : [];
  // Mantém visível o município já gravado enquanto a lista carrega.
  const matches = cities.filter((c) => normalizeSearchText(c.name).includes(normalizeSearchText(search)));
  const isListed = matches.some((c) => c.code === value.code);

  return (
    <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-2">
      <div>
        <label htmlFor={`${id}-uf`} className={labelClassName}>
          Estado
        </label>
        <select
          id={`${id}-uf`}
          disabled={disabled}
          required={required}
          value={uf}
          onChange={(e) => {
            setSearch('');
            onChange({ uf: e.target.value, code: '', name: '' });
          }}
          className={fieldClassName}
        >
          <option value="">Escolha</option>
          {Object.entries(UF_NAMES).map(([key, name]) => (
            <option key={key} value={key}>
              {name}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label htmlFor={`${id}-city`} className={labelClassName}>
          Município
        </label>
        {cities.length > 20 && !disabled && (
          <input
            type="search"
            aria-label="Buscar município"
            placeholder="Buscar pelo nome"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            // Dentro de um formulário, Enter na busca não pode salvar o cadastro.
            onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
            className={fieldClassName}
          />
        )}
        <select
          id={`${id}-city`}
          // Enquanto a lista carrega, o campo continua ativo: desativado, o navegador deixaria salvar sem município.
          disabled={disabled}
          required={required}
          value={value.code}
          onChange={(e) => {
            const city = cities.find((c) => c.code === e.target.value);
            onChange({ uf, code: city?.code || '', name: city?.name || '' });
          }}
          className={fieldClassName}
        >
          <option value="">{isLoading ? 'Carregando…' : !uf ? 'Escolha o estado primeiro' : search ? `Escolha (${matches.length})` : 'Escolha'}</option>
          {value.code && !isListed && <option value={value.code}>{value.name}</option>}
          {matches.map((c) => (
            <option key={c.code} value={c.code}>
              {c.name}
            </option>
          ))}
        </select>
        {loaded.uf === uf && loaded.error && (
          <p role="alert" className="mt-1 text-[11px] text-[#964427] dark:text-[#F2A990]">
            {loaded.error}{' '}
            <button type="button" onClick={() => setAttempt((n) => n + 1)} className="font-semibold underline cursor-pointer">
              Tentar de novo
            </button>
          </p>
        )}
      </div>
    </div>
  );
};
