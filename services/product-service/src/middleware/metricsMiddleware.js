// Exclude telemetry and probe endpoints so health/scrape traffic does not skew API SLIs.
const DEFAULT_EXCLUDED_PATHS = new Set(['/metrics', '/health']);

function normalizePath(path) {
  if (!path || path === '/') return '/';
  return path.replace(/\/+$/, '') || '/';
}

/**
 * Preserves req.baseUrl across Express 4 sub-router error unwinding so errorHandler
 * and res.on('finish') still resolve the full mounted route template.
 */
export function captureMatchedBaseUrl(req, _res, next) {
  req.matchedBaseUrl = req.baseUrl;
  next();
}

/**
 * Resolves a bounded Express route template instead of raw URLs to prevent
 * high-cardinality label explosion (e.g. '/api/products/:id/stock' or 'unmatched').
 */
export function resolveRouteLabel(req) {
  if (req.route?.path !== undefined) {
    const baseUrl = req.baseUrl || req.matchedBaseUrl || '';
    const routePath = req.route.path === '/' ? '' : req.route.path;
    return `${baseUrl}${routePath}` || '/';
  }
  return 'unmatched';
}

/**
 * Records HTTP request count, duration, error count, and in-flight concurrency.
 */
export function createMetricsMiddleware(metrics, { excludedPaths = DEFAULT_EXCLUDED_PATHS } = {}) {
  return function metricsMiddleware(req, res, next) {
    if (!metrics || excludedPaths.has(normalizePath(req.path))) {
      return next();
    }

    const startTime = process.hrtime.bigint();
    let inFlightSettled = false;

    const decrementInFlight = () => {
      if (!inFlightSettled) {
        inFlightSettled = true;
        metrics.httpInFlightRequests.dec();
      }
    };

    metrics.httpInFlightRequests.inc();

    res.on('finish', () => {
      decrementInFlight();

      const durationSeconds = Number(process.hrtime.bigint() - startTime) / 1_000_000_000;
      const labels = {
        method: req.method,
        route: resolveRouteLabel(req),
        status_code: String(res.statusCode),
      };

      metrics.httpRequestsTotal.inc(labels);
      metrics.httpRequestDurationSeconds.observe(labels, durationSeconds);

      if (res.statusCode >= 400) {
        metrics.httpErrorsTotal.inc(labels);
      }
    });

    res.on('close', decrementInFlight);

    return next();
  };
}
