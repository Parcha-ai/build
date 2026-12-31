import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentRunPayer, agentRunDefaultBox } from '../src/shared/utils/agentrun-payer';
import { AgentRunServersService } from '../src/main/services/agentrun/agentrun-servers.service';
import { AgentRunProjectAgents } from '../src/main/services/agentrun/agentrun-project-agent';

class Store {
  readonly data = new Map<string, unknown>();
  get(key: string, fallback?: unknown) { return this.data.get(key) ?? fallback; }
  set(key: string, value: unknown) { this.data.set(key, value); }
  delete(key: string) {
    for (const k of this.data.keys()) if (k === key || k.startsWith(key + '.')) this.data.delete(k);
  }
}

function fixture() {
  const deps = {
    servers: new Store(), secrets: new Store(),
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(s).reverse(),
      decryptString: (b: Buffer) => b.reverse().toString(),
    },
  };
  const service = new AgentRunServersService(deps);
  const status = { capabilities: 200, agents: 200, binding: 201 };
  const route = { box: 'docker', kind: 'api', account: 'Test' };
  const offer = {
    id: 'codex', available: true, default_model: 'not-ready', models: ['a', 'b', 'not-ready'],
    ready_models: ['a', 'b', 'not-listed'], payers: ['a', 'b'].map((model) => ({ model, ...route })),
    promises: { resume: 'exact', tool_gate: 'every_call', billing: 'proxy' }, steer: false,
    effort_levels: ['medium', 'high'], model_effort_levels: { a: ['medium'], b: [] },
  };
  const created: Array<{ definition: { checkout: string; place: unknown } }> = [];
  const bindings: Array<{ enabled: boolean; target: { agent_id: string }; source: { kind: string; accept: unknown[] } }> = [];
  const requests: Array<{ host: string; auth?: string; key?: string }> = [];
  const fetch: typeof globalThis.fetch = async (url, options) => {
    const { pathname, host } = new URL(String(url));
    const headers = options?.headers as Record<string, string>;
    requests.push({ host, auth: headers.authorization, key: headers['idempotency-key'] });
    if (pathname === '/v2/capabilities') return Response.json({
      contract: 'agentrun.v2/0',
      harnesses: [
        offer, { ...offer, id: 'pi', steer: true },
        { id: 'unavailable', available: false },
      ],
      features: { messages: { steer: true }, model_login: true },
      places: { boxes: [{ id: 'docker', available: true }] },
    }, { status: status.capabilities });
    if (pathname === '/v2/auth/session') return Response.json({ password_set: true, signed_in: false });
    if (pathname === '/v2/agents' && options?.method === 'GET') return Response.json({}, { status: status.agents });
    if (pathname === '/v2/agents' && options?.method === 'POST') {
      created.push(JSON.parse(String(options.body)));
      return Response.json({ agent_id: 'agent-' + created.length }, { status: 201 });
    }
    if (pathname === '/v2/triggers' && options?.method === 'POST') {
      bindings.push(JSON.parse(String(options.body)));
      return Response.json({}, { status: status.binding });
    }
    throw new Error('Unexpected request to ' + pathname);
  };
  return { service, deps, status, created, bindings, requests, fetch, offer };
}

test('legacy server credentials survive restart and 403, but expire on 401', async (t) => {
  const { service, deps, status, fetch } = fixture();
  t.mock.method(globalThis, 'fetch', fetch);
  const { id } = await service.add('one.test/v2/', 'One');
  assert.equal((await service.refresh(id)).connectionState, 'signed-out');
  await service.useApiKey(id, 'test-only-key');
  const { connectionState, ...legacy } = await service.refresh(id);
  assert.equal(connectionState, 'connected');
  assert.ok(!JSON.stringify([...deps.servers.data]).includes('test-only-key'));
  assert.ok(!JSON.stringify([...deps.secrets.data]).includes('test-only-key'));
  deps.servers.set('servers', { [id]: legacy });
  const restarted = new AgentRunServersService(deps);
  assert.equal((await restarted.refresh(id)).connectionState, 'connected');
  status.agents = 403;
  assert.equal((await restarted.refresh(id)).connectionState, 'refused');
  assert.ok(restarted.credential(id));
  status.capabilities = 503;
  assert.equal((await restarted.refresh(id)).connectionState, 'unreachable');
  assert.ok(restarted.credential(id));
  status.capabilities = 403;
  assert.equal((await restarted.refresh(id)).connectionState, 'refused');
  status.capabilities = 200;
  status.agents = 401;
  assert.equal((await restarted.refresh(id)).connectionState, 'signed-out');
  assert.equal(restarted.credential(id), undefined);
  assert.equal(deps.secrets.data.size, 0);
});

