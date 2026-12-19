import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/config/logger.js';
import { AppError } from '../src/middleware/errorHandler.js';

/**
 * In-memory OrderModel test double enforcing compound (userId, idempotencyKey)
 * uniqueness and hiding payloadHash on JSON serialization like Mongoose toJSON.
 */
function createInMemoryOrderModel({ failCreateWith = null } = {}) {
  const store = new Map();
  let counter = 1;

  const nextObjectId = () => (counter++).toString(16).padStart(24, '0');

  const toPublic = (doc) => {
    if (!doc) return null;
    const { payloadHash: _hidden, ...rest } = doc;
    return rest;
  };

  const matchesFilter = (doc, filter = {}) => {
    for (const [key, value] of Object.entries(filter)) {
      if (doc[key] !== value) return false;
    }
    return true;
  };

  return {
    async findOne(filter) {
      for (const doc of store.values()) {
        if (matchesFilter(doc, filter)) {
          return {
            ...doc,
            toJSON: () => toPublic(doc),
          };
        }
      }
      return null;
    },

    async create(payload) {
      if (failCreateWith) {
        throw failCreateWith;
      }

      for (const existing of store.values()) {
        if (
          existing.userId === payload.userId &&
          existing.idempotencyKey === payload.idempotencyKey
        ) {
          const dupErr = new Error('E11000 duplicate key error');
          dupErr.code = 11000;
          dupErr.keyPattern = { userId: 1, idempotencyKey: 1 };
          throw dupErr;
        }
      }

      const now = new Date().toISOString();
      const doc = {
        id: nextObjectId(),
        userId: payload.userId,
        idempotencyKey: payload.idempotencyKey,
        payloadHash: payload.payloadHash,
        items: payload.items,
        totalAmount: payload.totalAmount,
        status: payload.status ?? 'pending',
        requestId: payload.requestId,
        createdAt: now,
        updatedAt: now,
      };
      store.set(doc.id, doc);
      return toPublic(doc);
    },

    async findById(id) {
      return toPublic(store.get(id));
    },

    find(filter = {}) {
      const items = [...store.values()]
        .filter((doc) => matchesFilter(doc, filter))
        .map(toPublic);

      return {
        sort() {
          items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
          return this;
        },
        skip(n) {
          this._skip = n;
          return this;
        },
        limit(n) {
          const start = this._skip ?? 0;
          return Promise.resolve(items.slice(start, start + n));
        },
      };
    },

    async countDocuments(filter = {}) {
      return [...store.values()].filter((doc) => matchesFilter(doc, filter)).length;
    },

    async findByIdAndUpdate(id, update) {
      const existing = store.get(id);
      if (!existing) return null;

      const updated = {
        ...existing,
        ...(update.$set || {}),
        updatedAt: new Date().toISOString(),
      };
      store.set(id, updated);
      return toPublic(updated);
    },
  };
}

/**
 * In-memory ProductClient double supporting simulated stock state and injected faults.
 */
function createFakeProductClient(initialProducts = []) {
  const catalog = new Map(initialProducts.map((p) => [p.id, { ...p }]));
  const stockCalls = [];
  let failNextAdjustOnProductId = null;
  let failNextAdjustError = null;

  return {
    stockCalls,
    catalog,
    failAdjustOn(productId, err) {
      failNextAdjustOnProductId = productId;
      failNextAdjustError = err;
    },
    async getProduct(productId) {
      const product = catalog.get(productId);
      if (!product) {
        throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
      }
      return { ...product };
    },
    async adjustStock(productId, { operation, quantity }) {
      stockCalls.push({ productId, operation, quantity });

      if (failNextAdjustOnProductId === productId) {
        const err = failNextAdjustError;
        failNextAdjustOnProductId = null;
        failNextAdjustError = null;
        throw err;
      }

      const product = catalog.get(productId);
      if (!product) {
        throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
      }
      if (operation === 'decrement') {
        if (product.stock < quantity) {
          throw new AppError(409, 'INSUFFICIENT_STOCK', 'Insufficient stock');
        }
        product.stock -= quantity;
      } else if (operation === 'increment') {
        product.stock += quantity;
      }
      return { ...product };
    },
  };
}

