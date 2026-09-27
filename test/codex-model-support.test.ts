import * as assert from 'assert';
import * as path from 'path';
import { translateHarnessPolicy } from '../src/main/services/harness-policy.service';
import { codexBinaryCandidates } from '../src/main/utils/codex-binary';
import { normalizeEffortForModel } from '../src/shared/utils/model-effort';

function effort(model: string, requested: string): string | undefined {
  return translateHarnessPolicy({ harness: 'codex', model, policy: { effort: requested } }).codex?.modelReasoningEffort;
}

for (const model of ['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']) {
  assert.strictEqual(effort(`codex:${model}`, 'max'), 'max');
  assert.strictEqual(effort(model, 'minimal'), 'low');
}
for (const model of ['gpt-6-astra', 'gpt-6-sol', 'gpt-5.6-sol', 'gpt-5.6-terra']) {
  assert.strictEqual(effort(`codex:${model}`, 'ultra'), 'ultra');
}
assert.strictEqual(effort('codex:gpt-6-luna', 'ultra'), 'max');
assert.strictEqual(effort('codex:gpt-5.6-luna', 'ultra'), 'max');
assert.strictEqual(effort('codex:gpt-5.5', 'max'), 'xhigh');
assert.strictEqual(effort('codex:gpt-5.5', 'ultra'), 'xhigh');
assert.strictEqual(effort('codex:gpt-5.4', 'minimal'), 'minimal');
assert.strictEqual(normalizeEffortForModel('codex:gpt-6-astra', 'ultra'), 'ultra');
assert.strictEqual(normalizeEffortForModel('codex:gpt-6-sol', 'ultra'), 'ultra');
assert.strictEqual(normalizeEffortForModel('codex:gpt-6-luna', 'ultra'), 'max');
assert.strictEqual(normalizeEffortForModel('codex:gpt-5.5', 'ultra'), 'xhigh');
assert.strictEqual(normalizeEffortForModel('claude-opus-5-1', 'ultra'), 'max');
assert.strictEqual(normalizeEffortForModel('claude-sonnet-5-1', 'ultra'), 'high');
assert.strictEqual(normalizeEffortForModel('claude-fable-5-1', 'ultra'), 'high');
assert.strictEqual(normalizeEffortForModel('claude-sonnet-5-1', 'medium'), 'medium');

const root = path.resolve('node_modules');
assert.strictEqual(codexBinaryCandidates('linux', 'x64', [root])[0], path.join(root, '@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex'));
assert.ok(codexBinaryCandidates('linux', 'arm64', [root]).some((candidate) => candidate.includes('aarch64-unknown-linux-gnu')));
assert.ok(codexBinaryCandidates('darwin', 'arm64', [root]).includes(path.join(root, '@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex')));
assert.ok(codexBinaryCandidates('win32', 'arm64', [root])[0].endsWith(path.join('aarch64-pc-windows-msvc', 'bin', 'codex.exe')));
assert.deepStrictEqual(codexBinaryCandidates('unsupported', 'x64', [root]), []);
console.log('Codex model efforts and native runtime layouts verified.');
