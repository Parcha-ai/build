import { codexForkName, codexResumeFailureAction, CODEX_BUSY_MAX_RETRIES, isOtherThreadStart, strayThreadNeedsCatchUp } from '../src/shared/utils/codex-resume';

let failed = 0;
function eq(name: string, actual: unknown, expected: unknown) {
  if (actual !== expected) { failed++; console.error(`FAIL ${name}: got ${actual}, want ${expected}`); } else console.log(`ok ${name}`);
}
const busy = 'thread 01a214cc-bad8-7611-9a85-132096b8198a already has an active writer';
eq('busy thread retries first', codexResumeFailureAction(busy, 0, true), 'retry');
eq('busy thread fails after retries, never forks', codexResumeFailureAction(busy, CODEX_BUSY_MAX_RETRIES, true), 'fail');
eq('busy Build-own thread also never forks', codexResumeFailureAction(busy, CODEX_BUSY_MAX_RETRIES, false), 'fail');
eq('missing Build-own thread starts fresh', codexResumeFailureAction('thread not found', 0, false), 'start-fresh');
eq('missing imported thread fails', codexResumeFailureAction('thread not found', 0, true), 'fail');
eq('other error on Build-own thread keeps old fallback', codexResumeFailureAction('socket hang up', 0, false), 'start-fresh');
eq('other error on imported thread fails', codexResumeFailureAction('socket hang up', 0, true), 'fail');
eq('fork is named after its chat', codexForkName('Fix AgentRun MCP address'), 'Fix AgentRun MCP address (old Build fork)');
eq('nameless fork still gets a name', codexForkName('  '), 'Untitled chat (old Build fork)');
const root = '01a1fa6d-9ec8-7460-b6fc-0da41d8c90e1';
const child = '01a22b3a-4a2f-71d0-99ec-ff04810e1b25';
eq('delegated agent thread/started is not the chat thread', isOtherThreadStart('thread/started', { thread: { id: child } }, root), true);
eq('root thread/started is kept', isOtherThreadStart('thread/started', { thread: { id: root } }, root), false);
eq('other notifications are not thread starts', isOtherThreadStart('item/completed', { threadId: child }, root), false);
eq('stray delegated thread needs no catch-up', strayThreadNeedsCatchUp(child, root), false);
eq('stray thread with no recorded turn needs no catch-up', strayThreadNeedsCatchUp(child, undefined), false);
eq('thread a turn really ran on needs catch-up', strayThreadNeedsCatchUp(child, child), true);
if (failed) process.exit(1);
