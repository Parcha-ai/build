// node -r ts-node/register/transpile-only test/session-mru.test.ts
import assert from 'node:assert/strict';
import type { Session } from '../src/shared/types';
import { switcherOrder, touchMru } from '../src/renderer/utils/session-mru';

const s = (id: string, day: number, extra: object = {}) =>
  ({ id, updatedAt: `2026-12-${String(day).padStart(2, '0')}T00:00:00Z`, ...extra }) as unknown as Session;

assert.deepEqual(touchMru(['a', 'b', 'c'], 'c'), ['c', 'a', 'b']);
const same = ['a', 'b'];
assert.equal(touchMru(same, 'a'), same, 'no change when already first');
assert.equal(touchMru(Array.from({ length: 40 }, (_, i) => `x${i}`), 'new').length, 40);

// The bug: the current chat was 15th by update time, so Ctrl+Tab picked a stranger.
const all = [s('busy', 25), s('fork', 24, { parentSessionId: 'busy' }), s('prev', 2), s('now', 1), s('old', 3, { archivedAt: '2026-12-10T00:00:00Z' })];
assert.deepEqual(switcherOrder(all, ['now', 'prev'], 'now'), ['now', 'prev', 'busy']);
assert.equal(switcherOrder(all, ['prev', 'now'], 'now')[0], 'now', 'the current chat is always first');
assert.deepEqual(switcherOrder(all, ['now', 'gone', 'old', 'fork'], 'now'), ['now', 'fork', 'busy', 'prev'], 'deleted and archived drop out; a visited fork stays');
assert.equal(switcherOrder(Array.from({ length: 232 }, (_, i) => s(`n${i}`, 1)), [], 'n200').length, 9);
assert.equal(switcherOrder(all, [], null)[0], 'busy');
console.log('session-mru: 8 checks passed');
