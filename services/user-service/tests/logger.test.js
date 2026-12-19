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

function createInMemoryUserModel({ failFindByIdWith = null } = {}) {
  const store = new Map();
  let counter = 1;
  const nextObjectId = () => (counter++).toString(16).padStart(24, '0');

  return {
    async create(payload) {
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
    async findById(id) {
      if (failFindByIdWith) throw failFindByIdWith;
      return store.get(id) ?? null;
    },
  };
}

describe('User Service structured logging', () => {
  it('includes service, environment, ISO timestamp, and string level on every log entry', () => {
    const { entries, stream } = createMemoryLogCollector();
    const logger = createLogger({ level: 'info', environment: 'staging', destination: stream });

    logger.info({ action: 'startup' }, 'Service initialized');

    assert.equal(entries.length, 1);
    assert.equal(entries[0].service, 'user-service');
    assert.equal(entries[0].environment, 'staging');
    assert.equal(entries[0].level, 'info');
    assert.match(entries[0].time, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(entries[0].msg, 'Service initialized');
  });

  it('logs normalized route templates and requestId without raw URLs or sensitive payloads', async () => {
    const { entries, stream } = createMemoryLogCollector();
    const logger = createLogger({ level: 'info', environment: 'test', destination: stream });
    const app = createApp({
      UserModel: createInMemoryUserModel(),
      checkDb: () => 'connected',
      logger,
      metrics: createMetrics({ collectDefault: false }),
    });

    const created = await request(app)
      .post('/api/users')
      .set('Authorization', 'Bearer super-secret-jwt')
      .set('X-Request-Id', 'req-user-log-1')
      .send({ name: 'Ada Lovelace', email: 'ada-secret@example.com' });

    assert.equal(created.status, 201);
    assert.equal(created.headers['x-request-id'], 'req-user-log-1');

    const userId = created.body.data.id;
    await request(app)
      .get(`/api/users/${userId}?token=secret-query-token`)
      .set('X-Request-Id', 'req-user-log-2');

    const completionLogs = entries.filter((e) => e.msg === 'HTTP request completed');
    assert.equal(completionLogs.length, 2);

    assert.equal(completionLogs[0].requestId, 'req-user-log-1');
    assert.equal(completionLogs[0].method, 'POST');
    assert.equal(completionLogs[0].route, '/api/users');
    assert.equal(completionLogs[0].statusCode, 201);
    assert.equal(typeof completionLogs[0].durationMs, 'number');

    assert.equal(completionLogs[1].requestId, 'req-user-log-2');
    assert.equal(completionLogs[1].route, '/api/users/:id');

    const serialized = JSON.stringify(entries);
    assert.equal(serialized.includes('super-secret-jwt'), false);
    assert.equal(serialized.includes('secret-query-token'), false);
    assert.equal(serialized.includes('ada-secret@example.com'), false);
    assert.equal(serialized.includes(userId), false);
  });

  it('redacts sensitive fields if passed directly to logger', () => {
    const { entries, stream } = createMemoryLogCollector();
    const logger = createLogger({ level: 'info', environment: 'test', destination: stream });

    logger.info(
      {
        req: { headers: { authorization: 'Bearer abc' }, body: { secret: '123' } },
        password: 'pw',
        passwordHash: 'hash',
        token: 'tok',
        idempotencyKey: 'idem-secret',
      },
      'Redaction check'
    );

    const log = entries[0];
    assert.equal(log.req.headers.authorization, '[REDACTED]');
    assert.equal(log.req.body, '[REDACTED]');
    assert.equal(log.password, '[REDACTED]');
    assert.equal(log.passwordHash, '[REDACTED]');
    assert.equal(log.token, '[REDACTED]');
    assert.equal(log.idempotencyKey, '[REDACTED]');
  });

  it('logs structured error context without leaking stack traces in HTTP responses', async () => {
    const { entries, stream } = createMemoryLogCollector();
    const logger = createLogger({ level: 'info', environment: 'test', destination: stream });
    const app = createApp({
      UserModel: createInMemoryUserModel({ failFindByIdWith: new Error('DB read timeout') }),
      checkDb: () => 'connected',
      logger,
      metrics: createMetrics({ collectDefault: false }),
    });

    const missingRoute = await request(app).get('/unknown-secret-path');
    assert.equal(missingRoute.status, 404);
    assert.equal(missingRoute.body.error.code, 'ROUTE_NOT_FOUND');
    assert.equal(missingRoute.body.error.stack, undefined);

    const serverErr = await request(app)
      .get('/api/users/000000000000000000000001')
      .set('X-Request-Id', 'req-err-500');
    assert.equal(serverErr.status, 500);
    assert.equal(serverErr.body.error.code, 'INTERNAL_SERVER_ERROR');
    assert.equal(serverErr.body.error.stack, undefined);

    const warnLog = entries.find((e) => e.level === 'warn');
    assert.equal(warnLog.code, 'ROUTE_NOT_FOUND');
    assert.equal(warnLog.statusCode, 404);
    assert.equal(warnLog.route, 'unmatched');
    assert.equal(warnLog.errorName, 'AppError');
    assert.equal(warnLog.err, undefined);

    const errLog = entries.find((e) => e.level === 'error');
    assert.equal(errLog.requestId, 'req-err-500');
    assert.equal(errLog.code, 'INTERNAL_SERVER_ERROR');
    assert.equal(errLog.statusCode, 500);
    assert.equal(errLog.route, '/api/users/:id');
    assert.equal(errLog.errorName, 'Error');
    assert.match(errLog.err.stack, /DB read timeout/);
  });

  it('logs Mongoose lifecycle events with accurate connection state on error', () => {
    const { entries, stream } = createMemoryLogCollector();
    const logger = createLogger({ level: 'info', environment: 'test', destination: stream });
    const fakeConnection = new EventEmitter();
    fakeConnection.readyState = 1;

    const unbind = bindDbLogging(logger, fakeConnection);
    try {
      fakeConnection.emit('connecting');
      fakeConnection.emit('connected');
      fakeConnection.emit('error', new Error('Transient socket warning'));
      fakeConnection.emit('reconnected');
      fakeConnection.emit('disconnecting');
      fakeConnection.emit('disconnected');
      fakeConnection.emit('close');

      assert.equal(entries.find((e) => e.msg === 'Connecting to MongoDB').dbState, 2);
      assert.equal(entries.find((e) => e.msg === 'Connected to MongoDB').dbState, 1);

      const errEvent = entries.find((e) => e.msg === 'MongoDB connection error');
      assert.equal(errEvent.level, 'error');
      assert.equal(errEvent.dbState, 1);
      assert.equal(errEvent.dbStatus, 'connected');

      assert.equal(entries.find((e) => e.msg === 'Reconnected to MongoDB').level, 'info');
      assert.equal(entries.find((e) => e.msg === 'Disconnecting from MongoDB').dbState, 3);
      assert.equal(entries.find((e) => e.msg === 'MongoDB disconnected').level, 'warn');
      assert.equal(entries.find((e) => e.msg === 'MongoDB connection closed').level, 'info');
    } finally {
      unbind();
    }
  });
});
