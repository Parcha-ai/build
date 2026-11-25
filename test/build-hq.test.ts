import assert from 'node:assert/strict';
import { HQ_TOOLS, clampWaitSeconds, formatHqMessage, resolveHqProject } from '../src/shared/utils/build-hq';
import { buildCaptainSystemPrompt } from '../src/shared/utils/captain';

const projects = [
  { id: 'p1', name: 'AgentRun Console', machineId: 'ssh-discovered:m', machineName: 'm' },
  { id: 'p2', name: 'Fundraising', machineId: 'local', machineName: 'This Mac' },
  { id: 'p3', name: 'Fundraising', machineId: 'ssh-discovered:m', machineName: 'm' },
  { id: 'p4', name: 'Hidden', machineId: 'local', hidden: true },
];
const id = (q: string) => { const r = resolveHqProject(projects, q); return typeof r === 'string' ? r : r.id; };
assert.equal(id('agentrun console'), 'p1', 'case-insensitive exact');
assert.equal(id('AgentRun Con'), 'p1', 'unique prefix');
assert.equal(id('p2'), 'p2', 'by id');
assert.equal(id('Fundraising@m'), 'p3', 'name@machine');
assert.equal(id('Fundraising@This Mac'), 'p2');
assert.match(id('Fundraising'), /matches 2 projects.*Fundraising@This Mac.*Fundraising@m/, 'ambiguous names ask for @machine');
assert.match(id('Hidden'), /No project matches/, 'hidden projects are not addressable');
assert.match(id(''), /required/);
assert.equal(clampWaitSeconds(999), 300);
assert.equal(clampWaitSeconds(-1), 0);
assert.equal(clampWaitSeconds('30'), 30);
assert.equal(formatHqMessage('  ship it '), '**Q (via Build HQ):** ship it');
assert.deepEqual(HQ_TOOLS.map((t) => t.name), ['build_overview', 'build_project_status', 'build_ask_captain', 'build_captain_reports']);
assert.ok(buildCaptainSystemPrompt({ projectName: 'X', projectPath: '/x', machineName: 'm', hasTools: true }).includes('Q (via Build HQ)'), 'Captains know Q');
console.log('build hq: 14 checks pass');
