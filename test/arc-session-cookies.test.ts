/**
 * Arc session cookies (no expiry) must survive a Build restart: Electron drops
 * session cookies on quit, so the import gives them a long expiry instead.
 *
 *   node -r ts-node/register/transpile-only test/arc-session-cookies.test.ts
 */
import assert from 'node:assert/strict';
import {
  cookieSetDetails,
  IMPORTED_SESSION_COOKIE_LIFETIME_SECONDS,
  type ArcCookieRow,
} from '../src/main/services/arc-browser-import.service';

const base: ArcCookieRow = {
  hostKey: '.example.com', topFrameSiteKey: '', name: 'sid', value: '', encryptedValueHex: '',
  path: '/', expiresUtc: '0', isSecure: 1, isHttpOnly: 1, hasExpires: 0, sameSite: 1, sourceScheme: 2,
};
const now = 1_800_000_000;

const session = cookieSetDetails(base, 'v', now);
assert.ok(session, 'session cookie is importable');
assert.equal(session.expirationDate, now + IMPORTED_SESSION_COOKIE_LIFETIME_SECONDS, 'session cookie gets a persistent expiry');

// A cookie Arc already gave an expiry keeps it. Chromium time = µs since 1601-01-01.
const unixExpiry = now + 3600;
const chromiumExpiry = (BigInt(unixExpiry) + 11644473600n) * 1_000_000n;
const persistent = cookieSetDetails({ ...base, hasExpires: 1, expiresUtc: chromiumExpiry.toString() }, 'v', now);
assert.ok(persistent);
assert.equal(Math.round(persistent.expirationDate as number), unixExpiry, 'persistent cookie keeps Arc\'s expiry');

console.log('arc-session-cookies: ok');
