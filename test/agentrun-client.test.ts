import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { AgentRunApiError, AgentRunClient, AgentRunProtocolError, type AgentRunTimelinePage } from '../src/main/services/agentrun/agentrun-client';

async function serve(t: TestContext, respond: RequestListener): Promise<AgentRunClient> {
  const server = createServer(respond);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  return new AgentRunClient(`http://127.0.0.1:${address.port}`, { kind: 'session', cookie: 'fake=test' });
}

const page: AgentRunTimelinePage = {
  run_id: 'r', status: 'working', state: 'working', reset: false, rows: [
    { id: 'text', seq: 2, kind: 'text_block', text: '進行中' },
  ], drop: [], unchanged: false, has_more: false, final: false, next_after: 1700000000000001,
};

test('capabilities distinguish local and durable hosted replay windows, and listRuns passes opaque cursors', async t => {
  let hosted = false;
  const client = await serve(t, (req, res) => {
    if (req.url === '/v2/capabilities') {
      res.end(JSON.stringify({
        contract: 'agentrun.v2/0', limits: { idempotency_ttl_s: 3600 },
        features: { timeline: { sse: hosted }, messages: { durable_after_message: hosted }, operator_system: hosted },
      }));
      return;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    assert.equal(url.pathname, '/v2/runs');
    assert.deepEqual(Object.fromEntries(url.searchParams), { agent: 'a', limit: '3', cursor: 'a+/=?' });
    res.end(JSON.stringify({ runs: [{ run_id: 'r' }], next_cursor: 'b' }));
  });
  const local = await client.capabilities();
  assert.equal(local.timelineSse, false);
  assert.equal(local.idempotencyTtlSeconds, 3600);
  hosted = true;
  const remote = await client.capabilities();
  assert.equal(remote.timelineSse, true);
  assert.equal(remote.operatorSystem, true);
  assert.equal(remote.idempotencyTtlSeconds, 604800);
  assert.deepEqual(await client.listRuns({ agent: 'a', limit: 3, cursor: 'a+/=?' }), { runs: [{ run_id: 'r' }], next_cursor: 'b' });
});

test('message files require explicit support and a server that permits console uploads', async t => {
  let features = {};
  const client = await serve(t, (_req, res) => {
    res.end(JSON.stringify({ contract: 'agentrun.v2/0', features }));
  });
  for (const [offered, expected] of [
    [{}, false],
    [{ messages: { files: false } }, false],
    [{ messages: { files: true } }, true],
    [{ messages: { files: true }, message_check: false }, true],
    [{ messages: { files: true }, message_check: true }, false],
  ] as const) {
    features = offered;
    assert.equal((await client.capabilities()).messageFiles, expected);
  }
});

test('follow-up files keep the same ids on replay and run reads report delayed refusals', async t => {
  const writes: unknown[] = [];
  const refused = { message_id: 'm', reason: 'Could not copy the file', refused_at: '2026-12-29T00:00:00Z' };
  const client = await serve(t, async (req, res) => {
    if (req.method === 'GET') {
      assert.equal(req.url, '/v2/runs/r');
      res.end(JSON.stringify({ run_id: 'r', refused_messages: [refused] }));
      return;
    }
    assert.equal(req.url, '/v2/runs/r/messages');
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(chunk);
    writes.push({ key: req.headers['idempotency-key'], body: JSON.parse(Buffer.concat(body).toString()) });
    res.writeHead(202);
    res.end(JSON.stringify({ run_id: 'r', message_id: 'm', mode: 'follow_up' }));
  });
  const fileIds = ['file2', 'file1'];
  const expected = { key: 'send', body: { content: 'more', file_ids: fileIds } };
  const receipt = await client.sendMessage('r', 'more', 'send', undefined, fileIds);
  await client.sendMessage('r', 'more', 'send', undefined, fileIds);
  await client.sendMessage('r', 'text', 'other', undefined, []);
  assert.deepEqual(writes, [expected, expected, { key: 'other', body: { content: 'text' } }]);
  const run = await client.getRun('r');
  assert.deepEqual(run.refused_messages?.find(item => item.message_id === receipt.message_id), refused);
});

test('file bytes, create, steer, approval and stop match the served wire format', async t => {
  const writes: Array<{ path: string; key?: string; body: unknown }> = [];
  const bytes = Buffer.from([0, 255, 40, 1]);
  const client = await serve(t, async (req, res) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.headers.origin, client.baseUrl);
    assert.equal(req.headers.cookie, 'fake=test');
    const url = new URL(req.url ?? '/', client.baseUrl);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const file = url.pathname === '/v2/files';
    if (file) {
      assert.deepEqual(Object.fromEntries(url.searchParams), { path: 'data/a & b.png', content_type: 'image/png' });
      assert.equal(req.headers['content-type'], 'application/octet-stream');
    }
    if (url.pathname.endsWith('/stop')) assert.equal(url.searchParams.get('last_message_id'), 'm');
    writes.push({ path: url.pathname, key: req.headers['idempotency-key'] as string, body: file ? body : JSON.parse(body.toString()) });
    if (file) res.end(JSON.stringify({ file: { status: 'ready', file_id: 'file1' } }));
    else if (url.pathname.endsWith('/messages')) res.end(JSON.stringify({ run_id: 'r', mode: 'steer', message_id: 'm' }));
    else res.end(JSON.stringify({ run_id: 'r' }));
  });
  const id = await client.uploadFile('data/a & b.png', bytes, 'image/png', 'upload');
  const launch = { input: { content: 'start' }, file_ids: [id], effort: 'high' };
  const { run_id } = await client.createRun('a', launch, 'launch');
  assert.equal((await client.sendMessage(run_id, 'more', 'steer')).mode, 'steer');
  await client.answerApproval(run_id, 'approval', 'allow');
  await client.stop(run_id, undefined, 'stop', 'm');
  assert.deepEqual(writes, [
    { path: '/v2/files', key: 'upload', body: bytes },
    { path: '/v2/agents/a/runs', key: 'launch', body: { ...launch, file_ids: ['file1'] } },
    { path: '/v2/runs/r/messages', key: 'steer', body: { content: 'more' } },
    { path: '/v2/runs/r/approvals/approval', key: undefined, body: { decision: 'allow' } },
    { path: '/v2/runs/r/stop', key: 'stop', body: {} },
  ]);
});

