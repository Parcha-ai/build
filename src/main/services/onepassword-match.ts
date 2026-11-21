/**
 * Pure helpers for "Fill from 1Password" in the browser preview.
 *
 * Kept free of Electron and child_process so the URL matching (which is also
 * the anti-phishing gate) and the login-field picker can be verified with
 * plain ts-node (see scripts/verify-onepassword-fill.ts).
 */
import { getDomain } from 'tldts';

// ---------------------------------------------------------------------------
// URL / site matching
// ---------------------------------------------------------------------------

export interface SiteIdentity {
  protocol: 'http:' | 'https:';
  host: string; // lowercase hostname, no port
  origin: string; // protocol + host + port
  /** Registrable domain (eTLD+1, private suffixes like github.io respected); hostname for IPs/localhost. */
  site: string;
  isLocal: boolean;
}

const LOCAL_HOST_RE = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1|0\.0\.0\.0)$|\.localhost$|\.local$|\.test$/;

/**
 * Parse a page or 1Password item URL into a site identity. 1Password items
 * frequently store bare hosts ("github.com"), so a missing scheme is treated
 * as https. Non-web schemes (file:, about:, chrome:, data:) return null.
 */
export function siteIdentity(rawUrl: string | undefined | null): SiteIdentity | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
  // "localhost:3000" parses as scheme "localhost:", so only trust a scheme followed by //.
  const candidate = hasScheme && /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return null;
  const isLocal = LOCAL_HOST_RE.test(host);
  const registrable = isLocal ? null : getDomain(host, { allowPrivateDomains: true });
  return {
    protocol: parsed.protocol,
    host,
    origin: parsed.origin.toLowerCase(),
    site: registrable || host,
    isLocal,
  };
}

/**
 * Score how well a stored item URL matches the page.
 * 3 = same origin, 2 = same host, 1 = same registrable site, 0 = unrelated.
 *
 * An https item never matches an http page (a downgrade would hand the
 * password to anyone on the network), except for local dev hosts.
 */
export function scoreUrlMatch(itemUrl: string, pageUrl: string): number {
  const item = siteIdentity(itemUrl);
  const page = siteIdentity(pageUrl);
  if (!item || !page) return 0;
  if (item.protocol === 'https:' && page.protocol === 'http:' && !page.isLocal) return 0;
  if (item.origin === page.origin) return 3;
  if (item.host === page.host) return 2;
  if (item.site === page.site) return 1;
  return 0;
}

export function scoreItemForUrl(itemUrls: readonly string[], pageUrl: string): number {
  let best = 0;
  for (const itemUrl of itemUrls) {
    best = Math.max(best, scoreUrlMatch(itemUrl, pageUrl));
    if (best === 3) break;
  }
  return best;
}

/** Anti-phishing gate: the page must share a registrable site with one of the item's URLs. */
export function isPageAllowedForItem(itemUrls: readonly string[], pageUrl: string): boolean {
  return scoreItemForUrl(itemUrls, pageUrl) > 0;
}

export function describeItemSites(itemUrls: readonly string[]): string[] {
  const sites = new Set<string>();
  for (const itemUrl of itemUrls) {
    const identity = siteIdentity(itemUrl);
    if (identity) sites.add(identity.site);
  }
  return Array.from(sites);
}

export interface RankableLogin {
  title: string;
  username?: string;
  urls: string[];
}

/** Matching logins for a page, best match first (score, then title). */
export function rankLoginsForUrl<T extends RankableLogin>(items: readonly T[], pageUrl: string): Array<T & { matchScore: number }> {
  return items
    .map((item) => ({ ...item, matchScore: scoreItemForUrl(item.urls, pageUrl) }))
    .filter((item) => item.matchScore > 0)
    .sort((a, b) => b.matchScore - a.matchScore || a.title.localeCompare(b.title));
}

/**
 * The single login ⌘\ may fill without asking: exactly one item in the best
 * score tier. Returns null when there is nothing or the choice is ambiguous.
 */
export function pickUnambiguousLogin<T extends { matchScore: number }>(ranked: readonly T[]): T | null {
  if (ranked.length === 0) return null;
  const top = ranked[0].matchScore;
  const tied = ranked.filter((item) => item.matchScore === top);
  return tied.length === 1 ? tied[0] : null;
}

// ---------------------------------------------------------------------------
// Login field detection
// ---------------------------------------------------------------------------

