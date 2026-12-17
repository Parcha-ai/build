/**
 * Copy button at the end of each agent response: which message carries it and
 * what text it copies.
 *
 *   node -r ts-node/register/transpile-only test/response-copy.test.ts
 */
import assert from 'node:assert/strict';
import { getResponseCopyTargets, assistantMessageText } from '../src/renderer/utils/response-copy';

type M = { id: string; role: 'user' | 'assistant' | 'system'; content: string; contentBlocks?: Array<{ type: string; text?: string }> };
const u = (id: string, content = 'q'): M => ({ id, role: 'user', content });
const a = (id: string, content: string, contentBlocks?: M['contentBlocks']): M => ({ id, role: 'assistant', content, contentBlocks });
const targets = (messages: M[], inProgress = false) =>
  Object.fromEntries(getResponseCopyTargets(messages as never, { inProgress }));

// One button per response, on its last text message, copying the whole response.
assert.deepEqual(
  targets([u('u1'), a('a1', 'Looking.'), a('a2', ''), a('a3', 'Found it.'), u('u2'), a('a4', 'Done.')]),
  { a3: 'Looking.\n\nFound it.', a4: 'Done.' },
);

// A trailing tool-only message doesn't steal the button from the last text.
assert.deepEqual(targets([u('u1'), a('a1', 'Answer'), a('a2', '   ')]), { a1: 'Answer' });

// Responses with no text at all get no button; user messages never do.
assert.deepEqual(targets([u('u1'), a('a1', ''), u('u2')]), {});

// While streaming, the unfinished trailing response has no button; earlier ones keep theirs.
assert.deepEqual(targets([u('u1'), a('a1', 'Old'), u('u2'), a('a2', 'Partial')], true), { a1: 'Old' });

// System rows don't split or join responses.
assert.deepEqual(
  targets([u('u1'), a('a1', 'One'), { id: 's1', role: 'system', content: 'setup' }, a('a2', 'Two')]),
  { a2: 'One\n\nTwo' },
);

// Text blocks win over raw content (what the bubble renders); content is the fallback.
assert.equal(assistantMessageText({ content: 'raw', contentBlocks: [{ type: 'text', text: 'Shown ' }, { type: 'tool_use' }, { type: 'text', text: 'text' }] } as never), 'Shown text');
assert.equal(assistantMessageText({ content: '  raw only ', contentBlocks: [{ type: 'tool_use' }] } as never), 'raw only');

console.log('response-copy: 7 checks passed');
