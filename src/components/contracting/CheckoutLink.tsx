import React from 'react';
import { isSafeMercadoPagoCheckoutUrl, redirectToMercadoPagoCheckout } from '../../lib/utils.ts';

/** Abre o Checkout Pro na mesma aba. Dentro de uma moldura, onde o Mercado Pago não carrega, abre outra. */
export const CheckoutLink: React.FC<{ url?: string; className: string }> = ({ url, className }) => {
  if (!url || !isSafeMercadoPagoCheckoutUrl(url)) return null;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => {
        if (redirectToMercadoPagoCheckout(url) === 'redirected') e.preventDefault();
      }}
      className={className}
    >
      Ir para o pagamento no Mercado Pago
    </a>
  );
};
