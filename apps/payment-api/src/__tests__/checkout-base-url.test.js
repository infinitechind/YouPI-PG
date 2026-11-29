import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveCheckoutBaseUrl } from '../checkout-base-url.js';

describe('resolveCheckoutBaseUrl precedence', () => {
  let dir;
  let envFile;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'youpi-checkout-url-'));
    envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, 'FOO=bar\nBASE_CHECKOUT_URL="http://file.example:7000"\n');
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('process env BASE_CHECKOUT_URL wins over the .env file', () => {
    assert.equal(resolveCheckoutBaseUrl({ BASE_CHECKOUT_URL: 'http://localhost:7100' }, envFile), 'http://localhost:7100');
  });

  test('.env file BASE_CHECKOUT_URL is used when the env var is absent', () => {
    assert.equal(resolveCheckoutBaseUrl({}, envFile), 'http://file.example:7000');
  });

  test('CHECKOUT_PUBLIC_URL > PUBLIC_APP_URL > VERCEL_URL > BASE_CHECKOUT_URL', () => {
    const env = {
      CHECKOUT_PUBLIC_URL: 'https://pay.example',
      PUBLIC_APP_URL: 'https://app.example',
      VERCEL_URL: 'youpi.vercel.app',
      BASE_CHECKOUT_URL: 'http://localhost:7100'
    };
    assert.equal(resolveCheckoutBaseUrl(env, envFile), 'https://pay.example');
    assert.equal(resolveCheckoutBaseUrl({ ...env, CHECKOUT_PUBLIC_URL: '' }, envFile), 'https://app.example');
    assert.equal(resolveCheckoutBaseUrl({ VERCEL_URL: 'youpi.vercel.app', BASE_CHECKOUT_URL: 'http://localhost:7100' }, envFile), 'https://youpi.vercel.app');
  });

  test('falls back to the default without env or file', () => {
    assert.equal(resolveCheckoutBaseUrl({}, path.join(dir, 'missing.env')), 'http://localhost:7000');
  });
});
