/**
 * Auto Routing table: crew model choice for Captains, the Captain prompt
 * section, and Auto on a single agent never switching harness.
 *
 *   node -r ts-node/register/transpile-only test/agent-routing.test.ts
 */
import assert from 'node:assert/strict';
import {
  DEFAULT_ROUTING_MODELS,
  describeRoutingTable,
  lockAutoRoute,
  resolveCrewModel,
  routingModelFor,
} from '../src/shared/utils/agent-routing';
import { buildCaptainSystemPrompt, captainModelFor, DEFAULT_CAPTAIN_MODEL } from '../src/shared/utils/captain';

const config = {
  planModel: 'claude-opus-5-5',
  buildModel: 'codex:gpt-6.3-astra',
  buildEffort: 'high',
  verifyModel: 'codex:gpt-6.2-sol',
  refineModel: 'cursor:composer-2.5',
  prModel: '',
  fallbackModel: 'claude-sonnet-5-5',
  categories: [{ id: 'custom-1', label: 'Security', model: 'claude-fable-5-2', effort: 'max' }],
};
let checks = 0;
const check = (fn: () => void) => { fn(); checks += 1; };

// Use-case models: configured value, else the built-in default.
check(() => assert.equal(routingModelFor(config, 'plan'), 'claude-opus-5-5'));
check(() => assert.equal(routingModelFor(config, 'pr'), DEFAULT_ROUTING_MODELS.pr));
check(() => assert.equal(routingModelFor(undefined, 'build'), DEFAULT_ROUTING_MODELS.build));

// Crew agents: by use case id, label, alias, or custom category; default Implementation.
check(() => assert.deepEqual(resolveCrewModel(config, 'build'), { model: 'codex:gpt-6.3-astra', harness: 'codex', row: 'build', label: 'Implementation', effort: 'high' }));
check(() => assert.equal(resolveCrewModel(config, 'Verification').model, 'codex:gpt-6.2-sol'));
check(() => assert.equal(resolveCrewModel(config, 'ui').row, 'refine'));
check(() => assert.equal(resolveCrewModel(config, 'tests').row, 'verify'));
check(() => assert.deepEqual(resolveCrewModel(config, 'security'), { model: 'claude-fable-5-2', harness: 'claude', row: 'custom-1', label: 'Security', effort: 'max' }));
check(() => assert.equal(resolveCrewModel(config, undefined).row, 'build'));
check(() => assert.equal(resolveCrewModel(config, 'something odd').row, 'build'));

// The Captain is told the table, in both prompt kinds, and the curl example uses task_type.
const table = describeRoutingTable(config);
check(() => assert.match(table, /`build` \(Implementation: .*\) → codex:gpt-6\.3-astra/));
check(() => assert.match(table, /`custom-1` \(Security\) → claude-fable-5-2/));
for (const scope of ['project', 'crew'] as const) {
  const prompt = buildCaptainSystemPrompt({ projectName: 'p', projectPath: '/p', machineName: 'm', hasTools: true, scope, routing: table });
  check(() => assert.match(prompt, /### Choosing the agent for a task[\s\S]*codex:gpt-6\.3-astra/));
}
const shellPrompt = buildCaptainSystemPrompt({ projectName: 'p', projectPath: '/p', machineName: 'm', hasTools: false, shellToolsUrl: 'http://127.0.0.1:1/t/x', routing: table });
check(() => assert.match(shellPrompt, /task_type: build/));
check(() => assert.doesNotMatch(buildCaptainSystemPrompt({ projectName: 'p', projectPath: '/p', machineName: 'm', hasTools: true }), /Choosing the agent/));

// Auto on a single agent: first turn (nothing locked) → the router's pick stands.
check(() => assert.deepEqual(lockAutoRoute({ routedModel: 'codex:gpt-6.3-astra', tier: 'build', config }), { model: 'codex:gpt-6.3-astra', pinned: false }));
// Later turns keep the session's model, even when the router would pick another
// model on the same harness or a different harness.
check(() => assert.deepEqual(lockAutoRoute({ routedModel: 'codex:gpt-6.2-sol', tier: 'verify', lockedHarness: 'codex', lockedModel: 'codex:gpt-6.3-astra', config }), { model: 'codex:gpt-6.3-astra', pinned: true }));
check(() => assert.deepEqual(lockAutoRoute({ routedModel: 'claude-opus-5-5', tier: 'plan', lockedHarness: 'codex', lockedModel: 'codex:gpt-6.3-astra', config }), { model: 'codex:gpt-6.3-astra', pinned: true }));
check(() => assert.deepEqual(lockAutoRoute({ routedModel: 'claude-sonnet-5-5', tier: 'refine', lockedHarness: 'claude', lockedModel: 'claude-sonnet-5-5', config }), { model: 'claude-sonnet-5-5', pinned: false }));
// Only the harness known → a model on that harness from the table, never another harness.
check(() => assert.deepEqual(lockAutoRoute({ routedModel: 'codex:gpt-6.3-astra', tier: 'build', lockedHarness: 'claude', config }), { model: 'claude-sonnet-5-5', pinned: true }));
// 'auto' is never a lock.
check(() => assert.deepEqual(lockAutoRoute({ routedModel: 'claude-opus-5-5', tier: 'plan', lockedModel: 'auto', config }), { model: 'claude-opus-5-5', pinned: false }));

// Captain model: the project's own pick, else the Auto Routing default, else the built-in default.
check(() => assert.equal(captainModelFor({ captainModel: 'codex:gpt-6.3-astra' }, 'claude-opus-5-5'), 'codex:gpt-6.3-astra'));
check(() => assert.equal(captainModelFor({}, 'claude-opus-5-5'), 'claude-opus-5-5'));
check(() => assert.equal(captainModelFor({}, 'auto'), DEFAULT_CAPTAIN_MODEL));
check(() => assert.equal(captainModelFor(undefined, undefined), DEFAULT_CAPTAIN_MODEL));

console.log(`agent-routing: ${checks} checks passed`);
