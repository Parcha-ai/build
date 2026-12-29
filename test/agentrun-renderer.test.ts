// node -r ts-node/register/transpile-only --test test/agentrun-renderer.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatMessage, Session } from '../src/shared/types';
import type { AgentRunSnapshot } from '../src/shared/types/agentrun';
import { admitAgentRunDraft, agentRunInput, agentRunPlaceholder, composerGStack, showComposerAction } from '../src/renderer/utils/session-input';

test('unscoped GStack IPC stops when a composer switches to AgentRun', async (t) => {
  const gstack = {
    isInstalled: t.mock.fn(async () => true),
    getModes: t.mock.fn(async () => ['local skill']),
    install: t.mock.fn(async () => ({ success: true })),
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI: { gstack } } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  let mounted: Session | undefined = { id: 'local', worktreePath: '/local' } as Session;
  const native = composerGStack(mounted.id, () => mounted);
  assert.deepEqual(await native.getModes(), ['local skill']);
  const pending = native.isInstalled().then(installed => installed && native.getModes());
  mounted = { id: 'remote', agentrunConfig: { serverId: 's' } } as Session;
  assert.deepEqual(await pending, [], 'a late installation check must not read modes');
  const remote = composerGStack(mounted.id, () => mounted);
  assert.equal(await remote.isInstalled(), false);
  assert.deepEqual(await remote.getModes(), []);
  assert.equal((await remote.install()).success, false);
  mounted = { id: 'remote', machineId: 'agentrun:missing' } as Session;
  assert.deepEqual(await remote.getModes(), []);
  mounted = undefined;
  assert.deepEqual(await native.getModes(), []);
  assert.equal(gstack.isInstalled.mock.callCount(), 1);
  assert.equal(gstack.getModes.mock.callCount(), 1);
  assert.equal(gstack.install.mock.callCount(), 0);
});

