// node -r ts-node/register/transpile-only --test test/agentrun-renderer.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatMessage, Session } from '../src/shared/types';
import type { AgentRunSnapshot } from '../src/shared/types/agentrun';
import { agentRunPlaceholder } from '../src/renderer/utils/session-input';

test('AgentRun uses one timeline, admits steers immediately, and only stops explicitly', async (t) => {
  const watched: string[][] = [];
  const sent: unknown[][] = [];
  const stopped: string[] = [];
  const decisions: boolean[] = [];
  const events = new Map<string, (value: unknown) => void>();
  const claude = new Proxy({
    async watchAgentRunChats(ids: string[]) {
      if (ids.length) assert.ok(events.has('onAgentRunSnapshot'), 'listen before requesting history');
      watched.push(ids);
    },
    async sendMessage(...args: unknown[]) {
      if (args[1] === 'invalid') throw new Error('Cannot add files to a follow-up.');
      sent.push(args);
    },
    async stopAgentRun(id: string) { stopped.push(id); },
    async respondToPermission(request: { approved: boolean }) { decisions.push(request.approved); },
    async getAutoResumeState() {
      return { sessionId: 'a', wasStreaming: true, permissionMode: 'bypassPermissions' };
    },
    async clearAutoResumeState() { /* no-op */ },
  }, {
    get(target, name: string) {
      if (name.startsWith('on')) {
        return (handler: (value: unknown) => void) => {
          events.set(name, handler);
          return () => events.delete(name);
        };
      }
      if (!(name in target)) throw new Error(`Unexpected local harness call: ${name}`);
      return Reflect.get(target, name);
    },
  });
  const api = {
    claude,
    ssh: { onConnectionLost: () => () => undefined },
    sessions: { autoTitle: async () => undefined },
    secureKeys: {
      interceptAndReplace: async (_id: string, text: string) => ({ modifiedText: text.replace('sensitive', 'secured') }),
    },
  };
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI: api, location: { hostname: 'app' } } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } });
  t.after(() => {
    for (const [name, descriptor] of [['window', originalWindow], ['localStorage', originalStorage]] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  const { useSessionStore: store } = await import('../src/renderer/stores/session.store');
  const state = store.getState;
  const session = (id: string): Session => ({
    id, status: 'running', agentrunConfig: { serverId: 's', serverUrl: 'https://example.invalid', harness: 'codex', model: 'remote', agentId: 'test' },
  } as Session);
  const unsubscribe = state().subscribeToClaude();
  const a = session('a');
  const b = session('b');
  store.setState({
    activeSessionId: 'a',
    sessions: [a, b, { ...session('archived'), archivedAt: '2026-12-01' }, { id: 'local' } as Session],
  });
  assert.deepEqual(watched, [['a', 'b']]);
  store.setState({ activeSessionId: 'b' });
  state().setThinkingMode('a', 'medium');
  const files = [{ type: 'file', name: 'hello.txt', content: 'hello' }];
  await state().sendMessage('a', 'sensitive', files);
  assert.deepEqual(sent[0].slice(0, 6), ['a', 'secured', files, 'default', 'medium', 'remote']);
  assert.ok(sent[0][10]);
  assert.equal(state().messages.a, undefined, 'no optimistic duplicate');

  const live: ChatMessage = { id: 'agentrun:r:live', role: 'assistant', timestamp: new Date(0), content: 'partial' };
  const initial: AgentRunSnapshot = { sessionId: 'a', running: true, messages: [live], runId: 'r', effort: 'medium' };
  const publish = events.get('onAgentRunSnapshot');
  const streamEnd = events.get('onStreamEnd');
  assert.ok(publish && streamEnd);
  publish(initial);
  assert.equal(agentRunPlaceholder(true), 'Message AgentRun…', 'do not advertise an unknown capability');
  publish({ ...initial, canSteer: false, messageFiles: false });
  assert.match(agentRunPlaceholder(true, state().agentRunStatus.a.canSteer), /next turn/);
  assert.equal(state().agentRunStatus.a.messageFiles, false);
  publish({ ...initial, canSteer: true, messageFiles: true });
  assert.match(agentRunPlaceholder(true, state().agentRunStatus.a.canSteer), /current turn/);
  assert.equal(state().agentRunStatus.a.messageFiles, true);
  await state().loadMessages('a');
  await state().saveAutoResumeState('a');
  await state().checkAndAutoResume();
  assert.equal(sent.length, 1, 'no synthetic continuation');
  assert.equal(state().isStreaming.a, true);
  await state().sendMessage('a', 'steer', files, { forceQueue: true });
  assert.deepEqual(sent[1][2], files, 'the server supports follow-up files');
  await state().interruptAndSend('a', 'answer');
  await state().fastStack('a', 'next');
  assert.deepEqual(sent.map((args) => args[1]), ['secured', 'steer', 'answer', 'next']);
  assert.equal(new Set(sent.map((args) => args[10])).size, sent.length);
  assert.equal(state().messageQueue.a, undefined);
  assert.deepEqual(state().messages.a, [live]);
  state().setSelectedModel('a', 'another');
  assert.match(state().agentRunStatus.a.localError ?? '', /new AgentRun chat/);
  state().setThinkingMode('a', 'max');
  assert.match(state().agentRunStatus.a.localError ?? '', /effort/);
  assert.deepEqual(stopped, []);

  const final = { ...live, id: 'agentrun:r:done', content: 'complete' };
  const snapshot = { ...initial, messages: [final], notice: 'Steered', messageFiles: false };
  publish(snapshot);
  publish(snapshot);
  await streamEnd({ sessionId: 'a', message: live });
  assert.deepEqual(state().messages.a, [final], 'repeated snapshots replace dropped rows and ignore local recovery');
  assert.equal(state().agentRunStatus.a.notice, 'Steered');
  await assert.rejects(state().sendMessage('a', 'invalid', files, { throwOnAdmissionError: true }), /Cannot add files/);
  publish(snapshot);
  assert.match(state().agentRunStatus.a.localError ?? '', /Cannot add files/, 'a repeated page must preserve the rejection');
  const permission = { requestId: 'agentrun:r:123', sessionId: 'a', toolName: 'test', toolInput: {} };
  publish({ ...snapshot, permission });
  await assert.rejects(state().sendMessage('a', 'wait', undefined, { throwOnAdmissionError: true }), /Approve or deny/);
  assert.equal(sent.length, 4, 'typing must not answer a tool approval');
  const approving = state().approvePermission('a');
  const next = { ...permission, requestId: 'agentrun:r:456' };
  publish({ ...snapshot, permission: next });
  await approving;
  assert.deepEqual(state().pendingPermission.a, next, 'a late acknowledgement must not clear the next approval');
  await state().denyPermission('a');
  assert.deepEqual(decisions, [true, false]);
  publish(snapshot);
  assert.equal(state().pendingPermission.a, null);
  await state().sendMessage('a', 'approved elsewhere');
  assert.equal(state().agentRunStatus.a.localError, undefined);
  assert.equal(state().isStreaming.a, true, 'a rejected message cannot stop a live turn');
  state().cancelStream('a');
  assert.deepEqual(stopped, ['a']);
  assert.deepEqual(state().messages.a, [final]);
  publish({ ...snapshot, running: false, error: 'Run failed', failedText: 'draft' });
  assert.equal(state().agentRunStatus.a.failedText, 'draft');
  assert.equal(state().isStreaming.a, false);
  assert.deepEqual(watched, [['a', 'b']], 'snapshots and switching tabs do not restart followers');
  store.setState({ sessions: [b] });
  unsubscribe();
  assert.deepEqual(watched, [['a', 'b'], ['b'], []]);
  assert.deepEqual(stopped, ['a'], 'teardown only disconnects');
  assert.equal(events.size, 0);
});
