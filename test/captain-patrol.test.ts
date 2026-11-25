import assert from 'node:assert/strict';
import {
  CAPTAIN_STALL_MS,
  buildCaptainSystemPrompt,
  formatCrewUpdate,
  parseCrewUpdate,
  patrolEvents,
  type CaptainSessionSummary,
} from '../src/shared/utils/captain';

const now = Date.parse('2026-11-24T20:00:00Z');
const row = (id: string, over: Partial<CaptainSessionSummary> = {}): CaptainSessionSummary => ({
  id, title: id, harness: 'claude', model: 'claude-opus-5-5', column: 'idle', columnTitle: 'Idle',
  state: 'idle', lastActivityAgo: '5m', lastActivityAt: new Date(now - 5 * 60_000).toISOString(), ...over,
});
const pr = (n: number, extra: Partial<NonNullable<CaptainSessionSummary['pr']>> = {}) => ({ number: n, url: '', title: '', label: 'Open', checks: 'pending', ...extra });

let checks = 0;
const ok = (cond: unknown, msg: string) => { assert.ok(cond, msg); checks += 1; };

// First sweep only records a baseline: no burst of old news.
const first = patrolEvents(new Map(), [row('a', { column: 'blocked', pr: pr(1, { checks: 'failing' }) })], now);
ok(first.events.length === 0 && first.next.size === 1, 'first sweep is baseline only');

// Transitions fire once.
const failing = patrolEvents(new Map([['a', { column: 'review', prNumber: 1, prMerged: false, checks: 'pending', stalled: false }]]),
  [row('a', { column: 'blocked', pr: pr(1, { checks: 'failing' }) })], now);
ok(failing.events.length === 1 && failing.events[0].kind === 'pr-failing' && failing.events[0].detail === 'PR #1', 'checks → failing fires');
const steady = patrolEvents(failing.next, [row('a', { column: 'blocked', pr: pr(1, { checks: 'failing' }) })], now);
ok(steady.events.length === 0, 'steady failing does not re-fire');

const review = patrolEvents(new Map([['a', { column: 'review', prNumber: 1, prMerged: false, checks: 'passing', stalled: false }]]),
  [row('a', { column: 'blocked', pr: pr(1, { checks: 'passing', reviewDecision: 'CHANGES_REQUESTED' }) })], now);
ok(review.events[0]?.kind === 'pr-changes-requested', 'changes requested fires');

const ready = patrolEvents(new Map([['a', { column: 'review', prNumber: 1, prMerged: false, checks: 'pending', stalled: false }]]),
  [row('a', { column: 'ready', pr: pr(1, { checks: 'passing', reviewDecision: 'APPROVED' }) })], now);
ok(ready.events[0]?.kind === 'pr-ready', 'green and approved fires ready');

const merged = patrolEvents(ready.next, [row('a', { column: 'done', pr: pr(1, { label: 'Merged', checks: 'passing' }) })], now);
ok(merged.events.length === 1 && merged.events[0].kind === 'pr-merged', 'merge fires once (and nothing else)');

// A new PR on the same chat is new news.
const newPr = patrolEvents(failing.next, [row('a', { column: 'blocked', pr: pr(2, { checks: 'failing' }) })], now);
ok(newPr.events[0]?.kind === 'pr-failing' && newPr.events[0].detail === 'PR #2', 'a different PR failing fires');

// Stalled: crossing the idle threshold fires once; working or done chats never stall.
const quiet = new Date(now - CAPTAIN_STALL_MS - 60_000).toISOString();
const stall = patrolEvents(new Map([['b', { column: 'idle', prMerged: false, stalled: false }]]), [row('b', { lastActivityAt: quiet, lastActivityAgo: '3h' })], now);
ok(stall.events[0]?.kind === 'stalled', 'idle past threshold fires stalled');
ok(patrolEvents(stall.next, [row('b', { lastActivityAt: quiet })], now).events.length === 0, 'stalled fires once');
const done = patrolEvents(new Map([['c', { column: 'done', prMerged: true, prNumber: 3, stalled: false }]]),
  [row('c', { column: 'done', lastActivityAt: quiet, pr: pr(3, { label: 'Merged' }) })], now);
ok(done.events.length === 0, 'done chats never stall');

// Crew update text carries the patrol detail and still parses.
const text = formatCrewUpdate('Proj', [{ sessionId: 'a', title: 'Fix login', agent: 'claude', kind: 'pr-failing', detail: 'PR #1', at: now }], now);
ok(text.includes('PR checks started failing (PR #1)'), 'update names the PR');
ok(parseCrewUpdate(text)?.items[0]?.what === 'PR checks started failing (PR #1)', 'update parses for the UI');

// Prompt: proactive tools and memory.
const prompt = buildCaptainSystemPrompt({ projectName: 'Proj', projectPath: '/p', machineName: 'This Mac', hasTools: true, memory: '- Login fix: chat "Fix login" owns it' });
ok(prompt.includes('mcp__build-captain__start_session') && prompt.includes('mcp__build-captain__write_memory'), 'prompt lists new tools');
ok(prompt.includes('Login fix: chat "Fix login" owns it'), 'prompt carries memory');
ok(/Never merge/.test(prompt), 'prompt keeps the merge boundary');
console.log(`captain patrol: ${checks} checks pass`);

// Kickoff: a new Captain's first turn renders as a system row, not a "You" bubble.
import { formatCaptainKickoff as kick, parseCrewUpdate as parse2 } from '../src/shared/utils/captain';
const k = parse2(kick('AgentRun "OSS"'));
assert.ok(k && k.kickoff === true && k.chats === 0, 'kickoff parses as a kickoff crew row');
assert.ok(!parse2(formatCrewUpdate('P', [{ sessionId: 'a', title: 't', agent: 'claude', kind: 'finished', at: now }], now))?.kickoff, 'normal updates are not kickoffs');
console.log('captain kickoff: 2 checks pass');
