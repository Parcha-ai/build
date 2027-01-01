// node --test -r ts-node/register/transpile-only test/agentrun-picker.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InfiniteQueryObserver, QueryClient } from '@tanstack/react-query';
import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentRunHistoryPage, AgentRunHistoryQuery, Session } from '../src/shared/types';
import type { Machine } from '../src/shared/types/workspace';

const run = { runId: 'one', title: 'Example chat', status: 'working', agentId: 'agent', harness: 'codex' };
const calls: [string, AgentRunHistoryQuery][] = [];
const active: string[] = [];
const opened: string[][] = [];
const restored = {
  id: 'local-id', status: 'stopped', tabHidden: false, worktreeInstructions: 'never send this',
  agentrunConfig: { runId: run.runId, serverId: 'server', agentId: 'agent', harness: 'codex', serverUrl: 'https://example.invalid' },
} as Session;
const api = {
  dev: { setActiveSession: (id: string) => { active.push(id); } },
  agentrun: {
    async listRuns(id: string, query: AgentRunHistoryQuery): Promise<AgentRunHistoryPage> {
      calls.push([id, query]);
      if (id === 'offline') throw new Error('The server is offline. Check your connection.');
      if (id === 'signed-out') throw new Error('Sign in again in Connections.');
      if (query.status) return { runs: [], nextCursor: null };
      if (query.cursor) return {
        runs: [
          { ...run, status: 'completed', lastActivity: '2026-01-01T12:00:00Z' },
          { ...run, runId: 'two', title: '', harness: undefined, unavailableReason: 'No harness for this revision.' },
        ],
        nextCursor: null,
      };
      return { runs: [run], nextCursor: 'opaque cursor' };
    },
    async openRun(serverId: string, runId: string) {
      opened.push([serverId, runId]);
      if (serverId === 'offline') throw new Error('The server is offline.');
      return restored;
    },
  },
};

for (const [key, value] of Object.entries({
  window: { electronAPI: api, location: { hostname: 'app' } }, localStorage: { getItem: () => null },
})) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  test.after(() => {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  });
}

test('loads pages once, deduplicates overlapping runs, and resets the cursor for a status filter', async t => {
  const { runHistoryQuery, AgentRunRows } = await import('../src/renderer/components/projects/AgentRunPicker');
  const client = new QueryClient();
  t.after(() => client.clear());
  const observer = new InfiniteQueryObserver(client, runHistoryQuery('server', ''));
  await observer.refetch();
  assert.equal(observer.getCurrentResult().hasNextPage, true);
  const second = await observer.fetchNextPage();
  assert.equal(second.hasNextPage, false);
  assert.ok(second.data);
  const html = renderToStaticMarkup(createElement(AgentRunRows, { pages: second.data.pages, opening: null, onOpen: assert.fail }));
  assert.equal(html.match(/Example chat/g)?.length, 1);
  assert.match(html, /Completed/);
  assert.match(html, /agent · codex/);
  assert.match(html, /disabled=""[^>]*>.*>two<.*Harness unavailable.*Last activity unavailable.*No harness for this revision/);
  observer.setOptions(runHistoryQuery('server', 'input_required'));
  const filtered = await observer.refetch();
  assert.ok(filtered.data);
  assert.match(renderToStaticMarkup(createElement(AgentRunRows, { pages: filtered.data.pages, opening: null, onOpen: assert.fail })), /No chats found/);
  assert.deepEqual(calls, [
    ['server', { status: undefined, cursor: undefined }],
    ['server', { status: undefined, cursor: 'opaque cursor' }],
    ['server', { status: 'input_required', cursor: undefined }],
  ]);
  assert.equal(opened.length, 0);
});

test('the picker shows loading and actionable signed-out and offline errors without creating a chat', async t => {
  const { default: AgentRunPicker, runHistoryQuery } = await import('../src/renderer/components/projects/AgentRunPicker');
  const { QueryClientProvider } = await import('@tanstack/react-query');
  const ui = await import('../src/renderer/components/projects/workspace-ui');
  t.mock.method(ui, 'DialogShell', ({ children, footer }: Parameters<typeof ui.DialogShell>[0]) =>
    createElement(Fragment, null, children, footer));
  // Render the settled error from prefetch without starting a new request on mount.
  const client = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
  t.after(() => client.clear());
  const render = (serverId: string) => renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(AgentRunPicker, { machine: { serverId, displayName: 'Example' } as Machine })));
  assert.match(render('server'), /Loading chats/);
  for (const [id, reason] of [['offline', /server is offline/], ['signed-out', /Sign in again/]] as const) {
    await client.prefetchInfiniteQuery(runHistoryQuery(id, ''));
    const html = render(id);
    assert.match(html, reason);
    assert.match(html, /Open Connections/);
    assert.doesNotMatch(html, /Example chat/);
  }
  assert.equal(opened.length, 0);
});

