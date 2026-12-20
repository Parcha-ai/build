import React, { useCallback, useEffect, useMemo } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import type { Session } from '../../../shared/types';
import { useSessionStore } from '../../stores/session.store';
import { useUIStore } from '../../stores/ui.store';
import { useFactoryStore } from '../../stores/factory.store';
import {
  FACTORY_COLUMNS,
  deriveFactoryColumn,
  isFactorySessionActive,
  type FactoryColumnDef,
  type FactoryColumnId,
} from '../../utils/factory-columns';
import FactoryCard from './FactoryCard';
import { captainCrew, captainThreadsBySession, isCaptainSession } from '../../../shared/utils/captain';
import { dedupeSessionsByConversation } from '../../../shared/utils/factory-columns';
import { isSessionArchived } from '../../../shared/utils/session-archive';
import { useCaptainStore } from '../../stores/captain.store';
import { mapSessionsToProjects, useWorkspaceStore } from '../../stores/workspace.store';

/** PR lookups are capped to the most recently touched sessions on the board. */
const MAX_PR_LOOKUPS = 150;
const PR_POLL_MS = 60_000;

const TONE_DOT: Record<FactoryColumnDef['tone'], string> = {
  amber: 'bg-amber',
  accent: 'bg-accent',
  muted: 'bg-fg-5',
  danger: 'bg-diff-del',
  success: 'bg-diff-add',
  merged: 'bg-fg-2',
};

interface BoardEntry {
  session: Session;
  column: FactoryColumnId;
  isStreaming: boolean;
  needsYou: boolean;
  needsYouLabel: string | null;
  sortKey: number;
}

function updatedMs(session: Session): number {
  return new Date(session.lastActivityAt || session.updatedAt).getTime() || 0;
}

interface FactoryBoardProps {
  /** Project view: show only this project's chats. */
  projectId?: string;
  /** A mission Captain's view: show only the agents that Captain started (needs projectId). */
  captainId?: string;
  /** Project view: open a card's PR link inside the app instead of the system browser. */
  onOpenLink?: (url: string) => void;
  /** Open a card's agent here instead of switching the whole window to it (the Captain screen's tabs). */
  onOpenSession?: (sessionId: string) => void;
}

