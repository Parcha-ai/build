import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { AgentRunServersService } from '../src/main/services/agentrun/agentrun-servers.service';
import { RunStorage } from '../src/main/services/agentrun/run-storage';
import { IPC_CHANNELS } from '../src/shared/constants/channels';
import type { Session } from '../src/shared/types';

class Store {
  data = new Map<string, unknown>();
  get(key: string, fallback?: unknown) { return this.data.get(key) ?? fallback; }
  set(key: string, value: unknown) { this.data.set(key, value); }
  delete(key: string) { this.data.delete(key); }
}
class Contents extends EventEmitter {
  isDestroyed() { return false; }
  selections: string[] = [];
  send(channel: string, id: string) {
    if (channel === IPC_CHANNELS.AGENTRUN_SELECT_CHAT) this.selections.push(id);
  }
}
const windowFor = () => ({
  webContents: new Contents(), focused: true, activations: 0, isDestroyed: () => false, isVisible: () => true,
  isMinimized: () => false, isFocused() { return this.focused; },
  show() { this.activations++; }, focus() { this.focused = true; },
});
class Notice extends EventEmitter {
  static shown: Notice[] = [];
  static isSupported() { return true; }
  closed = false;
  constructor(readonly options: Electron.NotificationConstructorOptions) { super(); }
  show() { Notice.shown.push(this); }
  close() { this.closed = true; }
}
async function until(check: () => boolean) {
  for (let i = 0; i < 300 && !check(); i++) await sleep(10);
  assert(check(), String(check));
}

