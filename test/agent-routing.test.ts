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
  pinAutoRouteToHarness,
  resolveCrewModel,
  routingModelFor,
} from '../src/shared/utils/agent-routing';
import { buildCaptainSystemPrompt } from '../src/shared/utils/captain';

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

// Auto on a single agent: no lock (first turn) or same harness → the route stands.
check(() => assert.deepEqual(pinAutoRouteToHarness({ routedModel: 'codex:gpt-6.3-astra', tier: 'build', config }), { model: 'codex:gpt-6.3-astra', pinned: false }));
check(() => assert.deepEqual(pinAutoRouteToHarness({ routedModel: 'codex:gpt-6.2-sol', tier: 'verify', lockedHarness: 'codex', config }), { model: 'codex:gpt-6.2-sol', pinned: false }));
// Locked to Claude, routed to Codex for build → Claude model from the table (fallback row).
check(() => assert.deepEqual(pinAutoRouteToHarness({ routedModel: 'codex:gpt-6.3-astra', tier: 'build', lockedHarness: 'claude', config }), { model: 'claude-sonnet-5-5', pinned: true }));
// Locked to Codex, routed to Claude for planning → a Codex row (build).
check(() => assert.deepEqual(pinAutoRouteToHarness({ routedModel: 'claude-opus-5-5', tier: 'plan', lockedHarness: 'codex', config }), { model: 'codex:gpt-6.3-astra', pinned: true }));
// Locked to a harness with no row → the model the session last used there.
check(() => assert.deepEqual(pinAutoRouteToHarness({ routedModel: 'claude-opus-5-5', tier: 'plan', lockedHarness: 'antigravity', lockedModel: 'antigravity:gemini-3-pro', config }), { model: 'antigravity:gemini-3-pro', pinned: true }));

console.log(`agent-routing: ${checks} checks passed`);
