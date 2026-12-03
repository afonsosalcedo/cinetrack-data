// Live Activity broadcast pushes through Apple's push service (APNs).
//
// Each season has one broadcast channel per APNs environment (development for
// Xcode and simulator builds, production for TestFlight and the App Store).
// Every phone showing that season's Live Activity subscribes to the channel,
// so one push from here updates all of their Lock Screens, even when the app
// is not running.
//
// Signing uses an APNs auth key (.p8) kept on this Mac (editor/apns-key.p8,
// gitignored). The key and the tokens made from it never leave the server and
// are never logged. Only Node's built-in crypto and http2 are used.

const crypto = require('crypto');
const fs = require('fs');
const http2 = require('http2');
const path = require('path');

const ENVIRONMENTS = ['development', 'production'];
const BEST_PICTURE = 'Best Picture';
const MAX_PAYLOAD_BYTES = 5120;
// Apple accepts a token for up to an hour and asks that it is not renewed
// more often than every 20 minutes.
const TOKEN_LIFETIME_SECONDS = 45 * 60;
const STALE_AFTER_SECONDS = 20 * 60;
const DISMISS_AFTER_SECONDS = 2 * 60 * 60;
const EXPIRE_AFTER_SECONDS = 4 * 60 * 60;
const REQUEST_TIMEOUT_MS = 10000;

const DEFAULT_HOSTS = {
  send: { development: 'api.sandbox.push.apple.com:443', production: 'api.push.apple.com:443' },
  manage: { development: 'api-manage-broadcast.sandbox.push.apple.com:2195', production: 'api-manage-broadcast.push.apple.com:2196' }
};
const HOST_VARIABLES = {
  send: { development: 'APNS_SEND_HOST_DEVELOPMENT', production: 'APNS_SEND_HOST_PRODUCTION' },
  manage: { development: 'APNS_MANAGE_HOST_DEVELOPMENT', production: 'APNS_MANAGE_HOST_PRODUCTION' }
};

// ---- Payload (pure, no network) ----

/** The winners with blank or missing names left out. */
function cleanWinners(winners) {
  const clean = {};
  if (!winners || typeof winners !== 'object' || Array.isArray(winners)) return clean;
  for (const [category, winner] of Object.entries(winners)) {
    if (typeof winner === 'string' && winner.trim()) clean[category] = winner;
  }
  return clean;
}

/** The content-state every phone receives. */
function buildContentState(winners, latestCategory) {
  const clean = cleanWinners(winners);
  const state = { phase: clean[BEST_PICTURE] ? 'completed' : 'live', winners: clean };
  if (typeof latestCategory === 'string' && latestCategory.trim()) state.latestCategory = latestCategory;
  return state;
}

/**
 * The full APNs payload. An ordinary update goes stale after 20 minutes; once
 * Best Picture is in, the activity is ended, stays on the Lock Screen for two
 * hours, and an alert says the ceremony is over.
 */
function buildPayload(winners, latestCategory, nowSeconds) {
  const contentState = buildContentState(winners, latestCategory);
  if (contentState.phase === 'completed') {
    return {
      aps: {
        timestamp: nowSeconds,
        event: 'end',
        'content-state': contentState,
        'dismissal-date': nowSeconds + DISMISS_AFTER_SECONDS,
        alert: { title: 'The ceremony is over', body: 'See how your ballot did.', sound: 'default' }
      }
    };
  }
  return {
    aps: {
      timestamp: nowSeconds,
      event: 'update',
      'content-state': contentState,
      'stale-date': nowSeconds + STALE_AFTER_SECONDS
    }
  };
}

/** When APNs may stop trying to deliver a broadcast (sent as apns-expiration). */
function broadcastExpiration(nowSeconds) {
  return nowSeconds + EXPIRE_AFTER_SECONDS;
}

function payloadBytes(payload) {
  return Buffer.byteLength(JSON.stringify(payload), 'utf8');
}

// ---- Configuration ----

