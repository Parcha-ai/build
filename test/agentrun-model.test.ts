import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AgentRunModelChoice, AgentRunSnapshot } from '../src/shared/types';
import { AgentRunClient } from '../src/main/services/agentrun/agentrun-client';
import { RunSession } from '../src/main/services/agentrun/run-session';
import { RunStorage } from '../src/main/services/agentrun/run-storage';

const original = 'sample/first';
const target = 'sample/second';
const turn = '7.00100';
const choice: AgentRunModelChoice = {
  model: target, revision: 'old', completedTurn: turn, effort: 'high',
  payer: 'Example API account', confirmed: true,
};

async function until(check: () => boolean) {
  const deadline = Date.now() + 4000;
  while (!check()) {
    assert(Date.now() < deadline, 'Timed out waiting for ' + check);
    await sleep(5);
  }
}

async function fixture(t: TestContext, settings: { bearer?: boolean; direct?: boolean; effort?: boolean; harness?: string; busy?: boolean; plan?: boolean; savedPayer?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'chat-model-'));
  const storage = new RunStorage(dir, 'session');
  const snapshots: AgentRunSnapshot[] = [];
  const posts: Array<{ key: string; body: string }> = [];
  const reads: string[] = [];
  const harness = settings.harness || 'pi';
  const run = {
    model_payer: settings.plan ? { now: 'host_login' } : undefined,
    agent_id: 'agent', run_id: 'run', revision: 'old', effort: 'medium' as string | undefined, kind: 'agentic',
    completed_turn: turn, status: settings.busy ? 'working' : 'completed', place: { mode: 'sandbox', box: 'box' },
  };
  const flags = { owner_model_direct: settings.direct ?? true, owner_model: settings.effort ?? true };
  const controls = {
    external: false, loseReply: false, account: 'Example', refusal: 0, reason: '', code: '', validOwner: true,
  };
  const cookie = 'agentrun-1234-session=synthetic';
  const server = createServer(async (req, res) => {
    const path = new URL(req.url || '', 'http://localhost').pathname;
    const reply = (data: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (settings.bearer) assert.equal(req.headers.authorization, 'Bearer synthetic');
    else assert.equal(req.headers.cookie, cookie);
    if (req.method === 'GET') {
      reads.push(path);
      if (path === '/v2/capabilities') return reply({
        contract: 'agentrun.v2/0', features: { messages: flags },
        harnesses: [{
          id: harness, available: true,
          models: [original, target, 'sample/cold', 'bad id', 'sample/' + 'a'.repeat(506)],
          ready_models: [original, target, 'bad id', 'sample/' + 'a'.repeat(506)],
          effort_levels: ['wrong'], model_effort_levels: { [original]: ['medium', 'low'], [target]: ['high'] },
          payers: [
            { model: original, kind: 'api', account: 'Initial', box: 'box' },
            { model: target, kind: 'api', account: controls.account, box: 'box' },
            { model: target, kind: 'plan', account: 'Wrong box', box: 'runner' },
          ],
        }, { id: 'other', available: true, models: ['other/model'], ready_models: ['other/model'] }],
      });
      if (path === '/v2/runs/run') return reply(run);
      if (path === '/v2/agents/agent') return reply({
        agent_id: 'agent', revision: 'default', definition: { model: 'other/default', harness },
        external: controls.external ? { source: 'example' } : undefined,
      });
      if (path === '/v2/agents/agent/revisions') return reply({
        revisions: [{ revision: 'old', definition: { harness, model: original } },
          { revision: 'new', definition: { harness, model: target } }], next_cursor: null,
      });
      if (path === '/v2/runs/run/timeline') return reply({
        run_id: 'run', status: run.status, state: run.status === 'completed' ? 'idle' : 'working',
        final: run.status === 'completed', next_after: 1, rows: [], reset: false, drop: [], has_more: false, poll_after_ms: 50,
      });
    }
    assert.equal(req.method, 'POST');
    assert.equal(path, '/v2/runs/run/messages', 'no agent update or new run');
    assert.equal(req.headers.origin, url);
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part);
    const body = Buffer.concat(parts).toString();
    const key = String(req.headers['idempotency-key']);
    posts.push({ key, body });
    if (controls.refusal) return reply({ error: {
      code: controls.code, details: { reason: controls.reason }, message: 'Refused', retry_after_ms: 5,
    } }, controls.refusal);
    const data = JSON.parse(body);
    if (data.model) run.revision = 'new';
    if (data.model || data.effort) run.effort = data.effort;
    run.completed_turn = '8.123';
    if (controls.loseReply) return req.socket.destroy();
    return reply({ run_id: 'run', message_id: key, mode: 'follow_up', status: 'queued' }, 202);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port;
  const client = new AgentRunClient(url, settings.bearer ? { kind: 'bearer', token: 'synthetic' } : { kind: 'session', cookie });
  let chat: RunSession;
  function restart(historyOnly = false) {
    chat?.close();
    snapshots.length = 0;
    chat = new RunSession('session', {
      serverUrl: url, serverId: 'machine', runId: 'run', agentId: 'agent', model: settings.savedPayer ? original : 'stale',
      box: 'box', payer: settings.savedPayer, effort: 'low', harness,
    }, client, storage, {
      snapshot: snapshot => snapshots.push(snapshot), currentCredential: () => controls.validOwner, signedOut: () => undefined,
    });
    chat.open(historyOnly);
    return chat;
  }
  t.after(() => {
    chat.close();
    server.close();
    server.closeAllConnections();
    rmSync(dir, { force: true, recursive: true });
  });
  const latest = () => snapshots[snapshots.length - 1];
  const options = () => latest()?.modelOptions;
  return { restart, latest, options, posts, reads, run, flags, controls, storage };
}

test('only an explicit follow-up carries a direct choice, with exact turn and route consent', async t => {
  const f = await fixture(t);
  const chat = f.restart();
  await until(() => !!f.options());
  assert.deepEqual(f.options()?.models.map(m => [m.id, m.efforts]), [[original, ['medium', 'low']], [target, ['high']]]);
  assert.equal(f.options()?.currentPayer, 'Initial API account');
  assert.equal(f.latest()?.effort, 'medium');
  const send = (patch: Partial<AgentRunModelChoice>) => Promise.resolve(chat.send({ text: 'Example', choice: { ...choice, ...patch } }));
  await assert.rejects(send({ confirmed: false }), /payer/);
  await assert.rejects(send({ model: 'sample/cold' }), /not ready/);
  await assert.rejects(send({ effort: 'low' }), /effort/);
  await assert.rejects(send({ completedTurn: '7.001' }), /moved on/);
  f.controls.account = 'Changed';
  await assert.rejects(send({}), /payer/);
  f.controls.account = '';
  await assert.rejects(send({ payer: undefined, confirmed: false }), /payer/);
  assert.equal(f.posts.length, 0);
  await send({ payer: undefined, effort: undefined });
  assert.deepEqual(JSON.parse(f.posts[0].body), { content: 'Example', expect_mode: 'follow_up', follow_up_after: turn, model: target });
  await until(() => f.options()?.currentModel === target && !f.latest()?.running);
  assert.equal(f.latest()?.effort, undefined, 'revision default replaces the previous effort');
  const restored = f.restart();
  await until(() => f.options()?.currentModel === target);
  assert.equal(f.latest()?.effort, undefined);
  restored.send({ text: 'Plain' });
  await until(() => f.posts.length === 2);
  assert.deepEqual(JSON.parse(f.posts[1].body), { content: 'Plain' });
});

test('effort only uses the pinned revision, never the agent default or a model selector', async t => {
  const f = await fixture(t, { direct: false });
  const chat = f.restart();
  await until(() => !!f.options());
  assert.equal(f.options()?.direct, false);
  await assert.rejects(Promise.resolve(chat.send({ text: 'Forbidden', choice })), /not ready|new AgentRun chat/);
  await chat.send({ text: 'Example', choice: { model: original, effort: 'low', revision: 'old', payer: 'Initial API account' } });
  assert.deepEqual(JSON.parse(f.posts[0].body), {
    content: 'Example', revision: 'old', effort: 'low', expect_mode: 'follow_up', follow_up_after: turn,
  });
  await until(() => f.latest()?.effort === 'low');
  assert.equal(f.options()?.currentModel, original);
});

test('no bearer, old-server, incompatible harness, external or plan bypass', async t => {
  for (const settings of [{ bearer: true }, { direct: false, effort: false }, { harness: 'goose' }, { harness: 'codex', plan: true },
    { harness: 'claude-agent', plan: true }, { harness: 'pi', plan: true }, { effort: false }]) {
    const f = await fixture(t, settings);
    if (settings.effort === false) f.controls.external = true;
    const chat = f.restart();
    await until(() => !!f.storage.readTimeline());
    await assert.rejects(Promise.resolve(chat.send({ text: 'Example', choice })), /owner|new AgentRun chat|support|plan|managed/);
    if (settings.bearer || settings.direct === false) assert.equal(f.options(), undefined);
    assert.equal(f.posts.length, 0);
  }
});

test('an effort change cannot silently replace a saved payer or fall back from a Claude plan', async t => {
  for (const savedPayer of ['Previous API account', 'Previous plan']) {
    const f = await fixture(t, { harness: 'claude-agent', savedPayer });
    const chat = f.restart();
    await until(() => !!f.options());
    assert.equal(f.options()?.currentPayer, savedPayer);
    const input = { model: original, revision: 'old', effort: 'low', payer: 'Initial API account' };
    await assert.rejects(Promise.resolve(chat.send({ text: 'Example', choice: input })), /payer|plan/);
    if (savedPayer.endsWith(' plan')) {
      await assert.rejects(Promise.resolve(chat.send({ text: 'Example', choice: { ...input, confirmed: true } })), /plan/);
    }
    assert.equal(f.posts.length, 0);
  }
});

test('busy selections cannot be sent as steers and use the completed turn once available', async t => {
  const f = await fixture(t, { busy: true });
  const chat = f.restart();
  await until(() => !!f.options());
  const input = { text: 'Example', choice: { ...choice, completedTurn: undefined } };
  await assert.rejects(Promise.resolve(chat.send(input)), /finish/);
  assert.equal(f.posts.length, 0);
  f.run.status = 'completed';
  f.run.completed_turn = 'next.000';
  await until(() => !!f.options()?.completed);
  await chat.send(input);
  assert.equal(JSON.parse(f.posts[0].body).follow_up_after, 'next.000');
});

test('lost reply survives restart with the original key, body and turn even after the run advanced', async t => {
  const f = await fixture(t);
  const chat = f.restart();
  await until(() => !!f.options());
  f.controls.loseReply = true;
  const result = assert.rejects(Promise.resolve(chat.send({ key: 'same', text: 'Example', choice })), /disconnected/);
  await until(() => f.posts.length === 1);
  assert.equal(f.storage.readJournal()?.pending[0].selector?.follow_up_after, turn);
  f.controls.loseReply = false;
  f.restart();
  await result;
  await until(() => f.storage.readJournal()?.accepted.includes('same') === true);
  assert.equal(f.posts.length, 2);
  assert.deepEqual(f.posts[1], f.posts[0]);
  assert.deepEqual(JSON.parse(f.posts[1].body), { content: 'Example', model: target, effort: 'high', expect_mode: 'follow_up', follow_up_after: turn });
  await until(() => f.options()?.currentModel === target);
  assert.equal(f.latest()?.effort, 'high');
});

test('a historical open holds an interrupted model change for explicit same-key retry', async t => {
  const f = await fixture(t);
  const chat = f.restart();
  await until(() => !!f.options());
  f.controls.loseReply = true;
  const lost = assert.rejects(Promise.resolve(chat.send({ key: 'lost', text: 'Example', choice })), /disconnected/);
  await until(() => f.posts.length === 1);
  f.controls.loseReply = false;
  const restored = f.restart(true);
  await lost;
  await until(() => !!f.options() && !!f.latest()?.heldModelSend);
  assert.equal(f.posts.length, 1);
  restored.retryHeldModelSend();
  await until(() => f.storage.readJournal()?.accepted.includes('lost') === true);
  assert.deepEqual(f.posts, [f.posts[0], f.posts[0]]);
  assert.throws(() => restored.retryHeldModelSend(), /on hold/);
});

test('an owner change after a lost reply keeps the exact pending write', async t => {
  const f = await fixture(t);
  const chat = f.restart();
  await until(() => !!f.options());
  f.controls.loseReply = true;
  const lost = assert.rejects(Promise.resolve(chat.send({ key: 'uncertain', text: 'Example', choice })), /owner session/);
  await until(() => f.posts.length === 1);
  f.controls.validOwner = false;
  await lost;
  assert.equal(f.storage.readJournal()?.pending[0].key, 'uncertain');
  assert.equal(f.storage.readJournal()?.holdPending, true);
  assert.equal(f.posts.length, 1);
});

for (const [status, code, reason] of [
  [412, 'precondition_failed', 'mode_not_expected'], [409, 'not_continuable', 'revision_payer'],
  [409, 'agent_not_runnable', 'revision_settings'], [503, 'unavailable', 'unavailable'],
  [422, 'input_invalid', 'revision_unknown'], [409, 'idempotency_mismatch', 'mismatch'],
] as const) {
  test(`refusal ${code} keeps the old settings and draft without a fallback send`, async t => {
    const f = await fixture(t);
    const chat = f.restart();
    await until(() => !!f.options());
    Object.assign(f.controls, { refusal: status, code, reason });
    await assert.rejects(Promise.resolve(chat.send({ text: 'Example', choice })), new RegExp(reason));
    await until(() => f.reads.filter(path => path === '/v2/capabilities').length >= 3);
    assert.equal(f.latest()?.failedText, 'Example');
    assert.equal(f.options()?.currentModel, original);
    assert.equal(f.latest()?.effort, 'medium');
    assert.equal(f.posts.length, 1);
    assert.equal(f.storage.readJournal()?.pending.length, 0);
  });
}
