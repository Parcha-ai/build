// npx tsx test/antigravity-acp.test.ts
// Runs the real ACP driver script (what SSH hosts run inside the detached bridge)
// against a fake `agy acp`, then feeds its output through AcpStreamTranslator.
import assert from 'assert';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ACP_DRIVER_SCRIPT, AcpStreamTranslator, buildAcpDriverInput, buildAcpSteerInput, buildAgyAcpArgs, type AcpDriverConfig } from '../src/shared/utils/antigravity-acp';

const fake = path.join(__dirname, 'fixtures', 'fake-agy-acp.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-test-'));

function run(scenario: string, config: Partial<AcpDriverConfig>, extraInput = '') {
  const logFile = path.join(dir, `${scenario}-${Math.random()}.log`);
  fs.writeFileSync(logFile, '');
  const full: AcpDriverConfig = { prompt: 'hello', cwd: dir, permissions: { mode: 'auto' }, ...config };
  const res = spawnSync(process.execPath, ['-e', ACP_DRIVER_SCRIPT, '--', process.execPath, fake, ...buildAgyAcpArgs(full.permissions)], {
    input: buildAcpDriverInput(full) + extraInput,
    env: { ...process.env, FAKE_AGY_SCENARIO: scenario, FAKE_AGY_LOG: logFile },
    timeout: 15000,
    encoding: 'utf8',
  });
  const sent = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const t = new AcpStreamTranslator('m');
  const events = res.stdout.split('\n').filter(Boolean).flatMap((l) => t.translate(JSON.parse(l)));
  return { res, sent, events, t };
}

// Resumed turn, auto mode: history replay dropped, risky command rejected, model switched.
{
  const { res, sent, events, t } = run('ok', { resumeSessionId: 'S1', modelSlug: 'gemini-4-carbon-high' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.deepStrictEqual(sent.filter((m) => m.method).map((m) => m.method), ['initialize', 'session/resume', 'session/set_model', 'session/prompt']);
  assert.strictEqual(sent.find((m) => m.method === 'session/prompt').params.prompt[0].text, 'hello');
  assert.deepStrictEqual(sent.find((m) => m.id === 900).result, { outcome: { outcome: 'selected', optionId: 'no' } });
  const text = events.filter((e) => e.type === 'text_delta').map((e) => (e as { content: string }).content).join('');
  assert.strictEqual(text, 'Looking.\n\nDone.');
  assert.ok(!text.includes('OLD HISTORY'));
  assert.ok(events.some((e) => e.type === 'thinking_delta'));
  const use = events.find((e) => e.type === 'tool_use') as { toolCall: { name: string; input: Record<string, unknown> } };
  assert.strictEqual(use.toolCall.name, 'Bash');
  assert.strictEqual(use.toolCall.input.command, 'rm -rf build');
  const result = events.find((e) => e.type === 'tool_result') as { toolCall: { result: string } };
  assert.strictEqual(result.toolCall.result, 'removed');
  const done = events[events.length - 1] as { type: string; usage?: { totalTokens?: number; cacheReadTokens?: number } };
  assert.strictEqual(done.type, 'message_complete');
  assert.strictEqual(done.usage?.totalTokens, 12);
  assert.strictEqual(done.usage?.cacheReadTokens, 4);
  assert.strictEqual(t.sessionId, 'S1');
}

// Bypass mode approves; new session; no set_model when it already matches.
{
  const { res, sent } = run('ok', { permissions: { skipPermissions: true }, modelSlug: 'gemini-4-neon-high' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.deepStrictEqual(sent.filter((m) => m.method).map((m) => m.method), ['initialize', 'session/new', 'session/prompt']);
  assert.deepStrictEqual(sent.find((m) => m.id === 900).result, { outcome: { outcome: 'selected', optionId: 'yes' } });
  assert.deepStrictEqual(buildAgyAcpArgs({ skipPermissions: true }), ['acp', '--dangerously-skip-permissions']);
}

// A system prompt goes to agy's own on new and resumed sessions; older agy gets it before the prompt.
for (const resumeSessionId of [undefined, 'S1']) {
  const method = resumeSessionId ? 'session/resume' : 'session/new';
  const text = (sent: Array<{ method?: string; params: { prompt: Array<{ text: string }> } }>) => sent.find((m) => m.method === 'session/prompt')!.params.prompt[0].text;
  const now = run('system-prompt', { resumeSessionId, systemPrompt: 'You are the Captain' }).sent;
  assert.deepStrictEqual(now.find((m) => m.method === method).params._meta, { antigravity: { systemPrompt: { append: 'You are the Captain' } } });
  assert.strictEqual(text(now), 'hello');
  const old = run('ok', { resumeSessionId, systemPrompt: 'You are the Captain' }).sent;
  assert.strictEqual(old.find((m) => m.method === method).params._meta, undefined);
  assert.strictEqual(text(old), '<system_instructions>\nYou are the Captain\n</system_instructions>\n\nhello');
}

// Unresumable conversation → error worded so streamMessage restarts fresh.
{
  const { res, events } = run('bad-resume', { resumeSessionId: 'gone' });
  assert.strictEqual(res.status, 1);
  const err = events.find((e) => e.type === 'error') as { error: string; stage: string };
  assert.strictEqual(err.stage, 'load');
  assert.ok(/conversation/i.test(err.error) && /failed to (?:load|resume)/i.test(err.error), err.error);
}

// Not signed in → auth error text surfaces.
{
  const { events } = run('auth', {});
  assert.ok(events.some((e) => e.type === 'error' && /Authentication required/.test(e.error)));
}

// agy dies mid-turn → turn ends with an explicit error, not silence.
{
  const { res, events } = run('crash', {});
  assert.strictEqual(res.status, 1);
  const err = events.find((e) => e.type === 'error') as { error: string };
  assert.ok(/exited before finishing the turn \(exit code 3\)/.test(err.error), err.error);
}



// Plan mode is set natively; an unknown model falls back with a visible notice.
{
  const { res, sent, events } = run('ok', { permissions: { mode: 'plan' }, modelSlug: 'nope' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.deepStrictEqual(sent.filter((m) => m.method).map((m) => m.method), ['initialize', 'session/new', 'session/set_model', 'session/set_mode', 'session/prompt']);
  assert.strictEqual(sent.find((m) => m.method === 'session/set_mode').params.modeId, 'plan');
  assert.ok(events.some((e) => e.type === 'thinking_delta' && /no model "nope".*gemini-4-neon-high/.test(e.content)));
}

// Steering: a second prompt supersedes the first; the turn ends on the newest one only.
{
  const { res, sent, events } = run('steer', { permissions: { skipPermissions: true } }, buildAcpSteerInput('change of plan'));
  assert.strictEqual(res.status, 0, res.stderr);
  const prompts = sent.filter((m) => m.method === 'session/prompt').map((m) => m.params.prompt[0].text);
  assert.deepStrictEqual(prompts, ['hello', 'change of plan']);
  const text = events.filter((e) => e.type === 'text_delta').map((e) => (e as { content: string }).content).join('');
  assert.strictEqual(text, 'Working\n\nSTEERED');
  const completes = events.filter((e) => e.type === 'message_complete');
  assert.strictEqual(completes.length, 1);
}

// Local turns evaluate the same driver source in-process.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const factory = require('vm').runInThisContext(require('../src/shared/utils/antigravity-acp').ACP_DRIVER_SOURCE);
assert.strictEqual(typeof factory, 'function');
fs.rmSync(dir, { recursive: true, force: true });
console.log('antigravity-acp: ok');
