import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { HttpServer, configuredOrigins } from '../server.js';

const ORIGIN_ENV_VARS = ['YOUPI_ALLOWED_ORIGINS', 'CHECKOUT_PUBLIC_URL', 'PUBLIC_APP_URL', 'BASE_CHECKOUT_URL', 'BASE_ADMIN_URL'];

describe('configuredOrigins', () => {
  test('trusts the gateway checkout and admin public origins without YOUPI_ALLOWED_ORIGINS', () => {
    const origins = configuredOrigins({
      CHECKOUT_PUBLIC_URL: 'http://localhost:7100/',
      BASE_CHECKOUT_URL: 'http://localhost:7000',
      BASE_ADMIN_URL: 'http://localhost:6001/admin'
    });
    assert.deepEqual([...origins].sort(), ['http://localhost:6001', 'http://localhost:7000', 'http://localhost:7100']);
  });

  test('merges YOUPI_ALLOWED_ORIGINS and ignores malformed values', () => {
    const origins = configuredOrigins({
      YOUPI_ALLOWED_ORIGINS: 'https://shop.example, not-a-url',
      BASE_ADMIN_URL: 'garbage'
    });
    assert.deepEqual([...origins], ['https://shop.example']);
  });
});

describe('HttpServer origin guard', () => {
  const saved = {};
  let server;
  let baseUrl;

  before(async () => {
    for (const name of ORIGIN_ENV_VARS) { saved[name] = process.env[name]; delete process.env[name]; }
    process.env.CHECKOUT_PUBLIC_URL = 'http://localhost:7100';
    process.env.BASE_ADMIN_URL = 'http://localhost:6001';
    const app = new HttpServer();
    app.get('/ping', (req, res) => HttpServer.json(res, 200, { ok: true }));
    server = app.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
    for (const name of ORIGIN_ENV_VARS) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
  });

  test('accepts the checkout portal own origin when YOUPI_ALLOWED_ORIGINS is unset', async () => {
    const res = await fetch(`${baseUrl}/ping`, { headers: { Origin: 'http://localhost:7100' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:7100');
  });

  test('accepts a CORS preflight from the admin origin', async () => {
    const res = await fetch(`${baseUrl}/ping`, { method: 'OPTIONS', headers: { Origin: 'http://localhost:6001' } });
    assert.equal(res.status, 204);
  });

  test('still rejects unknown origins', async () => {
    const res = await fetch(`${baseUrl}/ping`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(res.status, 403);
  });
});
