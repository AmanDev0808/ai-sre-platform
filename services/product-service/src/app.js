import express from 'express';
import { createLogger } from './config/logger.js';
import { createMetrics } from './config/metrics.js';
import { createRequestLogger } from './middleware/requestLogger.js';
import { createMetricsMiddleware } from './middleware/metricsMiddleware.js';
import { createErrorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { createHealthRouter } from './routes/health.routes.js';
import { createMetricsRouter } from './routes/metrics.routes.js';
import { createProductRouter } from './routes/product.routes.js';

/**
 * Builds and configures the Express application without binding a network port.
 * Separating app creation from server startup enables isolated HTTP testing.
 */
export function createApp({
  ProductModel,
  checkDb,
  logger = createLogger(),
  metrics = createMetrics(),
} = {}) {
  const app = express();

  app.disable('x-powered-by');
  app.use(createMetricsMiddleware(metrics));
  app.use(createRequestLogger(logger));
  app.use(express.json({ limit: '100kb' }));

  app.use(createHealthRouter({ checkDb }));
  app.use(createMetricsRouter({ metrics }));
  app.use('/api/products', createProductRouter({ ProductModel, metrics }));

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return app;
}
