import { AppError } from './errorHandler.js';

/**
 * Validates req.body, req.params, req.query, and optional req.headers against Zod schemas.
 * Stores coerced values on req.validated so handlers always receive typed data.
 */
export function validate(schemas) {
  return function validationMiddleware(req, _res, next) {
    const validated = {};
    const validationErrors = [];

    for (const part of ['params', 'query', 'body', 'headers']) {
      const schema = schemas[part];
      if (!schema) continue;

      const result = schema.safeParse(req[part]);
      if (!result.success) {
        for (const issue of result.error.issues) {
          validationErrors.push({
            location: part,
            field: issue.path.join('.') || part,
            message: issue.message,
          });
        }
      } else {
        validated[part] = result.data;
      }
    }

    if (validationErrors.length > 0) {
      return next(
        new AppError(400, 'VALIDATION_ERROR', 'Request validation failed', validationErrors)
      );
    }

    req.validated = validated;
    return next();
  };
}
