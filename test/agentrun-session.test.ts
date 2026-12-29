import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AgentRunSnapshot } from '../src/shared/types';
import { AgentRunClient, type AgentRunTimelinePage } from '../src/main/services/agentrun/agentrun-client';
import { RunSession } from '../src/main/services/agentrun/run-session';
import { RunStorage } from '../src/main/services/agentrun/run-storage';

const defaultConfig = { serverId: 's', agentId: 'a', harness: 'codex', model: 'fixed', serverUrl: '', repo: 'org/repo' };
function page(cursor: number, extra: Partial<AgentRunTimelinePage> = {}): AgentRunTimelinePage {
  return {
    run_id: 'r', rows: [], drop: [], next_after: cursor, reset: false, unchanged: false, final: false,
    status: 'working', state: 'working', has_more: false, poll_after_ms: 1, ...extra,
  };
}
const terminal = { status: 'completed', state: 'idle', final: true };
const user = { id: 'u', seq: 2, kind: 'user_message', text: 'hello' };
const live = { id: 'c:live:text_block', seq: 4, kind: 'text_block', text: 'draft' };
const answer = { id: 'a', seq: 5, kind: 'final_answer', text: 'answer' };
const pages = [
  page(70, { rows: [user], reset: true, has_more: true }),
  page(76, { rows: [live] }),
  page(78, { rows: [{ ...live, text: 'updated' }], ...terminal, final: false }),
  page(80, { rows: [answer], drop: [live.id], ...terminal }),
];

async function until(ready: () => boolean) {
  const deadline = Date.now() + 6000;
  while (!ready()) {
    assert(Date.now() < deadline, 'Timed out waiting for ' + ready);
    await sleep(5);
  }
}

