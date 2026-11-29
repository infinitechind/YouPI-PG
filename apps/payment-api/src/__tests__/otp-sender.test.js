import test from 'node:test';
import assert from 'node:assert/strict';

import { createOtpSender, otpChannelsFromEnv } from '../services/otp-sender.js';

const CLOUD_ENV = {
  WHATSAPP_CLOUD_PHONE_NUMBER_ID: '105954558954427',
  WHATSAPP_CLOUD_ACCESS_TOKEN: 'test-cloud-token',
  WHATSAPP_CLOUD_OTP_TEMPLATE: 'login_code'
};
const MSG91_ENV = { MSG91_AUTHKEY: 'test-msg91-key', MSG91_OTP_TEMPLATE_ID: 'tmpl-123' };

/** A fetch that records each call and answers from a queue of { status, body } replies. */
function fakeFetch(replies) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const reply = replies.shift() || { status: 500, body: {} };
    if (reply.throws) throw new Error(reply.throws);
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      json: async () => reply.body
    };
  };
  return { fetch, calls };
}

function fakeBerry(result = { success: true, delivered: true }) {
  const calls = [];
  return { calls, sendOtp: async (mobile) => { calls.push(mobile); return result; } };
}

test('channel order: official channels that are configured, in a fixed order', () => {
  assert.deepEqual(otpChannelsFromEnv({ ...MSG91_ENV, ...CLOUD_ENV }), ['whatsapp_cloud', 'sms_msg91']);
  assert.deepEqual(otpChannelsFromEnv(MSG91_ENV), ['sms_msg91']);
});

test('channel order: the QR-linked WhatsApp is used only when no official channel is configured', () => {
  assert.deepEqual(otpChannelsFromEnv({}), ['whatsapp_berry']);
  assert.ok(!otpChannelsFromEnv(CLOUD_ENV).includes('whatsapp_berry'));
});

test('channel order: OTP_CHANNELS picks and orders channels, ignoring unknown and unconfigured ones', () => {
  assert.deepEqual(otpChannelsFromEnv({ ...CLOUD_ENV, ...MSG91_ENV, OTP_CHANNELS: 'sms_msg91, whatsapp_cloud' }), ['sms_msg91', 'whatsapp_cloud']);
  assert.deepEqual(otpChannelsFromEnv({ ...MSG91_ENV, OTP_CHANNELS: 'whatsapp_cloud,carrier_pigeon,sms_msg91' }), ['sms_msg91']);
  assert.deepEqual(otpChannelsFromEnv({ ...MSG91_ENV, OTP_CHANNELS: 'sms_msg91,whatsapp_berry' }), ['sms_msg91', 'whatsapp_berry']);
});

test('WhatsApp Cloud API: sends the approved authentication template with the code in body and button', async () => {
  const { fetch, calls } = fakeFetch([{ status: 200, body: { messaging_product: 'whatsapp', messages: [{ id: 'wamid.ABC' }] } }]);
  const sender = createOtpSender({ env: CLOUD_ENV, fetch });

  const result = await sender.sendOtp('9123456789', '482913', 'Asha');

  assert.equal(result.delivered, true);
  assert.equal(result.channel, 'whatsapp_cloud');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://graph.facebook.com/v27.0/105954558954427/messages');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer test-cloud-token');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.messaging_product, 'whatsapp');
  assert.equal(body.to, '919123456789');
  assert.equal(body.type, 'template');
  assert.equal(body.template.name, 'login_code');
  assert.deepEqual(body.template.language, { code: 'en' });
  assert.deepEqual(body.template.components, [
    { type: 'body', parameters: [{ type: 'text', text: '482913' }] },
    { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: '482913' }] }
  ]);
});

