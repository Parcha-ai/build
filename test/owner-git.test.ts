import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { AgentRunClient, type AgentRunCredential } from '../src/main/services/agentrun/agentrun-client';
import { ComputerClient } from '../src/main/services/agentrun/computer-client';
import { ComputerGit } from '../src/main/services/agentrun/computer-git';
import { OwnerGit } from '../src/main/services/agentrun/owner-git';
import type { OwnerGitAction } from '../src/shared/types';

const review = { repo: 'example/project', branch: 'release/v2', commit: '1'.repeat(40) };
const expected = { expected_branch: review.branch, expected_commit: review.commit };
const push = { kind: 'push', review } as const;
const cookie = { kind: 'session', cookie: 'test=fixture' } as const;
const config = { serverId: 'fixture', serverUrl: '', runId: 'run', agentId: 'test', harness: 'fixture', repo: review.repo };

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'owner-git-'));
  const state = {
    offered: true, signedIn: true, asleep: false, dirty: false, dirtyAfterFetch: false,
    remote: '2'.repeat(40), head: { ...review }, invalidPush: false,
    refusalMessage: 'untrusted response', refusal: undefined as undefined | [number, string], disconnect: false,
  };
  const calls: string[] = [];
  const writes: unknown[] = [];
  const server = createServer(async (req, res) => {
    const route = req.url?.split('/').pop();
    const bytes: Buffer[] = [];
    for await (const chunk of req) bytes.push(chunk);
    const body = bytes.length ? JSON.parse(Buffer.concat(bytes).toString()) : undefined;
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, cookie.cookie);
    if (req.method === 'POST') {
      assert.equal(req.headers.origin, 'http://' + req.headers.host);
      assert.equal(req.headers['content-type'], 'application/json');
    }
    const json = (value: unknown) => res.end(JSON.stringify(value));
    if (route === 'call') {
      const { method, params } = body;
      const ok = (value: unknown) => json({ ok: true, value });
      if (req.headers['agentrun-wake']) {
        assert.equal(method, 'files.stat');
        assert.equal(params.path, '/workspace');
        calls.push('wake');
        state.asleep = false;
      }
      if (state.asleep) {
        assert.equal(method, 'hello');
        return json({ ok: false, error: { code: 'refused', message: 'no computer yet' } });
      }
      if (method === 'hello') return ok({ protocol: '0.2', os: 'linux', groups: ['exec', 'files'] });
      if (method === 'files.stat') return ok({ type: 'dir' });
      assert.equal(method, 'exec.run');
      assert.equal(params.cwd, '/workspace/repo');
      const argv: string[] = params.argv;
      assert.equal(argv[0], 'git');
      let stdout = '';
      if (argv.includes('status')) {
        calls.push('clean');
        stdout = '# branch.oid ' + state.head.commit + '\0# branch.head ' + state.head.branch + '\0' + (state.dirty ? '? changed\0' : '');
      } else if (argv.includes('merge-base')) {
        calls.push('ancestry');
      } else {
        assert.ok(argv.includes('merge') && argv.includes('--ff-only') && argv.includes(state.remote));
        calls.push('integrate');
      }
      return ok({ exitCode: 0, stderr: '', stdout: Buffer.from(stdout).toString('base64'), timedOut: false, truncated: false });
    }
    assert.equal(req.headers['agentrun-wake'], undefined);
    if (route === 'capabilities') return json({ contract: 'agentrun.v2/0', features: { owner_git: state.offered } });
    if (route === 'session') return json({ signed_in: state.signedIn });
    assert.equal(req.url, '/v2/runs/run/git/' + route);
    assert.ok(route && ['status', 'push', 'fetch'].includes(route));
    calls.push(route);
    assert.equal(req.method, route === 'status' ? 'GET' : 'POST');
    if (body) writes.push(body);
    if (state.disconnect) return req.socket.destroy();
    if (state.refusal) {
      res.writeHead(state.refusal[0]);
      return json({ error: { code: state.refusal[1], message: state.refusalMessage, retryable: true } });
    }
    if (route === 'fetch') {
      if (state.dirtyAfterFetch) state.dirty = true;
      return json({ ...state.head, remote_commit: state.remote });
    }
    return json(state.invalidPush && route === 'push' ? {} : state.head);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); rmSync(root, { recursive: true, force: true }); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const url = 'http://' + addr.address + ':' + addr.port;
  let service = new OwnerGit(() => root);
  const act = (action: OwnerGitAction, cred: AgentRunCredential = cookie) => {
    const client = new AgentRunClient(url, cred);
    const host = new ComputerClient(client, config.runId);
    return service.execute(config, client, host, new ComputerGit(host), action);
  };
  return { state, calls, writes, act, restart: () => { service = new OwnerGit(() => root); } };
}

