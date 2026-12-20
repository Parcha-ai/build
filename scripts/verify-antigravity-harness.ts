/**
 * Verifies the pure Antigravity CLI (agy) harness logic: model catalogue,
 * `agy models` parsing, legacy gemini:* migration, permission → flag mapping,
 * argv/stdin construction and the stream-json → Build event translator.
 *
 * Run: npx tsx scripts/verify-antigravity-harness.ts
 */
import assert from 'node:assert/strict';
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ANTIGRAVITY_FALLBACK_MODELS,
  AgyStreamTranslator,
  antigravitySlugFromModel,
  buildAgyArgs,
  buildAgyStdinMessage,
  isAgyAuthRequiredOutput,
  migrateLegacyGeminiModel,
  parseAgyModelsOutput,
  permissionModeToAgyFlags,
  type AgyStreamLine,
  extractAgyLoginUrl,
  normaliseAgyLoginCode,
} from '../src/shared/utils/antigravity';
import { formatModelLabel } from '../src/shared/utils/model-labels';
import { supportsEffortLevel } from '../src/shared/utils/model-capabilities';
import { harnessFromModel } from '../src/shared/utils/message-recovery';
import { translateHarnessPolicy } from '../src/main/services/harness-policy.service';
import { getHarnessCapabilities } from '../src/main/services/harness-capabilities';

// --- catalogue -------------------------------------------------------------
assert.ok(ANTIGRAVITY_FALLBACK_MODELS.length >= 10);
assert.ok(ANTIGRAVITY_FALLBACK_MODELS.every((m) => m.id === `antigravity:${m.slug}`));
assert.ok(ANTIGRAVITY_FALLBACK_MODELS.some((m) => m.id === ANTIGRAVITY_DEFAULT_MODEL));
assert.equal(new Set(ANTIGRAVITY_FALLBACK_MODELS.map((m) => m.id)).size, ANTIGRAVITY_FALLBACK_MODELS.length, 'no duplicate ids');

// `agy models` output as documented (agy 1.5.x)
const modelsOutput = [
  'Fetching available models...',
  'gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)',
  'gemini-4-neon-high             Gemini 4 Neon (High)',
  'gemini-pro-orchestrator        Orchestrator (Carbon)',
  'gemini-3.8-flash-medium        Gemini 3.8 Flash (Medium)',
  '...',
  '',
].join('\n');
// agy 1.5.32 prints one tab between the columns (real output, Dec 2026).
const tabbed = parseAgyModelsOutput('Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\ngemini-helium-xhigh\tGemini Helium (XHigh)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n');
assert.deepEqual(tabbed.map((m) => m.slug), ['gemini-4-neon-high', 'gemini-helium-xhigh'], 'tab-separated rows parse; Claude rows are skipped');
assert.ok(ANTIGRAVITY_FALLBACK_MODELS.some((m) => m.slug === 'gemini-helium-high'), 'Helium is in the fallback catalogue');
// Retired slugs keep their label but run on their replacement.
assert.equal(antigravitySlugFromModel('antigravity:gemini-4-argon-high'), 'gemini-4-carbon-high');
assert.equal(antigravitySlugFromModel('antigravity:gemini-3.8-flash-medium'), 'gemini-4-hydrogen-low');
assert.equal(formatModelLabel('antigravity:gemini-4-argon-high'), 'Gemini 4 Argon (High)');
assert.ok(!ANTIGRAVITY_FALLBACK_MODELS.some((m) => /argon|3\.8-flash|3\.1-pro/.test(m.slug)), 'retired models are not offered');
const parsed = parseAgyModelsOutput(modelsOutput);
assert.deepEqual(parsed.map((m) => m.slug), ['gemini-4-neon-xhigh', 'gemini-4-neon-high', 'gemini-pro-orchestrator', 'gemini-3.8-flash-medium']);
assert.equal(parsed[1].id, 'antigravity:gemini-4-neon-high');
assert.equal(parsed[1].name, 'Gemini 4 Neon (High)');
assert.deepEqual(parseAgyModelsOutput('Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.\n'), []);

// auth detection (real strings from agy 1.5.13 before sign-in)
assert.ok(isAgyAuthRequiredOutput('Authentication required. Please visit the URL to log in:'));
assert.ok(isAgyAuthRequiredOutput('Error: Please sign in to view available models.'));
assert.ok(isAgyAuthRequiredOutput('error: authentication failed or timed out'));
assert.ok(!isAgyAuthRequiredOutput('{"event":"init"}'));

