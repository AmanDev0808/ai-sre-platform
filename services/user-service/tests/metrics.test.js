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

function createInMemoryUserModel() {
  const store = new Map();
  let counter = 1;
  const nextObjectId = () => (counter++).toString(16).padStart(24, '0');

  return {
    async create(payload) {
      for (const existing of store.values()) {
        if (existing.email === payload.email) {
          const dupErr = new Error('E11000 duplicate key error');
          dupErr.code = 11000;
          throw dupErr;
        }
      }
      const now = new Date().toISOString();
      const doc = {
        id: nextObjectId(),
        name: payload.name,
        email: payload.email,
        role: payload.role ?? 'customer',
        isActive: true,
        createdAt: now,
        updatedAt: now,
      };
      store.set(doc.id, doc);
      return doc;
    },
    find() {
      const items = [...store.values()];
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
    async findById(id) {
      return store.get(id) ?? null;
    },
    async findByIdAndUpdate(id, update) {
      const existing = store.get(id);
      if (!existing) return null;
      const updated = { ...existing, ...(update.$set || {}), updatedAt: new Date().toISOString() };
      store.set(id, updated);
      return updated;
    },
    async findByIdAndDelete(id) {
      const existing = store.get(id);
      if (!existing) return null;
      store.delete(id);
      return existing;
    },
  };
}

describe('User Service Prometheus metrics', () => {
  const silentLogger = createLogger({ enabled: false });
  let metrics;
  let app;

  beforeEach(() => {
    metrics = createMetrics({ collectDefault: true });
    app = createApp({
      UserModel: createInMemoryUserModel(),
      checkDb: () => 'connected',
      logger: silentLogger,
      metrics,
    });
  });

  it('exposes GET /metrics with HTTP 200, Prometheus content type, and Node default metrics', async () => {
    const res = await request(app).get('/metrics');
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], metrics.register.contentType);
    assert.match(res.headers['content-type'], /^text\/plain; version=0\.0\.4/);
    assert.match(res.text, /# HELP process_cpu_user_seconds_total/);
    assert.match(res.text, /db_connection_state\{service="user-service"\}/);
  });

  it('records HTTP request count, duration histogram, and normalized route templates', async () => {
    const created = await request(app)
      .post('/api/users')
      .send({ name: 'Ada Lovelace', email: 'ada@example.com' });
    const id = created.body.data.id;

    await request(app).get(`/api/users/${id}`);

    const scrape = await request(app).get('/metrics');
    assertPrometheusMetric(
      scrape.text,
      'http_requests_total',
      { method: 'POST', route: '/api/users', status_code: '201', service: 'user-service' },
      1
    );
    assertPrometheusMetric(
      scrape.text,
      'http_requests_total',
      { method: 'GET', route: '/api/users/:id', status_code: '200', service: 'user-service' },
      1
    );
    assertPrometheusMetric(
      scrape.text,
      'http_request_duration_seconds_count',
      { method: 'GET', route: '/api/users/:id', status_code: '200', service: 'user-service' },
      1
    );
    assert.equal(scrape.text.includes(id), false);
  });

  it('labels unmatched routes as "unmatched" without exposing raw URLs and preserves 404 error contract', async () => {
    const secretPath = '/never-expose-this-raw-url-12345';
    const notFound = await request(app).get(secretPath);

    assert.equal(notFound.status, 404);
    assert.equal(notFound.body.error.code, 'ROUTE_NOT_FOUND');

    const scrape = await request(app).get('/metrics');
    assert.equal(scrape.text.includes(secretPath), false);
    assert.match(
      scrape.text,
      /http_requests_total\{method="GET",route="unmatched",status_code="404",service="user-service"\} 1/
    );
    assert.match(
      scrape.text,
      /http_errors_total\{method="GET",route="unmatched",status_code="404",service="user-service"\} 1/
    );
  });

  it('excludes /metrics and /health from HTTP request metrics', async () => {
    await request(app).get('/health');
    await request(app).get('/metrics');
    await request(app).get('/metrics');

    const scrape = await request(app).get('/metrics');
    assert.equal(scrape.text.includes('route="/metrics"'), false);
    assert.equal(scrape.text.includes('route="/health"'), false);
  });

  it('tracks in-flight requests accurately and returns to zero after completion and errors', async () => {
    let observedInFlightDuringRequest = null;
    let markEntered;
    const enteredHandler = new Promise((resolve) => {
      markEntered = resolve;
    });
    let releaseHandler;
    const gate = new Promise((resolve) => {
      releaseHandler = resolve;
    });

    const slowModel = createInMemoryUserModel();
    const originalFindById = slowModel.findById.bind(slowModel);
    slowModel.findById = async (id) => {
      observedInFlightDuringRequest = await metrics.register.getSingleMetricAsString(
        'http_in_flight_requests'
      );
      markEntered();
      await gate;
      return originalFindById(id);
    };

    const timedApp = createApp({
      UserModel: slowModel,
      checkDb: () => 'connected',
      logger: silentLogger,
      metrics,
    });

    const pendingReq = new Promise((resolve, reject) => {
      request(timedApp)
        .get('/api/users/000000000000000000000001')
        .end((err, res) => (err ? reject(err) : resolve(res)));
    });
    await enteredHandler;
    assertPrometheusMetric(
      observedInFlightDuringRequest,
      'http_in_flight_requests',
      { service: 'user-service' },
      1
    );

    releaseHandler();
    const res = await pendingReq;
    assert.equal(res.status, 404);

    // Also trigger malformed JSON error
    const badJson = await request(timedApp)
      .post('/api/users')
      .set('Content-Type', 'application/json')
      .send('{"name":');
    assert.equal(badJson.status, 400);
    assert.equal(badJson.body.error.code, 'INVALID_JSON');

    const scrape = await request(timedApp).get('/metrics');
    assert.match(scrape.text, /http_in_flight_requests\{service="user-service"\} 0/);
    assert.match(
      scrape.text,
      /http_errors_total\{method="POST",route="unmatched",status_code="400",service="user-service"\} 1/
    );
  });

  it('synchronizes db_connection_state across Mongoose connection transitions', async () => {
    const fakeConnection = new EventEmitter();
    fakeConnection.readyState = 0;

    const unbind = bindDbMetrics(metrics, fakeConnection);
    try {
      const getStateValue = async () => {
        const text = await metrics.register.getSingleMetricAsString('db_connection_state');
        const match = text.match(/db_connection_state\{service="user-service"\} (\d+)/);
        return Number(match?.[1]);
      };

      assert.equal(await getStateValue(), 0);

      fakeConnection.readyState = 2;
      fakeConnection.emit('connecting');
      assert.equal(await getStateValue(), 2);

      fakeConnection.readyState = 1;
      fakeConnection.emit('connected');
      assert.equal(await getStateValue(), 1);

      fakeConnection.readyState = 3;
      fakeConnection.emit('disconnecting');
      assert.equal(await getStateValue(), 3);

      fakeConnection.readyState = 0;
      fakeConnection.emit('disconnected');
      assert.equal(await getStateValue(), 0);
    } finally {
      unbind();
    }
  });

  it('increments user_operations_total for create, update, and delete outcomes', async () => {
    const created = await request(app)
      .post('/api/users')
      .send({ name: 'Grace Hopper', email: 'grace@example.com' });
    const id = created.body.data.id;

    // Duplicate email -> duplicate outcome
    const dup = await request(app)
      .post('/api/users')
      .send({ name: 'Grace Two', email: 'grace@example.com' });
    assert.equal(dup.status, 409);

    // Update success + not_found
    await request(app).patch(`/api/users/${id}`).send({ name: 'Grace M. Hopper' });
    await request(app).patch('/api/users/000000000000000000000099').send({ name: 'Missing' });

    // Delete success + not_found
    await request(app).delete(`/api/users/${id}`);
    await request(app).delete(`/api/users/${id}`);

    const scrape = await request(app).get('/metrics');
    assert.match(
      scrape.text,
      /user_operations_total\{operation="create",outcome="success",service="user-service"\} 1/
    );
    assert.match(
      scrape.text,
      /user_operations_total\{operation="create",outcome="duplicate",service="user-service"\} 1/
    );
    assert.match(
      scrape.text,
      /user_operations_total\{operation="update",outcome="success",service="user-service"\} 1/
    );
    assert.match(
      scrape.text,
      /user_operations_total\{operation="update",outcome="not_found",service="user-service"\} 1/
    );
    assert.match(
      scrape.text,
      /user_operations_total\{operation="delete",outcome="success",service="user-service"\} 1/
    );
    assert.match(
      scrape.text,
      /user_operations_total\{operation="delete",outcome="not_found",service="user-service"\} 1/
    );
  });
});
