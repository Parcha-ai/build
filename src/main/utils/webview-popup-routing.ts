/**
 * Where a link that a page in Build's browser tries to open in a new tab or
 * window should go.
 *
 * - 'external': the system's default browser (Cmd+click, middle-click,
 *   target=_blank). Build's browser has no tab strip for these.
 * - 'popup': an in-app window sharing the page's session, so OAuth cookies
 *   land in the right profile.
 * - 'default': the caller's existing rules decide.
 */
export type WebviewPopupRoute = 'external' | 'popup' | 'default';

export function looksLikeAuthPopup(url: string): boolean {
  return url.includes('google.com') || url.includes('accounts.google') || url.includes('auth');
}

export function routeWebviewPopup(url: string, disposition: string): WebviewPopupRoute {
  const isWeb = /^https?:\/\//i.test(url);
  // A plain Cmd+click (or middle-click) is always the user asking for a new tab.
  if (disposition === 'background-tab' && isWeb) return 'external';
  if (looksLikeAuthPopup(url)) return 'popup';
  // Cmd+Shift+click and target=_blank links; bare window.open() OAuth flows
  // also arrive as foreground-tab, which is why the auth check comes first.
  if (disposition === 'foreground-tab' && isWeb) return 'external';
  return 'default';
}
