import dotenv from 'dotenv';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(5003),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  MONGODB_URI: z
    .string()
    .trim()
    .min(1, 'MONGODB_URI is required')
    .default('mongodb://localhost:27017/orders_db'),
  PRODUCT_SERVICE_URL: z
    .string()
    .trim()
    .url('PRODUCT_SERVICE_URL must be a valid URL')
    .transform((url) => url.replace(/\/+$/, ''))
    .default('http://localhost:3002'),
  PRODUCT_SERVICE_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).default(3000),
});

/**
 * Loads environment variables from .env (if present) and validates them.
 * Fails fast on startup if required configuration is malformed.
 */
export function loadEnv(overrides = {}) {
  dotenv.config({ quiet: true });

  const parsed = envSchema.safeParse({
    ...process.env,
    ...overrides,
  });

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  return parsed.data;
}
