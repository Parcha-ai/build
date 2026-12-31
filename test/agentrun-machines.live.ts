/**
 * Integration check against an installed OSS AgentRun server (tested on 0.1.0-beta.83).
 * AGENTRUN_TEST_CLI=/absolute/path/to/@parcha/agentrun-serve/dist/cli.js node -r ts-node/register test/agentrun-machines.live.ts
 * The child listens on loopback with a fresh data folder, no inherited keys and no runner.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentRunServersService } from '../src/main/services/agentrun/agentrun-servers.service';
import { AgentRunProjectAgents } from '../src/main/services/agentrun/agentrun-project-agent';

async function check() {
  const cli = process.env.AGENTRUN_TEST_CLI;
  assert.ok(cli, 'Set AGENTRUN_TEST_CLI to the local OSS server CLI');
  const home = mkdtempSync(join(tmpdir(), 'build-test-agentrun-'));
  const token = randomUUID();
  const child = spawn(process.execPath, [cli, '--port', '0', '--data', home, '--no-runner', '--faux', join(__dirname, 'fixtures', 'agentrun-no-model.mjs')], {
    cwd: home, env: { HOME: home, PATH: process.env.PATH, CI: 'true', AGENTRUN_TOKEN: token },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (line) => process.stderr.write(String(line).replaceAll(token, '[redacted]')));
  const exited = once(child, 'exit');
  const originalFetch = globalThis.fetch;
  try {
    const record = join(home, '.server.json');
    for (let i = 0; !existsSync(record) && i < 300 && child.exitCode === null; i++) await delay(100);
    assert.ok(existsSync(record), 'The temporary AgentRun server did not start');
    const { base_url, pid } = JSON.parse(readFileSync(record, 'utf8'));
    assert.equal(pid, child.pid);
    assert.ok(['127.0.0.1', 'localhost'].includes(new URL(base_url).hostname));
    const service = new AgentRunServersService({ servers: new Map<string, unknown>([['servers', {}]]), secrets: new Map(), safeStorage: null });
    const { id, capabilities } = await service.add(base_url);
    await service.useApiKey(id, token);
    const client = service.client(id);
    const agents = new AgentRunProjectAgents(service);
    const harnesses = capabilities?.harnesses.filter((h) => h.available);
    assert.ok(harnesses?.length);
    const inputs = harnesses.map((h) => ({
      serverId: id, repo: 'example/repo', name: 'Test', harness: h.id, box: 'runner',
      model: h.readyModels?.[0] ?? h.defaultModel,
    }));
    for (const input of inputs) {
      await assert.rejects(agents.config(input), /billing warning|model is unavailable/);
    }
    const before = await client.request<{ agents: unknown[] }>('GET', '/agents');
    assert.equal(before.agents.length, 0, 'no writes before confirmation');

    // Only augment the local --faux capabilities. OSS exposes no per-route payer
    // and its faux default may be absent from the ready list. Every write below
    // still goes through the unmodified OSS server's validation and store.
    globalThis.fetch = async (url, options) => {
      const response = await originalFetch(url, options);
      if (new URL(String(url)).pathname !== '/v2/capabilities') return response;
      const raw = await response.json();
      for (const h of raw.harnesses) {
        const model = inputs.find((input) => input.harness === h.id)?.model;
        if (!model) continue;
        h.models = h.ready_models = [model];
      }
      return Response.json(raw);
    };
    for (const input of inputs) {
      await assert.rejects(agents.config(input), /billing warning/);
      const config = await agents.config({ ...input, confirmUnknownPayer: true });
      await agents.confirmRoute(config);
      const again = await agents.config({ ...input, name: 'Second' });
      assert.equal(config.agentId, again.agentId);
      const body = { input: { content: 'Test' }, repo: config.repo, labels: { source: 'build-desktop' } };
      await assert.rejects(client.createRun(config.agentId, { ...body, repo: 'other/repo' }, randomUUID()), /bound to example\/repo/);
      const run = await client.createRun(config.agentId, body, randomUUID());
      assert.ok(run.run_id);
      console.log(`${input.harness}: unknown payer acknowledged, agent reused, wrong repo refused, bound repo accepted`);
    }
    const { triggers } = await client.request<{ triggers: { enabled: boolean }[] }>('GET', '/triggers');
    assert.equal(triggers.length, harnesses.length);
    assert.ok(triggers.every((trigger) => !trigger.enabled));
  } finally {
    globalThis.fetch = originalFetch;
    if (child.exitCode === null) child.kill('SIGTERM');
    await exited;
    rmSync(home, { recursive: true, force: true });
  }
}

check().catch((error) => { console.error(error); process.exitCode = 1; });
