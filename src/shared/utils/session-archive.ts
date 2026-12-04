/**
 * Session auto-archive rules (pure; shared by main sweep, renderer filters and tests).
 *
 * `updatedAt` is NOT an activity signal — status changes and metadata edits bump it.
 * Main attaches `lastActivityAt` (real user/agent activity: transcript writes, native
 * thread timestamps) and the archive record (`archivedAt` / `unarchivedAt`) to every
 * listed session; these helpers only interpret them.
 */

export const ARCHIVE_AFTER_DAYS = 30;
export const ARCHIVE_AFTER_MS = ARCHIVE_AFTER_DAYS * 24 * 60 * 60 * 1000;

type DateLike = Date | string | number | null | undefined;

export function toMs(value: DateLike): number {
  if (value === null || value === undefined || value === '') return 0;
  const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

/** Latest of several timestamps as ISO, or undefined when none parse. */
export function latestIso(...values: DateLike[]): string | undefined {
  const ms = Math.max(0, ...values.map(toMs));
  return ms > 0 ? new Date(ms).toISOString() : undefined;
}

export interface ArchiveFields {
  updatedAt?: DateLike;
  lastActivityAt?: DateLike;
  archivedAt?: DateLike;
  unarchivedAt?: DateLike;
}

/** Best activity time: real activity when known, otherwise updatedAt (errs toward NOT archiving). */
export function activityMs(session: ArchiveFields): number {
  return toMs(session.lastActivityAt) || toMs(session.updatedAt);
}

/**
 * Archived = has an archive stamp that no later activity or manual unarchive supersedes.
 * New activity therefore un-archives automatically, with no extra write needed.
 */
export function isSessionArchived(session: ArchiveFields): boolean {
  const archived = toMs(session.archivedAt);
  if (!archived) return false;
  if (toMs(session.lastActivityAt) > archived) return false;
  if (toMs(session.unarchivedAt) >= archived) return false;
  return true;
}

export interface ArchiveCandidate extends ArchiveFields {
  id: string;
  role?: string;
  captainScope?: string;
  isStarred?: boolean;
}

export interface ArchiveContext {
  now: number;
  activeSessionId?: string | null;
  /** Streaming or waiting on a permission/question. */
  isBusy?: (sessionId: string) => boolean;
  /** Latest activity across the session's tab group (root + fork tabs), when known. */
  groupActivityMs?: number;
}

/** Should the sweep archive this session now? */
export function isArchiveEligible(session: ArchiveCandidate, ctx: ArchiveContext): boolean {
  if (isSessionArchived(session)) return false;
  // The project's own Captain stays for good; a mission Captain ages out like any chat.
  if (session.role === 'captain' && session.captainScope !== 'crew') return false;
  if (session.isStarred) return false;
  if (ctx.activeSessionId && session.id === ctx.activeSessionId) return false;
  if (ctx.isBusy?.(session.id)) return false;
  // A manual unarchive restarts the 30-day clock.
  const idleSince = Math.max(activityMs(session), toMs(session.unarchivedAt), ctx.groupActivityMs ?? 0);
  if (!idleSince) return false; // unknown age: never archive blind
  return ctx.now - idleSince >= ARCHIVE_AFTER_MS;
}

export interface ActivitySources {
  /** Activity Build recorded itself (transcript writes, native thread sync). */
  recorded?: DateLike;
  /** Native transcript/thread mtime from discovery (only when updatedAt came from discovery). */
  native?: DateLike;
  /** Last message timestamp in Build's own transcript (backfill). */
  transcriptLast?: DateLike;
}

/** Truthful last activity: the latest real signal; undefined when there is none. */
export function resolveLastActivity(sources: ActivitySources): string | undefined {
  return latestIso(sources.recorded, sources.native, sources.transcriptLast);
}
