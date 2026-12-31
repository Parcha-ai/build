// node --test -r ts-node/register/transpile-only test/agentrun-design-tabs.test.ts
import assert from 'node:assert/strict';
import Module from 'node:module';
import { test } from 'node:test';
import { IPC_CHANNELS as C } from '../src/shared/constants/channels';
import type { Session } from '../src/shared/types';

const local = { id: 'local', name: 'Local', repoPath: '/repo', worktreePath: '/work' } as Session;
const remote = { ...local, id: 'remote', agentrunConfig: {
  serverId: 'server', serverUrl: 'https://server.example', harness: 'codex', agentId: 'agent',
} };
const ssh = { ...local, id: 'ssh', sshConfig: { host: 'ssh.example', username: 'user', remoteWorkdir: '/srv/repo' } } as Session;
const sessions = [
  local, remote, ssh,
  { ...remote, id: 'mixed', sshConfig: ssh.sshConfig },
  { ...remote, id: 'empty', worktreePath: '', repoPath: '' },
  { ...remote, id: 'stale', machineId: 'local' },
  { ...local, id: 'partial', machineId: 'agentrun:server' },
];
const calls: unknown[][] = [];
const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
const loader = Module as typeof Module & { _load: (name: string, parent: NodeModule, main: boolean) => unknown };
const original = loader._load;

async function register() {
  loader._load = function (name, parent, main) {
    if (parent?.filename.endsWith('/design.ipc.ts')) {
      if (name.endsWith('/session.service')) return { SessionService: class {
        getSession(id: string) { return sessions.find(s => s.id === id); }
      } };
      if (name.endsWith('/design.service')) return {
        designService: new Proxy({}, { get: (_, method) => (...args: unknown[]) => {
          calls.push([method, ...args]);
          return { workspace: {} };
        } }),
      };
    }
    return original.call(this, name, parent, main);
  };
  try {
    const { registerDesignHandlers } = await import('../src/main/ipc/design.ipc');
    registerDesignHandlers({ handle: (key: string, fn: () => Promise<unknown>) => handlers.set(key, fn) } as unknown as Electron.IpcMain);
  } finally {
    loader._load = original;
  }
}
const ready = register();
async function invoke(channel: string, id: string) {
  await ready;
  const handler = handlers.get(channel);
  assert.ok(handler);
  return handler({ sender: { send: () => calls.push(['panel']) } }, id, 'test');
}

test('Design refuses AgentRun and unknown hosts before touching a daemon, cache, workspace or SSH', async () => {
  calls.length = 0;
  for (const id of ['remote', 'stale', 'empty', 'mixed', 'partial', 'missing']) {
    for (const action of [C.DESIGN_GET_STATUS, C.DESIGN_ENSURE_WORKSPACE, C.DESIGN_START_RUN, C.DESIGN_PUSH_WORKSPACE]) {
      await assert.rejects(invoke(action, id), /AgentRun|machine|Unknown session/);
      assert.deepEqual(calls, []);
    }
  }
});

test('Design keeps local worktrees and SSH mirrors separate', async () => {
  calls.length = 0;
  await invoke(C.DESIGN_ENSURE_WORKSPACE, 'local');
  await invoke(C.DESIGN_START_RUN, 'ssh');
  assert.deepEqual(calls, [
    ['ensureDesignWorkspace', 'local', '/work', 'Local', undefined],
    ['activateDesignMode', {
      sessionId: 'ssh', sessionCwd: '/srv/repo', sessionName: 'Local',
      ssh: { config: ssh.sshConfig, remoteWorkdir: '/srv/repo' },
    }, 'test'],
    ['panel'],
  ]);
});

test('button, voice and shortcut cannot reuse an AgentRun ancestor as a folder or SSH tab', async () => {
  const { siblingWorkspace } = await import('../src/renderer/utils/sibling-workspace');
  for (const id of ['remote', 'stale', 'empty', 'mixed', 'partial', 'missing']) {
    assert.equal(siblingWorkspace(sessions, id), undefined);
    const child = { ...local, id: 'child', parentSessionId: id };
    assert.equal(siblingWorkspace([...sessions, child], child.id), undefined);
  }
  const leaf = { ...remote, id: 'leaf', parentSessionId: ssh.id };
  assert.equal(siblingWorkspace([...sessions, leaf], leaf.id), undefined);
  const cycle = { ...local, parentSessionId: local.id };
  assert.equal(siblingWorkspace([cycle], cycle.id), undefined);
  assert.equal(siblingWorkspace(sessions, local.id)?.workspace, local);
  assert.equal(siblingWorkspace(sessions, ssh.id)?.workspace, ssh);
  const child = { ...local, parentSessionId: ssh.id };
  assert.equal(siblingWorkspace([child, ssh], child.id)?.workspace, ssh);
});
