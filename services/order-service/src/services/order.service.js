import crypto from 'node:crypto';
import { AppError } from '../middleware/errorHandler.js';

export const ALLOWED_STATUS_TRANSITIONS = {
  pending: ['confirmed', 'cancelled'],
  confirmed: ['shipped', 'cancelled'],
  shipped: [],
  cancelled: [],
};

const roundCurrency = (value) => Math.round((value + Number.EPSILON) * 100) / 100;

/**
 * Produces a deterministic hash of userId and items to detect idempotency key
 * reuse with altered payloads.
 */
function computePayloadHash(userId, items) {
  const canonicalItems = [...items]
    .map((item) => ({ productId: item.productId, quantity: item.quantity }))
    .sort((a, b) => a.productId.localeCompare(b.productId));

  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ userId, items: canonicalItems }))
    .digest('hex');
}

/**
 * Best-effort compensating stock release in reverse reservation order.
 * Never throws so the original failure cause is preserved.
 */
async function rollbackReservedStock(productClient, reservedItems, requestId, logger, metrics) {
  for (const item of [...reservedItems].reverse()) {
    try {
      await productClient.adjustStock(item.productId, {
        operation: 'increment',
        quantity: item.quantity,
        requestId,
      });
      metrics?.orderStockRollbacksTotal.inc({ outcome: 'success' });
    } catch (compensationErr) {
      metrics?.orderStockRollbacksTotal.inc({ outcome: 'failure' });
      logger?.error(
        {
          requestId,
          productId: item.productId,
          quantity: item.quantity,
          err: compensationErr,
        },
        'Compensating stock rollback failed; manual reconciliation may be required'
      );
    }
  }
}

/**
 * Encapsulates Order orchestration: idempotency checks, authoritative price
 * lookup via Product Service, sequential stock reservation with compensating
 * rollback, and order lifecycle transitions.
 */
