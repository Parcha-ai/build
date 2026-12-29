// node --test -r ts-node/register/transpile-only test/session-backend.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session } from '../src/shared/types';
import { sessionBackend, workspaceUnavailableMessage } from '../src/shared/utils/session-backend';

const local = { id: 'test', worktreePath: '/project', repoPath: '/project' };
const sshConfig = { host: 'ssh.example', username: 'user', remoteWorkdir: '/project' };
const agentrunConfig = { serverId: 'server', serverUrl: 'https://example.test:8443/?secret=private' };

test('legacy host markers are sufficient without a persisted backend', () => {
  assert.equal(sessionBackend(local as Session), 'local');
  assert.equal(sessionBackend({ ...local, containerId: 'id' } as Session), 'docker');
  assert.equal(sessionBackend({ ...local, sshConfig } as Session), 'ssh');
  assert.equal(sessionBackend({ ...local, agentrunConfig } as Session), 'agentrun');
});

test('missing or contradictory routing data never selects the Mac', () => {
  for (const fields of [
    { backend: 'unknown' }, { backend: 'agentrun' }, { machineId: 'ssh-managed:unavailable' },
    { machineId: 'agentrun:lost' }, { remoteNativeSessionId: 'missing-config' }, { openclawConfig: {} },
    { sshConfig: null }, { agentrunConfig: null }, { containerId: '' }, { agentrunConfig, sshConfig },
    { containerId: 'id', sshConfig }, { machineId: 'local', agentrunConfig }, { repoPath: '', worktreePath: '' },
    { machineId: 'ssh-managed:a', sshConfig: { ...sshConfig, machineId: 'ssh-managed:b' } },
  ]) {
    const record = { ...local, ...fields } as unknown as Session;
    assert.throws(() => sessionBackend(record), /machine/);
    assert.match(workspaceUnavailableMessage(record, 'files') || '', /disabled/);
  }
});

test('notices use the server host and port without credentials, paths or query parameters', () => {
  const session = { ...local, agentrunConfig } as Session;
  assert.equal(workspaceUnavailableMessage(session, 'terminal'),
    'This chat runs on example.test:8443. Its terminal is not available yet.');
  assert.equal(workspaceUnavailableMessage(session, 'files'),
    'This chat runs on example.test:8443. Its files are not available yet.');
  assert.equal(workspaceUnavailableMessage(session, 'git'),
    'This chat runs on example.test:8443. Its Git integration is not available yet.');
});
