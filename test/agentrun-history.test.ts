import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { IPC_CHANNELS } from '../src/shared/constants/channels';
import type { AgentRunHistoryPage, AgentRunHistoryQuery, AgentRunSnapshot, Session } from '../src/shared/types';
import { AgentRunClient, type AgentRunCredential } from '../src/main/services/agentrun/agentrun-client';
import { RunStorage } from '../src/main/services/agentrun/run-storage';

class ChatWindow extends EventEmitter {
  snapshots: AgentRunSnapshot[] = [];
  isDestroyed() { return false; }
  send(channel: string, snapshot: AgentRunSnapshot) {
    assert.equal(channel, IPC_CHANNELS.AGENTRUN_SNAPSHOT);
    this.snapshots.push(snapshot);
  }
}

async function until(ready: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!ready()) {
    assert(Date.now() < deadline, 'Timed out waiting for ' + ready);
    await sleep(10);
  }
}

// Exercise the registered IPC, real client, durable cache, journal and timeline.
// Only Electron and its machine/credential storage are replaced.
test('open server history over HTTP', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-history-'));
  const app = Object.assign(new EventEmitter(), { getPath: () => dir });
  const powerMonitor = new EventEmitter();
  const file = join(dir, 'sessions.json');
  const owner = { kind: 'session', cookie: 'session=fake' } as const;
  let credential: AgentRunCredential | undefined = owner;
  let signedIn = true;
  let accounts = true;
  let authStatus = 200;
  let replaceOwner = false;
  let advanced = false;
  let changed = false;
  let expired = 0;
  const activity = '2026-01-02T12:00:00.000Z';
  const paths: URL[] = [];
  const writes: string[] = [];
  const explicitReplies: string[] = [];
  const modelReplies: { cookie?: string; body: string }[] = [];
  const cursors: number[] = [];
  const summary = (run_id: string) => ({
    run_id, agent_id: 'agent', title: 'Example ' + run_id, agent_name: 'Sample agent', status: 'completed',
  });
  const samples: Record<string, object> = {
    approval: { status: 'input_required', pending: { kind: 'approval', id: 'pending', tool: 'example' } },
    chat: { revision: 'old' }, draft: {}, workflow: { kind: 'workflow' }, pane: { pane: 'codex' },
    unknown: { revision: 'missing', updated_at: undefined }, failed: { status: 'failed' },
    imported: { imported_from: { source: 'example' } }, wrong: { run_id: 'other' },
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url || '', 'http://localhost');
    paths.push(url);
    const reply = (data: unknown, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (req.method === 'POST' && url.pathname === '/v2/runs/chat/messages' && req.headers['idempotency-key'] === 'explicit') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        explicitReplies.push(body);
        reply({ run_id: 'chat', message_id: 'reply', mode: 'follow_up' });
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v2/runs/chat/messages' && req.headers['idempotency-key'] === 'held') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        modelReplies.push({ cookie: req.headers.cookie, body });
        if (modelReplies.length === 1) {
          credential = { kind: 'session', cookie: 'session=replaced' };
          req.socket.destroy();
        } else reply({ run_id: 'chat', message_id: 'second', mode: 'follow_up' });
      });
      return;
    }
    if (req.method !== 'GET') {
      writes.push(req.method + ' ' + url.pathname);
      return reply({}, 405);
    }
    if (req.headers.cookie !== owner.cookie && req.headers.cookie !== 'session=replaced') return reply({}, 401);
    switch (url.pathname) {
      case '/v2/auth/session':
        if (replaceOwner) credential = { ...owner };
        return reply({ accounts, signed_in: signedIn, password_set: true }, authStatus);
      case '/v2/capabilities': return reply({ contract: 'agentrun.v2/0' });
      case '/v2/runs':
        return url.searchParams.has('cursor')
          ? reply({ runs: ['pane', 'unknown', 'failed', 'imported', 'gone'].map(summary), next_cursor: null })
          : reply({ runs: ['chat', 'workflow', 'chat'].map(summary), next_cursor: 'next +=/' });
      case '/v2/agents/agent':
        return reply({ agent_id: 'agent', revision: 'new', definition: { harness: 'pi', instructions: 'omit' } });
      case '/v2/agents/agent/revisions':
        return url.searchParams.get('cursor') === 'older'
          ? reply({ revisions: [{ revision: 'old', definition: { harness: 'codex', model: 'example-model' } }], next_cursor: null })
          : reply({ revisions: [], next_cursor: 'older' });
    }
    const id = url.pathname.split('/')[3];
    if (!samples[id]) return reply({}, 404);
    if (url.pathname === '/v2/runs/' + id) {
      return reply({
        ...summary(id), kind: changed ? 'workflow' : 'agentic', revision: 'new', updated_at: activity,
        created_at: '2026-01-01T00:00:00Z', input: { content: 'omit' }, ...samples[id],
      });
    }
    if (url.pathname === '/v2/runs/' + id + '/timeline') {
      const after = Number(url.searchParams.get('after'));
      cursors.push(after);
      if (id === 'approval') return reply({
        run_id: id, rows: [], drop: [], reset: true, next_after: 1, status: 'input_required',
        state: 'waiting', final: false, has_more: false, poll_after_ms: 10000,
      });
      const next = after === 0 ? 1 : advanced && id === 'chat' ? 3 : 2;
      return reply({
        run_id: id, rows: next === after ? [] : [{
          id: String(next), seq: next, kind: next === 1 ? 'user_message' : 'final_answer',
          text: ['', 'Question', 'Answer', 'Later answer'][next], timestamp: activity,
        }],
        drop: [], reset: !after, next_after: next, status: 'completed', state: 'idle',
        final: true, has_more: next === 1, unchanged: next === after,
      });
    }
    return reply({}, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port;
  const machines = {
    get: (id: string) => ({ id, label: 'Example', url, signedIn: !!credential, authKind: 'session' }),
    credential: () => credential,
    client: () => new AgentRunClient(url, credential),
    markSignedOut: () => { expired++; credential = undefined; },
  };
  for (const [name, exports] of Object.entries({
    electron: { app, powerMonitor },
    'electron-store': class { store = {}; path = file; },
    '../src/main/services/agentrun/agentrun-servers.service': { agentRunServersService: machines },
  })) {
    const path = require.resolve(name);
    const previous = require.cache[path];
    require.cache[path] = Object.assign(new Module(path), { exports, loaded: true });
    t.after(() => {
      if (previous) require.cache[path] = previous;
      else delete require.cache[path];
    });
  }
  const { CachedStore } = await import('../src/main/cached-store');
  const { getSessionStoreName } = await import('../src/main/store-names');
  const store = new CachedStore({ name: getSessionStoreName() });
  t.after(() => {
    app.emit('will-quit');
    store.flushToDisk();
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(writes, [], 'listing, opening and replay must be GET-only');
  });

  const { registerAgentRunHandlers } = await import('../src/main/ipc/agentrun.ipc');
  const { agentRunService } = await import('../src/main/services/agentrun/agentrun.service');
  const handlers = new Map<string, unknown>();
  const ipc = { handle: (key: string, handler: unknown) => handlers.set(key, handler) } as unknown as Parameters<typeof registerAgentRunHandlers>[0];
  registerAgentRunHandlers(ipc);
  agentRunService.register(ipc);
  const first = new ChatWindow();
  const second = new ChatWindow();
  const list = (handlers.get(IPC_CHANNELS.AGENTRUN_LIST_RUNS) as
    (e: object, id: string, query?: AgentRunHistoryQuery) => Promise<AgentRunHistoryPage>).bind(null, {}, 'machine');
  const open = handlers.get(IPC_CHANNELS.AGENTRUN_OPEN_RUN) as
    (e: { sender: ChatWindow }, id: string, run: string) => Promise<Session>;
  const select = (run: string, machine = 'machine', sender = first) => open({ sender }, machine, run);
  const watch = handlers.get(IPC_CHANNELS.AGENTRUN_WATCH_CHATS) as (e: { sender: ChatWindow }, ids: string[]) => void;

  await t.test('requires a current owner, including on direct open and after credentials change', async () => {
    for (credential of [undefined, { kind: 'bearer', token: 'fake' }] as const) {
      await assert.rejects(list(), /owner password/);
      await assert.rejects(select('chat'), /owner password/);
    }
    assert.equal(paths.length, 0);
    credential = owner;
    accounts = false;
    await assert.rejects(list(), /owner password/);
    accounts = true;
    signedIn = false;
    await assert.rejects(select('chat'), /owner password/);
    assert.equal(expired, 1);
    credential = owner;
    signedIn = true;
    authStatus = 403;
    await assert.rejects(list(), /refused access/);
    authStatus = 401;
    replaceOwner = true;
    await assert.rejects(list(), /owner password/);
    assert.equal(expired, 1, 'old request cannot clear replacement sign-in');
    authStatus = 200;
    await assert.rejects(select('chat'), /sign-in changed/);
    replaceOwner = false;
    assert(paths.every(p => p.pathname === '/v2/auth/session'));
    assert.equal(store.has('sessions'), false);
  });

  await t.test('filters, pages, resolves the pinned harness and only returns picker metadata', async () => {
    const page = await list({ status: 'completed' });
    assert.equal(page.nextCursor, 'next +=/');
    assert.equal(page.runs.length, 2);
    assert.deepEqual(page.runs[0], {
      runId: 'chat', agentId: 'agent', agentName: 'Sample agent', title: 'Example chat',
      status: 'completed', lastActivity: activity, harness: 'codex', unavailableReason: undefined,
    });
    assert.match(page.runs[1].unavailableReason || '', /Workflow/);
    assert.equal(paths.filter(p => p.pathname === '/v2/agents/agent').length, 1);
    const more = await list({ cursor: page.nextCursor, status: 'completed' });
    const requests = paths.filter(p => p.pathname === '/v2/runs');
    assert.equal(requests.length, 2);
    assert(requests.every(p => p.searchParams.get('status') === 'completed' && p.searchParams.get('limit') === '12'));
    assert.equal(requests[1].searchParams.get('cursor'), page.nextCursor);
    assert.equal(more.nextCursor, null);
    assert(more.runs.every(r => r.unavailableReason));
    assert.equal(more.runs[1].lastActivity, undefined);
    assert.equal(more.runs[1].harness, undefined);
    assert.equal(store.has('sessions'), false);
    await assert.rejects(list({ status: 'invalid' }), /Invalid/);
  });

  await t.test('rechecks eligibility on open without trusting the earlier page', async () => {
    changed = true;
    await assert.rejects(select('chat'), /Workflow/);
    changed = false;
    await assert.rejects(select('wrong'), /different run/);
    await assert.rejects(select('unknown'), /harness/);
    await assert.rejects(select('pane'), /CLI/);
    await assert.rejects(select('../other'), /Invalid/);
    assert.equal(store.has('sessions'), false);
  });

  await t.test('two concurrent opens share one persisted chat and replay all pages, then catch up again', async () => {
    const [a, b] = await Promise.all([select('chat'), select('chat', 'machine', second)]);
    assert.equal(a.id, b.id);
    assert.equal(a.agentrunConfig?.runId, 'chat');
    assert.equal(a.agentrunConfig?.harness, 'codex');
    assert.equal(a.agentrunConfig?.model, 'example-model');
    assert.equal(a.machineId, 'agentrun:machine');
    assert.equal(a.lastActivityAt, activity);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).sessions), [a.id]);
    watch({ sender: first }, [a.id]);
    watch({ sender: second }, [b.id]);
    await until(() => second.snapshots.at(-1)?.messages.length === 2);
    assert.deepEqual(cursors, [0, 1]);
    assert.deepEqual(first.snapshots.at(-1)?.messages.map(m => m.content), ['Question', 'Answer']);
    advanced = true;
    assert.equal((await select('chat')).id, a.id);
    await until(() => first.snapshots.at(-1)?.messages.length === 3);
    assert.deepEqual(cursors, [0, 1, 2]);
    assert.notEqual((await select('chat', 'another-machine')).id, a.id);
    watch({ sender: second }, []);
    watch({ sender: first }, []);
  });

  await t.test('restores a hidden chat by journal ID and holds an interrupted send across sleep', async () => {
    const config = { serverId: 'machine', serverUrl: url, agentId: 'agent', harness: 'pi' };
    const storage = new RunStorage(join(dir, 'agentrun-chats'), 'stored');
    storage.saveJournal({ ...config, runId: 'draft', pending: [{ key: 'interrupted', text: 'Pending' }], accepted: [] });
    store.set('discoveredSessions.stored', { id: 'stored', name: 'Saved name', tabHidden: true, status: 'stopped', agentrunConfig: config });
    store.set('sessionArchive.stored', { archivedAt: '2026-01-02T12:00:00Z' });
    const session = await select('draft');
    assert.equal(session.id, 'stored');
    assert.equal(session.name, 'Saved name');
    assert.equal(session.tabHidden, false);
    assert.ok(session.unarchivedAt);
    assert.equal(store.get('sessions.stored.agentrunConfig.runId'), 'draft');
    watch({ sender: first }, [session.id]);
    await until(() => first.snapshots.at(-1)?.sessionId === 'stored' && first.snapshots.at(-1)?.messages.length === 2);
    assert.match(first.snapshots.at(-1)?.notice ?? '', /pending/);
    const reads = cursors.length;
    powerMonitor.emit('suspend');
    powerMonitor.emit('resume');
    await until(() => cursors.length > reads);
    assert.equal(storage.readJournal()?.pending.length, 1);
    assert.equal(first.snapshots.at(-1)?.running, false);
    assert.deepEqual(writes, []);
    watch({ sender: first }, []);
  });

  await t.test('a fast reply cannot silently decline a pending approval during history catch-up', async () => {
    const chat = await select('approval');
    const config = chat.agentrunConfig;
    assert(config);
    const reply = () => agentRunService.send(chat.id, config, { text: 'Hello' });
    assert.throws(reply, /history to load/);
    watch({ sender: first }, [chat.id]);
    assert.throws(reply, /history to load/);
    await until(() => !!first.snapshots.at(-1)?.permission);
    assert.throws(reply, /Allow or deny/);
    watch({ sender: first }, []);
  });

  await t.test('only an explicit reply posts a message and targets the same run', async () => {
    const session = await select('chat');
    const config = session.agentrunConfig;
    assert(config);
    watch({ sender: first }, [session.id]);
    await until(() => first.snapshots.at(-1)?.sessionId === session.id && !first.snapshots.at(-1)?.notice);
    assert.deepEqual(writes, []);
    assert.equal(explicitReplies.length, 0);
    agentRunService.send(session.id, config, { key: 'explicit', text: 'One follow-up' });
    await until(() => first.snapshots.at(-1)?.notice?.includes('queued') === true);
    assert.deepEqual(explicitReplies, [JSON.stringify({ content: 'One follow-up' })]);
    assert.equal(first.snapshots.at(-1)?.runId, 'chat');
    watch({ sender: first }, []);
  });

  await t.test('replacing the owner cookie recovers a held selector without restarting Build', async () => {
    const session = await select('chat');
    const storage = new RunStorage(join(dir, 'agentrun-chats'), session.id);
    storage.saveJournal({
      agentId: 'agent', serverId: 'machine', runId: 'chat', accepted: [],
      pending: [{ text: 'Example', key: 'held', expiresAt: Date.now() + 60000,
        selector: { model: 'example/next', expect_mode: 'follow_up', follow_up_after: '1.00' } }],
    });
    const prior = cursors.length;
    watch({ sender: first }, [session.id]);
    await until(() => first.snapshots.at(-1)?.heldModelSend === true && !first.snapshots.at(-1)?.running);
    await until(() => cursors.length > prior && cursors.at(-1) === 3);
    const retry = handlers.get(IPC_CHANNELS.AGENTRUN_RETRY_HELD_MODEL_SEND) as (e: object, id: string) => void;
    await until(() => first.snapshots.at(-1)?.messages.length === 3);
    retry({}, session.id);
    await until(() => !!first.snapshots.at(-1)?.error?.includes('owner session changed'));
    retry({}, session.id);
    await until(() => storage.readJournal()?.accepted.includes('held') === true);
    assert.deepEqual(modelReplies.map(r => r.cookie), [owner.cookie, 'session=replaced']);
    assert.equal(modelReplies[0].body, modelReplies[1].body);
    watch({ sender: first }, []);
  });

  await t.test('an unreachable server reports offline without signing out', async () => {
    server.close();
    server.closeAllConnections();
    await assert.rejects(list(), /offline or unreachable/);
    assert.equal(expired, 1);
  });
});
