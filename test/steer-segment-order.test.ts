// npx tsx test/steer-segment-order.test.ts
// Steering a running Codex/Antigravity turn closes off the output streamed so far
// as its own message. The harness still reports the whole turn at
// message_complete, so the final message must hold only post-steer output, and a
// reload must keep [prompt] → [pre-steer output] → [steer] → [post-steer output].
import assert from 'assert';
import {
  appendStreamSegmentCut,
  buildCompletedStreamMessage,
  buildStreamSegmentMessage,
  emptyStreamSegmentCut,
  stripSegmentedOutput,
} from '../src/shared/utils/stream-finalization';
import { mergeRecoveredStreamMessages } from '../src/shared/utils/message-recovery';
import type { ChatMessage, ContentBlock, ToolCall } from '../src/shared/types';

const pre = 'Looking at the repo layout first. ';
const post = 'Switching to the API tests as you asked.';
const tool: ToolCall = { id: 'tool-1', name: 'Bash', input: { command: 'ls' }, status: 'completed' } as ToolCall;
const preBlocks: ContentBlock[] = [{ type: 'text', text: pre }, { type: 'tool_use', toolCallId: tool.id }];

// Segment cut at the steer: tools-only/partial output must not get the
// "agent stopped after tool activity" fallback text.
const toolOnly = buildStreamSegmentMessage({ id: 'seg-0', content: '', toolCalls: [tool], contentBlocks: [{ type: 'tool_use', toolCallId: tool.id }], model: 'codex:gpt-5' });
assert.strictEqual(toolOnly.content, '');
assert.strictEqual(toolOnly.harness, 'codex');
const segment = buildStreamSegmentMessage({ id: 'seg-1', content: pre, toolCalls: [tool], contentBlocks: preBlocks, model: 'antigravity:gemini-3-pro' });
assert.strictEqual(segment.harness, 'antigravity');
assert.strictEqual(segment.content, pre.trim());

// Codex/AGY report the whole turn text at message_complete.
const cut = appendStreamSegmentCut(emptyStreamSegmentCut(), { content: pre, toolCalls: [tool], contentBlocks: preBlocks });
const harnessFinal: ChatMessage = { id: 'codex-result', role: 'assistant', content: pre + post, timestamp: new Date(), harness: 'codex', toolCalls: [tool], contentBlocks: [...preBlocks, { type: 'text', text: post }] };
const stripped = stripSegmentedOutput(harnessFinal, cut)!;
assert.strictEqual(stripped.content, post);
assert.strictEqual(stripped.toolCalls, undefined, 'pre-steer tool calls stay with the segment');
assert.deepStrictEqual(stripped.contentBlocks, [{ type: 'text', text: post }]);

const final = buildCompletedStreamMessage({ message: stripped, content: post, contentBlocks: [{ type: 'text', text: post }], model: 'codex:gpt-5' });
assert.strictEqual(final.content, post, 'final message must not repeat pre-steer text');
assert.ok(!final.content.includes(pre.trim()));

// Without stripping, selectCompletedContent would pick the whole turn (the bug).
const unstripped = buildCompletedStreamMessage({ message: harnessFinal, content: post, model: 'codex:gpt-5' });
assert.ok(unstripped.content.includes(pre.trim()), 'sanity: unstripped final duplicates the segment');

// A harness that only reports the post-steer text is left alone.
assert.strictEqual(stripSegmentedOutput({ ...harnessFinal, content: post }, cut)!.content, post);
// Whitespace drift between streamed and reported text still strips.
assert.strictEqual(stripSegmentedOutput({ ...harnessFinal, content: `${pre.trim()}${post}` }, cut)!.content, post);
// No cut: untouched.
assert.strictEqual(stripSegmentedOutput(harnessFinal, emptyStreamSegmentCut()), harnessFinal);

// Two steers accumulate.
const cut2 = appendStreamSegmentCut(cut, { content: 'Middle part. ' });
assert.strictEqual(stripSegmentedOutput({ ...harnessFinal, content: `${pre}Middle part. ${post}` }, cut2)!.content, post);

// Reload ordering: segment ts < steer ts < final ts.
const t0 = Date.parse('2026-12-11T10:00:00Z');
const transcript: ChatMessage[] = [
  { id: 'u1', role: 'user', content: 'Audit the repo', timestamp: new Date(t0), harness: 'codex' },
  { ...segment, harness: 'codex', timestamp: new Date(t0 + 5_000) },
  { id: 'steer-1', role: 'user', content: 'Actually focus on the API tests', timestamp: new Date(t0 + 5_001), harness: 'codex' },
  { ...final, id: 'final', timestamp: new Date(t0 + 20_000) },
];
const recovered: ChatMessage[] = [{ ...final, id: 'final', timestamp: new Date(t0 + 20_000) }];
const merged = mergeRecoveredStreamMessages(transcript, recovered);
assert.deepStrictEqual(merged.map((m) => m.id), ['u1', 'seg-1', 'steer-1', 'final']);

// No steer (every Claude turn): the empty cut is a no-op and a normal turn's
// final message holds its text once, whether or not backend and stream agree.
const path = '/home/ubuntu/.codex/skills/autoship/SKILL.md';
const plain: ChatMessage = { id: 'sdk', role: 'assistant', content: path, timestamp: new Date(), harness: 'claude' };
assert.strictEqual(stripSegmentedOutput(plain, emptyStreamSegmentCut()), plain);
for (const [backend, streamed] of [[path, path], [path, ''], ['', path], [`${path}\n`, path]]) {
  const done = buildCompletedStreamMessage({ message: stripSegmentedOutput({ ...plain, content: backend }, emptyStreamSegmentCut()), content: streamed, contentBlocks: [{ type: 'text', text: streamed || backend }], model: 'claude-sonnet-5-5' });
  assert.strictEqual(done.content.trim(), path, `no-steer finalization must not double: ${JSON.stringify([backend, streamed])}`);
  assert.strictEqual(done.contentBlocks?.filter((b) => b.type === 'text').length, 1);
}

console.log('steer-segment-order: ok');
