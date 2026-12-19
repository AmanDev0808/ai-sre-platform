import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/config/logger.js';
import { createMetrics } from '../src/config/metrics.js';
import { bindDbMetrics } from '../src/config/db.js';
import { createProductClient } from '../src/clients/productClient.js';
import { AppError } from '../src/middleware/errorHandler.js';

function assertPrometheusMetric(metricsText, metricName, expectedLabels, expectedValue) {
  const lines = metricsText.split('\n');
  const matchingLine = lines.find((line) => {
    if (!line.startsWith(`${metricName}{`) && !line.startsWith(`${metricName} `)) {
      return false;
    }
    const labelBlockMatch = line.match(/\{([^}]*)\}/);
    const labelBlock = labelBlockMatch ? labelBlockMatch[1] : '';
    return Object.entries(expectedLabels).every(([key, val]) =>
      labelBlock.includes(`${key}="${val}"`)
    );
  });

  assert.ok(
    matchingLine,
    `Expected metric ${metricName} with labels ${JSON.stringify(expectedLabels)} in:\n${metricsText}`
  );
  const actualValue = Number(matchingLine.trim().split(/\s+/).pop());
  assert.equal(actualValue, expectedValue, `Unexpected value for ${matchingLine}`);
}

function createInMemoryOrderModel({ failCreateWith = null } = {}) {
  const store = new Map();
  let counter = 1;
  const nextObjectId = () => (counter++).toString(16).padStart(24, '0');

  const toPublic = (doc) => {
    if (!doc) return null;
    const { payloadHash: _hidden, ...rest } = doc;
    return rest;
  };

  return {
    async findOne(filter) {
      for (const doc of store.values()) {
        if (doc.userId === filter.userId && doc.idempotencyKey === filter.idempotencyKey) {
          return { ...doc, toJSON: () => toPublic(doc) };
        }
      }
      return null;
    },
    async create(payload) {
      if (failCreateWith) throw failCreateWith;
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
    find() {
      const items = [...store.values()].map(toPublic);
      return {
        sort() {
          return this;
        },
        skip() {
          return this;
        },
        limit() {
          return Promise.resolve(items);
        },
      };
    },
    async countDocuments() {
      return store.size;
    },
    async findByIdAndUpdate(id, update) {
      const existing = store.get(id);
      if (!existing) return null;
      const updated = { ...existing, ...(update.$set || {}), updatedAt: new Date().toISOString() };
      store.set(id, updated);
      return toPublic(updated);
    },
  };
}

function createFakeProductClient(initialProducts = []) {
  const catalog = new Map(initialProducts.map((p) => [p.id, { ...p }]));
  const failures = new Map();

  return {
    catalog,
    failAdjust(productId, operation, err) {
      failures.set(`${productId}:${operation}`, err);
    },
    async getProduct(productId) {
      const product = catalog.get(productId);
      if (!product) throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
      return { ...product };
    },
    async adjustStock(productId, { operation, quantity }) {
      const key = `${productId}:${operation}`;
      if (failures.has(key)) {
        const err = failures.get(key);
        failures.delete(key);
        throw err;
      }
      const product = catalog.get(productId);
      if (!product) throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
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

describe('Order Service Prometheus metrics', () => {
  const silentLogger = createLogger({ enabled: false });
  const userA = '65f1a2b3c4d5e6f7a8b9c001';
  const prod1 = '65f1a2b3c4d5e6f7a8b9c101';
  const prod2 = '65f1a2b3c4d5e6f7a8b9c102';

  let metrics;
  let productClient;
  let app;

  beforeEach(() => {
    metrics = createMetrics({ collectDefault: true });
    productClient = createFakeProductClient([
      { id: prod1, sku: 'SKU-1', name: 'Keyboard', price: 50, stock: 10, isActive: true },
      { id: prod2, sku: 'SKU-2', name: 'Mouse', price: 25, stock: 5, isActive: true },
    ]);
    app = createApp({
      OrderModel: createInMemoryOrderModel(),
      productClient,
      checkDb: () => 'connected',
      logger: silentLogger,
      metrics,
    });
  });

  it('exposes GET /metrics with HTTP 200 and Prometheus content type', async () => {
    const res = await request(app).get('/metrics');
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], metrics.register.contentType);
    assert.match(res.headers['content-type'], /^text\/plain; version=0\.0\.4/);
    assert.match(res.text, /# HELP process_cpu_user_seconds_total/);
  });

  it('records normalized route labels, excludes /metrics and /health, and hides unmatched raw URLs', async () => {
    const created = await request(app)
      .post('/api/orders')
      .set('Idempotency-Key', 'metric-idem-1')
      .send({ userId: userA, items: [{ productId: prod1, quantity: 1 }] });
    const orderId = created.body.data.id;

    await request(app).get(`/api/orders/${orderId}`);
    await request(app).get(`/api/orders/user/${userA}`);

    const secretPath = '/secret-order-probe-55555';
    const notFound = await request(app).get(secretPath);
    assert.equal(notFound.status, 404);
    assert.equal(notFound.body.error.code, 'ROUTE_NOT_FOUND');

    const badJson = await request(app)
      .post('/api/orders')
      .set('Content-Type', 'application/json')
      .send('{"userId":');
    assert.equal(badJson.status, 400);
    assert.equal(badJson.body.error.code, 'INVALID_JSON');

    await request(app).get('/health');
    await request(app).get('/metrics');

    const scrape = await request(app).get('/metrics');
    assert.equal(scrape.text.includes(orderId), false);
    assert.equal(scrape.text.includes(userA), false);
    assert.equal(scrape.text.includes('metric-idem-1'), false);
    assert.equal(scrape.text.includes(secretPath), false);
    assert.equal(scrape.text.includes('route="/metrics"'), false);
    assert.equal(scrape.text.includes('route="/health"'), false);

    assertPrometheusMetric(
      scrape.text,
      'http_requests_total',
      { method: 'GET', route: '/api/orders/:id', status_code: '200', service: 'order-service' },
      1
    );
    assertPrometheusMetric(
      scrape.text,
      'http_requests_total',
      { method: 'GET', route: '/api/orders/user/:userId', status_code: '200', service: 'order-service' },
      1
    );
    assertPrometheusMetric(
      scrape.text,
      'http_requests_total',
      { method: 'GET', route: 'unmatched', status_code: '404', service: 'order-service' },
      1
    );
    assertPrometheusMetric(
      scrape.text,
      'http_request_duration_seconds_count',
      { method: 'POST', route: '/api/orders', status_code: '201', service: 'order-service' },
      1
    );
    assertPrometheusMetric(
      scrape.text,
      'http_errors_total',
      { method: 'POST', route: 'unmatched', status_code: '400', service: 'order-service' },
      1
    );
    assertPrometheusMetric(scrape.text, 'http_in_flight_requests', { service: 'order-service' }, 0);
  });

  it('tracks in-flight requests as non-zero while active and returns to zero after completion', async () => {
    let observedInFlight = null;
    let markEntered;
    const enteredHandler = new Promise((resolve) => {
      markEntered = resolve;
    });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });

    const slowModel = createInMemoryOrderModel();
    slowModel.findById = async () => {
      observedInFlight = await metrics.register.getSingleMetricAsString('http_in_flight_requests');
      markEntered();
      await gate;
      return null;
    };

    const timedApp = createApp({
      OrderModel: slowModel,
      productClient,
      checkDb: () => 'connected',
      logger: silentLogger,
      metrics,
    });

    const pending = new Promise((resolve, reject) => {
      request(timedApp)
        .get('/api/orders/000000000000000000000001')
        .end((err, res) => (err ? reject(err) : resolve(res)));
    });
    await enteredHandler;
    assertPrometheusMetric(
      observedInFlight,
      'http_in_flight_requests',
      { service: 'order-service' },
      1
    );

    release();
    await pending;

    const scrape = await request(timedApp).get('/metrics');
    assertPrometheusMetric(scrape.text, 'http_in_flight_requests', { service: 'order-service' }, 0);
  });

  it('updates db_connection_state gauge across connection transitions', async () => {
    const fakeConnection = new EventEmitter();
    fakeConnection.readyState = 0;

    const unbind = bindDbMetrics(metrics, fakeConnection);
    try {
      const readGauge = async () => {
        const text = await metrics.register.getSingleMetricAsString('db_connection_state');
        return Number(text.match(/db_connection_state\{service="order-service"\} (\d+)/)?.[1]);
      };

      assert.equal(await readGauge(), 0);
      fakeConnection.readyState = 2;
      fakeConnection.emit('connecting');
      assert.equal(await readGauge(), 2);

      fakeConnection.readyState = 1;
      fakeConnection.emit('connected');
      assert.equal(await readGauge(), 1);

      fakeConnection.readyState = 3;
      fakeConnection.emit('disconnecting');
      assert.equal(await readGauge(), 3);

      fakeConnection.readyState = 0;
      fakeConnection.emit('disconnected');
      assert.equal(await readGauge(), 0);
    } finally {
      unbind();
    }
  });

  it('tracks order creation, idempotency replay/conflict, status transitions, and stock rollbacks', async () => {
    const payload = { userId: userA, items: [{ productId: prod1, quantity: 1 }] };

    const created = await request(app)
      .post('/api/orders')
      .set('Idempotency-Key', 'biz-1')
      .send(payload);
    const id = created.body.data.id;

    // Replay & conflict
    await request(app).post('/api/orders').set('Idempotency-Key', 'biz-1').send(payload);
    await request(app)
      .post('/api/orders')
      .set('Idempotency-Key', 'biz-1')
      .send({ userId: userA, items: [{ productId: prod1, quantity: 2 }] });

    // Status transitions: valid, invalid, not_found
    await request(app).patch(`/api/orders/${id}/status`).send({ status: 'confirmed' });
    await request(app).patch(`/api/orders/${id}/status`).send({ status: 'pending' });
    await request(app)
      .patch('/api/orders/000000000000000000000099/status')
      .send({ status: 'confirmed' });

    // Rollback success (partial failure on prod2 -> prod1 rolled back)
    productClient.failAdjust(
      prod2,
      'decrement',
      new AppError(409, 'INSUFFICIENT_STOCK', 'Out of stock')
    );
    await request(app)
      .post('/api/orders')
      .set('Idempotency-Key', 'biz-rollback-ok')
      .send({
        userId: userA,
        items: [
          { productId: prod1, quantity: 1 },
          { productId: prod2, quantity: 1 },
        ],
      });

    // Rollback failure (DB create fails and compensating increment also fails)
    const rollbackFailApp = createApp({
      OrderModel: createInMemoryOrderModel({ failCreateWith: new Error('Mongo write failed') }),
      productClient,
      checkDb: () => 'connected',
      logger: silentLogger,
      metrics,
    });
    productClient.failAdjust(prod1, 'increment', new Error('Upstream down during rollback'));
    const failRes = await request(rollbackFailApp)
      .post('/api/orders')
      .set('Idempotency-Key', 'biz-rollback-fail')
      .send({ userId: userA, items: [{ productId: prod1, quantity: 1 }] });
    assert.equal(failRes.status, 500);

    const scrape = await request(app).get('/metrics');
    assert.match(
      scrape.text,
      /order_creation_total\{outcome="created",service="order-service"\} 1/
    );
    assert.match(
      scrape.text,
      /order_creation_total\{outcome="idempotent_replay",service="order-service"\} 1/
    );
    assert.match(
      scrape.text,
      /order_creation_total\{outcome="idempotency_conflict",service="order-service"\} 1/
    );
    assert.match(
      scrape.text,
      /order_creation_total\{outcome="insufficient_stock",service="order-service"\} 1/
    );
    assert.match(
      scrape.text,
      /order_creation_total\{outcome="db_error",service="order-service"\} 1/
    );
    assert.match(
      scrape.text,
      /order_idempotency_events_total\{outcome="replay",service="order-service"\} 1/
    );
    assert.match(
      scrape.text,
      /order_idempotency_events_total\{outcome="conflict",service="order-service"\} 1/
    );
    assert.match(
      scrape.text,
      /order_status_transitions_total\{from_status="pending",to_status="confirmed",outcome="success",service="order-service"\} 1/
    );
    assert.match(
      scrape.text,
      /order_status_transitions_total\{from_status="confirmed",to_status="pending",outcome="invalid_transition",service="order-service"\} 1/
    );
    assert.match(
      scrape.text,
      /order_status_transitions_total\{from_status="none",to_status="confirmed",outcome="not_found",service="order-service"\} 1/
    );
    assert.match(
      scrape.text,
      /order_stock_rollbacks_total\{outcome="success",service="order-service"\} 1/
    );
    assert.match(
      scrape.text,
      /order_stock_rollbacks_total\{outcome="failure",service="order-service"\} 1/
    );
  });

  it('records Product Service upstream client outcomes and durations', async () => {
    await withMockServer(
      (req, res) => {
        if (req.url === `/api/products/${prod1}` && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: { id: prod1, sku: 'SKU-1', name: 'Keyboard', price: 50, stock: 10, isActive: true },
            })
          );
          return;
        }
        if (req.url === `/api/products/${prod1}/stock` && req.method === 'PATCH') {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'INSUFFICIENT_STOCK', message: 'Out' } }));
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
        const client = createProductClient({ baseUrl, timeoutMs: 80, metrics });
        await client.getProduct(prod1);

        await assert.rejects(() =>
          client.adjustStock(prod1, { operation: 'decrement', quantity: 1 })
        );
        await assert.rejects(() => client.getProduct('bad-json'));
        await assert.rejects(() => client.getProduct('slow'));
      }
    );

    const unreachableClient = createProductClient({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 200,
      metrics,
    });
    await assert.rejects(() => unreachableClient.getProduct(prod1));

    const text = await metrics.register.metrics();
    assertPrometheusMetric(
      text,
      'product_client_requests_total',
      { operation: 'get_product', outcome: 'success', status_code: '200', service: 'order-service' },
      1
    );
    assertPrometheusMetric(
      text,
      'product_client_requests_total',
      { operation: 'adjust_stock', outcome: 'upstream_4xx', status_code: '409', service: 'order-service' },
      1
    );
    assertPrometheusMetric(
      text,
      'product_client_requests_total',
      { operation: 'get_product', outcome: 'invalid_response', status_code: '200', service: 'order-service' },
      1
    );
    assertPrometheusMetric(
      text,
      'product_client_requests_total',
      { operation: 'get_product', outcome: 'timeout', status_code: 'none', service: 'order-service' },
      1
    );
    assertPrometheusMetric(
      text,
      'product_client_requests_total',
      { operation: 'get_product', outcome: 'unavailable', status_code: 'none', service: 'order-service' },
      1
    );
    assertPrometheusMetric(
      text,
      'product_client_request_duration_seconds_count',
      { operation: 'get_product', outcome: 'success', service: 'order-service' },
      1
    );
  });
});
