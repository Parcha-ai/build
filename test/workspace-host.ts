// node --test -r ts-node/register/transpile-only test/workspace-host.ts
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Module from 'node:module';
import type { Session } from '../src/shared/types';
import { IPC_CHANNELS as C } from '../src/shared/constants/channels';
import { chatMediaSrc } from '../src/shared/utils/chat-media';

const root = mkdtempSync(join(tmpdir(), 'workspace-host-'));
after(() => rmSync(root, { recursive: true, force: true }));
const local = { id: 'local', worktreePath: root, repoPath: root, branch: 'test' };
const server = { serverId: 'a', serverUrl: 'https://box.example', agentId: 'agent', harness: 'pi' };
const remote = { ...local, id: 'remote', worktreePath: '', repoPath: '', agentrunConfig: server };
const sessions = [
  local, remote, { ...remote, id: 'stale', worktreePath: root, repoPath: root },
  { ...local, id: 'docker', containerId: 'box' },
  { ...local, id: 'ssh', sshConfig: { host: 'ssh.example', username: 'user', remoteWorkdir: root } },
  { ...remote, id: 'mixed', containerId: 'box' },
  { ...local, id: 'ssh-home', worktreePath: '~/repo', sshConfig: { host: 'ssh.example', remoteWorkdir: '~/repo' } },
];
const session = (id: string) => id === 'mismatched' ? local : sessions.find(s => s.id === id);
let calls: string[] = [];
beforeEach(() => { calls = []; });
const record = (name: string, result?: unknown) => () => { calls.push(name); return result; };
const channel = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
const sshService = {
  createShell: record('ssh.shell', channel),
  readRemoteFile: (id: string, _config: unknown, path: string) =>
    record(id === 'ssh-home' ? 'ssh.read ' + path : 'ssh.read', 'remote')(),
  writeRemoteFile: record('ssh.write'), getRemoteBranch: async () => record('ssh.branch', 'remote')(),
  listRemoteFilesRecursive: record('ssh.list', []),
  runRemoteCommand: (id: string) => record('ssh.exec', id === 'ssh-home' ? '/home/test' : '')(),
};
class GitService {
  constructor() {
    return new Proxy(this, { get: (_, key) => record('git.' + String(key), null) });
  }
}
class CachedStore {
  get(key: string) { return key.startsWith('sessions.') ? session(key.slice(9)) : undefined; }
}

// Load the real handlers, substituting only their external effects. Never start
// Electron, a shell or git, or let a path supplied by a test touch the disk.
const fakes: Record<string, unknown> = {
  electron: { shell: { openPath: record('openPath', '') } },
  'node-pty': { spawn: (file: string) => record('pty.spawn ' + file, { onData: () => undefined, onExit: () => undefined })() },
  'fs/promises': {
    readFile: record('fs.read', 'local'), writeFile: record('fs.write'), mkdir: record('fs.mkdir'),
    readdir: record('fs.list', []), stat: async () => record('fs.stat', null)(),
  },
  child_process: {
    execFile: () => { calls.push('execFile'); throw Error('unexpected local exec'); },
    spawn: () => { calls.push('spawn'); throw Error('unexpected local process'); },
  },
  'cached-store': { CachedStore }, 'store-names': { getSessionStoreName: () => 'fake' },
  'session.ipc': { sessionService: { getSession: session } },
  'git.service': { GitService }, 'ssh.service': { sshService },
  'transcript.service': { transcriptService: {} }, 'docker.service': { DockerService: class {} },
};
const loader = Module as typeof Module & { _load: (name: string, parent: NodeModule, main: boolean) => unknown };
const load = loader._load;
loader._load = function (name, parent, main) {
  const key = name.startsWith('.') ? name.slice(name.lastIndexOf('/') + 1) : name;
  if (Object.prototype.hasOwnProperty.call(fakes, key)) return fakes[key];
  return load.call(this, name, parent, main);
};
const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
const ipc = { handle: (key: string, fn: () => Promise<unknown>) => handlers.set(key, fn) };
async function invoke(key: string, ...args: unknown[]) {
  const handler = handlers.get(key);
  assert.ok(handler, key);
  return handler({}, ...args);
}
async function loadHandlers() {
  try {
    const fs = await import('../src/main/ipc/fs.ipc');
    const git = await import('../src/main/ipc/git.ipc');
    const { TerminalService } = await import('../src/main/services/terminal.service');
    fs.registerFsHandlers(ipc as unknown as Electron.IpcMain);
    git.registerGitHandlers(ipc as unknown as Electron.IpcMain);
    return { fs, terminal: new TerminalService() };
  } finally {
    loader._load = load;
  }
}
const ready = loadHandlers();
const denied = /This chat runs on box\.example\./;
for (const id of ['remote', 'stale']) {
  test(id + ' AgentRun terminal never spawns a shell', async () => {
    const { terminal } = await ready;
    const error = await terminal.createTerminal(id).catch(e => e);
    assert.deepEqual(calls, []);
    assert.match(String(error), denied);
  });
  for (const path of [join(root, 'secret'), '../secret', 'src/file.ts:42']) {
    test(id + ' AgentRun read/write/open ' + path, async () => {
      await ready;
      const results = await Promise.all([
        invoke(C.FS_READ_FILE, path, id), invoke(C.FS_WRITE_FILE, path, 'x', id), invoke(C.FS_OPEN_PATH, path, id),
      ]);
      assert.deepEqual(calls, []);
      for (const result of results) {
        assert.equal((result as { success: boolean }).success, false);
        assert.match((result as { error: string }).error, denied);
      }
    });
  }
  test(id + ' AgentRun listing, search and media never resolve locally', async () => {
    const { fs } = await ready;
    const results = await Promise.allSettled([C.FS_LIST_FILES, C.FS_SEARCH_FILES, C.FS_SEARCH_SYMBOLS].map(c => invoke(c, id, 'x')));
    const src = chatMediaSrc(join(root, 'private.png'), id);
    assert.ok(src);
    const media = await fs.resolveChatMediaFile(src);
    assert.deepEqual(calls, []);
    assert.equal(media, null);
    for (const result of results) {
      assert.ok(result.status === 'rejected');
      assert.match(String(result.reason), denied);
    }
  });
  test(id + ' AgentRun git never calls local git or opens a watcher', async () => {
    await ready;
    const results = await Promise.allSettled([
      C.GIT_STATUS, C.GIT_LOG, C.GIT_BRANCHES, C.GIT_CHECKOUT, C.GIT_DIFF, C.GIT_COMMIT,
      C.GIT_PUSH, C.GIT_PULL, C.GIT_CLONE, C.GIT_REMOTE_BRANCH, C.GIT_WATCH_BRANCH, C.GIT_UNWATCH_BRANCH, C.GIT_PULL_REQUEST_STATUS,
    ].map(c => invoke(c, id, 'arg')));
    const board = await invoke(C.GIT_PULL_REQUEST_BOARD, [id]) as Record<string, { available: boolean }>;
    assert.deepEqual(calls, []);
    assert.equal(board[id].available, false);
    for (const result of results) {
      assert.ok(result.status === 'rejected');
      assert.match(String(result.reason), denied);
    }
  });
}
test('unknown and contradictory sessions cannot fall back to the Mac', async () => {
  const { terminal } = await ready;
  for (const id of ['missing', 'mixed', 'mismatched', '']) {
    await assert.rejects(terminal.createTerminal(id));
    await assert.rejects(invoke(C.GIT_PUSH, id));
    assert.equal((await invoke(C.FS_READ_FILE, '../x', id) as { success: boolean }).success, false);
  }
  assert.deepEqual(calls, []);
});
for (const id of ['local', 'docker', 'ssh']) {
  test(id + ' keeps its terminal, file and git routes', async () => {
    const { terminal } = await ready;
    await terminal.createTerminal(id);
    const read = await invoke(C.FS_READ_FILE, 'file.ts', id);
    assert.deepEqual(read, { success: true, content: id === 'ssh' ? 'remote' : 'local' });
    await invoke(C.FS_WRITE_FILE, 'file.ts', 'ok', id);
    await invoke(C.GIT_STATUS, id);
    assert.deepEqual(calls, id === 'ssh' ? ['ssh.shell', 'ssh.read', 'ssh.write', 'ssh.branch'] :
      ['pty.spawn ' + (id === 'docker' ? 'docker' : process.platform === 'win32' ? 'powershell.exe' : process.env.SHELL || '/bin/zsh'), 'fs.read', 'fs.mkdir', 'fs.write', 'git.getStatus']);
  });
}

