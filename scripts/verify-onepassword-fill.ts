import assert from 'node:assert/strict';
import {
  FIELD_COLLECTOR_SOURCE,
  buildFocusFieldSource,
  isPageAllowedForItem,
  pickLoginFields,
  pickUnambiguousLogin,
  rankLoginsForUrl,
  scoreUrlMatch,
  siteIdentity,
  type LoginFieldDescriptor,
} from '../src/main/services/onepassword-match';

// --- site identity -----------------------------------------------------------
assert.equal(siteIdentity('github.com')?.site, 'github.com', 'bare host gets https');
assert.equal(siteIdentity('https://login.example.co.uk/x')?.site, 'example.co.uk', 'multi-part public suffix');
assert.equal(siteIdentity('https://alice.github.io')?.site, 'alice.github.io', 'private suffix: github.io users are separate sites');
assert.equal(siteIdentity('localhost:3000')?.host, 'localhost', 'host:port without scheme');
assert.equal(siteIdentity('http://127.0.0.1:8080')?.site, '127.0.0.1');
assert.equal(siteIdentity('file:///etc/passwd'), null);
assert.equal(siteIdentity('about:blank'), null);
assert.equal(siteIdentity('javascript:alert(1)'), null);
assert.equal(siteIdentity(''), null);

// --- URL scoring ---------------------------------------------------------------
assert.equal(scoreUrlMatch('https://github.com/login', 'https://github.com/session'), 3, 'same origin');
assert.equal(scoreUrlMatch('https://github.com', 'https://github.com:8443/'), 2, 'same host, other port');
assert.equal(scoreUrlMatch('github.com', 'https://gist.github.com/'), 1, 'same registrable site');
assert.equal(scoreUrlMatch('https://accounts.google.com', 'https://google.com.evil.io/'), 0, 'lookalike suffix');
assert.equal(scoreUrlMatch('https://github.com', 'https://github.com.attacker.net/'), 0, 'lookalike prefix');
assert.equal(scoreUrlMatch('https://alice.github.io', 'https://mallory.github.io/'), 0, 'private suffix siblings do not match');
assert.equal(scoreUrlMatch('https://example.com', 'http://example.com/login'), 0, 'no https -> http downgrade');
assert.equal(scoreUrlMatch('http://example.com', 'https://example.com/login'), 2, 'http item may fill its https upgrade (same host)');
assert.equal(scoreUrlMatch('https://localhost:3000', 'http://localhost:3000/'), 2, 'local dev may be http');
assert.equal(scoreUrlMatch('https://bank.com', 'data:text/html,<form>'), 0);

assert.equal(isPageAllowedForItem(['https://a.com', 'https://b.com'], 'https://login.b.com/'), true);
assert.equal(isPageAllowedForItem([], 'https://b.com/'), false, 'items without URLs are never auto-allowed');

const ranked = rankLoginsForUrl([
  { title: 'Zed', urls: ['https://example.com'] },
  { title: 'Other', urls: ['https://other.com'] },
  { title: 'Exact', urls: ['https://app.example.com/'] },
  { title: 'Alpha', urls: ['https://www.example.com'] },
], 'https://app.example.com/sign-in');
assert.deepEqual(ranked.map((item) => [item.title, item.matchScore]), [['Exact', 3], ['Alpha', 1], ['Zed', 1]]);
assert.equal(pickUnambiguousLogin(ranked)?.title, 'Exact');
assert.equal(pickUnambiguousLogin(ranked.slice(1)), null, 'tie at the top is ambiguous');
assert.equal(pickUnambiguousLogin([]), null);

// --- field picking -----------------------------------------------------------
let nextIndex = 0;
function field(partial: Partial<LoginFieldDescriptor>): LoginFieldDescriptor {
  return {
    index: nextIndex++,
    type: 'text',
    name: '',
    id: '',
    autocomplete: '',
    placeholder: '',
    ariaLabel: '',
    label: '',
    inputMode: '',
    maxLength: -1,
    formIndex: 0,
    visible: true,
    disabled: false,
    readOnly: false,
    ...partial,
  };
}
function reset(): void { nextIndex = 0; }

