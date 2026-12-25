// node -r ts-node/register/transpile-only test/make-captain.test.ts
import assert from 'node:assert/strict';
import { captainConversion, isCrewCaptain } from '../src/shared/utils/captain';

const project = { id: 'p1' };
const ok = captainConversion({ model: 'claude-opus-5-6' }, project, 'claude-fable-5-2');
assert.ok(ok.ok);
if (ok.ok) {
  assert.deepEqual(ok.patch, { role: 'captain', captainScope: 'crew', projectId: 'p1', model: 'claude-opus-5-6', captainSessionId: undefined });
  assert.ok(isCrewCaptain(ok.patch), 'the result is a mission Captain');
}
// Auto and Parable chats get the fixed Captain model.
for (const model of ['auto', '', undefined, 'parable']) {
  const r = captainConversion({ model }, project, 'claude-fable-5-2');
  assert.ok(r.ok && r.patch.model === 'claude-fable-5-2', `model ${String(model)} → Captain model`);
}
// A crew member that becomes a Captain leaves its old Captain's crew.
const crew = captainConversion({ model: 'codex:gpt-6.2-sol' }, project, 'x');
assert.ok(crew.ok && crew.patch.captainSessionId === undefined && crew.patch.model === 'codex:gpt-6.2-sol');
// Refusals.
assert.equal(captainConversion({ role: 'captain' }, project, 'x').ok, false);
assert.equal(captainConversion({ parentSessionId: 'root' }, project, 'x').ok, false);
assert.equal(captainConversion({}, undefined, 'x').ok, false);
console.log('make-captain: 7 checks passed');

// The promotion turn: renders as a system row and tells the chat to hand work to a crew.
import { formatCaptainPromotion, parseCrewUpdate } from '../src/shared/utils/captain';
const promo = formatCaptainPromotion('AgentRun "Console"', 0);
assert.ok(promo.includes('kind="promotion"') && promo.includes('start_session') && promo.includes('do not write code yourself'));
assert.ok(!promo.includes('"Console"'), 'quotes in the project name are made safe');
assert.equal(parseCrewUpdate(promo)?.kickoff, true, 'rendered as a system row, not a You bubble');
assert.equal(parseCrewUpdate(promo)?.promotion, true);
console.log('make-captain promotion: 3 checks passed');