test('AgentRun uses one timeline, admits steers immediately, and only stops explicitly', async (t) => {
  const watched: string[][] = [];
  const sent: unknown[][] = [];
  let rejectChange: ((error: Error) => void) | undefined;
  const stopped: string[] = [];
  const decisions: boolean[] = [];
  let autoTitles = 0;
  let intercepted = 0;
  const events = new Map<string, (value: unknown) => void>();
  const claude = new Proxy({
    async watchAgentRunChats(ids: string[]) {
      if (ids.length) assert.ok(events.has('onAgentRunSnapshot'), 'listen before requesting history');
      watched.push(ids);
    },
    async sendMessage(...args: unknown[]) {
      // Simulate main's non-mutating validation before any remote write.
      if (args[1] === 'sensitive' || String(args[1]).includes('[SECURE_KEY:')) throw new Error('AgentRun chats do not support secure variables or keys.');
      if (args[1] === 'invalid') throw new Error('Cannot add files to a follow-up.');
      sent.push(args);
      if (args[1] === 'Keep draft') return new Promise<void>((_, reject) => { rejectChange = reject; });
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
    sessions: { autoTitle: async () => { autoTitles++; } },
    secureKeys: {
      interceptAndReplace: async () => { intercepted++; throw new Error('Unexpected local key interception'); },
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
  const invalid = { id: 'invalid', machineId: 'agentrun:missing', status: 'running', worktreePath: '/local' } as Session;
  store.setState({
    activeSessionId: 'a',
    sessions: [a, b, invalid, { ...session('archived'), archivedAt: '2026-12-01' }, { id: 'local' } as Session],
  });
  assert.deepEqual(watched, [['a', 'b']]);
  store.setState({ activeSessionId: 'b' });
  state().setThinkingMode('a', 'medium');
  const files = [{ type: 'file', name: 'hello.txt', content: 'hello' }];
  assert.ok(agentRunInput(invalid).error);
  await assert.rejects(state().sendMessage(invalid.id, 'blocked', files, { throwOnAdmissionError: true }), /cannot identify/);
  assert.equal(showComposerAction('remote', true), true);
  assert.equal(showComposerAction('remote', false), false, 'an open phone menu must hide on a remote tab');
  assert.equal(showComposerAction('gstack', false), false);
  assert.equal(showComposerAction('inspect', false), false);
  await state().askBtw('a', 'side question');
  assert.match(state().agentRunStatus.a.localError ?? '', /btw/);
  assert.equal(state().btw.a, undefined);
  await state().startRemoteControl('a');
  state().setRemoteControl('a', 'https://example.invalid');
  state().stopRemoteControl('a');
  assert.match(state().agentRunStatus.a.localError ?? '', /Phone control/);
  assert.equal(state().remoteControl.a, undefined);
  for (const [text, reason] of [
    ['/btw hello', /btw/], ['/rc', /Phone control/], ['/remote-control start', /Phone control/],
    ['sensitive', /secure variables/], ['[SECURE_KEY:placeholder]', /secure variables/],
  ] as const) {
    const draft = { text: String(text), files: [...files] };
    const accepted = await admitAgentRunDraft(
      () => state().sendMessage('a', draft.text, draft.files, { throwOnAdmissionError: true }),
      () => { draft.text = ''; draft.files = []; },
    );
    assert.equal(accepted, false);
    assert.deepEqual(draft, { text, files });
    assert.match(state().agentRunStatus.a.localError ?? '', reason);
  }
  assert.equal(sent.length, 0);
  const command = '/remote-skill @example';
  await state().sendMessage('a', command, files);
  assert.deepEqual(sent[0].slice(0, 6), ['a', command, files, 'default', 'medium', 'remote']);
  assert.equal(autoTitles, 0, 'remote text never reaches local title generation');
  assert.equal(intercepted, 0, 'remote text never reaches the native key store');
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
  assert.deepEqual(sent.map((args) => args[1]), [command, 'steer', 'answer', 'next']);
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
  const choice = { model: 'provider/second', effort: 'high', revision: 'one', confirmed: true };
  const options = {
    direct: true, effortOnly: true, revision: 'one', currentModel: 'provider/first', currentEffort: 'medium',
    models: [{ id: choice.model, efforts: ['high'] }], completed: false,
  };
  publish({ ...initial, modelOptions: options });
  state().setAgentRunChoice('a', choice);
  await state().sendMessage('a', 'Automatic steer', undefined, { throwOnAdmissionError: true });
  assert.equal(sent[sent.length - 1][12], undefined, 'automation never consumes a user choice');
  assert.deepEqual(state().agentRunChoice.a, choice);
  publish({ ...snapshot, running: false, modelOptions: { ...options, completed: true, completedTurn: 'one.00' } });
  const selected = { ...choice, completedTurn: 'one.00' };
  assert.deepEqual(state().agentRunChoice.a, selected);
  const draft = { text: 'Keep draft', files: [...files] };
  const result = admitAgentRunDraft(
    () => state().sendMessage('a', draft.text, draft.files, { throwOnAdmissionError: true, useAgentRunChoice: true }),
    () => { draft.text = ''; draft.files = []; },
  );
  const request = sent[sent.length - 1];
  assert.deepEqual(request[12], selected);
  assert.deepEqual(request.slice(4, 6), [undefined, undefined]);
  assert.equal(draft.text, 'Keep draft');
  assert.ok(rejectChange);
  rejectChange(new Error('revision_payer'));
  assert.equal(await result, false);
  assert.deepEqual(draft, { text: 'Keep draft', files });
  assert.equal(state().agentRunChoice.a, undefined);
  assert.match(state().agentRunStatus.a.localError ?? '', /revision_payer/);
  assert.equal(state().sessions[0].agentrunConfig?.model, options.currentModel);
  state().setAgentRunChoice('a', selected);
  await state().sendMessage('a', 'Confirmed', undefined, { throwOnAdmissionError: true, useAgentRunChoice: true });
  assert.equal(state().agentRunChoice.a, undefined);
  publish({ ...snapshot, effort: undefined, modelOptions: { ...options, currentModel: choice.model, currentEffort: undefined } });
  assert.equal(state().sessions[0].agentrunConfig?.model, choice.model);
  assert.equal(state().sessions[0].agentrunConfig?.effort, undefined);
  const select = events.get('onAgentRunSelectChat');
  assert(select);
  const focus = t.mock.fn();
  assert(b.agentrunConfig);
  const withTools = { ...b, agentrunConfig: { ...b.agentrunConfig, clientTools: ['captain_status' as const] } };
  store.setState({ sessions: [withTools], setActiveSession: focus, activeSessionId: 'a' });
  select('missing');
  select('b');
  assert.deepEqual(focus.mock.calls.map(c => c.arguments), [['b']]);
  unsubscribe();
  assert.deepEqual(watched, [['a', 'b'], ['b'], []]);
  assert.deepEqual(stopped, ['a'], 'teardown only disconnects');
  assert.equal(events.size, 0);
});
