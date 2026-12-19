import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadEnv } from '../src/config/env.js';
import { Product } from '../src/models/product.model.js';

describe('Product Service environment configuration', () => {
  it('loads default port 3002 and products_db URI', () => {
    const env = loadEnv({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });
    assert.equal(env.PORT, 3002);
    assert.equal(env.MONGODB_URI, 'mongodb://localhost:27017/products_db');
  });

  it('throws on invalid PORT', () => {
    assert.throws(() => loadEnv({ PORT: '70000' }), /Invalid environment configuration/);
  });
});

describe('Product Mongoose model schema', () => {
  it('validates a complete product and applies normalization and defaults', () => {
    const product = new Product({
      sku: '  sku-kb-01 ',
      name: 'Mechanical Keyboard',
      category: ' Peripherals ',
      price: 129.99,
    });

    const err = product.validateSync();
    assert.equal(err, undefined);
    assert.equal(product.sku, 'SKU-KB-01');
    assert.equal(product.category, 'peripherals');
    assert.equal(product.stock, 0);
    assert.equal(product.isActive, true);
    assert.equal(product.description, '');

    const json = product.toJSON();
    assert.ok(json.id);
    assert.equal(json._id, undefined);
    assert.equal(json.__v, undefined);
  });

  it('rejects negative price and non-integer stock', () => {
    const product = new Product({
      sku: 'SKU-ERR-01',
      name: 'Invalid Product',
      category: 'hardware',
      price: -10,
      stock: 2.5,
    });

    const err = product.validateSync();
    assert.ok(err);
    assert.ok(err.errors.price);
    assert.ok(err.errors.stock);
  });

  it('requires sku, name, category, and price', () => {
    const product = new Product({});
    const err = product.validateSync();
    assert.ok(err);
    assert.ok(err.errors.sku);
    assert.ok(err.errors.name);
    assert.ok(err.errors.category);
    assert.ok(err.errors.price);
  });
});
