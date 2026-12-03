// Run with: npm test (from editor/). No network, no real APNs key.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const apns = require('../apns');

const NOW = 1_800_000_000;

test('a winner announced mid-ceremony is a live update', () => {
  const payload = apns.buildPayload({ 'Best Actor': 'Someone' }, 'Best Actor', NOW);
  assert.deepEqual(payload, {
    aps: {
      timestamp: NOW,
      event: 'update',
      'content-state': { phase: 'live', winners: { 'Best Actor': 'Someone' }, latestCategory: 'Best Actor' },
      'stale-date': NOW + 20 * 60
    }
  });
  assert.equal(payload.aps.alert, undefined);
});

test('blank winners are dropped and no winners is an empty object', () => {
  const state = apns.buildContentState({ 'Best Actor': 'Someone', 'Best Sound': '', 'Best Score': '   ', 'Best Casting': null }, 'Best Actor');
  assert.deepEqual(state.winners, { 'Best Actor': 'Someone' });
  assert.deepEqual(apns.buildContentState(null, null), { phase: 'live', winners: {} });
  assert.deepEqual(apns.buildContentState(undefined).winners, {});
});

test('latestCategory is left out when there is none', () => {
  for (const latest of [null, undefined, '', '  ']) {
    const state = apns.buildContentState({ 'Best Actor': 'Someone' }, latest);
    assert.equal('latestCategory' in state, false);
  }
});

test('a blank Best Picture does not end the ceremony', () => {
  const state = apns.buildContentState({ 'Best Picture': ' ', 'Best Actor': 'Someone' }, 'Best Picture');
  assert.equal(state.phase, 'live');
  assert.equal(apns.buildPayload({ 'Best Picture': '' }, null, NOW).aps.event, 'update');
});

test('Best Picture ends the activity with an alert', () => {
  const payload = apns.buildPayload({ 'Best Picture': 'The Film', 'Best Actor': 'Someone' }, 'Best Picture', NOW);
  assert.deepEqual(payload, {
    aps: {
      timestamp: NOW,
      event: 'end',
      'content-state': {
        phase: 'completed',
        winners: { 'Best Picture': 'The Film', 'Best Actor': 'Someone' },
        latestCategory: 'Best Picture'
      },
      'dismissal-date': NOW + 2 * 60 * 60,
      alert: { title: 'The ceremony is over', body: 'See how your ballot did.', sound: 'default' }
    }
  });
  assert.equal('stale-date' in payload.aps, false);
});

test('the expiration is four hours ahead', () => {
  assert.equal(apns.broadcastExpiration(NOW), NOW + 4 * 60 * 60);
});

test('all 24 categories with long winners fit in a push', () => {
  const categories = [
    'Best Picture', 'Best Director', 'Best Actor', 'Best Actress', 'Best Supporting Actor',
    'Best Supporting Actress', 'Best Original Screenplay', 'Best Adapted Screenplay',
    'Best Animated Feature', 'Best Animated Short Film', 'Best International Feature',
    'Best Documentary Feature', 'Best Documentary Short', 'Best Cinematography',
    'Best Film Editing', 'Best Production Design', 'Best Costume Design',
    'Best Makeup and Hairstyling', 'Best Sound', 'Best Visual Effects', 'Best Original Score',
    'Best Original Song', 'Best Live Action Short', 'Best Casting'
  ];
  assert.equal(categories.length, 24);
  // Long, and with accents and quotes that JSON escapes or UTF-8 widens.
  const long = 'Ünä “Très” Longue Title: The Extended Director’s Cut Edition, Part Two (Revisited) é';
  const winners = Object.fromEntries(categories.map(category => [category, long]));
  for (const payload of [apns.buildPayload(winners, 'Best Supporting Actress', NOW),
                         apns.buildPayload({ ...winners, 'Best Picture': '' }, 'Best Supporting Actress', NOW)]) {
    const bytes = apns.payloadBytes(payload);
    assert.ok(bytes < apns.MAX_PAYLOAD_BYTES, `${bytes} bytes`);
  }
});

test('the provider token is an ES256 JWT that verifies with the key', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const token = apns.makeJwt({ privateKey: pem, keyId: 'ABC123DEFG', teamId: 'TEAM123456', issuedAt: NOW });
  const parts = token.split('.');
  assert.equal(parts.length, 3);
  const decode = part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  assert.deepEqual(decode(parts[0]), { alg: 'ES256', kid: 'ABC123DEFG' });
  assert.deepEqual(decode(parts[1]), { iss: 'TEAM123456', iat: NOW });
  const signature = Buffer.from(parts[2], 'base64url');
  assert.equal(signature.length, 64, 'raw r||s, not DER');
  assert.ok(crypto.verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature));
  assert.ok(!/[=+/]/.test(token), 'base64url without padding');
});

test('status says what is missing and never includes the key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apns-test-'));
  const keyPath = path.join(dir, 'key.p8');
  const nothing = apns.status({ APNS_KEY_PATH: keyPath });
  assert.equal(nothing.configured, false);
  assert.equal(nothing.missing.length, 3);
  assert.equal(nothing.bundleId, 'me.afonso.FilmTracker');

  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  fs.writeFileSync(keyPath, pem);
  const ready = apns.status({ APNS_KEY_PATH: keyPath, APNS_KEY_ID: 'ABC123DEFG', APNS_TEAM_ID: 'TEAM123456' });
  assert.equal(ready.configured, true);
  assert.deepEqual(ready.missing, []);
  assert.ok(!JSON.stringify(ready).includes('PRIVATE KEY'));

  fs.writeFileSync(keyPath, 'not a key');
  const broken = apns.status({ APNS_KEY_PATH: keyPath, APNS_KEY_ID: 'ABC123DEFG', APNS_TEAM_ID: 'TEAM123456' });
  assert.equal(broken.configured, false);
  assert.match(broken.keyError, /not a valid private key/);
  fs.rmSync(dir, { recursive: true });
});

test('hosts default to Apple and can be overridden', () => {
  assert.equal(apns.host('send', 'development', {}), 'https://api.sandbox.push.apple.com:443');
  assert.equal(apns.host('send', 'production', {}), 'https://api.push.apple.com:443');
  assert.equal(apns.host('manage', 'development', {}), 'https://api-manage-broadcast.sandbox.push.apple.com:2195');
  assert.equal(apns.host('manage', 'production', {}), 'https://api-manage-broadcast.push.apple.com:2196');
  assert.equal(apns.host('send', 'development', { APNS_SEND_HOST_DEVELOPMENT: 'api-broadcast.sandbox.push.apple.com' }),
    'https://api-broadcast.sandbox.push.apple.com');
  assert.throws(() => apns.host('send', 'staging', {}));
});
