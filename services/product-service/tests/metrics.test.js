import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/config/logger.js';
import { createMetrics } from '../src/config/metrics.js';
import { bindDbMetrics } from '../src/config/db.js';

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

describe('Product Service Prometheus metrics', () => {
  const silentLogger = createLogger({ enabled: false });
  let metrics;
  let app;

  beforeEach(() => {
    metrics = createMetrics({ collectDefault: true });
    app = createApp({
      ProductModel: createInMemoryProductModel(),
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

  it('records HTTP requests, duration histogram, and normalized routes without exposing raw IDs', async () => {
    const created = await request(app).post('/api/products').send({
      sku: 'SKU-METRIC-1',
      name: 'Metric Keyboard',
      category: 'peripherals',
      price: 75,
      stock: 5,
    });
    const id = created.body.data.id;

    await request(app).patch(`/api/products/${id}/stock`).send({ operation: 'increment', quantity: 2 });

    const scrape = await request(app).get('/metrics');
    assertPrometheusMetric(
      scrape.text,
      'http_requests_total',
      { method: 'PATCH', route: '/api/products/:id/stock', status_code: '200', service: 'product-service' },
      1
    );
    assertPrometheusMetric(
      scrape.text,
      'http_request_duration_seconds_count',
      { method: 'PATCH', route: '/api/products/:id/stock', status_code: '200', service: 'product-service' },
      1
    );
    assert.equal(scrape.text.includes(id), false);
  });

  it('maps unmatched routes to "unmatched", excludes /metrics and /health, and preserves error handling', async () => {
    const secretPath = '/unknown-product-probe-98765';
    const res404 = await request(app).get(secretPath);
    assert.equal(res404.status, 404);
    assert.equal(res404.body.error.code, 'ROUTE_NOT_FOUND');

    const badJson = await request(app)
      .post('/api/products')
      .set('Content-Type', 'application/json')
      .send('{"sku":');
    assert.equal(badJson.status, 400);
    assert.equal(badJson.body.error.code, 'INVALID_JSON');

    await request(app).get('/health');
    await request(app).get('/metrics');

    const scrape = await request(app).get('/metrics');
    assert.equal(scrape.text.includes(secretPath), false);
    assert.equal(scrape.text.includes('route="/metrics"'), false);
    assert.equal(scrape.text.includes('route="/health"'), false);
    assert.match(
      scrape.text,
      /http_errors_total\{method="GET",route="unmatched",status_code="404",service="product-service"\} 1/
    );
    assert.match(
      scrape.text,
      /http_errors_total\{method="POST",route="unmatched",status_code="400",service="product-service"\} 1/
    );
    assert.match(scrape.text, /http_in_flight_requests\{service="product-service"\} 0/);
  });

  it('tracks in-flight gauge during async work and returns to zero afterwards', async () => {
    let observedInFlight = null;
    let markEntered;
    const enteredHandler = new Promise((resolve) => {
      markEntered = resolve;
    });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });

    const slowModel = createInMemoryProductModel();
    const originalFindById = slowModel.findById.bind(slowModel);
    slowModel.findById = async (id) => {
      observedInFlight = await metrics.register.getSingleMetricAsString('http_in_flight_requests');
      markEntered();
      await gate;
      return originalFindById(id);
    };

    const timedApp = createApp({
      ProductModel: slowModel,
      checkDb: () => 'connected',
      logger: silentLogger,
      metrics,
    });

    const pending = new Promise((resolve, reject) => {
      request(timedApp)
        .get('/api/products/000000000000000000000001')
        .end((err, res) => (err ? reject(err) : resolve(res)));
    });
    await enteredHandler;
    assertPrometheusMetric(
      observedInFlight,
      'http_in_flight_requests',
      { service: 'product-service' },
      1
    );

    release();
    await pending;

    const scrape = await request(timedApp).get('/metrics');
    assertPrometheusMetric(scrape.text, 'http_in_flight_requests', { service: 'product-service' }, 0);
  });

  it('updates db_connection_state gauge on Mongoose connection lifecycle events', async () => {
    const fakeConnection = new EventEmitter();
    fakeConnection.readyState = 0;

    const unbind = bindDbMetrics(metrics, fakeConnection);
    try {
      const readGauge = async () => {
        const text = await metrics.register.getSingleMetricAsString('db_connection_state');
        return Number(text.match(/db_connection_state\{service="product-service"\} (\d+)/)?.[1]);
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

  it('increments stock operation outcomes and insufficient-stock conflict counters', async () => {
    const created = await request(app).post('/api/products').send({
      sku: 'SKU-STK-1',
      name: 'NVMe Drive',
      category: 'storage',
      price: 120,
      stock: 5,
    });
    const id = created.body.data.id;

    await request(app).patch(`/api/products/${id}/stock`).send({ operation: 'increment', quantity: 3 });
    await request(app).patch(`/api/products/${id}/stock`).send({ operation: 'decrement', quantity: 2 });
    await request(app).patch(`/api/products/${id}/stock`).send({ operation: 'set', quantity: 4 });

    const conflict = await request(app)
      .patch(`/api/products/${id}/stock`)
      .send({ operation: 'decrement', quantity: 10 });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'INSUFFICIENT_STOCK');

    const missing = await request(app)
      .patch('/api/products/000000000000000000000099/stock')
      .send({ operation: 'decrement', quantity: 1 });
    assert.equal(missing.status, 404);

    const scrape = await request(app).get('/metrics');
    assert.match(
      scrape.text,
      /product_stock_operations_total\{operation="increment",outcome="success",service="product-service"\} 1/
    );
    assert.match(
      scrape.text,
      /product_stock_operations_total\{operation="decrement",outcome="success",service="product-service"\} 1/
    );
    assert.match(
      scrape.text,
      /product_stock_operations_total\{operation="set",outcome="success",service="product-service"\} 1/
    );
    assert.match(
      scrape.text,
      /product_stock_operations_total\{operation="decrement",outcome="insufficient_stock",service="product-service"\} 1/
    );
    assert.match(
      scrape.text,
      /product_stock_operations_total\{operation="decrement",outcome="not_found",service="product-service"\} 1/
    );
    assert.match(
      scrape.text,
      /product_insufficient_stock_conflicts_total\{service="product-service"\} 1/
    );
  });
});
