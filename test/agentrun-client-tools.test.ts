import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { AgentRunClient } from '../src/main/services/agentrun/agentrun-client';
import { bindTools, ClientTools, matchesTools, revokeTools, validateTools, type ToolHost } from '../src/main/services/agentrun/client-tools';
import { RunSession } from '../src/main/services/agentrun/run-session';
import { RunStorage } from '../src/main/services/agentrun/run-storage';
import type { AgentRunSessionConfig } from '../src/shared/types/agentrun';

const config: AgentRunSessionConfig = {
  serverId: 'machine', serverUrl: 'https://example.invalid', agentId: 'agent', harness: 'pi', clientTools: ['captain_status'],
};
const owner = { kind: 'session' as const, cookie: 'agentrun-session=synthetic' };
const data = { status: 'ok' as const, captain: { state: 'idle' as const, active: 0, waiting: 0, tasks: [] } };

async function until(check: () => boolean) {
  for (let i = 0; i < 300 && !check(); i++) await sleep(10);
  assert.ok(check(), String(check));
}

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'client-tools-'));
  const storage = new RunStorage(directory, 'chat');
  const client = new AgentRunClient(config.serverUrl, owner);
  const record = bindTools('chat', 'project', config, client);
  storage.saveTools(record);
  const { installation_id } = record.binding.grant;
  const call = {
    call_id: 'a'.repeat(64), generation: 1, turn: 1, tool: 'captain_status', arguments: {},
    args_digest: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a', deadline: Date.now() + 60000,
  };
  const trace: string[] = [];
  const results: string[] = [];
  const creates: string[] = [];
  const options = {
    generation: 1, current: true, tab: true, claim: 'ok', answer: 'ok', liveMs: 30000,
    features: { client_tools: { version: 1, harnesses: ['pi'] } } as object,
  };
  const host: ToolHost = {
    current: () => options.current,
    prepare: async () => ({
      valid: () => options.tab,
      read: async () => { trace.push('read'); return data; },
      cleanup: () => trace.push('cleanup'),
    }),
    approve: async (_tool, _deadline, _signal, result) => {
      assert.deepEqual(result, data);
      trace.push('review');
      return true;
    },
  };
  const requests: string[] = [];
  const violations: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    try {
      const { pathname, searchParams, origin } = new URL(url);
      const headers = new Headers(init.headers);
      assert.equal(origin, config.serverUrl);
      assert.equal(headers.get('cookie'), owner.cookie);
      assert.equal(headers.has('authorization') || headers.has('AgentRun-Caller'), false);
      assert.equal(init.redirect, 'manual');
      if (init.method === 'POST') {
        assert.equal(headers.get('origin'), origin);
        assert.equal(headers.get('content-type'), 'application/json');
      }
      requests.push(pathname);
      if (pathname === '/v2/capabilities') return Response.json({ contract: 'agentrun.v2/0', features: options.features });
      if (pathname === '/v2/agents/agent/runs') {
        creates.push(String(init.body));
        return Response.json({ run_id: 'run' }, { status: 202 });
      }
      if (pathname === '/v2/runs/existing/timeline') {
        return Response.json({ run_id: 'existing', rows: [], drop: [], next_after: 1, reset: false, final: false,
          unchanged: false, has_more: false, status: 'working', state: 'working', poll_after_ms: 5 });
      }
      if (pathname === '/v2/runs/run/timeline') {
        await sleep(30000, undefined, { signal: init.signal ?? undefined }).catch(() => undefined);
        return Response.json({});
      }
      const op = pathname.slice('/v2/runs/run/client-tools/'.length);
      assert.equal(pathname, '/v2/runs/run/client-tools/' + op);
      trace.push(op);
      if (op === 'pending') {
        assert.equal(headers.get('AgentRun-Installation'), installation_id);
        assert.equal(searchParams.get('generation'), String(options.generation));
        assert.equal(searchParams.get('wait_ms'), '15000');
        if (trace.filter(x => x === 'pending').length > 1) return Response.json({}, { status: 409 });
        return Response.json({ calls: [call, call] });
      }
      const body = JSON.parse(String(init.body));
      const { generation, turn, call_id, args_digest, deadline } = call;
      const fields = { generation, turn, call_id, args_digest, deadline };
      if (op === 'lease' || op === 'revoke') {
        assert.deepEqual(body, { installation_id });
        return Response.json(op === 'lease' ? { generation: options.generation, expires_at: Date.now() + options.liveMs } : { state: 'revoked' });
      }
      if (op === 'claim') {
        assert.deepEqual(body, { installation_id, ...fields });
        assert.ok(storage.readTools()?.attempted[call.call_id]);
        if (options.claim === 'lost') throw new TypeError('lost');
        if (options.claim === 'duplicate') return Response.json({ error: { code: 'replay_conflict' } }, { status: 409 });
        return Response.json({ state: 'claimed' });
      }
      assert.equal(op, 'result');
      assert.deepEqual(body, { installation_id, ...fields, result: body.result });
      assert.deepEqual(storage.readTools()?.saved?.body, body);
      results.push(String(init.body));
      if (options.answer === 'lost' && results.length === 1) throw new TypeError('lost');
      if (options.answer === 'retry' && results.length === 1) return Response.json({}, { status: 429 });
      return Response.json({ state: 'completed' });
    } catch (error) {
      if (!(error instanceof TypeError && error.message === 'lost')) violations.push(error);
      throw error;
    }
  });
  let worker: ClientTools;
  function start() {
    const record = storage.readTools();
    assert(record);
    worker = new ClientTools(client, storage, record, 'run', host);
    return worker.start();
  }
  t.after(() => {
    worker?.close();
    rmSync(directory, { recursive: true, force: true });
    assert.deepEqual(violations, []);
  });
  return { trace, results, requests, creates, storage, host, options, call, client, start, close: () => worker.close() };
}

