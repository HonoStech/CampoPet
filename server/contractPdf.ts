/** Cópia do contrato em PDF: o texto exato que foi aceito e o comprovante do aceite. */
import { createRequire } from 'node:module';
import PDFDocument from 'pdfkit';
import { formatCnpj } from '../src/lib/fiscalIdentifiers.ts';
import { parseLegalText, type LegalLine } from '../src/lib/legalText.ts';
import type { ContractAcceptance } from '../src/types/domain.ts';

// As fontes embutidas no PDF não têm letras como o "Ł": um nome com elas sairia com sinais trocados.
const fontFile = (name: string) => createRequire(import.meta.url).resolve(`dejavu-fonts-ttf/ttf/${name}.ttf`);
const REGULAR = fontFile('DejaVuSansCondensed');
const BOLD = fontFile('DejaVuSansCondensed-Bold');

const STYLE: Record<LegalLine['kind'], { size: number; gap: number; indent: number }> = {
  title: { size: 15, gap: 8, indent: 0 },
  heading: { size: 11, gap: 4, indent: 0 },
  paragraph: { size: 9.5, gap: 4, indent: 0 },
  item: { size: 9.5, gap: 3, indent: 14 },
};

function receiptText(a: ContractAcceptance): string {
  const acceptedAt = new Date(a.acceptedAt).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  return [
    '# Comprovante de aceite',
    `Contrato ${a.contractId}, aceito em ${acceptedAt} (horário de Brasília).`,
    '## Empresa',
    `- Razão social: ${a.company.legalName}`,
    `- Nome da loja: ${a.company.storeName}`,
    `- CNPJ: ${formatCnpj(a.company.cnpj)}`,
    `- Cidade: ${a.company.cityUf}`,
    `- Telefone: ${a.company.contactPhone || 'não informado'}`,
    '## Quem aceitou',
    `- Nome: ${a.declaredName}`,
    `- Cargo: ${a.jobTitle}`,
    `- Conta usada: ${a.email} (e-mail confirmado)`,
    `- Endereço IP: ${a.ip}${a.port ? `, porta ${a.port}` : ''}`,
    `- Navegador: ${a.userAgent}`,
    '## Confirmações marcadas',
    ...a.confirmations.map((text) => `- ${text}`),
    '## Integridade do texto',
    `- Versão: ${a.termVersion}`,
    `- Código SHA-256 do texto aceito: ${a.termHash}`,
    ...(a.previousContractId ? [`- Contrato anterior: ${a.previousContractId}`] : []),
  ].join('\n');
}

export function renderContractPdf(acceptance: ContractAcceptance): Promise<Buffer> {
  const pdf = new PDFDocument({
    size: 'A4',
    margin: 56,
    bufferPages: true,
    lang: 'pt-BR',
    font: REGULAR,
    info: { Title: `Contrato CampoPet ${acceptance.contractId}` },
  });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    pdf.on('data', (chunk: Buffer) => chunks.push(chunk));
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    pdf.on('error', reject);
  });

  const write = (text: string) => {
    for (const { kind, spans } of parseLegalText(text)) {
      const { size, gap, indent } = STYLE[kind];
      const isTitle = kind === 'title' || kind === 'heading';
      if (isTitle) pdf.moveDown(0.4);
      pdf.fontSize(size);
      spans.forEach(({ text: part, strong }, i) => {
        pdf.font(strong || isTitle ? BOLD : REGULAR);
        const options = { continued: i < spans.length - 1, paragraphGap: gap, lineGap: 1.5 };
        if (i === 0) pdf.text(part, pdf.page.margins.left + indent, undefined, { ...options, width: pdf.page.width - 112 - indent });
        else pdf.text(part, options);
      });
    }
  };
  write(acceptance.termText);
  pdf.addPage();
  write(acceptance.annexText);
  pdf.addPage();
  write(receiptText(acceptance));

  const { count } = pdf.bufferedPageRange();
  for (let i = 0; i < count; i += 1) {
    pdf.switchToPage(i);
    // O rodapé fica abaixo da margem: sem zerá-la, o texto abriria outra página.
    pdf.page.margins.bottom = 0;
    pdf.font(REGULAR).fontSize(7.5).fillColor('#555555');
    pdf.text(`Contrato ${acceptance.contractId} · página ${i + 1} de ${count}`, 56, pdf.page.height - 36, { width: pdf.page.width - 112, align: 'center' });
  }
  pdf.end();
  return done;
}
