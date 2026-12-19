import express from 'express';
import { createLogger } from './config/logger.js';
import { createMetrics } from './config/metrics.js';
import { createRequestLogger } from './middleware/requestLogger.js';
import { createMetricsMiddleware } from './middleware/metricsMiddleware.js';
import { createErrorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { createHealthRouter } from './routes/health.routes.js';
import { createMetricsRouter } from './routes/metrics.routes.js';
import { createOrderRouter } from './routes/order.routes.js';
import { Order } from './models/order.model.js';
import { createProductClient } from './clients/productClient.js';
import { createOrderService } from './services/order.service.js';

/**
 * Builds and configures the Express application without binding a network port.
 * Separating app creation from server startup enables isolated HTTP testing.
 */
export function createApp({
  OrderModel = Order,
  productClient,
  productServiceUrl = process.env.PRODUCT_SERVICE_URL || 'http://localhost:3002',
  productServiceTimeoutMs = Number(process.env.PRODUCT_SERVICE_TIMEOUT_MS) || 3000,
  checkDb,
  logger = createLogger(),
  metrics = createMetrics(),
} = {}) {
  const app = express();

  const resolvedProductClient =
    productClient ??
    createProductClient({
      baseUrl: productServiceUrl,
      timeoutMs: productServiceTimeoutMs,
      metrics,
      logger,
    });

  const orderService = createOrderService({
    OrderModel,
    productClient: resolvedProductClient,
    logger,
    metrics,
  });

  app.disable('x-powered-by');
  app.use(createMetricsMiddleware(metrics));
  app.use(createRequestLogger(logger));
  app.use(express.json({ limit: '100kb' }));

  app.use(createHealthRouter({ checkDb }));
  app.use(createMetricsRouter({ metrics }));
  app.use('/api/orders', createOrderRouter({ orderService }));

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return app;
}