test('creation alone pins selected tools, through the real run journal and HTTP client', async t => {
  const f = fixture(t);
  const chat = new RunSession('chat', config, f.client, f.storage, {
    snapshot: () => undefined, signedOut: () => assert.fail(), project: () => 'project', toolHost: () => f.host,
  });
  t.after(() => chat.close());
  chat.send({ text: 'Test' });
  await until(() => f.results.length === 1);
  assert.deepEqual(JSON.parse(f.creates[0]).client_tools, f.storage.readTools()?.binding.grant);
  assert.equal(f.storage.readJournal()?.runId, 'run');
  assert.equal(f.creates.length, 1);
});

test('old, missing, wrong version and wrong harness fail closed before create', async t => {
  const f = fixture(t);
  for (const features of [{}, { client_tools: false }, { client_tools: { version: 2, harnesses: ['pi'] } },
    { client_tools: { version: 1, harnesses: ['other'] } }]) {
    f.options.features = features;
    assert(config.clientTools);
    const caps = await f.client.capabilities();
    const tools = config.clientTools;
    assert.throws(() => validateTools(tools, f.client, caps.clientToolHarnesses, 'pi'));
  }
  const chat = new RunSession('chat', config, f.client, f.storage, {
    snapshot: () => undefined, signedOut: () => assert.fail(), project: () => 'project',
  });
  chat.send({ text: 'Test' });
  await until(() => !!f.storage.readJournal()?.failure);
  chat.close();
  assert.equal(f.creates.length, 0);
});

test('session, machine, project, agent, origin and chat are pinned. Existing runs cannot opt in', t => {
  const f = fixture(t);
  const b = f.storage.readTools()?.binding;
  assert(b);
  for (const client of [new AgentRunClient(config.serverUrl, { kind: 'bearer', token: 'test' }),
    new AgentRunClient('http://example.invalid', owner), new AgentRunClient(config.serverUrl, { ...owner, cookie: 'changed' })]) {
    assert.equal(matchesTools(b, client, 'chat', 'project', config), false);
  }
  for (const key of ['serverId', 'serverUrl', 'agentId', 'harness']) {
    assert.equal(matchesTools(b, f.client, 'chat', 'project', { ...config, [key]: 'other' }), false);
  }
  assert.equal(matchesTools(b, f.client, 'chat', 'other', config), false);
  assert.equal(matchesTools(b, f.client, 'other', 'project', config), false);
  assert.throws(() => bindTools('chat', 'project', { ...config, runId: 'run' }, f.client));
});