test('a missing or forged media owner cannot select a Mac file', async () => {
  const { fs } = await ready;
  assert.equal(await fs.resolveChatMediaFile('build-media://file/?path=/tmp/test.png'), null);
  assert.equal(chatMediaSrc('build-media://file/?path=/tmp/test.png&session=local', remote.id), undefined);
  assert.equal(await fs.resolveChatMediaFile('build-media://file/?path=/tmp/test.png&session=missing'), null);
  assert.deepEqual(calls, []);
});

test('SSH search stays remote and unsupported git mutations cannot reach local git', async () => {
  await ready;
  await invoke(C.FS_SEARCH_FILES, 'ssh', "don't");
  await invoke(C.FS_SEARCH_SYMBOLS, 'ssh', 'foo');
  for (const key of [C.GIT_COMMIT, C.GIT_CHECKOUT, C.GIT_PUSH, C.GIT_PULL, C.GIT_CLONE]) {
    await assert.rejects(invoke(key, 'ssh', 'x'), /SSH/);
  }
  assert.deepEqual(calls, ['ssh.exec', 'ssh.list']);
});

test('a local write cannot escape the worktree', async () => {
  await ready;
  const result = await invoke(C.FS_WRITE_FILE, '../escape', 'data', local.id);
  assert.deepEqual(result, { success: false, error: 'Path is outside the session worktree' });
  assert.deepEqual(calls, []);
});

test('SSH resolves a home-relative worktree on the remote machine', async () => {
  await ready;
  await invoke(C.FS_READ_FILE, 'src/file.ts:42', 'ssh-home');
  assert.deepEqual(calls, ['ssh.exec', 'ssh.read /home/test/repo/src/file.ts']);
});

test('AgentRun host methods refuse direct use even without an IPC check', async () => {
  await ready;
  const { hostFor } = await import('../src/main/services/hosts/workspace-host');
  const host = hostFor(remote as Session);
  assert.equal(host.kind, 'agentrun');
  assert.equal(host.capabilities.size, 0);
  assert.deepEqual(await host.state(), {
    kind: 'unavailable', reason: 'This chat runs on box.example. Its terminal is not available yet.',
  });
  await assert.rejects(host.wake(), denied);
  await assert.rejects(host.spawn('pty'), denied);
  await assert.rejects(host.exec(['git', 'status']), denied);
  await assert.rejects(host.files.list(), denied);
  await assert.rejects(host.files.read('../x'), denied);
  await assert.rejects(host.files.write('/tmp/x', 'content'), denied);
  assert.throws(() => host.git(), denied);
  assert.deepEqual(calls, []);
});
