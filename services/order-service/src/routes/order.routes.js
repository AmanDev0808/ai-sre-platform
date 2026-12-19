import { Router } from 'express';
import { z } from 'zod';
import { ORDER_STATUSES } from '../models/order.model.js';
import { validate } from '../middleware/validate.js';
import { captureMatchedBaseUrl } from '../middleware/metricsMiddleware.js';

const OBJECT_ID_REGEX = /^[a-f\d]{24}$/i;

const objectIdParamSchema = z.object({
  id: z.string().regex(OBJECT_ID_REGEX, 'Invalid order ID format'),
});

const userIdParamSchema = z.object({
  userId: z.string().regex(OBJECT_ID_REGEX, 'Invalid userId format'),
});

const idempotencyHeaderSchema = z.object({
  'idempotency-key': z
    .string({ required_error: 'Idempotency-Key header is required' })
    .trim()
    .min(1, 'Idempotency-Key header cannot be empty')
    .max(128, 'Idempotency-Key header must be at most 128 characters'),
});

const createOrderBodySchema = z
  .object({
    userId: z.string().regex(OBJECT_ID_REGEX, 'Invalid userId format'),
    items: z
      .array(
        z
          .object({
            productId: z.string().regex(OBJECT_ID_REGEX, 'Invalid productId format'),
            quantity: z.number().int('Quantity must be an integer').min(1, 'Quantity must be at least 1'),
          })
          .strict()
      )
      .min(1, 'Order must contain at least one item')
      .max(50, 'Order cannot contain more than 50 distinct items')
      .refine(
        (items) => new Set(items.map((item) => item.productId)).size === items.length,
        'Duplicate productId entries are not allowed; combine quantities instead'
      ),
  })
  .strict();

const listOrdersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  userId: z.string().regex(OBJECT_ID_REGEX, 'Invalid userId format').optional(),
  status: z.enum(ORDER_STATUSES).optional(),
});

const userOrdersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(ORDER_STATUSES).optional(),
});

const updateStatusBodySchema = z
  .object({
    status: z.enum(ORDER_STATUSES),
  })
  .strict();

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/**
 * Creates Order REST routes backed by an OrderService instance.
 */
export function createOrderRouter({ orderService }) {
  const router = Router();
  router.use(captureMatchedBaseUrl);

  router.post(
    '/',
    validate({ headers: idempotencyHeaderSchema, body: createOrderBodySchema }),
    asyncHandler(async (req, res) => {
      const idempotencyKey = req.validated.headers['idempotency-key'];
      const { userId, items } = req.validated.body;

      const { order, idempotentReplay } = await orderService.createOrder({
        userId,
        idempotencyKey,
        items,
        requestId: req.id,
      });

      if (idempotentReplay) {
        res.setHeader('X-Idempotent-Replay', 'true');
        return res.status(200).json({ data: order });
      }

      return res.status(201).json({ data: order });
    })
  );

  router.get(
    '/',
    validate({ query: listOrdersQuerySchema }),
    asyncHandler(async (req, res) => {
      const { orders, pagination } = await orderService.listOrders(req.validated.query);
      res.status(200).json({ data: orders, pagination });
    })
  );

  // Registered before '/:id' so 'user' is never matched as an order ID
  router.get(
    '/user/:userId',
    validate({ params: userIdParamSchema, query: userOrdersQuerySchema }),
    asyncHandler(async (req, res) => {
      const { orders, pagination } = await orderService.listOrders({
        ...req.validated.query,
        userId: req.validated.params.userId,
      });
      res.status(200).json({ data: orders, pagination });
    })
  );

  router.get(
    '/:id',
    validate({ params: objectIdParamSchema }),
    asyncHandler(async (req, res) => {
      const order = await orderService.getOrderById(req.validated.params.id);
      res.status(200).json({ data: order });
    })
  );

  router.patch(
    '/:id/status',
    validate({ params: objectIdParamSchema, body: updateStatusBodySchema }),
    asyncHandler(async (req, res) => {
      const order = await orderService.updateOrderStatus(
        req.validated.params.id,
        req.validated.body.status
      );
      res.status(200).json({ data: order });
    })
  );

  return router;
}
