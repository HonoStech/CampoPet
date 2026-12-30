import { Search } from 'lucide-react';
import React, { useState } from 'react';
import { formatKg, formatQty, textFilter } from '../lib/utils.ts';
import type { Customer, ProductVariant } from '../types/domain.ts';
import { FIELD, LABEL, TEXT } from './fiscal/panel.ts';
import { usePrivacy } from './Privacy.tsx';

const MAX_RESULTS = 8;
export const LINK = 'font-semibold text-[#3D4C20] underline underline-offset-2 disabled:opacity-50 dark:text-[#CBE09A] cursor-pointer';

interface SearchListProps<T extends { id: string }> {
  label: string;
  items: T[];
  textOf: (item: T) => string;
  /** Linha menor abaixo do nome. */
  detailOf?: (item: T) => string;
  /** O que mais encontra o item, além do nome. */
  wordsOf?: (item: T) => string[];
  placeholder?: string;
  isFocused?: boolean;
  onPick: (item: T) => void;
}

/** Como procurar e mostrar um produto da loja. */
export const VARIANT_SEARCH = {
  placeholder: 'Nome, SKU ou código de barras',
  textOf: (v: ProductVariant) => `${v.productName} — ${v.label}`,
  detailOf: (v: ProductVariant) =>
    [`saldo ${v.isBulk ? formatKg(v.stockQty) : `${formatQty(v.stockQty)} un.`}`, v.sku, v.barcode, !v.active && 'inativo'].filter(Boolean).join(' · '),
  wordsOf: (v: ProductVariant) => [v.sku, v.barcode],
};

/** O que encontra um cliente. O documento pode ter sido gravado com ou sem pontuação. */
export const customerWords = (c: Customer) => [c.name, c.document, c.document.replace(/\D/g, ''), c.whatsapp, c.whatsapp.replace(/\D/g, ''), c.city];

/** Como procurar e mostrar um cliente: a busca usa o dado inteiro, e a lista mostra o dado escondido. */
export function useCustomerSearch() {
  const privacy = usePrivacy();
  return {
    placeholder: 'Nome, CPF, CNPJ ou telefone',
    textOf: (c: Customer) => privacy.name(c.name),
    detailOf: (c: Customer) => [c.document ? privacy.document(c.document) : 'sem documento', c.city].filter(Boolean).join(' · '),
    wordsOf: customerWords,
  };
}

/** Busca com os resultados logo abaixo. Serve às listas grandes demais para um campo de opções. */
export function SearchList<T extends { id: string }>({ label, items, textOf, detailOf, wordsOf, placeholder, isFocused = false, onPick }: SearchListProps<T>) {
  const [search, setSearch] = useState('');
  const isEmpty = !search.trim();
  const matches = textFilter(search);
  const found = isEmpty ? (items.length <= MAX_RESULTS ? items : []) : items.filter((item) => matches(textOf(item), ...(wordsOf?.(item) ?? [])));
  return (
    <div className="space-y-2">
      <label className={LABEL}>
        {label}
        <span className="relative block">
          <Search className="pointer-events-none absolute left-2.5 top-3.5 h-3.5 w-3.5 opacity-60" aria-hidden="true" />
          <input
            type="search"
            autoFocus={isFocused}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              // O leitor de código de barras termina com Enter, que aqui não pode enviar o formulário.
              e.preventDefault();
              if (found.length === 1) onPick(found[0]);
            }}
            placeholder={placeholder}
            className={`${FIELD} pl-8`}
          />
        </span>
      </label>
      <ul className="divide-y divide-[#DFD6BE] dark:divide-[#323A27]">
        {found.slice(0, MAX_RESULTS).map((item) => (
          <li key={item.id}>
            <button
              type="button"
              onClick={() => onPick(item)}
              className="w-full px-1 py-2 text-left text-xs text-[#2C3618] hover:bg-[#EFE9D8] dark:text-[#F4F1E6] dark:hover:bg-[#252B1E] cursor-pointer"
            >
              <span className="font-semibold">{textOf(item)}</span>
              <span className={`block ${TEXT}`}>{detailOf?.(item)}</span>
            </button>
          </li>
        ))}
        {!isEmpty && found.length === 0 && <li className={`py-2 ${TEXT}`}>Nada encontrado.</li>}
        {found.length > MAX_RESULTS && <li className={`py-2 ${TEXT}`}>Mais {found.length - MAX_RESULTS}. Escreva mais para achar.</li>}
      </ul>
    </div>
  );
}

interface SearchPickerProps<T extends { id: string }> extends Omit<SearchListProps<T>, 'onPick' | 'isFocused'> {
  /** Vazio enquanto ninguém escolheu. */
  value: string;
  onChange: (id: string) => void;
  /** Existe quando o campo pode ficar sem escolha: diz o que vale nesse caso. */
  emptyText?: string;
}

/** Campo de escolha com busca. */
export function SearchPicker<T extends { id: string }>({ value, onChange, emptyText, ...list }: SearchPickerProps<T>) {
  const [isSearching, setIsSearching] = useState(false);
  const chosen = list.items.find((item) => item.id === value);
  if (isSearching || (!chosen && emptyText === undefined)) {
    return (
      <SearchList
        {...list}
        isFocused={isSearching}
        onPick={(item) => {
          setIsSearching(false);
          onChange(item.id);
        }}
      />
    );
  }
  return (
    <div className="text-xs">
      <p className={LABEL}>{list.label}</p>
      <div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-lg border border-[#DFD6BE] px-3 py-2 text-[#2C3618] dark:border-[#323A27] dark:text-[#F4F1E6]">
        <span className="min-w-0 flex-1">
          <span className="font-semibold">{chosen ? list.textOf(chosen) : emptyText}</span>
          {chosen && <span className={`block ${TEXT}`}>{list.detailOf?.(chosen)}</span>}
        </span>
        <button type="button" onClick={() => setIsSearching(true)} className={LINK}>
          {chosen ? 'Trocar' : 'Escolher'}
        </button>
        {chosen && emptyText !== undefined && (
          <button type="button" onClick={() => onChange('')} className={LINK}>
            Tirar
          </button>
        )}
      </div>
    </div>
  );
}
