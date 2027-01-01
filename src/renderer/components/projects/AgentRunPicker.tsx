import React, { useRef, useState } from 'react';
import { infiniteQueryOptions, useInfiniteQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { Loader2, RefreshCw } from 'lucide-react';
import { AGENTRUN_RUN_STATUSES, type AgentRunHistoryPage } from '../../../shared/types';
import type { Machine } from '../../../shared/types/workspace';
import { useSessionStore } from '../../stores/session.store';
import { useUIStore } from '../../stores/ui.store';
import { focusComposer, useWorkspaceStore } from '../../stores/workspace.store';
import { btnGhost, DialogShell, inputClass } from './workspace-ui';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
  .replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

const statusLabel = (status: string) => status.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());

/** The Remote Session dialog also serves people with no SSH profiles. */
export function AgentRunMachineChoice({ machines, onClose, disabled }: {
  machines?: Machine[];
  onClose: () => void;
  disabled: boolean;
}) {
  const servers = machines?.filter(machine => machine.kind === 'agentrun' && machine.serverId);
  if (!servers?.length) return null;
  return (
    <select aria-label="Find existing AgentRun chats" className={`${inputClass} mb-4`} value="" disabled={disabled}
      onChange={event => {
        const machine = servers.find(server => server.id === event.target.value);
        if (!machine) return;
        onClose();
        useWorkspaceStore.getState().setAgentRunChat({ machine, existing: true });
      }}>
      <option value="" disabled>Find existing AgentRun chats…</option>
      {servers.map(machine => <option key={machine.id} value={machine.id}>{machine.displayName}</option>)}
    </select>
  );
}

// React Query keeps successful pages on a later error. Erase all filters for
// this server if the owner changes, including when opening a row fails.
export async function withHistoryAccess<T>(client: QueryClient, serverId: string, read: () => Promise<T>) {
  try {
    return await read();
  } catch (error) {
    if (/sign[ -]?in|signed[ -]?out|refused access|access denied|\b(?:401|403)\b/i.test(message(error))) {
      client.setQueriesData({ queryKey: ['agentrun-history', serverId] }, { pages: [], pageParams: [] });
    }
    throw error;
  }
}

export function runHistoryQuery(serverId: string, status: string) {
  return infiniteQueryOptions({
    queryKey: ['agentrun-history', serverId, status],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ client, pageParam }): Promise<AgentRunHistoryPage> => withHistoryAccess(client, serverId, () =>
      window.electronAPI.agentrun.listRuns(serverId, { status: status || undefined, cursor: pageParam })),
    getNextPageParam: (page, _pages, _cursor, used) =>
      page.nextCursor && !used.includes(page.nextCursor) ? page.nextCursor : undefined,
    // Recheck access on open. Even when the browser is offline, let main
    // reach a local server or return an actionable connection error.
    gcTime: 0,
    staleTime: 0,
    networkMode: 'always',
    refetchOnWindowFocus: false,
    retry: false,
  });
}

function lastActivity(value?: string) {
  const date = value && new Date(value);
  return date && Number.isFinite(date.getTime())
    ? date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : 'Last activity unavailable';
}

export function AgentRunRows({ pages, opening, onOpen }: {
  pages: AgentRunHistoryPage[];
  opening: string | null;
  onOpen: (runId: string) => void;
}) {
  // Runs can move between pages while the server is working.
  const runs = new Map(pages.flatMap(page => page.runs.map(run => [run.runId, run] as const)));
  if (!runs.size) return <p role="status" className="py-5 text-center text-[13px] text-fg-4">No chats found.</p>;
  return (
    <div className="max-h-[360px] overflow-y-auto divide-y divide-line">
      {Array.from(runs.values(), run => (
        <button key={run.runId} type="button" disabled={!!opening || !!run.unavailableReason}
          onClick={() => onOpen(run.runId)}
          className="w-full rounded-md p-2.5 text-left text-[12px] text-fg-3 enabled:hover:bg-claude-surface-hover disabled:cursor-not-allowed">
          <span className="flex items-center gap-2">
            <span className="flex-1 truncate text-[13px] font-medium text-fg">{run.title.trim() || run.runId}</span>
            {opening === run.runId && <Loader2 size={13} className="animate-spin" aria-label="Opening chat" />}
            <span>{statusLabel(run.status)}</span>
          </span>
          <span className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
            <span className="truncate">{run.agentName || run.agentId} · {run.harness || 'Harness unavailable'}</span>
            <span className="text-fg-4">{lastActivity(run.lastActivity)}</span>
          </span>
          {run.unavailableReason && <span className="mt-1 block break-words text-amber">{run.unavailableReason}</span>}
        </button>
      ))}
    </div>
  );
}

