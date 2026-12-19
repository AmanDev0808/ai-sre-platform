import { resolveRouteLabel } from './metricsMiddleware.js';

/**
 * Represents an expected, operational HTTP error with a status code and error code.
 */
export class AppError extends Error {
  constructor(statusCode, code, message, details = undefined) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

/**
 * Catches requests that did not match any registered route.
 */
export function notFoundHandler(req, _res, next) {
  next(new AppError(404, 'ROUTE_NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`));
}

/**
 * Maps known operational, validation, and database errors into consistent JSON
 * responses while preventing internal error details from leaking to clients.
 */
export function createErrorHandler(logger) {
  return function errorHandler(err, req, res, _next) {
    let statusCode = 500;
    let code = 'INTERNAL_SERVER_ERROR';
    let message = 'An unexpected error occurred';
    let details;

    if (err instanceof AppError) {
      statusCode = err.statusCode;
      code = err.code;
      message = err.message;
      details = err.details;
    } else if (err?.type === 'entity.parse.failed') {
      statusCode = 400;
      code = 'INVALID_JSON';
      message = 'Malformed JSON request body';
    } else if (err?.name === 'ValidationError') {
      statusCode = 400;
      code = 'VALIDATION_ERROR';
      message = 'Database validation failed';
      details = Object.values(err.errors || {}).map((e) => ({
        field: e.path,
        message: e.message,
      }));
    } else if (err?.code === 11000) {
      statusCode = 409;
      code = 'DUPLICATE_RESOURCE';
      const duplicateFields = Object.keys(err.keyPattern || err.keyValue || {});
      message = duplicateFields.length
        ? `A user with this ${duplicateFields.join(', ')} already exists`
        : 'Resource already exists';
    } else if (err?.name === 'CastError') {
      statusCode = 400;
      code = 'INVALID_IDENTIFIER';
      message = `Invalid ${err.path || 'identifier'} format`;
    }

    const logPayload = {
      requestId: req.id,
      method: req.method,
      route: resolveRouteLabel(req),
      statusCode,
      code,
      errorName: err?.name || 'Error',
      ...(statusCode >= 500 ? { err } : {}),
    };

    if (statusCode >= 500) {
      logger?.error(logPayload, 'Unhandled server error');
    } else {
      logger?.warn(logPayload, message);
    }

    const body = {
      error: {
        code,
        message,
        requestId: req.id,
        ...(details ? { details } : {}),
      },
    };

    res.status(statusCode).json(body);
  };
}
