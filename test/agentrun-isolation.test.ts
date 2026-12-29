// node --test -r ts-node/register test/agentrun-isolation.test.ts
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { IPC_CHANNELS as channels } from '../src/shared/constants/channels';
import { secureKeysService } from '../src/main/services/secure-keys.service';
import { RunStorage } from '../src/main/services/agentrun/run-storage';

test('AgentRun isolation at the IPC and Claude service entry points', async t => {
  const root = mkdtempSync(join(tmpdir(), 'chat-isolation-'));
  const app = Object.assign(new EventEmitter(), { getPath: () => root });
  const config = { serverId: 'server', agentId: 'agent', harness: 'codex', runId: 'run' };
  const records = new Map<string, unknown>([
    ['sessions.chat', { id: 'chat', agentrunConfig: config }],
    ['discoveredSessions.old', { id: 'old', agentrunConfig: config }],
    ['sessions.broken', { id: 'broken', machineId: 'agentrun:missing' }],
    ['sessions.mixed', { id: 'mixed', agentrunConfig: config, containerId: 'other' }],
    ['sessions.local', { id: 'local', repoPath: '/example' }],
  ]);
  const nativeCalls: string[] = [];
  const forbidden = (name: string) => () => {
    nativeCalls.push(name);
    throw new Error('Unexpected native action: ' + name);
  };
  type Handler = (event: object, ...args: unknown[]) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  const invoke = (channel: string, ...args: unknown[]) => {
    const handler = handlers.get(channel);
    assert(handler, channel);
    return handler({}, ...args);
  };
  const ipc = new EventEmitter();
  Object.assign(ipc, { handle: (name: string, fn: Handler) => handlers.set(name, fn) });
  const ipcFile = require.resolve('../src/main/ipc/claude.ipc');
  const serviceFile = require.resolve('../src/main/services/claude.service');
  const registryFile = require.resolve('../src/main/services/agentrun/agentrun.service');
  let clients = 0;
  const mocks = new Map<string, unknown>([
    ['electron', { app, powerMonitor: new EventEmitter() }],
    ['electron-store', class {}],
    ['cached-store', { CachedStore: class { get(key: string) { return records.get(key); } } }],
    ['session-message-cache-store', { SessionMessageCacheStore: class {} }],
    ['store-names', { getSessionStoreName: () => 'test' }],
    ['agentrun-servers.service', { agentRunServersService: {
      credential: () => true,
      client: () => {
        clients++;
        // Freeze before any HTTP. We inspect the actual journal and the submitted text.
        return { capabilities: () => new Promise(() => undefined) };
      },
    } }],
    ['session-activity.service', { noteSessionActivity: () => undefined }],
    ['index', { getMainWindow: forbidden('native window') }],
    ['captain.service', { captainService: { configureRuntime: () => undefined } }],
    ['captain-watch.service', { captainWatch: { startPatrol: () => undefined } }],
    ['message-queue.service', { messageQueueService: new EventEmitter() }],
    ['queue-controller.service', { queueController: new EventEmitter() }],
    ['slash-workflow.service', { slashWorkflowService: { resolveInvocation: forbidden('workflow') } }],
    ['codex-threads.service', { ensureImportedCodexTranscript: forbidden('Codex history') }],
    ['cascade.service', { cascadeService: { prepareRuntime: forbidden('Cascade') } }],
    ['parable.service', { parableService: { prepareRuntime: forbidden('Parable') } }],
    ['child_process', { spawn: forbidden('child process') }],
  ]);
  // Load the actual handlers and services. Do not initialise the app or native integrations.
  const loader = Module as typeof Module & { _load(name: string, parent: NodeModule, main: boolean): unknown };
  const original = loader._load;
  loader._load = (name, parent, main) => {
    if ([ipcFile, serviceFile, registryFile].includes(parent?.filename)) {
      const leaf = name.split('/').pop() ?? name;
      if (mocks.has(leaf)) return mocks.get(leaf);
      if (name === '@anthropic-ai/claude-agent-sdk' ||
          (name.endsWith('.service') && !['agentrun.service', 'claude.service', 'secure-keys.service'].includes(leaf))
          || name === './session.ipc') return {};
    }
    return original(name, parent, main);
  };
  t.after(() => {
    app.emit('will-quit');
    rmSync(root, { recursive: true, force: true });
  });
  const { registerClaudeHandlers, claudeService } = await import('../src/main/ipc/claude.ipc')
    .finally(() => { loader._load = original; });
  registerClaudeHandlers(ipc as Parameters<typeof registerClaudeHandlers>[0]);
  Object.assign(claudeService, {
    getApiKey: forbidden('local credentials'),
    prepareSecureEnvContext: forbidden('shell file'),
    loadBuildTranscriptForSession: forbidden('Build transcript'),
    getActiveQuery: forbidden('native query'),
    activeQueryObjects: { get: forbidden('live Claude query') },
  });
  const send = (text: string) => invoke(channels.CLAUDE_SEND_MESSAGE, 'chat', text);
  const direct = (text: string) => claudeService.streamMessage(
    'chat', text, undefined, undefined, undefined, undefined, undefined, undefined, false, true,
  ).next();

  await t.test('secure variables and references never enter the journal or leave the machine', async () => {
    const error = /do not support secure variables/i;
    await assert.rejects(send('EXAMPLE_TOKEN=synthetic-value\nEXAMPLE_TOKEN=synthetic-value'), error);
    await assert.rejects(send('[SECURE_KEY:placeholder]'), error);
    assert.deepEqual(secureKeysService.getSessionKeys('chat'), []);
    secureKeysService.storeKey('chat', 'test-only', 'env', 'EXAMPLE_TOKEN');
    try {
      await assert.rejects(direct('ordinary text'), error);
      await assert.rejects(send('ordinary text'), error);
    } finally {
      secureKeysService.clearSessionKeys('chat');
    }
    assert.deepEqual(readdirSync(root), []);
    assert.equal(clients, 0);
  });

  await t.test('direct and IPC side questions, phone control and native rewind are refused', async () => {
    for (const id of ['chat', 'old']) {
      for (const channel of [channels.CLAUDE_BTW_ASK, channels.CLAUDE_RC_START, channels.CLAUDE_RC_STOP,
        channels.CLAUDE_REWIND_PREVIEW, channels.CLAUDE_REWIND_EXECUTE]) {
        await assert.rejects(invoke(channel, id, 'question'), /not supported in AgentRun/);
      }
      assert.equal(await invoke(channels.CLAUDE_INJECT_MESSAGE, id, 'hello'), false);
      assert.equal(await claudeService.injectMessage(id, 'hello'), false);
      await assert.rejects(claudeService.startRemoteControl(id), /Phone control/);
      await assert.rejects(claudeService.askBtw(id, 'question'), /btw/);
    }
    for (const text of ['/btw question', ' /rc', '/remote-control']) {
      await assert.rejects(send(text), /not supported in AgentRun/);
    }
    assert.equal(clients, 0);
  });

  await t.test('ambiguous records fail closed and native records keep their original path', async () => {
    for (const id of ['broken', 'mixed']) {
      await assert.rejects(invoke(channels.CLAUDE_SEND_MESSAGE, id, 'hello'), /cannot identify/);
      await assert.rejects(invoke(channels.CLAUDE_GET_MESSAGES, id), /cannot identify/);
    }
    await assert.rejects(invoke(channels.CLAUDE_BTW_ASK, 'local', 'hello'), /Unexpected native action/);
    assert.deepEqual(nativeCalls.splice(0), ['native window']);
  });

  const storage = new RunStorage(join(root, 'agentrun-chats'), 'chat');
  await t.test('empty or populated history reads only the run timeline', async () => {
    assert.deepEqual(await invoke(channels.CLAUDE_GET_MESSAGES, 'chat'), []);
    assert.equal(await invoke(channels.CLAUDE_HAS_BUILD_TRANSCRIPT, 'chat'), false);
    assert.deepEqual(await claudeService.getCanonicalMessages('chat'), []);
    assert.deepEqual(await claudeService.getMessages('old'), []);
    await storage.saveTimeline({
      runId: 'run', cursor: 4, final: true, status: 'completed', state: 'idle',
      rows: [{ id: 'row', seq: 1, kind: 'text_block', text: 'synthetic' }],
    }, new AbortController().signal);
    const messages = await claudeService.getMessages('chat');
    assert.equal(messages[0]?.id, 'agentrun:run:row');
    assert.equal(claudeService.hasBuildTranscriptForSession('chat'), true);
    assert.deepEqual(await invoke(channels.CLAUDE_GET_MESSAGES, 'chat'), messages);
    assert.deepEqual(await claudeService.getCanonicalMessages('chat'), messages);
  });

  await t.test('IPC and direct sends share one owner and bypass local workflow and runtime preparation', async () => {
    await send('/example raw arguments');
    assert.equal((await direct('follow up')).done, true);
    assert.equal(clients, 1);
    assert.deepEqual(storage.readJournal()?.pending.map(item => item.text), ['/example raw arguments', 'follow up']);
    assert.deepEqual(nativeCalls, []);
  });
});
