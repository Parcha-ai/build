import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { ChevronRight, ChevronDown, Plus, Loader2, Search, Focus } from 'lucide-react';
import { useSessionStore } from '../../stores/session.store';
import SessionCard from './SessionCard';
import TeleportDialog from './TeleportDialog';
import DownloadSessionDialog from './DownloadSessionDialog';
import { useUIStore } from '../../stores/ui.store';
import { useTaskStore } from '../../stores/task.store';
import { getSessionDisplayName, getSidebarSessionGroups, getProjectDisplayName } from '../../utils/session-display';
import type { Session } from '../../../shared/types';

export default function SessionList() {
  const sessions = useSessionStore((s) => s.sessions);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const rawSetActiveSession = useSessionStore((s) => s.setActiveSession);
  const isLoadingSessions = useSessionStore((s) => s.isLoadingSessions);
  const loadSessions = useSessionStore((s) => s.loadSessions);
  const startSession = useSessionStore((s) => s.startSession);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [showAll, setShowAll] = useState<Set<string>>(new Set());
  const [tabRevision, setTabRevision] = useState(0);
  const [creatingRootId, setCreatingRootId] = useState<string | null>(null);
  const [creationError, setCreationError] = useState<{ rootId: string; message: string } | null>(null);
  const [teleportSession, setTeleportSession] = useState<Session | null>(null);
  const [downloadSession, setDownloadSession] = useState<Session | null>(null);
  const focusModeEnabled = useTaskStore((s) => s.focusModeEnabled);
  const focusActiveTaskId = useTaskStore((s) => s.activeTaskId);
  const focusTasks = useTaskStore((s) => s.tasks);
  const focusSessionId = focusModeEnabled ? focusTasks.find(t => t.id === focusActiveTaskId)?.sessionId : undefined;
  const focusSession = sessions.find(s => s.id === focusSessionId);

  useEffect(() => {
    const refreshTabs = () => setTabRevision(value => value + 1);
    window.addEventListener('grep-session-tabs-changed', refreshTabs);
    window.addEventListener('storage', refreshTabs);
    return () => {
      window.removeEventListener('grep-session-tabs-changed', refreshTabs);
      window.removeEventListener('storage', refreshTabs);
    };
  }, []);

  const groups = useMemo(() => {
    const latest = (group: { root: Session; tabs: Session[] }) =>
      Math.max(...[group.root, ...group.tabs].map(s => new Date(s.updatedAt).getTime() || 0));
    return getSidebarSessionGroups(sessions).sort((a, b) => {
      const starred = Number(!!b.root.isStarred) - Number(!!a.root.isStarred);
      if (starred) return starred;
      if (a.root.isStarred && b.root.isStarred) {
        const order = (new Date(a.root.starredAt || 0).getTime() || 0) - (new Date(b.root.starredAt || 0).getTime() || 0);
        if (order) return order;
      }
      return latest(b) - latest(a);
    });
  }, [sessions, tabRevision]);

  const setActiveSession = useCallback((sessionId: string) => {
    const ui = useUIStore.getState();
    if (ui.isCommandCenterActive) ui.toggleCommandCenter();
    if (ui.isTasksViewActive) ui.toggleTasksView();
    if (ui.isAgentViewActive) ui.toggleAgentView();
    return rawSetActiveSession(sessionId);
  }, [rawSetActiveSession]);

  const createTab = async (root: Session) => {
    if (creatingRootId) return;
    if (!root.sshConfig && !(root.worktreePath || root.repoPath)?.trim()) {
      setCreationError({ rootId: root.id, message: 'This project has no local folder for a new tab.' });
      return;
    }
    setCreatingRootId(root.id);
    setCreationError(null);
    try {
      let created: Session;
      if (root.sshConfig) {
        const { worktreeScript: _, ...config } = root.sshConfig;
        created = await window.electronAPI.ssh.createSession({
          name: `${root.name} (new)`, sshConfig: { ...config, syncSettings: false }, parentSessionId: root.id,
        });
      } else {
        created = await window.electronAPI.dev.createSession({
          name: `${root.name} (new)`, repoPath: root.worktreePath || root.repoPath, branch: root.branch || 'main',
        });
        await window.electronAPI.sessions.update(created.id, { parentSessionId: root.id });
      }
      await window.electronAPI.sessions.update(root.id, {
        isRoot: true, childSessionIds: [...new Set([...(root.childSessionIds || []), created.id])],
      });
      await loadSessions();
      setCollapsed(previous => { const next = new Set(previous); next.delete(root.id); return next; });
      setShowAll(previous => new Set(previous).add(root.id));
      await setActiveSession(created.id);
    } catch (error) {
      setCreationError({ rootId: root.id, message: error instanceof Error ? error.message : 'Could not create tab.' });
    } finally {
      setCreatingRootId(null);
    }
  };

  const toggle = (setter: React.Dispatch<React.SetStateAction<Set<string>>>, id: string) => {
    setter(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  if (isLoadingSessions) {
    return <div className="p-6 flex flex-col items-center text-claude-text-secondary">
      <Search size={20} className="text-claude-accent animate-pulse mb-3" />
      <div className="text-xs mb-2">Scanning sessions</div>
      <div className="flex items-center gap-2 text-[10px]"><Loader2 size={10} className="animate-spin" />Discovering conversations...</div>
    </div>;
  }

  if (!sessions.length) {
    return <div className="p-4 text-center text-claude-text-secondary text-sm">
      <p>No sessions yet.</p><p className="mt-1 text-xs">Click + to create one.</p>
    </div>;
  }

  return <div className="px-2 pb-3">
    {focusModeEnabled && focusSession && <div className="mb-3 border-b border-green-500/30 pb-2">
      <div className="px-2 py-1.5 flex items-center gap-2 text-green-400 text-xs"><Focus size={12} />Focus</div>
      <SessionCard compact session={focusSession} isActive={activeSessionId === focusSession.id}
        onClick={() => setActiveSession(focusSession.id)} />
    </div>}
    <div className={focusModeEnabled ? 'opacity-20 pointer-events-none' : ''} ref={element => { if (focusModeEnabled) element?.setAttribute('inert', ''); else element?.removeAttribute('inert'); }}>
      {groups.map(({ root, tabs }) => {
        const isCollapsed = collapsed.has(root.id);
        const isShowingAll = showAll.has(root.id);
        const projectName = getProjectDisplayName(root);
        return <section key={root.id} className="mb-3" aria-label={projectName}>
          <div className="flex items-center gap-0.5">
            <button onClick={() => toggle(setCollapsed, root.id)} aria-expanded={!isCollapsed}
              aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${projectName}`}
              className="p-0.5 text-claude-text-secondary hover:text-claude-text">
              {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
            </button>
            <div className="flex-1 min-w-0">
              <SessionCard compact projectHeader session={root} displayName={projectName} isActive={false}
                onClick={() => setActiveSession((tabs[0] || root).id)}
                onTeleportRequest={setTeleportSession} onDownload={setDownloadSession} />
            </div>
            {(root.sshConfig || (root.worktreePath || root.repoPath)?.trim()) && <button title="New tab in project" aria-label={`New tab in ${projectName}`} disabled={!!creatingRootId}
              className="p-1 text-claude-text-secondary hover:text-claude-text disabled:opacity-40"
              onClick={() => createTab(root)}>
              {creatingRootId === root.id ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
            </button>}
          </div>
          {creationError?.rootId === root.id && <p role="alert" className="ml-5 px-2 py-1 text-xs text-red-400">{creationError.message}</p>}
          {!isCollapsed && <div className="ml-5 mt-0.5">
            {tabs.slice(0, isShowingAll ? undefined : 3).map(tab =>
              <SessionCard key={tab.id} compact session={tab} isActive={activeSessionId === tab.id}
                isFork={!!tab.parentSessionId || tab.isWorktree} displayName={getSessionDisplayName(tab)}
                onClick={() => setActiveSession(tab.id)} onTeleportRequest={setTeleportSession} onDownload={setDownloadSession} />
            )}
            {tabs.length > 3 && <button onClick={() => toggle(setShowAll, root.id)} aria-expanded={isShowingAll}
              className="px-2 py-1.5 text-xs text-claude-text-secondary hover:text-claude-text">
              {isShowingAll ? 'Show less' : `Show more (${tabs.length - 3})`}
            </button>}
          </div>}
        </section>;
      })}
    </div>
    {teleportSession && <TeleportDialog session={teleportSession} onClose={() => setTeleportSession(null)}
      onTeleported={async id => { setTeleportSession(null); await loadSessions(); await setActiveSession(id); await startSession(id); }} />}
    {downloadSession && <DownloadSessionDialog session={downloadSession} onClose={() => setDownloadSession(null)}
      onSuccess={async id => { setDownloadSession(null); await loadSessions(); await setActiveSession(id); await startSession(id); }} />}
  </div>;
}
