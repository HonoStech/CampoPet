import React from 'react';
import type { TaxImpact, TaxProductNote } from '../../types/domain.ts';
import { countLabel, SECONDARY, TEXT } from './panel.ts';

const SUMMARY = 'cursor-pointer text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6]';
const LIST = 'mt-2 divide-y divide-[#DFD6BE]/70 text-xs dark:divide-[#323A27]';

interface ProductNotesProps {
  title: string;
  hint: string;
  total: number;
  products: TaxProductNote[];
  isOpen?: boolean;
  onAdjust?: (product: TaxProductNote) => void;
}

const ProductNotes: React.FC<ProductNotesProps> = ({ title, hint, total, products, isOpen, onAdjust }) =>
  total === 0 ? null : (
    <details open={isOpen}>
      <summary className={SUMMARY}>
        {title} ({total})
      </summary>
      <p className={`mt-1 ${TEXT}`}>{hint}</p>
      <ul className={LIST}>
        {products.map((product) => (
          <li key={product.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span className="min-w-0 flex-1">
              <span className="font-medium">{product.name}</span> <span className={TEXT}>NCM {product.ncm || 'não informado'}</span>
              <span className={`block ${TEXT}`}>{product.text}</span>
            </span>
            {onAdjust && (
              <button type="button" onClick={() => onAdjust(product)} className={SECONDARY}>
                Ajustar
              </button>
            )}
          </li>
        ))}
      </ul>
      {total > products.length && <p className={TEXT}>Aparecem os {products.length} primeiros. Resolva estes para ver os próximos.</p>}
    </details>
  );

interface TaxImpactViewProps {
  impact: TaxImpact;
  /** Abre o ajuste do produto. Sem ele, as listas são só para ler. */
  onAdjust?: (product: TaxProductNote) => void;
}

/** O que a tabela de impostos faz com os produtos da loja. */
export const TaxImpactView: React.FC<TaxImpactViewProps> = ({ impact, onAdjust }) => (
  <div className="space-y-3">
    <p className="text-xs">
      {countLabel(impact.byTableTotal, 'produto segue', 'produtos seguem')} a tabela.{' '}
      {impact.typedTotal > 0 && `${countLabel(impact.typedTotal, 'usa', 'usam')} os códigos digitados no cadastro.`}
    </p>
    {impact.changedTotal > 0 && (
      <details open>
        <summary className={SUMMARY}>{countLabel(impact.changedTotal, 'produto muda de imposto', 'produtos mudam de imposto')}</summary>
        <ul className={LIST}>
          {impact.changes.map(({ before, after, count, names }) => (
            <li key={`${before}${after}`} className="space-y-0.5 py-2">
              <p className="font-medium">
                {names.join(', ')}
                {count > names.length && ` e mais ${count - names.length}`}
              </p>
              <p className={TEXT}>Hoje: {before}</p>
              <p>Passa a ser: {after}</p>
            </li>
          ))}
        </ul>
      </details>
    )}
    <ProductNotes
      title="Falta completar"
      hint="A nota destes produtos não sai até a loja responder."
      total={impact.pendingTotal}
      products={impact.pending}
      isOpen
      onAdjust={onAdjust}
    />
    <ProductNotes
      title="Para conferir"
      hint="As notas destes produtos já saem. Veja se está certo."
      total={impact.reviewTotal}
      products={impact.review}
      onAdjust={onAdjust}
    />
    <ProductNotes
      title="Fora da tabela"
      hint="Continuam com os códigos digitados no cadastro."
      total={impact.outsideTotal}
      products={impact.outside}
      onAdjust={onAdjust}
    />
  </div>
);
