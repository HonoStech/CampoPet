/** Compressão e cabeçalhos de segurança do servidor publicado. */
import compression from 'compression';
import type { Express } from 'express';
import helmet from 'helmet';

export function useProductionHeaders(app: Express): void {
  app.use(compression());
  app.use(
    helmet({
      // Outro site não abre o sistema em um quadro para induzir cliques. Vale também para a prévia do AI Studio.
      frameguard: { action: 'sameorigin' },
      crossOriginEmbedderPolicy: false,
      // A janela de entrada do Google precisa conversar com a página que a abriu.
      crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
      // Sem o endereço de origem, o Google recusa a chave restrita por site.
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      hsts: { maxAge: 31536000, includeSubDomains: true },
      noSniff: true,
      contentSecurityPolicy: {
        // Só aponta no console: nada é bloqueado enquanto a lista não for conferida no endereço publicado.
        reportOnly: true,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", 'https://apis.google.com', 'https://www.gstatic.com', 'https://*.firebaseapp.com'],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
          imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
          connectSrc: [
            "'self'",
            'https://*.googleapis.com',
            'https://*.firebaseio.com',
            'wss://*.firebaseio.com',
            'https://*.firebaseapp.com',
            'https://accounts.google.com',
            'https://viacep.com.br',
          ],
          frameSrc: ["'self'", 'https://*.firebaseapp.com', 'https://accounts.google.com'],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          // Só vale numa política que bloqueia; aqui, enche o console de avisos.
          upgradeInsecureRequests: null,
        },
      },
    }),
  );
}
