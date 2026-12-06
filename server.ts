import './src/config/env';
import express from 'express';
import path from 'node:path';
import { port, host, liveZalo, allowRefresh, tokenMode, databaseEnabled } from './src/config/env';
import { ROOT_DIR } from './src/config/paths';
import { initPool, databaseState } from './src/database/connection';
import { initDatabaseAndRestore } from './src/database/bootstrap';
import { loadTokenCache, startTokenRefreshJob } from './src/modules/zalo/token-manager';
import { loadSessionsCache, startSessionCleanup } from './src/chatbot/conversation/service';
import { router as zaloRouter } from './src/modules/zalo/routes';
import { router as customerRouter } from './src/modules/customer/routes';
import { router as bookingRouter } from './src/modules/booking/routes';
import { router as pricingRouter } from './src/modules/pricing/routes';
import { router as supplierRouter } from './src/modules/supplier/routes';
import { router as paymentRouter } from './src/modules/payment/routes';
import { router as asteriskRouter } from './src/modules/asterisk/routes';
import { router as dbRouter } from './src/database/routes';
import { router as systemRouter } from './src/shared/system-routes';
import { accessGuard, validateConfiguration } from './src/shared/access-guard';
import { startHumanPauseCleanup } from './src/chatbot/conversation/handover/pause';
import { createDispatchRouter } from './src/orchestrator/routes';
import { messageRouter } from './src/modules/zalo/webhook';
import { formsRouter } from './src/modules/forms/routes';
import { expressBasicRouter } from './src/chatbot/express-basic/routes';
async function main() {
  validateConfiguration();
  if (databaseEnabled) {
    await initPool();
    await initDatabaseAndRestore();
  }
  loadTokenCache();
  loadSessionsCache();
  const app = express();
  app.disable('x-powered-by');
  app.set('case sensitive routing', true);
  // Public access is disabled by default. Authentication before all routes in live mode.
  app.use(accessGuard);
  app.use(formsRouter);
  app.use(express.json({
    limit: '25mb',
    verify: (req, _res, buffer) => { (req as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer); },
  }));
  app.use(expressBasicRouter);
  for (const router of [systemRouter, zaloRouter, messageRouter, customerRouter,
    bookingRouter, pricingRouter, supplierRouter, paymentRouter, asteriskRouter, dbRouter]) app.use(router);
  app.use('/api/dispatch', createDispatchRouter());
  app.use('/api', (_req, res) => { res.status(404).json({ error: 'Unknown API endpoint' }); });
  if (process.env.NODE_ENV !== 'production') {
    const { createServer } = await import('vite');
    const vite = await createServer({ root: ROOT_DIR, server: { middlewareMode: true }, appType: 'mpa' });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.join(ROOT_DIR, 'dist')));
    app.get(['/', '/index.html'], (_req, res) => {
      res.sendFile(path.join(ROOT_DIR, 'dist', 'index.html'));
    });
  }
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('[Server]', err?.message || 'Unknown error');
    if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
  });
  startSessionCleanup();
  startHumanPauseCleanup();
  if (allowRefresh) startTokenRefreshJob();
  const server = app.listen(port, host, () => {
    console.log(`[dev_bot] http://${host}:${port} | Zalo live=${liveZalo} | token=${tokenMode} | DB=${Boolean(databaseState.dbPool)}`);
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {
    server.close(() => { void databaseState.dbPool?.end().finally(() => process.exit(0)); if (!databaseState.dbPool) process.exit(0); });
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
main().catch(async error => { console.error('[Startup failed]', error?.message); await databaseState.dbPool?.end(); process.exit(1); });
