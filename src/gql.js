import { GQL_URL, GQL_OPS, PUBLIC_CLIENT_ID, WEB_USER_AGENT } from './constants.js';

export class GqlError extends Error {
  constructor(message, errors = []) {
    super(message);
    this.name = 'GqlError';
    this.errors = errors;
  }
}

const RETRYABLE_MESSAGES = new Set([
  'service error',
  'PersistedQueryNotFound',
  'service timeout',
  'request cancelled',
  'service unavailable',
  'context deadline exceeded',
]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Small GraphQL client for Twitch's persisted queries.
 * Pass `token` for calls that need a logged-in user.
 */
export class GqlClient {
  constructor({ clientId = PUBLIC_CLIENT_ID, token = null, userAgent = WEB_USER_AGENT } = {}) {
    this.clientId = clientId;
    this.token = token;
    this.userAgent = userAgent;
  }

  async request(operationName, variables = {}, { retries = 4, timeoutMs = 30_000 } = {}) {
    const op = GQL_OPS[operationName];
    if (!op) throw new GqlError(`Unknown GQL operation: ${operationName}`);

    const body = JSON.stringify({
      operationName: op.name,
      variables: mergeVariables(op.variables, variables),
      extensions: {
        persistedQuery: { version: 1, sha256Hash: op.hash },
      },
    });

    const headers = {
      'Client-ID': this.clientId,
      'Content-Type': 'application/json',
      'User-Agent': this.userAgent,
      'Origin': 'https://www.twitch.tv',
      'Referer': 'https://www.twitch.tv/',
    };
    if (this.token) headers.Authorization = `OAuth ${this.token}`;

    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) await sleep(Math.min(2000 * 2 ** (attempt - 1), 15000));

      let response;
      try {
        response = await fetch(GQL_URL, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        lastError = new GqlError(`GQL ${operationName} network error: ${err.message}`);
        continue;
      }

      if (response.status === 429 || response.status >= 500) {
        lastError = new GqlError(`GQL ${operationName} HTTP ${response.status}`);
        continue;
      }

      let json;
      try {
        json = await response.json();
      } catch {
        lastError = new GqlError(`GQL ${operationName} returned invalid JSON (HTTP ${response.status})`);
        continue;
      }

      if (json.errors?.length) {
        const retryable = json.errors.some((e) => RETRYABLE_MESSAGES.has(e.message));
        if (retryable) {
          lastError = new GqlError(`GQL ${operationName} failed: ${json.errors[0].message}`, json.errors);
          continue;
        }
        throw new GqlError(
          `GQL ${operationName} failed: ${json.errors.map((e) => e.message).join('; ')}`,
          json.errors,
        );
      }
      if (json.error) {
        throw new GqlError(`GQL ${operationName} failed: ${json.error}: ${json.message ?? ''}`, [json]);
      }
      return json.data ?? {};
    }
    throw lastError ?? new GqlError(`GQL ${operationName} failed`);
  }
}

function mergeVariables(base, override) {
  const out = structuredClone(base);
  for (const [key, value] of Object.entries(override)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object') {
      out[key] = { ...out[key], ...value };
    } else {
      out[key] = value;
    }
  }
  return out;
}
