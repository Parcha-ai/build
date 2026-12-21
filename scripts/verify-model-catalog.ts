import assert from 'assert';
import { getKnownModelPricing, getModelPricing } from '../src/shared/config/model-pricing';
import { formatModelLabel } from '../src/shared/utils/model-labels';
import { supportsEffortLevel } from '../src/shared/utils/model-capabilities';
import { translateHarnessPolicy } from '../src/main/services/harness-policy.service';

// --- Pricing: current generation resolves to its own row, not an older prefix ---
assert.deepEqual(getKnownModelPricing('claude-fable-5-2'), { input: 8, output: 40, cacheRead: 0.20, cacheWrite: 10 });
assert.deepEqual(getKnownModelPricing('claude-opus-5-5'), { input: 4, output: 20, cacheRead: 0.20, cacheWrite: 5 });
assert.deepEqual(getKnownModelPricing('claude-sonnet-5-5'), { input: 2, output: 10, cacheRead: 0.10, cacheWrite: 2.50 });
assert.equal(getKnownModelPricing('claude-haiku-5-5')?.input, 0.10);
assert.equal(getKnownModelPricing('claude-opus-5')?.input, 5);
assert.equal(getKnownModelPricing('claude-sonnet-5')?.input, 2);
assert.equal(getKnownModelPricing('claude-haiku-4-5-20251001')?.input, 1);
assert.equal(getKnownModelPricing('codex:gpt-6.2-astra')?.input, 8);
assert.equal(getKnownModelPricing('codex:gpt-6.2-sol')?.input, 2);
assert.equal(getKnownModelPricing('codex:gpt-6.1-terra')?.input, 1);
assert.equal(getKnownModelPricing('codex:gpt-6-luna')?.input, 0.10);
assert.equal(getKnownModelPricing('codex:gpt-5.6-sol')?.input, 5);
assert.equal(getKnownModelPricing('gemini:gemini-4-neon')?.input, 3);
assert.equal(getKnownModelPricing('gemini:gemini-4-hydrogen')?.input, 1.50);
assert.equal(getKnownModelPricing('gemini:gemini-3.8-flash')?.input, 0.75);
assert.equal(getKnownModelPricing('gemini:gemini-3.5-flash-lite')?.input, 0.30);
assert.equal(getKnownModelPricing('gemini:gemini-3.1-pro-preview')?.output, 12);
// Bare aliases resolve to the current generation.
assert.equal(getModelPricing('opus').input, 4);
assert.equal(getModelPricing('sonnet').input, 2);
assert.equal(getModelPricing('haiku').input, 0.10);

// --- Labels ---
assert.equal(formatModelLabel('claude-opus-5-5'), 'Opus 5.5');
assert.equal(formatModelLabel('claude-opus-5-6'), 'Opus 5.6');
assert.equal(formatModelLabel('claude-sonnet-5-6'), 'Sonnet 5.6');
assert.deepEqual(getKnownModelPricing('claude-opus-5-6'), { input: 4, output: 20, cacheRead: 0.20, cacheWrite: 5 });
assert.deepEqual(getKnownModelPricing('claude-sonnet-5-6'), { input: 2, output: 10, cacheRead: 0.10, cacheWrite: 2.50 });
assert.equal(formatModelLabel('claude-fable-5-2'), 'Fable 5.2');
assert.equal(formatModelLabel('claude-fable-5'), 'Fable 5');
assert.equal(formatModelLabel('claude-haiku-4-5-20251001'), 'Haiku 4.5');
assert.equal(formatModelLabel('codex:gpt-6.2-sol'), 'GPT-6.2 Sol');
assert.equal(formatModelLabel('codex:gpt-6-luna'), 'GPT-6 Luna');
assert.equal(formatModelLabel('gemini:gemini-4-neon'), 'Gemini 4 Neon');
assert.equal(formatModelLabel('gemini:gemini-3.5-flash-lite'), 'Gemini 3.5 Flash-Lite');
assert.equal(formatModelLabel('gemini:gemini-3.1-pro-preview'), 'Gemini 3.1 Pro (preview)');
assert.equal(formatModelLabel('cursor:composer-2.5'), 'Composer 2.5');

// --- Effort availability (renderer picker gating) ---
for (const model of ['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'codex:gpt-6.2-sol', 'auto']) {
  assert.ok(supportsEffortLevel(model, 'xhigh'), `${model} should allow xhigh`);
  assert.ok(supportsEffortLevel(model, 'max'), `${model} should allow max`);
}
assert.equal(supportsEffortLevel('claude-haiku-4-5-20251001', 'xhigh'), false);
assert.equal(supportsEffortLevel('claude-sonnet-4-6', 'xhigh'), false);
assert.equal(supportsEffortLevel('claude-sonnet-4-6', 'max'), true);
assert.equal(supportsEffortLevel('gemini:gemini-4-neon', 'max'), false);
assert.equal(supportsEffortLevel('gemini:gemini-4-neon', 'high'), true);

// --- Harness policy: no thinking budget (budget_tokens) for adaptive-only Claude 5.x ---
for (const model of ['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
  const policy = translateHarnessPolicy({ harness: 'claude', model, policy: { effort: 'max' } });
  assert.deepEqual(policy.claude?.thinking, { type: 'adaptive', display: 'summarized' }, model);
  assert.equal(policy.claude?.maxThinkingTokens, undefined, model);
  assert.equal(policy.claude?.effort, 'max', model);
  // Lowest effort must still not emit a disabled-thinking config.
  const low = translateHarnessPolicy({ harness: 'claude', model, policy: { effort: 'off' } });
  assert.notEqual((low.claude?.thinking as { type?: string } | undefined)?.type, 'disabled', model);
}

// --- Codex effort: max passes through natively on the GPT-6 / 5.6 catalog ---
assert.equal(translateHarnessPolicy({ harness: 'codex', model: 'codex:gpt-6.2-sol', policy: { effort: 'max' } }).codex?.modelReasoningEffort, 'max');
assert.equal(translateHarnessPolicy({ harness: 'codex', model: 'codex:gpt-5.5', policy: { effort: 'max' } }).codex?.modelReasoningEffort, 'xhigh');
assert.equal(translateHarnessPolicy({ harness: 'codex', model: 'codex:gpt-6.2-astra', policy: { effort: 'xhigh' } }).codex?.modelReasoningEffort, 'xhigh');

console.log('model catalog verification passed');
