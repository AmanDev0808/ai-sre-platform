import pino from 'pino';

const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers["x-api-key"]',
  'req.headers["idempotency-key"]',
  'headers.authorization',
  'headers["x-api-key"]',
  'headers["idempotency-key"]',
  'authorization',
  'password',
  'passwordHash',
  'token',
  'accessToken',
  'refreshToken',
  'idempotencyKey',
  'req.body',
  'body',
  '*.password',
  '*.passwordHash',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.authorization',
  '*.idempotencyKey',
];

/**
 * Creates a structured JSON logger for the User Service.
 * Sensitive fields and request payloads are redacted so credentials never leak into logs.
 */
export function createLogger({
  level = process.env.LOG_LEVEL || 'info',
  environment = process.env.NODE_ENV || 'development',
  enabled = true,
  destination = undefined,
} = {}) {
  const options = {
    enabled,
    level,
    base: {
      service: 'user-service',
      environment,
    },
    formatters: {
      level(label) {
        return { level: label };
      },
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: REDACT_PATHS,
      censor: '[REDACTED]',
    },
  };

  return destination ? pino(options, destination) : pino(options);
}
