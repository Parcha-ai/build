// node --test -r ts-node/register/transpile-only test/agentrun-extensions.ts
import assert from 'node:assert/strict';
import Module from 'node:module';
import { beforeEach, test } from 'node:test';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IPC_CHANNELS as C } from '../src/shared/constants/channels';
import type { Session } from '../src/shared/types';

const local = { id: 'local', worktreePath: '/fake/checkout' } as Session;
const remote = {
  id: 'remote', worktreePath: '', repoPath: '',
  agentrunConfig: { runId: 'fixture', serverId: 'box', serverUrl: 'https://box.example' },
} as Session;
const sessions = [
  local, remote,
  { ...local, id: 'docker', containerId: 'box', worktreePath: '/fake/docker' },
  { ...remote, id: 'stale', worktreePath: local.worktreePath },
  { ...local, id: 'ssh', sshConfig: { host: 'test', remoteWorkdir: '/remote' } },
  { ...remote, id: 'mixed', containerId: 'box' },
];
const byId = (id: string) => sessions.find(s => s.id === id);
const calls: string[] = [];
const record = (name: string) => async () => { calls.push(name); return []; };
const effects: (() => void)[] = [];
const state = { sessions, permissionMode: {} };
const useSessionStore = Object.assign((select: (s: typeof state) => unknown) => select(state), { getState: () => state });
const fakes: Record<string, unknown> = {
  'session.ipc': { sessionService: { getSession: (id: string) => {
    if (!byId(id)) calls.push('discovery');
    return byId(id);
  } } },
  'cached-store': { CachedStore: class {
    get(key: string) {
      if (key === 'sessions') return Object.fromEntries(sessions.map(s => [s.id, s]));
      if (key === 'sessions.mismatch') return local;
      return key.startsWith('sessions.') ? byId(key.slice('sessions.'.length)) : undefined;
    }
  } },
  'store-names': { getSessionStoreName: () => 'fake' },
  'fs/promises': { readdir: record('local.readdir'), stat: record('local.stat'), readFile: record('local.read') },
  os: { homedir: () => '/fake/home' },
  child_process: { spawn: () => { calls.push('local.spawn'); throw Error('unexpected spawn'); } },
  'ssh.service': { sshService: {
    scanRemoteCommands: record('ssh.commands'), scanRemoteSkills: record('ssh.skills'), scanRemoteAgents: record('ssh.agents'),
  } },
  'node-pty': {},
  'session.store': { useSessionStore },
  CommandAutocomplete: () => null,
  'lucide-react': { Square: () => null },
  react: { ...React, useEffect: (effect: () => void) => effects.push(effect) },
};
Object.assign(globalThis, { window: { electronAPI: { extensions: {
  scanCommands: record('ui.commands'), scanSkills: record('ui.skills'), scanAgents: record('ui.agents'),
} } } });

const loader = Module as typeof Module & { _load: (name: string, parent: NodeModule, main: boolean) => unknown };
const load = loader._load;
loader._load = function (name, parent, main) {
  const key = name.startsWith('.') ? name.split('/').pop() || '' : name;
  if (Object.prototype.hasOwnProperty.call(fakes, key)) return fakes[key];
  return load.call(this, name, parent, main);
};
type Handler = (...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();
async function loadModules() {
  try {
    const { registerExtensionHandlers } = await import('../src/main/ipc/extension.ipc');
    const { slashWorkflowService } = await import('../src/main/services/slash-workflow.service');
    const { ExtensionService } = await import('../src/main/services/extension.service');
    const { default: CompactInputArea } = await import('../src/renderer/components/command-center/CompactInputArea');
    const ipc = { handle: (key: string, handler: Handler) => handlers.set(key, handler) };
    registerExtensionHandlers(ipc as unknown as Electron.IpcMain);
    return { ExtensionService, CompactInputArea, slashWorkflowService };
  } finally {
    loader._load = load;
  }
}
const ready = loadModules();
const scans = [C.EXTENSION_SCAN_COMMANDS, C.EXTENSION_SCAN_SKILLS, C.EXTENSION_SCAN_AGENTS];
beforeEach(async () => { await ready; calls.length = 0; effects.length = 0; });

async function invoke(channel: string, ...args: unknown[]) {
  const fn = handlers.get(channel);
  assert.ok(fn);
  return fn({}, ...args);
}

for (const id of ['remote', 'stale', 'mixed', 'missing', 'mismatch', '']) {
  test('scan IPC never touches disk for ' + (id || 'empty ID'), async () => {
    const results = await Promise.allSettled(scans.map(channel =>
      invoke(channel, { sessionId: id, projectPath: '/fake/../checkout' })));
    assert.deepEqual(calls, []);
    assert.ok(results.every(result => result.status === 'rejected'));
  });
}

test('local scan methods deny AgentRun before walking directories or using cached data', async () => {
  const { ExtensionService } = await ready;
  const service = new ExtensionService();
  for (const method of ['scanCommands', 'scanSkills', 'scanAgents', 'scanRootSkills'] as const) {
    const result = await Promise.allSettled([service[method]('', remote)]);
    assert.deepEqual(calls, []);
    assert.equal(result[0].status, 'rejected');
    await service[method](local.worktreePath, local);
    calls.length = 0;
    await assert.rejects(service[method](local.worktreePath, remote), /box.example/);
  }
});

test('command lookup, source listing and legacy path-only scans cannot bypass host checks', async () => {
  await assert.rejects(invoke(C.EXTENSION_GET_COMMAND, 'test', { sessionId: remote.id }), /desktop extensions/);
  await assert.rejects(invoke(C.EXTENSION_LIST_AVAILABLE_SKILLS, 'fake', { sessionId: remote.id }), /desktop extensions/);
  for (const channel of scans) await assert.rejects(invoke(channel, '/fake/checkout'), /Chat not found/);
  assert.deepEqual(calls, []);
});

test('skill installation cannot run npx for an AgentRun session', async () => {
  const result = await invoke(C.EXTENSION_INSTALL_SKILL, 'fake', { sessionId: remote.id });
  assert.deepEqual(calls, []);
  assert.match(JSON.stringify(result), /desktop extensions/);
});

for (const id of ['remote', 'local', 'ssh']) {
  test('compact composer extension effects for ' + id, async () => {
    const { CompactInputArea } = await ready;
    renderToStaticMarkup(createElement(CompactInputArea, { sessionId: id, isStreaming: false }));
    assert.ok(effects.length > 0);
    effects.forEach(effect => effect());
    assert.deepEqual(calls, id === 'remote' ? [] : ['ui.commands', 'ui.skills', 'ui.agents']);
  });
}

test('local and Docker scan locally, SSH scans remotely', async () => {
  for (const sessionId of ['local', 'docker', 'ssh']) {
    calls.length = 0;
    for (const channel of scans) await invoke(channel, { sessionId, projectPath: '/fake/' + sessionId });
    if (sessionId === 'ssh') assert.deepEqual(calls, ['ssh.commands', 'ssh.skills', 'ssh.agents']);
    else assert.ok(calls.includes('local.readdir'));
  }
});

test('slash command lookup preserves the chat owner when calling the extension service', async () => {
  const { slashWorkflowService } = await ready;
  for (const session of [remote, { ...remote, worktreePath: local.worktreePath }, null, local]) {
    const result = await slashWorkflowService.resolveInvocation(remote.id, '/project-command', session);
    assert.deepEqual(calls, []);
    assert.equal(result, null);
  }
});
