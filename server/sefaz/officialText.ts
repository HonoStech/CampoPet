/** Texto digitado pela loja do jeito que os sistemas do governo aceitam, nos campos e na assinatura do XML. */

/** O teclado do celular troca aspas e traços por versões que a SEFAZ não aceita. */
const KEYBOARD_VARIANTS: Record<string, string> = { '“': '"', '”': '"', '„': '"', '‘': "'", '’': "'", '–': '-', '—': '-', '•': '-', '…': '...' };

/** Os esquemas aceitam do espaço ao "ÿ": o que não tem equivalente (emoji, por exemplo) sai. */
export function officialText(value: unknown): string {
  return String(value ?? '')
    .normalize('NFC')
    .replace(/[“”„‘’–—•…]/g, (char) => KEYBOARD_VARIANTS[char])
    .replace(/\s+/g, ' ')
    .replace(/[^ -~¡-ÿ]/g, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/**
 * Aspas dentro de um texto precisam ir como estão: o governo as lê assim ao conferir a assinatura (C14N).
 * A biblioteca assina `&quot;` ao pé da letra, e a nota seria recusada com "assinatura difere do calculado".
 */
export function plainQuotes(xml: string): string {
  return xml.replace(/>[^<]*</g, (text) => text.replace(/&quot;/g, '"').replace(/&apos;/g, "'"));
}
