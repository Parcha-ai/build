import assert from 'assert';
import type { BoardPullRequest } from '../src/shared/types';
import { latestReferencedPullRequest, parseBoardPullRequest } from '../src/shared/utils/pull-request-status';
import { dedupeSessionsByConversation, isStalePullRequestForSession } from '../src/shared/utils/factory-columns';
import {
  FACTORY_COLUMNS,
  deriveFactoryColumn,
  isFactorySessionActive,
  prUnavailableLabel,
  type FactoryColumnInput,
} from '../src/renderer/utils/factory-columns';

const idle: FactoryColumnInput = {
  isStreaming: false,
  activity: undefined,
  hasPendingPermission: false,
  hasPendingQuestion: false,
  pr: null,
};

function pr(overrides: Partial<BoardPullRequest> = {}): BoardPullRequest {
  return {
    number: 42,
    url: 'https://github.com/acme/app/pull/42',
    title: 'Ship it',
    lifecycle: 'iterating',
    checks: 'none',
    state: 'OPEN',
    isDraft: false,
    ...overrides,
  };
}

// No PR fallbacks
assert.equal(deriveFactoryColumn(idle), 'idle');
assert.equal(deriveFactoryColumn({ ...idle, isStreaming: true }), 'working');
assert.equal(deriveFactoryColumn({ ...idle, activity: 'active' }), 'working');

// Needs you outranks everything, including merged PRs and streaming
assert.equal(deriveFactoryColumn({ ...idle, hasPendingPermission: true, isStreaming: true }), 'needs-you');
assert.equal(deriveFactoryColumn({ ...idle, hasPendingQuestion: true, pr: pr({ state: 'MERGED' }) }), 'needs-you');
assert.equal(deriveFactoryColumn({ ...idle, activity: 'waiting' }), 'needs-you');

// PR state is the source of truth once a PR exists (streaming does not move it)
assert.equal(deriveFactoryColumn({ ...idle, pr: pr() }), 'review');
assert.equal(deriveFactoryColumn({ ...idle, isStreaming: true, pr: pr() }), 'review');
assert.equal(deriveFactoryColumn({ ...idle, pr: pr({ isDraft: true, lifecycle: 'draft' }) }), 'review');
assert.equal(deriveFactoryColumn({ ...idle, pr: pr({ checks: 'pending', reviewDecision: 'APPROVED' }) }), 'review');
assert.equal(deriveFactoryColumn({ ...idle, pr: pr({ reviewDecision: 'REVIEW_REQUIRED', checks: 'passing' }) }), 'review');

assert.equal(deriveFactoryColumn({ ...idle, pr: pr({ reviewDecision: 'CHANGES_REQUESTED' }) }), 'blocked');
assert.equal(deriveFactoryColumn({ ...idle, pr: pr({ checks: 'failing', reviewDecision: 'APPROVED' }) }), 'blocked');
assert.equal(deriveFactoryColumn({ ...idle, pr: pr({ mergeable: 'CONFLICTING' }) }), 'blocked');
assert.equal(deriveFactoryColumn({ ...idle, pr: pr({ mergeStateStatus: 'DIRTY' }) }), 'blocked');

assert.equal(deriveFactoryColumn({ ...idle, pr: pr({ reviewDecision: 'APPROVED', checks: 'passing' }) }), 'ready');
assert.equal(deriveFactoryColumn({ ...idle, pr: pr({ reviewDecision: 'APPROVED', checks: 'none' }) }), 'ready');
assert.equal(deriveFactoryColumn({ ...idle, pr: pr({ mergeStateStatus: 'CLEAN', checks: 'passing' }) }), 'ready');
assert.equal(deriveFactoryColumn({ ...idle, pr: pr({ reviewDecision: 'APPROVED', isDraft: true }) }), 'review');

assert.equal(deriveFactoryColumn({ ...idle, pr: pr({ state: 'MERGED', checks: 'failing' }) }), 'done');
assert.equal(deriveFactoryColumn({ ...idle, isStreaming: true, pr: pr({ state: 'CLOSED' }) }), 'closed');

// Every derived id is a real column, and column ids are unique
const ids = FACTORY_COLUMNS.map((c) => c.id);
assert.equal(new Set(ids).size, ids.length);
for (const id of ['needs-you', 'working', 'idle', 'review', 'blocked', 'ready', 'done', 'closed']) {
  assert.ok(ids.includes(id as never), `missing column ${id}`);
}

// Active filter
const now = Date.parse('2026-11-20T12:00:00Z');
const base = { isStreaming: false, activity: undefined, hasPendingPermission: false, hasPendingQuestion: false };
assert.equal(isFactorySessionActive({ ...base, updatedAt: '2026-11-19T12:00:00Z' }, now), true);
assert.equal(isFactorySessionActive({ ...base, updatedAt: '2026-11-01T12:00:00Z' }, now), false);
assert.equal(isFactorySessionActive({ ...base, isStreaming: true, updatedAt: '2025-01-01T00:00:00Z' }, now), true);
assert.equal(isFactorySessionActive({ ...base, hasPendingQuestion: true, updatedAt: undefined }, now), true);
assert.equal(isFactorySessionActive({ ...base, updatedAt: 'garbage' }, now), false);

