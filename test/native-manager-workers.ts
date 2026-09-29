import assert from 'assert';
import { claudeManagerAgents, codexManagerConfigArgs, nativeManagerInstructions, assertNativeManagerWorkersSupported } from '../src/main/services/native-manager-workers';
import { translateHarnessPolicy } from '../src/main/services/harness-policy.service';
const agents = claudeManagerAgents();
assert.equal(agents['build-worker'].model, 'inherit');
assert(agents['build-worker'].disallowedTools?.includes('Agent'));
assert(!agents['build-reviewer'].tools?.includes('Edit'));
assert.deepEqual(codexManagerConfigArgs('manager-workers'), ['--config', 'features.multi_agent=true', '--config', 'agents.max_threads=4']);
assert.deepEqual(codexManagerConfigArgs('single'), []);
for (const harness of ['claude', 'codex'] as const) {
  const policy = translateHarnessPolicy({ harness, model: 'test', policy: { workflow: 'manager-workers' }, permissionMode: 'plan' });
  assert(policy.promptPreamble?.includes('planning restrictions'));
  assert(policy.promptPreamble?.includes('Wait for workers'));
  assert.equal(policy.workflow, 'manager-workers');
}
assert.throws(() => assertNativeManagerWorkersSupported('custom'), /not supported/);
assert(nativeManagerInstructions('claude').includes('Do not end with a handoff'));
console.log('Native manager worker adapters verified.');
