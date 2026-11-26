import assert from 'node:assert/strict';
import {
  buildCaptainSystemPrompt,
  findRepeatNudge,
  formatCrewUpdate,
  nudgeSimilarity,
  patrolEvents,
  type CaptainSessionSummary,
} from '../src/shared/utils/captain';

const now = Date.parse('2026-11-25T22:00:00Z');
let checks = 0;
const ok = (cond: unknown, msg: string) => { assert.ok(cond, msg); checks += 1; };

// Repeat nudges: the same question reworded is caught; a different instruction is not.
const asked = 'What is blocking PR #3838 right now? Tell me exactly what you still need from AJ to deploy.';
const again = 'What is still blocking PR #3838? Tell me what you need from AJ to deploy it.';
const different = 'PR #11272 conflicts with main: merge origin/main, resolve run-monitor.html, rerun the gates.';
ok(nudgeSimilarity(asked, again) >= 0.5, `reworded question is similar (${nudgeSimilarity(asked, again).toFixed(2)})`);
ok(nudgeSimilarity(asked, different) < 0.5, 'different instruction is not similar');
ok(findRepeatNudge([{ body: asked, at: now - 2 * 3600_000 }], again, now)?.body === asked, 'repeat within a day is refused');
ok(findRepeatNudge([{ body: asked, at: now - 30 * 3600_000 }], again, now) === null, 'older than a day may be re-sent');
ok(findRepeatNudge([{ body: asked, at: now - 3600_000 }], different, now) === null, 'new instruction goes through');

// GitHub's mergeable UNKNOWN between two CONFLICTING sweeps is not a new conflict.
const row = (over: Partial<CaptainSessionSummary>): CaptainSessionSummary => ({
  id: 'a', title: 'a', harness: 'codex', model: 'codex:gpt', column: 'blocked', columnTitle: 'Blocked',
  state: 'idle', lastActivityAgo: '5m', lastActivityAt: new Date(now - 5 * 60_000).toISOString(), ...over,
});
const pr = (mergeable: string) => ({ number: 7, url: '', title: '', label: 'Open', checks: 'passing', mergeable });
const base = patrolEvents(new Map(), [row({ pr: pr('MERGEABLE') })], now).next;
const s1 = patrolEvents(base, [row({ pr: pr('CONFLICTING') })], now);
ok(s1.events[0]?.kind === 'pr-conflict', 'first conflict fires');
const s2 = patrolEvents(s1.next, [row({ pr: pr('UNKNOWN') })], now);
const s3 = patrolEvents(s2.next, [row({ pr: pr('CONFLICTING') })], now);
ok(s2.events.length === 0 && s3.events.length === 0, 'CONFLICTING → UNKNOWN → CONFLICTING does not re-fire');
const s4 = patrolEvents(s3.next, [row({ pr: pr('MERGEABLE') })], now);
const s5 = patrolEvents(s4.next, [row({ pr: pr('CONFLICTING') })], now);
ok(s5.events[0]?.kind === 'pr-conflict', 'a real new conflict after a clean state still fires');

// Crew update marks a turn that answered the Captain.
const update = formatCrewUpdate('P', [{ sessionId: 'a', title: 'Deploy', agent: 'codex', kind: 'finished', at: now, lastReply: 'Still waiting on AJ to merge.', answersCaptain: true }], now);
ok(update.includes('answered your last message'), 'answer to the Captain is flagged');
ok(update.includes("Don't repeat"), 'crew update asks not to repeat old Needs-you items');

const prompt = buildCaptainSystemPrompt({ projectName: 'P', projectPath: '/p', machineName: 'm', hasTools: true });
ok(/parked/.test(prompt) && /don't ask it again/.test(prompt), 'prompt teaches parking and read-before-ask');
ok(/no greeting, persona or sign-off/.test(prompt), 'prompt forbids persona preambles');

console.log(`captain repeat guards: ${checks} checks pass`);
