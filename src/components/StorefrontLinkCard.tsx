import React, { useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  Link2,
  MessageCircle,
} from 'lucide-react';
import { buildStorefrontUrl } from '../lib/storeLink.ts';

interface StorefrontLinkCardProps {
  storeId: string;
  storeName: string;
  compact?: boolean;
}

export const StorefrontLinkCard: React.FC<StorefrontLinkCardProps> = ({
  storeId,
  storeName,
  compact = false,
}) => {
  const [copied, setCopied] = useState(false);

  const origin =
    typeof window !== 'undefined' && window.location.origin
      ? window.location.origin
      : 'https://campopet.app';
  const shareUrl = buildStorefrontUrl(origin, storeId);

  const handleCopy = async () => {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = shareUrl;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      try {
        document.execCommand('copy');
      } finally {
        document.body.removeChild(textarea);
      }
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2400);
  };

  const whatsappHref = shareUrl
    ? `https://wa.me/?text=${encodeURIComponent(
        `Olá! Confira o catálogo on-line de ${storeName} e faça seu pedido direto pelo link: ${shareUrl}`,
      )}`
    : '';

  if (compact) {
    return (
      <div className="flex flex-col gap-3 rounded-xl border border-[#3D4C20]/25 bg-[#EBF0DB]/70 p-4 sm:flex-row sm:items-center sm:justify-between dark:border-[#6A8339]/40 dark:bg-[#1E2617]">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-xs font-bold text-[#2C3618] dark:text-[#F4F1E6]">
            <Link2 className="h-3.5 w-3.5 text-[#3D4C20] dark:text-[#A9C27B]" />
            Link público do seu catálogo para clientes
          </p>
          <p className="mt-0.5 truncate font-mono text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
            {shareUrl}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3 py-1.5 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer whitespace-nowrap"
          >
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? 'Link copiado!' : 'Copiar link'}
          </button>
          <a
            href={shareUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#3D4C20]/30 bg-[#FFFDF7] px-3 py-1.5 text-xs font-semibold text-[#2C3618] hover:bg-[#FAF6EC] whitespace-nowrap dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            Abrir
          </a>
        </div>
      </div>
    );
  }

  return (
    <section className="rounded-xl border border-[#3D4C20]/30 bg-[#EBF0DB]/60 p-5 space-y-3 dark:border-[#6A8339]/40 dark:bg-[#1E2617]">
      <div className="flex items-start gap-2.5">
        <Link2 className="mt-0.5 h-4 w-4 shrink-0 text-[#3D4C20] dark:text-[#A9C27B]" />
        <div>
          <h2 className="text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
            Link público da sua loja para clientes
          </h2>
          <p className="mt-0.5 text-xs leading-relaxed text-[#4E5C2E] dark:text-[#B4BEA3]">
            Compartilhe este endereço com seus clientes. Eles podem navegar por todo o catálogo e montar a sacola sem cadastro prévio — o login/cadastro é solicitado apenas na hora de finalizar a compra.
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
        <input
          type="text"
          readOnly
          value={shareUrl}
          aria-label="Link público do catálogo da loja"
          onFocus={(e) => e.currentTarget.select()}
          className="flex-1 rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 font-mono text-xs text-[#2C3618] dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
        />
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#3D4C20] px-3.5 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer whitespace-nowrap"
          >
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? 'Copiado!' : 'Copiar link'}
          </button>
          <a
            href={whatsappHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#3D4C20]/30 bg-[#FFFDF7] px-3 py-2 text-xs font-semibold text-[#2C3618] hover:bg-[#FAF6EC] whitespace-nowrap dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
          >
            <MessageCircle className="h-3.5 w-3.5 text-[#3D4C20] dark:text-[#A9C27B]" />
            WhatsApp
          </a>
          <a
            href={shareUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-xs font-semibold text-[#2C3618] hover:bg-[#FAF6EC] whitespace-nowrap dark:border-[#323A27] dark:bg-[#141710] dark:text-[#F4F1E6]"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            Abrir catálogo
          </a>
        </div>
      </div>
    </section>
  );
};