test('SSE resumes with the saved change number and decodes split UTF-8, CRLF, comments and multiple pages', async t => {
  const next = { ...page, final: true, status: 'completed', state: 'idle', next_after: page.next_after + 1 };
  const client = await serve(t, (req, res) => {
    assert.equal(req.url, '/v2/runs/r/timeline?calls=whole');
    assert.equal(req.headers.accept, 'text/event-stream');
    assert.equal(req.headers['last-event-id'], String(page.next_after - 1));
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const first = Buffer.from(`: keepalive\r\n\r\nevent: rows\r\nid: ${page.next_after}\r\ndata: ${JSON.stringify(page)}\r\n\r\n`);
    const split = first.indexOf('進') + 1;
    res.write(first.subarray(0, split));
    setImmediate(() => {
      res.write(first.subarray(split));
      res.write(`event: rows\ndata: ${JSON.stringify(next)}\n\nevent: end\ndata: {"reason":"terminal"}\n\n`);
      // Deliberately leave the socket open. The end event alone ends the connection.
    });
  });
  const pages = [];
  for await (const event of client.timelineSse('r', page.next_after - 1, AbortSignal.timeout(3000))) pages.push(event);
  assert.deepEqual(pages, [page, next]);
});

test('an unfinished SSE frame never yields a page, and a failed connection keeps its retry hint', async t => {
  let requests = 0;
  const client = await serve(t, (_req, res) => {
    if (++requests === 1) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`event: rows\ndata: ${JSON.stringify(page)}\n`);
    } else {
      res.writeHead(503, { 'retry-after': '2' });
      res.end(JSON.stringify({ error: { code: 'unavailable', message: 'retry' } }));
    }
  });
  assert.equal((await client.timelineSse('r', 0).next()).done, true);
  await assert.rejects(client.timelineSse('r', 0).next(), e => e instanceof AgentRunApiError && e.status === 503 && e.retryAfterMs === 2000);
});

