import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { EventEmitter } from 'node:events';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/config/logger.js';
import { bindDbLogging } from '../src/config/db.js';
import { createMetrics } from '../src/config/metrics.js';

function createMemoryLogCollector() {
  const entries = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim()) {
          entries.push(JSON.parse(line));
        }
      }
      callback();
    },
  });
  return { entries, stream };
}

function createInMemoryProductModel({ failFindByIdWith = null } = {}) {
  const store = new Map();
  let counter = 1;
  const nextObjectId = () => (counter++).toString(16).padStart(24, '0');

  return {
    async create(payload) {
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
    async findById(id) {
      if (failFindByIdWith) throw failFindByIdWith;
      return store.get(id) ?? null;
    },
    async findByIdAndUpdate(id, update) {
      const existing = store.get(id);
      if (!existing) return null;
      const updated = {
        ...existing,
        stock:
          update.$inc?.stock !== undefined
            ? existing.stock + update.$inc.stock
            : (update.$set?.stock ?? existing.stock),
        updatedAt: new Date().toISOString(),
      };
      store.set(id, updated);
      return updated;
    },
  };
}

describe('Product Service structured logging', () => {
  it('includes service, environment, ISO timestamp, and string level on logs', () => {
    const { entries, stream } = createMemoryLogCollector();
    const logger = createLogger({ level: 'info', environment: 'production', destination: stream });

    logger.info('Product service ready');

    assert.equal(entries[0].service, 'product-service');
    assert.equal(entries[0].environment, 'production');
    assert.equal(entries[0].level, 'info');
    assert.match(entries[0].time, /^\d{4}-\d{2}-\d{2}T/);
  });

  it('logs normalized route templates and preserves X-Request-Id even on malformed JSON', async () => {
    const { entries, stream } = createMemoryLogCollector();
    const logger = createLogger({ level: 'info', environment: 'test', destination: stream });
    const app = createApp({
      ProductModel: createInMemoryProductModel(),
      checkDb: () => 'connected',
      logger,
      metrics: createMetrics({ collectDefault: false }),
    });

    const created = await request(app)
      .post('/api/products')
      .set('Authorization', 'Bearer secret-product-token')
      .set('X-Request-Id', 'req-prod-1')
      .send({ sku: 'SKU-LOG-1', name: 'Keyboard', category: 'peripherals', price: 50, stock: 10 });

    const id = created.body.data.id;
    await request(app)
      .patch(`/api/products/${id}/stock`)
      .set('X-Request-Id', 'req-prod-2')
      .send({ operation: 'increment', quantity: 2 });

    const badJson = await request(app)
      .post('/api/products')
      .set('Content-Type', 'application/json')
      .set('X-Request-Id', 'req-prod-badjson')
      .send('{"sku":');

    assert.equal(badJson.status, 400);
    assert.equal(badJson.headers['x-request-id'], 'req-prod-badjson');
    assert.equal(badJson.body.error.requestId, 'req-prod-badjson');

    const completionLogs = entries.filter((e) => e.msg === 'HTTP request completed');
    assert.equal(completionLogs.length, 3);
    assert.equal(completionLogs[0].route, '/api/products');
    assert.equal(completionLogs[1].route, '/api/products/:id/stock');
    assert.equal(completionLogs[2].route, 'unmatched');
    assert.equal(completionLogs[2].requestId, 'req-prod-badjson');

    const serialized = JSON.stringify(entries);
    assert.equal(serialized.includes('secret-product-token'), false);
    assert.equal(serialized.includes(id), false);
    assert.equal(serialized.includes('SKU-LOG-1'), false);
  });

  it('logs structured error context for 5xx errors without exposing stack traces to clients', async () => {
    const { entries, stream } = createMemoryLogCollector();
    const logger = createLogger({ level: 'info', environment: 'test', destination: stream });
    const app = createApp({
      ProductModel: createInMemoryProductModel({ failFindByIdWith: new Error('Mongo cursor failure') }),
      checkDb: () => 'connected',
      logger,
      metrics: createMetrics({ collectDefault: false }),
    });

    const res = await request(app)
      .get('/api/products/000000000000000000000001')
      .set('X-Request-Id', 'req-prod-500');

    assert.equal(res.status, 500);
    assert.equal(res.body.error.code, 'INTERNAL_SERVER_ERROR');
    assert.equal(res.body.error.stack, undefined);

    const errLog = entries.find((e) => e.level === 'error');
    assert.equal(errLog.service, 'product-service');
    assert.equal(errLog.requestId, 'req-prod-500');
    assert.equal(errLog.route, '/api/products/:id');
    assert.equal(errLog.code, 'INTERNAL_SERVER_ERROR');
    assert.equal(errLog.errorName, 'Error');
    assert.match(errLog.err.stack, /Mongo cursor failure/);
  });

  it('logs database lifecycle events consistently with actual readyState', () => {
    const { entries, stream } = createMemoryLogCollector();
    const logger = createLogger({ level: 'info', environment: 'test', destination: stream });
    const fakeConnection = new EventEmitter();
    fakeConnection.readyState = 2;

    const unbind = bindDbLogging(logger, fakeConnection);
    try {
      fakeConnection.emit('connecting');
      fakeConnection.emit('error', new Error('Handshake retry'));
      fakeConnection.readyState = 1;
      fakeConnection.emit('connected');
      fakeConnection.readyState = 0;
      fakeConnection.emit('disconnected');

      const errLog = entries.find((e) => e.msg === 'MongoDB connection error');
      assert.equal(errLog.dbState, 2);
      assert.equal(errLog.dbStatus, 'connecting');
      assert.equal(entries.find((e) => e.msg === 'Connected to MongoDB').dbState, 1);
      assert.equal(entries.find((e) => e.msg === 'MongoDB disconnected').level, 'warn');
    } finally {
      unbind();
    }
  });
});
