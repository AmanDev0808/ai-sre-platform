import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createProductClient } from '../src/clients/productClient.js';

/**
 * Starts a local HTTP server for testing real fetch/timeout/JSON error paths.
 */
async function withMockServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('Product Service HTTP client', () => {
  const productId = '65f1a2b3c4d5e6f7a8b9c0d2';

  it('fetches a valid product and forwards X-Request-Id', async () => {
    let seenRequestId;
    await withMockServer(
      (req, res) => {
        seenRequestId = req.headers['x-request-id'];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              id: productId,
              sku: 'SKU-MON-1',
              name: 'Monitor',
              price: 299.99,
              stock: 8,
              isActive: true,
            },
          })
        );
      },
      async (baseUrl) => {
        const client = createProductClient({ baseUrl, timeoutMs: 1000 });
        const product = await client.getProduct(productId, { requestId: 'trace-abc' });
        assert.equal(seenRequestId, 'trace-abc');
        assert.equal(product.sku, 'SKU-MON-1');
        assert.equal(product.price, 299.99);
      }
    );
  });

  it('adjusts stock via PATCH /api/products/:id/stock', async () => {
    let seenBody;
    await withMockServer(
      (req, res) => {
        let raw = '';
        req.on('data', (chunk) => {
          raw += chunk;
        });
        req.on('end', () => {
          seenBody = JSON.parse(raw);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: {
                id: productId,
                sku: 'SKU-MON-1',
                name: 'Monitor',
                price: 299.99,
                stock: 6,
                isActive: true,
              },
            })
          );
        });
      },
      async (baseUrl) => {
        const client = createProductClient({ baseUrl, timeoutMs: 1000 });
        const updated = await client.adjustStock(productId, {
          operation: 'decrement',
          quantity: 2,
          requestId: 'trace-stock',
        });
        assert.deepEqual(seenBody, { operation: 'decrement', quantity: 2 });
        assert.equal(updated.stock, 6);
      }
    );
  });

  it('maps 404 and 409 upstream responses to AppError', async () => {
    await withMockServer(
      (req, res) => {
        if (req.method === 'GET') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'PRODUCT_NOT_FOUND', message: 'Missing' } }));
          return;
        }
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ error: { code: 'INSUFFICIENT_STOCK', message: 'Not enough stock' } })
        );
      },
      async (baseUrl) => {
        const client = createProductClient({ baseUrl, timeoutMs: 1000 });
        await assert.rejects(
          () => client.getProduct(productId),
          (err) => err.statusCode === 404 && err.code === 'PRODUCT_NOT_FOUND'
        );
        await assert.rejects(
          () => client.adjustStock(productId, { operation: 'decrement', quantity: 5 }),
          (err) => err.statusCode === 409 && err.code === 'INSUFFICIENT_STOCK'
        );
      }
    );
  });

  it('returns 502 UPSTREAM_INVALID_RESPONSE on malformed JSON or invalid schema', async () => {
    await withMockServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html>bad gateway</html>');
      },
      async (baseUrl) => {
        const client = createProductClient({ baseUrl, timeoutMs: 1000 });
        await assert.rejects(
          () => client.getProduct(productId),
          (err) => err.statusCode === 502 && err.code === 'UPSTREAM_INVALID_RESPONSE'
        );
      }
    );

    await withMockServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { id: productId } }));
      },
      async (baseUrl) => {
        const client = createProductClient({ baseUrl, timeoutMs: 1000 });
        await assert.rejects(
          () => client.getProduct(productId),
          (err) => err.statusCode === 502 && err.code === 'UPSTREAM_INVALID_RESPONSE'
        );
      }
    );
  });

  it('returns 504 UPSTREAM_TIMEOUT when Product Service exceeds timeoutMs', async () => {
    await withMockServer(
      (_req, res) => {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{}');
          }
        }, 400);
      },
      async (baseUrl) => {
        const client = createProductClient({ baseUrl, timeoutMs: 100 });
        await assert.rejects(
          () => client.getProduct(productId),
          (err) => err.statusCode === 504 && err.code === 'UPSTREAM_TIMEOUT'
        );
      }
    );
  });

  it('returns 502 UPSTREAM_UNAVAILABLE on connection refused', async () => {
    const client = createProductClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 500 });
    await assert.rejects(
      () => client.getProduct(productId),
      (err) => err.statusCode === 502 && err.code === 'UPSTREAM_UNAVAILABLE'
    );
  });
});
