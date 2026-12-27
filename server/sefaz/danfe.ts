/** PDF da nota (DANFE da NF-e e cupom da NFC-e), montado a partir do XML guardado. */
import { GerarCupomUseCase, GerarDanfeUseCase } from '@brasil-fiscal/nfe';

/** Avisos obrigatórios que a biblioteca não imprime. Entram só na cópia usada para o PDF: o XML guardado não muda. */
function withNotices(xml: string, isCanceled: boolean): string {
  const notices = [
    isCanceled && 'NOTA CANCELADA - SEM VALOR FISCAL.',
    /<tpAmb>2<\/tpAmb>/.test(xml) && 'EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL.',
    /<tpEmis>9<\/tpEmis>/.test(xml) && !xml.includes('<protNFe') && 'EMITIDA EM CONTINGENCIA - Pendente de autorizacao.',
  ].filter(Boolean);
  if (notices.length === 0) return xml;
  const text = notices.join(' ');
  if (xml.includes('<infCpl>')) return xml.replace('<infCpl>', `<infCpl>${text} `);
  if (xml.includes('<infAdic>')) return xml.replace('</infAdic>', `<infCpl>${text}</infCpl></infAdic>`);
  return xml.replace('</pag>', `</pag><infAdic><infCpl>${text}</infCpl></infAdic>`);
}

export function renderDanfe(xml: string, isCanceled = false): Promise<Buffer> {
  const printable = withNotices(xml, isCanceled);
  return /<mod>65<\/mod>/.test(xml) ? new GerarCupomUseCase().execute(printable) : new GerarDanfeUseCase().execute(printable);
}
