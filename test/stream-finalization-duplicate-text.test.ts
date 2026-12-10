// npx tsx test/stream-finalization-duplicate-text.test.ts
// An agy answer ends with "\n"; the renderer's live text block keeps it while
// main's finalized block is trimmed. The finished message must hold the text once.
import assert from 'assert';
import { buildCompletedStreamMessage } from '../src/shared/utils/stream-finalization';
import type { ChatMessage, ContentBlock } from '../src/shared/types';

const answer = 'Which page did the input box disappear on?\n\n- Run page\n- Build chat\n\nNext: reply with the page URL.';
const tool: ContentBlock = { type: 'tool_use', toolCallId: 'agy-1' } as ContentBlock;

const fromMain: ChatMessage = {
  id: 'final-1',
  role: 'assistant',
  content: answer,
  timestamp: new Date(),
  harness: 'antigravity',
  contentBlocks: [tool, { type: 'text', text: answer }],
};
const liveBlocks: ContentBlock[] = [tool, { type: 'text', text: `${answer}\n` }];

const merged = buildCompletedStreamMessage({ message: fromMain, content: `${answer}\n`, contentBlocks: liveBlocks, model: 'antigravity:gemini-4-neon-xhigh' });
const textBlocks = (merged.contentBlocks || []).filter((b) => b.type === 'text');
assert.equal(textBlocks.length, 1, `expected one text block, got ${textBlocks.length}`);
assert.equal((merged.contentBlocks || []).filter((b) => b.type === 'tool_use').length, 1);

// Genuinely different text blocks (commentary, then the answer) must both survive.
const twoParts = buildCompletedStreamMessage({
  message: { ...fromMain, contentBlocks: [{ type: 'text', text: 'Checking the run page.' }, tool, { type: 'text', text: answer }] },
  content: answer,
  contentBlocks: [{ type: 'text', text: 'Checking the run page.\n' }, tool, { type: 'text', text: answer }],
});
assert.equal((twoParts.contentBlocks || []).filter((b) => b.type === 'text').length, 2);

console.log('stream finalization duplicate-text test passed');
