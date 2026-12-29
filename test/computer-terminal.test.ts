import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentRunClient } from '../src/main/services/agentrun/agentrun-client';
import { ComputerClient } from '../src/main/services/agentrun/computer-client';
import { spawnComputerTerminal } from '../src/main/services/agentrun/computer-terminal';

type Params = { id: string; argv: string[]; offset: number; data: string; waitMs: number; stream: string };
function reply(res: ServerResponse, value: unknown) {
  res.end(JSON.stringify({ ok: true, value }));
}
function output(res: ServerResponse, offset: number, bytes: Buffer, exited = false, dropped = 0) {
  const nextOffset = offset + dropped + bytes.length;
  reply(res, { data: bytes.toString('base64'), nextOffset, dropped, exited, size: nextOffset });
}

async function server(t: TestContext, respond: (method: string, params: Params, res: ServerResponse) => void) {
  const calls: string[] = [];
  const process = { id: 'p1', pid: 12, pty: true, argv: [] as string[], running: true, startedAt: 1000 };
  const http = createServer(async (req, res) => {
    assert.equal(req.headers.cookie, 'test=fake');
    assert.equal(req.headers.authorization, undefined);
    if (req.method === 'GET') {
      assert.equal(req.url, '/v2/runs/r');
      calls.push('run');
      return res.end(JSON.stringify({ run_id: 'r', idle_paused: true, status: 'working', state: 'idle' }));
    }
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v2/runs/r/computer/call');
    const parts = [];
    for await (const part of req) parts.push(part);
    const { method, params } = JSON.parse(Buffer.concat(parts).toString());
    calls.push(method);
    assert.equal(req.headers['agentrun-wake'], method === 'files.stat' ? '1' : undefined);
    if (method === 'process.start') {
      assert.equal(params.cwd, '/workspace');
      assert.deepEqual(params.pty, { cols: 80, rows: 24 });
      assert.ok(Array.isArray(params.argv));
      process.argv = params.argv;
      return reply(res, { id: process.id, pid: process.pid });
    }
    if (method === 'process.read') {
      assert.equal(params.stream, 'pty');
      assert.ok(params.waitMs > 0 && params.waitMs <= 30_000);
    }
    if (method.startsWith('process.') && method !== 'process.list') assert.equal(params.id, process.id);
    respond(method, params, res);
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => {
    http.close();
    http.closeAllConnections();
  });
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  const client = new ComputerClient(new AgentRunClient(`http://127.0.0.1:${address.port}`, { kind: 'session', cookie: 'test=fake' }), 'r');
  const terminal = await spawnComputerTerminal(client, 'tab');
  const exited = new Promise<string | undefined>(resolve => terminal.onExit((reason?: string) => resolve(reason)));
  return { terminal, exited, client, process, calls };
}

test('a cut long poll revalidates the process and resumes at a byte offset, including ring gaps', { timeout: 5000 }, async t => {
  const offsets: number[] = [];
  const large = Buffer.alloc(512 * 1024, 97);
  const glyph = Buffer.from('界');
  const { terminal, exited, process } = await server(t, (method, params, res) => {
    if (method === 'process.list') return reply(res, { processes: [process], truncated: false, next: 2 });
    assert.equal(method, 'process.read');
    offsets.push(params.offset);
    switch (offsets.length) {
      case 1: return output(res, 0, large);
      case 2: return output(res, large.length, glyph.subarray(0, 1));
      case 3: return res.destroy();
      case 4: return output(res, params.offset, glyph.subarray(1));
      case 5: return output(res, params.offset, Buffer.from('end'), true, 20);
      default: assert.fail('poll after exit');
    }
  });
  let text = '';
  terminal.onData(data => { text += data; });
  await exited;
  assert.deepEqual(offsets, [0, large.length, large.length + 1, large.length + 1, large.length + 3]);
  assert.ok(text.startsWith(large.toString() + '界'));
  assert.match(text.slice(large.length), /20 bytes.*end/s);
});

test('a replacement sandbox that reused both the PID and process id receives no input or signals', { timeout: 5000 }, async t => {
  const { terminal, exited, process, calls } = await server(t, (method, _params, res) => {
    if (method === 'process.read') return res.destroy();
    assert.equal(method, 'process.list');
    terminal.write('must not be sent');
    terminal.resize(88, 33);
    reply(res, { processes: [{ ...process, argv: ['sh'] }], truncated: false, next: 2 });
  });
  terminal.onData(() => undefined);
  const reason = await exited;
  terminal.close();
  await delay(40);
  assert.match(reason ?? '', /Processes ended when the sandbox stopped/);
  assert.deepEqual(calls, ['process.start', 'process.read', 'process.list']);
});

test('a stale process id ends visibly without retry or respawn', { timeout: 5000 }, async t => {
  const { terminal, exited, calls } = await server(t, (_method, _params, res) => {
    res.end(JSON.stringify({ ok: false, error: { code: 'not_found', message: 'no process' } }));
  });
  terminal.onData(() => undefined);
  assert.match(await exited ?? '', /Processes ended when the sandbox stopped/);
  assert.deepEqual(calls, ['process.start', 'process.read']);
});

test('writes overlap the pending read, batch in order, resize and close once', { timeout: 5000 }, async t => {
  let read: ServerResponse | undefined;
  let firstWrite: ServerResponse | undefined;
  const writes: string[] = [];
  let signalReceived: () => void;
  const signalled = new Promise<void>(resolve => { signalReceived = resolve; });
  const { terminal, exited, calls } = await server(t, (method, params, res) => {
    if (method === 'process.read') {
      read = res;
      if (params.offset === 0) {
        terminal.write('a');
        terminal.write('b');
      }
    } else if (method === 'process.write') {
      assert.ok(read);
      writes.push(Buffer.from(params.data, 'base64').toString());
      if (writes.length === 1) {
        firstWrite = res;
        output(read, 0, Buffer.from('ab'));
        terminal.write('c');
        terminal.write('d');
      } else {
        assert.ok(firstWrite?.writableEnded);
        reply(res, {});
        terminal.resize(117, 32);
      }
    } else if (method === 'process.resize') {
      assert.deepEqual(params, { id: 'p1', cols: 117, rows: 32 });
      reply(res, {});
      terminal.close();
      terminal.close();
    } else {
      assert.equal(method, 'process.signal');
      assert.deepEqual(params, { id: 'p1', signal: 'HUP' });
      signalReceived();
      reply(res, {});
    }
  });
  terminal.onData(text => {
    assert.equal(text, 'ab');
    assert.ok(firstWrite);
    reply(firstWrite, {});
  });
  await exited;
  await signalled;
  assert.deepEqual(writes, ['ab', 'cd']);
  assert.equal(calls.filter(method => method === 'process.signal').length, 1);
});

test('ambiguous writes are never replayed after a connection cut', { timeout: 5000 }, async t => {
  const { terminal, exited, calls } = await server(t, (method, _params, res) => {
    if (method === 'process.read') terminal.write('run\r');
    else res.destroy();
  });
  terminal.onData(() => undefined);
  assert.match(await exited ?? '', /input/i);
  assert.equal(calls.filter(method => method === 'process.write').length, 1);
});

test('a terminal from a previous generation never sends input, resize or HUP', { timeout: 5000 }, async t => {
  const { terminal, exited, client, calls } = await server(t, () => assert.fail('stale process call'));
  client.markProcessesEnded();
  terminal.write('run\r');
  terminal.resize(88, 33);
  terminal.close();
  assert.match(await exited ?? '', /Processes ended when the sandbox stopped/);
  assert.deepEqual(calls, ['process.start']);
});

for (const afterPark of ['same', 'replaced', 'closed'] as const) {
  test('park stops polling until wake, then checks identity: ' + afterPark, { timeout: 5000 }, async t => {
    const { terminal, client, exited, process, calls } = await server(t, (method, params, res) => {
      switch (method) {
        case 'process.read':
          if (params.offset === 0) return output(res, 0, Buffer.from('old'));
          assert.equal(params.offset, 3);
          if (calls.includes('process.list')) return output(res, 3, Buffer.from('new'), true);
          res.writeHead(409);
          return res.end(JSON.stringify({ error: { code: 'computer_not_live', message: 'Parked' } }));
        case 'files.stat': return reply(res, { type: 'dir' });
        case 'hello': return reply(res, { protocol: '0.2', groups: ['processes'], os: 'linux' });
        case 'process.list':
          return reply(res, { processes: [afterPark === 'same' ? process : { ...process, argv: ['sh'] }], truncated: false, next: 2 });
        default: assert.fail('unexpected call ' + method);
      }
    });
    let text = '';
    terminal.onData(data => { text += data; });
    while (client.generation === 0) await delay(5, undefined, { signal: t.signal });
    terminal.write('blocked');
    terminal.resize(120, 40);
    await delay(70);
    assert.deepEqual(calls, ['process.start', 'process.read', 'process.read', 'run']);
    if (afterPark === 'closed') terminal.close();
    await client.wake();
    const reason = await exited;
    if (afterPark === 'closed') {
      assert.equal(reason, undefined);
      assert.deepEqual(calls.slice(4), ['files.stat', 'hello']);
    } else if (afterPark === 'same') {
      assert.equal(reason, undefined);
      assert.match(text, /^old.*new$/s);
      assert.deepEqual(calls.slice(4), ['files.stat', 'hello', 'process.list', 'process.read']);
    } else {
      assert.match(reason ?? '', /Processes ended when the sandbox stopped/);
      assert.deepEqual(calls.slice(4), ['files.stat', 'hello', 'process.list']);
    }
  });
}

test('a late read cannot skip a park observed by another panel, even after wake', { timeout: 5000 }, async t => {
  let pending: ServerResponse | undefined;
  const { terminal, client, exited, process, calls } = await server(t, (method, params, res) => {
    if (method === 'hello') {
      if (calls.includes('run')) return reply(res, { protocol: '0.2', groups: ['processes'], os: 'linux' });
      res.writeHead(409);
      return res.end(JSON.stringify({ error: { code: 'computer_not_live', message: 'Parked' } }));
    }
    if (method === 'process.list') return reply(res, { processes: [process], truncated: false, next: 2 });
    assert.equal(method, 'process.read');
    assert.equal(params.offset, 0);
    if (!pending) pending = res;
    else output(res, 0, Buffer.from('verified'), true);
  });
  let text = '';
  terminal.onData(chunk => { text += chunk; });
  while (!pending) await delay(5, undefined, { signal: t.signal });
  assert.equal((await client.state()).kind, 'asleep');
  assert.equal((await client.state()).kind, 'ready');
  terminal.write('blocked until verification');
  output(pending, 0, Buffer.from('obsolete'));
  await exited;
  assert.equal(text, 'verified');
  assert.deepEqual(calls, ['process.start', 'process.read', 'hello', 'run', 'hello', 'process.list', 'process.read']);
});

test('an invalid cursor cannot duplicate output or poll forever', { timeout: 5000 }, async t => {
  const { terminal, exited, calls } = await server(t, (_method, _params, res) => {
    reply(res, { data: 'YQ==', nextOffset: 0, dropped: 0, size: 1, exited: false });
  });
  terminal.onData(() => assert.fail('invalid output was rendered'));
  assert.match(await exited ?? '', /Invalid/);
  assert.deepEqual(calls, ['process.start', 'process.read']);
});

// Opt in to the timing test. The fake adds latency in both directions and
// sends echo on the long poll as soon as the input reaches the remote PTY.
// This measures desktop transport and batching, not runner or shell latency.
test('key to echo vs separate ping round trips', {
  skip: !process.env.AGENTRUN_PTY_BENCH, timeout: 60000,
}, async t => {
  const oneWay = 60;
  let read: ServerResponse | undefined;
  let offset = 0;
  let acknowledge: (value: string) => void;
  const { terminal, client } = await server(t, (method, params, res) => {
    if (method === 'process.signal') return reply(res, {});
    if (method === 'ping') return setTimeout(() => reply(res, {}), 2 * oneWay);
    setTimeout(() => {
      if (method === 'process.read') {
        assert.equal(params.offset, offset);
        read = res;
      } else {
        assert.equal(method, 'process.write');
        const poll = read;
        assert.ok(poll, 'no read pending when the write landed');
        read = undefined;
        const byte = Buffer.from(params.data, 'base64');
        setTimeout(() => {
          output(poll, offset, byte);
          offset += byte.length;
          reply(res, {});
        }, oneWay);
      }
    }, oneWay);
  });
  const ping = [];
  const echo = [];
  for (let i = 0; i < 30; i++) {
    const start = performance.now();
    await client.call('ping', {});
    ping.push(performance.now() - start);
  }
  terminal.onData(text => acknowledge(text));
  for (let i = 0; i < 100; i++) {
    const arrived = new Promise<string>(resolve => { acknowledge = resolve; });
    const start = performance.now();
    terminal.write('x');
    assert.equal(await arrived, 'x');
    echo.push(performance.now() - start);
  }
  terminal.close();
  await delay(100);
  function stats(samples: number[]) {
    samples.sort((a, b) => a - b);
    return { p50: samples[Math.ceil(samples.length * .5) - 1], p95: samples[Math.ceil(samples.length * .95) - 1] };
  }
  const overhead = stats(echo).p95 - stats(ping).p95;
  t.diagnostic(JSON.stringify({ oneWay, ping: stats(ping), echo: stats(echo), overhead }));
  assert.ok(overhead < 100);
});
