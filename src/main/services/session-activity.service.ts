/**
 * Real session activity + archive records, kept OUTSIDE the session objects.
 *
 * Why separate keys: `updatedAt` is bumped by status/metadata writes, session records
 * are pruned/re-created by discovery, and discovered chats have no stored record at all.
 * Keys in the sessions store:
 *   sessionActivity.<id> = ISO time of the latest real user/agent activity
 *   sessionArchive.<id>  = { archivedAt?, unarchivedAt? }
 */
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CachedStore } from '../cached-store';
import { getSessionStoreName } from '../store-names';
import { toMs } from '../../shared/utils/session-archive';

export interface ArchiveRecord { archivedAt?: string; unarchivedAt?: string }

/** Ignore activity bumps smaller than this to avoid store churn while streaming. */
const ACTIVITY_WRITE_GRANULARITY_MS = 30_000;
/** Timestamps in the future (clock skew, bad data) are clamped to now. */
const FUTURE_TOLERANCE_MS = 5 * 60_000;

let storeInstance: any = null;
let storeUnavailable = false;
/** In-memory stand-in when electron-store cannot open (plain-Node verify scripts). */
const memoryStore = (() => {
  const data: Record<string, any> = {};
  const walk = (key: string, create: boolean) => {
    const parts = key.split('.');
    let node: any = data;
    for (const part of parts.slice(0, -1)) {
      if (node[part] === undefined) { if (!create) return { node: undefined, leaf: '' }; node[part] = {}; }
      node = node[part];
    }
    return { node, leaf: parts[parts.length - 1] };
  };
  return {
    get: (key: string) => { const { node, leaf } = walk(key, false); return node?.[leaf]; },
    set: (key: string, value: unknown) => { const { node, leaf } = walk(key, true); node[leaf] = value; },
  };
})();
const store = (): any => {
  if (storeInstance) return storeInstance;
  if (storeUnavailable) return memoryStore;
  try {
    storeInstance = new CachedStore({ name: getSessionStoreName() });
    return storeInstance;
  } catch {
    storeUnavailable = true;
    return memoryStore;
  }
};

/** Emits 'unarchived' (sessionId) when new activity supersedes an archive stamp. */
export const sessionActivityEvents = new EventEmitter();

export function getRecordedActivity(sessionId: string): string | undefined {
  const value = store().get(`sessionActivity.${sessionId}`);
  return typeof value === 'string' ? value : undefined;
}

export function getAllRecordedActivity(): Record<string, string> {
  return (store().get('sessionActivity') || {}) as Record<string, string>;
}

export function getAllArchiveRecords(): Record<string, ArchiveRecord> {
  return (store().get('sessionArchive') || {}) as Record<string, ArchiveRecord>;
}

/**
 * Record real activity at `at` (defaults to now). Only moves forward. When it passes an
 * archive stamp the session is unarchived and listeners refresh the session list.
 */
export function noteSessionActivity(sessionId: string, at?: Date | string | number): void {
  if (!sessionId) return;
  const now = Date.now();
  let ms = at === undefined ? now : toMs(at);
  if (!ms) return;
  if (ms > now + FUTURE_TOLERANCE_MS) ms = now;
  const previous = toMs(getRecordedActivity(sessionId));
  if (ms <= previous + ACTIVITY_WRITE_GRANULARITY_MS) return;
  store().set(`sessionActivity.${sessionId}`, new Date(ms).toISOString());
  const archive = store().get(`sessionArchive.${sessionId}`) as ArchiveRecord | undefined;
  if (archive?.archivedAt && ms > toMs(archive.archivedAt) && toMs(archive.unarchivedAt) < toMs(archive.archivedAt)) {
    console.log(`[Archive] ${sessionId.slice(0, 8)} unarchived by new activity`);
    sessionActivityEvents.emit('unarchived', sessionId);
  }
}

/** Latest timestamp among transcript entries (for writers that pass many at once). */
export function noteTranscriptEntriesActivity(sessionId: string, entries: Array<{ timestamp?: string }>): void {
  let latest = 0;
  for (const entry of entries) latest = Math.max(latest, toMs(entry?.timestamp));
  if (latest) noteSessionActivity(sessionId, latest);
}

export function setSessionArchived(sessionId: string, archived: boolean): ArchiveRecord {
  const current = (store().get(`sessionArchive.${sessionId}`) || {}) as ArchiveRecord;
  const now = new Date().toISOString();
  const next: ArchiveRecord = archived ? { ...current, archivedAt: now } : { ...current, unarchivedAt: now };
  store().set(`sessionArchive.${sessionId}`, next);
  return next;
}

// ---------------------------------------------------------------------------
// Backfill: last message time from Build's own transcript (~/.build/transcripts)
// ---------------------------------------------------------------------------

const TRANSCRIPT_DIR = path.join(os.homedir(), '.build', 'transcripts');
const TAIL_BYTES = 64 * 1024;

/** Timestamp of the last parseable entry in a session's Build transcript, if any. */
export async function readTranscriptLastTimestamp(sessionId: string): Promise<string | undefined> {
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const file = path.join(TRANSCRIPT_DIR, `${safe}.jsonl`);
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(file, 'r');
    const { size } = await handle.stat();
    if (size === 0) return undefined;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n').filter(Boolean).reverse();
    let latest = 0;
    for (const line of lines) {
      try { latest = Math.max(latest, toMs(JSON.parse(line)?.timestamp)); } catch { /* partial first line */ }
    }
    return latest ? new Date(latest).toISOString() : undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * One pass per launch for sessions with no recorded activity: take the last transcript
 * message time. Sessions without a transcript keep falling back to updatedAt.
 */
export async function backfillSessionActivity(sessionIds: string[]): Promise<{ filled: number; missing: number }> {
  const recorded = getAllRecordedActivity();
  const todo = sessionIds.filter((id) => !recorded[id]);
  let filled = 0;
  for (let i = 0; i < todo.length; i += 25) {
    const batch = todo.slice(i, i + 25);
    const results = await Promise.all(batch.map(async (id) => [id, await readTranscriptLastTimestamp(id)] as const));
    for (const [id, at] of results) {
      if (at) { noteSessionActivity(id, at); filled++; }
    }
  }
  return { filled, missing: todo.length - filled };
}
