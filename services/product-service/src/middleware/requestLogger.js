import crypto from 'node:crypto';
import { resolveRouteLabel } from './metricsMiddleware.js';

/**
 * Attaches a request ID to each request/response and logs request completion
 * with normalized route template, latency, and status code without raw URLs or bodies.
 */
export function createRequestLogger(logger) {
  return function requestLogger(req, res, next) {
    const startTime = process.hrtime.bigint();
    const requestId = req.get('x-request-id') || crypto.randomUUID();

    req.id = requestId;
    res.setHeader('X-Request-Id', requestId);

    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startTime) / 1_000_000;
      logger?.info(
        {
          requestId,
          method: req.method,
          route: resolveRouteLabel(req),
          statusCode: res.statusCode,
          durationMs: Number(durationMs.toFixed(2)),
        },
        'HTTP request completed'
      );
    });

    next();
  };
}