test('both a live owner session and explicit capability are required, including after review', async t => {
  const { act, state, calls } = await fixture(t);
  assert.deepEqual(await act({ kind: 'access' }, { kind: 'bearer', token: 'fixture' }), { kind: 'access', enabled: false });
  state.offered = false;
  assert.deepEqual(await act({ kind: 'access' }), { kind: 'access', enabled: false });
  state.offered = true;
  state.signedIn = false;
  assert.deepEqual(await act({ kind: 'access' }), { kind: 'access', enabled: false });
  state.signedIn = true;
  assert.equal((await act({ kind: 'access' })).kind, 'access');
  assert.deepEqual(calls, []);
  assert.deepEqual(await act({ kind: 'review' }), { kind: 'review', review });
  state.signedIn = false;
  assert.equal((await act(push)).kind, 'error');
  assert.deepEqual(calls, ['status']);
});

const refusals = [
  [401, 'unauthenticated', /sign in/i], [403, 'forbidden', /owner|permission/i],
  [409, 'computer_not_live', /wake/i], [409, 'git_checkout_invalid', /checkout/i],
  [409, 'github_not_connected', /connect/i], [409, 'github_not_installed', /install/i],
  [409, 'github_permission_missing', /contents.*write/i], [409, 'git_default_branch', /default/i],
  [409, 'git_protected_branch', /protected|rules/i], [409, 'git_non_fast_forward', /pull|integrate/i],
  [412, 'precondition_failed', /review/i], [413, 'payload_too_large', /32 MiB/],
  [422, 'input_invalid', /invalid|branch/i], [502, 'github_failed', /GitHub/i],
  [502, 'git_push_unknown', /check.*remote/i],
] as const;
for (const [status, code, pattern] of refusals) {
  test('owner push refuses ' + code + ' without automatic review or retry', async t => {
    const { state, calls, writes, act } = await fixture(t);
    await act({ kind: 'review' });
    state.refusal = [status, code];
    const result = await act(push);
    assert.equal(result.kind, 'error');
    assert.equal(result.code, code);
    assert.match(result.message, pattern);
    assert.deepEqual(calls, ['status', 'push']);
    assert.deepEqual(writes, [expected]);
    state.refusal = undefined;
    if (status === 412 || code === 'git_protected_branch') {
      assert.equal((await act(push)).kind, 'error');
      assert.deepEqual(calls, ['status', 'push']);
    }
    if (code === 'git_default_branch') {
      assert.equal((await act({ ...push, confirmDefault: true })).kind, 'done');
      assert.deepEqual(writes, [expected, { ...expected, allow_default_branch: true }]);
    }
  });
}

test('push reuses only the exact reviewed target and cannot pre-authorize a default branch', async t => {
  const { act, calls, writes } = await fixture(t);
  for (const changed of [{ branch: 'other' }, { repo: 'example/other' }, { commit: 'a'.repeat(40) }]) {
    await act({ kind: 'review' });
    assert.equal((await act({ ...push, review: { ...review, ...changed } })).kind, 'error');
  }
  await act({ kind: 'review' });
  assert.equal((await act({ ...push, confirmDefault: true })).kind, 'error');
  assert.deepEqual(writes, []);
  await act({ kind: 'review' });
  assert.equal((await act(push)).kind, 'done');
  assert.deepEqual(writes, [expected]);
  assert.equal(calls.at(-1), 'push');
});

