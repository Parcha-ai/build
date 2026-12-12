/**
 * Arc sync: one setting for the whole app (pure helpers).
 *
 * Build has several browser cookie jars: the shared one behind every chat's
 * browser tabs and windows, Q's (ChatGPT) and the Calendar panel's (Google).
 * A sync copies the chosen Arc profile's sign-ins into all of them at once, so
 * it never has to be repeated per chat or per panel.
 */
import { Q_PANEL_PARTITION } from '../constants/dot';
import { SHARED_BROWSER_PARTITION } from './browser-partition';

export interface ArcSyncTarget {
  id: 'browser' | 'q' | 'calendar';
  label: string;
  /** Electron session partition that holds the cookie jar. */
  partition: string;
  /** Only cookies for these sites (and their subdomains) go into this jar. Absent: all sites. */
  hostSuffixes?: string[];
}

export const CALENDAR_PARTITION = 'persist:google-calendar';

/** Every Build browser cookie jar an Arc sync fills. */
export const ARC_SYNC_TARGETS: ArcSyncTarget[] = [
  { id: 'browser', label: 'Browser tabs', partition: SHARED_BROWSER_PARTITION },
  // Single-purpose panels only take the sign-in they need.
  { id: 'q', label: 'Q', partition: Q_PANEL_PARTITION, hostSuffixes: ['chatgpt.com', 'openai.com'] },
  { id: 'calendar', label: 'Calendar', partition: CALENDAR_PARTITION, hostSuffixes: ['google.com'] },
];

/** `hostKey` is Chromium's cookie host: "example.com" or ".example.com". */
export function hostMatchesSuffixes(hostKey: string, suffixes: string[] | undefined): boolean {
  if (!suffixes?.length) return true;
  const host = hostKey.replace(/^\./, '').toLowerCase();
  return suffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/** Background syncs: on launch, on a timer, and when a Build window gets focus. */
export const ARC_SYNC_STARTUP_DELAY_MS = 20_000;
export const ARC_SYNC_INTERVAL_MS = 15 * 60_000;
/** A focus-triggered sync runs at most this often. */
export const ARC_SYNC_FOCUS_THROTTLE_MS = 2 * 60_000;

export interface ArcAutoSyncInput {
  profileId?: string;
  auto: boolean;
  syncing: boolean;
  /** Set when a sync failed in a way that will fail again (Keychain denied, Arc data gone). */
  paused?: boolean;
  lastAttemptAt?: number;
}

/**
 * Should a background sync run now? Never before AJ has picked a profile with
 * a manual sync (that is also when macOS asks for Keychain access), and not
 * while paused: retrying a denied Keychain request would raise the prompt on a loop.
 */
export function shouldAutoSync(input: ArcAutoSyncInput, now: number, minGapMs: number): boolean {
  if (!input.profileId || !input.auto || input.syncing || input.paused) return false;
  return !input.lastAttemptAt || now - input.lastAttemptAt >= minGapMs;
}

/**
 * The shortest wait before the next background sync. Without a cursor (an Arc
 * cookie database too old to have last_update_utc) every background sync is a
 * full copy, so a focus-triggered one must not run more often than the timer.
 */
export function autoSyncMinGap(hasCursor: boolean, requestedGapMs: number): number {
  return hasCursor ? requestedGapMs : Math.max(requestedGapMs, ARC_SYNC_INTERVAL_MS / 2);
}

/**
 * Failures that repeat until AJ does something (allow Keychain access, pick
 * another profile). A busy cookie database is not one: the next sync retries.
 */
export function arcErrorPausesAutoSync(message: string): boolean {
  return /Safe Storage access was denied|was not found on this Mac|no longer available|macOS only|Invalid Arc profile/i.test(message);
}

/** Chromium's last_update_utc cursor is a decimal microsecond count; anything else means "sync everything". */
export function normalizeArcCursor(value: unknown): string | undefined {
  return typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) ? value : undefined;
}

/** The newer of two cursors (decimal strings). */
export function laterArcCursor(a: string | undefined, b: string | undefined): string | undefined {
  const x = normalizeArcCursor(a);
  const y = normalizeArcCursor(b);
  if (!x) return y;
  if (!y) return x;
  return BigInt(x) >= BigInt(y) ? x : y;
}
