import { loadEnv } from './config/env.js';
import { createLogger } from './config/logger.js';
import { createMetrics } from './config/metrics.js';
import { connectDB, disconnectDB } from './config/db.js';
import { createApp } from './app.js';

async function startServer() {
  const env = loadEnv();
  const logger = createLogger({ level: env.LOG_LEVEL, environment: env.NODE_ENV });
  const metrics = createMetrics();

  await connectDB(env.MONGODB_URI, logger, { metrics });

  const app = createApp({
    productServiceUrl: env.PRODUCT_SERVICE_URL,
    productServiceTimeoutMs: env.PRODUCT_SERVICE_TIMEOUT_MS,
    logger,
    metrics,
  });

  const server = app.listen(env.PORT, () => {
    logger.info(
      {
        port: env.PORT,
        env: env.NODE_ENV,
        productServiceUrl: env.PRODUCT_SERVICE_URL,
      },
      'Order Service listening'
    );
  });

  const shutdown = async (signal) => {
    logger.info({ signal }, 'Shutdown signal received, closing server');
    server.close(async (closeErr) => {
      if (closeErr) {
        logger.error({ err: closeErr }, 'Error closing HTTP server');
        process.exit(1);
      }

      try {
        await disconnectDB(logger);
        process.exit(0);
      } catch (dbErr) {
        logger.error({ err: dbErr }, 'Error disconnecting MongoDB');
        process.exit(1);
      }
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

startServer().catch((err) => {
  console.error('Failed to start Order Service:', err);
  process.exit(1);
});
