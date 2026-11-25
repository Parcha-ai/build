import assert from 'node:assert/strict';
import { mergeNativeCodexTranscript } from '../src/main/services/codex-thread-mapping';

const e = (id: string, role: 'user' | 'assistant', content: string, ts: string, harness = 'codex') =>
  ({ id, role, content, timestamp: `2026-11-2${ts}Z`, harness });

// Build sent one turn (its own ids); later turns happened in the Codex app.
const build = [
  e('msg-1', 'user', "what's teh latest", '0T06:33:39'),
  e('b-2', 'assistant', 'Sir, agentrun.ai is serving the new homepage.', '0T06:35:00'),
];
const native = [
  e('codex-u1', 'user', "what's teh latest", '0T06:33:40'),
  e('codex-turn-1', 'assistant', 'Sir, agentrun.ai is serving the new homepage.', '0T06:35:01'),
  e('codex-u2', 'user', 'ship the readme alignment', '5T06:20:00'),
  e('codex-turn-2', 'assistant', 'Shipped: PR #91 merged.', '5T06:23:38'),
];
const merged = mergeNativeCodexTranscript(build, native)!;
assert.ok(merged, 'newer Codex turns trigger a merge');
assert.deepEqual(merged.map((m) => m.content), [
  "what's teh latest", 'Sir, agentrun.ai is serving the new homepage.', 'ship the readme alignment', 'Shipped: PR #91 merged.',
], 'no duplicates; Codex-app turns appended in order');

// Nothing new → no rewrite.
assert.equal(mergeNativeCodexTranscript(native, native), null);
assert.equal(mergeNativeCodexTranscript(build, []), null);

// Build-only turns (another harness in a mixed chat) survive, slotted by time.
const mixed = [...build, e('c-1', 'assistant', 'Claude here: reviewed it.', '1T10:00:00', 'claude')];
const kept = mergeNativeCodexTranscript(mixed, native)!;
assert.deepEqual(kept.map((m) => m.content), [
  "what's teh latest", 'Sir, agentrun.ai is serving the new homepage.', 'Claude here: reviewed it.', 'ship the readme alignment', 'Shipped: PR #91 merged.',
]);

// Build user turns carrying an injected preamble still match the native copy.
const withPreamble = [e('msg-9', 'user', '<mission_control_policy>x</mission_control_policy>\n\nship the readme alignment', '5T06:20:00')];
assert.ok(!mergeNativeCodexTranscript([...build, ...withPreamble], native)!.some((m) => m.content.includes('mission_control_policy')), 'preamble copy dedupes against native');
console.log('codex transcript merge: 5 checks pass');
