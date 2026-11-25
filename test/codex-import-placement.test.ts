import assert from 'node:assert/strict';
import { fileUnderCodexProject } from '../src/main/services/codex-thread-mapping';

// A remote-discovery mirror that owns a Codex thread gets Codex's project, so it
// doesn't fall back to cwd matching (worktree cwd → the catch-all home project).
const data: Record<string, any> = {
  'sessions.remote-a': { id: 'remote-a', name: 'Match Swarms UI', sshConfig: { remoteWorkdir: '/home/ubuntu/.codex/worktrees/b01f/agentrun-console' } },
  'sessions.moved': { id: 'moved', name: 'Moved by hand', projectId: 'user-choice' },
};
const store = {
  get: (key: string) => data[key],
  set: (key: string, value: unknown) => {
    const [root, id, field] = key.split('.');
    if (field) data[`${root}.${id}`] = { ...data[`${root}.${id}`], [field]: value };
    else data[key] = value;
  },
};
assert.equal(fileUnderCodexProject(store, 'remote-a', { id: 'console' }), true);
assert.equal(data['sessions.remote-a'].projectId, 'console');
assert.equal(fileUnderCodexProject(store, 'remote-a', { id: 'other' }), false, 'second pass is a no-op');
assert.equal(fileUnderCodexProject(store, 'moved', { id: 'console' }), false, 'never overrides a manual move');
assert.equal(data['sessions.moved'].projectId, 'user-choice');
assert.equal(fileUnderCodexProject(store, 'missing', { id: 'console' }), false);
console.log('codex import placement: 6 checks pass');