test('MSG91: sends our code with the template, international number and 5-minute expiry', async () => {
  const { fetch, calls } = fakeFetch([{ status: 200, body: { type: 'success', request_id: 'r1' } }]);
  const sender = createOtpSender({ env: MSG91_ENV, fetch });

  const result = await sender.sendOtp('9123456789', '482913');

  assert.equal(result.delivered, true);
  assert.equal(result.channel, 'sms_msg91');
  const url = new URL(calls[0].url);
  assert.equal(url.origin + url.pathname, 'https://control.msg91.com/api/v5/otp');
  assert.equal(url.searchParams.get('template_id'), 'tmpl-123');
  assert.equal(url.searchParams.get('mobile'), '919123456789');
  assert.equal(url.searchParams.get('otp'), '482913');
  assert.equal(url.searchParams.get('otp_expiry'), '5');
  assert.equal(url.searchParams.get('authkey'), null, 'the authkey goes in a header, not the URL');
  assert.equal(calls[0].init.headers.authkey, 'test-msg91-key');
});

test('MSG91: a 200 reply with type "error" is a failure', async () => {
  const { fetch } = fakeFetch([{ status: 200, body: { type: 'error', message: 'Template ID is incorrect' } }]);
  const result = await createOtpSender({ env: MSG91_ENV, fetch }).sendOtp('9123456789', '482913');
  assert.equal(result.delivered, false);
  assert.equal(result.attempts[0].ok, false);
});

test('falls back to the next channel when WhatsApp fails, and reports each attempt without the code', async () => {
  const { fetch, calls } = fakeFetch([
    { status: 400, body: { error: { code: 131026, message: 'Message undeliverable' } } },
    { status: 200, body: { type: 'success', request_id: 'r2' } }
  ]);
  const sender = createOtpSender({ env: { ...CLOUD_ENV, ...MSG91_ENV }, fetch });

  const result = await sender.sendOtp('9123456789', '482913');

  assert.equal(calls.length, 2);
  assert.equal(result.delivered, true);
  assert.equal(result.channel, 'sms_msg91');
  assert.deepEqual(result.attempts.map(a => [a.channel, a.ok]), [['whatsapp_cloud', false], ['sms_msg91', true]]);
  assert.ok(!JSON.stringify(result).includes('482913'), 'the result must not carry the code');
  assert.ok(!JSON.stringify(result).includes('test-cloud-token'), 'the result must not carry secrets');
});

test('a network error or timeout on one channel moves on to the next', async () => {
  const { fetch } = fakeFetch([{ throws: 'The operation was aborted due to timeout' }, { status: 200, body: { type: 'success' } }]);
  const result = await createOtpSender({ env: { ...CLOUD_ENV, ...MSG91_ENV }, fetch }).sendOtp('9123456789', '482913');
  assert.equal(result.channel, 'sms_msg91');
});

test('every channel failing gives delivered false', async () => {
  const { fetch } = fakeFetch([{ status: 401, body: {} }, { status: 401, body: {} }]);
  const result = await createOtpSender({ env: { ...CLOUD_ENV, ...MSG91_ENV }, fetch }).sendOtp('9123456789', '482913');
  assert.equal(result.delivered, false);
  assert.equal(result.channel, null);
  assert.equal(result.attempts.length, 2);
});

test('the QR-linked WhatsApp channel passes through its own result, including simulated sends', async () => {
  const berry = fakeBerry({ success: true, delivered: false, simulated: true });
  const result = await createOtpSender({ env: {}, berryService: berry }).sendOtp('9123456789', '482913', 'Asha');
  assert.deepEqual(berry.calls, ['9123456789']);
  assert.equal(result.channel, null);
  assert.equal(result.simulated, true);
});

test('without any channel available nothing is sent', async () => {
  const result = await createOtpSender({ env: {}, berryService: null }).sendOtp('9123456789', '482913');
  assert.equal(result.delivered, false);
  assert.deepEqual(result.attempts, []);
});

test('describe() lists channels in use without secrets', () => {
  const info = createOtpSender({ env: { ...CLOUD_ENV, ...MSG91_ENV } }).describe();
  assert.deepEqual(info.channels.map(c => c.id), ['whatsapp_cloud', 'sms_msg91']);
  assert.equal(info.channels[0].official, true);
  assert.ok(!JSON.stringify(info).includes('test-'));
});
