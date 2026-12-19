import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/config/logger.js';
import { loadEnv } from '../src/config/env.js';

/**
 * Lightweight in-memory UserModel double matching the Mongoose model methods
 * used by user.routes.js so HTTP, validation, and error paths run deterministically
 * without requiring a live MongoDB process.
 */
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
          dupErr.keyPattern = { email: 1 };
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

    async countDocuments() {
      return store.size;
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
        updatedAt: new Date().toISOString(),
      };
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

describe('Environment configuration', () => {
  it('loads valid defaults when overrides are valid', () => {
    const env = loadEnv({ PORT: '4001', NODE_ENV: 'test', LOG_LEVEL: 'silent' });
    assert.equal(env.PORT, 4001);
    assert.equal(env.NODE_ENV, 'test');
  });

  it('throws on invalid PORT', () => {
    assert.throws(() => loadEnv({ PORT: '99999' }), /Invalid environment configuration/);
  });
});

describe('User Service HTTP API', () => {
  const silentLogger = createLogger({ enabled: false });
  let dbStatus;
  let app;

  beforeEach(() => {
    dbStatus = 'connected';
    app = createApp({
      UserModel: createInMemoryUserModel(),
      checkDb: () => dbStatus,
      logger: silentLogger,
    });
  });

  describe('GET /health', () => {
    it('returns 200 when database is connected', async () => {
      const res = await request(app).get('/health');
      assert.equal(res.status, 200);
      assert.equal(res.body.status, 'ok');
      assert.equal(res.body.service, 'user-service');
      assert.equal(res.body.db, 'connected');
      assert.ok(res.headers['x-request-id']);
    });

    it('returns 503 when database is disconnected', async () => {
      dbStatus = 'disconnected';
      const res = await request(app).get('/health');
      assert.equal(res.status, 503);
      assert.equal(res.body.status, 'degraded');
      assert.equal(res.body.db, 'disconnected');
    });
  });

  describe('POST /api/users', () => {
    it('creates a user and normalizes email', async () => {
      const res = await request(app)
        .post('/api/users')
        .send({ name: 'Ada Lovelace', email: 'ADA@Example.com' });

      assert.equal(res.status, 201);
      assert.equal(res.body.data.name, 'Ada Lovelace');
      assert.equal(res.body.data.email, 'ada@example.com');
      assert.equal(res.body.data.role, 'customer');
      assert.equal(res.body.data.isActive, true);
      assert.match(res.body.data.id, /^[a-f\d]{24}$/);
    });

    it('rejects invalid payload with 400 VALIDATION_ERROR', async () => {
      const res = await request(app)
        .post('/api/users')
        .send({ name: 'A', email: 'not-an-email' });

      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
      assert.equal(res.body.error.details.length, 2);
    });

    it('returns 409 DUPLICATE_RESOURCE for duplicate email', async () => {
      await request(app)
        .post('/api/users')
        .send({ name: 'Ada', email: 'ada@example.com' });

      const dup = await request(app)
        .post('/api/users')
        .send({ name: 'Ada Two', email: 'ada@example.com' });

      assert.equal(dup.status, 409);
      assert.equal(dup.body.error.code, 'DUPLICATE_RESOURCE');
    });
  });

  describe('GET /api/users and GET /api/users/:id', () => {
    it('lists users with pagination metadata', async () => {
      await request(app).post('/api/users').send({ name: 'User One', email: 'one@example.com' });
      await request(app).post('/api/users').send({ name: 'User Two', email: 'two@example.com' });

      const res = await request(app).get('/api/users?page=1&limit=1');
      assert.equal(res.status, 200);
      assert.equal(res.body.data.length, 1);
      assert.deepEqual(res.body.pagination, {
        page: 1,
        limit: 1,
        total: 2,
        totalPages: 2,
      });
    });

    it('fetches a user by ID, handles 404, and rejects malformed IDs', async () => {
      const created = await request(app)
        .post('/api/users')
        .send({ name: 'Grace Hopper', email: 'grace@example.com' });

      const found = await request(app).get(`/api/users/${created.body.data.id}`);
      assert.equal(found.status, 200);
      assert.equal(found.body.data.email, 'grace@example.com');

      const missing = await request(app).get('/api/users/000000000000000000000099');
      assert.equal(missing.status, 404);
      assert.equal(missing.body.error.code, 'USER_NOT_FOUND');

      const invalid = await request(app).get('/api/users/bad-id');
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.error.code, 'VALIDATION_ERROR');
    });
  });

  describe('PATCH /api/users/:id and DELETE /api/users/:id', () => {
    it('updates allowed user fields', async () => {
      const created = await request(app)
        .post('/api/users')
        .send({ name: 'Alan Turing', email: 'alan@example.com' });

      const updated = await request(app)
        .patch(`/api/users/${created.body.data.id}`)
        .send({ name: 'Alan M. Turing', role: 'admin', isActive: false });

      assert.equal(updated.status, 200);
      assert.equal(updated.body.data.name, 'Alan M. Turing');
      assert.equal(updated.body.data.role, 'admin');
      assert.equal(updated.body.data.isActive, false);
    });

    it('rejects empty PATCH body with 400', async () => {
      const res = await request(app).patch('/api/users/000000000000000000000001').send({});
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    });

    it('deletes an existing user and returns 404 afterwards', async () => {
      const created = await request(app)
        .post('/api/users')
        .send({ name: 'Linus Torvalds', email: 'linus@example.com' });

      const del = await request(app).delete(`/api/users/${created.body.data.id}`);
      assert.equal(del.status, 200);
      assert.equal(del.body.data.deleted, true);

      const afterDelete = await request(app).get(`/api/users/${created.body.data.id}`);
      assert.equal(afterDelete.status, 404);
    });
  });

  describe('Global error handling', () => {
    it('returns 404 for unknown routes', async () => {
      const res = await request(app).get('/unknown-route');
      assert.equal(res.status, 404);
      assert.equal(res.body.error.code, 'ROUTE_NOT_FOUND');
    });

    it('returns 400 for malformed JSON bodies', async () => {
      const res = await request(app)
        .post('/api/users')
        .set('Content-Type', 'application/json')
        .send('{"name": ');

      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, 'INVALID_JSON');
    });
  });
});
