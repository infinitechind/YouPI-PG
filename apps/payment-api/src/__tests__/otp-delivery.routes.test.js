import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = process.env.NODE_ENV || 'test';

import { createPaymentApp } from '../index.js';
import { Database } from '@youpi/db';
import { authFetch } from '../../../../scripts/test-support.js';
import { createOfflineWhatsApp } from './fixtures/offline-whatsapp.js';

/** A stand-in OTP sender that answers with a fixed result and records numbers only. */
function scriptedSender(result) {
  const sent = [];
  return {
    sent,
    describe: () => ({ channels: [{ id: 'sms_msg91', label: 'SMS (MSG91)', official: true }] }),
    codes: [],
    async sendOtp(mobile, code) {
      sent.push(mobile);
      this.codes.push(code);
      return typeof result === 'function' ? result(sent.length) : result;
    }
  };
}

async function startApp(t, otpSender) {
  const app = createPaymentApp(new Database({ inMemory: true }), { otpCooldownMs: 0, whatsappBerryService: createOfflineWhatsApp(), otpSender });
  const server = await new Promise(resolve => { const s = app.rawServer.listen(0, () => resolve(s)); });
  t.after(() => { app.destroy(); server.close(); });
  return `http://localhost:${server.address().port}`;
}

function sendOtp(base, mobileNumber) {
  return authFetch(`${base}/api/v1/customer/send-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mobileNumber, isNewUser: true, name: 'Asha Rao', email: `asha${mobileNumber}@example.test` })
  });
}

test('send-otp goes through the configured OTP sender and names the channel that delivered it', async (t) => {
  const sender = scriptedSender({ success: true, delivered: true, channel: 'sms_msg91', attempts: [{ channel: 'sms_msg91', ok: true }] });
  const base = await startApp(t, sender);

  const res = await sendOtp(base, '9123456780');
  const data = await res.json();

  assert.equal(res.status, 200);
  assert.deepEqual(sender.sent, ['9123456780']);
  assert.equal(data.channel, 'sms_msg91');
  assert.match(data.message, /SMS/);
});

test('send-otp says WhatsApp when the WhatsApp Cloud API delivered it', async (t) => {
  const base = await startApp(t, scriptedSender({ success: true, delivered: true, channel: 'whatsapp_cloud', attempts: [] }));
  const data = await (await sendOtp(base, '9123456781')).json();
  assert.match(data.message, /WhatsApp/);
});

test('send-otp answers 503 instead of claiming success when no channel delivered the code', async (t) => {
  // With the dev code shown on screen the flow can continue; production never shows it.
  const exposed = process.env.YOUPI_EXPOSE_DEV_OTP;
  process.env.YOUPI_EXPOSE_DEV_OTP = 'false';
  t.after(() => { process.env.YOUPI_EXPOSE_DEV_OTP = exposed; });
  const base = await startApp(t, scriptedSender({ success: false, delivered: false, channel: null, simulated: false, attempts: [{ channel: 'sms_msg91', ok: false, error: 'HTTP 401' }] }));

  const res = await sendOtp(base, '9123456782');
  const data = await res.json();

  assert.equal(res.status, 503);
  assert.match(data.error, /could not send/i);
  assert.equal(data.devOtp, undefined);
});

test('a simulated send (no real phone in tests or demos) still lets the flow continue', async (t) => {
  const base = await startApp(t, scriptedSender({ success: false, delivered: false, channel: null, simulated: true, attempts: [] }));
  const res = await sendOtp(base, '9123456783');
  assert.equal(res.status, 200);
});

test('admin can see which OTP channels are in use, without secrets', async (t) => {
  const base = await startApp(t, scriptedSender({ delivered: true }));
  const res = await authFetch(`${base}/api/v1/admin/otp-channels`);
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(data.channels.map(c => c.id), ['sms_msg91']);
});

test('a code that was never delivered cannot be used to log in, for new or existing customers', async (t) => {
  const exposed = process.env.YOUPI_EXPOSE_DEV_OTP;
  process.env.YOUPI_EXPOSE_DEV_OTP = 'false';
  t.after(() => { process.env.YOUPI_EXPOSE_DEV_OTP = exposed; });
  // First send delivers (the customer signs up), every later send fails.
  const sender = scriptedSender((n) => n === 1
    ? { success: true, delivered: true, channel: 'sms_msg91', attempts: [] }
    : { success: false, delivered: false, channel: null, simulated: false, attempts: [] });
  const base = await startApp(t, sender);
  const verify = (code) => authFetch(`${base}/api/v1/customer/verify-otp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mobileNumber: '9123456784', otp: code })
  });

  assert.equal((await sendOtp(base, '9123456784')).status, 200);
  assert.equal((await verify(sender.codes[0])).status, 200, 'the delivered code works');

  const failed = await authFetch(`${base}/api/v1/customer/send-otp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mobileNumber: '9123456784' })
  });
  assert.equal(failed.status, 503);
  assert.notEqual((await verify(sender.codes[1])).status, 200, 'an undelivered code must not log in');
});

/** Runs fn with these environment values, then puts the old ones back. */
async function withEnv(values, fn) {
  const before = Object.fromEntries(Object.keys(values).map(k => [k, process.env[k]]));
  Object.assign(process.env, values);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('local use: YOUPI_DEV_FIXED_OTP makes every code 123456 and sends nothing to a phone', async (t) => {
  const sender = scriptedSender({ success: true, delivered: true, channel: 'sms_msg91', attempts: [] });
  const base = await startApp(t, sender);

  await withEnv({ YOUPI_DEV_FIXED_OTP: '123456', YOUPI_EXPOSE_DEV_OTP: 'false' }, async () => {
    const res = await sendOtp(base, '9123456785');
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual(sender.sent, [], 'a fixed local code is never sent to a real number');
    assert.match(data.message, /123456/);

    const login = await authFetch(`${base}/api/v1/customer/verify-otp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mobileNumber: '9123456785', otp: '123456' })
    });
    assert.equal(login.status, 200);
  });
});

test('local use: the fixed code is ignored in production, and anything but six digits is ignored', async (t) => {
  const sender = scriptedSender({ success: true, delivered: true, channel: 'sms_msg91', attempts: [] });
  const base = await startApp(t, sender);

  for (const [env, mobile] of [
    [{ YOUPI_DEV_FIXED_OTP: '123456', NODE_ENV: 'production' }, '9123456786'],
    [{ YOUPI_DEV_FIXED_OTP: '123456', YOUPI_MODE: 'production' }, '9123456787'],
    [{ YOUPI_DEV_FIXED_OTP: '1234' }, '9123456788']
  ]) {
    await withEnv({ YOUPI_EXPOSE_DEV_OTP: 'false', ...env }, async () => {
      const res = await sendOtp(base, mobile);
      assert.equal(res.status, 200);
      assert.doesNotMatch((await res.json()).message, /123456|1234/);
    });
    assert.equal(sender.sent.at(-1), mobile, `the code goes out normally for ${JSON.stringify(env)}`);
    assert.notEqual(sender.codes.at(-1), '123456');
  }
});