test('retryable comes from the server even when the HTTP status suggests otherwise', async t => {
  const client = await serve(t, (req, res) => {
    const permanent = req.url?.includes('/messages');
    res.writeHead(permanent ? 503 : 409);
    res.end(JSON.stringify({ error: { code: permanent ? 'runner_refused' : 'idempotency_in_progress', retryable: !permanent } }));
  });
  await assert.rejects(client.sendMessage('r', 'more', 'key'), { status: 503, retryable: false });
  await assert.rejects(client.createRun('a', {}, 'key'), { status: 409, retryable: true });
});

test('bad pages and missing receipts do not look like delivery', async t => {
  const client = await serve(t, (req, res) => {
    if (req.url?.includes('/timeline')) {
      assert.equal(req.url, '/v2/runs/r/timeline?after=2&wait_ms=50&calls=whole');
      res.end(JSON.stringify({ ...page, run_id: 'another' }));
    } else res.end('{}');
  });
  await assert.rejects(client.timeline('r', 2, 50), AgentRunProtocolError);
  await assert.rejects(client.sendMessage('r', 'more', 'key'), AgentRunProtocolError);
  await assert.rejects(client.createRun('a', {}, 'key'), AgentRunProtocolError);
  await assert.rejects(client.uploadFile('a', new Uint8Array(), undefined, 'key'), AgentRunProtocolError);
});

test('malformed JSON and invalid SSE frames are protocol errors', async t => {
  const invalid = ['event: rows\ndata: {\n\n', 'event: rows\ndata: {}\n\n', Buffer.from([0xff])];
  const client = await serve(t, (req, res) => {
    if (req.method === 'POST') return res.end('{');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(invalid.shift());
  });
  await assert.rejects(client.sendMessage('r', 'more', 'key'), AgentRunProtocolError);
  for (let i = 0; i < 3; i++) await assert.rejects(client.timelineSse('r', 0).next(), AgentRunProtocolError);
});

for (const kind of ['SSE', 'long-poll']) {
  test(`aborting ${kind} closes a blocked read without any write`, { timeout: 3000 }, async t => {
    const controller = new AbortController();
    const client = await serve(t, (req, res) => {
      assert.equal(req.method, 'GET');
      res.writeHead(200, { 'content-type': kind === 'SSE' ? 'text/event-stream' : 'application/json' });
      res.write(kind === 'SSE' ? ': keepalive\n\n' : '{');
      setImmediate(() => controller.abort());
    });
    const read = kind === 'SSE' ? client.timelineSse('r', 0, controller.signal).next() : client.timeline('r', 0, 1000, controller.signal);
    await assert.rejects(read, { name: 'AbortError' });
  });
}

// CI can point at a checkout of Parcha-ai/agentrun without a network fetch or a copy of the 80k-line schema.
const schemaPath = process.env.AGENTRUN_OPENAPI;
test('served OpenAPI supports the wire contract', { skip: !schemaPath }, () => {
  assert(schemaPath);
  const { paths, components: { schemas } } = JSON.parse(readFileSync(schemaPath, 'utf8'));
  for (const route of ['/files', '/agents/{agent_id}/runs', '/runs/{run_id}/messages', '/runs/{run_id}/stop']) {
    assert(paths[route].post.parameters.some((item: { $ref?: string }) => item.$ref === '#/components/parameters/IdempotencyKey'), route);
  }
  assert(paths['/files'].post.requestBody.content['application/octet-stream']);
  assert(paths['/runs/{run_id}/timeline'].get.responses['200'].content['text/event-stream']);
  assert.equal(paths['/runs'].get.responses['200'].content['application/json'].schema.$ref, '#/components/schemas/RunList');
  assert.deepEqual(new Set(schemas.MessageResult.properties.mode.enum), new Set(['answer', 'steer', 'follow_up']));
  assert.equal(schemas.MessageCreate.properties.file_ids.items.$ref, '#/components/schemas/Id');
  assert.deepEqual(new Set(schemas.Run.properties.refused_messages.items.required), new Set(['message_id', 'reason', 'refused_at']));
  for (const field of ['input', 'file_ids', 'effort', 'labels', 'repo']) assert(schemas.RunCreate.properties[field], field);
  for (const field of Object.keys(page)) assert(schemas.TimelinePage.required.includes(field), field);
});