for (const failure of ['disconnect', 'unconfirmed', 'invalid reply']) {
  test(failure + ' blocks replay across restart until a successful remote check', async t => {
    const { state, act, calls, restart, writes } = await fixture(t);
    await act({ kind: 'review' });
    state.disconnect = failure === 'disconnect';
    state.invalidPush = failure === 'invalid reply';
    if (failure === 'unconfirmed') state.refusal = [502, 'git_push_unknown'];
    const result = await act(push);
    assert.equal(result.kind, 'error');
    assert.deepEqual(result.pending, review);
    restart();
    state.disconnect = false;
    state.invalidPush = false;
    assert.deepEqual(await act({ kind: 'access' }), { kind: 'access', enabled: true, pending: review });
    assert.equal((await act(push)).kind, 'error');
    assert.equal((await act({ kind: 'review' })).kind, 'error');
    assert.deepEqual(calls, ['status', 'push']);
    state.refusal = [412, 'precondition_failed'];
    assert.equal((await act({ kind: 'check' })).kind, 'error');
    assert.equal((await act(push)).kind, 'error');
    state.refusal = undefined;
    state.remote = review.commit;
    const checked = await act({ kind: 'check' });
    assert.equal(checked.kind, 'done');
    assert.match(checked.message, /already|matches/i);
    assert.equal(calls.filter(c => c === 'push').length, 1);
    assert.equal(calls.at(-1), 'fetch');
    assert.deepEqual(writes.at(-1), expected);
    assert.ok(!calls.includes('integrate'));
    assert.equal((await act(push)).kind, 'error');
  });
}

test('pull wakes deliberately, fetches a pinned head, rechecks and integrates only the fetched SHA', async t => {
  const { act, state, calls, writes } = await fixture(t);
  state.asleep = true;
  assert.equal((await act({ kind: 'pull' })).kind, 'done');
  assert.deepEqual(writes, [expected]);
  assert.deepEqual(calls, ['wake', 'status', 'clean', 'fetch', 'clean', 'ancestry', 'clean', 'integrate']);
});

test('pull refuses dirty work before fetch or after the remote request', async t => {
  const { act, state, calls } = await fixture(t);
  state.dirty = true;
  assert.equal((await act({ kind: 'pull' })).kind, 'error');
  assert.deepEqual(calls, ['status', 'clean']);
  state.dirty = false;
  state.dirtyAfterFetch = true;
  assert.equal((await act({ kind: 'pull' })).kind, 'error');
  assert.ok(!calls.includes('integrate'));
});

test('workflow permission refusal is definite and names the required permission', async t => {
  const { act, state, calls } = await fixture(t);
  await act({ kind: 'review' });
  state.refusal = [409, 'github_permission_missing'];
  state.refusalMessage = 'The GitHub App token needs Workflows write permission to change workflow files.';
  const result = await act(push);
  assert.equal(result.kind, 'error');
  assert.ok(result.message.includes(state.refusalMessage));
  assert.equal(result.pending, undefined);
  assert.deepEqual(calls, ['status', 'push']);
});

test('a mismatched repository cannot be reviewed or pulled', async t => {
  const { act, calls, state } = await fixture(t);
  state.head.repo = 'example/unexpected';
  assert.equal((await act({ kind: 'review' })).kind, 'error');
  assert.equal((await act({ kind: 'pull' })).kind, 'error');
  assert.deepEqual(calls, ['status', 'status']);
});

test('check follows the attempted branch, compares its remote tip and never integrates it', async t => {
  const { act, state, calls, writes } = await fixture(t);
  await act({ kind: 'review' });
  state.disconnect = true;
  await act(push);
  state.disconnect = false;
  state.head.branch = 'other';
  assert.equal((await act({ kind: 'check' })).kind, 'error');
  assert.ok(!calls.includes('fetch'));
  state.head.branch = review.branch;
  state.head.commit = 'a'.repeat(40);
  const result = await act({ kind: 'check' });
  assert.equal(result.kind, 'done');
  assert.match(result.message, /review/i);
  assert.ok(result.message.includes(state.remote));
  assert.deepEqual(writes.at(-1), { ...expected, expected_commit: state.head.commit });
  assert.equal((await act(push)).kind, 'error');
  assert.deepEqual(calls, ['status', 'push', 'status', 'status', 'fetch']);
});

test('parallel confirmations cannot dispatch twice and a broken fetch never reaches merge', async t => {
  const { act, calls, state } = await fixture(t);
  await act({ kind: 'review' });
  const results = await Promise.all([act(push), act(push)]);
  assert.deepEqual(results.map(r => r.kind).sort(), ['done', 'error']);
  assert.deepEqual(calls, ['status', 'push']);
  state.remote = '--abort';
  assert.equal((await act({ kind: 'pull' })).kind, 'error');
  assert.equal(calls.at(-1), 'fetch');
});