// --- labels / capabilities / harness --------------------------------------
assert.equal(formatModelLabel('antigravity:gemini-4-neon-high'), 'Gemini 4 Neon (High)');
assert.equal(formatModelLabel('antigravity:gemini-pro-orchestrator'), 'Orchestrator (Carbon)');
assert.equal(formatModelLabel('antigravity:gemini-3.7-flash-medium'), 'Gemini 3.7 Flash (Medium)', 'unknown slug falls back to generic label + effort');
assert.equal(supportsEffortLevel('antigravity:gemini-4-neon-high', 'max'), false);
assert.equal(supportsEffortLevel('antigravity:gemini-4-neon-high', 'high'), true);
assert.equal(harnessFromModel('antigravity:gemini-4-neon-high'), 'antigravity');
assert.equal(harnessFromModel('gemini:gemini-3.5-flash'), 'antigravity', 'retired Gemini CLI ids run on Antigravity');
assert.equal(getHarnessCapabilities('antigravity').supportsMultiTurn, true);
assert.equal(antigravitySlugFromModel('antigravity:gemini-4-carbon-high'), 'gemini-4-carbon-high');
assert.equal(antigravitySlugFromModel('antigravity:default'), undefined);

// --- legacy gemini:* migration --------------------------------------------
assert.equal(migrateLegacyGeminiModel('gemini:gemini-4-neon'), 'antigravity:gemini-4-neon-high');
assert.equal(migrateLegacyGeminiModel('gemini:gemini-3.5-flash'), 'antigravity:gemini-4-hydrogen-medium');
assert.equal(migrateLegacyGeminiModel('gemini:gemini-3.1-pro-preview'), 'antigravity:gemini-4-neon-high');
assert.equal(migrateLegacyGeminiModel('gemini:something-unknown'), ANTIGRAVITY_DEFAULT_MODEL);
assert.equal(migrateLegacyGeminiModel('cursor:gemini-3.5-flash'), 'cursor:gemini-3.5-flash', 'Gemini models on other harnesses are untouched');
assert.equal(migrateLegacyGeminiModel('claude-sonnet-5-5'), 'claude-sonnet-5-5');
assert.equal(migrateLegacyGeminiModel(undefined), undefined);
for (const legacy of ['gemini:gemini-4-neon', 'gemini:gemini-4-carbon', 'gemini:gemini-4-argon', 'gemini:gemini-4-hydrogen', 'gemini:gemini-3.8-flash', 'gemini:gemini-3.5-flash-lite']) {
  const migrated = migrateLegacyGeminiModel(legacy);
  assert.ok(ANTIGRAVITY_FALLBACK_MODELS.some((m) => m.id === migrated), `${legacy} → ${migrated} must be in the catalogue`);
}

// --- permissions / argv ----------------------------------------------------
assert.deepEqual(permissionModeToAgyFlags('plan'), { mode: 'plan' });
assert.deepEqual(permissionModeToAgyFlags('dontAsk'), { mode: 'plan' });
assert.deepEqual(permissionModeToAgyFlags('acceptEdits'), { mode: 'accept-edits' });
assert.deepEqual(permissionModeToAgyFlags('default'), { mode: 'auto' });
assert.deepEqual(permissionModeToAgyFlags('bypassPermissions'), { skipPermissions: true });
assert.deepEqual(permissionModeToAgyFlags(undefined), { skipPermissions: true });

const planPolicy = translateHarnessPolicy({ harness: 'antigravity', model: 'antigravity:gemini-4-neon-high', permissionMode: 'plan' });
assert.deepEqual(planPolicy.antigravity, { mode: 'plan' });
assert.equal(translateHarnessPolicy({ harness: 'codex', model: 'codex:gpt-6.2-sol' }).antigravity, undefined);

assert.deepEqual(
  buildAgyArgs({ modelSlug: 'gemini-4-neon-high', conversationId: 'abc-123', permissions: { skipPermissions: true } }),
  ['--input-format', 'stream-json', '--output-format', 'stream-json', '--model', 'gemini-4-neon-high', '--conversation', 'abc-123', '--dangerously-skip-permissions'],
);
assert.deepEqual(
  buildAgyArgs({ permissions: { mode: 'accept-edits' } }),
  ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'accept-edits'],
);
assert.ok(!buildAgyArgs({ permissions: { mode: 'auto' } }).includes('-p'), 'prompt goes over stdin, never argv');
const stdinLine = buildAgyStdinMessage('say "hi"\nthen $HOME `x`');
assert.ok(stdinLine.endsWith('\n'));
assert.deepEqual(JSON.parse(stdinLine), { event: 'user', message: { content: 'say "hi"\nthen $HOME `x`' } });

