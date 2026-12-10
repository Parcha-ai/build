// npx tsx test/codex-turn-order.test.ts
// A Codex turn rebuilt from Codex's own history keeps its remarks and tool calls in order,
// so the finished turn folds into "Worked for …" with only the final answer showing.
// Chats imported before this get the ordered copy on their next sync.
import assert from 'assert';
import { codexTurnsToTranscript, mergeNativeCodexTranscript } from '../src/main/services/codex-thread-mapping';
import { finalAnswerStart } from '../src/shared/utils/work-log';
import type { ContentBlock } from '../src/shared/types';

const thread = {
  id: 't1',
  model: 'gpt-6-sol',
  turns: [{
    id: 'turn1',
    startedAt: 1_800_000_000,
    completedAt: 1_800_000_300,
    items: [
      { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'Fix the preview' }] },
      { type: 'agentMessage', id: 'a1', text: "I'll trace the HTML preview." },
      { type: 'commandExecution', id: 'c1', command: 'rg iframe', aggregatedOutput: 'x' },
      { type: 'agentMessage', id: 'a2', text: 'The viewer strips scripts.' },
      { type: 'fileChange', id: 'f1', changes: [{ path: 'a.tsx', diff: '+1' }] },
      { type: 'agentMessage', id: 'a3', text: 'Fixed: the preview now runs its scripts in a sandbox.' },
    ],
  }],
};

const entries = codexTurnsToTranscript(thread);
const assistant = entries.find((e) => e.role === 'assistant')!;
const blocks = assistant.contentBlocks as ContentBlock[];
assert.deepEqual(blocks.map((b) => b.type), ['text', 'tool_use', 'text', 'tool_use', 'text']);
assert.equal(blocks[1].toolCallId, 'c1');
assert.equal(finalAnswerStart(blocks), 4);
assert.ok(assistant.content.includes('The viewer strips scripts.'), 'content still holds every remark (search, dedup)');

// An older import of the same turn had no blocks: the sync replaces it with the ordered copy.
const oldBuild = entries.map((e) => (e.role === 'assistant' ? { ...e, contentBlocks: undefined } : e));
const merged = mergeNativeCodexTranscript(oldBuild, entries);
assert.ok(merged, 'an unordered import is refreshed');
assert.ok((merged!.find((e) => e.role === 'assistant')!.contentBlocks || []).length === 5);
// Already ordered: nothing to do.
assert.equal(mergeNativeCodexTranscript(entries, entries), null);

console.log('codex turn order test passed');

// The saved content joins remarks with blank lines; the blocks hold the same text, so none
// of it may render a second time below the answer.
import { getUnrenderedMessageContent } from '../src/shared/utils/message-rendering';
assert.equal(getUnrenderedMessageContent(assistant.content, blocks), '');
assert.equal(getUnrenderedMessageContent('Shown.\n\nNot shown anywhere.', [{ type: 'text', text: 'Shown.' }]), 'Not shown anywhere.');
console.log('no duplicate content test passed');
