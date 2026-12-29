import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { IPC_CHANNELS } from '../src/shared/constants/channels';
import type { AgentRunSnapshot } from '../src/shared/types';
import { AgentRunClient } from '../src/main/services/agentrun/agentrun-client';

class WindowStub extends EventEmitter {
  snapshots: AgentRunSnapshot[] = [];
  isDestroyed() { return false; }
  send(channel: string, value: AgentRunSnapshot) {
    assert.equal(channel, IPC_CHANNELS.AGENTRUN_SNAPSHOT);
    this.snapshots.push(value);
  }
}

async function until(ready: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!ready()) {
    assert(Date.now() < deadline, 'Timed out waiting for ' + ready);
    await sleep(10);
  }
}

test('two windows share one reader, sleep and quit detach, wake catches up without a send', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-windows-'));
  const app = Object.assign(new EventEmitter(), { getPath: () => dir });
  const powerMonitor = new EventEmitter();
  const reads: number[] = [];
  const writes: string[] = [];
  let closed = 0;
  let awake = false;
  const server = createServer((req, res) => {
    const url = new URL(req.url || '', 'http://localhost');
    if (req.method !== 'GET') writes.push(url.pathname);
    if (url.pathname === '/v2/capabilities') return res.end(JSON.stringify({ contract: 'agentrun.v2/0' }));
    const after = Number(url.searchParams.get('after'));
    reads.push(after);
    const cursor = awake ? 20 : 10;
    if (after === cursor) {
      res.once('close', () => { closed++; });
      return;
    }
    res.end(JSON.stringify({
      run_id: 'r', rows: [{ id: String(cursor), kind: 'text_block', seq: cursor, text: awake ? 'after' : 'before' }],
      drop: [], reset: !after, next_after: cursor, status: 'working', state: 'working',
      final: false, has_more: false, unchanged: false, poll_after_ms: 1,
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const client = new AgentRunClient('http://127.0.0.1:' + address.port);
  const session = { id: 'chat', agentrunConfig: { serverId: 's', agentId: 'a', runId: 'r', harness: 'codex' } };
  // Use the real main-process registry and real HTTP connections with simulated Electron events.
  const mocks = new Map<string, unknown>([
    ['electron', { app, powerMonitor }],
    ['../src/main/cached-store', { CachedStore: class { get() { return session; } } }],
    ['../src/main/services/session-activity.service', { noteSessionActivity: () => undefined }],
    ['../src/main/services/agentrun/agentrun-servers.service', {
      agentRunServersService: { credential: () => true, client: () => client },
    }],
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
  t.after(() => {
    app.emit('will-quit');
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  const { agentRunService } = await import('../src/main/services/agentrun/agentrun.service');
  type Watch = (event: { sender: WindowStub }, ids: string[]) => void;
  const handlers = new Map<string, Watch>();
  agentRunService.register({
    handle: (channel: string, handler: Watch) => handlers.set(channel, handler),
  } as unknown as Parameters<typeof agentRunService.register>[0]);
  const watch = handlers.get(IPC_CHANNELS.AGENTRUN_WATCH_CHATS);
  assert(watch);
  const first = new WindowStub();
  const second = new WindowStub();
  watch({ sender: first }, ['chat']);
  watch({ sender: second }, ['chat']);
  await until(() => reads.length >= 2);
  assert.deepEqual(reads, [0, 10]);
  assert(first.snapshots.some(s => s.messages[0]?.content === 'before'));
  assert(second.snapshots.some(s => s.messages[0]?.content === 'before'));
  first.emit('destroyed');
  assert.equal(closed, 0);
  powerMonitor.emit('suspend');
  await until(() => closed === 1);
  awake = true;
  powerMonitor.emit('resume');
  await until(() => reads.length >= 4);
  assert.deepEqual(reads, [0, 10, 10, 20]);
  assert.deepEqual(second.snapshots.at(-1)?.messages.map(m => m.content), ['before', 'after']);
  watch({ sender: second }, []);
  await until(() => closed === 2);
  watch({ sender: second }, ['chat']);
  await until(() => reads.length === 5);
  app.emit('will-quit');
  await until(() => closed === 3);
  assert.deepEqual(writes, []);
});
