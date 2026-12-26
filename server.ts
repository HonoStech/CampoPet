import 'dotenv/config';
import { startServer } from './server/app.ts';

if (process.env.CAMPOPET_NO_LISTEN !== '1') {
  startServer().catch((err) => {
    process.stderr.write(
      `${JSON.stringify({
        ts: new Date().toISOString(),
        level: 'error',
        event: 'server.fatal',
        message: err instanceof Error ? err.message : 'Fatal startup error',
      })}\n`,
    );
    process.exit(1);
  });
}
