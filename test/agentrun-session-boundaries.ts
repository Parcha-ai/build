// node --test -r ts-node/register/transpile-only test/agentrun-session-boundaries.ts
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentRunChatConfig } from '../src/shared/utils/agentrun-chat';
import { WORKSPACE_CHANNELS as W } from '../src/shared/types/workspace';
import { IPC_CHANNELS as C } from '../src/shared/constants/channels';
import type { Session } from '../src/shared/types';

const root = mkdtempSync(join(tmpdir(), 'build-host-boundaries-'));
const nativeId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const local = { id: 'local', name: 'Chat', projectName: 'Project', worktreePath: root, repoPath: root, setupScript: '' };
const sshConfig = { host: 'ssh.example', username: 'test', remoteWorkdir: '/repo' };
const config = { serverId: 'box', serverUrl: 'https://box.example', agentId: 'agent', harness: 'pi', runId: 'run' };
const remote = { ...local, id: 'remote', worktreePath: '', repoPath: '', agentrunConfig: config };
const sessions = [
  remote, { ...remote, id: 'stale', worktreePath: root, repoPath: root },
  local, { ...local, id: 'ssh', sshConfig }, { ...local, id: 'docker', containerId: 'container' },
  { ...local, id: 'unknown', machineId: 'agentrun:missing' },
  { ...local, id: 'backend', backend: 'agentrun' },
  { ...local, id: 'null-config', agentrunConfig: null },
  { ...remote, id: 'mixed', sshConfig }, { ...local, id: 'empty', worktreePath: '', repoPath: '' },
];

const records = new Map<string, unknown>();
let calls: string[];
let errors: string[];
beforeEach(() => {
  calls = [];
  errors = [];
  records.clear();
  for (const session of sessions) {
    records.set('sessions.' + session.id, structuredClone(session));
    records.set('sdkSessionMappings.' + session.id, nativeId);
  }
  records.set('sessions.mismatch', local);
});
class CachedStore {
  static setDiskReplacer() { /* No disk writes in this fixture. */ }
  get(key: string) { return records.get(key); }
  set(key: string, value: unknown) { calls.push('set:' + key); records.set(key, value); }
  delete(key: string) { calls.push('delete:' + key); records.delete(key); }
}
const record = (label: string, value?: unknown) => () => { calls.push(label); return value; };
const send = (channel: string, payload: { error: string }) => {
  if (channel === C.CODEX_ERROR) errors.push(payload.error);
};
const files = {
  readdir: record('search', [{ name: 'project', isDirectory: () => true }]),
  access: record('access'), readFile: record('read', JSON.stringify({ uuid: 'message' })),
  writeFile: record('write'), writeFileSync: record('env'), chmodSync: record('chmod'),
};

