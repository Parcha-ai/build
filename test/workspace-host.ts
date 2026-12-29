// node --test -r ts-node/register/transpile-only test/workspace-host.ts
import assert from 'node:assert/strict';
import { after, beforeEach, test, type TestContext } from 'node:test';
import { createServer, type Server } from 'node:http';
import { AgentRunClient } from '../src/main/services/agentrun/agentrun-client';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Module from 'node:module';
import type { Branch, Commit, GitStatus, Session } from '../src/shared/types';
import { IPC_CHANNELS as C } from '../src/shared/constants/channels';
import { chatMediaSrc } from '../src/shared/utils/chat-media';

const root = mkdtempSync(join(tmpdir(), 'workspace-host-'));
after(() => rmSync(root, { recursive: true, force: true }));
const local = { id: 'local', worktreePath: root, repoPath: root, branch: 'test' };
const server = { serverId: 'a', serverUrl: 'https://box.example', agentId: 'agent', harness: 'pi' };
const remote = { ...local, id: 'remote', worktreePath: '', repoPath: '', agentrunConfig: server };
const sandbox = { ...remote, id: 'sandbox', worktreePath: root, agentrunConfig: { ...server, runId: 'fixture' } };
let api: AgentRunClient;
const sessions = [
  sandbox,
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
  'agentrun-servers.service': { agentRunServersService: { credential: () => ({}), client: () => api } },
  electron: { app: { getPath: () => root }, shell: { openPath: record('openPath', '') } },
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
const denied = /This chat runs on box\.example\.|Send a message to start this run/;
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

test('AgentRun host refuses access before the first run even without an IPC check', async () => {
  await ready;
  const { hostFor } = await import('../src/main/services/hosts/workspace-host');
  const host = hostFor(remote as Session);
  assert.equal(host.kind, 'agentrun');
  assert.equal(host.capabilities.size, 0);
  assert.deepEqual(await host.state(), {
    kind: 'starting', reason: 'Send a message to start this run.',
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

async function connectFakeComputer(t: TestContext, http: Server) {
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => { http.close(); http.closeAllConnections(); });
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  api = new AgentRunClient('http://127.0.0.1:' + address.port);
}

test('live sandbox IPC uses only the run even if the session has a stale desktop path', async t => {
  const { terminal } = await ready;
  const methods: string[] = [];
  const content = Buffer.from('界'.repeat(200000));
  const writes: Buffer[] = [];
  let asleep = true;
  let closed: (() => void) | undefined;
  const close = new Promise<void>(resolve => { closed = resolve; });
  const http = createServer(async (req, res) => {
    assert.equal(req.url, '/v2/runs/fixture/computer/call');
    assert.equal(req.headers['agentrun-wake'], undefined);
    let data = '';
    for await (const chunk of req) data += chunk;
    const { method, params } = JSON.parse(data);
    methods.push(method);
    const ok = (value: unknown) => res.end(JSON.stringify({ ok: true, value }));
    if (asleep) {
      assert.equal(method, 'hello');
      return res.end(JSON.stringify({ ok: false, error: { code: 'refused', message: 'no computer yet' } }));
    }
    switch (method) {
      case 'hello': return ok({ protocol: '0.2', os: 'linux', groups: ['exec', 'processes', 'files'] });
      case 'files.list':
        assert.equal(params.path, '/workspace');
        return ok(params.offset
          ? { entries: [{ type: 'file', path: '/workspace/repo/a.ts' }], truncated: false }
          : { entries: [{ type: 'dir', path: '/workspace/repo' }], truncated: true });
      case 'files.stat':
        if (params.path.endsWith('/link')) return ok({ type: 'symlink', target: '/tmp' });
        return ok(params.path.endsWith('.ts') ? { type: 'file', size: content.length, mode: 0o755, mtimeMs: 1 } : { type: 'dir' });
      case 'files.read': {
        assert.equal(params.path, '/workspace/repo/a.ts');
        const bytes = content.subarray(params.offset, params.offset + 512 * 1024);
        return ok({ data: bytes.toString('base64'), size: content.length, eof: params.offset + bytes.length === content.length });
      }
      case 'files.write':
        assert.match(params.path, /^\/workspace\/repo\/\.build-/);
        assert.equal(params.offset ?? 0, Buffer.concat(writes).length);
        writes.push(Buffer.from(params.data, 'base64'));
        return ok({ size: Buffer.concat(writes).length });
      case 'files.move':
        assert.equal(params.to, '/workspace/repo/a.ts');
        assert.equal(params.overwrite, true);
        return ok({});
      case 'exec.run':
        assert.deepEqual(params.argv.slice(-3), ['--', '$(echo bad)', '.']);
        assert.equal(params.cwd, '/workspace');
        return ok({ stdout: Buffer.from('./repo/a.ts:2:text').toString('base64'), stderr: '', exitCode: 0, truncated: false, timedOut: false });
      case 'process.start':
        assert.equal(params.cwd, '/workspace');
        return ok({ id: 'p1', pid: 1 });
      case 'process.read': return;
      case 'process.signal': closed?.(); return ok({});
      default: assert.fail('Unexpected sandbox call ' + method);
    }
  });
  await connectFakeComputer(t, http);
  const id = sandbox.id;
  await assert.rejects(terminal.createTerminal(id), /not started/);
  await assert.rejects(invoke(C.FS_LIST_FILES, id), /not started/);
  assert.deepEqual(methods, ['hello', 'hello']);
  asleep = false;
  const files = await invoke(C.FS_LIST_FILES, id) as Array<{ path: string }>;
  assert.deepEqual(files.map(f => f.path), ['/workspace/repo', '/workspace/repo/a.ts']);
  for (const path of ['../a.ts', '/workspace2/a.ts', 'repo/../a.ts', '/tmp/x', 'link/a.ts', 'repo/link', 'a\\b', 'x\0y']) {
    for (const result of [await invoke(C.FS_READ_FILE, path, id), await invoke(C.FS_WRITE_FILE, path, 'x', id)]) {
      assert.equal((result as { success: boolean }).success, false, path);
    }
  }
  assert.ok(!methods.includes('files.read') && !methods.includes('files.write'));
  assert.deepEqual(await invoke(C.FS_READ_FILE, 'repo/a.ts', id), { success: true, content: content.toString() });
  assert.deepEqual(await invoke(C.FS_WRITE_FILE, '/workspace/repo/a.ts', content.toString(), id), { success: true });
  assert.deepEqual(Buffer.concat(writes), content);
  assert.equal(methods.at(-1), 'files.move');
  const matches = await invoke(C.FS_SEARCH_FILES, id, '$(echo bad)') as Array<{ relativePath: string }>;
  assert.equal(matches[0].relativePath, 'repo/a.ts');
  const tab = await terminal.createTerminal(id);
  terminal.closeTerminal(tab);
  await close;
  assert.deepEqual(calls, []);
});

test('Git IPC runs only in the sandbox checkout and never wakes a parked run', async t => {
  await ready;
  const checkout = mkdtempSync(join(tmpdir(), 'sandbox-checkout-'));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  // Only the fake computer is allowed to execute Git. Build's process and
  // GitService calls remain intercepted by the same traps as the other tests.
  const git = (args: string[]) => spawnSync('git', args, {
    cwd: checkout, encoding: 'buffer',
    env: { PATH: process.env.PATH, HOME: checkout, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  assert.equal(git(['init', '-q', '-b', 'main']).status, 0);
  assert.equal(git(['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'base']).status, 0);
  const path = ':(glob)*\n--odd\t$(false)';
  writeFileSync(join(checkout, path), 'new file\n');
  writeFileSync(join(checkout, 'other'), 'keep unstaged');
  let asleep = true;
  const commands: string[][] = [];
  const http = createServer(async (req, res) => {
    assert.equal(req.headers['agentrun-wake'], undefined);
    if (req.url === '/v2/runs/fixture') {
      return res.end(JSON.stringify({ run_id: 'fixture', idle_paused: true }));
    }
    assert.equal(req.url, '/v2/runs/fixture/computer/call');
    let data = '';
    for await (const chunk of req) data += chunk;
    const { method, params } = JSON.parse(data);
    const ok = (value: unknown) => res.end(JSON.stringify({ ok: true, value }));
    if (asleep) {
      assert.equal(method, 'hello');
      res.writeHead(409);
      return res.end(JSON.stringify({ error: { code: 'computer_not_live', message: 'parked' } }));
    }
    if (method === 'hello') return ok({ protocol: '0.2', os: 'linux', groups: ['exec', 'files'] });
    if (method === 'files.stat') {
      assert.equal(params.path, '/workspace/repo');
      assert.equal(params.follow, false);
      return ok({ type: 'dir' });
    }
    assert.equal(method, 'exec.run');
    assert.equal(params.cwd, '/workspace/repo');
    assert.equal(params.argv[0], 'git');
    assert.ok(params.argv.includes('--git-dir=.git'));
    commands.push(params.argv);
    const result = git(params.argv.slice(1));
    return ok({
      stdout: result.stdout.toString('base64'), stderr: result.stderr.toString('base64'),
      exitCode: result.status, signal: result.signal, truncated: false, timedOut: false,
    });
  });
  await connectFakeComputer(t, http);
  const id = sandbox.id;
  for (const key of [C.GIT_STATUS, C.GIT_LOG, C.GIT_BRANCHES, C.GIT_DIFF, C.GIT_IDENTITY]) {
    await assert.rejects(invoke(key, id), /asleep/);
  }
  assert.deepEqual(commands, []);
  asleep = false;
  const status = () => invoke(C.GIT_STATUS, id) as Promise<GitStatus>;
  const initial = await status();
  assert.equal(initial.current, 'main');
  const file = initial.files.find(f => f.path === path);
  assert.ok(file?.untracked);
  assert.match(String(await invoke(C.GIT_DIFF, id, undefined, file)), /\+new file/);
  await invoke(C.GIT_CREATE_BRANCH, id, 'work/topic');
  assert.equal((await status()).current, 'work/topic');
  await invoke(C.GIT_STAGE, id, [path]);
  assert.deepEqual((await status()).files.filter(f => f.staged).map(f => f.path), [path]);
  await invoke(C.GIT_UNSTAGE, id, [path]);
  assert.ok((await status()).files.every(f => !f.staged));
  await invoke(C.GIT_STAGE, id, [path]);
  assert.equal(await invoke(C.GIT_IDENTITY, id), null);
  await assert.rejects(invoke(C.GIT_COMMIT, id, 'no identity'), /identity|email/i);
  const identity = { name: 'Test Author', email: 'author@example.invalid' };
  const hash = await invoke(C.GIT_COMMIT, id, "it's a $(false) test", identity);
  assert.equal(await invoke(C.GIT_IDENTITY, id), null);
  const [commit] = await invoke(C.GIT_LOG, id, 1) as Commit[];
  assert.equal(commit.hash, hash);
  assert.equal(commit.author, identity.name);
  assert.equal(commit.authorEmail, identity.email);
  assert.equal(commit.message, "it's a $(false) test");
  assert.match(String(await invoke(C.GIT_DIFF, id, hash)), /\+new file/);
  assert.deepEqual((await status()).files.map(f => f.path), ['other']);
  await invoke(C.GIT_CHECKOUT, id, 'main');
  assert.equal(git(['remote', 'add', 'origin', '.']).status, 0);
  assert.equal(git(['update-ref', 'refs/remotes/origin/topic', 'HEAD']).status, 0);
  await invoke(C.GIT_CHECKOUT, id, 'topic', 'origin');
  assert.equal((await status()).tracking, 'origin/topic');
  await invoke(C.GIT_CHECKOUT, id, 'main');
  assert.ok((await invoke(C.GIT_BRANCHES, id) as Branch[]).some(b => b.name === 'main' && b.current));
  const count = commands.length;
  for (const key of [C.GIT_PUSH, C.GIT_PULL, C.GIT_CLONE]) {
    await assert.rejects(invoke(key, id), /AgentRun/);
  }
  await invoke(C.GIT_WATCH_BRANCH, id);
  await invoke(C.GIT_UNWATCH_BRANCH, id);
  await invoke(C.GIT_REMOTE_BRANCH, id);
  assert.deepEqual(await invoke(C.GIT_PULL_REQUEST_STATUS, id), { available: false, status: null });
  const board = await invoke(C.GIT_PULL_REQUEST_BOARD, [id]) as Record<string, { available: boolean }>;
  assert.equal(board[id].available, false);
  assert.equal(commands.length, count);
  assert.deepEqual(calls, []);
});

test('Git capabilities and mutations stay scoped to the selected host', async () => {
  await ready;
  const { gitCapabilities } = await import('../src/shared/utils/session-backend');
  assert.equal(gitCapabilities(sandbox as Session).stage, true);
  assert.equal(gitCapabilities(sandbox as Session).sync, false);
  assert.equal(gitCapabilities(sandbox as Session).ownerSync, true);
  assert.equal(gitCapabilities(local as Session).ownerSync, false);
  assert.equal(gitCapabilities(local as Session).sync, true);
  assert.ok(Object.values(gitCapabilities(session('ssh') as Session)).every(v => !v));
  assert.ok(Object.values(gitCapabilities(session('mixed') as Session)).every(v => !v));
  for (const id of ['ssh', 'local', 'remote', 'mixed', 'missing']) {
    await assert.rejects(invoke(C.GIT_OWNER, id, { kind: 'pull' }));
    for (const key of [C.GIT_STAGE, C.GIT_UNSTAGE, C.GIT_CREATE_BRANCH, C.GIT_IDENTITY]) {
      await assert.rejects(invoke(key, id, ['file']));
    }
  }
  for (const key of [C.GIT_LOG, C.GIT_BRANCHES, C.GIT_DIFF, C.GIT_WATCH_BRANCH, C.GIT_UNWATCH_BRANCH]) {
    await invoke(key, 'ssh');
  }
  assert.deepEqual(calls, ['ssh.branch']);
  for (const key of [C.GIT_LOG, C.GIT_BRANCHES, C.GIT_DIFF, C.GIT_COMMIT, C.GIT_CHECKOUT, C.GIT_PULL, C.GIT_PUSH]) {
    await invoke(key, 'local', 'arg');
  }
  assert.deepEqual(calls.slice(1), ['git.getLog', 'git.getBranches', 'git.getDiff', 'git.commit', 'git.checkout', 'git.pull', 'git.push']);
});

test('owner IPC uses the stored run and never routes a reviewed push to desktop Git', async t => {
  await ready;
  const review = { repo: 'example/project', branch: 'topic', commit: '1'.repeat(40) };
  const requests: string[] = [];
  await connectFakeComputer(t, createServer(async (req, res) => {
    if (req.url === '/v2/capabilities') return res.end(JSON.stringify({ contract: 'agentrun.v2/0', features: { owner_git: true } }));
    if (req.url === '/v2/auth/session') return res.end(JSON.stringify({ signed_in: true }));
    requests.push(String(req.url));
    assert.equal(req.headers['agentrun-wake'], undefined);
    res.end(JSON.stringify(review));
  }));
  api = new AgentRunClient(api.baseUrl, { kind: 'session', cookie: 'test=fixture' });
  assert.deepEqual(await invoke(C.GIT_OWNER, 'sandbox', { kind: 'review' }), { kind: 'review', review });
  const result = await invoke(C.GIT_OWNER, 'sandbox', { kind: 'push', review, runId: 'other' });
  assert.equal((result as { kind: string }).kind, 'done');
  assert.deepEqual(requests, ['/v2/runs/fixture/git/status', '/v2/runs/fixture/git/push']);
  assert.deepEqual(calls, []);
});