/** Non-secret description of one <input> on the page, gathered in-page by FIELD_COLLECTOR_SOURCE. */
export interface LoginFieldDescriptor {
  index: number;
  type: string; // lowercase input type ('' -> 'text')
  name: string;
  id: string;
  autocomplete: string;
  placeholder: string;
  ariaLabel: string;
  label: string; // associated <label> text, truncated
  inputMode: string;
  maxLength: number; // -1 when unset
  formIndex: number; // index of owning <form> in document order, -1 when none
  visible: boolean;
  disabled: boolean;
  readOnly: boolean;
}

export interface LoginFieldPlan {
  usernameIndex?: number;
  passwordIndex?: number;
  /** One index for a single code input, or several for split one-char-per-box inputs. */
  otpIndices?: number[];
}

const TEXTUAL_TYPES = new Set(['text', 'email', 'tel', 'username', '']);
const USERNAME_HINT = /user(?:name)?|e-?mail|login|log-in|signin|sign-in|account|identifier|\bid\b|phone|mobile|handle/i;
const OTP_HINT = /one[\s_-]?time|\botp\b|totp|2fa|mfa|two[\s_-]?factor|verification[\s_-]?code|auth(?:entication|enticator)?[\s_-]?code|security[\s_-]?code|passcode|token|^code$|\bcode\b/i;
const NOT_USERNAME_HINT = /search|query|^q$|captcha|coupon|promo|zip|postal|city|address|first[\s_-]?name|last[\s_-]?name|company/i;

function hintText(field: LoginFieldDescriptor): string {
  return [field.name, field.id, field.placeholder, field.ariaLabel, field.label].join(' ');
}

function usable(field: LoginFieldDescriptor): boolean {
  return field.visible && !field.disabled && !field.readOnly;
}

function isOtpField(field: LoginFieldDescriptor): boolean {
  if (field.autocomplete.split(/\s+/).includes('one-time-code')) return true;
  if (field.type === 'password' && !OTP_HINT.test(hintText(field))) return false;
  if (!TEXTUAL_TYPES.has(field.type) && field.type !== 'number' && field.type !== 'password') return false;
  const hints = hintText(field);
  return OTP_HINT.test(hints) && !NOT_USERNAME_HINT.test(hints);
}

function isUsernameLike(field: LoginFieldDescriptor): boolean {
  if (!TEXTUAL_TYPES.has(field.type)) return false;
  if (isOtpField(field)) return false;
  const tokens = field.autocomplete.split(/\s+/);
  if (tokens.includes('username') || tokens.includes('email')) return true;
  if (field.type === 'email') return true;
  const hints = hintText(field);
  if (NOT_USERNAME_HINT.test(hints)) return false;
  return USERNAME_HINT.test(hints);
}

function usernameScore(field: LoginFieldDescriptor): number {
  const tokens = field.autocomplete.split(/\s+/);
  if (tokens.includes('username')) return 4;
  if (tokens.includes('email') || field.type === 'email') return 3;
  if (USERNAME_HINT.test(hintText(field))) return 2;
  return 1;
}

/** Runs of >=4 adjacent single-character inputs in one form: split OTP boxes. */
function findSplitOtp(fields: readonly LoginFieldDescriptor[]): number[] | undefined {
  let run: LoginFieldDescriptor[] = [];
  const flush = (): number[] | undefined => (run.length >= 4 && run.length <= 8 ? run.map((f) => f.index) : undefined);
  for (const field of fields) {
    const single = usable(field) && field.maxLength === 1 && (TEXTUAL_TYPES.has(field.type) || field.type === 'number' || field.type === 'password');
    const contiguous = run.length > 0 && field.index === run[run.length - 1].index + 1 && field.formIndex === run[0].formIndex;
    if (single && (run.length === 0 || contiguous)) {
      run.push(field);
      continue;
    }
    const found = flush();
    if (found) return found;
    run = single ? [field] : [];
  }
  return flush();
}

/**
 * Decide which inputs to fill. Handles:
 *  - classic username + password forms (username = best preceding textual field, same form preferred)
 *  - username-only first steps (requires a clear username/email signal; never a random text box)
 *  - password-only second steps
 *  - one-time-code fields (single or split boxes) when the item has a TOTP
 */