async function fixture(t: TestContext, handle: RequestListener, sse = false, harnessSteer = true, messageFiles = false, checkout?: {
  ownerGit: () => boolean; baseBranch: string; historyDepth: number;
}) {
  const config = { ...defaultConfig, baseBranch: checkout?.baseBranch, historyDepth: checkout?.historyDepth };
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-test-'));
  const server = createServer((req, res) => {
    if (req.url === '/v2/capabilities') {
      res.end(JSON.stringify({ contract: 'agentrun.v2/0', features: { owner_git: checkout?.ownerGit(), timeline: { sse }, messages: { steer: true, files: messageFiles } },
        harnesses: [{ id: 'pi', steer: true }, { id: config.harness, steer: harnessSteer }], limits: { idempotency_ttl_s: 120 } }));
    } else handle(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port;
  const snapshots: AgentRunSnapshot[] = [];
  const storage = new RunStorage(dir, 'chat');
  let chat: RunSession;
  function start(runId?: string) {
    chat?.close();
    chat = new RunSession('chat', { ...config, serverUrl: url, runId, cursor: 9999 },
      new AgentRunClient(url), new RunStorage(dir, 'chat'), {
        snapshot: value => snapshots.push(value), signedOut: () => assert.fail('Unexpected sign-out'),
      });
    chat.open();
    return chat;
  }
  t.after(() => {
    chat?.close();
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  return { start, snapshots, storage, latest: () => snapshots[snapshots.length - 1] };
}

for (const supported of [true, false]) {
  test('creation pins the selected checkout across retries with owner Git ' + supported, async t => {
    let offered = supported;
    const checkout = { ownerGit: () => offered, baseBranch: 'release/v2', historyDepth: 50 };
    const bodies: unknown[] = [];
    const f = await fixture(t, async (req, res) => {
      if (req.method === 'GET') return;
      assert.equal(req.url, '/v2/agents/a/runs');
      assert.equal(req.headers['idempotency-key'], 'start');
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
      if (bodies.length > 1) res.end(JSON.stringify({ run_id: 'r' }));
    }, false, true, false, checkout);
    f.start().send({ text: 'hello', key: 'start' });
    await until(() => bodies.length === 1);
    offered = !offered;
    f.start();
    await until(() => f.latest().runId === 'r');
    assert.deepEqual(bodies[0], {
      input: { content: 'hello' }, repo: 'org/repo', labels: { source: 'build-desktop' },
      ...(supported ? { base_branch: checkout.baseBranch, history_depth: checkout.historyDepth } : {}),
    });
    assert.deepEqual(bodies[1], bodies[0]);
  });
}

for (const sse of [false, true]) {
  for (let restart = 0; restart <= pages.length; restart++) {
    test(`${sse ? 'SSE' : 'long poll'} restart after page ${restart} yields the same transcript`, async t => {
      const cursors: number[] = [];
      let cut = restart;
      const f = await fixture(t, (req, res) => {
        assert.equal(req.method, 'GET');
        const url = new URL(req.url || '', 'http://localhost');
        assert.equal(url.searchParams.get('calls'), 'whole');
        assert.equal(req.headers.accept, sse ? 'text/event-stream' : 'application/json');
        const after = Number(req.headers['last-event-id'] ?? url.searchParams.get('after'));
        cursors.push(after);
        const index = pages.filter(p => p.next_after <= after).length;
        if (index === cut) return; // simulate sleep with an open read
        const next = pages[index] ?? page(80, { ...terminal, unchanged: true });
        if (sse) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`event: rows\nid: ${next.next_after}\ndata: ${JSON.stringify(next)}\n\n`);
        } else res.end(JSON.stringify(next));
      }, sse);
      const first = f.start('r');
      first.open(); // a second watcher does not open a second connection
      await until(() => restart === 0 ? cursors.length > 0 : f.storage.readTimeline()?.cursor === pages[restart - 1].next_after);
      first.close();
      const offset = cursors.length;
      cut = -1;
      const reopened = f.start('r');
      await until(() => cursors.length > offset && f.storage.readTimeline()?.final === true && !f.latest().running);
      assert.equal(cursors[0], 0, 'legacy cursor without rows must not skip history');
      assert.equal(cursors[offset], pages[restart - 1]?.next_after ?? 0, 'resume reads from the saved change number');
      assert.deepEqual(reopened.messages.map(m => [m.id, m.content]), [['agentrun:r:u', 'hello'], ['agentrun:r:a', 'answer']]);
      assert.equal(f.snapshots.some(s => s.error), false);
    });
  }
}

test('socket loss, 429, 503, repeated pages, and a server reset never duplicate a row', async t => {
  const cursors: number[] = [];
  const f = await fixture(t, (req, res) => {
    cursors.push(Number(new URL(req.url || '', 'http://localhost').searchParams.get('after')));
    switch (cursors.length) {
      case 1: return res.end(JSON.stringify(pages[0]));
      case 2: return req.socket.destroy();
      case 3: case 4:
        res.statusCode = cursors.length === 3 ? 429 : 503;
        return res.end(JSON.stringify({ error: { retry_after_ms: 1 } }));
      case 5: case 6: return res.end(JSON.stringify(pages[1]));
      default: return res.end(JSON.stringify(page(5, { reset: true, rows: [answer, user], ...terminal })));
    }
  });
  const chat = f.start('r');
  await until(() => f.storage.readTimeline()?.final === true);
  assert.deepEqual(cursors, [0, 70, 70, 70, 70, 76, 76]);
  assert.deepEqual(chat.messages.map(m => m.content), ['hello', 'answer']);
  assert.equal(f.storage.readTimeline()?.cursor, 5);
});

test('creation and steer survive lost replies across restarts, including uploads and effort', async t => {
  const posts: Array<[string, string, string]> = [];
  const committed = new Map<string, string>();
  const f = await fixture(t, async (req, res) => {
    if (req.method === 'GET') return; // turn is still running when the steer arrives
    const path = req.url || '';
    const key = String(req.headers['idempotency-key']);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    posts.push([path, key, body]);
    if (path.startsWith('/v2/files')) return res.end(JSON.stringify({ file: { status: 'ready', file_id: 'file1' } }));
    if (!committed.has(key)) {
      committed.set(key, body);
      return req.socket.destroy();
    }
    assert.equal(body, committed.get(key));
    res.end(JSON.stringify({ run_id: 'r', mode: 'steer', message_id: 'm' }));
  });
  const first = f.start();
  first.send({ text: 'hello', key: 'start', effort: 'high', model: 'fixed', attachments: [{ type: 'file', name: 'x.txt', content: 'hi' }] });
  await until(() => committed.has('start'));
  const second = f.start();
  await until(() => f.latest().runId === 'r');
  second.send({ text: 'change', key: 'steer' });
  second.send({ text: 'change', key: 'steer' });
  await until(() => committed.has('steer'));
  const third = f.start();
  await until(() => !!f.latest().notice?.includes('steer'));
  third.send({ text: 'change', key: 'steer' });
  assert.equal(f.storage.readJournal()?.pending.length, 0);
  assert.deepEqual(posts.map(p => p[1]), ['start-file-0', 'start', 'start', 'steer', 'steer']);
  assert.equal(posts[0][2], 'hi');
  assert.deepEqual(JSON.parse(posts[1][2]), {
    input: { content: 'hello' }, repo: 'org/repo', labels: { source: 'build-desktop' }, file_ids: ['file1'], effort: 'high',
  });
  assert.deepEqual(JSON.parse(posts[3][2]), { content: 'change' });
  assert.equal(committed.size, 2);
  assert.throws(() => third.send({ text: 'x', effort: 'low' }), /change effort/);
  assert.throws(() => third.send({ text: 'x', model: 'other' }), /change model/);
  assert.throws(() => third.send({ text: 'x', permissionMode: 'plan' }), /manages approvals/);
  assert.throws(() => third.send({ text: 'x', attachments: [{ type: 'file', name: 'x', content: 'x' }] }), /does not accept files/);
});

test('409 in progress retries with the same key, 409 not_continuable never starts a new run', async t => {
  const keys: string[] = [];
  const f = await fixture(t, (req, res) => {
    if (req.method === 'GET') return;
    assert.equal(req.url, '/v2/runs/r/messages');
    keys.push(String(req.headers['idempotency-key']));
    res.statusCode = 409;
    res.end(JSON.stringify({ error: { code: keys.length === 1 ? 'idempotency_in_progress' : 'not_continuable', message: 'Run failed.' } }));
  });
  f.start('r').send({ text: 'keep this', key: 'same' });
  await until(() => !!f.latest().error);
  assert.match(f.latest().error || '', /Start a new chat from here/);
  assert.deepEqual(keys, ['same', 'same']);
  assert.equal(f.latest().failedText, 'keep this');
  assert.equal(f.storage.readJournal()?.runId, 'r');
});

test('follow-up reopens completed run and only explicit Stop interrupts it', async t => {
  const writes: string[] = [];
  let phase = 0;
  const f = await fixture(t, (req, res) => {
    if (req.method === 'POST') {
      writes.push(req.url || '');
      phase++;
      return res.end(JSON.stringify({ run_id: 'r', mode: 'follow_up', message_id: 'next' }));
    }
    if (phase === 0) return res.end(JSON.stringify(page(80, { ...terminal, reset: true, rows: [user, answer] })));
    if (phase === 1) return res.end(JSON.stringify(page(84, { rows: [{ ...user, id: 'next', seq: 6 }] })));
    return res.end(JSON.stringify(page(86, { status: 'input_required', state: 'idle' })));
  });
  const chat = f.start('r');
  await until(() => f.storage.readTimeline()?.final === true);
  chat.send({ text: 'hello', key: 'second' });
  await until(() => chat.messages.length === 3 && f.latest().running);
  assert.match(f.latest().notice || '', /Follow-up/);
  chat.close();
  const resumed = f.start('r');
  await until(() => f.latest().running);
  await resumed.stop();
  await until(() => !f.latest().running);
  assert.deepEqual(writes, ['/v2/runs/r/messages', '/v2/runs/r/stop']);
});

test('an expired unknown receipt is never resent', async t => {
  const f = await fixture(t, (req, res) => {
    assert.equal(req.method, 'GET');
    res.end(JSON.stringify(pages[3]));
  });
  f.storage.saveJournal({ serverId: 's', agentId: 'a', runId: 'r', pending: [{ key: 'old', text: 'unknown', expiresAt: 1 }], accepted: [] });
  const chat = f.start('r');
  await until(() => !!f.latest().error);
  assert.match(f.latest().error || '', /did not resend/);
  assert.throws(() => chat.send({ text: 'unknown', key: 'old' }), /cannot be verified/);
});

for (const allow of [true, false]) {
  test(`approval survives reconnect and ${allow ? 'allow' : 'deny'} is applied once`, async t => {
    const decisions: string[] = [];
    const f = await fixture(t, async (req, res) => {
      if (req.url === '/v2/runs/r') {
        return res.end(JSON.stringify({ pending: { kind: 'approval', id: 'p', tool: 'read', args_preview: '{"path":"a"}' } }));
      }
      if (req.method === 'POST') {
        assert.equal(req.url, '/v2/runs/r/approvals/p');
        let body = '';
        for await (const chunk of req) body += chunk;
        decisions.push(JSON.parse(body).decision);
        return res.end('{}');
      }
      res.end(JSON.stringify(decisions.length ? pages[3] : page(75, { state: 'waiting', status: 'input_required', poll_after_ms: 500 })));
    });
    f.start('r');
    await until(() => !!f.latest().permission);
    const chat = f.start('r');
    await until(() => !!chat.permission);
    assert.deepEqual(chat.permission?.toolInput, { path: 'a' });
    assert.throws(() => chat.send({ text: 'wait' }), /Allow or deny/);
    await Promise.all([chat.answer('agentrun:chat:r:p', allow), chat.answer('agentrun:chat:r:p', allow)]);
    await until(() => !!f.storage.readTimeline()?.final);
    assert.deepEqual(decisions, [allow ? 'allow' : 'deny']);
    assert.equal(f.latest().permission, undefined);
  });
}

test('mid-turn send retries uncertain results in place and reports answer mode', async t => {
  const keys: string[] = [];
  const f = await fixture(t, (req, res) => {
    if (req.method === 'GET') return;
    keys.push(String(req.headers['idempotency-key']));
    if (keys.length === 1) return req.socket.destroy();
    if (keys.length === 2) {
      res.statusCode = 503;
      return res.end(JSON.stringify({ error: { retryable: true } }));
    }
    return res.end(JSON.stringify({ run_id: 'r', mode: 'answer', message_id: 'm' }));
  });
  const chat = f.start('r');
  chat.send({ text: 'yes', key: 'answer' });
  await until(() => f.latest().notice?.includes('your answer') === true);
  assert.deepEqual(keys, ['answer', 'answer', 'answer']);
  assert.equal(f.storage.readJournal()?.pending.length, 0);
});

test('SSE refusal falls back to JSON and preserves the same cursor', async t => {
  const f = await fixture(t, (req, res) => {
    if (req.headers.accept === 'text/event-stream') {
      res.statusCode = 501;
      return res.end(JSON.stringify({ error: { code: 'unsupported_here' } }));
    }
    assert.equal(new URL(req.url || '', 'http://localhost').searchParams.get('after'), '76');
    res.end(JSON.stringify(pages[3]));
  }, true);
  await f.storage.saveTimeline({ runId: 'r', rows: [user, live], cursor: 76, status: 'working', state: 'working', final: false }, new AbortController().signal);
  const chat = f.start('r');
  await until(() => f.storage.readTimeline()?.final === true);
  assert.deepEqual(chat.messages.map(m => m.content), ['hello', 'answer']);
});

test('aborted writer cannot advance the cursor or replace a newer checkpoint', async t => {
  const f = await fixture(t, () => assert.fail('no network'));
  const initial = { runId: 'r', rows: [user], cursor: 70, status: 'working', state: 'working', final: false };
  await f.storage.saveTimeline(initial, new AbortController().signal);
  const abort = new AbortController();
  const writing = f.storage.saveTimeline({ ...initial, rows: [user, live], cursor: 76 }, abort.signal);
  abort.abort();
  await assert.rejects(writing, { name: 'AbortError' });
  assert.deepEqual(f.storage.readTimeline(), initial);
});

test('global steer cannot override this harness, and answer mode still wins', async t => {
  const modes = ['steer', 'answer', 'follow_up'];
  const f = await fixture(t, (req, res) => {
    if (req.method === 'GET') return;
    const mode = modes.shift();
    res.end(JSON.stringify({ run_id: 'r', message_id: mode, mode }));
  }, false, false);
  const chat = f.start('r');
  chat.send({ text: 'later' });
  await until(() => !!f.latest().notice?.includes('queued for next turn'));
  assert.equal(f.latest().canSteer, false);
  chat.send({ text: 'answer' });
  await until(() => !!f.latest().notice?.includes('your answer'));
  chat.send({ text: 'more' });
  await until(() => !!f.latest().notice?.includes('Follow-up queued for next turn'));
  assert.equal(modes.length, 0);
});

test('later files upload once, reuse the same message key and file ids after restart, and surface a runner refusal', async t => {
  const posts: string[] = [];
  let attempts = 0;
  const f = await fixture(t, async (req, res) => {
    if (req.method === 'GET') {
      if (attempts < 2) return;
      if (req.url === '/v2/runs/r') {
        return res.end(JSON.stringify({ run_id: 'r', refused_messages: [
          { message_id: 'other', reason: 'unrelated' }, { message_id: 'msg', reason: 'Input file was deleted.' },
        ] }));
      }
      return res.end(JSON.stringify(page(110, { ...terminal, rows: [user, answer] })));
    }
    posts.push(String(req.headers['idempotency-key']));
    const data: Buffer[] = [];
    for await (const chunk of req) data.push(chunk);
    if (req.url?.startsWith('/v2/files?')) {
      assert.deepEqual(Buffer.concat(data), Buffer.from([127, 0, 255]));
      return res.end(JSON.stringify({ file: { file_id: 'file', status: 'ready' } }));
    }
    assert.equal(req.url, '/v2/runs/r/messages');
    assert.deepEqual(JSON.parse(Buffer.concat(data).toString()), { content: 'read it', file_ids: ['file'] });
    if (++attempts === 1) return req.socket.destroy();
    res.end(JSON.stringify({ run_id: 'r', mode: 'steer', message_id: 'msg' }));
  }, false, true, true);
  const chat = f.start('r');
  await until(() => f.latest().messageFiles === true);
  chat.send({ text: 'read it', key: 'later', attachments: [{ type: 'image', name: 'a.png', content: 'data:image/png;base64,fwD/' }] });
  await until(() => attempts === 1);
  f.start('r');
  await until(() => !!f.latest().error);
  assert.equal(f.latest().failedText, 'read it');
  assert.match(f.latest().error || '', /Input file was deleted/);
  assert.doesNotMatch(f.latest().error || '', /unrelated/);
  assert.deepEqual(posts, ['later-file-0', 'later', 'later']);
});

test('unsupported later files fail before upload and never fall back to text', async t => {
  const f = await fixture(t, req => { assert.equal(req.method, 'GET'); });
  const chat = f.start('r');
  await until(() => f.latest().messageFiles === false);
  assert.throws(() => chat.send({ text: 'read input', attachments: [{ type: 'file', name: 'x', content: 'file' }] }), /does not accept files/);
  assert.equal(f.storage.readJournal(), undefined);
});

test('409 budget conflict retains this chat and both rejected drafts', async t => {
  const f = await fixture(t, (req, res) => {
    if (req.method === 'GET') return;
    assert.equal(req.url, '/v2/runs/r/messages');
    res.statusCode = 409;
    res.end(JSON.stringify({ error: { code: 'budget_reached', message: 'Raise the cap.' } }));
  });
  const chat = f.start('r');
  chat.send({ text: 'one' });
  chat.send({ text: 'two' });
  await until(() => f.storage.readJournal()?.pending.length === 0);
  assert.equal(f.latest().error, 'Raise the cap.');
  assert.equal(f.latest().failedText, 'one\n\ntwo');
  assert.equal(f.latest().runId, 'r');
});

test('a failed Stop during creation does not strand an admitted follow-up', async t => {
  const writes: string[] = [];
  const f = await fixture(t, (req, res) => {
    if (req.method === 'GET') return;
    writes.push(req.url || '');
    if (req.url?.endsWith('/stop')) {
      res.statusCode = 503;
      return res.end(JSON.stringify({ error: { message: 'Stop was not confirmed.' } }));
    }
    return res.end(JSON.stringify({ run_id: 'r', message_id: 'second', mode: 'steer' }));
  });
  const chat = f.start();
  chat.send({ text: 'first', key: 'one' });
  await chat.stop();
  chat.send({ text: 'second', key: 'two' });
  await until(() => f.storage.readJournal()?.accepted.length === 2);
  assert.deepEqual(writes, ['/v2/agents/a/runs', '/v2/runs/r/stop', '/v2/runs/r/messages']);
  assert.match(f.latest().error || '', /Stop was not confirmed/);
});
