/**
 * Captain scope and crew nesting (shared/utils/captain.ts): which chats a
 * Captain runs, and how the sidebar files chats under the Captain that started them.
 *
 *   node -r ts-node/register/transpile-only test/captain-crew.test.ts
 */
import assert from 'node:assert/strict';
import {
  NEW_CAPTAIN_NAME,
  buildCaptainSystemPrompt,
  captainCrew,
  captainLabel,
  captainScopeOf,
  crewOwners,
  isCaptainSession,
  isCrewCaptain,
  nestCrewUnderCaptains,
  type CrewMember,
} from '../src/shared/utils/captain';
import { isArchiveEligible } from '../src/shared/utils/session-archive';

let checks = 0;
const ok = (cond: unknown, msg: string) => { assert.ok(cond, msg); checks += 1; };
const same = (actual: unknown, expected: unknown, msg: string) => { assert.deepEqual(actual, expected, msg); checks += 1; };
const ids = (list: CrewMember[]) => list.map((s) => s.id);

// One project: its own Captain, two mission Captains, and chats of every kind.
const projectCaptain: CrewMember = { id: 'pc', role: 'captain' };
const missionA: CrewMember = { id: 'ma', role: 'captain', captainScope: 'crew' };
const missionB: CrewMember = { id: 'mb', role: 'captain', captainScope: 'crew' };
const a1: CrewMember = { id: 'a1', captainSessionId: 'ma' };
const a2: CrewMember = { id: 'a2', captainSessionId: 'ma' };
const a1Fork: CrewMember = { id: 'a1-fork', parentSessionId: 'a1' };
const b1: CrewMember = { id: 'b1', captainSessionId: 'mb' };
const p1: CrewMember = { id: 'p1', captainSessionId: 'pc' };
const byHand: CrewMember = { id: 'hand' };
const orphan: CrewMember = { id: 'orphan', captainSessionId: 'deleted-captain' };
const all = [projectCaptain, missionA, missionB, a1, a2, a1Fork, b1, p1, byHand, orphan];

// ─── scope ──────────────────────────────────────────────────────────────────
ok(captainScopeOf(projectCaptain) === 'project' && captainScopeOf(missionA) === 'crew', 'scope: project by default, crew when marked');
ok(isCaptainSession(missionA) && isCrewCaptain(missionA), 'a mission Captain is a Captain');
ok(!isCrewCaptain(projectCaptain), 'the project Captain is not a mission Captain');
ok(!isCrewCaptain({ id: 'x', captainScope: 'crew' } as CrewMember), 'captainScope without the captain role is not a Captain');

// ─── owners ─────────────────────────────────────────────────────────────────
const owners = crewOwners(all);
ok(owners.get('a1') === 'ma' && owners.get('a2') === 'ma' && owners.get('b1') === 'mb', 'a chat belongs to the Captain that started it');
ok(owners.get('a1-fork') === 'ma', 'a fork tab follows its root chat');
ok(owners.get('p1') === 'pc', 'a chat the project Captain started is its crew');
ok(!owners.has('hand'), 'a chat AJ started has no Captain link');
ok(!owners.has('orphan'), 'a chat whose Captain is gone is nobody\'s crew');
ok(!owners.has('ma') && !owners.has('pc'), 'Captains are never crew');

// ─── what each Captain runs ─────────────────────────────────────────────────
same(ids(captainCrew(missionA, all)), ['a1', 'a2', 'a1-fork'], 'a mission Captain runs only the chats it started');
same(ids(captainCrew(missionB, all)), ['b1'], 'two mission Captains never share a chat');
same(ids(captainCrew(projectCaptain, all)), ['p1', 'hand', 'orphan'], 'the project Captain runs every chat no mission Captain runs');
same(ids(captainCrew(missionA, [missionA])), [], 'a new mission Captain has an empty crew');
// A retired mission Captain (left out by the caller): its chats fall back to the project's Captain.
const withoutA = all.filter((s) => s.id !== 'ma');
same(ids(captainCrew(projectCaptain, withoutA)), ['a1', 'a2', 'a1-fork', 'p1', 'hand', 'orphan'], 'a retired mission\'s chats return to the project Captain');
// No chat is run by two Captains, and none is dropped.
const covered = [projectCaptain, missionA, missionB].flatMap((c) => ids(captainCrew(c, all)));
same([...covered].sort(), ids(all.filter((s) => !isCaptainSession(s))).sort(), 'every chat has exactly one Captain');