export function pickLoginFields(fields: readonly LoginFieldDescriptor[], options: { wantOtp: boolean }): LoginFieldPlan {
  const plan: LoginFieldPlan = {};
  const candidates = fields.filter(usable);

  const passwords = candidates.filter((field) => field.type === 'password' && !isOtpField(field) && field.maxLength !== 1);
  const current = passwords.find((field) => field.autocomplete.split(/\s+/).includes('current-password'));
  const notNew = passwords.find((field) => !field.autocomplete.split(/\s+/).includes('new-password'));
  const password = current || notNew || passwords[0];
  if (password) plan.passwordIndex = password.index;

  const textual = candidates.filter((field) => TEXTUAL_TYPES.has(field.type) && !isOtpField(field));
  if (password) {
    const preceding = textual.filter((field) => field.index < password.index);
    const sameForm = password.formIndex >= 0 ? preceding.filter((field) => field.formIndex === password.formIndex) : [];
    const pool = (sameForm.length > 0 ? sameForm : preceding).filter((field) => !NOT_USERNAME_HINT.test(hintText(field)) || usernameScore(field) >= 3);
    // Strongest signal wins; ties go to the field closest to the password.
    let best: LoginFieldDescriptor | undefined;
    for (const field of pool) {
      if (!best || usernameScore(field) > usernameScore(best) || (usernameScore(field) === usernameScore(best) && field.index > best.index)) {
        best = field;
      }
    }
    if (best) plan.usernameIndex = best.index;
  } else {
    const usernameish = textual.filter(isUsernameLike);
    let best: LoginFieldDescriptor | undefined;
    for (const field of usernameish) {
      if (!best || usernameScore(field) > usernameScore(best)) best = field;
    }
    if (best) plan.usernameIndex = best.index;
  }

  if (options.wantOtp) {
    const split = findSplitOtp(fields);
    if (split) {
      plan.otpIndices = split;
    } else {
      const otp = candidates.find((field) => isOtpField(field) && field.index !== plan.usernameIndex && field.index !== plan.passwordIndex);
      if (otp) plan.otpIndices = [otp.index];
    }
  }

  return plan;
}

// ---------------------------------------------------------------------------
// In-page scripts (evaluated in the guest via CDP Runtime.evaluate)
// ---------------------------------------------------------------------------

/**
 * Returns every <input> in document order, descending into open shadow roots.
 * Shared by the collector and the focuser so indices line up. Main frame only:
 * cross-origin iframes are deliberately never filled.
 */
const COLLECT_INPUTS_FN = `
function __buildCollectInputs() {
  var out = [];
  var walk = function (root) {
    var nodes = root.querySelectorAll('*');
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (node.tagName === 'INPUT') out.push(node);
      if (node.shadowRoot) walk(node.shadowRoot);
    }
  };
  walk(document);
  return out;
}`;

/** Expression returning { href, fields: LoginFieldDescriptor[] }. Reads no values. */
export const FIELD_COLLECTOR_SOURCE = `(function () {
  ${COLLECT_INPUTS_FN}
  var inputs = __buildCollectInputs();
  var forms = Array.prototype.slice.call(document.forms);
  var labelFor = function (el) {
    try {
      if (el.labels && el.labels.length) return (el.labels[0].innerText || '').trim().slice(0, 80);
    } catch (e) {}
    return '';
  };
  var isVisible = function (el) {
    if (el.type === 'hidden') return false;
    var rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    var style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && parseFloat(style.opacity || '1') > 0.05;
  };
  var fields = inputs.map(function (el, index) {
    return {
      index: index,
      type: String(el.getAttribute('type') || el.type || 'text').toLowerCase(),
      name: String(el.name || ''),
      id: String(el.id || ''),
      autocomplete: String(el.getAttribute('autocomplete') || '').toLowerCase(),
      placeholder: String(el.placeholder || ''),
      ariaLabel: String(el.getAttribute('aria-label') || ''),
      label: labelFor(el),
      inputMode: String(el.inputMode || ''),
      maxLength: typeof el.maxLength === 'number' ? el.maxLength : -1,
      formIndex: el.form ? forms.indexOf(el.form) : -1,
      visible: isVisible(el),
      disabled: !!el.disabled,
      readOnly: !!el.readOnly
    };
  });
  return { href: location.href, fields: fields };
})()`;

/** Expression that focuses input #index (if its type still matches) and selects its contents. */
export function buildFocusFieldSource(index: number, expectedType: string): string {
  return `(function () {
  ${COLLECT_INPUTS_FN}
  var el = __buildCollectInputs()[${Number(index)}];
  if (!el) return { ok: false, href: location.href, error: 'field-missing' };
  var type = String(el.getAttribute('type') || el.type || 'text').toLowerCase();
  if (type !== ${JSON.stringify(expectedType)}) return { ok: false, href: location.href, error: 'field-changed' };
  el.scrollIntoView({ block: 'center', inline: 'nearest' });
  el.focus();
  try { el.select(); } catch (e) {
    try { document.execCommand('selectAll'); } catch (e2) {}
  }
  return { ok: document.activeElement === el || (el.getRootNode && el.getRootNode().activeElement === el), href: location.href };
})()`;
}