export default function AgentRunPicker({ machine }: { machine: Machine }) {
  const client = useQueryClient();
  const [status, setStatus] = useState('');
  const [opening, setOpening] = useState<string | null>(null);
  const locked = useRef(false);
  const [openError, setOpenError] = useState('');
  const serverId = machine.serverId || '';
  const history = useInfiniteQuery(runHistoryQuery(serverId, status));
  const problem = openError || (history.error && message(history.error));
  const close = () => { if (!locked.current) useWorkspaceStore.getState().setAgentRunChat(null); };

  const open = async (runId: string) => {
    if (locked.current) return;
    locked.current = true;
    setOpening(runId);
    setOpenError('');
    try {
      const id = await withHistoryAccess(client, serverId, () =>
        useSessionStore.getState().openAgentRunChat(serverId, runId));
      if (useSessionStore.getState().activeSessionId === id) {
        const ui = useUIStore.getState();
        if (ui.isCommandCenterActive) ui.toggleCommandCenter();
        if (ui.isFactoryActive) ui.toggleFactory();
        if (ui.isTasksViewActive) ui.toggleTasksView();
        if (ui.isAgentViewActive) ui.toggleAgentView();
        focusComposer(id);
      }
      useWorkspaceStore.getState().setAgentRunChat(null);
    } catch (error) {
      setOpenError(message(error));
      setOpening(null);
    } finally {
      locked.current = false;
    }
  };

  return (
    <DialogShell title="Open existing chat" subtitle={`${machine.displayName} · All projects on this server`}
      onClose={close} footer={<>
        {problem && <button className={btnGhost} onClick={() => {
          close();
          useWorkspaceStore.getState().editConnection(null);
        }}>Open Connections</button>}
        <button className={btnGhost} disabled={!!opening} onClick={close}>Cancel</button>
      </>}>
      <div className="mb-2 flex gap-2">
        <select aria-label="Filter chats by status" autoFocus className={inputClass} disabled={!!opening}
          value={status} onChange={event => { setStatus(event.target.value); setOpenError(''); }}>
          <option value="">All statuses</option>
          {AGENTRUN_RUN_STATUSES.map(value => <option key={value} value={value}>{statusLabel(value)}</option>)}
        </select>
        <button className={btnGhost} aria-label="Refresh chats" disabled={history.isFetching || !!opening}
          onClick={() => { setOpenError(''); void history.refetch(); }}><RefreshCw size={14} /></button>
      </div>
      {history.isFetching && <p role="status" className="flex items-center gap-2 py-2 text-[13px] text-fg-3">
        <Loader2 size={13} className="animate-spin" /> Loading chats…
      </p>}
      {!!history.data?.pages.length && <AgentRunRows pages={history.data.pages} opening={opening} onOpen={open} />}
      {problem && <p role="alert" className="my-2 break-words text-[12px] text-diff-del-text">{problem}</p>}
      {history.hasNextPage && <button className={`${btnGhost} mt-1 w-full`} disabled={history.isFetching || !!opening}
        onClick={() => { setOpenError(''); void history.fetchNextPage({ cancelRefetch: false }); }}>
        {history.isFetchNextPageError ? 'Retry loading more' : 'Load more chats'}
      </button>}
    </DialogShell>
  );
}
