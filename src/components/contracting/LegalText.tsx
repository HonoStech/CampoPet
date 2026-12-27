import React, { useMemo } from 'react';
import { parseLegalText, type LegalLine } from '../../lib/legalText.ts';

const STYLE: Record<LegalLine['kind'], string> = {
  title: 'text-base font-bold',
  heading: 'pt-3 text-sm font-bold',
  paragraph: '',
  item: 'pl-4',
};

/** Texto do contrato na tela, com os mesmos títulos e destaques da cópia em PDF. */
export const LegalText: React.FC<{ text: string }> = ({ text }) => {
  const lines = useMemo(() => parseLegalText(text), [text]);
  return (
    <div className="space-y-1.5 text-[13px] leading-relaxed text-[#2C3618] dark:text-[#F4F1E6]">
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
