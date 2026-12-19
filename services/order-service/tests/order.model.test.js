import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadEnv } from '../src/config/env.js';
import { Order } from '../src/models/order.model.js';

describe('Order Service environment configuration', () => {
  it('loads default port 5003, orders_db URI, and product service config', () => {
    const env = loadEnv({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });
    assert.equal(env.PORT, 5003);
    assert.equal(env.MONGODB_URI, 'mongodb://localhost:27017/orders_db');
    assert.equal(env.PRODUCT_SERVICE_URL, 'http://localhost:3002');
    assert.equal(env.PRODUCT_SERVICE_TIMEOUT_MS, 3000);
  });

  it('strips trailing slash from PRODUCT_SERVICE_URL and validates URL/PORT', () => {
    const env = loadEnv({
      PRODUCT_SERVICE_URL: 'http://product-service:3002/',
      PRODUCT_SERVICE_TIMEOUT_MS: '1500',
    });
    assert.equal(env.PRODUCT_SERVICE_URL, 'http://product-service:3002');
    assert.equal(env.PRODUCT_SERVICE_TIMEOUT_MS, 1500);

    assert.throws(() => loadEnv({ PORT: '99999' }), /Invalid environment configuration/);
    assert.throws(
      () => loadEnv({ PRODUCT_SERVICE_URL: 'not-a-url' }),
      /Invalid environment configuration/
    );
  });
});

describe('Order Mongoose model schema', () => {
  const validUserId = '65f1a2b3c4d5e6f7a8b9c0d1';
  const validProductId = '65f1a2b3c4d5e6f7a8b9c0d2';

  it('validates a complete order and strips internal fields in toJSON', () => {
    const order = new Order({
      userId: validUserId,
      idempotencyKey: 'req-1234',
      payloadHash: 'abc123',
      items: [
        {
          productId: validProductId,
          sku: 'SKU-KB-01',
          name: 'Mechanical Keyboard',
          unitPrice: 99.5,
          quantity: 2,
          lineTotal: 199,
        },
      ],
      totalAmount: 199,
    });

    const err = order.validateSync();
    assert.equal(err, undefined);
    assert.equal(order.status, 'pending');

    const json = order.toJSON();
    assert.ok(json.id);
    assert.equal(json._id, undefined);
    assert.equal(json.__v, undefined);
    assert.equal(json.payloadHash, undefined);
  });

  it('rejects empty items, malformed userId, and non-integer quantity', () => {
    const order = new Order({
      userId: 'bad-id',
      idempotencyKey: 'req-1',
      payloadHash: 'hash',
      items: [],
      totalAmount: -10,
    });

    const err = order.validateSync();
    assert.ok(err);
    assert.ok(err.errors.userId);
    assert.ok(err.errors.items);
    assert.ok(err.errors.totalAmount);

    const badQtyOrder = new Order({
      userId: validUserId,
      idempotencyKey: 'req-2',
      payloadHash: 'hash',
      items: [
        {
          productId: validProductId,
          sku: 'SKU-1',
          name: 'Item',
          unitPrice: 10,
          quantity: 1.5,
          lineTotal: 15,
        },
      ],
      totalAmount: 15,
    });
    const qtyErr = badQtyOrder.validateSync();
    assert.ok(qtyErr);
    assert.ok(qtyErr.errors['items.0.quantity']);
  });
});
