import { Router } from 'express';

/**
 * Exposes Prometheus metrics in text exposition format.
 * Intended to remain internal-only behind the cluster/network boundary in production.
 */
export function createMetricsRouter({ metrics }) {
  const router = Router();

  router.get('/metrics', async (_req, res, next) => {
    try {
      res.setHeader('Content-Type', metrics.register.contentType);
      res.status(200).end(await metrics.register.metrics());
    } catch (err) {
      next(err);
    }
  });

  return router;
}
