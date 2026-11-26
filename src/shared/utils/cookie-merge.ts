/** Shape of an Electron Cookie as returned by cookies.get (kept local so this stays testable without Electron). */
export interface StoredCookie {
  name: string;
  value: string;
  domain?: string;
  hostOnly?: boolean;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  session?: boolean;
  expirationDate?: number;
  sameSite?: 'unspecified' | 'no_restriction' | 'lax' | 'strict';
}

/** Turn a stored cookie back into cookies.set details that recreate it exactly. */
export function cookieSetDetails(cookie: StoredCookie) {
  const host = (cookie.domain || '').replace(/^\./, '');
  const details: {
    url: string; name: string; value: string; path?: string; secure?: boolean; httpOnly?: boolean;
    domain?: string; expirationDate?: number; sameSite?: StoredCookie['sameSite'];
  } = {
    url: `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path || '/'}`,
    name: cookie.name,
    value: cookie.value,
    path: cookie.path || '/',
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
  };
  // Host-only cookies (incl. __Host- ones) must not carry a domain.
  if (!cookie.hostOnly && cookie.domain) details.domain = cookie.domain;
  if (!cookie.session && cookie.expirationDate) details.expirationDate = cookie.expirationDate;
  return details;
}