test('opens a selected run and restores a hidden archived tab without starting or sending', async () => {
  const { useSessionStore: store } = await import('../src/renderer/stores/session.store');
  const open = store.getState().openAgentRunChat;
  await open('server', 'one');
  assert.equal(store.getState().activeSessionId, restored.id);
  store.setState({ sessions: [{ ...restored, tabHidden: true, archivedAt: '2026-01-01' }], activeSessionId: null });
  await open('server', 'one');
  await open('server', 'one');
  assert.deepEqual(store.getState().sessions, [restored]);
  assert.deepEqual(active, [restored.id, restored.id, restored.id]);
  assert.deepEqual(opened, Array(3).fill(['server', 'one']));
  await assert.rejects(open('offline', 'one'), /offline/);
  await assert.rejects(open('other', 'one'), /different chat/);
  assert.deepEqual(store.getState().sessions, [restored]);
  assert.equal(active.length, 3);
});

test('lost access removes every cached status and successful refresh restores only fresh rows', async t => {
  const { default: AgentRunPicker, runHistoryQuery, withHistoryAccess } =
    await import('../src/renderer/components/projects/AgentRunPicker');
  const { QueryClientProvider } = await import('@tanstack/react-query');
  const ui = await import('../src/renderer/components/projects/workspace-ui');
  t.mock.method(ui, 'DialogShell', ({ children, footer }: Parameters<typeof ui.DialogShell>[0]) =>
    createElement(Fragment, null, children, footer));
  const client = new QueryClient({ defaultOptions: { queries: { retryOnMount: false, refetchOnMount: false } } });
  t.after(() => client.clear());
  const serverId = 'server';
  const render = () => renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(AgentRunPicker, { machine: { serverId, displayName: 'Example' } as Machine })));
  let failure = '';
  let title = 'Private chat';
  t.mock.method(api.agentrun, 'listRuns', async () => {
    if (failure) throw new Error(failure);
    return { runs: [{ ...run, title }], nextCursor: 'next' };
  });
  const observer = new InfiniteQueryObserver(client, runHistoryQuery(serverId, ''));
  const otherStatus = runHistoryQuery(serverId, 'working');
  await client.prefetchInfiniteQuery(otherStatus);
  await observer.refetch();
  assert.match(render(), /Private chat/);
  failure = 'Sign in with the owner password in Settings → Connections.';
  await observer.fetchNextPage();
  assert.doesNotMatch(render(), /Private chat|Load more chats/);
  assert.deepEqual(client.getQueryData(otherStatus.queryKey)?.pages, []);

  failure = '';
  title = 'Fresh chat';
  await observer.refetch();
  assert.match(render(), /Fresh chat/);
  failure = 'AgentRun refused access. Check the owner sign-in in Settings → Connections.';
  await observer.refetch();
  assert.doesNotMatch(render(), /Fresh chat|Load more chats/);
  failure = '';
  await observer.refetch();
  assert.match(render(), /Fresh chat/);
  await assert.rejects(withHistoryAccess(client, serverId, async () => {
    throw new Error('The AgentRun sign-in changed. Refresh the list.');
  }), /sign-in changed/);
  assert.doesNotMatch(render(), /Fresh chat|Load more chats/);
  title = 'Restored chat';
  await observer.refetch();
  assert.match(render(), /Restored chat/);
});

test('Remote Session shows only configured AgentRun machines and closes before opening the picker', async () => {
  const { AgentRunMachineChoice } = await import('../src/renderer/components/projects/AgentRunPicker');
  const { useWorkspaceStore } = await import('../src/renderer/stores/workspace.store');
  const ssh = { id: 'ssh', kind: 'ssh', displayName: 'SSH profile' } as Machine;
  const incomplete = { id: 'missing', kind: 'agentrun', displayName: 'Unconfigured' } as Machine;
  const machine = { id: 'configured', kind: 'agentrun', serverId: 'server', displayName: 'Example server' } as Machine;
  const events: string[] = [];
  const onClose = () => {
    assert.equal(useWorkspaceStore.getState().agentRunChat, null);
    events.push('closed');
  };
  assert.equal(AgentRunMachineChoice({ machines: [ssh, incomplete], onClose, disabled: false }), null);
  const choice = AgentRunMachineChoice({ machines: [ssh, incomplete, machine], onClose, disabled: false });
  assert.ok(choice);
  const html = renderToStaticMarkup(choice);
  assert.match(html, /Find existing AgentRun chats.*Example server/);
  assert.doesNotMatch(html, /SSH profile|Unconfigured/);
  choice.props.onChange({ target: { value: machine.id } });
  assert.deepEqual(events, ['closed']);
  assert.deepEqual(useWorkspaceStore.getState().agentRunChat, { machine, existing: true });
  useWorkspaceStore.getState().setAgentRunChat(null);
});
