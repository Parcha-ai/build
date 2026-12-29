// node --test -r ts-node/register/transpile-only test/agentrun-working.test.ts
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createContext, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AgentRunClient, type AgentRunTimelinePage } from '../src/main/services/agentrun/agentrun-client';
import { RunSession } from '../src/main/services/agentrun/run-session';
import { RunStorage } from '../src/main/services/agentrun/run-storage';
import type { AgentRunSnapshot, ChatMessage } from '../src/shared/types';

test('AgentRun shows progress on an empty timeline and through 31 quiet reads until the final answer', async t => {
  const recording: AgentRunTimelinePage[] = JSON.parse(readFileSync(
    join(__dirname, 'fixtures/agentrun/stream-final-only.json'), 'utf8'));
  const [queued, user, quiet, answer, done] = recording;
  assert.equal(quiet.rows.length, 0);
  assert(answer.rows.some(row => row.kind === 'final_answer'));
  // The recording keeps changes only. Reproduce the intervening unchanged reads.
  const pages = [queued, user, quiet, ...Array(31).fill({ ...quiet, unchanged: true }), answer, done];
  const client = new AgentRunClient('https://example.invalid');
  client.capabilities = async () => ({ contract: 'test', backend: 'test', harnesses: [], boxes: [] });
  let reads = 0;
  client.timeline = async () => ({ ...pages[reads++], poll_after_ms: 0 });
  const config = { serverId: 'server', agentId: 'agent', harness: 'test', serverUrl: client.baseUrl, runId: queued.run_id };
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-progress-'));
  const snapshots: AgentRunSnapshot[] = [];
  const chat = new RunSession('chat', config, client, new RunStorage(dir, 'chat'), {
    snapshot: snapshot => { if (reads) snapshots.push(snapshot); },
    signedOut: () => assert.fail('Unexpected sign-out'),
  });
  t.after(() => {
    chat.close();
    rmSync(dir, { recursive: true, force: true });
  });
  chat.open();
  const deadline = Date.now() + 5000;
  while (snapshots.length < pages.length && Date.now() < deadline) await sleep(5);
  assert.equal(snapshots.length, pages.length);

  // Render the real list. Replace unrelated desktop dependencies and individual bubbles.
  const state = { sessions: [{ id: 'chat', agentrunConfig: config }], htmlRenderMode: {}, pendingPermission: {} };
  const mocks = new Map<string, unknown>([
    ['../../stores/session.store', { useSessionStore: (select: (s: typeof state) => unknown) => select(state) }],
    ['./MessageBubble', ({ message }: { message: ChatMessage }) => message.role],
    ['./ToolCallCard', { ToolSessionContext: createContext('') }], ['./ChatMarkdownLink', {}], ['./HtmlArtifactLink', {}],
  ]);
  for (const [name, exports] of mocks) {
    const file = require.resolve('../src/renderer/components/chat/' + name);
    const previous = require.cache[file];
    require.cache[file] = Object.assign(new Module(file), { exports, loaded: true });
    t.after(() => {
      if (previous) require.cache[file] = previous;
      else delete require.cache[file];
    });
  }
  const { default: MessageList } = await import('../src/renderer/components/chat/MessageList');
  for (const [index, snapshot] of snapshots.entries()) {
    const html = renderToStaticMarkup(createElement(MessageList, {
      sessionId: 'chat', messages: snapshot.messages, isStreaming: snapshot.running, streamEvents: [], streamContent: '',
    }));
    assert.doesNotMatch(html, /Ready to Build/);
    if (index < pages.length - 2) {
      assert.match(html, /role="status".*AgentRun is working/);
      assert.doesNotMatch(html, /assistant/);
    }
    if (index === pages.length - 1) {
      assert.doesNotMatch(html, /AgentRun is working/);
      assert.deepEqual(snapshot.messages.map(m => m.role), ['user', 'assistant']);
    }
  }
});
