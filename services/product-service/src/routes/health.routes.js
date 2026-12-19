import { Router } from 'express';
import { getDbStatus } from '../config/db.js';

/**
 * Exposes service liveness and MongoDB readiness status.
 * Returns HTTP 503 when MongoDB is not connected so orchestrators stop routing traffic.
 */
export function createHealthRouter({ checkDb = getDbStatus } = {}) {
  const router = Router();

  router.get('/health', (_req, res) => {
    const dbStatus = checkDb();
    const isHealthy = dbStatus === 'connected';

    res.status(isHealthy ? 200 : 503).json({
      status: isHealthy ? 'ok' : 'degraded',
      service: 'product-service',
      db: dbStatus,
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  return router;
}
