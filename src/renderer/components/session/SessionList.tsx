import React, { useState, useMemo, useCallback, useEffect } from 'react';
import { ChevronDown, Crown, Loader2, Search, Focus, MessageSquare, Plus, MoreHorizontal, Check, RefreshCw } from 'lucide-react';
import { useSessionStore } from '../../stores/session.store';
import SessionCard from './SessionCard';
import TeleportDialog from './TeleportDialog';
import DownloadSessionDialog from './DownloadSessionDialog';
import { useUIStore } from '../../stores/ui.store';
import { useTaskStore } from '../../stores/task.store';
import { getFirstVisibleTabSession, getSidebarChatDisplayName } from '../../utils/session-display';
import type { Session } from '../../../shared/types';
import type { Machine, Project, WorkspaceSnapshot } from '../../../shared/types/workspace';
import { normalizeGitHubRepo } from '../../../shared/utils/agentrun-project';
import { groupSessionsByProject } from '../../utils/project-grouping';
import { sidebarActivityMs } from '../../../shared/utils/session-project-map';
import {
  useWorkspaceStore,
  mapSessionsToProjects,
  machineState,
  type OrganizeMode,
  type ProjectSort,
} from '../../stores/workspace.store';
import ProjectRow from '../projects/ProjectRow';
import QPinnedRow from '../dot/QPinnedRow';
import { distinctCrewName, isCaptainSession, isCrewCaptain } from '../../../shared/utils/captain';
import { isSessionArchived } from '../../../shared/utils/session-archive';
import { AnchoredPopover, MenuItem } from '../projects/workspace-ui';

