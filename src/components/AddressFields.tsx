import React, { useEffect, useRef, useState } from 'react';
import { lookupCep, mergeCepIntoAddress } from '../lib/utils.ts';
import type { DeliveryFiscalAddress } from '../types/domain.ts';
import { CityPicker } from './CityPicker.tsx';
import { FIELD, LABEL } from './fiscal/panel.ts';

export const EMPTY_ADDRESS: DeliveryFiscalAddress = {
  logradouro: '',
  numero: '',
  bairro: '',
  codigoMunicipio: '',
  cidade: '',
  uf: '',
  cep: '',
};

interface AddressFieldsProps {
  value: DeliveryFiscalAddress;
  onChange: (next: DeliveryFiscalAddress) => void;
  required?: boolean;
  fieldClassName?: string;
  labelClassName?: string;
}

/** Endereço em campos, como a nota exige. O CEP preenche o resto; o município vem da lista do IBGE. */
export const AddressFields: React.FC<AddressFieldsProps> = ({ value, onChange, required, fieldClassName = FIELD, labelClassName = LABEL }) => {
  const [cepError, setCepError] = useState('');
  const latest = useRef(value);
  useEffect(() => {
    latest.current = value;
  }, [value]);

  const fillFromCep = async () => {
    const { cep } = value;
    if (cep.replace(/\D/g, '').length !== 8) return;
    // A resposta pode chegar com o resto já digitado, ou com outro CEP no campo.
    const isCurrent = () => latest.current.cep === cep;
    try {
      const found = await lookupCep(cep);
      if (!isCurrent()) return;
      onChange(mergeCepIntoAddress(latest.current, found));
      setCepError('');
    } catch {
      if (isCurrent()) setCepError('Não foi possível consultar o CEP. Preencha o endereço à mão.');
    }
  };

  const input = (field: 'logradouro' | 'numero' | 'bairro' | 'cep', label: string, span: string, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <label className={`${labelClassName} ${span}`}>
      {label}
      <input
        type="text"
        required={required}
        {...props}
        value={value[field]}
        onChange={(e) => onChange({ ...value, [field]: e.target.value })}
        className={fieldClassName}
      />
    </label>
  );

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-6 gap-2">
        {input('cep', 'CEP', 'col-span-2', { inputMode: 'numeric', autoComplete: 'postal-code', onBlur: () => void fillFromCep() })}
        {input('logradouro', 'Rua', 'col-span-4', { autoComplete: 'address-line1' })}
        {input('numero', 'Número', 'col-span-2')}
        {input('bairro', 'Bairro', 'col-span-4')}
      </div>
      {cepError && (
        <p role="status" className="text-[11px] text-[#964427]">
          {cepError}
        </p>
      )}
      <CityPicker
        value={{ uf: value.uf, code: value.codigoMunicipio, name: value.cidade }}
        onChange={(city) => onChange({ ...value, uf: city.uf, codigoMunicipio: city.code, cidade: city.name })}
        required={required}
        fieldClassName={fieldClassName}
        labelClassName={labelClassName}
      />
    </div>
  );
};

export const formatAddress = (a: DeliveryFiscalAddress, complement = '') =>
  [`${a.logradouro}, ${a.numero}`, complement.trim(), a.bairro, `${a.cidade} / ${a.uf}`, `CEP ${a.cep}`].filter(Boolean).join(' · ');
