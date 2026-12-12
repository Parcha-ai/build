// npx tsx test/chat-media-and-thinking-line.test.ts
// Markdown images pointing at files (local or on an SSH host) route through build-media://,
// and the live thinking row shows only the newest reasoning line.
import assert from 'assert';
import { chatMediaSrc, isChatVideoPath, parseChatMediaUrl } from '../src/shared/utils/chat-media';
import { latestThinkingLine } from '../src/shared/utils/thinking-line';

const remote = '/home/ubuntu/.codex/visualizations/2026/12/07/x/annualized revenue.mp4';
const url = chatMediaSrc(remote, 'sess-1')!;
assert.ok(url.startsWith('build-media://file/?'));
assert.deepStrictEqual(parseChatMediaUrl(url), { filePath: remote, sessionId: 'sess-1' });
assert.strictEqual(isChatVideoPath(remote), true);
assert.strictEqual(isChatVideoPath('/a/chart.png'), false);
assert.deepStrictEqual(parseChatMediaUrl(chatMediaSrc('file:///Users/aj/a%20b.png')!), { filePath: '/Users/aj/a b.png', sessionId: undefined });
assert.strictEqual(chatMediaSrc('https://x.com/a.png'), 'https://x.com/a.png');
assert.strictEqual(chatMediaSrc('data:image/png;base64,AA'), 'data:image/png;base64,AA');
assert.strictEqual(chatMediaSrc('/etc/passwd'), '/etc/passwd', 'non-media files are not proxied');
assert.ok(chatMediaSrc('out/chart.png', 's')!.startsWith('build-media://'), 'relative paths resolve against the worktree');

assert.strictEqual(latestThinkingLine('**Planning**\n\nChecking the timing curve\n\n'), 'Checking the timing curve');
assert.strictEqual(latestThinkingLine('- first\n- `second` step'), 'second step');
assert.strictEqual(latestThinkingLine(''), '');
assert.strictEqual(latestThinkingLine('x'.repeat(200), 20).length, 20);
console.log('chat-media-and-thinking-line: ok');

import { thinkingStreamTail } from '../src/shared/utils/thinking-line';
assert.strictEqual(thinkingStreamTail('**Plan**\n\n- check timing\n- fix pacing'), 'Plan · check timing · fix pacing');
const tail = thinkingStreamTail(('word '.repeat(100)) + 'newest thought', 60);
assert.ok(tail.endsWith('newest thought') && tail.length <= 60 && !tail.startsWith(' '));
console.log('thinking stream tail: ok');

// Marquee window: prefix-stable while streaming, start jumps in steps.
import { thinkingMarqueeWindow } from '../src/shared/utils/thinking-line';
assert.deepStrictEqual(thinkingMarqueeWindow('**Plan**\n- a'), { text: 'Plan · a', start: 0 });
const w1 = thinkingMarqueeWindow('x'.repeat(1300), 1200, 400);
const w2 = thinkingMarqueeWindow('x'.repeat(1350), 1200, 400);
assert.strictEqual(w1.start, w2.start);
assert.ok(w2.text.startsWith(w1.text));
assert.ok(w1.text.length >= 800 && w1.text.length <= 1200);
console.log('thinking marquee window: ok');
