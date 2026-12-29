import React, { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import ReactDOM from 'react-dom';
import { Plus, MoreHorizontal, GitFork, MessageSquare, NotebookTabs, Bot, ShieldCheck } from 'lucide-react';
import { useSessionStore } from '../../stores/session.store';
import { siblingWorkspace } from '../../utils/sibling-workspace';
import { getSessionDisplayName } from '../../utils/session-display';
import PullRequestStatusIcon from '../git/PullRequestStatusIcon';

interface ForkTabsProps {
  sessionId: string;
  isJobRoomOpen?: boolean;
  onToggleJobRoom?: () => void;
  /** 'inline' renders just the segmented control (for the chat header row); 'strip' keeps the legacy standalone row. */
  variant?: 'strip' | 'inline';
}

export const SESSION_TAB_DRAG_TYPE = 'application/x-build-session-tab';

function formatRelativeDate(date: Date | string | undefined): string {
  if (!date) return '';
  const d = typeof date === 'string' ? new Date(date) : date;
  const now = Date.now();
  const diff = now - d.getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/**
 * ForkTabs - Horizontal tab bar showing conversation forks.
 * Closing a tab moves it to an overflow menu (···) — persisted in localStorage.
 * The overflow menu also shows all other sessions from the same project directory,
 * allowing any session to be promoted to a tab.
 */
export default function ForkTabs({ sessionId, variant = 'strip', isJobRoomOpen = false, onToggleJobRoom }: ForkTabsProps) {
  const setActiveSession = useSessionStore(s => s.setActiveSession);
  const activeSessionId = useSessionStore(s => s.activeSessionId);
  const createForkFromCurrent = useSessionStore(s => s.createForkFromCurrent);

  // Re-render when session count or any session name/relationship changes
  const sessionCount = useSessionStore(s => s.sessions.length);
  const sessionNamesKey = useSessionStore(s =>
    s.sessions.map(s => `${s.id.slice(0, 6)}:${s.aiGeneratedName || s.name || ''}:${s.parentSessionId || ''}`).join('\n')
  );

  // Compute fork siblings and project sessions when structure or names change
  const { forkSiblings, projectSessions, rootId, sessions } = useMemo(() => {
    const allSessions = useSessionStore.getState().sessions;
    const fs = useSessionStore.getState().getForkSiblings(sessionId);
    const ps = useSessionStore.getState().getProjectSessions(sessionId);
    const rid = fs.find(f => !f.parentSessionId)?.id || sessionId;
    return { forkSiblings: fs, projectSessions: ps, rootId: rid, sessions: allSessions };
  }, [sessionId, sessionCount, sessionNamesKey]);

  // Persist overflow (closed) tabs — driven by tabHidden flag on session objects
  const storageKey = `grep-overflow-forks-${rootId}`;
  const [overflowIds, setOverflowIds] = useState<Set<string>>(() => {
    const hidden = new Set<string>();
    for (const s of forkSiblings) {
      if ((s as any).tabHidden) hidden.add(s.id);
    }
    // Also merge localStorage cache for immediate render before backend loads
    try {
      const stored = localStorage.getItem(storageKey);
      if (stored) {
        for (const id of JSON.parse(stored)) hidden.add(id);
      }
    } catch { /* ignore */ }
    return hidden;
  });

  // Sync overflowIds when forkSiblings load/change — picks up tabHidden flags
  // that weren't available at initial render (sessions load asynchronously)
  useEffect(() => {
    const newHidden = new Set<string>();
    for (const s of forkSiblings) {
      if ((s as any).tabHidden) newHidden.add(s.id);
    }
    if (newHidden.size > 0) {
      setOverflowIds(prev => {
        const merged = new Set(prev);
        let changed = false;
        for (const id of newHidden) {
          if (!merged.has(id)) { merged.add(id); changed = true; }
        }
        return changed ? merged : prev;
      });
    }
  }, [forkSiblings]);

  const [showOverflow, setShowOverflow] = useState(false);
  const overflowRef = useRef<HTMLDivElement>(null);
  const overflowBtnRef = useRef<HTMLButtonElement>(null);
  const [dropdownPos, setDropdownPos] = useState({ top: 0, right: 0 });

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify([...overflowIds]));
    } catch {
      // localStorage full — purge old grep-* keys to make space
      const toRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && (key.startsWith('grep-overflow-') || key.startsWith('grep-tab-order-'))) {
          toRemove.push(key);
        }
      }
      toRemove.forEach(k => localStorage.removeItem(k));
      try { localStorage.setItem(storageKey, JSON.stringify([...overflowIds])); } catch { /* give up */ }
    }
    // Sidebar readers must observe the persisted visibility, not the previous render.
    window.dispatchEvent(new CustomEvent('grep-session-tabs-changed'));
  }, [overflowIds, storageKey]);

  useEffect(() => {
    if (!showOverflow) return;
    const handleClick = (e: MouseEvent) => {
      if (overflowRef.current && !overflowRef.current.contains(e.target as Node)) {
        setShowOverflow(false);
      }
    };
    // Use click (not mousedown) + requestAnimationFrame so the toggle
    // button's onClick completes before the outside-click listener fires.
    // Without this, the dropdown opens and immediately closes in the same tick.
    const raf = requestAnimationFrame(() => {
      document.addEventListener('click', handleClick);
    });
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('click', handleClick);
    };
  }, [showOverflow]);

  // Inline rename state
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const renameInputRef = useRef<HTMLInputElement>(null);

  const handleRenameStart = useCallback((forkId: string, currentName: string) => {
    setRenamingId(forkId);
    setRenameValue(currentName);
    setTimeout(() => renameInputRef.current?.select(), 0);
  }, []);

  const handleRenameCommit = useCallback(async () => {
    if (!renamingId || !renameValue.trim()) {
      setRenamingId(null);
      return;
    }
    const trimmed = renameValue.trim();
    try {
      const manuallyRenamedAt = new Date().toISOString();
      // Optimistic update — apply immediately to the store so tabs reflect the
      // new name without waiting for the IPC round-trip.
      useSessionStore.setState((state) => ({
        sessions: state.sessions.map(s =>
          s.id === renamingId
            ? { ...s, manualName: trimmed, manuallyRenamedAt, aiGeneratedName: trimmed, name: trimmed, ...(s.managedAgentLabel ? { managedAgentLabel: trimmed } : {}) }
            : s
        ),
      }));
      // Persist to backend
      await window.electronAPI.sessions.update(renamingId, {
        manualName: trimmed,
        manuallyRenamedAt,
        aiGeneratedName: trimmed,
        name: trimmed,
        ...(useSessionStore.getState().sessions.find(s => s.id === renamingId)?.managedAgentLabel ? { managedAgentLabel: trimmed } : {}),
      } as any);
      // Also save to sessionNames in settings (authoritative source)
      await window.electronAPI.settings.set({ [`sessionNames.${renamingId}`]: trimmed });
    } catch (e) {
      console.warn('[ForkTabs] Rename failed:', e);
    }
    setRenamingId(null);
  }, [renamingId, renameValue]);

  // Drag-and-drop reorder state
  const [tabOrder, setTabOrder] = useState<string[]>([]);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  // Persist tab order to localStorage + electron-store (via claudette-settings)
  const orderKey = `grep-tab-order-${rootId}`;
  const notifySessionTabsChanged = useCallback(() => {
    window.dispatchEvent(new CustomEvent('grep-session-tabs-changed'));
  }, []);
  useEffect(() => {
    try {
      const stored = localStorage.getItem(orderKey);
      if (stored) setTabOrder(JSON.parse(stored));
    } catch { /* ignore */ }
  }, [orderKey]);

  const saveTabOrder = useCallback((order: string[]) => {
    setTabOrder(order);
    try { localStorage.setItem(orderKey, JSON.stringify(order)); } catch { /* quota */ }
    notifySessionTabsChanged();
  }, [notifySessionTabsChanged, orderKey]);

  // When a session becomes active, permanently remove it from overflow
  useEffect(() => {
    if (activeSessionId && overflowIds.has(activeSessionId)) {
      setOverflowIds(prev => {
        const next = new Set(prev);
        next.delete(activeSessionId);
        return next;
      });
      useSessionStore.getState().updateSession(activeSessionId, { tabHidden: false }).catch((error) => {
        console.warn('[ForkTabs] Failed to unhide active tab:', error);
      });
      notifySessionTabsChanged();
    }
  }, [activeSessionId, notifySessionTabsChanged, overflowIds]);

  // Build visible forks with custom ordering
  const visibleForks = useMemo(() => {
    const visible = forkSiblings.filter(f => !overflowIds.has(f.id));
    if (tabOrder.length === 0) return [...visible].sort((a, b) => (
      Number(b.managedAgentRole === 'manager') - Number(a.managedAgentRole === 'manager')
    ));
    // Sort by saved order; any new tabs not in the order go to the end
    const orderMap = new Map(tabOrder.map((id, i) => [id, i]));
    return [...visible].sort((a, b) => {
      if (a.managedAgentRole === 'manager' && b.managedAgentRole !== 'manager') return -1;
      if (b.managedAgentRole === 'manager' && a.managedAgentRole !== 'manager') return 1;
      const ai = orderMap.get(a.id) ?? Infinity;
      const bi = orderMap.get(b.id) ?? Infinity;
      return ai - bi;
    });
  }, [forkSiblings, overflowIds, tabOrder]);

  // Overflow: closed forks + project sessions not already in the fork group
  const forkGroupIds = new Set(forkSiblings.map(f => f.id));
  const closedForks = forkSiblings.filter(f => overflowIds.has(f.id));
  const canAddSibling = !!siblingWorkspace(sessions, sessionId);
  const projectOnlySessions = canAddSibling ? projectSessions.filter(s => !forkGroupIds.has(s.id)) : [];
  const hasOverflowItems = closedForks.length > 0 || projectOnlySessions.length > 0;
  const managerTab = forkSiblings.find(session => session.managedAgentRole === 'manager');
  const availableQ = sessions.find(session => (
    session.id !== rootId
    && !session.parentSessionId
    && (session.remoteAgentProvider === 'hermes' || Boolean(session.openclawConfig))
  ));

  const handleClose = useCallback((e: React.MouseEvent, forkId: string) => {
    e.stopPropagation();
    setOverflowIds(prev => new Set(prev).add(forkId));
    // Persist to backend so it survives restart
    useSessionStore.getState().updateSession(forkId, { tabHidden: true }).catch((error) => {
      console.warn('[ForkTabs] Failed to hide tab:', error);
    });
    notifySessionTabsChanged();

    if (forkId === activeSessionId) {
      const remaining = forkSiblings.filter(f => f.id !== forkId && !overflowIds.has(f.id));
      if (remaining.length > 0) {
        setActiveSession(remaining[0].id);
      }
    }
  }, [activeSessionId, forkSiblings, notifySessionTabsChanged, overflowIds, setActiveSession]);

  const handleRestore = useCallback((forkId: string) => {
    setOverflowIds(prev => {
      const next = new Set(prev);
      next.delete(forkId);
      return next;
    });
    // Clear backend hidden flag
    useSessionStore.getState().updateSession(forkId, { tabHidden: false }).catch((error) => {
      console.warn('[ForkTabs] Failed to restore tab:', error);
    });
    notifySessionTabsChanged();
    setActiveSession(forkId);
    setShowOverflow(false);
  }, [notifySessionTabsChanged, setActiveSession]);

  // Drag-and-drop handlers
  const handleDragStart = useCallback((e: React.DragEvent, id: string) => {
    setDragId(id);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(SESSION_TAB_DRAG_TYPE, id);
    e.dataTransfer.setData('text/plain', id);
    // Make the drag image slightly transparent
    if (e.currentTarget instanceof HTMLElement) {
      e.currentTarget.style.opacity = '0.5';
    }
  }, []);

  const handleDragEnd = useCallback((e: React.DragEvent) => {
    if (e.currentTarget instanceof HTMLElement) {
      e.currentTarget.style.opacity = '1';
    }
    setDragId(null);
    setDragOverId(null);
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent, id: string) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (id !== dragId) setDragOverId(id);
  }, [dragId]);

  const handleDrop = useCallback((e: React.DragEvent, targetId: string) => {
    e.preventDefault();
    if (!dragId || dragId === targetId) return;

    const currentOrder = visibleForks.map(f => f.id);
    const fromIdx = currentOrder.indexOf(dragId);
    const toIdx = currentOrder.indexOf(targetId);
    if (fromIdx === -1 || toIdx === -1) return;

    const newOrder = [...currentOrder];
    newOrder.splice(fromIdx, 1);
    newOrder.splice(toIdx, 0, dragId);
    saveTabOrder(newOrder);

    setDragId(null);
    setDragOverId(null);
  }, [dragId, visibleForks, saveTabOrder]);

  const currentSession = sessions.find(s => s.id === sessionId);
  // Codex-style chrome: sibling chats live in the sidebar under their project,
  // so a plain chat shows no tab bar. Keep it whenever this chat is (or can
  // become) a managed multi-agent workspace: forks, a managed job, an open
  // Job Room, or an available Q manager to attach.
  const isManagedWorkspace = Boolean(
    currentSession?.managedJobId || forkSiblings.some(f => f.managedJobId) || isJobRoomOpen || availableQ,
  );
  if (forkSiblings.length <= 1 && !isManagedWorkspace) return null;

  return (
    <div
      data-session-tab-strip=""
      className={variant === 'inline'
        ? 'flex min-w-0 items-center gap-2.5 text-[11.5px]'
        : 'border-b border-white/[0.06] px-5 py-2 text-[11.5px]'}
    >
      {variant === 'inline' && <span className="h-4 w-px flex-shrink-0 bg-white/[0.1]" />}
      <div className="flex w-fit max-w-full min-w-0 items-center gap-[2px] overflow-x-auto rounded-[10px] bg-[#111111] p-[2px] shadow-[inset_0_0_0_1px_rgba(255,255,255,0.06)] [scrollbar-width:none]">
        {visibleForks.map((fork, index) => {
          const isActive = fork.id === activeSessionId;
          const displayName = getSessionDisplayName(fork);
          const isDragOver = fork.id === dragOverId;
          const isRenaming = renamingId === fork.id;
          const isManager = fork.managedAgentRole === 'manager';
          const agentLabel = fork.managedAgentLabel || displayName;

          return (
            <div
              key={fork.id}
              draggable={!isManager && !isRenaming}
              onDragStart={(e) => handleDragStart(e, fork.id)}
              onDragEnd={handleDragEnd}
              onDragOver={(e) => handleDragOver(e, fork.id)}
              onDrop={(e) => handleDrop(e, fork.id)}
              className={`
                flex items-center gap-2 rounded-[8px] px-[9px] py-[3px] whitespace-nowrap group transition-colors ${isRenaming ? '' : 'cursor-grab active:cursor-grabbing'}
                ${isActive
                  ? 'text-fg bg-[#262626]'
                  : 'text-fg-4 hover:text-fg-2'
                }
                ${isDragOver ? 'shadow-[inset_0_0_0_1px_rgb(var(--accent-rgb)/0.45)]' : ''}
              `}
            >
              {isRenaming ? (
                <input
                  ref={renameInputRef}
                  value={renameValue}
                  onChange={(e) => setRenameValue(e.target.value)}
                  onBlur={handleRenameCommit}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleRenameCommit();
                    if (e.key === 'Escape') setRenamingId(null);
                  }}
                  className="flex-1 bg-transparent border-b border-accent text-fg text-[11.5px] outline-none px-0 py-0"
                  style={{ minWidth: '60px' }}
                  autoFocus
                />
              ) : (
                <button
                  onClick={() => setActiveSession(fork.id)}
                  onDoubleClick={(e) => {
                    e.preventDefault();
                    handleRenameStart(fork.id, displayName);
                  }}
                  className={`flex-1 text-left ${variant === 'inline' ? 'max-w-[180px] truncate' : ''}`}
                  title={`${displayName} — double-click to rename`}
                >
                  <span className="inline-flex items-center gap-1.5">
                    {isManager ? <ShieldCheck size={11} className="text-accent" /> : <Bot size={11} className="text-fg-3" />}
                    {agentLabel}
                    {fork.managedAgentStatus && <span className="text-[8px] text-fg-3">{fork.managedAgentStatus}</span>}
                  </span>
                </button>
              )}
              {!isRenaming && (
                <PullRequestStatusIcon sessionId={fork.id} branch={fork.branch} />
              )}
              {visibleForks.length > 1 && !isManager && !isRenaming && (
                <button
                  onClick={(e) => handleClose(e, fork.id)}
                  className="opacity-0 group-hover:opacity-100 text-fg-5 hover:text-diff-del transition-opacity"
                  title="Close tab"
                >
                  ×
                </button>
              )}
            </div>
          );
        })}

        {/* New tab — fresh session in the same directory, added as a sibling tab
            (same fork group, clean transcript). NOT a fork — Option+Enter forks with transcript. */}
        <button
          disabled={!canAddSibling}
          onClick={async () => {
            const target = siblingWorkspace(useSessionStore.getState().sessions, sessionId);
            if (!target || target.root.id !== rootId) return;
            const session = target.workspace;
            try {
              const root = forkSiblings.find(f => f.id === rootId);
              let newSession: any;

              if (session?.sshConfig) {
                const { worktreeScript: _, ...cleanConfig } = session.sshConfig as any;
                newSession = await window.electronAPI.ssh.createSession({
                  name: `${session.name} (new)`,
                  sshConfig: { ...cleanConfig, syncSettings: false },
                  parentSessionId: rootId,
                });
              } else {
                const repoPath = session?.worktreePath || session?.repoPath || '';
                const branch = session?.branch || 'main';
                if (repoPath) {
                  newSession = await window.electronAPI.dev.createSession({
                    name: `${session?.name || 'Session'} (new)`,
                    repoPath,
                    branch,
                  });
                  if (newSession) {
                    await window.electronAPI.sessions.update(newSession.id, {
                      parentSessionId: rootId,
                    } as any);
                    newSession.parentSessionId = rootId;
                  }
                }
              }

                  if (newSession) {
                    const managedJobId = root?.managedJobId || rootId;
                    const agentNumber = forkSiblings.filter(item => item.managedAgentRole !== 'manager').length + 1;
                    const agentUpdates = {
                      managedJobId,
                      managedAgentRole: 'builder' as const,
                      managedAgentLabel: `Agent ${agentNumber}`,
                      managedAgentStatus: 'idle' as const,
                    };
                    await window.electronAPI.sessions.update(newSession.id, agentUpdates as any);
                    if (root && !root.managedJobId) {
                      await window.electronAPI.sessions.update(rootId, {
                        managedJobId,
                        managedAgentRole: root.openclawConfig ? 'manager' : 'builder',
                        managedAgentLabel: root.openclawConfig ? 'Q' : (root.managedAgentLabel || 'Lead'),
                        managedAgentStatus: 'idle',
                      } as any);
                    }
                    Object.assign(newSession, agentUpdates);
                    useSessionStore.setState((state) => ({
                  sessions: [
                    ...state.sessions.map(s => {
                      if (s.id === rootId) {
                        const children = [...(s.childSessionIds || [])];
                        if (!children.includes(newSession.id)) children.push(newSession.id);
                        return {
                          ...s,
                          childSessionIds: children,
                          isRoot: true,
                          managedJobId,
                          managedAgentRole: s.managedAgentRole || (s.openclawConfig ? 'manager' : 'builder'),
                          managedAgentLabel: s.managedAgentLabel || (s.openclawConfig ? 'Q' : 'Lead'),
                          managedAgentStatus: s.managedAgentStatus || 'idle',
                        } as typeof s;
                      }
                      return s;
                    }),
                    { ...newSession, parentSessionId: rootId } as any,
                  ],
                }));
                setActiveSession(newSession.id);
                window.electronAPI.sessions.update(rootId, {
                  childSessionIds: [...(root?.childSessionIds || []), newSession.id],
                  isRoot: true,
                } as any).catch((error) => {
                  console.warn('[ForkTabs] Failed to attach new tab to root:', error);
                });
              }
            } catch (err) {
              console.error('[ForkTabs] Failed to create new tab:', err);
            }
          }}
          className="flex items-center justify-center px-2 py-[3px] text-fg-4 hover:text-fg hover:bg-white/[0.04] transition-colors"
          title={canAddSibling ? 'New tab — fresh session (Cmd+T)' : 'Use New Chat to start another chat on this machine.'}
        >
          <Plus size={12} />
        </button>

        {canAddSibling && !managerTab && availableQ && (
          <button
            onClick={async () => {
              const root = sessions.find(session => session.id === rootId);
              if (!root) return;
              const managedJobId = root.managedJobId || rootId;
              await window.electronAPI.sessions.update(rootId, {
                managedJobId,
                managedAgentRole: root.managedAgentRole || 'builder',
                managedAgentLabel: root.managedAgentLabel || 'Lead',
                managedAgentStatus: root.managedAgentStatus || 'idle',
                childSessionIds: Array.from(new Set([...(root.childSessionIds || []), availableQ.id])),
                isRoot: true,
              } as any);
              await window.electronAPI.sessions.update(availableQ.id, {
                parentSessionId: rootId,
                managedJobId,
                managedAgentRole: 'manager',
                managedAgentLabel: 'Q',
                managedAgentStatus: 'idle',
                remoteAgentProvider: availableQ.remoteAgentProvider || 'openclaw',
                tabHidden: false,
              } as any);
              useSessionStore.setState(state => ({
                sessions: state.sessions.map(session => {
                  if (session.id === rootId) return {
                    ...session,
                    managedJobId,
                    managedAgentRole: session.managedAgentRole || 'builder',
                    managedAgentLabel: session.managedAgentLabel || 'Lead',
                    managedAgentStatus: session.managedAgentStatus || 'idle',
                    childSessionIds: Array.from(new Set([...(session.childSessionIds || []), availableQ.id])),
                    isRoot: true,
                  };
                  if (session.id === availableQ.id) return {
                    ...session,
                    parentSessionId: rootId,
                    managedJobId,
                    managedAgentRole: 'manager',
                    managedAgentLabel: 'Q',
                    managedAgentStatus: 'idle',
                    remoteAgentProvider: session.remoteAgentProvider || 'openclaw',
                    tabHidden: false,
                  };
                  return session;
                }),
              }));
              setActiveSession(availableQ.id);
            }}
            className="flex items-center gap-1 px-2 py-1.5 border-l border-claude-border/30 text-accent hover:bg-emerald-400/10 transition-colors"
            title="Attach Q as the manager for this shared session"
          >
            <ShieldCheck size={12} />
            <span className="text-[9px] font-bold uppercase tracking-wider">Attach Q</span>
          </button>
        )}

        <button
          onClick={onToggleJobRoom}
          className={`ml-auto flex items-center gap-1.5 px-3 py-1.5 border-l border-claude-border/30 transition-colors ${isJobRoomOpen ? 'bg-claude-accent/15 text-claude-accent' : 'text-fg-3 hover:text-claude-text'}`}
          title="Shared Job Room"
        >
          <NotebookTabs size={12} />
          <span className="text-[9px] font-bold uppercase tracking-wider">Job Room</span>
        </button>

        {/* Overflow menu trigger — closed forks + project sessions */}
        {hasOverflowItems && (
          <button
            ref={overflowBtnRef}
            onClick={() => {
              if (!showOverflow && overflowBtnRef.current) {
                const rect = overflowBtnRef.current.getBoundingClientRect();
                setDropdownPos({ top: rect.bottom + 4, right: window.innerWidth - rect.right });
              }
              setShowOverflow(!showOverflow);
            }}
            className="flex items-center gap-1 px-2 py-[3px] text-fg-4 hover:text-fg hover:bg-white/[0.04] transition-colors"
            title={`${closedForks.length + projectOnlySessions.length} more session${closedForks.length + projectOnlySessions.length > 1 ? 's' : ''}`}
          >
            <MoreHorizontal size={12} />
            <span className="font-mono text-[10.5px]">{closedForks.length + projectOnlySessions.length}</span>
          </button>
        )}

        {/* Overflow dropdown — rendered via portal to escape overflow:auto clipping */}
        {showOverflow && ReactDOM.createPortal(
          <div
            ref={overflowRef}
            className="fixed bg-ink-3 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1),0_12px_40px_rgba(0,0,0,0.35)] z-[9999] min-w-64 max-h-80 overflow-y-auto py-1 text-[12.5px]"
            style={{ top: dropdownPos.top, right: dropdownPos.right }}
          >
            {closedForks.length > 0 && (
              <>
                <div className="px-3 pt-2 pb-1">
                  <span className="text-[11px] text-fg-4 uppercase tracking-[0.04em]">Closed Tabs</span>
                </div>
                {closedForks.map(fork => (
                  <button
                    key={fork.id}
                    onClick={() => handleRestore(fork.id)}
                    className="w-full h-8 text-left px-3 text-fg-2 hover:bg-[#1E1E1E] transition-colors flex items-center gap-2"
                  >
                    <GitFork size={11} className="text-fg-4 flex-shrink-0" />
                    <span className="truncate flex-1">{getSessionDisplayName(fork)}</span>
                    <PullRequestStatusIcon
                      sessionId={fork.id}
                      branch={fork.branch}
                      size={10}
                      interactive={false}
                    />
                    <span className="font-mono text-[10.5px] text-fg-5 flex-shrink-0">
                      {formatRelativeDate(fork.updatedAt)}
                    </span>
                  </button>
                ))}
              </>
            )}
            {projectOnlySessions.length > 0 && (
              <>
                <div className="px-3 pt-2 pb-1">
                  <span className="text-[11px] text-fg-4 uppercase tracking-[0.04em]">Other Sessions</span>
                </div>
                {projectOnlySessions.map(session => {
                  const isFork = !!session.parentSessionId;
                  return (
                    <button
                      key={session.id}
                      onClick={async () => {
                        const live = useSessionStore.getState().sessions;
                        if (siblingWorkspace(live, sessionId)?.root.id !== rootId || !siblingWorkspace(live, session.id)) return;
                        // Optimistically update the local store FIRST so the tab
                        // appears immediately — don't wait for backend round-trip.
                        useSessionStore.setState((state) => ({
                          sessions: state.sessions.map(s => {
                            if (s.id === session.id) {
                              return { ...s, parentSessionId: rootId, isRoot: false, tabHidden: false } as typeof s;
                            }
                            if (s.id === rootId) {
                              const children = [...(s.childSessionIds || [])];
                              if (!children.includes(session.id)) children.push(session.id);
                              return { ...s, childSessionIds: children, isRoot: true } as typeof s;
                            }
                            return s;
                          }),
                        }));
                        // Remove from overflow
                        setOverflowIds(prev => {
                          const next = new Set(prev);
                          next.delete(session.id);
                          return next;
                        });
                        setShowOverflow(false);
                        setActiveSession(session.id);
                        // Persist to backend in background
                        window.electronAPI.sessions.update(session.id, {
                          parentSessionId: rootId, isRoot: false, tabHidden: false,
                        } as any).catch((error) => {
                          console.warn('[ForkTabs] Failed to promote session to tab:', error);
                        });
                        const root = forkSiblings.find(f => f.id === rootId);
                        if (root) {
                          const children = [...(root.childSessionIds || [])];
                          if (!children.includes(session.id)) {
                            children.push(session.id);
                            window.electronAPI.sessions.update(rootId, {
                              childSessionIds: children, isRoot: true,
                            } as any).catch((error) => {
                              console.warn('[ForkTabs] Failed to update root tab children:', error);
                            });
                          }
                        }
                      }}
                      className="w-full h-8 text-left px-3 text-fg-2 hover:bg-[#1E1E1E] transition-colors flex items-center gap-2"
                    >
                      {isFork
                        ? <GitFork size={11} className="text-fg-4 flex-shrink-0" />
                        : <MessageSquare size={11} className="text-fg-4 flex-shrink-0" />
                      }
                      <span className="truncate flex-1">{getSessionDisplayName(session)}</span>
                      <PullRequestStatusIcon
                        sessionId={session.id}
                        branch={session.branch}
                        size={10}
                        interactive={false}
                      />
                      <span className="font-mono text-[10.5px] text-fg-5 flex-shrink-0">
                        {formatRelativeDate(session.updatedAt)}
                      </span>
                    </button>
                  );
                })}
              </>
            )}
          </div>,
          document.body
        )}
      </div>
    </div>
  );
}
