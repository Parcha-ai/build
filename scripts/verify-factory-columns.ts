import assert from 'assert';
import type { BoardPullRequest } from '../src/shared/types';
import { parseBoardPullRequest } from '../src/shared/utils/pull-request-status';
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

console.log('factory columns verifier passed');
