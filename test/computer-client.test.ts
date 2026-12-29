import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import { AgentRunClient } from '../src/main/services/agentrun/agentrun-client';
import { ComputerClient } from '../src/main/services/agentrun/computer-client';

const hello = { protocol: '0.2', os: 'linux', kind: 'linux', groups: ['files', 'exec', 'processes'] };
const ok = (value: unknown) => ({ ok: true, value });
const parked = { error: { code: 'computer_not_live', message: 'The run is parked' } };
async function fixture(t: TestContext, replies: unknown[]) {
  const calls: Array<{ path: string; wake?: string; body: unknown }> = [];
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    assert.equal(req.headers.cookie, 'test=session');
    if (req.method === 'POST') assert.equal(req.headers.origin, 'http://' + req.headers.host);
    calls.push({ path: req.url ?? '', wake: req.headers['agentrun-wake'] as string, body: data && JSON.parse(data) });
    const reply = replies.shift();
    if (reply === 'disconnect') return req.socket.destroy();
    res.writeHead(reply === parked ? 409 : reply === 'missing' ? 404 : 200);
    res.end(JSON.stringify(reply));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = new AgentRunClient('http://127.0.0.1:' + address.port, { kind: 'session', cookie: 'test=session' });
  return { calls, client: new ComputerClient(api, 'test-run') };
}

test('lazy sandbox and idle park stay passive until an explicit wake', async t => {
  const { calls, client } = await fixture(t, [
    { ok: false, error: { code: 'refused', message: 'there is no computer yet' } },
    parked, { run_id: 'test-run', idle_paused: true }, ok({ type: 'dir' }), ok(hello),
  ]);
  assert.equal((await client.state()).kind, 'asleep');
  assert.equal((await client.state()).canWake, true);
  assert.deepEqual(calls.map(c => c.wake), [undefined, undefined, undefined]);
  assert.deepEqual(calls.map(c => (c.body as { method: string }).method), ['hello', 'hello', undefined]);
  await client.wake();
  assert.equal(calls[3].wake, '1');
  assert.equal(calls[3].path, '/v2/runs/test-run/computer/call');
  assert.deepEqual(calls[3].body, { method: 'files.stat', params: { path: '/workspace' } });
  assert.equal(calls[4].wake, undefined);
});

test('distinguishes unsupported routes, malformed hello, pending approval and ended runs', async t => {
  const { client } = await fixture(t, [
    'missing', { run_id: 'test-run', status: 'working' }, {}, ok({ ...hello, protocol: '1.0' }),
    parked, { run_id: 'test-run', status: 'input_required', state: 'approval' },
    parked, { run_id: 'test-run', status: 'completed' }, ok({ ...hello, groups: ['files'] }),
  ]);
  assert.match((await client.state()).reason ?? '', /does not support/);
  for (let i = 0; i < 3; i++) assert.equal((await client.state()).kind, 'refused');
  assert.equal((await client.state()).kind, 'gone');
  await assert.rejects(client.ready('processes'), /processes/);
});

test('exec keeps argv intact, returns decoded streams and never retries an ambiguous write', async t => {
  const { calls, client } = await fixture(t, [ok(hello), ok({
    exitCode: 1, stdout: 'eA==', stderr: 'eQ==', timedOut: false, truncated: false,
  }), 'disconnect']);
  const argv: [string, string] = ['tool', 'a b; $(echo bad)'];
  const result = await client.exec(argv);
  assert.equal(result.stdout, 'x');
  assert.equal(result.stderr, 'y');
  assert.equal(result.exitCode, 1);
  assert.deepEqual(calls[1].body, { method: 'exec.run', params: { cwd: '/workspace', argv, timeoutMs: 30000 } });
  await assert.rejects(client.call('process.write', { id: 'p1', data: 'YQ==' }), { code: 'transport' });
  assert.equal(calls.length, 3);
});

test('idle polls suspend terminals once, and only a successful hello releases them', async t => {
  const { client, calls } = await fixture(t, [
    parked, { run_id: 'test-run', idle_paused: true }, parked, { run_id: 'test-run', idle_paused: true },
    ok({ type: 'dir' }), ok(hello),
  ]);
  await client.state();
  assert.equal(client.lastParkGeneration, 1);
  const stop = new AbortController();
  let ready = false;
  const waiting = client.waitUntilReady(stop.signal).then(() => { ready = true; });
  await client.state();
  assert.equal(ready, false);
  assert.equal(client.generation, 1);
  assert.equal(calls.length, 4);
  await client.wake();
  await waiting;
  await client.waitUntilReady(stop.signal);
  assert.equal(client.asleep, false);
  assert.equal(calls.length, 6);
});

test('a command cannot select a working directory through a link or traversal', async t => {
  const { client, calls } = await fixture(t, [ok(hello), ok({ type: 'symlink', target: '/tmp' })]);
  for (const dir of ['/tmp', '/workspace/../tmp', '/workspace2', '/workspace/link/sub']) {
    await assert.rejects(client.exec(['pwd'], dir), /workspace|link/);
  }
  assert.ok(calls.every(c => (c.body as { method: string }).method !== 'exec.run'));
});

test('a failed save cleans up the temporary file and never replaces the target', async t => {
  const { ComputerFiles } = await import('../src/main/services/agentrun/computer-files');
  const { client, calls } = await fixture(t, [
    ok(hello), ok({ type: 'file', mode: 0o755 }), ok({ size: 512 * 1024 }),
    { ok: false, error: { code: 'limit', message: 'No space' } }, ok({}),
  ]);
  await assert.rejects(new ComputerFiles(client).write('test.txt', 'a'.repeat(512 * 1024 + 1)), /No space/);
  const commands = calls.map(c => c.body as { method: string; params: { path: string; mode: number } });
  assert.deepEqual(commands.map(c => c.method), ['hello', 'files.stat', 'files.write', 'files.write', 'files.remove']);
  assert.equal(commands[3].params.mode, 0o755);
  assert.notEqual(commands[2].params.path, '/workspace/test.txt');
  assert.equal(commands[4].params.path, commands[2].params.path);
});

test('an incompatible listing cannot loop forever on the same page', async t => {
  const { ComputerFiles } = await import('../src/main/services/agentrun/computer-files');
  const page = ok({ entries: [{ path: '/workspace/test', type: 'file' }], truncated: true });
  const { client } = await fixture(t, [ok(hello), page, page]);
  await assert.rejects(new ComputerFiles(client).list(), /listing/);
});