// --- stream translation (fixtures from https://antigravity.google/docs/cli/headless) ---
const conv = 'c3b66b04-872b-4fbe-a3a4-058a026ef20a';
const lines: AgyStreamLine[] = [
  { event: 'init', conversation_id: conv, init: { cwd: '/tmp/p', tools: ['run_command', 'write_to_file'], permission_mode: 'request-review' } },
  { event: 'step_update', step_update: { conversation_id: conv, step_index: 0, state: 'DONE', step_type: 'user_input' } },
  { event: 'step_update', step_update: { conversation_id: conv, step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Let me ' } },
  { event: 'step_update', step_update: { conversation_id: conv, step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'check.' } },
  { event: 'step_update', step_update: { conversation_id: conv, step_index: 4, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'echo hello' } } } },
  { event: 'step_update', step_update: { conversation_id: conv, step_index: 4, state: 'DONE', step_type: 'tool', tool_name: 'run_command', duration_seconds: 0.07, tool_info: { name: 'run_command', parameters: { CommandLine: 'echo hello' }, output: 'hello\r\n' } } },
  { event: 'step_update', step_update: { conversation_id: conv, step_index: 5, state: 'DONE', step_type: 'tool', tool_name: 'write_to_file', tool_info: { name: 'write_to_file', parameters: { TargetFile: '/tmp/p/a.txt', CodeContent: 'x' }, error: { type: 'PERMISSION_DENIED', message: 'denied by policy' } } } },
  { event: 'step_update', step_update: { conversation_id: conv, step_index: 6, state: 'DONE', step_type: 'agent_response', text_delta: 'pong' } },
  { event: 'result', result: { conversation_id: conv, status: 'SUCCESS', response: 'pong', duration_seconds: 6.88, num_turns: 1, usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13, cache_read_tokens: 2 } } },
];
const translator = new AgyStreamTranslator('gemini-4-neon-high');
const out = lines.flatMap((line) => translator.translate(line));
assert.equal(translator.conversationId, conv);
assert.deepEqual(out.map((e) => e.type), ['system', 'text_delta', 'text_delta', 'tool_use', 'tool_result', 'tool_use', 'tool_result', 'text_delta', 'message_complete']);
const toolUse = out[3];
assert.ok(toolUse.type === 'tool_use');
assert.equal(toolUse.toolCall.name, 'Bash');
assert.equal(toolUse.toolCall.input.command, 'echo hello');
assert.equal(toolUse.toolCall.id, `agy-${conv}-4`);
const toolResult = out[4];
assert.ok(toolResult.type === 'tool_result');
assert.equal(toolResult.toolCall.id, toolUse.toolCall.id, 'result pairs with its tool_use');
assert.equal(toolResult.toolCall.status, 'completed');
assert.equal(toolResult.toolCall.result, 'hello\r\n');
const writeResult = out[6];
assert.ok(writeResult.type === 'tool_result');
assert.equal(writeResult.toolCall.name, 'Write');
assert.equal(writeResult.toolCall.input.file_path, '/tmp/p/a.txt');
assert.equal(writeResult.toolCall.status, 'failed');
assert.equal(writeResult.toolCall.result, 'denied by policy');
const afterTool = out[7];
assert.ok(afterTool.type === 'text_delta');
assert.equal(afterTool.content, '\n\npong', 'text after a tool starts a new paragraph');
const complete = out[8];
assert.ok(complete.type === 'message_complete');
assert.equal(complete.content, 'Let me check.\n\npong');
assert.equal(complete.usage?.inputTokens, 10);
assert.equal(complete.usage?.totalTokens, 13);
assert.ok(translator.isFinished);

// A result with no streamed text still surfaces the response.
const quiet = new AgyStreamTranslator('m');
const quietOut = quiet.translate({ event: 'result', result: { conversation_id: 'q', status: 'SUCCESS', response: 'pong\n' } });
assert.deepEqual(quietOut.map((e) => e.type), ['text_delta', 'message_complete']);
assert.equal(quiet.conversationId, 'q');

// Errors (verbatim envelope from agy before sign-in) become Build errors.
const failing = new AgyStreamTranslator('m');
const errOut = failing.translate({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'authentication failed or timed out' } });
assert.deepEqual(errOut, [{ type: 'error', error: 'authentication failed or timed out' }]);
assert.equal(failing.conversationId, undefined, 'empty conversation id is not remembered');

// Cancellation ends the turn quietly with what was streamed.
const canceled = new AgyStreamTranslator('m');
canceled.translate({ event: 'step_update', step_update: { conversation_id: 'z', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'partial' } });
const cancelOut = canceled.translate({ event: 'result', result: { conversation_id: 'z', status: 'CANCELED' } });
assert.deepEqual(cancelOut, [{ type: 'message_complete', content: 'partial' }]);

// Unknown events are ignored.
assert.deepEqual(new AgyStreamTranslator('m').translate({ event: 'future_thing' }), []);

// Sign-in: URL from `agy acp --login` output (shape verified on host m, 2026-11-20).
const loginOut = 'Open this link in a browser to log in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?client_id=x&state=y\n\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\n';
assert.equal(extractAgyLoginUrl(loginOut), 'https://accounts.google.com/o/oauth2/auth?client_id=x&state=y');
assert.equal(extractAgyLoginUrl('Waiting...'), undefined);
assert.equal(extractAgyLoginUrl('visit (https://example.com/a).'), 'https://example.com/a');
assert.equal(normaliseAgyLoginCode('  4/abc\n'), '4/abc');

console.log('verify-antigravity-harness: all checks passed');
