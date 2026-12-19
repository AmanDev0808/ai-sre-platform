import { z } from 'zod';
import { AppError } from '../middleware/errorHandler.js';

const productSchema = z.object({
  id: z.string().min(1),
  sku: z.string().min(1),
  name: z.string().min(1),
  price: z.number().finite().min(0),
  stock: z.number().int().min(0),
  isActive: z.boolean(),
});

const productEnvelopeSchema = z.object({
  data: productSchema,
});

/**
 * Parses an HTTP response body as JSON without throwing raw SyntaxErrors.
 */
async function readJsonSafe(response) {
  const text = await response.text();
  if (!text) return null;

  try {
    return JSON.parse(text);
  } catch {
    throw new AppError(
      502,
      'UPSTREAM_INVALID_RESPONSE',
      'Product Service returned malformed JSON'
    );
  }
}

/**
 * Maps non-2xx responses from Product Service into local AppError instances.
 */
function mapUpstreamError(status, body) {
  const upstreamMessage = body?.error?.message;
  const upstreamCode = body?.error?.code;

  if (status === 404) {
    return new AppError(404, 'PRODUCT_NOT_FOUND', upstreamMessage || 'Product not found');
  }
  if (status === 409) {
    return new AppError(
      409,
      upstreamCode || 'INSUFFICIENT_STOCK',
      upstreamMessage || 'Product stock conflict'
    );
  }
  if (status === 400) {
    return new AppError(
      502,
      'UPSTREAM_BAD_REQUEST',
      upstreamMessage || 'Product Service rejected upstream request'
    );
  }

  return new AppError(
    502,
    'UPSTREAM_UNAVAILABLE',
    `Product Service returned unexpected status ${status}`
  );
}

/**
 * HTTP client for communicating with Product Service using timeouts and strict
 * response validation.
 */
export function createProductClient({
  baseUrl,
  timeoutMs = 3000,
  fetchImpl = fetch,
  metrics,
  logger,
}) {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, '');

  function recordOutcome(operation, outcome, statusCode, startTime) {
    const durationSeconds = Number(process.hrtime.bigint() - startTime) / 1_000_000_000;
    const durationMs = Number((durationSeconds * 1000).toFixed(2));

    if (metrics) {
      metrics.productClientRequestsTotal.inc({
        operation,
        outcome,
        status_code: String(statusCode),
      });
      metrics.productClientRequestDurationSeconds.observe({ operation, outcome }, durationSeconds);
    }

    return durationMs;
  }

  async function requestJson(path, options = {}, requestId = undefined, operation = 'unknown') {
    const startTime = process.hrtime.bigint();
    const method = options.method || 'GET';
    const headers = {
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(requestId ? { 'X-Request-Id': requestId } : {}),
      ...options.headers,
    };

    logger?.debug(
      {
        upstream: 'product-service',
        operation,
        method,
        requestId,
      },
      'Product Service request started'
    );

    let response;
    try {
      response = await fetchImpl(`${normalizedBaseUrl}${path}`, {
        ...options,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        const durationMs = recordOutcome(operation, 'timeout', 'none', startTime);
        logger?.error(
          {
            upstream: 'product-service',
            operation,
            method,
            durationMs,
            timeoutMs,
            outcome: 'timeout',
            requestId,
          },
          'Product Service request timed out'
        );
        throw new AppError(
          504,
          'UPSTREAM_TIMEOUT',
          `Product Service timed out after ${timeoutMs}ms`
        );
      }
      const durationMs = recordOutcome(operation, 'unavailable', 'none', startTime);
      logger?.error(
        {
          upstream: 'product-service',
          operation,
          method,
          durationMs,
          outcome: 'unavailable',
          errorName: err?.name || 'Error',
          requestId,
        },
        'Unable to reach Product Service'
      );
      throw new AppError(
        502,
        'UPSTREAM_UNAVAILABLE',
        'Unable to reach Product Service'
      );
    }

    let parsedBody;
    try {
      parsedBody = await readJsonSafe(response);
    } catch (err) {
      const durationMs = recordOutcome(operation, 'invalid_response', response.status, startTime);
      logger?.error(
        {
          upstream: 'product-service',
          operation,
          method,
          statusCode: response.status,
          durationMs,
          outcome: 'invalid_response',
          requestId,
        },
        'Product Service returned malformed JSON response'
      );
      throw err;
    }

    if (!response.ok) {
      const outcome = response.status >= 500 ? 'upstream_5xx' : 'upstream_4xx';
      const durationMs = recordOutcome(operation, outcome, response.status, startTime);
      const logPayload = {
        upstream: 'product-service',
        operation,
        method,
        statusCode: response.status,
        durationMs,
        outcome,
        errorCode: parsedBody?.error?.code,
        requestId,
      };
      if (response.status >= 500) {
        logger?.error(logPayload, 'Product Service returned server error');
      } else {
        logger?.warn(logPayload, 'Product Service returned client error');
      }
      throw mapUpstreamError(response.status, parsedBody);
    }

    const validated = productEnvelopeSchema.safeParse(parsedBody);
    if (!validated.success) {
      const durationMs = recordOutcome(operation, 'invalid_response', response.status, startTime);
      logger?.error(
        {
          upstream: 'product-service',
          operation,
          method,
          statusCode: response.status,
          durationMs,
          outcome: 'invalid_response',
          requestId,
        },
        'Product Service returned invalid product payload'
      );
      throw new AppError(
        502,
        'UPSTREAM_INVALID_RESPONSE',
        'Product Service returned an invalid product payload'
      );
    }

    const durationMs = recordOutcome(operation, 'success', response.status, startTime);
    logger?.info(
      {
        upstream: 'product-service',
        operation,
        method,
        statusCode: response.status,
        durationMs,
        outcome: 'success',
        requestId,
      },
      'Product Service request completed'
    );
    return validated.data.data;
  }

  return {
    getProduct(productId, { requestId } = {}) {
      return requestJson(`/api/products/${productId}`, { method: 'GET' }, requestId, 'get_product');
    },

    adjustStock(productId, { operation, quantity, requestId }) {
      return requestJson(
        `/api/products/${productId}/stock`,
        {
          method: 'PATCH',
          body: JSON.stringify({ operation, quantity }),
        },
        requestId,
        'adjust_stock'
      );
    },
  };
}
