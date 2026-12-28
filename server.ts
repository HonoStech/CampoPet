import 'dotenv/config';
import { startServer } from './server/app.ts';
import { logStructured } from './server/logger.ts';

process.on('unhandledRejection', (reason: unknown) => {
  const err = reason instanceof Error ? reason : null;
  logStructured('error', 'process.unhandled_rejection', 'process', {
    errorName: err?.name || typeof reason,
    errorCode:
      err && 'code' in err && (typeof err.code === 'string' || typeof err.code === 'number')
        ? String(err.code)
        : undefined,
    errorMessage: err ? err.message : String(reason || 'Unhandled promise rejection'),
  });
});

if (process.env.CAMPOPET_NO_LISTEN !== '1') {
  startServer().catch((err) => {
    logStructured('error', 'server.fatal', 'boot', {
      errorName: err instanceof Error ? err.name : typeof err,
      errorMessage: err instanceof Error ? err.message : 'Fatal startup error',
    });
    process.exit(1);
  });
}