// Classic form, with a header search box before it in another form.
reset();
let fields = [
  field({ type: 'search', name: 'q', formIndex: 0 }),
  field({ type: 'text', name: 'login', formIndex: 1 }),
  field({ type: 'password', name: 'password', formIndex: 1 }),
];
assert.deepEqual(pickLoginFields(fields, { wantOtp: false }), { usernameIndex: 1, passwordIndex: 2 });

// Email-only first step (Google/Microsoft style) and a newsletter box that must not be picked.
reset();
fields = [
  field({ type: 'text', name: 'search', placeholder: 'Search docs', formIndex: -1 }),
  field({ type: 'email', name: 'identifier', autocomplete: 'username', formIndex: 0 }),
];
assert.deepEqual(pickLoginFields(fields, { wantOtp: false }), { usernameIndex: 1 });

// A random text box alone is NOT a username field.
reset();
fields = [field({ name: 'comment', placeholder: 'Leave a comment' })];
assert.deepEqual(pickLoginFields(fields, { wantOtp: false }), {});

// Password-only second step with a hidden username carried over.
reset();
fields = [
  field({ type: 'email', name: 'identifier', visible: false }),
  field({ type: 'password', name: 'Passwd', autocomplete: 'current-password' }),
];
assert.deepEqual(pickLoginFields(fields, { wantOtp: false }), { passwordIndex: 1 });

// Sign-up/change forms: prefer current-password over new-password.
reset();
fields = [
  field({ type: 'email', name: 'email' }),
  field({ type: 'password', autocomplete: 'new-password', name: 'new' }),
  field({ type: 'password', autocomplete: 'current-password', name: 'current' }),
];
assert.equal(pickLoginFields(fields, { wantOtp: false }).passwordIndex, 2);

// Username chosen by signal strength over proximity, ignoring "first name".
reset();
fields = [
  field({ type: 'text', name: 'username', autocomplete: 'username' }),
  field({ type: 'text', name: 'first_name' }),
  field({ type: 'password', name: 'pw' }),
];
assert.equal(pickLoginFields(fields, { wantOtp: false }).usernameIndex, 0);

// Disabled/readonly/invisible fields are ignored.
reset();
fields = [
  field({ type: 'email', name: 'email', disabled: true }),
  field({ type: 'password', name: 'pw', visible: false }),
];
assert.deepEqual(pickLoginFields(fields, { wantOtp: true }), {});

// Single OTP field (only when the item has a TOTP).
reset();
fields = [field({ type: 'text', name: 'otp', autocomplete: 'one-time-code', inputMode: 'numeric', maxLength: 6 })];
assert.deepEqual(pickLoginFields(fields, { wantOtp: true }), { otpIndices: [0] });
assert.deepEqual(pickLoginFields(fields, { wantOtp: false }), {}, 'OTP box is never treated as a username');

// Split OTP boxes.
reset();
fields = Array.from({ length: 6 }, () => field({ type: 'text', maxLength: 1, inputMode: 'numeric' }));
assert.deepEqual(pickLoginFields(fields, { wantOtp: true }), { otpIndices: [0, 1, 2, 3, 4, 5] });

// Promo/postal "code" fields are not OTP fields.
reset();
fields = [field({ type: 'text', name: 'promo_code', placeholder: 'Promo code' })];
assert.deepEqual(pickLoginFields(fields, { wantOtp: true }), {});

// --- in-page sources are syntactically valid JS --------------------------------
assert.doesNotThrow(() => new Function(`return ${FIELD_COLLECTOR_SOURCE};`));
assert.doesNotThrow(() => new Function(`return ${buildFocusFieldSource(3, 'email')};`));
assert.ok(!/\.value\b/.test(FIELD_COLLECTOR_SOURCE), 'collector must never read input values');
assert.ok(buildFocusFieldSource(1, '"); alert(1); ("').includes('"\\"); alert(1); (\\""'), 'expected type is JSON-escaped');

console.log('1Password fill verifier passed');
