/**
 * Cmd+click in Build's browser opens the link in the system default browser;
 * OAuth popups stay in-app on the page's session.
 *
 *   node -r ts-node/register/transpile-only test/webview-popup-routing.test.ts
 */
import assert from 'node:assert/strict';
import { routeWebviewPopup } from '../src/main/utils/webview-popup-routing';

const cases: Array<[string, string, string]> = [
  ['https://github.com/Parcha-ai/parcha/pull/12', 'background-tab', 'external'], // Cmd+click
  ['https://github.com/login/oauth/authorize', 'background-tab', 'external'],     // Cmd+click wins even on auth-looking URLs
  ['https://docs.github.com/en', 'foreground-tab', 'external'],                    // target=_blank / Cmd+Shift+click
  ['https://accounts.google.com/o/oauth2/v2/auth?x=1', 'foreground-tab', 'popup'], // bare window.open() OAuth
  ['https://accounts.google.com/o/oauth2/v2/auth?x=1', 'new-window', 'popup'],     // sized OAuth popup
  ['https://example.com/widget', 'new-window', 'default'],                          // other window.open popups unchanged
  ['mailto:aj@example.com', 'background-tab', 'default'],                           // non-web schemes never auto-opened
];
for (const [url, disposition, expected] of cases) {
  assert.equal(routeWebviewPopup(url, disposition), expected, `${disposition} ${url}`);
}
console.log(`webview-popup-routing: ${cases.length} checks passed`);
