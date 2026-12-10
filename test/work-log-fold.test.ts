// npx tsx test/work-log-fold.test.ts
// A finished turn folds its remarks and tool calls into one "Worked for …" row; only the
// text after the last tool call (the final answer) stays visible, for every harness.
import assert from 'assert';
import { finalAnswerStart, workDuration } from '../src/shared/utils/work-log';
import type { ContentBlock, ToolCall } from '../src/shared/types';

const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const tool = (id: string): ContentBlock => ({ type: 'tool_use', toolCallId: id });

// Codex-style turn: remark, tools, remark, tools, final answer.
assert.equal(finalAnswerStart([text('Tracing the preview.'), tool('a'), tool('b'), text('Found the cause.'), tool('c'), text('Fixed: the iframe now runs scripts.')]), 5);

// Answer may span several blocks after the last tool.
assert.equal(finalAnswerStart([text('Looking.'), tool('a'), text('Part one.'), text('Part two.')]), 2);

// Nothing to fold: no tools, no remarks before the last tool, or no answer after it.
assert.equal(finalAnswerStart([text('Just an answer.')]), -1);
assert.equal(finalAnswerStart([tool('a'), tool('b'), text('Answer.')]), -1);
assert.equal(finalAnswerStart([text('Remark.'), tool('a')]), -1);
assert.equal(finalAnswerStart([text('Remark.'), tool('a'), text('   ')]), -1);
assert.equal(finalAnswerStart(undefined), -1);

const at = (iso: string) => new Date(iso);
const calls = [
  { id: 'a', name: 'Bash', input: {}, status: 'completed', startedAt: at('2026-12-10T10:00:00Z'), completedAt: at('2026-12-10T10:01:00Z') },
  { id: 'b', name: 'Read', input: {}, status: 'completed', startedAt: at('2026-12-10T10:03:00Z'), completedAt: at('2026-12-10T10:04:12Z') },
] as unknown as ToolCall[];
assert.equal(workDuration(calls), '4m 12s');
assert.equal(workDuration([]), undefined);

console.log('work log fold test passed');