// Intercept only the modules loaded by these handlers. The SDK is required
// lazily, so leave its fake installed until the last test in this process.
const mocks: Record<string, unknown> = {
  fs: files, 'fs/promises': files, 'electron-store': CachedStore, 'cached-store': { CachedStore },
  electron: { BrowserWindow: { getAllWindows: record('progress', []) }, app: { getPath: () => root } }, 'store-names': { getSessionStoreName: () => 'fake' },
  index: { broadcastToAll: () => undefined, getMainWindow: () => ({ webContents: { send } }) },
  'codex.service': { codexService: {
    streamDirect: (_id: string, _prompt: string, cwd: string) => record('run:' + cwd, [])(),
  } },
  'secure-keys.service': { secureKeysService: {
    interceptAndReplaceKeys: record('intercept', { modifiedText: 'question' }),
    getSessionEnvVars: record('keys', [{ name: 'TEST', value: 'fake' }]),
  } },
  'ssh.service': { sshService: {
    runRemoteCommand: record('ssh.git', 'remote\n__BUILD_BRANCHES__\nremote'),
    createRemoteWorktree: record('ssh.worktree', { workingDirectory: '/wt', repositoryPath: '/repo', branch: 'remote' }),
    setConnectionWorkdir: record('ssh.set-workdir'),
    writeRemoteFile: record('ssh.env'), connect: record('connect'),
    runPreSessionSetup: record('setup', { success: true }),
    teleportSession: record('copy', { success: false, error: 'fake copy stopped' }),
  } },
  'session-factory': {
    sendSetupProgress: record('progress'), getPathHash: () => 'hash',
    createLocalWorktreeCheckout: record('local.worktree', { worktreePath: root, branch: 'feature' }),
  },
  'simple-git': record('local.git', { raw: async () => 'main' }),
  'agentrun-servers.service': { agentRunServersService: { list: () => [], subscribe: () => undefined } },
  'agentrun.ipc': {}, 'ssh-config.service': {}, 'codex-projects.service': {},
  'workspace-registry.service': { workspaceRegistry: { configure: () => undefined, syncAgentRunServers: () => undefined } },
  'captain.service': { captainService: { configureCreator: () => undefined } },
  'agent-bus.service': {}, 'build-hq.service': { buildHq: { start: async () => undefined } },
  'docker.service': { DockerService: class {} }, 'git.service': { GitService: class {} },
  'transcript.service': { transcriptService: { loadMessages: record('history', []), cloneTranscript: record('clone', { copied: 1 }) } },
  'claude.ipc': { claudeService: { prepareFastStack: record('prepare') } },
  '@anthropic-ai/claude-agent-sdk': { forkSession: record('sdk.fork', { sessionId: nativeId }) },
  'session-activity.service': { sessionActivityEvents: new EventEmitter() },
  'codex-threads.service': { configureCodexThreadImport: () => undefined, codexThreadImportEvents: new EventEmitter() },
  'machine-secrets.service': {
    migrateSessionPassphrases: () => undefined, machineSecrets: { getForConfig: record('ssh.key') },
    stripPassphrase: (value: unknown) => value },
  'browser.service': {}, 'session-title.service': {}, 'desktop-project-metadata': {
    findDesktopProjectMetadata: async ({host}: {host: string}) => {
      calls.push('metadata:' + host);
      return { name: 'Desktop project' };
    },
  },
  'remote-session-discovery': {},
};
const loader = Module as typeof Module & { _load: (name: string, parent: NodeModule, main: boolean) => unknown };
const load = loader._load;
loader._load = function (name, parent, main) {
  const key = name.startsWith('.') ? name.slice(name.lastIndexOf('/') + 1) : name;
  if (/[/\\]src[/\\]main[/\\]/.test(parent?.filename) && Object.prototype.hasOwnProperty.call(mocks, key)) {
    return mocks[key];
  }
  return load.call(this, name, parent, main);
};
after(() => {
  loader._load = load;
  rmSync(root, { recursive: true, force: true });
});
const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
const ipc = { on: () => undefined, handle: (key: string, fn: () => Promise<unknown>) => handlers.set(key, fn) } as unknown as Electron.IpcMain;
async function register() {
  const { registerWorkspaceHandlers } = await import('../src/main/ipc/workspace.ipc');
  const { registerCodexHandlers } = await import('../src/main/ipc/codex.ipc');
  const { registerSessionHandlers, sessionService } = await import('../src/main/ipc/session.ipc');
  const { registerSSHHandlers } = await import('../src/main/ipc/ssh.ipc');
  // No background discovery, persistence or archive sweep timers.
  Object.assign(sessionService, { persistDiscoveredSessions: () => undefined, getMergedSessions: () => [] });
  registerCodexHandlers(ipc);
  registerSSHHandlers(ipc);
  const timers = { setTimeout, setInterval };
  try {
    Object.assign(globalThis, { setTimeout: () => 0, setInterval: () => 0 });
    registerSessionHandlers(ipc);
    registerWorkspaceHandlers(ipc);
  } finally { Object.assign(globalThis, timers); }
  return sessionService;
}
const ready = register();
async function invoke(channel: string, ...args: unknown[]) {
  await ready;
  const handler = handlers.get(channel);
  assert.ok(handler, channel);
  return handler({}, ...args);
}

for (const id of ['remote', 'stale', 'mixed', 'unknown', 'empty', 'missing', 'mismatch']) {
  test('Codex refuses ' + id + ' before inspecting keys, creating env or starting a harness', async () => {
    await invoke(C.CODEX_RUN, id, 'question');
    assert.deepEqual(calls, []);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /AgentRun|machine|not found/i);
  });
}
for (const id of ['local', 'ssh']) {
  test('Codex keeps the ' + id + ' working directory and env destination', async () => {
    await invoke(C.CODEX_RUN, id, 'question');
    assert.deepEqual(errors, []);
    assert.deepEqual(calls, ['intercept', 'keys', 'keys', ...(id === 'ssh'
      ? ['ssh.env', 'run:/repo'] : ['env', 'chmod', 'run:' + root])]);
  });
}