// gh output parsing (any state)
const merged = parseBoardPullRequest(JSON.stringify([{
  number: 10, url: 'https://github.com/a/b/pull/10', title: 'x', isDraft: false,
  reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'UNKNOWN', state: 'MERGED',
  mergedAt: '2026-09-29T00:34:07Z', statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SKIPPED' }],
}]));
assert.ok(merged);
assert.equal(merged!.state, 'MERGED');
assert.equal(merged!.mergedAt, '2026-09-29T00:34:07Z');
assert.equal(deriveFactoryColumn({ ...idle, pr: merged }), 'done');
assert.equal(parseBoardPullRequest('[]'), null);
assert.equal(parseBoardPullRequest('not json'), null);
assert.equal(parseBoardPullRequest(JSON.stringify([{ number: 1, url: 'u', title: 't', state: 'weird' }]))!.state, 'OPEN');

// Unavailable labels
assert.equal(prUnavailableLabel({ available: true, pr: null, fetchedAt: 0 }), 'No PR');
assert.equal(prUnavailableLabel({ available: false, reason: 'gh-unavailable', pr: null, fetchedAt: 0 }), 'No PR info');
assert.equal(prUnavailableLabel({ available: false, reason: 'no-branch', branch: 'main', pr: null, fetchedAt: 0 }), 'Default branch');

assert.equal(prUnavailableLabel({ available: false, reason: 'no-branch', branch: 'HEAD', pr: null, fetchedAt: 0 }), 'Detached HEAD');
assert.equal(prUnavailableLabel({ available: false, reason: 'no-repo', pr: null, fetchedAt: 0 }), 'No repo');

// A branch PR merged before the chat started (aj/design-refresh PR #10, merged 2026-09-29) is stale for a 2026-11-20 chat.
assert.equal(isStalePullRequestForSession({ state: 'MERGED', mergedAt: '2026-09-29T00:34:07Z' }, '2026-11-20T10:00:00Z'), true);
assert.equal(isStalePullRequestForSession({ state: 'MERGED', mergedAt: '2026-11-21T00:00:00Z' }, '2026-11-20T10:00:00Z'), false);
assert.equal(isStalePullRequestForSession({ state: 'CLOSED', closedAt: '2026-01-01T00:00:00Z' }, new Date('2026-02-01')), true);
assert.equal(isStalePullRequestForSession({ state: 'OPEN' }, '2026-11-20T10:00:00Z'), false);
assert.equal(isStalePullRequestForSession({ state: 'MERGED' }, '2026-11-20T10:00:00Z'), false, 'no timestamp → keep');

// The PR a chat itself linked beats its stored branch (5a5558ef: recorded on
// aj/console-provider-icons, shipped #3414 from aj/agent-sync-move).
const transcript = [
  'see https://github.com/Parcha-ai/agentrun/pull/3401 first',
  'example https://github.com/acme/console/pull/8',
  'shipped https://github.com/Parcha-ai/agentrun/pull/3414 merged as 9d682206',
  'unrelated https://github.com/example/untrusted/pull/999',
].join('\n');
assert.equal(latestReferencedPullRequest(transcript, 'Parcha-ai/agentrun'), 3414);
assert.equal(latestReferencedPullRequest(transcript, 'parcha-ai/AgentRun'), 3414, 'repo match is case-insensitive');
assert.equal(latestReferencedPullRequest(transcript, 'other/repo'), null);
assert.equal(latestReferencedPullRequest('no links here', 'Parcha-ai/agentrun'), null);
assert.equal(latestReferencedPullRequest(transcript, null), null);
// A referenced PR merged after an import-time createdAt is not stale; one merged before the chat is.
assert.equal(isStalePullRequestForSession({ state: 'MERGED', mergedAt: '2026-11-22T09:11:18Z' }, '2026-11-19T20:03:41Z'), false);
// head branch flows through the board parser
assert.equal(parseBoardPullRequest(JSON.stringify([{ number: 3414, url: 'u', title: 't', state: 'MERGED', mergedAt: '2026-11-22T09:11:18Z', headRefName: 'aj/agent-sync-move' }]))?.headRefName, 'aj/agent-sync-move');
assert.equal(parseBoardPullRequest('[null]'), null, 'gh pr view with empty output');

// One card per conversation: a discovery mirror and the Build-owned chat on the same thread.
const m = { host: 'm', username: 'ubuntu', port: 22 } as any;
const owned = { id: '7b6cca18', remoteHarness: 'codex', remoteNativeSessionId: '01a1ff1d', sshConfig: m, updatedAt: new Date('2026-11-22T07:20:43Z') };
const mirror = { id: 'remote-020b4cc9', remoteHarness: 'codex', remoteNativeSessionId: '01a1ff1d', sshConfig: m, updatedAt: new Date('2026-11-22T07:20:44Z') };
const other = { id: 'bb888afb', remoteHarness: 'codex', remoteNativeSessionId: '01a1ebe5', sshConfig: m, updatedAt: new Date('2026-11-22T07:41:08Z') };
const local = { id: 'local-1', updatedAt: new Date() };
assert.deepEqual(dedupeSessionsByConversation([mirror, owned, other, local] as any[]).map((s) => s.id), ['7b6cca18', 'bb888afb', 'local-1']);
// Two mirrors of one thread (no owner): keep the most recent.
const mirror2 = { ...mirror, id: 'remote-aaaa', updatedAt: new Date('2026-11-23T00:00:00Z') };
assert.deepEqual(dedupeSessionsByConversation([mirror, mirror2] as any[]).map((s) => s.id), ['remote-aaaa']);
// Same native id on different hosts is not a duplicate.
const otherHost = { ...mirror, id: 'remote-bbbb', sshConfig: { host: 'n', username: 'ubuntu', port: 22 } };
assert.equal(dedupeSessionsByConversation([mirror, otherHost] as any[]).length, 2);

console.log('factory columns verifier passed');