test('rename preserves sign-in, change of address isolates machines and stale requests cannot resurrect them', async (t) => {
  const { service, deps, status, fetch, requests } = fixture();
  t.mock.method(globalThis, 'fetch', fetch);
  let changes = 0;
  const unsubscribe = service.subscribe(() => { changes++; });
  const { id } = await service.add('one.test');
  assert.equal(changes, 1);
  await service.useApiKey(id, 'test-only-key');
  assert.equal((await service.update(id, 'https://one.test/', 'Renamed')).id, id);
  assert.equal(service.get(id)?.label, 'Renamed');
  assert.ok(service.credential(id));
  assert.equal((await service.add('https://one.test')).id, id);
  status.capabilities = 503;
  await assert.rejects(service.update(id, 'two.test', 'Two'));
  assert.ok(service.credential(id), 'a failed address edit must leave the connection intact');
  status.capabilities = 200;
  const replacement = await service.update(id, 'two.test', 'Two');
  assert.notEqual(replacement.id, id);
  assert.equal(service.get(id), undefined);
  assert.equal(service.credential(id), undefined);
  assert.equal(service.credential(replacement.id), undefined);
  assert.equal(replacement.connectionState, 'signed-out');
  assert.ok(requests.filter((r) => r.host === 'two.test').every((r) => !r.auth));
  const stale = service.refresh(replacement.id);
  service.remove(replacement.id);
  await assert.rejects(stale, /no longer/);
  assert.deepEqual(service.list(), []);
  assert.equal(deps.secrets.data.size, 0);
  assert.ok(changes > 1);
  unsubscribe();
});

test('concurrent chats and restarts share an agent, isolated by server, repo, harness and model', async (t) => {
  const { service, deps, status, created, bindings, requests, fetch } = fixture();
  t.mock.method(globalThis, 'fetch', fetch);
  const { id } = await service.add('one.test');
  await service.useApiKey(id, 'test-only-key');
  const input = { serverId: id, name: 'First', harness: 'codex', repo: 'Example/Repo', model: 'a', box: 'docker', payer: 'Test API account' };
  const agents = new AgentRunProjectAgents(service);
  const [first, second] = await Promise.all([agents.config(input), agents.config({ ...input, name: 'Second', model: 'a' })]);
  assert.deepEqual(first, second);
  assert.equal(first.repo, 'example/repo');
  assert.equal(first.model, 'a');
  assert.equal(created.length, 1);
  assert.equal(created[0].definition.checkout, 'repository');
  assert.deepEqual(created[0].definition.place, { mode: 'sandbox', box: 'docker' });
  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].enabled, false);
  assert.equal(bindings[0].target.agent_id, first.agentId);
  assert.equal(bindings[0].source.kind, 'github');
  assert.deepEqual(bindings[0].source.accept, [
    { event: 'build_manual', where: [{ pointer: '/repository/full_name', in: ['example/repo'] }] },
  ]);
  const afterRestart = new AgentRunProjectAgents(new AgentRunServersService(deps));
  assert.deepEqual(await afterRestart.config(input), first);
  assert.equal(created.length, 1);
  for (const change of [{ repo: 'example/other' }, { model: 'b' }, { harness: 'pi' }]) {
    assert.notEqual((await agents.config({ ...input, ...change })).agentId, first.agentId);
  }
  await assert.rejects(agents.config({ ...input, model: 'not-listed' }), /model is unavailable/);
  await assert.rejects(agents.config({ ...input, harness: 'unavailable' }), /harness is unavailable/);
  await assert.rejects(agents.config({ ...input, repo: '../bad' }), /owner\/name/);
  assert.equal(created.length, 4);
  status.binding = 503;
  const retry = { ...input, repo: 'example/retry' };
  await assert.rejects(agents.config(retry), /503/);
  status.binding = 201;
  const retried = await afterRestart.config(retry);
  assert.equal(retried.agentId, 'agent-5');
  assert.equal(created.length, 5, 'retry after a failed binding must reuse the agent');
  const keys = requests.map((r) => r.key).filter((key) => key?.startsWith('build-repo-'));
  assert.ok(keys.length >= 2);
  assert.equal(keys[keys.length - 1], keys[keys.length - 2]);
  const other = await service.add('two.test');
  await service.useApiKey(other.id, 'second-server-key');
  assert.notEqual((await agents.config({ ...input, serverId: other.id })).agentId, first.agentId);
});