for (const id of ['remote', 'stale']) {
  for (const [channel, arg] of [
    [C.SESSION_REWIND_FORK, 'message'], [C.SESSION_CREATE_FORK, 'end'], [C.SESSION_FAST_STACK_FORK, undefined],
  ] as const) {
    test(channel + ' refuses ' + id + ' before transcript, SDK or state changes', async () => {
      const error = await invoke(channel, id, arg).catch(e => e);
      assert.deepEqual(calls, []);
      assert.match(String(error), /AgentRun/);
    });
  }
}
test('Fast Stack refuses direct service calls, including chats without a native ID', async () => {
  const service = await ready;
  for (const mapping of [nativeId, 'new']) {
    records.set('sdkSessionMappings.remote', mapping);
    await assert.rejects(service.fastStackForkInPlace('remote'), /AgentRun/);
    assert.deepEqual(calls, []);
  }
});

for (const [field, value] of Object.entries({
  setupScript: 'echo unsafe', machineId: 'local', repoPath: root, worktreePath: root,
  sshConfig, containerId: 'container', openclawConfig: {}, agentrunConfig: undefined,
  backend: 'local', projectId: 'local-project', nativeProjectPath: root, parentRepoPath: root,
  remoteProfileId: 'other', remoteNativeSessionId: 'other', remoteHarness: 'claude', remoteAgentProvider: 'hermes',
})) {
  test('session update refuses ' + field + ' before merging or writing files', async () => {
    const error = await invoke(C.SESSION_UPDATE, 'remote', { [field]: value, name: 'not applied' }).catch(e => e);
    assert.deepEqual(calls, []);
    assert.deepEqual(records.get('sessions.remote'), remote);
    assert.match(String(error), /AgentRun|host|machine/i);
  });
}
test('session updates cannot replace the AgentRun server, agent or run', async () => {
  for (const key of ['serverId', 'serverUrl', 'agentId', 'runId']) {
    await assert.rejects(invoke(C.SESSION_UPDATE, 'remote', { agentrunConfig: { ...config, [key]: 'changed' } }));
  }
  assert.deepEqual(calls, []);
});
test('generic updates cannot assign an AgentRun host to a local chat', async () => {
  await assert.rejects(invoke(C.SESSION_UPDATE, 'local', { agentrunConfig: config }), /AgentRun|host|machine/i);
  assert.deepEqual(calls, []);
});
test('session updates cannot detach a chat with only an AgentRun machine marker', async () => {
  await assert.rejects(invoke(C.SESSION_UPDATE, 'unknown', { machineId: 'local' }), /AgentRun|host|machine/i);
  await assert.rejects(invoke(C.SESSION_UPDATE, 'unknown', { setupScript: 'echo unsafe' }), /AgentRun|host|machine/i);
  assert.deepEqual(calls, []);
});
test('metadata updates keep the AgentRun host and local setup still writes', async () => {
  const result = await invoke(C.SESSION_UPDATE, 'remote', { name: 'renamed' }) as Session;
  assert.equal(result.name, 'renamed');
  assert.deepEqual(result.agentrunConfig, config);
  await invoke(C.SESSION_UPDATE, 'local', { setupScript: 'echo test' });
  assert.deepEqual(calls, ['set:sessions.remote', 'write', 'set:sessions.local']);
});
test('metadata edits preserve a run that advances while the session is loading', async () => {
  const service = await ready;
  const rename = service.updateSession('remote', { name: 'new name' });
  const advanced = { ...config, runId: 'latest', cursor: 'new cursor' };
  records.set('sessions.remote', { ...remote, agentrunConfig: advanced });
  await rename;
  assert.deepEqual((records.get('sessions.remote') as Session).agentrunConfig, advanced);
});
test('local and SSH Fast Stack retain their native and remote routes', async () => {
  for (const id of ['local', 'ssh']) {
    const result = await invoke(C.SESSION_FAST_STACK_FORK, id) as { mode: string };
    assert.equal(result.mode, id === 'local' ? 'native' : 'remote');
  }
  assert.equal(calls.filter(c => c === 'prepare').length, 2);
  assert.equal(calls.filter(c => c === 'sdk.fork').length, 1);
});

for (const id of ['remote', 'stale', 'unknown', 'mixed', 'ssh', 'docker', 'empty', 'mismatch', 'missing']) {
  test('teleport refuses ' + id + ' before setup or copy', async () => {
    for (const syncSettings of [false, true]) {
      const result = await invoke(C.SSH_TELEPORT_SESSION, {
        sourceSessionId: id, destinationConfig: { ...sshConfig, syncSettings },
      }) as { success: boolean; error: string };
      assert.deepEqual(calls, []);
      assert.equal(result.success, false);
      assert.match(result.error, /local|not found|machine|remote/i);
    }
  });
}
test('local teleport reaches setup and copy in order', async () => {
  await invoke(C.SSH_TELEPORT_SESSION, { sourceSessionId: 'local', destinationConfig: sshConfig });
  assert.deepEqual(calls.filter(c => c !== 'progress'), ['connect', 'setup', 'copy']);
});

