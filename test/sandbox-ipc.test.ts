// node --test -r ts-node/register/transpile-only test/sandbox-ipc.test.ts
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Module from 'node:module';
import test from 'node:test';
import { IPC_CHANNELS as C } from '../src/shared/constants/channels';

test('sandbox IPC routes by chat and waits for the terminal subscriber', async t => {
  const calls: unknown[] = [];
  const sessions = new Map(['empty', 'stale'].map(id => [id, {
    id, worktreePath: id === 'stale' ? '/desktop' : '', repoPath: '', agentrunConfig: { serverId: 'test', runId: 'example' },
  }]));
  const ipc = Object.assign(new EventEmitter(), {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn),
  });
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const messages: unknown[] = [];
  const sender = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    send: (...args: unknown[]) => messages.push(args),
  });
  const invoke = async (channel: string, ...args: unknown[]) => {
    const fn = handlers.get(channel);
    assert.ok(fn, channel);
    return fn({ sender }, ...args);
  };
  let fastExit = true;
  const host = {
    kind: 'agentrun',
    require() { /* Supported by the fixture. */ },
    state() { calls.push('state'); return { kind: 'asleep', canWake: true }; },
    wake() { calls.push('wake'); },
    files: {
      list() { calls.push('list'); return [{ type: 'file', name: 'file.ts', relativePath: 'src/file.ts', path: 'src/file.ts' }]; },
      read(path: string) { calls.push(['read', path]); return 'export const test = 1'; },
      write(path: string, text: string) { calls.push(['write', path, text]); },
    },
    exec(argv: string[]) {
      calls.push(argv);
      if (argv.includes('TeSt')) {
        return './src/file.ts:7:// test\n./src/file.ts:29:export const test = 1\n./another.ts:480:class TestRunner {}\n';
      }
      return './src/file.ts:2:match\n';
    },
    spawn(id: string) {
      return {
        id,
        onData: (fn: (text: string) => void) => fn('first and last output'),
        onExit: (fn: (reason: string) => void) => { if (fastExit) fn('Processes ended when the sandbox stopped'); },
        write: (data: string) => calls.push(['input', data]),
        resize: (cols: number, rows: number) => calls.push(['resize', cols, rows]),
        close: () => calls.push('close'),
      };
    },
  };
  const forbidden = () => { calls.push('local'); throw new Error('unexpected local access'); };
  const mocks: Record<string, unknown> = {
    'computer-client': { WORKSPACE: '/workspace' },
    'workspace-host': { hostFor: (session: { id: string }) => {
      assert.ok(sessions.has(session.id));
      return host;
    } },
    'cached-store': { CachedStore: class { get(key: string) { return sessions.get(key.slice('sessions.'.length)); } } },
    'store-names': { getSessionStoreName: () => 'mock' },
    'session.ipc': { sessionService: { getSession: (id: string) => sessions.get(id) } },
    'ssh.service': { sshService: {} },
    'fs/promises': { readFile: forbidden, writeFile: forbidden, readdir: forbidden },
    electron: { shell: { openPath: forbidden } },
    index: { getMainWindow: forbidden },
  };
  const loader = Module as typeof Module & { _load(name: string, parent: NodeModule, main: boolean): unknown };
  const load = loader._load;
  loader._load = (name, parent, main) => {
    const key = name.startsWith('.') ? name.slice(name.lastIndexOf('/') + 1) : name;
    if (Object.prototype.hasOwnProperty.call(mocks, key)) return mocks[key];
    return load(name, parent, main);
  };
  try {
    const fs = await import('../src/main/ipc/fs.ipc');
    const terminal = await import('../src/main/ipc/terminal.ipc');
    fs.registerFsHandlers(ipc as unknown as Electron.IpcMain);
    terminal.registerTerminalHandlers(ipc as unknown as Electron.IpcMain);
  } finally {
    loader._load = load;
  }

  await t.test('state polling never wakes and only a valid chat can request wake', async () => {
    await invoke(C.SANDBOX_STATE, 'empty');
    await invoke(C.SANDBOX_STATE, 'empty');
    await assert.rejects(invoke(C.SANDBOX_WAKE, 'missing'));
    assert.deepEqual(calls.splice(0), ['state', 'state']);
    await invoke(C.SANDBOX_WAKE, 'empty');
    assert.deepEqual(calls.splice(0), ['wake', 'state']);
  });
  for (const id of sessions.keys()) {
    await t.test(id + ' workspace uses sandbox paths and argv', async () => {
      await invoke(C.FS_LIST_FILES, id);
      await invoke(C.FS_READ_FILE, 'src/file.ts', id);
      await invoke(C.FS_WRITE_FILE, 'src/file.ts', 'ok', id);
      const term = '-$(example)';
      const results = await invoke(C.FS_SEARCH_FILES, id, term) as Array<{ relativePath: string; filePath: string }>;
      assert.equal(results[0]?.relativePath, 'src/file.ts');
      assert.equal(results[0]?.filePath, '/workspace/src/file.ts');
      const argv = calls.pop() as string[];
      assert.equal(argv[0], 'grep');
      assert.equal(argv.some(arg => arg.startsWith('--include=')), false, 'also search text files without a code extension');
      assert.deepEqual(argv.slice(-3), ['--', term, '.']);
      assert.deepEqual(await invoke(C.FS_OPEN_PATH, '/desktop', id), {
        success: false, error: 'Opening files is unavailable on this host.',
      });
      assert.deepEqual(calls.splice(0), ['list', ['read', 'src/file.ts'], ['write', 'src/file.ts', 'ok']]);
    });
  }
  await t.test('symbol search uses a single fixed-string grep and preserves declaration line numbers', async () => {
    const results = await invoke(C.FS_SEARCH_SYMBOLS, 'stale', 'TeSt');
    assert.equal(calls.length, 1);
    const argv = calls.shift() as string[];
    assert.deepEqual(argv.slice(0, 2), ['grep', '-rnIH']);
    assert.deepEqual(argv.slice(-5), ['-i', '-F', '--', 'TeSt', '.']);
    assert.deepEqual(results, [
      { name: 'test', kind: 'const', path: '/workspace/src/file.ts', relativePath: 'src/file.ts', lineNumber: 29, detail: 'export const test = 1' },
      { name: 'TestRunner', kind: 'class', path: '/workspace/another.ts', relativePath: 'another.ts', lineNumber: 480, detail: 'class TestRunner {}' },
    ]);
  });
  await t.test('fast exit preserves the first output before the exit event', async () => {
    const id = await invoke(C.TERMINAL_CREATE, 'empty');
    assert.deepEqual(messages, []);
    ipc.emit(C.TERMINAL_LISTEN, { sender }, id);
    assert.deepEqual(messages, [
      [C.TERMINAL_OUTPUT + ':' + id, 'first and last output'],
      [C.TERMINAL_EXIT + ':' + id, 'Processes ended when the sandbox stopped'],
    ]);
  });
  await t.test('only the owner window can control a terminal and closing it releases the process', async () => {
    fastExit = false;
    calls.length = 0;
    const id = await invoke(C.TERMINAL_CREATE, 'empty');
    const other = { sender: new EventEmitter() };
    ipc.emit(C.TERMINAL_INPUT, other, id, 'ignore');
    ipc.emit(C.TERMINAL_RESIZE, other, id, 5, 6);
    ipc.emit(C.TERMINAL_CLOSE, other, id);
    ipc.emit(C.TERMINAL_LISTEN, { sender }, id);
    ipc.emit(C.TERMINAL_INPUT, { sender }, id, 'test');
    ipc.emit(C.TERMINAL_RESIZE, { sender }, id, 100, 25);
    sender.emit('destroyed');
    ipc.emit(C.TERMINAL_INPUT, { sender }, id, 'ignore');
    assert.deepEqual(calls, [['input', 'test'], ['resize', 100, 25], 'close']);
    assert.equal(sender.listenerCount('destroyed'), 0);
  });
});