export function createOrderService({ OrderModel, productClient, logger, metrics }) {
  return {
    async createOrder({ userId, idempotencyKey, items, requestId }) {
      const payloadHash = computePayloadHash(userId, items);

      let existingOrder;
      try {
        existingOrder = await OrderModel.findOne({ userId, idempotencyKey });
      } catch (dbErr) {
        metrics?.orderCreationTotal.inc({ outcome: 'db_error' });
        throw dbErr;
      }

      if (existingOrder) {
        if (existingOrder.payloadHash !== payloadHash) {
          metrics?.orderIdempotencyEventsTotal.inc({ outcome: 'conflict' });
          metrics?.orderCreationTotal.inc({ outcome: 'idempotency_conflict' });
          throw new AppError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Idempotency-Key was already used with a different order payload'
          );
        }
        metrics?.orderIdempotencyEventsTotal.inc({ outcome: 'replay' });
        metrics?.orderCreationTotal.inc({ outcome: 'idempotent_replay' });
        return { order: existingOrder, idempotentReplay: true };
      }

      // Fetch authoritative catalog details and verify availability before reserving stock
      let products;
      try {
        products = await Promise.all(
          items.map((item) => productClient.getProduct(item.productId, { requestId }))
        );
      } catch (err) {
        const outcome = err?.code === 'PRODUCT_NOT_FOUND' ? 'product_not_found' : 'upstream_error';
        metrics?.orderCreationTotal.inc({ outcome });
        throw err;
      }

      const resolvedItems = items.map((item, idx) => {
        const product = products[idx];
        if (!product.isActive) {
          metrics?.orderCreationTotal.inc({ outcome: 'product_inactive' });
          throw new AppError(
            409,
            'PRODUCT_INACTIVE',
            `Product ${product.sku} is not active`
          );
        }
        if (product.stock < item.quantity) {
          metrics?.orderCreationTotal.inc({ outcome: 'insufficient_stock' });
          throw new AppError(
            409,
            'INSUFFICIENT_STOCK',
            `Insufficient stock for ${product.sku}: requested ${item.quantity}, available ${product.stock}`
          );
        }

        const unitPrice = product.price;
        const lineTotal = roundCurrency(unitPrice * item.quantity);

        return {
          productId: product.id,
          sku: product.sku,
          name: product.name,
          unitPrice,
          quantity: item.quantity,
          lineTotal,
        };
      });

      const totalAmount = roundCurrency(
        resolvedItems.reduce((sum, item) => sum + item.lineTotal, 0)
      );

      // Reserve stock sequentially and roll back earlier items on partial failure
      const reservedItems = [];
      try {
        for (const item of resolvedItems) {
          await productClient.adjustStock(item.productId, {
            operation: 'decrement',
            quantity: item.quantity,
            requestId,
          });
          reservedItems.push({ productId: item.productId, quantity: item.quantity });
        }
      } catch (reserveErr) {
        if (reservedItems.length > 0) {
          await rollbackReservedStock(productClient, reservedItems, requestId, logger, metrics);
        }
        const outcome =
          reserveErr?.code === 'INSUFFICIENT_STOCK' ? 'insufficient_stock' : 'reservation_failed';
        metrics?.orderCreationTotal.inc({ outcome });
        throw reserveErr;
      }

      try {
        const order = await OrderModel.create({
          userId,
          idempotencyKey,
          payloadHash,
          items: resolvedItems,
          totalAmount,
          status: 'pending',
          requestId,
        });
        metrics?.orderCreationTotal.inc({ outcome: 'created' });
        return { order, idempotentReplay: false };
      } catch (dbErr) {
        await rollbackReservedStock(productClient, reservedItems, requestId, logger, metrics);

        if (dbErr?.code === 11000) {
          const winner = await OrderModel.findOne({ userId, idempotencyKey });
          if (winner) {
            if (winner.payloadHash !== payloadHash) {
              metrics?.orderIdempotencyEventsTotal.inc({ outcome: 'conflict' });
              metrics?.orderCreationTotal.inc({ outcome: 'idempotency_conflict' });
              throw new AppError(
                409,
                'IDEMPOTENCY_CONFLICT',
                'Idempotency-Key was already used with a different order payload'
              );
            }
            metrics?.orderIdempotencyEventsTotal.inc({ outcome: 'replay' });
            metrics?.orderCreationTotal.inc({ outcome: 'idempotent_replay' });
            return { order: winner, idempotentReplay: true };
          }
        }

        metrics?.orderCreationTotal.inc({ outcome: 'db_error' });
        throw dbErr;
      }
    },

    async getOrderById(id) {
      const order = await OrderModel.findById(id);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }
      return order;
    },

    async listOrders({ userId, status, page, limit }) {
      const filter = {};
      if (userId !== undefined) filter.userId = userId;
      if (status !== undefined) filter.status = status;

      const skip = (page - 1) * limit;

      const [orders, total] = await Promise.all([
        OrderModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
        OrderModel.countDocuments(filter),
      ]);

      return {
        orders,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit) || 1,
        },
      };
    },

    async updateOrderStatus(id, nextStatus) {
      const existing = await OrderModel.findById(id);
      if (!existing) {
        metrics?.orderStatusTransitionsTotal.inc({
          from_status: 'none',
          to_status: nextStatus,
          outcome: 'not_found',
        });
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }

      const allowed = ALLOWED_STATUS_TRANSITIONS[existing.status] ?? [];
      if (!allowed.includes(nextStatus)) {
        metrics?.orderStatusTransitionsTotal.inc({
          from_status: existing.status,
          to_status: nextStatus,
          outcome: 'invalid_transition',
        });
        throw new AppError(
          409,
          'INVALID_STATUS_TRANSITION',
          `Cannot transition order from '${existing.status}' to '${nextStatus}'`
        );
      }

      const updated = await OrderModel.findByIdAndUpdate(
        id,
        { $set: { status: nextStatus } },
        { new: true, runValidators: true }
      );

      if (!updated) {
        metrics?.orderStatusTransitionsTotal.inc({
          from_status: existing.status,
          to_status: nextStatus,
          outcome: 'not_found',
        });
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }

      metrics?.orderStatusTransitionsTotal.inc({
        from_status: existing.status,
        to_status: nextStatus,
        outcome: 'success',
      });
      return updated;
    },
  };
}