test('two watching windows share one claim, with approvals only in the bound window and revoke before logout, removal or deletion', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'tool-windows-'));
  const app = Object.assign(new EventEmitter(), { getPath: () => directory });
  const parent = windowFor();
  const other = windowFor();
  const servers = new Store();
  const connections = new AgentRunServersService({ servers, secrets: new Store(), safeStorage: {
    isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text), decryptString: bytes => bytes.toString(),
  } });
  const selected = { id: 'machine', url: 'https://example.invalid', label: 'Test', signedIn: false };
  servers.set('servers', { machine: selected });
  const rows: Record<string, Session> = {};
  const requests: string[] = [];
  const results = new Map<string, unknown>();
  const approvals: unknown[] = [];
  const readers: unknown[] = [];
  let reads = 0;
  const mocks = new Map<string, unknown>([
    ['electron', { app, Notification: Notice, powerMonitor: new EventEmitter(), BrowserWindow: {
      fromWebContents: (wc: Contents) => wc === parent.webContents ? parent : other,
      getFocusedWindow: () => parent.focused ? parent : other,
    } }],
    ['../src/main/cached-store', { CachedStore: class {
      get(key: string, fallback?: unknown) { return key === 'sessions' ? rows : rows[key.split('.')[1]] ?? fallback; }
    } }],
    ['../src/main/services/agentrun/agentrun-servers.service', { agentRunServersService: connections }],
    ['../src/main/services/session-activity.service', { noteSessionActivity() { /* synthetic */ } }],
    ['../src/main/services/agentrun/tool-approval', { askToolApproval: async (window: unknown) => {
      approvals.push(window);
      return true;
    } }],
    ['../src/main/services/agentrun/tool-readers', { prepareTool: (_chat: unknown, _tool: unknown, wc: unknown) => {
      readers.push(wc);
      return { valid: () => true, cleanup() { /* synthetic */ }, read: async () => {
        reads++;
        return { status: 'ok', captain: { state: 'idle', active: 0, waiting: 0, tasks: [] } };
      } };
    } }],
  ]);
  for (const [name, exports] of mocks) {
    const file = require.resolve(name);
    const previous = require.cache[file];
    require.cache[file] = Object.assign(new Module(file), { exports, loaded: true });
    t.after(() => {
      if (previous) require.cache[file] = previous;
      else delete require.cache[file];
    });
  }
  t.after(() => { app.emit('will-quit'); rmSync(directory, { recursive: true, force: true }); });
  const calls = new Set<string>();
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const path = new URL(input).pathname;
    requests.push(path);
    const op = path.split('/').at(-1);
    if (op === 'sign-in') return Response.json({}, { headers: { 'set-cookie': 'agentrun-session=test' } });
    if (op === 'capabilities') return Response.json({ contract: 'agentrun.v2/0', features: { client_tools: { version: 1, harnesses: ['pi'] } } });
    if (op === 'timeline') {
      if (calls.has(path)) await sleep(20000, undefined, { signal: init.signal ?? undefined }).catch(() => undefined);
      calls.add(path);
      return Response.json({ run_id: path.split('/')[3], rows: [], drop: [], next_after: 1, reset: false, final: false,
        unchanged: false, has_more: false, status: 'working', state: 'working' });
    }
    if (op === 'lease') return Response.json({ generation: 1, expires_at: Date.now() + 30000 });
    if (op === 'pending') {
      if (calls.has(path)) return Response.json({}, { status: 409 });
      calls.add(path);
      return Response.json({ calls: [{ call_id: 'a'.repeat(64), generation: 1, turn: 1, tool: 'captain_status',
        arguments: {}, args_digest: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a', deadline: Date.now() + (path.includes('/timeout/') ? 1000 : 59999) }] });
    }
    if (op === 'result') results.set(path, JSON.parse(String(init.body)).result);
    return Response.json({ state: op === 'claim' ? 'claimed' : op === 'result' ? 'completed' : 'revoked' });
  });
  const { agentRunService } = await import('../src/main/services/agentrun/agentrun.service');
  type Watch = (event: { sender: Contents }, ids: string[], active: string) => void;
  const handlers = new Map<string, Watch>();
  agentRunService.register({ handle: (key: string, value: Watch) => handlers.set(key, value) } as unknown as Electron.IpcMain);
  const watch = handlers.get(IPC_CHANNELS.AGENTRUN_WATCH_CHATS);
  assert(watch);
  for (const id of ['away', 'manual', 'timeout', 'delete', 'logout', 'remove']) {
    if (!connections.credential('machine')) await connections.signIn('machine', 'test');
    const row = rows[id] = { id, name: 'Synthetic', projectId: 'p',
      agentrunConfig: { harness: 'pi', agentId: 'agent', serverId: selected.id, serverUrl: selected.url, clientTools: ['captain_status'] },
    } as Session;
    agentRunService.bindNewTools(row, parent.webContents as unknown as Electron.WebContents);
    assert(row.agentrunConfig);
    row.agentrunConfig.runId = id;
    const storage = new RunStorage(join(directory, 'agentrun-chats'), id);
    storage.saveJournal({ toolInstallation: storage.readTools()?.binding.grant.installation_id, runId: id, agentId: 'agent', serverId: 'machine', pending: [], accepted: [] });
    const elsewhere = ['away', 'manual', 'timeout', 'logout'].includes(id);
    parent.focused = !elsewhere;
    const count = Notice.shown.length;
    const before = reads;
    const activates = parent.activations;
    watch({ sender: other.webContents }, [id], id);
    watch({ sender: parent.webContents }, [id], id === 'away' ? '' : id);
    const prefix = '/v2/runs/' + id + '/client-tools/';
    if (elsewhere) {
      await until(() => Notice.shown.length > count);
      const notice = Notice.shown[count];
      assert.deepEqual(notice.options, { title: 'Synthetic', body: 'Captain status' });
      assert.equal(parent.activations, activates);
      assert.equal(reads, before);
      assert(!requests.includes(prefix + 'result'));
      if (id === 'away') {
        notice.emit('click');
        assert.equal(parent.activations, activates + 1);
        assert.deepEqual(parent.webContents.selections, [id]);
        assert.deepEqual(other.webContents.selections, []);
        await sleep(150);
        assert.equal(reads, before, 'click without renderer selection cannot read');
        watch({ sender: parent.webContents }, [id], id);
      }
      if (id === 'manual') parent.focused = true;
      if (id === 'logout') await connections.signOut('machine');
      await until(() => notice.closed);
      notice.emit('click');
      assert.equal(parent.activations, activates + (id === 'away' ? 1 : 0), 'late click ignored');
    }
    if (id !== 'logout') await until(() => requests.includes(prefix + 'result'));
    assert.equal(Notice.shown.length, count + Number(elsewhere));
    assert.equal(requests.filter(path => path === prefix + 'claim').length, 1);
    if (id === 'timeout') assert.deepEqual(results.get(prefix + 'result'), { status: 'unavailable' });
    if (id === 'timeout' || id === 'logout') assert.equal(reads, before);
    else assert.equal(reads, before + 1);
    if (id !== 'remove' && id !== 'logout') {
      delete rows[id];
      await agentRunService.remove(id);
      assert.equal(storage.readTools(), undefined);
    } else if (id === 'logout') {
      assert(requests.indexOf(prefix + 'revoke') < requests.indexOf('/v2/auth/sign-out'));
      assert.equal(storage.readTools()?.revoked, true);
    } else await connections.remove('machine');
    assert.equal(requests.filter(path => path === prefix + 'revoke').length, 1);
  }
  assert.equal(reads, 4);
  assert.equal(approvals.length, reads);
  assert(approvals.every(window => window === parent));
  assert(readers.every(contents => contents === parent.webContents));
});
