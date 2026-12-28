/** Lê o texto do contrato linha a linha, para a tela e o PDF mostrarem os mesmos títulos, itens e destaques. */

export interface LegalLine {
  kind: 'title' | 'heading' | 'item' | 'paragraph';
  spans: Array<{ text: string; strong: boolean }>;
}

export function parseLegalText(text: string): LegalLine[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [, mark = ''] = /^(#{1,2} |- )/.exec(line) || [];
      const kind =
        mark === '# ' ? 'title' : mark === '## ' ? 'heading' : mark === '- ' || /^[a-z]\) /.test(line) ? 'item' : 'paragraph';
      // Nos trechos separados por "**", os de posição ímpar são os destacados.
      const spans = line
        .slice(mark.length)
        .split('**')
        .map((part, i) => ({ text: part, strong: i % 2 === 1 }))
        .filter((span) => span.text);
      return { kind, spans };
    });
}
