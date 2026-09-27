import assert from 'assert';
import { translateHarnessPolicy } from '../src/main/services/harness-policy.service';
import { getModelPricing } from '../src/shared/config/model-pricing';

for (const model of ['claude-opus-5-5', 'claude-fable-5-1']) {
  for (const effort of [undefined, 'off', 'low', 'medium', 'high', 'xhigh', 'max']) {
    const result = translateHarnessPolicy({ harness: 'claude', model, policy: { effort } }).claude;
    assert.deepEqual(result?.thinking, { type: 'adaptive', display: 'summarized' },
      `${model} must preserve visible progress and never disable its required thinking`);
    assert.equal(result?.maxThinkingTokens, undefined, `${model} rejects manual thinking budgets`);
    assert.equal(result?.effort, effort === 'off' ? 'low' : effort);
  }
}

assert.equal(translateHarnessPolicy({
  harness: 'claude', model: 'claude-sonnet-4-5', policy: {},
}).claude?.thinking, undefined, 'Legacy models must retain their default thinking behavior');

assert.deepEqual(getModelPricing('claude-opus-5-5'), { input: 4, output: 20, cacheRead: 0.20, cacheWrite: 5 });
assert.deepEqual(getModelPricing('claude-opus-5'), { input: 5, output: 25, cacheRead: 0.50, cacheWrite: 6.25 },
  'Historical Opus 5 usage must retain its price');
assert.equal(getModelPricing('opus').input, 4);
assert.equal(getModelPricing('claude-fable-5-1').cacheRead, 0.25);
assert.equal(getModelPricing('claude-fable-5').cacheRead, 1);
assert.deepEqual(getModelPricing('claude-sonnet-5'), { input: 2, output: 10, cacheRead: 0.20, cacheWrite: 2.50 });
console.log('Latest Anthropic model policy and pricing tests passed');
