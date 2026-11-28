import { mapSessionsToProjects, sidebarActivityMs } from '../src/shared/utils/session-project-map';
import type { Session } from '../src/shared/types';

let failed = 0;
function eq(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) { failed++; console.error(`FAIL ${name}: got ${a}, want ${e}`); } else console.log(`ok ${name}`);
}

const chat = (id: string, updatedAt: string, lastActivityAt?: string, createdAt = '2026-11-01T00:00:00Z'): Session => ({
  id, name: id, createdAt: new Date(createdAt), updatedAt: new Date(updatedAt), lastActivityAt,
} as unknown as Session);

// "opened" was just clicked (updatedAt bumped by the edit) but nobody has talked in it since Nov 20.
// "noSignal" has no recorded activity and was also just edited: it must not jump to the top.
const sessions = [
  chat('opened', '2026-11-27T10:00:00Z', '2026-11-20T00:00:00Z'),
  chat('busy', '2026-11-26T00:00:00Z', '2026-11-26T00:00:00Z'),
  chat('noSignal', '2026-11-27T11:00:00Z', undefined, '2026-11-22T00:00:00Z'),
];
eq('orders by real activity, never by updatedAt',
  mapSessionsToProjects(sessions, null).standalone.map(s => s.id),
  ['busy', 'noSignal', 'opened']);
eq('no activity falls back to createdAt', sidebarActivityMs(sessions[2]), Date.parse('2026-11-22T00:00:00Z'));
eq('bad dates sort last', sidebarActivityMs({ lastActivityAt: 'nope', createdAt: undefined as any }), 0);

if (failed) process.exit(1);
