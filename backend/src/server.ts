import { createServer } from 'node:http';
import { app, setServerShuttingDown } from './app.js';
import { env } from './config/env.js';
import { initSocketServer, getSocketServer } from './websocket/index.js';
import { connectControlDb, closeControlDbConnection } from './models/control/db.js';
import { getRedisClient, checkRedisHealth, closeRedisClient } from './redis/client.js';
import { tenantConnectionManager } from './tenancy/tenantConnectionManager.js';

async function bootstrap(): Promise<void> {
  try {
    // 1. Verify Control MongoDB connection & initialize indexes before accepting traffic
    await connectControlDb();

    // 2. Verify Redis connectivity
    const redis = getRedisClient();
    const redisOk = await checkRedisHealth(redis);
    if (!redisOk) {
      throw new Error('Redis PING failed during startup');
    }
  } catch (err: unknown) {
    // eslint-disable-next-line no-console
    console.error(
      '[LedgerGuard Startup Fatal]: Failed to initialize core infrastructure (MongoDB/Redis):',
      err instanceof Error ? err.message : 'Unknown connection error'
    );
    process.exit(1);
  }

  const httpServer = createServer(app);
  initSocketServer(httpServer);

  const server = httpServer.listen(env.PORT, '0.0.0.0', () => {
    // eslint-disable-next-line no-console
    console.log(`[LedgerGuard] Server & WebSockets listening on http://0.0.0.0:${env.PORT} (NODE_ENV=${env.NODE_ENV})`);
  });

  // Graceful shutdown handling
  let shuttingDown = false;
  const handleShutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    setServerShuttingDown(true);

    // eslint-disable-next-line no-console
    console.log(`[LedgerGuard] Received ${signal}. Marking /ready shutting_down and closing backing connections...`);

    const forceTimer = setTimeout(() => {
      // eslint-disable-next-line no-console
      console.error('[LedgerGuard] Forced shutdown after timeout.');
      process.exit(1);
    }, 10000);
    if (forceTimer.unref) forceTimer.unref();

    try {
      const io = getSocketServer();
      if (io) {
        await new Promise<void>((resolve) => io.close(() => resolve()));
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      const results = await Promise.allSettled([
        tenantConnectionManager.closeAll(),
        closeControlDbConnection(),
        closeRedisClient(),
      ]);
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (rejected.length > 0) {
        // eslint-disable-next-line no-console
        console.error('[LedgerGuard] Non-fatal errors during connection drain:', rejected.length);
      }
      // eslint-disable-next-line no-console
      console.log('[LedgerGuard] Graceful shutdown completed.');
      process.exit(rejected.length > 0 ? 1 : 0);
    } catch (err: unknown) {
      // eslint-disable-next-line no-console
      console.error('[LedgerGuard] Error during shutdown:', err instanceof Error ? err.message : 'Shutdown failure');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void handleShutdown('SIGTERM'));
  process.on('SIGINT', () => void handleShutdown('SIGINT'));
}

void bootstrap();