for (const fault of ['lost', 'retry']) test(fault + ' result response retries identical bytes, duplicate dispatch reads once', async t => {
  const f = fixture(t);
  f.options.answer = fault;
  await f.start();
  assert.equal(f.results.length, 2);
  assert.equal(f.results[0], f.results[1]);
  assert.deepEqual(f.trace, ['lease', 'pending', 'claim', 'read', 'review', 'result', 'result', 'cleanup', 'pending']);
  assert.equal(f.storage.readTools()?.saved, undefined);
});

for (const expired of [false, true]) test('result retries respect the wire deadline and keep polling, expired=' + expired, async t => {
  const f = fixture(t);
  f.options.answer = 'lost';
  const now = Date.now();
  f.call.deadline = now + 5000;
  // Move into the reserved delivery interval (or past expiry) after the
  // first approved POST. The lease remains valid in either case.
  t.mock.method(Date, 'now', () => f.results.length ? f.call.deadline + (expired ? 1 : -100) : now);
  await f.start();
  assert.equal(f.results.length, expired ? 1 : 2);
  assert(f.results.every(body => body === f.results[0]));
  assert.equal(f.trace.filter(op => op === 'review').length, 1);
  assert.equal(f.trace.at(-1), 'pending');
});

for (const fault of ['lost', 'duplicate']) test(fault + ' claim never opens a prompt or repeats after restart', async t => {
  const f = fixture(t);
  f.options.claim = fault;
  await f.start();
  f.trace.length = 0;
  await f.start();
  assert.deepEqual(f.trace, ['lease', 'pending', 'pending']);
  assert.equal(f.results.length, 0);
});

test('one review after the local read, denial withholds the entire payload', async t => {
  const f = fixture(t);
  const reviews: unknown[] = [];
  f.host.approve = async (_tool, _deadline, _signal, result) => { reviews.push(result); return false; };
  await f.start();
  assert.deepEqual(reviews, [data]);
  assert.equal(f.trace.filter(op => op === 'read').length, 1);
  assert.deepEqual(JSON.parse(f.results[0]).result, { status: 'denied' });
  assert.equal(f.storage.readTools()?.saved, undefined);
});

test('an unavailable capture never prompts', async t => {
  const f = fixture(t);
  f.host.prepare = async () => ({
    valid: () => true, cleanup() { /* no tab */ }, read: async () => ({ status: 'unavailable' }),
  });
  await f.start();
  assert.equal(f.trace.includes('review'), false);
  assert.deepEqual(JSON.parse(f.results[0]).result, { status: 'unavailable' });
});

test('a stalled page still leaves time for unavailable and cannot prompt later', async t => {
  const f = fixture(t);
  f.call.deadline = Date.now() + 800;
  let complete!: (value: typeof data) => void;
  f.host.prepare = async () => ({
    valid: () => true, cleanup: () => f.trace.push('cleanup'),
    read: () => new Promise(resolve => { complete = resolve; }),
  });
  await f.start();
  assert.deepEqual(JSON.parse(f.results[0]).result, { status: 'unavailable' });
  complete(data);
  await sleep(0);
  assert(f.trace.includes('cleanup'));
  assert(!f.trace.includes('review'));
});

test('review timeout reports unavailable before the server closes the claim', async t => {
  const f = fixture(t);
  f.call.deadline = Date.now() + 800;
  f.host.approve = async (_tool, _deadline, signal) => {
    await sleep(2000, undefined, { signal }).catch(() => undefined);
    return false;
  };
  await f.start();
  assert.deepEqual(JSON.parse(f.results[0]).result, { status: 'unavailable' });
});