describe('Order Service HTTP API', () => {
  const silentLogger = createLogger({ enabled: false });
  const userA = '65f1a2b3c4d5e6f7a8b9c001';
  const userB = '65f1a2b3c4d5e6f7a8b9c002';
  const prod1 = '65f1a2b3c4d5e6f7a8b9c101';
  const prod2 = '65f1a2b3c4d5e6f7a8b9c102';
  const inactiveProd = '65f1a2b3c4d5e6f7a8b9c103';

  let dbStatus;
  let productClient;
  let app;

  beforeEach(() => {
    dbStatus = 'connected';
    productClient = createFakeProductClient([
      { id: prod1, sku: 'SKU-KB-1', name: 'Keyboard', price: 99.99, stock: 10, isActive: true },
      { id: prod2, sku: 'SKU-MS-1', name: 'Mouse', price: 25.5, stock: 5, isActive: true },
      {
        id: inactiveProd,
        sku: 'SKU-OLD-1',
        name: 'Discontinued',
        price: 10,
        stock: 5,
        isActive: false,
      },
    ]);

    app = createApp({
      OrderModel: createInMemoryOrderModel(),
      productClient,
      checkDb: () => dbStatus,
      logger: silentLogger,
    });
  });

  describe('GET /health', () => {
    it('returns 200 when connected and 503 when disconnected', async () => {
      const ok = await request(app).get('/health');
      assert.equal(ok.status, 200);
      assert.equal(ok.body.status, 'ok');
      assert.equal(ok.body.service, 'order-service');
      assert.ok(ok.headers['x-request-id']);

      dbStatus = 'disconnected';
      const down = await request(app).get('/health');
      assert.equal(down.status, 503);
      assert.equal(down.body.status, 'degraded');
    });
  });

  describe('POST /api/orders', () => {
    it('creates an order with authoritative prices from Product Service and reserves stock', async () => {
      const res = await request(app)
        .post('/api/orders')
        .set('Idempotency-Key', 'idem-001')
        .send({
          userId: userA,
          items: [
            { productId: prod1, quantity: 2 },
            { productId: prod2, quantity: 1 },
          ],
        });

      assert.equal(res.status, 201);
      assert.equal(res.body.data.status, 'pending');
      assert.equal(res.body.data.items[0].unitPrice, 99.99);
      assert.equal(res.body.data.items[0].lineTotal, 199.98);
      assert.equal(res.body.data.totalAmount, 225.48);
      assert.equal(res.body.data.payloadHash, undefined);
      assert.equal(productClient.catalog.get(prod1).stock, 8);
      assert.equal(productClient.catalog.get(prod2).stock, 4);
    });

    it('rejects client-supplied price or totalAmount and missing Idempotency-Key', async () => {
      const noKey = await request(app)
        .post('/api/orders')
        .send({ userId: userA, items: [{ productId: prod1, quantity: 1 }] });
      assert.equal(noKey.status, 400);
      assert.equal(noKey.body.error.code, 'VALIDATION_ERROR');

      const forgedPrice = await request(app)
        .post('/api/orders')
        .set('Idempotency-Key', 'idem-forged')
        .send({
          userId: userA,
          items: [{ productId: prod1, quantity: 1, unitPrice: 0.01 }],
        });
      assert.equal(forgedPrice.status, 400);
      assert.equal(forgedPrice.body.error.code, 'VALIDATION_ERROR');
    });

    it('replays existing order on duplicate Idempotency-Key without re-decrementing stock', async () => {
      const payload = { userId: userA, items: [{ productId: prod1, quantity: 2 }] };

      const first = await request(app)
        .post('/api/orders')
        .set('Idempotency-Key', 'idem-retry')
        .send(payload);
      assert.equal(first.status, 201);

      const second = await request(app)
        .post('/api/orders')
        .set('Idempotency-Key', 'idem-retry')
        .send(payload);
      assert.equal(second.status, 200);
      assert.equal(second.headers['x-idempotent-replay'], 'true');
      assert.equal(second.body.data.id, first.body.data.id);
      assert.equal(productClient.catalog.get(prod1).stock, 8);
      assert.equal(productClient.stockCalls.length, 1);
    });

    it('returns 409 IDEMPOTENCY_CONFLICT when Idempotency-Key is reused with different items', async () => {
      await request(app)
        .post('/api/orders')
        .set('Idempotency-Key', 'idem-conflict')
        .send({ userId: userA, items: [{ productId: prod1, quantity: 1 }] });

      const conflict = await request(app)
        .post('/api/orders')
        .set('Idempotency-Key', 'idem-conflict')
        .send({ userId: userA, items: [{ productId: prod1, quantity: 3 }] });

      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
    });

    it('rejects inactive products and insufficient stock', async () => {
      const inactive = await request(app)
        .post('/api/orders')
        .set('Idempotency-Key', 'idem-inactive')
        .send({ userId: userA, items: [{ productId: inactiveProd, quantity: 1 }] });
      assert.equal(inactive.status, 409);
      assert.equal(inactive.body.error.code, 'PRODUCT_INACTIVE');

      const tooMany = await request(app)
        .post('/api/orders')
        .set('Idempotency-Key', 'idem-stock')
        .send({ userId: userA, items: [{ productId: prod2, quantity: 99 }] });
      assert.equal(tooMany.status, 409);
      assert.equal(tooMany.body.error.code, 'INSUFFICIENT_STOCK');
    });

    it('rolls back earlier stock reservations on partial reservation failure', async () => {
      // prod1 succeeds, then prod2 fails with concurrent INSUFFICIENT_STOCK during reservation
      productClient.failAdjustOn(
        prod2,
        new AppError(409, 'INSUFFICIENT_STOCK', 'Stock ran out concurrently')
      );

      const res = await request(app)
        .post('/api/orders')
        .set('Idempotency-Key', 'idem-partial-fail')
        .send({
          userId: userA,
          items: [
            { productId: prod1, quantity: 3 },
            { productId: prod2, quantity: 1 },
          ],
        });

      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, 'INSUFFICIENT_STOCK');
      // prod1 must be restored to 10 via compensating increment
      assert.equal(productClient.catalog.get(prod1).stock, 10);
      assert.equal(productClient.catalog.get(prod2).stock, 5);
      assert.deepEqual(productClient.stockCalls, [
        { productId: prod1, operation: 'decrement', quantity: 3 },
        { productId: prod2, operation: 'decrement', quantity: 1 },
        { productId: prod1, operation: 'increment', quantity: 3 },
      ]);
    });

    it('rolls back reserved stock if saving the order to MongoDB fails', async () => {
      const failingApp = createApp({
        OrderModel: createInMemoryOrderModel({ failCreateWith: new Error('Mongo write failed') }),
        productClient,
        checkDb: () => 'connected',
        logger: silentLogger,
      });

      const res = await request(failingApp)
        .post('/api/orders')
        .set('Idempotency-Key', 'idem-db-fail')
        .send({ userId: userA, items: [{ productId: prod1, quantity: 2 }] });

      assert.equal(res.status, 500);
      assert.equal(productClient.catalog.get(prod1).stock, 10);
    });
  });

  describe('Order retrieval and status updates', () => {
    it('retrieves an order by ID and lists orders by user', async () => {
      const o1 = await request(app)
        .post('/api/orders')
        .set('Idempotency-Key', 'u1-1')
        .send({ userId: userA, items: [{ productId: prod1, quantity: 1 }] });
      await request(app)
        .post('/api/orders')
        .set('Idempotency-Key', 'u2-1')
        .send({ userId: userB, items: [{ productId: prod2, quantity: 1 }] });

      const fetched = await request(app).get(`/api/orders/${o1.body.data.id}`);
      assert.equal(fetched.status, 200);
      assert.equal(fetched.body.data.userId, userA);

      const userOrders = await request(app).get(`/api/orders/user/${userA}`);
      assert.equal(userOrders.status, 200);
      assert.equal(userOrders.body.data.length, 1);
      assert.equal(userOrders.body.pagination.total, 1);

      const missing = await request(app).get('/api/orders/000000000000000000000099');
      assert.equal(missing.status, 404);
      assert.equal(missing.body.error.code, 'ORDER_NOT_FOUND');
    });

    it('enforces valid order status transitions', async () => {
      const created = await request(app)
        .post('/api/orders')
        .set('Idempotency-Key', 'status-1')
        .send({ userId: userA, items: [{ productId: prod1, quantity: 1 }] });
      const id = created.body.data.id;

      const confirmed = await request(app)
        .patch(`/api/orders/${id}/status`)
        .send({ status: 'confirmed' });
      assert.equal(confirmed.status, 200);
      assert.equal(confirmed.body.data.status, 'confirmed');

      const shipped = await request(app)
        .patch(`/api/orders/${id}/status`)
        .send({ status: 'shipped' });
      assert.equal(shipped.status, 200);
      assert.equal(shipped.body.data.status, 'shipped');

      const invalid = await request(app)
        .patch(`/api/orders/${id}/status`)
        .send({ status: 'cancelled' });
      assert.equal(invalid.status, 409);
      assert.equal(invalid.body.error.code, 'INVALID_STATUS_TRANSITION');
    });
  });

  describe('Global error handling', () => {
    it('returns 404 for unknown routes and 400 for malformed JSON', async () => {
      const notFound = await request(app).get('/unknown');
      assert.equal(notFound.status, 404);
      assert.equal(notFound.body.error.code, 'ROUTE_NOT_FOUND');

      const badJson = await request(app)
        .post('/api/orders')
        .set('Content-Type', 'application/json')
        .send('{"userId":');
      assert.equal(badJson.status, 400);
      assert.equal(badJson.body.error.code, 'INVALID_JSON');
    });
  });
});
