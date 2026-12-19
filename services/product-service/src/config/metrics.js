import client from 'prom-client';

export const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

/**
 * Creates an isolated Prometheus Registry and application metrics for Product Service.
 * Using a factory avoids shared global registry state across isolated test runs.
 */
export function createMetrics({
  serviceName = 'product-service',
  collectDefault = true,
  initialDbState = 0,
} = {}) {
  const register = new client.Registry();
  register.setDefaultLabels({ service: serviceName });

  if (collectDefault) {
    client.collectDefaultMetrics({ register });
  }

  const httpRequestsTotal = new client.Counter({
    name: 'http_requests_total',
    help: 'Total number of completed HTTP requests',
    labelNames: ['method', 'route', 'status_code'],
    registers: [register],
  });

  const httpRequestDurationSeconds = new client.Histogram({
    name: 'http_request_duration_seconds',
    help: 'Duration of HTTP requests in seconds',
    labelNames: ['method', 'route', 'status_code'],
    buckets: HTTP_DURATION_BUCKETS,
    registers: [register],
  });

  const httpInFlightRequests = new client.Gauge({
    name: 'http_in_flight_requests',
    help: 'Current number of in-flight HTTP requests',
    registers: [register],
  });

  const httpErrorsTotal = new client.Counter({
    name: 'http_errors_total',
    help: 'Total number of HTTP error responses (status >= 400)',
    labelNames: ['method', 'route', 'status_code'],
    registers: [register],
  });

  const dbConnectionState = new client.Gauge({
    name: 'db_connection_state',
    help: 'MongoDB Mongoose connection state (0=disconnected, 1=connected, 2=connecting, 3=disconnecting)',
    registers: [register],
  });
  dbConnectionState.set(initialDbState);

  const productStockOperationsTotal = new client.Counter({
    name: 'product_stock_operations_total',
    help: 'Total number of product stock update operations by operation and outcome',
    labelNames: ['operation', 'outcome'],
    registers: [register],
  });

  const productInsufficientStockConflictsTotal = new client.Counter({
    name: 'product_insufficient_stock_conflicts_total',
    help: 'Total number of stock decrement attempts rejected due to insufficient stock',
    registers: [register],
  });

  return {
    register,
    httpRequestsTotal,
    httpRequestDurationSeconds,
    httpInFlightRequests,
    httpErrorsTotal,
    dbConnectionState,
    productStockOperationsTotal,
    productInsufficientStockConflictsTotal,
  };
}
