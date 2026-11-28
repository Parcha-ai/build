import { codexForkName, codexResumeFailureAction, CODEX_BUSY_MAX_RETRIES } from '../src/shared/utils/codex-resume';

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
if (failed) process.exit(1);