function config(env = process.env) {
  return {
    keyPath: env.APNS_KEY_PATH ? path.resolve(__dirname, env.APNS_KEY_PATH) : path.join(__dirname, 'apns-key.p8'),
    keyId: (env.APNS_KEY_ID || '').trim(),
    teamId: (env.APNS_TEAM_ID || '').trim(),
    bundleId: (env.APNS_BUNDLE_ID || '').trim() || 'me.afonso.FilmTracker'
  };
}

/** "host", "host:port" or "https://host:port" as an https origin. */
function origin(value) {
  const trimmed = String(value).trim().replace(/\/+$/, '');
  return /^https:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function host(kind, environment, env = process.env) {
  if (!ENVIRONMENTS.includes(environment)) throw new Error(`Unknown APNs environment "${environment}"`);
  return origin(env[HOST_VARIABLES[kind][environment]] || DEFAULT_HOSTS[kind][environment]);
}

function shownPath(file) {
  const relative = path.relative(path.join(__dirname, '..'), file);
  return relative.startsWith('..') ? file : relative;
}

function loadKey(keyPath) {
  const text = fs.readFileSync(keyPath, 'utf8');
  let key;
  try { key = crypto.createPrivateKey(text); } catch (e) { throw new Error('it is not a valid private key'); }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('it is not an APNs key (expected a P-256 key, as Apple provides)');
  }
  return key;
}

/**
 * What is set up and what is missing, safe to send to the browser: it never
 * includes the key or a token.
 */
function status(env = process.env) {
  const settings = config(env);
  const missing = [];
  let keyError = null;
  if (!fs.existsSync(settings.keyPath)) {
    missing.push(`the APNs key file at ${shownPath(settings.keyPath)}`);
  } else {
    try { loadKey(settings.keyPath); } catch (e) { keyError = `${shownPath(settings.keyPath)} could not be used: ${e.message}`; }
  }
  if (!settings.keyId) missing.push('APNS_KEY_ID in editor/.env');
  if (!settings.teamId) missing.push('APNS_TEAM_ID in editor/.env');
  return { configured: missing.length === 0 && !keyError, missing, keyError, bundleId: settings.bundleId };
}

// ---- Tokens ----

/** A signed APNs provider token (JWT, ES256). */
function makeJwt({ privateKey, keyId, teamId, issuedAt }) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'ES256', kid: keyId })}.${encode({ iss: teamId, iat: issuedAt })}`;
  const signature = crypto.sign('sha256', Buffer.from(unsigned), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${unsigned}.${signature.toString('base64url')}`;
}

let cachedToken = null;
function providerToken() {
  const settings = config();
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.keyId === settings.keyId && cachedToken.teamId === settings.teamId &&
      now - cachedToken.issuedAt < TOKEN_LIFETIME_SECONDS) {
    return cachedToken.value;
  }
  const state = status();
  if (!state.configured) {
    throw new Error(`APNs is not set up: ${state.keyError || `missing ${state.missing.join(', ')}`}`);
  }
  const value = makeJwt({ privateKey: loadKey(settings.keyPath), keyId: settings.keyId, teamId: settings.teamId, issuedAt: now });
  cachedToken = { value, issuedAt: now, keyId: settings.keyId, teamId: settings.teamId };
  return value;
}

// ---- Requests ----

class ApnsError extends Error {
  constructor(message, { status = null, reason = null, host: where = null } = {}) {
    super(message);
    this.status = status;
    this.reason = reason;
    this.host = where;
  }
}

function http2Request(where, { method, path: requestPath, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const session = http2.connect(where);
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.close();
      if (error) reject(error); else resolve(value);
    };
    timer = setTimeout(() => {
      finish(new ApnsError(`No answer from ${where} within ${REQUEST_TIMEOUT_MS / 1000} seconds`, { host: where }));
      session.destroy();
    }, REQUEST_TIMEOUT_MS);
    session.on('error', e => finish(new ApnsError(`Could not reach ${where}: ${e.message}`, { host: where })));
    const request = session.request({ ':method': method, ':path': requestPath, ...headers });
    request.setEncoding('utf8');
    let responseHeaders = {};
    let data = '';
    request.on('response', received => { responseHeaders = received; });
    request.on('data', chunk => { data += chunk; });
    request.on('end', () => finish(null, { status: responseHeaders[':status'], headers: responseHeaders, body: data }));
    request.on('error', e => finish(new ApnsError(`Request to ${where} failed: ${e.message}`, { host: where })));
    request.end(body === undefined ? undefined : body);
  });
}

