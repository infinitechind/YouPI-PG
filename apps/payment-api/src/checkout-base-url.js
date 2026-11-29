import fs from 'node:fs';

const DEFAULT_CHECKOUT_BASE_URL = 'http://localhost:7000';

/** Reads BASE_CHECKOUT_URL from a dotenv file, or null when absent or unreadable. */
export function readEnvFileCheckoutUrl(envFilePath) {
  try {
    if (!envFilePath || !fs.existsSync(envFilePath)) return null;
    const raw = fs.readFileSync(envFilePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('BASE_CHECKOUT_URL=')) continue;
      const value = trimmed.slice('BASE_CHECKOUT_URL='.length).trim().replace(/^["']|["']$/g, '');
      if (value) return value;
    }
  } catch (err) {
    console.warn(`Could not read ${envFilePath} for BASE_CHECKOUT_URL: ${err.message}`);
  }
  return null;
}

/**
 * Checkout base URL precedence: CHECKOUT_PUBLIC_URL > PUBLIC_APP_URL > VERCEL_URL >
 * BASE_CHECKOUT_URL from the process environment > BASE_CHECKOUT_URL from the .env file >
 * default. A real environment variable always wins over the file.
 */
export function resolveCheckoutBaseUrl(env = process.env, envFilePath = null) {
  return env.CHECKOUT_PUBLIC_URL
    || env.PUBLIC_APP_URL
    || (env.VERCEL_URL ? `https://${env.VERCEL_URL}` : null)
    || env.BASE_CHECKOUT_URL
    || readEnvFileCheckoutUrl(envFilePath)
    || DEFAULT_CHECKOUT_BASE_URL;
}