for (const change of ['expire', 'lease', 'navigate', 'logout', 'window']) test(change + ' during approval prevents disclosure', async t => {
  const f = fixture(t);
  if (change === 'expire') f.call.deadline = Date.now() + 35;
  if (change === 'lease') f.options.liveMs = 35;
  f.host.approve = async () => {
    if (change === 'navigate') f.options.tab = false;
    if (change === 'logout' || change === 'window') f.options.current = false;
    await sleep(60);
    return true;
  };
  await f.start();
  assert.equal(f.trace.filter(op => op === 'read').length, 1);
  assert.ok(f.results.every(body => JSON.parse(body).result.status === 'unavailable'));
});

test('restart after accepted claim never reads again', async t => {
  const f = fixture(t);
  f.host.approve = async () => { f.close(); return true; };
  await f.start();
  f.trace.length = 0;
  await f.start();
  assert.deepEqual(f.trace, ['lease', 'pending', 'pending']);
});

for (const generation of [1, 2]) test('restart retries saved reply only on the original generation, now ' + generation, async t => {
  const f = fixture(t);
  f.options.answer = 'lost';
  const first = f.start();
  await until(() => !!f.results.length);
  f.close();
  await first;
  f.options.generation = generation;
  await f.start();
  assert.equal(f.results.length, generation === 1 ? 2 : 1);
  assert.ok(f.results.every(body => body === f.results[0]));
  assert.equal(f.trace.filter(op => op === 'read').length, 1);
});

test('revoke marks even a closed chat and clears saved replies', async t => {
  const f = fixture(t);
  f.storage.saveJournal({ toolInstallation: f.storage.readTools()?.binding.grant.installation_id, serverId: 'machine', agentId: 'agent', runId: 'run', pending: [], accepted: [] });
  await revokeTools(f.client, f.storage);
  assert.equal(f.storage.readTools()?.revoked, true);
  await f.start();
  assert.deepEqual(f.trace, ['revoke']);
});

test('declines ungranted tools, injected arguments, invalid digest, stale lease and out-of-bounds deadlines before claim', async t => {
  const f = fixture(t);
  const original = { ...f.call };
  for (const patch of [{ tool: 'preview_snapshot' }, { arguments: { source: 'other' } },
    { args_digest: 'b'.repeat(64) }, { generation: 2 }, { deadline: Date.now() - 1 }, { deadline: Date.now() + 90000 }]) {
    Object.assign(f.call, original, patch);
    f.trace.length = 0;
    await f.start();
    assert.deepEqual(f.trace, ['lease', 'pending', 'pending']);
  }
});

test('a history import cannot activate tools from a draft binding', async t => {
  const f = fixture(t);
  const chat = new RunSession('chat', { ...config, runId: 'existing' }, f.client, f.storage, {
    project: () => 'project', toolHost: () => f.host, snapshot: () => undefined, signedOut: () => assert.fail(),
  });
  chat.open(true);
  await until(() => f.requests.filter(path => path === '/v2/runs/existing/timeline').length >= 2);
  chat.close();
  assert.deepEqual(f.trace, []);
  assert.deepEqual(f.creates, []);
});

test('navigation during final review discards the prepared data', async t => {
  const f = fixture(t);
  f.host.approve = async (_tool, _deadline, _signal, result) => {
    if (result) f.options.tab = false;
    return true;
  };
  await f.start();
  assert.equal(f.trace.filter(op => op === 'read').length, 1);
  assert.deepEqual(JSON.parse(f.results[0]).result, { status: 'unavailable' });
});

test('lease renews independently during a long decision, a new generation cancels it', async t => {
  const f = fixture(t);
  f.host.approve = async (_tool, _deadline, signal) => {
    f.options.generation++;
    await sleep(13000, undefined, { signal }).catch(() => undefined);
    return true;
  };
  await f.start();
  assert.deepEqual(f.trace, ['lease', 'pending', 'claim', 'read', 'lease', 'cleanup']);
  assert.equal(f.results.length, 0);
});
