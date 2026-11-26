import { cookieSetDetails } from '../src/shared/utils/cookie-merge';

let failed = 0;
function eq(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual); const e = JSON.stringify(expected);
  if (a !== e) { failed++; console.error(`FAIL ${name}\n  got ${a}\n  want ${e}`); } else console.log(`ok ${name}`);
}
const domainCookie = cookieSetDetails({ name: 'sid', value: 'v', domain: '.github.com', hostOnly: false, path: '/', secure: true, httpOnly: true, session: false, expirationDate: 2e9, sameSite: 'lax' });
eq('domain cookie keeps domain', domainCookie.domain, '.github.com');
eq('domain cookie url', domainCookie.url, 'https://github.com/');
eq('persistent cookie keeps expiry', domainCookie.expirationDate, 2e9);
const hostOnly = cookieSetDetails({ name: '__Host-x', value: 'v', domain: 'app.example.com', hostOnly: true, path: '/', secure: true, session: true });
eq('host-only cookie has no domain', hostOnly.domain, undefined);
eq('session cookie has no expiry', hostOnly.expirationDate, undefined);
const insecure = cookieSetDetails({ name: 'a', value: 'b', domain: 'localhost', hostOnly: true, path: '/app', secure: false, session: true });
eq('insecure cookie uses http url with path', insecure.url, 'http://localhost/app');
if (failed) process.exit(1);
