/**
 * A Build chat's own Claude transcript is also found by discovery (under its
 * SDK session id). That mirror must not count as "another chat in the same
 * folder", or the chat loses its PR status (shared-checkout).
 *
 *   node -r ts-node/register/transpile-only test/checkout-mirrors.test.ts
 */
import assert from 'node:assert/strict';
import { withoutOwnTranscriptMirrors } from '../src/shared/utils/factory-columns';

let checks = 0;
const same = (actual: unknown, expected: unknown, msg: string) => { assert.deepEqual(actual, expected, msg); checks += 1; };
const ids = (list: Array<{ id: string }>) => list.map((s) => s.id);

type S = { id: string; sdkSessionId?: string; relatedSessionIds?: string[] };
const agent: S = { id: 'build-agent' };
const captain: S = { id: 'build-captain' };
const resumed: S = { id: 'build-resumed', sdkSessionId: 'sdk-resumed' };
const related: S = { id: 'build-related', relatedSessionIds: ['sdk-old'] };
const mappings = { 'build-agent': 'sdk-agent', 'build-captain': 'sdk-captain', 'build-new': 'new' };

const discovered: S[] = [
  { id: 'sdk-agent' },        // the agent's own transcript
  { id: 'sdk-captain' },      // the Captain's own transcript, in the project folder
  { id: 'sdk-resumed' },      // matched by the chat's stored sdkSessionId
  { id: 'sdk-old' },          // matched by relatedSessionIds
  { id: 'mirror-x', sdkSessionId: 'sdk-agent' }, // a mirror that names the SDK id in a field
  { id: 'cli-chat' },         // a real other conversation (started in a terminal)
];

same(ids(withoutOwnTranscriptMirrors([agent, captain, resumed, related], discovered, mappings)), ['cli-chat'],
  'only a transcript no Build chat owns counts as another chat');
same(ids(withoutOwnTranscriptMirrors([], discovered, {})), ids(discovered), 'no Build chats: every discovered transcript counts');
same(ids(withoutOwnTranscriptMirrors([agent], discovered)), ids(discovered), 'without the SDK mapping nothing is matched by guesswork');
same(ids(withoutOwnTranscriptMirrors([agent], [{ id: 'build-agent' }], {})), [], 'a mirror stored under the chat\'s own id is dropped');

console.log(`checkout mirrors: ${checks} checks passed`);