function reasonOf(response) {
  try { return JSON.parse(response.body).reason || null; } catch (e) { return null; }
}

async function apnsRequest(kind, environment, options) {
  const where = host(kind, environment);
  const response = await http2Request(where, {
    ...options,
    headers: { authorization: `bearer ${providerToken()}`, ...options.headers }
  });
  // A rejected token is not reused.
  if (response.status === 403) cachedToken = null;
  return { ...response, host: where, reason: response.status >= 300 ? reasonOf(response) : null };
}

function failure(what, response) {
  return new ApnsError(
    `${what}: Apple answered ${response.status}${response.reason ? ` ${response.reason}` : ''} (${response.host})`,
    { status: response.status, reason: response.reason, host: response.host });
}

/** Creates a Live Activity channel and returns its id (base64). */
async function createChannel(environment) {
  const response = await apnsRequest('manage', environment, {
    method: 'POST',
    path: `/1/apps/${config().bundleId}/channels`,
    body: JSON.stringify({ 'message-storage-policy': 1, 'push-type': 'LiveActivity' })
  });
  const id = response.headers['apns-channel-id'];
  if (response.status !== 201 || !id) throw failure(`The ${environment} channel was not created`, response);
  return id;
}

/** Apple's record of one channel. */
async function readChannel(environment, channelId) {
  const response = await apnsRequest('manage', environment, {
    method: 'GET',
    path: `/1/apps/${config().bundleId}/channels`,
    headers: { 'apns-channel-id': channelId }
  });
  if (response.status !== 200) throw failure(`The ${environment} channel could not be read`, response);
  try { return JSON.parse(response.body); } catch (e) { return {}; }
}

/** Every channel id the app has in an environment. */
async function listChannels(environment) {
  const response = await apnsRequest('manage', environment, {
    method: 'GET',
    path: `/1/apps/${config().bundleId}/all-channels`
  });
  if (response.status !== 200) throw failure(`The ${environment} channels could not be listed`, response);
  return (JSON.parse(response.body || '{}').channels) || [];
}

async function deleteChannel(environment, channelId) {
  const response = await apnsRequest('manage', environment, {
    method: 'DELETE',
    path: `/1/apps/${config().bundleId}/channels`,
    headers: { 'apns-channel-id': channelId }
  });
  if (response.status !== 204 && response.status !== 200) throw failure(`The ${environment} channel was not deleted`, response);
}

/**
 * Sends one broadcast. Never throws: returns { ok, status, reason, host } so
 * the caller can show exactly what happened for each environment.
 */
async function sendBroadcast(environment, channelId, payload, { nowSeconds = Math.floor(Date.now() / 1000) } = {}) {
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body, 'utf8') > MAX_PAYLOAD_BYTES) {
    return { ok: false, status: null, reason: `PayloadTooLarge (${Buffer.byteLength(body, 'utf8')} bytes, the limit is ${MAX_PAYLOAD_BYTES})`, host: null };
  }
  try {
    const response = await apnsRequest('send', environment, {
      method: 'POST',
      path: `/4/broadcasts/apps/${config().bundleId}`,
      headers: {
        'apns-channel-id': channelId,
        'apns-push-type': 'liveactivity',
        'apns-priority': '10',
        'apns-expiration': String(broadcastExpiration(nowSeconds))
      },
      body
    });
    return {
      ok: response.status === 200,
      status: response.status,
      reason: response.status === 200 ? null : (response.reason || (response.body || '').slice(0, 200) || null),
      host: response.host
    };
  } catch (e) {
    return { ok: false, status: e.status || null, reason: e.message, host: e.host || null };
  }
}

module.exports = {
  ENVIRONMENTS,
  MAX_PAYLOAD_BYTES,
  cleanWinners,
  buildContentState,
  buildPayload,
  broadcastExpiration,
  payloadBytes,
  makeJwt,
  config,
  host,
  status,
  createChannel,
  readChannel,
  listChannels,
  deleteChannel,
  sendBroadcast
};
