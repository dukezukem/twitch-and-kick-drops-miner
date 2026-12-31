import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CONFIG_DIR = process.env.TWITCH_DROPS_CONFIG_DIR || path.join(os.homedir(), '.config', 'twitch-drops');
const AUTH_FILE = path.join(CONFIG_DIR, 'auth.json');

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function authFilePath() {
  return AUTH_FILE;
}

export function loadStoredAuth() {
  try {
    return JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
  } catch {
    return null;
  }
}

export function saveAuth(data) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(AUTH_FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
}

export function clearStoredAuth() {
  try {
    fs.unlinkSync(AUTH_FILE);
  } catch {
    // already gone
  }
}

/** Check a token and return its owner: {client_id, login, user_id, scopes, expires_in}. */
export async function validateToken(token) {
  const res = await fetch('https://id.twitch.tv/oauth2/validate', {
    headers: { Authorization: `OAuth ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.message || `Token check failed (HTTP ${res.status})`);
  return json;
}

async function tokenRequest(params) {
  const res = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(20_000),
  });
  const json = await res.json().catch(() => ({}));
  return { res, json };
}

/**
 * Device code login with your own Twitch app (public client).
 * Shows a link and a code, then polls until the user approves.
 */
export async function deviceLogin({ clientId, clientSecret = null, log = console.log, onPrompt = null }) {
  if (!clientId) {
    throw new Error(
      'No client ID. Create a Public app at https://dev.twitch.tv/console/apps and set TWITCH_CLIENT_ID.',
    );
  }
  const { res: deviceRes, json: device } = await tokenRequest({ client_id: clientId, scopes: '' });
  if (!deviceRes.ok || !device.device_code) {
    throw new Error(
      `Twitch refused the device login (${device.message || `HTTP ${deviceRes.status}`}). ` +
        'Check that TWITCH_CLIENT_ID is the Client ID of a Public app on dev.twitch.tv.',
    );
  }

  log(`Open this page: ${device.verification_uri}`);
  log(`And enter this code: ${device.user_code}`);
  log('Waiting for you to approve the login...');
  onPrompt?.({
    verificationUri: device.verification_uri,
    userCode: device.user_code,
    expiresIn: Number(device.expires_in) || 1800,
  });

  let interval = Math.max(Number(device.interval) || 5, 1) * 1000;
  const deadline = Date.now() + (Number(device.expires_in) || 1800) * 1000;

  while (Date.now() < deadline) {
    await sleep(interval);
    const params = {
      client_id: clientId,
      scopes: '',
      device_code: device.device_code,
      grant_type: DEVICE_GRANT,
    };
    if (clientSecret) params.client_secret = clientSecret;
    const { res, json } = await tokenRequest(params);
    if (res.ok && json.access_token) {
      return {
        accessToken: json.access_token,
        refreshToken: json.refresh_token ?? null,
        clientId,
        clientSecret: clientSecret ?? null,
        scopes: json.scope ?? [],
      };
    }
    const message = String(json.message || '');
    if (message === 'authorization_pending') continue;
    if (message === 'slow_down') {
      interval += 5000;
      continue;
    }
    if (message === 'expired_token') break;
    throw new Error(`Login failed: ${message || `HTTP ${res.status}`}`);
  }
  throw new Error('The login code expired. Run login again.');
}

/** Use a refresh token to get a new access token. */
export async function refreshAccessToken(stored) {
  if (!stored?.refreshToken || !stored?.clientId) return null;
  const params = {
    grant_type: 'refresh_token',
    refresh_token: stored.refreshToken,
    client_id: stored.clientId,
  };
  if (stored.clientSecret) params.client_secret = stored.clientSecret;
  const { res, json } = await tokenRequest(params);
  if (!res.ok || !json.access_token) return null;
  return {
    ...stored,
    accessToken: json.access_token,
    refreshToken: json.refresh_token ?? stored.refreshToken,
  };
}

/**
 * Log in with an existing Twitch access token and save it.
 * Returns {accessToken, clientId, userId, login}.
 */
export async function tokenLogin(token) {
  const clean = String(token ?? '').trim().replace(/^oauth:/i, '');
  if (!clean) throw new Error('No token given. Paste a Twitch access token.');
  if (/\s/.test(clean) || clean.length < 20) {
    throw new Error('That does not look like a Twitch access token. Copy the full token and try again.');
  }
  const info = await validateToken(clean);
  const saved = {
    accessToken: clean,
    refreshToken: null,
    clientId: info.client_id,
    clientSecret: null,
    scopes: info.scopes ?? [],
    userId: String(info.user_id),
    login: info.login,
  };
  saveAuth(saved);
  return saved;
}

/**
 * Find a working token from the environment or the config file, validate it,
 * and return {accessToken, clientId, userId, login}. Throws with a clear
 * message when not logged in.
 */
export async function resolveAuth({ log = () => {} } = {}) {
  const envToken = process.env.TWITCH_OAUTH_TOKEN;
  const stored = loadStoredAuth();
  let auth = envToken
    ? { accessToken: envToken, clientId: process.env.TWITCH_CLIENT_ID || stored?.clientId || null }
    : stored;

  if (!auth?.accessToken) {
    throw new Error(
      'Not logged in. Run "twitch-drops login" (needs TWITCH_CLIENT_ID), ' +
        'or set TWITCH_OAUTH_TOKEN to an existing Twitch access token.',
    );
  }

  let info;
  try {
    info = await validateToken(auth.accessToken);
  } catch (err) {
    if (!envToken && auth.refreshToken) {
      log('Access token expired. Refreshing...');
      const fresh = await refreshAccessToken(auth);
      if (fresh) {
        saveAuth(fresh);
        auth = fresh;
        info = await validateToken(auth.accessToken);
      }
    }
    if (!info) throw new Error(`Twitch rejected the token: ${err.message}. Run "twitch-drops login" again.`);
  }

  return {
    accessToken: auth.accessToken,
    clientId: info.client_id || auth.clientId,
    userId: String(info.user_id),
    login: info.login,
  };
}