test('a reported payer must match the ready harness, model and box through admission', async (t) => {
  const { service, fetch, offer, created } = fixture();
  t.mock.method(globalThis, 'fetch', fetch);
  const { id, capabilities } = await service.add('one.test');
  await service.useApiKey(id, 'test-only-key');
  const harness = capabilities?.harnesses[0];
  assert.ok(harness);
  assert.deepEqual(harness.readyModels, ['a', 'b']);
  assert.equal(harness.steer, false);
  assert.equal(harness.resume, 'exact');
  assert.equal(harness.toolGate, 'every_call');
  assert.deepEqual(harness.effortLevels, ['medium', 'high']);
  assert.deepEqual(harness.modelEffortLevels, { a: ['medium'], b: [] });
  assert.equal(agentRunDefaultBox(capabilities), 'docker');
  assert.equal(agentRunPayer(harness, 'a', 'runner'), undefined);
  assert.equal(agentRunPayer(harness, 'a', 'docker'), 'Test API account');
  const agents = new AgentRunProjectAgents(service);
  const input = { serverId: id, name: 'First', harness: 'codex', repo: 'example/repo', model: 'a', box: 'docker', payer: 'Test API account' };
  await assert.rejects(agents.config({ ...input, model: 'not-ready' }), /model is unavailable/);
  await assert.rejects(agents.config({ ...input, model: undefined }), /model is unavailable/);
  await assert.rejects(agents.config({ ...input, box: 'not-ready' }), /sandbox is unavailable/);
  await assert.rejects(agents.config({ ...input, payer: undefined }), /payer changed/);
  offer.payers = [];
  await assert.rejects(agents.config(input), /payer changed/);
  offer.payers = [{ model: 'a', box: 'docker', kind: 'api', account: 'Unknown' }];
  await assert.rejects(agents.config(input), /payer changed/);
  offer.payers = [{ model: 'a', box: 'docker', kind: 'plan', account: 'ChatGPT Plus' }];
  await assert.rejects(agents.config(input), /payer changed/);
  offer.payers.push({ model: 'a', box: 'docker', kind: 'api', account: 'Test' });
  await assert.rejects(agents.config(input), /payer changed/);
  assert.equal(created.length, 0);
  offer.payers.pop();
  const config = await agents.config({ ...input, payer: 'ChatGPT Plus plan' });
  assert.equal(config.payer, 'ChatGPT Plus plan');
  assert.equal(config.box, 'docker');
  offer.payers = [{ model: 'a', box: 'docker', kind: 'api', account: 'Test' }];
  await assert.rejects(agents.confirmRoute(config), /payer changed/);
  assert.equal(created.length, 1);
});


test('unknown payer needs consent scoped to the server, agent, model and place across restarts', async t => {
  const { service, deps, offer, created, fetch } = fixture();
  t.mock.method(globalThis, 'fetch', fetch);
  offer.payers = [];
  const { id } = await service.add('one.test');
  await service.useApiKey(id, 'test-only');
  const input = { name: 'Test', serverId: id, harness: 'codex', repo: 'test/repo', model: 'a', box: 'docker' };
  const agents = new AgentRunProjectAgents(service);
  await assert.rejects(agents.config(input), /Confirm the billing warning/);
  assert.equal(created.length, 0);
  const config = await agents.config({ ...input, confirmUnknownPayer: true });
  assert.equal(config.payer, undefined);
  const restarted = new AgentRunProjectAgents(new AgentRunServersService(deps));
  assert.equal(restarted.billingConfirmed(input), true);
  assert.deepEqual(await restarted.config(input), config);
  await restarted.confirmRoute(config);
  await assert.rejects(restarted.confirmRoute({ ...config, agentId: 'other' }), /billing warning/);
  const other = await service.add('two.test');
  await service.useApiKey(other.id, 'test-only');
  for (const change of [{ serverId: other.id }, { model: 'b' }, { repo: 'org/other' }, { harness: 'pi' }, { box: 'runner' }]) {
    assert.equal(restarted.billingConfirmed({ ...input, ...change }), false);
    await assert.rejects(restarted.config({ ...input, ...change }), /Confirm the billing warning/);
  }
  assert.equal(created.length, 1);
  const account = { model: 'a', box: 'docker', kind: 'api', account: 'Test' };
  offer.payers = [account, account];
  await assert.rejects(restarted.config({ ...input, confirmUnknownPayer: true }), /conflicting/);
  offer.payers = [account];
  await assert.rejects(restarted.confirmRoute(config), /payer changed/);
  const reported = await restarted.config({ ...input, payer: 'Test API account' });
  offer.payers = [];
  await assert.rejects(restarted.confirmRoute(reported), /payer changed/);
  await assert.rejects(restarted.config({ ...input, payer: reported.payer, confirmUnknownPayer: true }), /payer changed/);
});