// ─── sidebar tree ───────────────────────────────────────────────────────────
const roots = [a2, p1, byHand, a1, b1, orphan];
const tree = nestCrewUnderCaptains([projectCaptain, missionA, missionB], roots);
same(ids(tree.crewOf.get('ma') || []), ['a2', 'a1'], 'crew nests under its Captain, in the order given');
same(ids(tree.crewOf.get('mb') || []), ['b1'], 'each Captain gets its own crew');
same(ids(tree.crewOf.get('pc') || []), ['p1'], 'only chats the project Captain started nest under it');
same(ids(tree.loose), ['hand', 'orphan'], 'chats with no listed Captain stay loose');
// An archived mission Captain is not listed: its crew shows as loose chats, never hidden.
const hiddenA = nestCrewUnderCaptains([projectCaptain, missionB], roots);
same(ids(hiddenA.loose), ['a2', 'hand', 'a1', 'orphan'], 'crew of an unlisted Captain stays visible as loose chats');
ok(nestCrewUnderCaptains([], roots).loose.length === roots.length, 'no Captains: every chat is loose');
ok(nestCrewUnderCaptains([missionA], [missionA, a1]).crewOf.get('ma')?.length === 1, 'a Captain passed among the chats is skipped');

// ─── labels ─────────────────────────────────────────────────────────────────
ok(captainLabel({ name: 'Captain · Claudette' }, 'Claudette') === 'Claudette', 'the project Captain signs with the project name');
ok(captainLabel({ name: 'Ship onboarding', captainScope: 'crew' }, 'Claudette') === 'Ship onboarding', 'a mission Captain signs with its mission');
ok(captainLabel({ name: NEW_CAPTAIN_NAME, captainScope: 'crew' }, 'Claudette') === 'Claudette', 'an untitled mission Captain falls back to the project name');
ok(captainLabel({ name: 'Captain · Billing rewrite', captainScope: 'crew' }, 'Claudette') === 'Billing rewrite', 'a "Captain ·" prefix is not doubled');

// ─── prompts ────────────────────────────────────────────────────────────────
const base = { projectName: 'Claudette', projectPath: '/repo', machineName: 'This Mac', hasTools: true };
const mission = buildCaptainSystemPrompt({ ...base, scope: 'crew', label: 'Ship onboarding' });
ok(mission.includes('## Role: Captain') && !mission.includes('## Role: Project Captain'), 'mission prompt has the mission role');
ok(mission.includes('its own git worktree') && mission.includes('start_session'), 'mission prompt tells the Captain to start agents in worktrees');
ok(mission.includes('Captain (Ship onboarding)'), 'mission prompt names its message tag');
ok(mission.includes('scoped to your crew only'), 'mission tools are scoped to the crew');
ok(mission.includes('## Mission memory'), 'mission prompt has mission memory');
const withMemory = buildCaptainSystemPrompt({ ...base, scope: 'crew', memory: 'wave 1: api, ui' });
ok(withMemory.includes('wave 1: api, ui'), 'mission memory is injected');
const projectPrompt = buildCaptainSystemPrompt(base);
ok(projectPrompt.includes('## Role: Project Captain') && projectPrompt.includes('Other Captains in this project'), 'project prompt knows about mission Captains');
ok(projectPrompt.includes('scoped to this project only') && projectPrompt.includes('"captains"'), 'project tools list the other Captains');
const noTools = buildCaptainSystemPrompt({ ...base, scope: 'crew', hasTools: false });
ok(noTools.includes('## Crew status') && !/start_session|send_to_session|write_memory|list_sessions/.test(noTools), 'no-tools mission prompt names no tool it lacks');
const projectNoTools = buildCaptainSystemPrompt({ ...base, hasTools: false });
ok(!/start_session|send_to_session|write_memory|list_sessions/.test(projectNoTools), 'no-tools project prompt names no tool it lacks');

// ─── archive ────────────────────────────────────────────────────────────────
const old = { updatedAt: '2026-01-01T00:00:00Z', lastActivityAt: '2026-01-01T00:00:00Z' };
const now = Date.parse('2026-12-01T00:00:00Z');
ok(!isArchiveEligible({ id: 'pc', role: 'captain', ...old }, { now }), 'the project Captain is never archived');
ok(isArchiveEligible({ id: 'ma', role: 'captain', captainScope: 'crew', ...old }, { now }), 'an idle mission Captain archives like a chat');

console.log(`captain-crew: ${checks} checks passed`);
