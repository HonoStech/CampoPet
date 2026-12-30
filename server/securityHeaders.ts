/** Compressão e cabeçalhos de segurança do servidor publicado. */
import compression from 'compression';
import express, { type Express, type Request, type Response } from 'express';
import helmet from 'helmet';
import { logStructured, newCorrelationId } from './logger.ts';

const REPORT_PATH = '/api/csp-report';

/** De onde a página pode carregar cada coisa. */
const FULL_POLICY = {
  defaultSrc: ["'self'"],
  scriptSrc: ["'self'", 'https://apis.google.com', 'https://www.gstatic.com', 'https://*.firebaseapp.com'],
  styleSrc: ["'self'", "'unsafe-inline'"],
  fontSrc: ["'self'", 'data:'],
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
  frameAncestors: ["'self'"],
  formAction: ["'self'"],
  reportUri: [REPORT_PATH],
  // Só vale numa política que bloqueia; aqui, enche o console de avisos.
  upgradeInsecureRequests: null,
};

// O sistema não usa nenhum destes recursos do aparelho: um código estranho na página também não vai usar.
const PERMISSIONS_POLICY = ['accelerometer', 'camera', 'display-capture', 'geolocation', 'gyroscope', 'magnetometer', 'microphone', 'midi', 'payment', 'usb']
  .map((feature) => `${feature}=()`)
  .join(', ');

export function useProductionHeaders(app: Express): void {
  // "true" passa a bloquear a lista inteira. Ligue depois de ver, no endereço publicado, que o registro não aponta nada legítimo.
  const isFullPolicyEnforced = process.env.CSP_ENFORCE === 'true';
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
      // Só aponta: nada da lista é bloqueado enquanto ela não for conferida no endereço publicado.
      contentSecurityPolicy: { reportOnly: !isFullPolicyEnforced, directives: FULL_POLICY },
    }),
  );
  if (!isFullPolicyEnforced) {
    // Estas quatro já bloqueiam: nenhuma tela usa plugin, troca a base do endereço, abre em quadro alheio ou envia formulário para fora.
    app.use(
      helmet.contentSecurityPolicy({
        useDefaults: false,
        directives: {
          // O Helmet exige dizer que o padrão fica de fora desta política.
          defaultSrc: helmet.contentSecurityPolicy.dangerouslyDisableDefaultSrc,
          objectSrc: FULL_POLICY.objectSrc,
          baseUri: FULL_POLICY.baseUri,
          frameAncestors: FULL_POLICY.frameAncestors,
          formAction: FULL_POLICY.formAction,
        },
      }),
    );
  }
  app.use((_req, res, next) => {
    res.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
    next();
  });
}

/** Só o endereço do que foi barrado: o que vem depois do `?` pode ter dado do cliente. */
const withoutQuery = (raw: unknown) => String(raw ?? '').split(/[?#]/, 1)[0].slice(0, 160);

/** O navegador conta aqui o que a política barrou, ou barraria. */
export function receiveCspReports(app: Express): void {
  app.post(
    REPORT_PATH,
    express.json({ type: ['application/csp-report', 'application/json'], limit: '16kb' }),
    (req: Request, res: Response) => {
      const report = (req.body as { 'csp-report'?: Record<string, unknown> } | undefined)?.['csp-report'];
      if (report && typeof report === 'object') {
        logStructured('warn', 'security.csp_violation', newCorrelationId(), {
          directive: withoutQuery(report['effective-directive'] || report['violated-directive']),
          blocked: withoutQuery(report['blocked-uri']),
          page: withoutQuery(report['document-uri']),
          isEnforced: report.disposition === 'enforce',
        });
      }
      res.status(204).end();
    },
  );
}
