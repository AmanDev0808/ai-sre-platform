import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Writable } from 'node:stream';
import { EventEmitter } from 'node:events';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/config/logger.js';
import { bindDbLogging } from '../src/config/db.js';
import { createMetrics } from '../src/config/metrics.js';
import { createProductClient } from '../src/clients/productClient.js';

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

function createInMemoryOrderModel() {
  const store = new Map();
  let counter = 1;
  const nextObjectId = () => (counter++).toString(16).padStart(24, '0');

  return {
    async findOne(filter) {
      for (const doc of store.values()) {
        if (doc.userId === filter.userId && doc.idempotencyKey === filter.idempotencyKey) {
          return doc;
        }
      }
      return null;
    },
    async create(payload) {
      const now = new Date().toISOString();
      const doc = {
        id: nextObjectId(),
        userId: payload.userId,
        idempotencyKey: payload.idempotencyKey,
        items: payload.items,
        totalAmount: payload.totalAmount,
        status: payload.status ?? 'pending',
        requestId: payload.requestId,
        createdAt: now,
        updatedAt: now,
      };
      store.set(doc.id, doc);
      return doc;
    },
    async findById(id) {
      return store.get(id) ?? null;
    },
  };
}

async function withMockServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('Order Service structured logging', () => {
  const userA = '65f1a2b3c4d5e6f7a8b9c001';
  const prod1 = '65f1a2b3c4d5e6f7a8b9c101';

  it('includes service, environment, ISO timestamp, and string level on logs', () => {
    const { entries, stream } = createMemoryLogCollector();
    const logger = createLogger({ level: 'info', environment: 'development', destination: stream });

    logger.info('Order service ready');

    assert.equal(entries[0].service, 'order-service');
    assert.equal(entries[0].environment, 'development');
    assert.equal(entries[0].level, 'info');
    assert.match(entries[0].time, /^\d{4}-\d{2}-\d{2}T/);
  });

  it('logs normalized routes, redacts sensitive fields, and omits idempotency keys and bodies', async () => {
    const { entries, stream } = createMemoryLogCollector();
    const logger = createLogger({ level: 'info', environment: 'test', destination: stream });

    const app = createApp({
      OrderModel: createInMemoryOrderModel(),
      productClient: {
        async getProduct(id) {
          return { id, sku: 'SKU-1', name: 'Mouse', price: 25, stock: 5, isActive: true };
        },
        async adjustStock() {
          return {};
        },
      },
      checkDb: () => 'connected',
      logger,
      metrics: createMetrics({ collectDefault: false }),
    });

    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', 'Bearer order-secret-token')
      .set('Idempotency-Key', 'secret-idem-key-999')
      .set('X-Request-Id', 'req-order-1')
      .send({ userId: userA, items: [{ productId: prod1, quantity: 1 }] });

    assert.equal(created.status, 201);
    const orderId = created.body.data.id;

    await request(app).get(`/api/orders/${orderId}`).set('X-Request-Id', 'req-order-2');

    const completionLogs = entries.filter((e) => e.msg === 'HTTP request completed');
    assert.equal(completionLogs.length, 2);
    assert.equal(completionLogs[0].route, '/api/orders');
    assert.equal(completionLogs[0].requestId, 'req-order-1');
    assert.equal(completionLogs[1].route, '/api/orders/:id');

    const serialized = JSON.stringify(entries);
    assert.equal(serialized.includes('order-secret-token'), false);
    assert.equal(serialized.includes('secret-idem-key-999'), false);
    assert.equal(serialized.includes(orderId), false);
    assert.equal(serialized.includes(userA), false);
  });

  it('logs structured upstream outcomes for Product Service success, 4xx, 5xx, invalid JSON, timeout, and unavailable', async () => {
    const { entries, stream } = createMemoryLogCollector();
    const logger = createLogger({ level: 'debug', environment: 'test', destination: stream });

    await withMockServer(
      (req, res) => {
        if (req.url === `/api/products/${prod1}` && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: { id: prod1, sku: 'SKU-1', name: 'Mouse', price: 25, stock: 5, isActive: true },
            })
          );
          return;
        }
        if (req.url === `/api/products/${prod1}/stock` && req.method === 'PATCH') {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'INSUFFICIENT_STOCK', message: 'Out' } }));
          return;
        }
        if (req.url === '/api/products/server-err') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'SERVICE_DOWN', message: 'Unavailable' } }));
          return;
        }
        if (req.url === '/api/products/bad-json') {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('not-json');
          return;
        }
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{}');
          }
        }, 250);
      },
      async (baseUrl) => {
        const client = createProductClient({ baseUrl, timeoutMs: 80, logger });
        await client.getProduct(prod1, { requestId: 'up-ok' });

        await assert.rejects(() =>
          client.adjustStock(prod1, { operation: 'decrement', quantity: 1, requestId: 'up-409' })
        );
        await assert.rejects(() => client.getProduct('server-err', { requestId: 'up-503' }));
        await assert.rejects(() => client.getProduct('bad-json', { requestId: 'up-json' }));
        await assert.rejects(() => client.getProduct('slow', { requestId: 'up-timeout' }));
      }
    );

    const unreachable = createProductClient({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 200,
      logger,
    });
    await assert.rejects(() => unreachable.getProduct(prod1, { requestId: 'up-down' }));

    const okLog = entries.find((e) => e.requestId === 'up-ok' && e.outcome === 'success');
    assert.equal(okLog.level, 'info');
    assert.equal(okLog.operation, 'get_product');
    assert.equal(okLog.statusCode, 200);
    assert.equal(typeof okLog.durationMs, 'number');

    const warn409 = entries.find((e) => e.requestId === 'up-409' && e.outcome === 'upstream_4xx');
    assert.equal(warn409.level, 'warn');
    assert.equal(warn409.operation, 'adjust_stock');
    assert.equal(warn409.statusCode, 409);
    assert.equal(warn409.errorCode, 'INSUFFICIENT_STOCK');

    const err503 = entries.find((e) => e.requestId === 'up-503' && e.outcome === 'upstream_5xx');
    assert.equal(err503.level, 'error');
    assert.equal(err503.statusCode, 503);

    const errJson = entries.find((e) => e.requestId === 'up-json' && e.outcome === 'invalid_response');
    assert.equal(errJson.level, 'error');

    const errTimeout = entries.find((e) => e.requestId === 'up-timeout' && e.outcome === 'timeout');
    assert.equal(errTimeout.level, 'error');
    assert.equal(errTimeout.timeoutMs, 80);

    const errDown = entries.find((e) => e.requestId === 'up-down' && e.outcome === 'unavailable');
    assert.equal(errDown.level, 'error');

    // Ensure raw productId or payloads never appear in upstream logs
    assert.equal(JSON.stringify(entries).includes(prod1), false);
  });

  it('logs Mongoose lifecycle transitions accurately', () => {
    const { entries, stream } = createMemoryLogCollector();
    const logger = createLogger({ level: 'info', environment: 'test', destination: stream });
    const fakeConnection = new EventEmitter();
    fakeConnection.readyState = 1;

    const unbind = bindDbLogging(logger, fakeConnection);
    try {
      fakeConnection.emit('connected');
      fakeConnection.emit('error', new Error('Transient read error'));
      fakeConnection.readyState = 0;
      fakeConnection.emit('disconnected');

      const errEvent = entries.find((e) => e.msg === 'MongoDB connection error');
      assert.equal(errEvent.dbState, 1);
      assert.equal(errEvent.dbStatus, 'connected');
      assert.equal(entries.find((e) => e.msg === 'MongoDB disconnected').level, 'warn');
    } finally {
      unbind();
    }
  });
});
