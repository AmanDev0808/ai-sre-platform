import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/config/logger.js';

/**
 * In-memory ProductModel test double supporting filtering and atomic stock
 * conditional updates so API tests run deterministically without live MongoDB.
 */
function createInMemoryProductModel() {
  const store = new Map();
  let counter = 1;

  const nextObjectId = () => (counter++).toString(16).padStart(24, '0');

  const matchesFilter = (doc, filter = {}) => {
    for (const [key, value] of Object.entries(filter)) {
      if (key === '_id' && doc.id !== value) return false;
      if (key === 'stock' && typeof value === 'object' && value.$gte !== undefined) {
        if (doc.stock < value.$gte) return false;
      } else if (key !== '_id' && doc[key] !== value) {
        return false;
      }
    }
    return true;
  };

  return {
    async create(payload) {
      for (const existing of store.values()) {
        if (existing.sku === payload.sku) {
          const dupErr = new Error('E11000 duplicate key error');
          dupErr.code = 11000;
          dupErr.keyPattern = { sku: 1 };
          throw dupErr;
        }
      }

      const now = new Date().toISOString();
      const doc = {
        id: nextObjectId(),
        sku: payload.sku,
        name: payload.name,
        description: payload.description ?? '',
        category: payload.category,
        price: payload.price,
        stock: payload.stock ?? 0,
        isActive: payload.isActive ?? true,
        createdAt: now,
        updatedAt: now,
      };
      store.set(doc.id, doc);
      return doc;
    },

    find(filter = {}) {
      const items = [...store.values()].filter((doc) => matchesFilter(doc, filter));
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

    async findById(id) {
      return store.get(id) ?? null;
    },

    async findByIdAndUpdate(id, update) {
      const existing = store.get(id);
      if (!existing) return null;

      const updated = {
        ...existing,
        ...(update.$set || {}),
        stock:
          update.$inc?.stock !== undefined
            ? existing.stock + update.$inc.stock
            : (update.$set?.stock ?? existing.stock),
        updatedAt: new Date().toISOString(),
      };
      store.set(id, updated);
      return updated;
    },

    async findOneAndUpdate(filter, update) {
      for (const doc of store.values()) {
        if (matchesFilter(doc, filter)) {
          const updated = {
            ...doc,
            ...(update.$set || {}),
            stock:
              update.$inc?.stock !== undefined
                ? doc.stock + update.$inc.stock
                : (update.$set?.stock ?? doc.stock),
            updatedAt: new Date().toISOString(),
          };
          store.set(doc.id, updated);
          return updated;
        }
      }
      return null;
    },
  };
}

describe('Product Service HTTP API', () => {
  const silentLogger = createLogger({ enabled: false });
  let dbStatus;
  let app;

  beforeEach(() => {
    dbStatus = 'connected';
    app = createApp({
      ProductModel: createInMemoryProductModel(),
      checkDb: () => dbStatus,
      logger: silentLogger,
    });
  });

  describe('GET /health', () => {
    it('returns 200 when database is connected', async () => {
      const res = await request(app).get('/health');
      assert.equal(res.status, 200);
      assert.equal(res.body.status, 'ok');
      assert.equal(res.body.service, 'product-service');
      assert.equal(res.body.db, 'connected');
      assert.ok(res.headers['x-request-id']);
    });

    it('returns 503 when database is disconnected', async () => {
      dbStatus = 'disconnected';
      const res = await request(app).get('/health');
      assert.equal(res.status, 503);
      assert.equal(res.body.status, 'degraded');
    });
  });

  describe('POST /api/products', () => {
    it('creates a product and normalizes sku and category', async () => {
      const res = await request(app)
        .post('/api/products')
        .send({
          sku: 'sku-mouse-01',
          name: 'Wireless Mouse',
          category: 'Peripherals',
          price: 49.99,
          stock: 15,
        });

      assert.equal(res.status, 201);
      assert.equal(res.body.data.sku, 'SKU-MOUSE-01');
      assert.equal(res.body.data.category, 'peripherals');
      assert.equal(res.body.data.stock, 15);
      assert.match(res.body.data.id, /^[a-f\d]{24}$/);
    });

    it('rejects invalid payload with 400 VALIDATION_ERROR', async () => {
      const res = await request(app)
        .post('/api/products')
        .send({ sku: 'a', name: 'X', category: '', price: -5, stock: 1.2 });

      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
      assert.ok(res.body.error.details.length >= 4);
    });

    it('returns 409 DUPLICATE_RESOURCE for duplicate sku', async () => {
      await request(app).post('/api/products').send({
        sku: 'SKU-DUP-1',
        name: 'First',
        category: 'books',
        price: 10,
      });

      const dup = await request(app).post('/api/products').send({
        sku: 'sku-dup-1',
        name: 'Second',
        category: 'books',
        price: 12,
      });

      assert.equal(dup.status, 409);
      assert.equal(dup.body.error.code, 'DUPLICATE_RESOURCE');
    });
  });

  describe('GET /api/products and GET /api/products/:id', () => {
    it('lists products with filtering and pagination', async () => {
      await request(app).post('/api/products').send({
        sku: 'SKU-BOOK-1',
        name: 'SRE Book',
        category: 'books',
        price: 39,
        isActive: true,
      });
      await request(app).post('/api/products').send({
        sku: 'SKU-MUG-1',
        name: 'Coffee Mug',
        category: 'merch',
        price: 14,
        isActive: false,
      });

      const filtered = await request(app).get('/api/products?category=books&isActive=true');
      assert.equal(filtered.status, 200);
      assert.equal(filtered.body.data.length, 1);
      assert.equal(filtered.body.data[0].sku, 'SKU-BOOK-1');
      assert.equal(filtered.body.pagination.total, 1);
    });

    it('gets product by ID, returns 404 for missing, and 400 for malformed ID', async () => {
      const created = await request(app).post('/api/products').send({
        sku: 'SKU-MON-1',
        name: '4K Monitor',
        category: 'displays',
        price: 399,
      });

      const found = await request(app).get(`/api/products/${created.body.data.id}`);
      assert.equal(found.status, 200);
      assert.equal(found.body.data.name, '4K Monitor');

      const missing = await request(app).get('/api/products/000000000000000000000099');
      assert.equal(missing.status, 404);
      assert.equal(missing.body.error.code, 'PRODUCT_NOT_FOUND');

      const invalid = await request(app).get('/api/products/not-an-id');
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.error.code, 'VALIDATION_ERROR');
    });
  });

  describe('PATCH /api/products/:id', () => {
    it('updates allowed product details and returns 404 if missing', async () => {
      const created = await request(app).post('/api/products').send({
        sku: 'SKU-DESK-1',
        name: 'Standing Desk',
        category: 'furniture',
        price: 499,
      });

      const updated = await request(app)
        .patch(`/api/products/${created.body.data.id}`)
        .send({ name: 'Standing Desk Pro', price: 549, isActive: false });

      assert.equal(updated.status, 200);
      assert.equal(updated.body.data.name, 'Standing Desk Pro');
      assert.equal(updated.body.data.price, 549);
      assert.equal(updated.body.data.isActive, false);

      const missing = await request(app)
        .patch('/api/products/000000000000000000000099')
        .send({ price: 100 });
      assert.equal(missing.status, 404);
    });

    it('rejects empty PATCH body with 400', async () => {
      const res = await request(app).patch('/api/products/000000000000000000000001').send({});
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    });
  });

  describe('PATCH /api/products/:id/stock', () => {
    it('increments, decrements, and sets stock atomically', async () => {
      const created = await request(app).post('/api/products').send({
        sku: 'SKU-SSD-1',
        name: 'NVMe SSD',
        category: 'storage',
        price: 119,
        stock: 10,
      });
      const id = created.body.data.id;

      const inc = await request(app)
        .patch(`/api/products/${id}/stock`)
        .send({ operation: 'increment', quantity: 5 });
      assert.equal(inc.status, 200);
      assert.equal(inc.body.data.stock, 15);

      const dec = await request(app)
        .patch(`/api/products/${id}/stock`)
        .send({ operation: 'decrement', quantity: 4 });
      assert.equal(dec.status, 200);
      assert.equal(dec.body.data.stock, 11);

      const setZero = await request(app)
        .patch(`/api/products/${id}/stock`)
        .send({ operation: 'set', quantity: 0 });
      assert.equal(setZero.status, 200);
      assert.equal(setZero.body.data.stock, 0);
    });

    it('returns 409 INSUFFICIENT_STOCK without mutating stock when decrement exceeds stock', async () => {
      const created = await request(app).post('/api/products').send({
        sku: 'SKU-GPU-1',
        name: 'GPU Card',
        category: 'hardware',
        price: 699,
        stock: 2,
      });
      const id = created.body.data.id;

      const fail = await request(app)
        .patch(`/api/products/${id}/stock`)
        .send({ operation: 'decrement', quantity: 3 });
      assert.equal(fail.status, 409);
      assert.equal(fail.body.error.code, 'INSUFFICIENT_STOCK');

      const check = await request(app).get(`/api/products/${id}`);
      assert.equal(check.body.data.stock, 2);
    });

    it('rejects quantity 0 for increment/decrement and returns 404 for missing product', async () => {
      const badQty = await request(app)
        .patch('/api/products/000000000000000000000001/stock')
        .send({ operation: 'decrement', quantity: 0 });
      assert.equal(badQty.status, 400);

      const missing = await request(app)
        .patch('/api/products/000000000000000000000099/stock')
        .send({ operation: 'decrement', quantity: 1 });
      assert.equal(missing.status, 404);
      assert.equal(missing.body.error.code, 'PRODUCT_NOT_FOUND');
    });
  });

  describe('Global error handling', () => {
    it('returns 404 for unknown routes and 400 for malformed JSON', async () => {
      const notFound = await request(app).get('/does-not-exist');
      assert.equal(notFound.status, 404);
      assert.equal(notFound.body.error.code, 'ROUTE_NOT_FOUND');

      const badJson = await request(app)
        .post('/api/products')
        .set('Content-Type', 'application/json')
        .send('{"sku":');
      assert.equal(badJson.status, 400);
      assert.equal(badJson.body.error.code, 'INVALID_JSON');
    });
  });
});
