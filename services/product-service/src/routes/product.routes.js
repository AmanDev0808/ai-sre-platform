import { Router } from 'express';
import { z } from 'zod';
import { Product } from '../models/product.model.js';
import { validate } from '../middleware/validate.js';
import { AppError } from '../middleware/errorHandler.js';
import { captureMatchedBaseUrl } from '../middleware/metricsMiddleware.js';

const objectIdSchema = z.object({
  id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid product ID format'),
});

const listProductsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  category: z.string().trim().min(1).toLowerCase().optional(),
  isActive: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
});

const createProductBodySchema = z.object({
  sku: z
    .string()
    .trim()
    .min(3, 'SKU must be at least 3 characters')
    .max(40, 'SKU must be at most 40 characters')
    .toUpperCase(),
  name: z
    .string()
    .trim()
    .min(2, 'Product name must be at least 2 characters')
    .max(120, 'Product name must be at most 120 characters'),
  description: z.string().trim().max(1000).optional().default(''),
  category: z.string().trim().min(1, 'Category is required').toLowerCase(),
  price: z.number().finite().min(0, 'Price cannot be negative'),
  stock: z.number().int('Stock must be an integer').min(0, 'Stock cannot be negative').optional().default(0),
  isActive: z.boolean().optional().default(true),
});

const updateProductBodySchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    description: z.string().trim().max(1000).optional(),
    category: z.string().trim().min(1).toLowerCase().optional(),
    price: z.number().finite().min(0, 'Price cannot be negative').optional(),
    isActive: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one updatable field (name, description, category, price, isActive) is required',
  });

const updateStockBodySchema = z
  .object({
    operation: z.enum(['increment', 'decrement', 'set']),
    quantity: z.number().int('Quantity must be an integer').min(0, 'Quantity cannot be negative'),
  })
  .superRefine((data, ctx) => {
    if ((data.operation === 'increment' || data.operation === 'decrement') && data.quantity < 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['quantity'],
        message: `Quantity must be at least 1 for ${data.operation}`,
      });
    }
  });

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/**
 * Applies a stock update atomically to prevent overselling under concurrent requests.
 */
async function applyStockUpdate(ProductModel, id, operation, quantity, metrics) {
  if (operation === 'set') {
    let product;
    try {
      product = await ProductModel.findByIdAndUpdate(
        id,
        { $set: { stock: quantity } },
        { new: true, runValidators: true }
      );
    } catch (err) {
      metrics?.productStockOperationsTotal.inc({ operation, outcome: 'error' });
      throw err;
    }

    if (!product) {
      metrics?.productStockOperationsTotal.inc({ operation, outcome: 'not_found' });
      throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
    }

    metrics?.productStockOperationsTotal.inc({ operation, outcome: 'success' });
    return product;
  }

  if (operation === 'increment') {
    let product;
    try {
      product = await ProductModel.findByIdAndUpdate(
        id,
        { $inc: { stock: quantity } },
        { new: true, runValidators: true }
      );
    } catch (err) {
      metrics?.productStockOperationsTotal.inc({ operation, outcome: 'error' });
      throw err;
    }

    if (!product) {
      metrics?.productStockOperationsTotal.inc({ operation, outcome: 'not_found' });
      throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
    }

    metrics?.productStockOperationsTotal.inc({ operation, outcome: 'success' });
    return product;
  }

  // Atomic conditional decrement ensures stock never drops below zero
  let decremented;
  try {
    decremented = await ProductModel.findOneAndUpdate(
      { _id: id, stock: { $gte: quantity } },
      { $inc: { stock: -quantity } },
      { new: true, runValidators: true }
    );
  } catch (err) {
    metrics?.productStockOperationsTotal.inc({ operation, outcome: 'error' });
    throw err;
  }

  if (decremented) {
    metrics?.productStockOperationsTotal.inc({ operation, outcome: 'success' });
    return decremented;
  }

  let existing;
  try {
    existing = await ProductModel.findById(id);
  } catch (err) {
    metrics?.productStockOperationsTotal.inc({ operation, outcome: 'error' });
    throw err;
  }

  if (!existing) {
    metrics?.productStockOperationsTotal.inc({ operation, outcome: 'not_found' });
    throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
  }

  metrics?.productStockOperationsTotal.inc({ operation, outcome: 'insufficient_stock' });
  metrics?.productInsufficientStockConflictsTotal.inc();

  throw new AppError(
    409,
    'INSUFFICIENT_STOCK',
    `Insufficient stock: requested ${quantity}, available ${existing.stock}`
  );
}

/**
 * Creates Product CRUD and stock management routes with an injectable model for testing.
 */
export function createProductRouter({ ProductModel = Product, metrics } = {}) {
  const router = Router();
  router.use(captureMatchedBaseUrl);

  router.post(
    '/',
    validate({ body: createProductBodySchema }),
    asyncHandler(async (req, res) => {
      const product = await ProductModel.create(req.validated.body);
      res.status(201).json({ data: product });
    })
  );

  router.get(
    '/',
    validate({ query: listProductsQuerySchema }),
    asyncHandler(async (req, res) => {
      const { page, limit, category, isActive } = req.validated.query;
      const filter = {};
      if (category !== undefined) filter.category = category;
      if (isActive !== undefined) filter.isActive = isActive;

      const skip = (page - 1) * limit;

      const [products, total] = await Promise.all([
        ProductModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
        ProductModel.countDocuments(filter),
      ]);

      res.status(200).json({
        data: products,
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
      const product = await ProductModel.findById(req.validated.params.id);
      if (!product) {
        throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
      }

      res.status(200).json({ data: product });
    })
  );

  router.patch(
    '/:id',
    validate({ params: objectIdSchema, body: updateProductBodySchema }),
    asyncHandler(async (req, res) => {
      const product = await ProductModel.findByIdAndUpdate(
        req.validated.params.id,
        { $set: req.validated.body },
        { new: true, runValidators: true }
      );

      if (!product) {
        throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
      }

      res.status(200).json({ data: product });
    })
  );

  router.patch(
    '/:id/stock',
    validate({ params: objectIdSchema, body: updateStockBodySchema }),
    asyncHandler(async (req, res) => {
      const { operation, quantity } = req.validated.body;
      const product = await applyStockUpdate(
        ProductModel,
        req.validated.params.id,
        operation,
        quantity,
        metrics
      );

      res.status(200).json({ data: product });
    })
  );

  return router;
}