export default function FactoryBoard({ projectId, captainId, onOpenLink, onOpenSession }: FactoryBoardProps = {}) {
  const sessions = useSessionStore((s) => s.sessions);
  const workspaceSnapshot = useWorkspaceStore((s) => s.snapshot);
  const captainLog = useCaptainStore(useCallback((s) => (projectId ? s.logs[projectId] : undefined), [projectId]));
  const captainThreads = useMemo(() => {
    if (!captainLog) return null;
    // A mission Captain's board only shows that Captain's own messages on the cards.
    const log = captainId ? captainLog.filter((e) => e.fromSessionId === captainId || e.toSessionId === captainId) : captainLog;
    return captainThreadsBySession(log);
  }, [captainLog, captainId]);
  const isStreamingMap = useSessionStore((s) => s.isStreaming);
  const activityMap = useSessionStore((s) => s.sessionActivity);
  const pendingPermission = useSessionStore((s) => s.pendingPermission);
  const pendingQuestion = useSessionStore((s) => s.pendingQuestion);
  const setActiveSession = useSessionStore((s) => s.setActiveSession);

  const filter = useUIStore((s) => s.factoryFilter);
  const setFilter = useUIStore((s) => s.setFactoryFilter);
  const toggleFactory = useUIStore((s) => s.toggleFactory);

  const prResults = useFactoryStore((s) => s.prResults);
  const prLoading = useFactoryStore((s) => s.prLoading);
  const refreshPullRequests = useFactoryStore((s) => s.refreshPullRequests);

  // Sessions in the scoped project (project view only).
  const projectSessionIds = useMemo(() => {
    if (!projectId) return null;
    const { projectOf } = mapSessionsToProjects(sessions, workspaceSnapshot);
    const inProject = sessions.filter((s) => projectOf.get(s.id) === projectId);
    const captain = captainId ? inProject.find((s) => s.id === captainId) : undefined;
    return new Set((captain ? captainCrew(captain, inProject) : inProject).map((s) => s.id));
  }, [projectId, captainId, sessions, workspaceSnapshot]);

  // Candidate sessions: every agent conversation except closed fork tabs and
  // project Captains (coordinators, not tasks).
  // Board scope before the Active/All/Archived split.
  const scoped = useMemo(() => (
    // One card per conversation: a discovery mirror and a Build-owned chat can share a thread.
    dedupeSessionsByConversation(sessions)
      .filter((session) => !isCaptainSession(session))
      .filter((session) => !projectSessionIds || projectSessionIds.has(session.id))
      .filter((session) => !(session.parentSessionId && session.tabHidden))
  ), [sessions, projectSessionIds]);
  const archivedCount = useMemo(() => scoped.filter(isSessionArchived).length, [scoped]);

  const candidates = useMemo(() => {
    const now = Date.now();
    return scoped
      // Archived chats (30 days idle, or archived by hand) only show under Archived.
      .filter((session) => (filter === 'archived') === isSessionArchived(session))
      .filter((session) => filter !== 'active' || isFactorySessionActive({
        isStreaming: !!isStreamingMap[session.id],
        activity: activityMap[session.id],
        hasPendingPermission: !!pendingPermission[session.id],
        hasPendingQuestion: !!pendingQuestion[session.id],
        // Real activity, not updatedAt (status/metadata writes bump that).
        updatedAt: session.lastActivityAt || session.updatedAt,
      }, now))
      .sort((a, b) => updatedMs(b) - updatedMs(a));
  }, [scoped, filter, isStreamingMap, activityMap, pendingPermission, pendingQuestion]);

  const lookupIds = useMemo(
    () => candidates.slice(0, MAX_PR_LOOKUPS).map((session) => session.id),
    [candidates],
  );
  const lookupKey = lookupIds.join(',');

  useEffect(() => {
    const ids = lookupKey ? lookupKey.split(',') : [];
    if (ids.length === 0) return;
    void refreshPullRequests(ids);
    const timer = setInterval(() => { void refreshPullRequests(ids); }, PR_POLL_MS);
    return () => clearInterval(timer);
    // lookupKey captures the id list contents; lookupIds identity churns.
  }, [lookupKey, refreshPullRequests]);

  const columns = useMemo(() => {
    const byColumn = new Map<FactoryColumnId, BoardEntry[]>();
    FACTORY_COLUMNS.forEach((column) => byColumn.set(column.id, []));
    for (const session of candidates) {
      const isStreaming = !!isStreamingMap[session.id];
      const permission = pendingPermission[session.id];
      const question = pendingQuestion[session.id];
      const activity = activityMap[session.id];
      const column = deriveFactoryColumn({
        isStreaming,
        activity,
        hasPendingPermission: !!permission,
        hasPendingQuestion: !!question,
        pr: prResults[session.id]?.pr,
      });
      const needsYou = column === 'needs-you';
      const needsYouLabel = permission
        ? `Permission: ${permission.toolName || 'tool'}`
        : question
          ? 'Question waiting for you'
          : needsYou
            ? 'Waiting on you'
            : null;
      (byColumn.get(column) ?? []).push({ session, column, isStreaming, needsYou, needsYouLabel, sortKey: updatedMs(session) });
    }
    return FACTORY_COLUMNS.map((def) => ({
      def,
      entries: (byColumn.get(def.id) ?? []).sort((a, b) => b.sortKey - a.sortKey),
    }));
  }, [candidates, isStreamingMap, pendingPermission, pendingQuestion, activityMap, prResults]);

  const openSession = useCallback((sessionId: string) => {
    if (onOpenSession) {
      onOpenSession(sessionId);
      return;
    }
    void setActiveSession(sessionId);
    if (useUIStore.getState().isFactoryActive) toggleFactory();
  }, [onOpenSession, setActiveSession, toggleFactory]);

  const total = candidates.length;
  const withPr = candidates.filter((session) => prResults[session.id]?.pr).length;

  return (
    <div className="flex h-full min-h-0 flex-col bg-ink-0" data-factory-board data-factory-project={projectId || undefined} data-factory-captain={captainId || undefined}>
      {/* Toolbar */}
      <div className="flex h-[44px] flex-shrink-0 items-center gap-3 border-b border-line px-4">
        <div
          className="flex items-center gap-0.5 rounded-[9px] bg-[#181818] p-[3px]"
          style={{ boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.06)' }}
        >
          {(['active', 'all', 'archived'] as const).map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => setFilter(value)}
              data-factory-filter={value}
              className={`h-[22px] rounded-[6px] px-2.5 text-[12px] transition-colors ${
                filter === value ? 'bg-[#2A2A2A] text-fg' : 'text-fg-3 hover:text-fg-2'
              }`}
            >
              {value === 'active' ? 'Active' : value === 'all' ? 'All' : `Archived${archivedCount ? ` ${archivedCount}` : ''}`}
            </button>
          ))}
        </div>
        <span className="text-[12px] text-fg-4">
          {total} agent{total === 1 ? '' : 's'} · {withPr} with PRs
        </span>
        <div className="flex-1" />
        {prLoading && (
          <span className="inline-flex items-center gap-1.5 text-[11.5px] text-fg-4">
            <Loader2 size={11} className="animate-spin" /> Checking GitHub…
          </span>
        )}
        <button
          type="button"
          onClick={() => void refreshPullRequests(lookupIds, true)}
          className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-fg-3 hover:bg-white/[0.06] hover:text-fg"
          title="Refresh PR status"
        >
          <RefreshCw size={13} />
        </button>
      </div>

      {/* Columns */}
      <div className="flex min-h-0 flex-1 gap-2.5 overflow-x-auto overflow-y-hidden p-3">
        {columns.map(({ def, entries }) => {
          const empty = entries.length === 0;
          if (empty) {
            // Empty columns collapse to a slim rail so live columns get the width.
            return (
              <div
                key={def.id}
                data-factory-column-id={def.id}
                className="flex w-[38px] flex-shrink-0 flex-col items-center gap-2 rounded-lg bg-ink-1 py-3"
                style={{ boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.04)' }}
                title={`${def.title} — ${def.hint}`}
              >
                <span className={`h-[6px] w-[6px] rounded-full ${TONE_DOT[def.tone]} opacity-60`} />
                <span className="text-[11.5px] text-fg-5 [writing-mode:vertical-rl]">{def.title}</span>
              </div>
            );
          }
          return (
            <div
              key={def.id}
              data-factory-column-id={def.id}
              className="flex w-[300px] flex-shrink-0 flex-col rounded-lg bg-ink-1"
              style={{ boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.05)' }}
            >
              <div className="flex h-[36px] flex-shrink-0 items-center gap-2 px-3" title={def.hint}>
                <span className={`h-[7px] w-[7px] rounded-full ${TONE_DOT[def.tone]}`} />
                <span className="text-[12.5px] font-medium text-fg-2">{def.title}</span>
                <span className="font-mono text-[11px] text-fg-5">{entries.length}</span>
              </div>
              <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
                {entries.map((entry) => (
                  <FactoryCard
                    key={entry.session.id}
                    session={entry.session}
                    column={entry.column}
                    prResult={prResults[entry.session.id]}
                    isStreaming={entry.isStreaming}
                    needsYou={entry.needsYou}
                    needsYouLabel={entry.needsYouLabel}
                    captainThread={captainThreads?.get(entry.session.id)}
                    archived={filter === 'archived'}
                    onOpen={openSession}
                    onOpenLink={onOpenLink}
                  />
                ))}
              </div>
            </div>
          );
        })}
        {total === 0 && (
          <div className="flex flex-1 items-center justify-center text-[13px] text-fg-4">
            {captainId && filter !== 'archived'
              ? 'No agents in this crew yet. Give the Captain a goal: each agent it starts shows here and nests under it in the sidebar.'
              : filter === 'active'
              ? `No active agents${projectId ? ' in this project' : ''} in the last 7 days.`
              : filter === 'archived'
                ? `Nothing archived${projectId ? ' in this project' : ''}. Chats idle for 30 days move here automatically.`
                : `No agent sessions${projectId ? ' in this project' : ''} yet.`}
          </div>
        )}
      </div>
    </div>
  );
}
