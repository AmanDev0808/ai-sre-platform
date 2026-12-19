import { Router } from 'express';
import { z } from 'zod';
import { User } from '../models/user.model.js';
import { validate } from '../middleware/validate.js';
import { AppError } from '../middleware/errorHandler.js';
import { captureMatchedBaseUrl } from '../middleware/metricsMiddleware.js';

const objectIdSchema = z.object({
  id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid user ID format'),
});

const listUsersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const createUserBodySchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(100),
  email: z.string().trim().email('Valid email address is required').toLowerCase(),
  role: z.enum(['customer', 'admin']).optional().default('customer'),
});

const updateUserBodySchema = z
  .object({
    name: z.string().trim().min(2, 'Name must be at least 2 characters').max(100).optional(),
    role: z.enum(['customer', 'admin']).optional(),
    isActive: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one updatable field (name, role, isActive) is required',
  });

/**
 * Wraps async route handlers so rejected promises flow to errorHandler.
 */
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/**
 * Creates User CRUD routes with an injectable model for clean testing.
 */
export function createUserRouter({ UserModel = User, metrics } = {}) {
  const router = Router();
  router.use(captureMatchedBaseUrl);

  router.post(
    '/',
    validate({ body: createUserBodySchema }),
    asyncHandler(async (req, res) => {
      try {
        const user = await UserModel.create(req.validated.body);
        metrics?.userOperationsTotal.inc({ operation: 'create', outcome: 'success' });
        res.status(201).json({ data: user });
      } catch (err) {
        const outcome = err?.code === 11000 ? 'duplicate' : 'error';
        metrics?.userOperationsTotal.inc({ operation: 'create', outcome });
        throw err;
      }
    })
  );

  router.get(
    '/',
    validate({ query: listUsersQuerySchema }),
    asyncHandler(async (req, res) => {
      const { page, limit } = req.validated.query;
      const skip = (page - 1) * limit;

      const [users, total] = await Promise.all([
        UserModel.find().sort({ createdAt: -1 }).skip(skip).limit(limit),
        UserModel.countDocuments(),
      ]);

      res.status(200).json({
        data: users,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit) || 1,
        },
      });
    })
  );

  router.get(
    '/:id',
    validate({ params: objectIdSchema }),
    asyncHandler(async (req, res) => {
      const user = await UserModel.findById(req.validated.params.id);
      if (!user) {
        throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
      }

      res.status(200).json({ data: user });
    })
  );

  router.patch(
    '/:id',
    validate({ params: objectIdSchema, body: updateUserBodySchema }),
    asyncHandler(async (req, res) => {
      let user;
      try {
        user = await UserModel.findByIdAndUpdate(
          req.validated.params.id,
          { $set: req.validated.body },
          { new: true, runValidators: true }
        );
      } catch (err) {
        metrics?.userOperationsTotal.inc({ operation: 'update', outcome: 'error' });
        throw err;
      }

      if (!user) {
        metrics?.userOperationsTotal.inc({ operation: 'update', outcome: 'not_found' });
        throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
      }

      metrics?.userOperationsTotal.inc({ operation: 'update', outcome: 'success' });
      res.status(200).json({ data: user });
    })
  );

  router.delete(
    '/:id',
    validate({ params: objectIdSchema }),
    asyncHandler(async (req, res) => {
      let user;
      try {
        user = await UserModel.findByIdAndDelete(req.validated.params.id);
      } catch (err) {
        metrics?.userOperationsTotal.inc({ operation: 'delete', outcome: 'error' });
        throw err;
      }

      if (!user) {
        metrics?.userOperationsTotal.inc({ operation: 'delete', outcome: 'not_found' });
        throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
      }

      metrics?.userOperationsTotal.inc({ operation: 'delete', outcome: 'success' });
      res.status(200).json({ data: { id: user.id ?? String(user._id), deleted: true } });
    })
  );

  return router;
}
