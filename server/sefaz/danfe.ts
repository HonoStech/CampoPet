/** PDF da nota (DANFE da NF-e e cupom da NFC-e), montado a partir do XML guardado. */
import { GerarCupomUseCase, GerarDanfeUseCase } from '@brasil-fiscal/nfe';
import QRCode from 'qrcode';

/** Avisos obrigatórios e ajustes de impressão que a biblioteca não trata. Entram só na cópia usada para o PDF: o XML guardado não muda. */
export function preparePrintableXml(xml: string, isCanceled: boolean): string {
  const notices = [
    isCanceled && 'NOTA CANCELADA - SEM VALOR FISCAL.',
    /<tpAmb>2<\/tpAmb>/.test(xml) && 'EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL.',
    /<tpEmis>[679]<\/tpEmis>/.test(xml) && !xml.includes('<protNFe') && 'EMITIDA EM CONTINGENCIA - Pendente de autorizacao.',
  ].filter(Boolean);
  let printable = xml;
  // A biblioteca converte <dhEmi>/<dhRecbto> com Date.getHours() no fuso do servidor (UTC). Sem o sufixo TZD, preserva a hora exata da nota.
  printable = printable.replace(
    /<(dhEmi|dhRecbto)>(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:[+-]\d{2}:\d{2}|Z)<\/\1>/g,
    '<$1>$2</$1>',
  );
  // A partir de 2027, CupomNFCeGenerator e Canhoto leem vNF (sem IBS/CBS) e inventam troco = vPag - vNF. Alinha vNF ao vNFTot na cópia de impressão.
  const totalWithTaxes = printable.match(/<vNFTot>([^<]+)<\/vNFTot>/)?.[1];
  if (totalWithTaxes) {
    printable = printable.replace(
      /(<ICMSTot>[\s\S]*?<vNF>)[^<]+(<\/vNF>)/,
      `$1${totalWithTaxes}$2`,
    );
  }
  // A biblioteca não lê <gTribSN> do Simples Nacional e imprime quadro RTC todo zerado (0,00).
  if (printable.includes('<gTribSN>')) {
    printable = printable.replace(/<IBSCBSTot>[\s\S]*?<\/IBSCBSTot>/g, '').replace(/<IBSCBS>[\s\S]*?<\/IBSCBS>/g, '');
  }
  if (notices.length === 0) return printable;
  const text = notices.join(' ');
  if (printable.includes('<infCpl>')) return printable.replace('<infCpl>', `<infCpl>${text} `);
  if (printable.includes('<infAdic>')) return printable.replace('</infAdic>', `<infCpl>${text}</infCpl></infAdic>`);
  return printable.replace('</pag>', `</pag><infAdic><infCpl>${text}</infCpl></infAdic>`);
}

type CouponGenerator = { qrCode(doc: PDFKit.PDFDocument, data: { qrCodeUrl?: string }, y: number): Promise<number> };

export function renderDanfe(xml: string, isCanceled = false): Promise<Buffer> {
  const printable = preparePrintableXml(xml, isCanceled);
  if (!/<mod>65<\/mod>/.test(xml)) return new GerarDanfeUseCase().execute(printable);
  const coupon = new GerarCupomUseCase();
  // A biblioteca desenha o QR Code com 150 pontos de imagem: o da contingência, que leva a assinatura, sai borrado, e parte dos leitores não lê.
  (coupon as unknown as { generator: CouponGenerator }).generator.qrCode = async (doc, { qrCodeUrl }, y) => {
    if (!qrCodeUrl) return y;
    const image = await QRCode.toBuffer(qrCodeUrl, { errorCorrectionLevel: 'M', margin: 4, scale: 8 });
    doc.image(image, (doc.page.width - 190) / 2, y, { width: 190 });
    return y + 194;
  };
  return coupon.execute(printable);
}
