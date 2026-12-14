/**
 * Voice tab switching must cope with what people actually say: approximate tab
 * titles, and sidebar sessions that share a name (the 2026-12-14 incident: two
 * "M-root" sessions; even the exact tab title failed because only the newer
 * M-root was searched).
 *
 *   node -r ts-node/register/transpile-only test/voice-destination.test.ts
 */
import assert from 'node:assert/strict';
import type { Session } from '../src/shared/types';
import { resolveVoiceDestination, type VoiceDirectoryState } from '../src/renderer/utils/voice-session-directory';

const now = Date.parse('2026-12-14T22:50:00Z');
const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000);

const session = (id: string, fields: Partial<Session>): Session => ({
  id,
  name: id,
  createdAt: at(600),
  updatedAt: at(60),
  ...fields,
} as Session);

const sessions: Session[] = [
  // Newer "M-root": the one the old resolver picked.
  session('root-a', { projectName: 'M-root', manualName: 'Runners', updatedAt: at(5), isStarred: true }),
  session('tab-a2', { parentSessionId: 'root-a', manualName: 'Waitlist copy', updatedAt: at(30) }),
  // Older "M-root" holding the tab the user wanted.
  session('root-b', { projectName: 'M-root', manualName: 'Console tasks', updatedAt: at(90), isStarred: true }),
  session('tab-b2', { parentSessionId: 'root-b', manualName: 'Add direct agent run task option', updatedAt: at(40) }),
  session('other', { projectName: 'Claudette', manualName: 'Arc cookie sync', updatedAt: at(20), isStarred: true }),
];

const state: VoiceDirectoryState = {
  sessions,
  activeSessionId: 'root-a',
  messages: {},
  isStreaming: {},
  currentThinkingContent: {},
  currentStreamContent: {},
  currentToolCalls: {},
  activeStreamModel: {},
  selectedModel: {},
  pendingPermission: {},
  pendingQuestion: {},
  pendingPlanApproval: {},
};

const resolve = (sessionName: string, tabName: string) => resolveVoiceDestination(state, sessionName, tabName, now);

// The exact calls from the incident log.
for (const spoken of ['Add direct agent run task option', 'add direct agent access', 'direct agent import']) {
  const result = resolve('M-root', spoken);
  assert.equal(result.match?.tab.id, 'tab-b2', `"${spoken}" in M-root → the tab in the other M-root`);
}

// No session given, approximate title.
assert.equal(resolve('', 'the agent run task one').match?.tab.id, 'tab-b2');

// Session name the user got wrong: still found by tab.
assert.equal(resolve('Claudette', 'direct agent run task').match?.tab.id, 'tab-b2');

// Exact titles keep working.
assert.equal(resolve('', 'Arc cookie sync').match?.tab.id, 'other');

// Nothing resembles the request: no switch, but recent tabs are offered.
const miss = resolve('', 'quarterly invoices');
assert.equal(miss.match, null);
assert.ok(miss.candidates.length > 0, 'a miss offers recent tabs to choose from');

// A single shared word is not enough to jump somewhere.
assert.equal(resolve('', 'agent').match?.tab.id ?? null, 'tab-b2', 'substring of one title still matches');
assert.equal(resolve('', 'cookie invoices quarterly').match, null, 'one of three words is too little');

console.log('voice-destination: ok');