// Per-project collapse state, persisted across restarts. true = collapsed.
const PROJECT_COLLAPSE_KEY = 'grep-sidebar-project-collapsed';
// Standalone chats shown before "Show more".
const CHATS_LIMIT = 10;
// Projects with activity in this window start expanded (until the user toggles them).
const AUTO_EXPAND_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function readCollapseState(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(PROJECT_COLLAPSE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeCollapseState(state: Record<string, boolean>) {
  try {
    localStorage.setItem(PROJECT_COLLAPSE_KEY, JSON.stringify(state));
  } catch {
    // Storage unavailable — collapse state just won't persist.
  }
}

const sessionTime = (s: Session) => sidebarActivityMs(s);
const sessionCreated = (s: Session) => {
  const t = new Date(s.createdAt).getTime();
  return Number.isFinite(t) ? t : 0;
};

/**
 * When the main process has no workspace registry (older build / IPC missing),
 * synthesise a read-only registry from the legacy path grouping so the sidebar
 * still shows Projects.
 */
function legacySnapshot(sessions: Session[]): WorkspaceSnapshot {
  const groups = groupSessionsByProject(sessions.filter((s) => !s.parentSessionId));
  const machines = new Map<string, Machine>();
  const projects: Project[] = [];
  for (const g of groups) {
    const config = g.sessions[0]?.agentrunConfig;
    if (!machines.has(g.machineId)) {
      machines.set(g.machineId, {
        kind: g.kind, serverId: config?.serverId, serverUrl: config?.serverUrl,
        id: g.machineId, source: g.machineId === 'local' ? 'local' : 'managed', displayName: g.machineLabel,
        legacyKeys: [g.machineId], createdAt: 0, updatedAt: 0,
      });
    }
    const repo = normalizeGitHubRepo(config?.repo ?? '');
    if (g.kind === 'agentrun' && !repo) continue;
    projects.push({
      id: g.key, machineId: g.machineId, name: g.name,
      ...(repo ? { repo } : { path: g.folderPath || g.projectName }),
      source: 'migrated', createdAt: g.lastActivity, updatedAt: g.lastActivity,
    });
  }
  return { machines: Array.from(machines.values()), projects, statuses: {} };
}

interface ProjectEntry {
  project: Project;
  machine?: Machine;
  sessions: Session[];
  /** Mission Captains started in the project (newest first); their crew nests under them. */
  captains: Session[];
  lastActivity: number;
}

export default function SessionList() {
  const allSessions = useSessionStore((s) => s.sessions);
  // Captains are not chats: they show as crown rows in their project, with their crew nested under them.
  const sessions = useMemo(() => allSessions.filter((s) => !isCaptainSession(s)), [allSessions]);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  // Mission Captains by project (the project's own Captain is the fixed crown row in ProjectRow).
  // An archived one leaves the list, unless it is open.
  const missionCaptainsByProject = useMemo(() => {
    const byProject = new Map<string, Session[]>();
    for (const s of allSessions) {
      if (!isCrewCaptain(s) || !s.projectId) continue;
      if (isSessionArchived(s) && s.id !== activeSessionId) continue;
      byProject.set(s.projectId, [...(byProject.get(s.projectId) || []), s]);
    }
    for (const list of byProject.values()) list.sort((a, b) => sessionCreated(b) - sessionCreated(a));
    return byProject;
  }, [allSessions, activeSessionId]);
  const rawSetActiveSession = useSessionStore((s) => s.setActiveSession);
  const isLoadingSessions = useSessionStore((s) => s.isLoadingSessions);
  const loadSessions = useSessionStore((s) => s.loadSessions);
  const startSession = useSessionStore((s) => s.startSession);

  const registrySnapshot = useWorkspaceStore((s) => s.snapshot);
  const registryLoaded = useWorkspaceStore((s) => s.loaded);
  const organize = useWorkspaceStore((s) => s.organize);
  const sort = useWorkspaceStore((s) => s.sort);
  const setOrganize = useWorkspaceStore((s) => s.setOrganize);
  const setSort = useWorkspaceStore((s) => s.setSort);
  const openAddProject = useWorkspaceStore((s) => s.openAddProject);
  const [codexRefreshing, setCodexRefreshing] = useState(false);
  const refreshFromCodex = useCallback(async () => {
    setCodexRefreshing(true);
    try {
      await window.electronAPI.workspace.refreshFromCodex();
    } catch (error) {
      console.error('[Sidebar] Refresh from Codex failed:', error);
    } finally {
      setCodexRefreshing(false);
    }
  }, []);
  useEffect(() => { useWorkspaceStore.getState().init(); }, []);

  // When clicking a session in the sidebar, leave any full-width overview
  // (Command Center, Factory, Tasks, Agent view) so the chat is visible.
  const setActiveSession = useCallback((sessionId: string) => {
    const ui = useUIStore.getState();
    if (ui.isCommandCenterActive) ui.toggleCommandCenter();
    if (ui.isFactoryActive) ui.toggleFactory();
    if (ui.isTasksViewActive) ui.toggleTasksView();
    if (ui.isAgentViewActive) ui.toggleAgentView();
    rawSetActiveSession(sessionId);
  }, [rawSetActiveSession]);

  const setActiveSidebarSession = useCallback((session: Session) => {
    const targetSession = getFirstVisibleTabSession(session, useSessionStore.getState().sessions);
    setActiveSession(targetSession.id);
  }, [setActiveSession]);

  const isSidebarSessionActive = useCallback((session: Session) => {
    if (!activeSessionId) return false;
    const activeSession = sessions.find(s => s.id === activeSessionId);
    const targetSession = getFirstVisibleTabSession(session, sessions);
    if (activeSessionId === targetSession.id) return true;
    if (!activeSession) return false;
    const rootId = session.parentSessionId || session.id;
    return activeSession.id === rootId || activeSession.parentSessionId === rootId;
  }, [activeSessionId, sessions]);

  const [projectCollapse, setProjectCollapse] = useState<Record<string, boolean>>(readCollapseState);
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(new Set());
  const [chatsShowAll, setChatsShowAll] = useState(false);
  const [organizeAnchor, setOrganizeAnchor] = useState<HTMLElement | null>(null);
  const toggleSection = useCallback((key: string) => {
    setCollapsedSections(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }, []);
  const [teleportSession, setTeleportSession] = useState<Session | null>(null);
  const [downloadSession, setDownloadSession] = useState<Session | null>(null);

  // Drag-and-drop reorder for starred sessions
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  // Registry (or the legacy fallback when the main process has none).
  const legacy = registryLoaded && !registrySnapshot;
  const snapshot = useMemo(
    () => registrySnapshot ?? (legacy ? legacySnapshot(sessions) : null),
    [registrySnapshot, legacy, sessions],
  );

  // Every non-starred root chat filed under its project (see mapSessionsToProjects).
  // Starred chats live in Pinned; forks are represented by their root row.
  // Archived chats (30 days idle, or archived by hand) leave project/chat lists; they stay
  // findable via Cmd+K. The open chat's tab group is always kept so it never vanishes.
  const listedSessions = useMemo(() => {
    const byId = new Map(sessions.map((s) => [s.id, s]));
    const rootId = (session: Session): string => {
      let current = session;
      for (let hops = 0; current.parentSessionId && hops < 20; hops++) {
        const parent = byId.get(current.parentSessionId);
        if (!parent) break;
        current = parent;
      }
      return current.id;
    };
    const active = activeSessionId ? byId.get(activeSessionId) : undefined;
    const activeRoot = active ? rootId(active) : null;
    return sessions.filter((s) => !isSessionArchived(s) || rootId(s) === activeRoot);
  }, [sessions, activeSessionId]);

  const mapping = useMemo(() => {
    const result = mapSessionsToProjects(listedSessions.filter(s => !s.isStarred), snapshot);
    // "Created" is a fixed order: chats inside projects and standalone chats keep their place.
    if (sort === 'created') {
      const byCreated = (a: Session, b: Session) => sessionCreated(b) - sessionCreated(a);
      for (const list of result.byProject.values()) list.sort(byCreated);
      result.standalone.sort(byCreated);
    }
    return result;
  }, [listedSessions, snapshot, sort]);
  // projectId → every session id in it (incl. forks + starred), for "Mark all as read".
  const allIdsByProject = useMemo(() => {
    const full = mapSessionsToProjects(sessions, snapshot).projectOf;
    const out = new Map<string, string[]>();
    for (const [sid, pid] of full) out.set(pid, [...(out.get(pid) || []), sid]);
    return out;
  }, [sessions, snapshot]);

  const machinesById = useMemo(() => new Map((snapshot?.machines ?? []).map(m => [m.id, m])), [snapshot]);

  const projectEntries = useMemo<ProjectEntry[]>(() => {
    const entries: ProjectEntry[] = [];
    for (const project of snapshot?.projects ?? []) {
      if (project.hidden) continue;
      const list = mapping.byProject.get(project.id) || [];
      const captains = missionCaptainsByProject.get(project.id) || [];
      const lastActivity = Math.max(
        [...list, ...captains].reduce((latest, session) => Math.max(latest, sessionTime(session)), 0),
        project.lastOpenedAt || 0,
        project.createdAt || 0,
      );
      entries.push({ project, machine: machinesById.get(project.machineId), sessions: list, captains, lastActivity });
    }
    return entries;
  }, [snapshot, mapping, machinesById, missionCaptainsByProject]);

  const sortEntries = useCallback((list: ProjectEntry[], mode: ProjectSort) => {
    return [...list].sort((a, b) => {
      const ao = a.project.order, bo = b.project.order;
      if (ao !== undefined || bo !== undefined) {
        if (ao === undefined) return 1;
        if (bo === undefined) return -1;
        if (ao !== bo) return ao - bo;
      }
      return mode === 'created'
        ? (b.project.createdAt || 0) - (a.project.createdAt || 0)
        : b.lastActivity - a.lastActivity;
    });
  }, []);

  // Pinned projects follow manual order first, then the chosen sort.
  const pinnedProjects = useMemo(
    () => sortEntries(projectEntries.filter(e => e.project.pinned), sort),
    [projectEntries, sortEntries, sort],
  );
  const projects = useMemo(
    () => sortEntries(projectEntries.filter(e => !e.project.pinned), sort),
    [projectEntries, sortEntries, sort],
  );

  // Starred sessions — deduplicated by path for SSH sessions.
  // Multiple SSH sessions sharing the same remote path collapse to one entry
  // (the most recently updated), keyed by session name.
  const starredSessions = useMemo(() => {
    const allStarred = sessions
      .filter(s => s.isStarred && !s.parentSessionId)
      .sort((a, b) => {
        const aTime = a.starredAt ? new Date(a.starredAt).getTime() : 0;
        const bTime = b.starredAt ? new Date(b.starredAt).getTime() : 0;
        return aTime - bTime;
      });

    // Deduplicate SSH sessions: one entry per unique remote path
    const sshPathMap = new Map<string, Session>();
    const result: Session[] = [];
    for (const s of allStarred) {
      if (s.sshConfig) {
        const pathKey = s.worktreePath || s.repoPath || s.sshConfig.remoteWorkdir;
        const existing = sshPathMap.get(pathKey);
        if (!existing || new Date(s.updatedAt).getTime() > new Date(existing.updatedAt).getTime()) {
          sshPathMap.set(pathKey, s);
        }
      } else {
        result.push(s);
      }
    }
    const sshSessions = Array.from(sshPathMap.values()).sort((a, b) => {
      const aTime = a.starredAt ? new Date(a.starredAt).getTime() : 0;
      const bTime = b.starredAt ? new Date(b.starredAt).getTime() : 0;
      return aTime - bTime;
    });
    result.push(...sshSessions);
    return result;
  }, [sessions]);

  // "In one list": every non-pinned chat (project + standalone) chronologically.
  const oneList = useMemo(() => {
    if (organize !== 'list') return [];
    const pinnedIds = new Set(pinnedProjects.map(e => e.project.id));
    const list: Session[] = [...mapping.standalone];
    for (const [pid, ss] of mapping.byProject) if (!pinnedIds.has(pid)) list.push(...ss);
    for (const [pid, captains] of missionCaptainsByProject) if (!pinnedIds.has(pid)) list.push(...captains);
    return list.sort((a, b) => (sort === 'created' ? sessionCreated(b) - sessionCreated(a) : sessionTime(b) - sessionTime(a)));
  }, [organize, mapping, pinnedProjects, sort, missionCaptainsByProject]);

  const isProjectCollapsed = useCallback((entry: ProjectEntry, containsActive: boolean) => {
    const stored = projectCollapse[entry.project.id];
    if (stored !== undefined) return stored;
    if (entry.sessions.length === 0 && entry.captains.length === 0) return false; // show "No chats"
    return !(containsActive || Date.now() - entry.lastActivity < AUTO_EXPAND_WINDOW_MS);
  }, [projectCollapse]);

  const toggleProject = useCallback((projectId: string, currentlyCollapsed: boolean) => {
    setProjectCollapse(prev => {
      const next = { ...prev, [projectId]: !currentlyCollapsed };
      writeCollapseState(next);
      return next;
    });
  }, []);

  // Focus Mode: dim entire session list when active.
  // Keep these store hooks before early returns so the hook order stays stable
  // between the loading/empty states and the loaded list.
  const focusModeEnabled = useTaskStore?.((s: any) => s.focusModeEnabled) || false;
  const focusActiveTaskId = useTaskStore?.((s: any) => s.activeTaskId) || null;
  const focusTasks = useTaskStore?.((s: any) => s.tasks) || [];
  const activeTask = focusModeEnabled ? focusTasks.find((t: any) => t.id === focusActiveTaskId) : null;
  const focusSessionId = activeTask?.sessionId;

  // One sidebar row. In a project's Captain tree: `captain` = a mission Captain's crown row,
  // `nested` = a chat in a Captain's crew (indented under its Captain).
  const renderChatRow = useCallback((session: Session, opts?: { nested?: boolean; captain?: boolean; siblings?: Session[] }) => {
    if (isCaptainSession(session)) {
      return (
        <SessionCard
          key={session.id}
          session={session}
          isActive={activeSessionId === session.id}
          onClick={() => setActiveSession(session.id)}
          compact
          displayName={getSidebarChatDisplayName(session, allSessions)}
          leadingIcon={<Crown size={13} strokeWidth={2.2} className="text-amber" />}
          rowPaddingClass={opts?.captain ? 'pl-8' : undefined}
        />
      );
    }
    // In a Captain's crew, drop the leading words a row shares with its siblings.
    const fullName = getSidebarChatDisplayName(session, sessions);
    const crewRowName = opts?.siblings && opts.siblings.length > 1
      ? distinctCrewName(fullName, opts.siblings.map((sibling) => getSidebarChatDisplayName(sibling, sessions)))
      : fullName;
    return (
      <SessionCard
        key={session.id}
        session={session}
        isActive={isSidebarSessionActive(session)}
        onClick={() => setActiveSidebarSession(session)}
        isFork={session.isWorktree}
        compact
        displayName={crewRowName}
        nameTitle={crewRowName !== fullName ? fullName : undefined}
        onTeleportRequest={setTeleportSession}
        onDownload={setDownloadSession}
        rowPaddingClass={opts?.nested ? 'pl-3' : undefined}
      />
    );
  }, [isSidebarSessionActive, setActiveSidebarSession, setActiveSession, activeSessionId, sessions, allSessions]);

  // Drag-to-reorder projects (Codex-style). Dropping onto the other section
  // also pins/unpins. 'end:pinned' / 'end:projects' = drop after the last row.
  const [dragProjectId, setDragProjectId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const PROJECT_DRAG_TYPE = 'application/x-build-project';

  const dropProject = useCallback((targetId: string | null, toPinned: boolean) => {
    const id = dragProjectId;
    setDragProjectId(null);
    setDropTarget(null);
    if (!id || id === targetId) return;
    const order = [...pinnedProjects, ...projects].map(e => e.project.id);
    // Dropping at the end of a section = before the first row of the next one.
    const beforeId = targetId ?? (toPinned ? (projects.find(e => e.project.id !== id)?.project.id ?? null) : null);
    const wasPinned = !!pinnedProjects.find(e => e.project.id === id);
    void useWorkspaceStore.getState()
      .moveProject(id, beforeId, { order, ...(wasPinned !== toPinned ? { pinned: toPinned } : {}) })
      .catch(err => console.error('[Sidebar] moveProject failed:', err));
  }, [dragProjectId, pinnedProjects, projects]);

  const projectDragProps = (entry: ProjectEntry): React.HTMLAttributes<HTMLDivElement> => ({
    onDragStart: (e) => {
      e.dataTransfer.setData(PROJECT_DRAG_TYPE, entry.project.id);
      e.dataTransfer.setData('text/plain', entry.project.name);
      e.dataTransfer.effectAllowed = 'move';
      setDragProjectId(entry.project.id);
    },
    onDragEnd: () => { setDragProjectId(null); setDropTarget(null); },
    onDragOver: (e) => {
      if (!dragProjectId) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (dropTarget !== entry.project.id) setDropTarget(entry.project.id);
    },
    onDrop: (e) => {
      if (!dragProjectId) return;
      e.preventDefault();
      e.stopPropagation();
      dropProject(entry.project.id, !!entry.project.pinned);
    },
  });

  const sectionEndDrop = (key: 'pinned' | 'projects'): React.HTMLAttributes<HTMLDivElement> => ({
    onDragOver: (e) => {
      if (!dragProjectId) return;
      e.preventDefault();
      if (dropTarget !== `end:${key}`) setDropTarget(`end:${key}`);
    },
    onDrop: (e) => {
      if (!dragProjectId) return;
      e.preventDefault();
      dropProject(null, key === 'pinned');
    },
  });

  const renderProject = (entry: ProjectEntry) => {
    const containsActive = entry.sessions.some(s => isSidebarSessionActive(s))
      || entry.captains.some(c => c.id === activeSessionId);
    const collapsed = isProjectCollapsed(entry, containsActive);
    return (
      <ProjectRow
        key={entry.project.id}
        project={entry.project}
        machine={entry.machine}
        state={machineState(snapshot, entry.project.machineId)}
        sessions={entry.sessions}
        captains={entry.captains}
        allSessionIds={allIdsByProject.get(entry.project.id) || []}
        collapsed={collapsed}
        containsActive={containsActive}
        onToggle={() => toggleProject(entry.project.id, collapsed)}
        isSessionActive={isSidebarSessionActive}
        renderSession={renderChatRow}
        dragProps={legacy ? undefined : projectDragProps(entry)}
        dropBefore={dropTarget === entry.project.id && dragProjectId !== entry.project.id}
        isDragging={dragProjectId === entry.project.id}
      />
    );
  };

  const endDropZone = (key: 'pinned' | 'projects') => dragProjectId ? (
    <div {...sectionEndDrop(key)} className="relative h-3">
      {dropTarget === `end:${key}` && <div className="pointer-events-none absolute top-0 left-2 right-2 h-0.5 rounded-full bg-accent" />}
    </div>
  ) : null;

  const sectionLabel = 'text-[12px] text-fg-4 uppercase tracking-[0.04em]';
  const headerIconBtn = 'w-6 h-6 flex items-center justify-center rounded-sm text-fg-4 hover:text-fg hover:bg-claude-surface-hover';

  // Show loading state while scanning for sessions
  if (isLoadingSessions) {
    return (
      <div className="p-6 flex flex-col items-center justify-center text-fg-4">
        <div className="w-10 h-10 flex items-center justify-center mb-3 rounded-lg bg-ink-1 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.07)]">
          <Search size={18} className="text-accent animate-pulse" />
        </div>
        <div className="text-[12px] uppercase tracking-[0.04em] mb-1 text-fg-3">
          Scanning sessions
        </div>
        <div className="flex items-center gap-2 text-[12.5px]">
          <Loader2 size={10} className="animate-spin" />
          <span>Discovering Claude Code transcripts...</span>
        </div>
      </div>
    );
  }

  const standaloneChats = organize === 'list' ? [] : mapping.standalone;
  const visibleChats = chatsShowAll ? standaloneChats : standaloneChats.slice(0, CHATS_LIMIT);
  if (!chatsShowAll) {
    const hiddenActive = standaloneChats.slice(CHATS_LIMIT).filter(isSidebarSessionActive);
    visibleChats.push(...hiddenActive);
  }

  return (
    <div className="pb-2">
      {/* Focus Mode: show the active task's session prominently */}
      {focusModeEnabled && focusSessionId && (() => {
        const focusSession = sessions.find(s => s.id === focusSessionId);
        if (!focusSession) return null;
        return (
          <div className="mb-3 pb-1 border-b border-line">
            <div className="px-2.5 py-1.5 flex items-center gap-1.5">
              <Focus size={11} className="text-accent" />
              <span className={sectionLabel}>Focus</span>
            </div>
            <SessionCard
              session={focusSession}
              isActive={isSidebarSessionActive(focusSession)}
              onClick={() => setActiveSidebarSession(focusSession)}
              displayName={getSidebarChatDisplayName(focusSession, sessions)}
            />
          </div>
        );
      })()}

      {/* Rest of sessions — dimmed in Focus Mode */}
      <div
        className={focusModeEnabled ? 'opacity-20 pointer-events-none' : ''}
        ref={element => { if (focusModeEnabled) element?.setAttribute('inert', ''); else element?.removeAttribute('inert'); }}
      >
      {/* Q — ChatGPT Dot, always first */}
      <QPinnedRow />

      {/* Pinned — pinned (starred) chats and pinned projects, Codex-style */}
      {(starredSessions.length > 0 || pinnedProjects.length > 0) && (
        <div className="mb-3">
          <button
            onClick={() => toggleSection('starred')}
            className="w-full px-2.5 py-1.5 flex items-center gap-1.5 text-[12px] text-fg-4 hover:text-fg-3 uppercase tracking-[0.04em] transition-colors"
          >
            <span>Pinned</span>
            <ChevronDown size={11} strokeWidth={2.4} className={`transition-transform ${collapsedSections.has('starred') ? '-rotate-90' : ''}`} />
          </button>
          {!collapsedSections.has('starred') && <div className="flex flex-col gap-px">
            {starredSessions.map((session) => (
              <div
                key={session.id}
                draggable
                onDragStart={(e) => {
                  setDraggedId(session.id);
                  e.dataTransfer.effectAllowed = 'move';
                  if (e.currentTarget instanceof HTMLElement) {
                    e.currentTarget.style.opacity = '0.5';
                  }
                }}
                onDragEnd={(e) => {
                  setDraggedId(null);
                  setDragOverId(null);
                  if (e.currentTarget instanceof HTMLElement) {
                    e.currentTarget.style.opacity = '1';
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (draggedId && draggedId !== session.id) {
                    setDragOverId(session.id);
                  }
                }}
                onDragLeave={() => {
                  if (dragOverId === session.id) setDragOverId(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (!draggedId || draggedId === session.id) return;
                  const fromIdx = starredSessions.findIndex(s => s.id === draggedId);
                  const toIdx = starredSessions.findIndex(s => s.id === session.id);
                  if (fromIdx < 0 || toIdx < 0) return;
                  const reordered = [...starredSessions];
                  const [moved] = reordered.splice(fromIdx, 1);
                  reordered.splice(toIdx, 0, moved);
                  const base = new Date('2020-01-01T00:00:00Z').getTime();
                  reordered.forEach((s, i) => {
                    const newStarredAt = new Date(base + i * 1000).toISOString();
                    window.electronAPI?.sessions?.update(s.id, {
                      starredAt: newStarredAt,
                    } as any).catch(() => undefined);
                  });
                  loadSessions();
                  setDraggedId(null);
                  setDragOverId(null);
                }}
                className={dragOverId === session.id ? 'border-t-2 border-accent' : ''}
              >
                <SessionCard
                  session={session}
                  isActive={isSidebarSessionActive(session)}
                  onClick={() => setActiveSidebarSession(session)}
                  isFork={session.isWorktree}
                  displayName={getSidebarChatDisplayName(session, sessions)}
                  onTeleportRequest={setTeleportSession}
                  onDownload={setDownloadSession}
                  compact
                  leadingIcon={<MessageSquare size={13} strokeWidth={1.8} />}
                />
              </div>
            ))}
            {pinnedProjects.map(renderProject)}
            {endDropZone('pinned')}
          </div>}
        </div>
      )}

      {/* Projects — registry projects (incl. empty ones), or one chronological list */}
      <div className="mb-3">
        <div className="group/projects pl-2.5 pr-1 py-1 flex items-center gap-1.5">
          <span className={`flex-1 ${sectionLabel}`}>{organize === 'list' ? 'Chats' : 'Projects'}</span>
          <button
            onClick={(e) => setOrganizeAnchor(organizeAnchor ? null : e.currentTarget)}
            className={`${headerIconBtn} ${organizeAnchor ? 'text-fg bg-claude-surface-hover' : ''}`}
            title="Organize"
            aria-haspopup="menu"
          >
            <MoreHorizontal size={14} />
          </button>
          <button
            onClick={refreshFromCodex}
            className={headerIconBtn}
            title="Refresh projects and chats from Codex"
            disabled={legacy || codexRefreshing}
          >
            <RefreshCw size={13} strokeWidth={2} className={codexRefreshing ? 'animate-spin' : ''} />
          </button>
          <button
            onClick={() => openAddProject()}
            className={headerIconBtn}
            title="Add new project"
            disabled={legacy}
          >
            <Plus size={14} strokeWidth={2} />
          </button>
        </div>
        {organizeAnchor && (
          <AnchoredPopover anchor={organizeAnchor} onClose={() => setOrganizeAnchor(null)} width={200}>
            <div className="build-composer-menu-label">Organize</div>
            {([['project', 'By project'], ['list', 'In one list']] as Array<[OrganizeMode, string]>).map(([mode, label]) => (
              <MenuItem
                key={mode}
                onClick={() => { setOrganize(mode); setOrganizeAnchor(null); }}
                hint={organize === mode ? <Check size={13} /> : undefined}
              >
                {label}
              </MenuItem>
            ))}
            <div className="build-composer-menu-divider" />
            <div className="build-composer-menu-label">Sort by</div>
            {([['updated', 'Last updated'], ['created', 'Created']] as Array<[ProjectSort, string]>).map(([mode, label]) => (
              <MenuItem
                key={mode}
                onClick={() => { setSort(mode); setOrganizeAnchor(null); }}
                hint={sort === mode ? <Check size={13} /> : undefined}
              >
                {label}
              </MenuItem>
            ))}
          </AnchoredPopover>
        )}

        {organize === 'project' ? (
          <div className="flex flex-col gap-px">
            {projects.map(renderProject)}
            {endDropZone('projects')}
            {projects.length === 0 && pinnedProjects.length === 0 && registryLoaded && (
              <button
                onClick={() => openAddProject()}
                className="h-8 px-2.5 flex items-center gap-2 rounded-md text-[14px] text-fg-4 hover:text-fg-2 hover:bg-claude-surface-hover"
              >
                <Plus size={14} />
                Add a project
              </button>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-px">
            {oneList.map((session) => renderChatRow(session))}
            {oneList.length === 0 && <div className="h-7 px-2.5 flex items-center text-[13px] text-fg-5">No chats</div>}
          </div>
        )}
      </div>

      {/* Chats — standalone chats that don't belong to a project */}
      {standaloneChats.length > 0 && (
        <div>
          <button
            onClick={() => toggleSection('chats')}
            className="w-full px-2.5 py-1.5 flex items-center gap-1.5 text-[12px] text-fg-4 hover:text-fg-3 uppercase tracking-[0.04em] transition-colors"
          >
            <span>Chats</span>
            <ChevronDown size={11} strokeWidth={2.4} className={`transition-transform ${collapsedSections.has('chats') ? '-rotate-90' : ''}`} />
          </button>
          {!collapsedSections.has('chats') && (
            <div className="flex flex-col gap-px">
              {visibleChats.map((session) => renderChatRow(session))}
              {standaloneChats.length > CHATS_LIMIT && (
                <button
                  onClick={() => setChatsShowAll(v => !v)}
                  className="h-7 px-2.5 text-left rounded-md text-[13px] text-fg-4 hover:text-fg-2 hover:bg-claude-surface-hover transition-colors"
                >
                  {chatsShowAll ? 'Show less' : 'Show more'}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {sessions.length === 0 && projectEntries.length === 0 && registryLoaded && (
        <div className="p-4 text-center text-fg-4 text-[14px]">
          <p>No chats yet.</p>
          <p className="mt-1 text-[12.5px] text-fg-5">Add a project to start one.</p>
        </div>
      )}

      {/* Teleport to SSH Dialog */}
      {teleportSession && (
        <TeleportDialog
          session={teleportSession}
          onClose={() => setTeleportSession(null)}
          onTeleported={async (newSessionId) => {
            setTeleportSession(null);
            // Reload sessions from backend to include the new teleported session
            await loadSessions();
            // Select the new session
            await setActiveSession(newSessionId);
            // Explicitly start the session since it's created in 'stopped' state
            await startSession(newSessionId);
          }}
        />
      )}

      {/* Download SSH Session to Local Dialog */}
      {downloadSession && (
        <DownloadSessionDialog
          session={downloadSession}
          onClose={() => setDownloadSession(null)}
          onSuccess={async (newSessionId) => {
            setDownloadSession(null);
            // Reload sessions from backend to include the new local session
            await loadSessions();
            // Select the new session
            await setActiveSession(newSessionId);
            // Explicitly start the session since it's created in 'stopped' state
            await startSession(newSessionId);
          }}
        />
      )}
    </div>
    </div>
  );
}
