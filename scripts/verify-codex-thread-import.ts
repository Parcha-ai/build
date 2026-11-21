/**
 * Codex desktop thread import verifier: thread → project placement (desktop
 * assignments beat cwd), thread filtering, titles, and turns → transcript.
 *
 *   npx ts-node --transpile-only scripts/verify-codex-thread-import.ts
 */
import assert from 'assert';
import { codexThreadPlacementFromState } from '../src/main/services/codex-projects.service';
import {
  codexThreadTitle,
  codexTurnsToTranscript,
  codexWorktreeRepoName,
  isUserFacingThread,
  placeThread,
  type MachineProjects,
} from '../src/main/services/codex-thread-mapping';
import type { Machine, Project } from '../src/shared/types/workspace';

const machine = { id: 'ssh-discovered:m', homeDir: '/home/ubuntu', displayName: 'm' } as Machine;
const project = (id: string, p: string): Project =>
  ({ id, machineId: machine.id, path: p, name: id, source: 'migrated', createdAt: 0, updatedAt: 0 }) as Project;
const oss = project('oss', '/home/ubuntu/agentrun');
const consoleP = project('console', '/home/ubuntu/agentrun-console');
const home = project('home', '/home/ubuntu');
const octopussy = project('octo', '/home/ubuntu/worktrees/pool/octopussy');
const mp: MachineProjects = {
  machine,
  byKey: new Map([
    ['codex:oss-id', oss],
    ['codex:console-id', consoleP],
    ['codex:home-id', home],
    ['codex:octo-id', octopussy],
  ]),
  projects: [oss, consoleP, home, octopussy],
};

const placement = codexThreadPlacementFromState({
  'thread-project-assignments': {
    't-assigned': { projectKind: 'remote', projectId: 'oss-id', hostId: 'remote-control:env_x' },
    't-other-host': { projectKind: 'local', projectId: 'not-on-this-machine' },
  },
  'projectless-thread-ids': ['t-projectless'],
});

// Desktop assignment wins over cwd (pool slot cwd, filed under Agentrun OSS).
assert.strictEqual(placeThread({ id: 't-assigned', cwd: '/home/ubuntu/worktrees/pool/octopussy' }, mp, placement), oss);
// Assigned to a project on another host → not imported here.
assert.strictEqual(placeThread({ id: 't-other-host', cwd: '/home/ubuntu/agentrun' }, mp, placement), undefined);
// Explicitly projectless → stays out.
assert.strictEqual(placeThread({ id: 't-projectless', cwd: '/home/ubuntu/agentrun' }, mp, placement), undefined);
// Unassigned: exact folder, codex worktree repo name, deepest prefix (never bare $HOME).
assert.strictEqual(placeThread({ id: 'u1', cwd: '/home/ubuntu/agentrun' }, mp, placement), oss);
assert.strictEqual(placeThread({ id: 'u2', cwd: '/home/ubuntu/.codex/worktrees/setup-session-import/agentrun' }, mp, placement), oss);
assert.strictEqual(placeThread({ id: 'u3', cwd: '/home/ubuntu/agentrun-console/packages/web' }, mp, placement), consoleP);
assert.strictEqual(placeThread({ id: 'u4', cwd: '/home/ubuntu/Documents/Codex/2026-11-11/x' }, mp, placement), undefined);
assert.strictEqual(codexWorktreeRepoName('/home/ubuntu/.codex/worktrees/919e/parcha'), 'parcha');

// Filtering: Build's own threads, sub-agents and headless exec runs are skipped.
assert.ok(isUserFacingThread({ id: 'a', source: 'vscode', originator: 'Codex Desktop' }));
assert.ok(isUserFacingThread({ id: 'a', source: 'vscode', originator: 'agentrun_observer' }));
assert.ok(!isUserFacingThread({ id: 'a', source: 'vscode', originator: 'grep-build' }));
assert.ok(!isUserFacingThread({ id: 'a', source: 'exec', originator: 'Codex Desktop' }));
assert.ok(!isUserFacingThread({ id: 'a', source: { subagent: { other: 'guardian' } } }));
assert.ok(!isUserFacingThread({ id: 'a', source: 'vscode', parentThreadId: 'p' }));

// Titles: thread name, else the user's request without injected context blocks.
assert.strictEqual(codexThreadTitle({ name: 'Restore full agent editor', preview: 'x' }), 'Restore full agent editor');
assert.strictEqual(
  codexThreadTitle({ name: null, preview: '<in-app-browser-context source="x">\nstuff\n</in-app-browser-context>\n\n## My request:\nall these examples suck' }),
  'all these examples suck',
);
assert.strictEqual(codexThreadTitle({ name: null, preview: '' }), 'Codex thread');

// Turns → one user + one assistant (with tool calls) entry per turn, harness codex.
const entries = codexTurnsToTranscript({
  id: 'thr',
  model: 'gpt-6-sol',
  createdAt: 1_795_000_000,
  updatedAt: 1_795_000_100,
  turns: [
    {
      id: 'turn1',
      startedAt: 1_795_000_000,
      completedAt: 1_795_000_050,
      status: 'completed',
      items: [
        { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'enable operator chat' }] },
        { type: 'reasoning', id: 'r' },
        { type: 'agentMessage', id: 'a1', text: 'Looking.' },
        { type: 'commandExecution', id: 'c1', command: 'git status', cwd: '/x', aggregatedOutput: 'clean' },
        { type: 'agentMessage', id: 'a2', text: 'Done.' },
      ],
    },
  ],
});
assert.strictEqual(entries.length, 2);
assert.deepStrictEqual(entries.map((e) => e.role), ['user', 'assistant']);
assert.strictEqual(entries[0].content, 'enable operator chat');
assert.strictEqual(entries[1].content, 'Looking.\n\nDone.');
assert.strictEqual(entries[1].harness, 'codex');
assert.strictEqual(entries[1].model, 'codex:gpt-6-sol');
assert.strictEqual(entries[1].toolCalls?.[0].name, 'Bash');
assert.deepStrictEqual(JSON.parse(entries[1].toolCalls?.[0].input || '{}'), { command: 'git status', cwd: '/x' });

console.log('verify-codex-thread-import: all checks passed');
