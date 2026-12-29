import React, { useMemo } from 'react';
import { parseLegalText, type LegalLine } from '../../lib/legalText.ts';

const STYLE: Record<LegalLine['kind'], string> = {
  title: 'text-lg font-bold',
  heading: 'pt-3 text-base font-bold',
  paragraph: '',
  item: 'pl-4',
};

/**
 * Texto do contrato na tela, com os mesmos títulos e destaques da cópia em PDF.
 * Contrato de adesão pede letra de corpo 12 ou maior (Código de Defesa do Consumidor, art. 54, § 3º): 16 px na tela.
 */
export const LegalText: React.FC<{ text: string }> = ({ text }) => {
  const lines = useMemo(() => parseLegalText(text), [text]);
  return (
    <div className="space-y-1.5 text-base leading-relaxed text-[#2C3618] dark:text-[#F4F1E6]">
      {lines.map(({ kind, spans }, i) => {
        const Tag = kind === 'title' ? 'h2' : kind === 'heading' ? 'h3' : 'p';
        return (
          <Tag key={i} className={STYLE[kind]}>
            {spans.map((span, j) => (span.strong ? <strong key={j}>{span.text}</strong> : span.text))}
          </Tag>
        );
      })}
    </div>
  );
};
