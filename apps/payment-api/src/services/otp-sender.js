/**
 * Sends checkout login codes through the first channel that works.
 *
 * Channels, in the default order:
 *   whatsapp_cloud  WhatsApp Business Platform (Meta's official Cloud API), approved
 *                   authentication template with a copy-code button.
 *   sms_msg91       MSG91 SendOTP v5 (SMS, DLT-registered template).
 *   whatsapp_berry  The QR-linked WhatsApp session (BerryProtocol). Unofficial: WhatsApp can
 *                   ban a number used this way, so it is only used when no official channel
 *                   is configured, or when OTP_CHANNELS lists it explicitly.
 *
 * OTP_CHANNELS (comma separated) picks and orders channels; unconfigured ones are skipped.
 * Results never carry the code or any secret.
 */

const REQUEST_TIMEOUT_MS = 10_000;
const OTP_EXPIRY_MINUTES = 5;
const DEFAULT_CLOUD_API_VERSION = 'v27.0';
const OFFICIAL_ORDER = ['whatsapp_cloud', 'sms_msg91'];

const CHANNELS = {
  whatsapp_cloud: {
    label: 'WhatsApp (official Cloud API)',
    official: true,
    configured: (env) => Boolean(env.WHATSAPP_CLOUD_PHONE_NUMBER_ID && env.WHATSAPP_CLOUD_ACCESS_TOKEN && env.WHATSAPP_CLOUD_OTP_TEMPLATE),
    send: sendViaWhatsAppCloud
  },
  sms_msg91: {
    label: 'SMS (MSG91)',
    official: true,
    configured: (env) => Boolean(env.MSG91_AUTHKEY && env.MSG91_OTP_TEMPLATE_ID),
    send: sendViaMsg91
  },
  whatsapp_berry: {
    label: 'WhatsApp (QR-linked, unofficial)',
    official: false,
    configured: () => true,
    send: sendViaBerry
  }
};

/** The channels to try, in order, for this environment. */
export function otpChannelsFromEnv(env = process.env) {
  const listed = String(env.OTP_CHANNELS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (listed.length > 0) {
    return [...new Set(listed)].filter(id => CHANNELS[id] && CHANNELS[id].configured(env));
  }
  const official = OFFICIAL_ORDER.filter(id => CHANNELS[id].configured(env));
  return official.length > 0 ? official : ['whatsapp_berry'];
}

/** International number without "+": a 10-digit Indian mobile gets the country code. */
function internationalNumber(mobile, env) {
  const digits = String(mobile || '').replace(/\D/g, '');
  const countryCode = String(env.OTP_COUNTRY_CODE || '91').replace(/\D/g, '');
  return digits.length === 10 ? `${countryCode}${digits}` : digits;
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

async function sendViaWhatsAppCloud({ mobile, code, env, fetch }) {
  const version = env.WHATSAPP_CLOUD_API_VERSION || DEFAULT_CLOUD_API_VERSION;
  const url = `https://graph.facebook.com/${encodeURIComponent(version)}/${encodeURIComponent(env.WHATSAPP_CLOUD_PHONE_NUMBER_ID)}/messages`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.WHATSAPP_CLOUD_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: internationalNumber(mobile, env),
      type: 'template',
      template: {
        name: env.WHATSAPP_CLOUD_OTP_TEMPLATE,
        language: { code: env.WHATSAPP_CLOUD_TEMPLATE_LANGUAGE || 'en' },
        // Meta requires the code twice: in the body text and in the copy-code button.
        components: [
          { type: 'body', parameters: [{ type: 'text', text: code }] },
          { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] }
        ]
      }
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  const data = await readJson(response);
  const messageId = data?.messages?.[0]?.id;
  if (response.ok && messageId) return { ok: true, id: messageId };
  return { ok: false, error: `HTTP ${response.status}${data?.error?.code ? ` code ${data.error.code}` : ''}` };
}

async function sendViaMsg91({ mobile, code, env, fetch }) {
  const url = new URL('https://control.msg91.com/api/v5/otp');
  url.searchParams.set('template_id', env.MSG91_OTP_TEMPLATE_ID);
  url.searchParams.set('mobile', internationalNumber(mobile, env));
  url.searchParams.set('otp', code);
  url.searchParams.set('otp_expiry', String(OTP_EXPIRY_MINUTES));
  url.searchParams.set('realTimeResponse', '1');
  const response = await fetch(url.toString(), {
    method: 'POST',
    headers: { authkey: env.MSG91_AUTHKEY, 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  const data = await readJson(response);
  // MSG91 answers 200 for some failures too: only type "success" means it was accepted.
  if (response.ok && data?.type === 'success') return { ok: true, id: data.request_id || null };
  return { ok: false, error: `HTTP ${response.status}${data?.type ? ` ${data.type}` : ''}` };
}

async function sendViaBerry({ mobile, code, name, berryService }) {
  if (!berryService) return { ok: false, error: 'WhatsApp session not loaded' };
  const result = await berryService.sendOtp(mobile, code, name) || {};
  return { ok: result.delivered === true, simulated: result.simulated === true, error: result.delivered ? undefined : 'not delivered' };
}

export function createOtpSender({ env = process.env, fetch = globalThis.fetch, berryService = null } = {}) {
  const channelIds = () => otpChannelsFromEnv(env).filter(id => id !== 'whatsapp_berry' || berryService);

  return {
    describe() {
      return { channels: channelIds().map(id => ({ id, label: CHANNELS[id].label, official: CHANNELS[id].official })) };
    },

    /** Tries each channel in order until one accepts the code. */
    async sendOtp(mobile, code, name = '') {
      const attempts = [];
      let simulated = false;
      for (const id of channelIds()) {
        let outcome;
        try {
          outcome = await CHANNELS[id].send({ mobile, code, name, env, fetch, berryService });
        } catch (err) {
          outcome = { ok: false, error: err?.name === 'TimeoutError' ? 'timed out' : String(err?.message || err).slice(0, 120) };
        }
        simulated = simulated || outcome.simulated === true;
        attempts.push({ channel: id, ok: outcome.ok, ...(outcome.ok ? {} : { error: outcome.error }) });
        if (outcome.ok) {
          return { success: true, delivered: true, channel: id, simulated, attempts };
        }
        console.warn(`[OtpSender] ${CHANNELS[id].label} did not take the code: ${outcome.error}`);
      }
      return { success: false, delivered: false, channel: null, simulated, attempts };
    }
  };
}
