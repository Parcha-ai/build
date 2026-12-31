import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import { AgentRunServersService } from '../src/main/services/agentrun/agentrun-servers.service';

class Store {
  private values = new Map<string, unknown>();
  get(key: string, fallback?: unknown) { return this.values.get(key) ?? fallback; }
  set(key: string, value: unknown) { this.values.set(key, value); }
  delete(key: string) { this.values.delete(key); }
}

async function fixture(t: TestContext) {
  const service = new AgentRunServersService({ servers: new Store(), secrets: new Store(), safeStorage: null });
  let failure: { status: number; body: unknown } | undefined;
  const server = createServer((req, res) => {
    if (failure) {
      const { status, body } = failure;
      res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
      return;
    }
    if (req.url === '/v2/capabilities') res.end(JSON.stringify({ contract: 'agentrun.v2/0' }));
    else if (req.url === '/v2/auth/session') res.end(JSON.stringify({ signed_in: false }));
    else res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const close = () => {
    if (server.listening) server.close();
    server.closeAllConnections();
  };
  t.after(close);
  const address = server.address();
  assert(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const { id } = await service.add(url);
  return { service, id, url, close, fail(status: number, body: unknown) { failure = { status, body }; }, recover() { failure = undefined; } };
}

const proxy = 'A proxy or firewall in front of the server refused this Mac (403). Your password is not the problem. Check your VPN or the proxy’s allow list.';
const wrongServer = 'This address did not return an AgentRun response. Check the server address and port.';
const offline = 'Could not reach the AgentRun server. Check your network, the server address and whether the server is running.';
const denied = 'Only the server owner can do that.';

for (const [reason, status, body, message] of [
  ['plain proxy refusal', 403, 'Forbidden', proxy],
  ['HTML firewall refusal', 403, '<h1>Forbidden</h1>', proxy],
  ['unrelated JSON', 403, { error: { message: 'Access denied' } }, proxy],
  ['malformed envelope', 403, { error: { code: 'forbidden', message: 42 } }, proxy],
  ['AgentRun refusal', 403, { error: { code: 'forbidden', message: denied } }, denied],
  ['wrong route', 404, 'Not here', wrongServer],
  ['web page', 200, '<html>Welcome</html>', wrongServer],
  ['wrong contract', 200, { contract: 'other' }, wrongServer],
  ['authentication required', 401, 'Unauthorized', 'The server requires sign-in (401). Sign in to this AgentRun server and try again.'],
  ['server error', 503, '<p>Unavailable</p>', 'The server could not handle the request (503). Try again later or contact the server administrator.'],
  ['connection refused', 0, '', offline],
] as const) {
  test(`AgentRun connections: ${reason} on add, check and sign-in`, async t => {
    const { service, id, url, fail, recover, close } = await fixture(t);
    if (status) fail(status, body);
    else close();
    await assert.rejects(service.add(url), { name: 'Error', message });
    await assert.rejects(service.update(id, url + '/other', 'Other'), { name: 'Error', message });
    assert.equal(service.get(id)?.url, url);
    const result = await service.refresh(id);
    assert.equal(result.connectionState, status === 403 ? 'refused' : status === 401 ? 'signed-out' : 'unreachable');
    assert.equal(result.lastError, message);
    await assert.rejects(service.signIn(id, 'fixture'), {
      name: 'Error', message: status === 401 ? 'The server did not accept that password (401). Check the owner password and try again.' : message,
    });
    if (status !== 200) {
      await assert.rejects(service.useApiKey(id, 'fixture'), {
        name: 'Error', message: status === 401 ? 'The server did not accept that API key (401). Check the key and try again.' : message,
      });
    }
    assert.equal(service.credential(id), undefined);
    if (status) {
      recover();
      assert.equal((await service.refresh(id)).lastError, undefined);
    }
  });
}

test('malformed addresses are rejected before a network request', async () => {
  const service = new AgentRunServersService();
  for (const url of ['', 'bad address', 'http://', 'ftp://example.invalid']) {
    await assert.rejects(service.add(url), { name: 'Error', message: 'Enter a valid HTTP or HTTPS address for the AgentRun server.' });
  }
});

test('sign-in still reports the retry delay', async t => {
  const { service, id, fail } = await fixture(t);
  fail(429, { error: { code: 'rate_limited', message: 'Slow down', retry_after_ms: 1250 } });
  await assert.rejects(service.signIn(id, 'fixture'), { message: 'Too many requests. Try again in 2 seconds.' });
});
