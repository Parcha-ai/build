import assert from 'assert';
import {
  ARCHIVE_AFTER_MS,
  activityMs,
  isArchiveEligible,
  isSessionArchived,
  latestIso,
  resolveLastActivity,
  toMs,
} from '../src/shared/utils/session-archive';

const DAY = 24 * 60 * 60 * 1000;
const now = Date.parse('2026-11-22T12:00:00Z');
const ago = (days: number) => new Date(now - days * DAY).toISOString();
const ctx = { now };

// --- Eligibility -----------------------------------------------------------
assert.equal(isArchiveEligible({ id: 'a', lastActivityAt: ago(31) }, ctx), true, '31 days idle archives');
assert.equal(isArchiveEligible({ id: 'a', lastActivityAt: ago(29) }, ctx), false, '29 days idle stays');
assert.equal(isArchiveEligible({ id: 'a', lastActivityAt: new Date(now - ARCHIVE_AFTER_MS).toISOString() }, ctx), true, 'exactly 30 days archives');
assert.equal(isArchiveEligible({ id: 'a', lastActivityAt: ago(60), isStarred: true }, ctx), false, 'pinned chats never archive');
assert.equal(isArchiveEligible({ id: 'a', lastActivityAt: ago(60), role: 'captain' }, ctx), false, 'Captains never archive');
assert.equal(isArchiveEligible({ id: 'a', lastActivityAt: ago(60) }, { now, activeSessionId: 'a' }), false, 'the open chat never archives');
assert.equal(isArchiveEligible({ id: 'a', lastActivityAt: ago(60) }, { now, isBusy: (id) => id === 'a' }), false, 'busy (streaming / waiting on you) never archives');
assert.equal(isArchiveEligible({ id: 'a', lastActivityAt: ago(60) }, { now, groupActivityMs: now - 2 * DAY }), false, 'a recently used fork tab keeps the group');
assert.equal(isArchiveEligible({ id: 'a' }, ctx), false, 'unknown age never archives blind');
assert.equal(isArchiveEligible({ id: 'a', lastActivityAt: ago(90), archivedAt: ago(10) }, ctx), false, 'already archived is not re-archived');

// updatedAt is only a fallback, and errs toward NOT archiving when it is newer.
assert.equal(isArchiveEligible({ id: 'a', updatedAt: ago(2) }, ctx), false, 'fallback: recent updatedAt keeps it');
assert.equal(isArchiveEligible({ id: 'a', updatedAt: ago(2), lastActivityAt: ago(45) }, ctx), true, 'real activity wins over a bumped updatedAt');
assert.equal(activityMs({ updatedAt: ago(2), lastActivityAt: ago(45) }), toMs(ago(45)));

// --- Archived state and auto-unarchive -------------------------------------
assert.equal(isSessionArchived({ archivedAt: ago(5), lastActivityAt: ago(40) }), true, 'archived after its last activity');
assert.equal(isSessionArchived({ archivedAt: ago(5), lastActivityAt: ago(1) }), false, 'new activity un-archives automatically');
assert.equal(isSessionArchived({ archivedAt: ago(5), lastActivityAt: ago(40), unarchivedAt: ago(2) }), false, 'manual unarchive wins');
assert.equal(isSessionArchived({ archivedAt: ago(1), unarchivedAt: ago(5), lastActivityAt: ago(40) }), true, 're-archived after an older unarchive');
assert.equal(isSessionArchived({ lastActivityAt: ago(400) }), false, 'no stamp: not archived');

// A manual unarchive restarts the 30-day clock.
assert.equal(isArchiveEligible({ id: 'a', lastActivityAt: ago(90), archivedAt: ago(20), unarchivedAt: ago(10) }, ctx), false, 'unarchived 10 days ago stays');
assert.equal(isArchiveEligible({ id: 'a', lastActivityAt: ago(90), archivedAt: ago(40), unarchivedAt: ago(31) }, ctx), true, 'unarchived 31 days ago re-archives');

// --- Backfill precedence ---------------------------------------------------
assert.equal(resolveLastActivity({}), undefined, 'no truthful source → undefined (caller falls back to updatedAt)');
assert.equal(resolveLastActivity({ transcriptLast: ago(40) }), ago(40));
assert.equal(resolveLastActivity({ recorded: ago(3), transcriptLast: ago(40) }), ago(3), 'latest truthful source wins');
assert.equal(resolveLastActivity({ recorded: ago(50), native: ago(4) }), ago(4), 'native thread mtime counts');
assert.equal(latestIso('not a date', undefined, null), undefined);
assert.equal(toMs(new Date(now)), now);

console.log('session archive verifier passed');