test('reverse teleport cannot download a mixed AgentRun and SSH chat', async () => {
  const result = await invoke(C.SSH_DOWNLOAD_SESSION, 'mixed', {}) as { success: boolean };
  assert.deepEqual(calls, []);
  assert.equal(result.success, false);
});

test('desktop metadata skips remote paths, mixed hosts and missing AgentRun configs', async () => {
  const service = await ready;
  const stored = Object.fromEntries(sessions.map(s => [s.id, records.get('sessions.' + s.id)]));
  // Give each forbidden host its own path so lookup deduplication cannot hide a local probe.
  for (const id of ['stale', 'unknown', 'backend', 'null-config']) {
    (stored[id] as Session).worktreePath = '/server/' + id;
  }
  records.set('sessions', stored);
  await service.refreshNativeProjectMetadata(true);
  assert.deepEqual(calls.filter(c => c.startsWith('metadata:')).sort(), ['metadata:local', 'metadata:ssh.example']);
  for (const id of ['remote', 'stale', 'mixed', 'unknown', 'backend', 'null-config']) {
    assert.equal((records.get('sessions.' + id) as Session).nativeProjectName, undefined);
  }
  for (const id of ['local', 'ssh']) {
    assert.equal((records.get('sessions.' + id) as Session).nativeProjectName, 'Desktop project');
  }
});

test('a stale desktop metadata lookup cannot change an AgentRun chat', async () => {
  await ready;
  const { SessionService } = await import('../src/main/services/session.service');
  const service = new SessionService();
  records.set('sessions', { local });
  const lookup = service.refreshNativeProjectMetadata(true);
  const changed = { ...local, agentrunConfig: config };
  records.set('sessions.local', changed);
  await lookup;
  assert.deepEqual(records.get('sessions.local'), changed);
  assert.deepEqual(calls, ['metadata:local']);
});

for (const id of ['remote', 'stale', 'mixed', 'unknown', 'backend', 'null-config', 'mismatch']) {
  test('branch and worktree requests never use a checkout for ' + id, async () => {
    for (const channel of [W.CHAT_LIST_BRANCHES, W.CHAT_PREPARE_WORKTREE]) {
      await assert.rejects(invoke(channel, id, 'main'), /AgentRun|machine|not found/i);
      assert.deepEqual(calls, []);
    }
  });
}
for (const id of ['local', 'ssh']) {
  test('branch and worktree requests keep the ' + id + ' checkout', async () => {
    records.set('sdkSessionMappings.' + id, 'new');
    const name = id === 'ssh' ? 'remote' : 'main';
    assert.deepEqual(await invoke(W.CHAT_LIST_BRANCHES, id), { branches: [name], current: name });
    const next = await invoke(W.CHAT_PREPARE_WORKTREE, id, name) as Session;
    assert.equal(next.isWorktree, true);
    assert.deepEqual(calls, id === 'ssh'
      ? ['ssh.key', 'ssh.git', 'history', 'ssh.key', 'ssh.worktree', 'ssh.set-workdir', 'set:sessions.ssh']
      : ['local.git', 'history', 'local.worktree', 'set:sessions.local']);
  });
}

test('startup repairs only a stale local stamp on an unambiguous AgentRun chat', async () => {
  await ready;
  const { SessionService } = await import('../src/main/services/session.service');
  const legacy = { ...remote, machineId: 'local', worktreePath: '/repo/.claudette-worktrees/wt' };
  const mixed = { ...legacy, id: 'mixed', sshConfig };
  const broken = { ...legacy, id: 'broken', agentrunConfig: { ...config, agentId: '' } };
  const stored = { remote: legacy, mixed, broken };
  records.set('sessions', stored);
  for (const s of Object.values(stored)) records.set('sessions.' + s.id, s);
  const service = new SessionService();
  const restored = await service.getSession(legacy.id);
  assert.deepEqual(restored, { ...legacy, machineId: 'agentrun:box' });
  assert.deepEqual(agentRunChatConfig(restored), config);
  assert.throws(() => agentRunChatConfig(records.get('sessions.mixed') as Session), /machine/);
  assert.deepEqual(calls, ['set:sessions.remote']);
  records.set('sessions', { ...stored, remote: restored });
  new SessionService();
  assert.deepEqual(calls, ['set:sessions.remote']);
});
