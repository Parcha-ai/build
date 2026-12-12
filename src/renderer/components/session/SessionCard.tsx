import React, { useState, useRef, useEffect, useMemo } from 'react';
import { Loader2, Play, Square, Trash2, GitBranch, GitFork, Server, Upload, Pencil, Star, Download, RefreshCw, LayoutGrid, Folder, X } from 'lucide-react';
import { useSessionStore } from '../../stores/session.store';
import { useUnreadStore } from '../../stores/unread.store';
import type { Session } from '../../../shared/types';
import { GSTACK_MODE_META } from '../../../shared/types';
import { getSessionDisplayName } from '../../utils/session-display';
import { harnessFromModel } from '../../../shared/utils/message-recovery';
import PullRequestStatusIcon from '../git/PullRequestStatusIcon';

// Format date as relative time (e.g., "2h ago", "3d ago", "Jan 15")
function formatRelativeDate(date: Date): string {
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return 'now';
  if (diffMins < 60) return `${diffMins}m`;
  if (diffHours < 24) return `${diffHours}h`;
  if (diffDays < 7) return `${diffDays}d`;

  // For older dates, show month and day
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

interface SessionCardProps {
  session: Session;
  isActive: boolean;
  onClick: () => void;
  isFork?: boolean;
  displayName?: string;
  /** Render as a project header row (folder/server icon, project rename + star). */
  projectHeader?: boolean;
  projectIsStarred?: boolean;
  projectStarSessionId?: string;
  onTeleportRequest?: (session: Session) => void;
  onDownload?: (session: Session) => void;
  /** Codex-style single-line row (project list): no branch line, dot only when live. */
  compact?: boolean;
  /** Compact only: icon at the row's left (e.g. chat bubble for pinned chats). */
  leadingIcon?: React.ReactNode;
  /** Compact only: left padding class for rows in the Captain tree (Captain row, nested crew row). */
  rowPaddingClass?: string;
}

export default function SessionCard({ session, isActive, onClick, isFork = false, displayName, onTeleportRequest, onDownload, compact = false, leadingIcon, rowPaddingClass, projectHeader = false, projectIsStarred, projectStarSessionId }: SessionCardProps) {
  const sessions = useSessionStore((s) => s.sessions);
  const startSession = useSessionStore((s) => s.startSession);
  const stopSession = useSessionStore((s) => s.stopSession);
  const deleteSession = useSessionStore((s) => s.deleteSession);
  const updateSession = useSessionStore((s) => s.updateSession);
  const addToCommandCenter = useSessionStore((s) => s.addToCommandCenter);
  const removeFromCommandCenter = useSessionStore((s) => s.removeFromCommandCenter);
  const commandCenterSessionIds = useSessionStore((s) => s.commandCenterSessionIds);
  const loadMessages = useSessionStore((s) => s.loadMessages);
  const activity = useSessionStore((s) => s.sessionActivity[session.id]);
  const isUnread = useUnreadStore((s) => Boolean(s.unread[session.id]));
  const isStarred = projectHeader ? (projectIsStarred ?? session.isStarred) : session.isStarred;
  const resolvedDisplayName = displayName || getSessionDisplayName(session);
  // Check if this session (or its root) is in the command center
  const isInCommandCenter = useMemo(() => {
    let rootId = session.id;
    let s = sessions.find(x => x.id === rootId);
    const seen = new Set<string>([rootId]);
    while (s?.parentSessionId && !seen.has(s.parentSessionId)) {
      rootId = s.parentSessionId;
      seen.add(rootId);
      s = sessions.find(x => x.id === rootId);
    }
    return commandCenterSessionIds.includes(rootId);
  }, [commandCenterSessionIds, session.id, sessions]);
  const [isRenaming, setIsRenaming] = useState(false);
  const [editedName, setEditedName] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  // Determine session type for icon display
  const isSSH = !!session.sshConfig;
  const isWorktree = isFork || session.isWorktree;

  const handleStart = (e: React.MouseEvent) => {
    e.stopPropagation();
    startSession(session.id);
  };

  const handleStop = (e: React.MouseEvent) => {
    e.stopPropagation();
    stopSession(session.id);
  };

  const handleDelete = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (confirm(`Delete session "${session.name}"?`)) {
      deleteSession(session.id);
    }
  };

  const handleTeleport = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (onTeleportRequest && !isSSH) {
      onTeleportRequest(session);
    }
  };

  const handleDownload = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (onDownload && isSSH) {
      onDownload(session);
    }
  };

  const handleReconnect = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!isSSH) return;

    try {
      // Reconnect via SSH service (disconnects and will reconnect on next start)
      const result = await window.electronAPI.ssh.reconnect(session.id);
      if (!result.success) {
        throw new Error(result.error || 'Reconnect failed');
      }

      // Stop the session
      await stopSession(session.id);

      // Small delay to ensure clean stop
      await new Promise(resolve => setTimeout(resolve, 500));

      // Restart the session
      await startSession(session.id);
      await loadMessages(session.id);
    } catch (error) {
      console.error('Failed to reconnect:', error);
    }
  };

  const handleCommandCenterToggle = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isInCommandCenter) {
      removeFromCommandCenter(session.id);
    } else {
      addToCommandCenter(session.id);
    }
  };

  const handleDoubleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    startRenaming();
  };

  const handleEditClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    startRenaming();
  };

  const handleStarToggle = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (projectHeader) {
      updateSession(projectStarSessionId || session.id, { projectStarredOverride: !isStarred });
      return;
    }
    if (isStarred) {
      updateSession(session.id, { isStarred: false, starredAt: undefined });
    } else {
      updateSession(session.id, { isStarred: true, starredAt: new Date() });
    }
  };

  const startRenaming = () => {
    setEditedName(resolvedDisplayName);
    setIsRenaming(true);
  };

  const saveRename = async () => {
    const trimmedName = editedName.trim();
    if (trimmedName && trimmedName !== resolvedDisplayName) {
      const updates: Partial<Session> = projectHeader ? { projectName: trimmedName, projectNameManuallySet: true } : {
        name: trimmedName,
        manualName: trimmedName,
        manuallyRenamedAt: new Date().toISOString(),
      };
      if (!projectHeader && (isFork || session.forkName)) {
        updates.forkName = trimmedName;
      }
      await updateSession(session.id, updates);
    }
    setIsRenaming(false);
  };

  const cancelRename = () => {
    setIsRenaming(false);
    setEditedName('');
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      saveRename();
    } else if (e.key === 'Escape') {
      cancelRename();
    }
  };

  // Focus input when entering rename mode
  useEffect(() => {
    if (isRenaming && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isRenaming]);

  // Periodic branch refresh for the active SSH session only.
  const refreshSessionBranch = useSessionStore((s) => s.refreshSessionBranch);
  useEffect(() => {
    if (!isSSH || !isActive) return;
    // Initial refresh
    refreshSessionBranch(session.id);
    const interval = setInterval(() => {
      refreshSessionBranch(session.id);
    }, 30000);
    return () => clearInterval(interval);
  }, [isSSH, isActive, session.id, refreshSessionBranch]);

  // Get the appropriate icon based on session type
  const getSessionIcon = () => {
    if (isSSH && isWorktree) {
      // SSH + Worktree: Show server with small fork indicator
      return (
        <div className="relative flex-shrink-0">
          <Server size={10} className="text-fg-4" />
          <GitFork size={6} className="absolute -bottom-0.5 -right-0.5 text-fg-3" />
        </div>
      );
    } else if (isSSH) {
      return <Server size={10} className="text-fg-4 flex-shrink-0" />;
    } else if (isWorktree) {
      return <GitFork size={10} className="text-fg-4 flex-shrink-0" />;
    } else {
      return <GitBranch size={10} className="text-fg-4 flex-shrink-0" />;
    }
  };

  const isAnimating =
    session.status === 'starting' ||
    session.status === 'stopping' ||
    session.status === 'creating';

  const harness = harnessFromModel(session.model);

  // Secondary line: status text wins over branch when something needs attention.
  const secondaryStatus =
    activity === 'waiting' ? 'Needs approval'
      : session.status === 'error' ? 'Error'
      : session.status === 'creating' ? 'Creating…'
      : session.status === 'starting' ? 'Starting…'
      : session.status === 'stopping' ? 'Stopping…'
      : null;

  // Repo path / remote only lives in the tooltip — keeps rows to two lines.
  const rowTooltip = [
    resolvedDisplayName,
    session.branch ? `branch: ${session.branch}` : null,
    isSSH
      ? `${session.sshConfig?.host ?? 'ssh'}:${session.sshConfig?.remoteWorkdir ?? ''}`
      : (session.worktreePath || session.repoPath || null),
  ].filter(Boolean).join('\n');

  // Graphite status dot: running = accent pulse, needs-you = amber halo,
  // failed = red disc, transitional = pulsing grey, idle = hollow ring.
  const renderStatusDot = () => {
    const dotTitle = isSSH ? 'SSH Session' : (isWorktree ? 'Worktree' : 'Project');
    if (session.status === 'error') {
      return (
        <span
          className="mt-[3px] -mx-[3.5px] w-3.5 h-3.5 flex-shrink-0 rounded-full flex items-center justify-center bg-[rgba(248,81,73,0.16)] text-diff-del"
          title={dotTitle}
        >
          <X size={9} strokeWidth={3} />
        </span>
      );
    }
    if (activity === 'waiting') {
      return (
        <span
          className="mt-1.5 w-[7px] h-[7px] flex-shrink-0 rounded-full bg-amber shadow-[0_0_0_3px_rgba(240,180,41,0.18)]"
          title={`${dotTitle} · Waiting for input`}
        />
      );
    }
    if (activity === 'active') {
      return (
        <span
          className="status-pulse mt-1.5 w-[7px] h-[7px] flex-shrink-0 rounded-full bg-accent"
          title={`${dotTitle} · Streaming...`}
        />
      );
    }
    if (isAnimating) {
      return (
        <span
          className="mt-1.5 w-[7px] h-[7px] flex-shrink-0 rounded-full bg-fg-4 animate-pulse"
          title={dotTitle}
        />
      );
    }
    return (
      <span
        className={`mt-1.5 w-[7px] h-[7px] flex-shrink-0 rounded-full ${
          session.status === 'running'
            ? 'shadow-[inset_0_0_0_1.5px_#A0A0A0]'
            : 'shadow-[inset_0_0_0_1.5px_#666666]'
        }`}
        title={dotTitle}
      />
    );
  };

  // Hover overlay — star + actions float over the row on hover
  const hoverActions = (
      <div className={`absolute right-1 hidden group-hover:flex group-focus-within:flex items-center gap-0.5 px-1 rounded-sm bg-claude-surface-hover shadow-[-8px_0_8px_#1E1E1E] ${compact ? 'top-1/2 -translate-y-1/2 py-0' : 'top-1 py-0.5'}`}>
        {compact && (
          <button
            onClick={handleEditClick}
            className="p-1 transition-colors hover:bg-[#262626] text-fg-4 hover:text-fg-2"
            title="Rename session"
          >
            <Pencil size={12} />
          </button>
        )}
        <button
          onClick={handleStarToggle}
          className={`p-1 transition-all ${
            isStarred
              ? 'text-amber hover:bg-amber/20'
              : 'text-fg-4 hover:text-fg-2 hover:bg-[#262626]'
          }`}
          title={isStarred ? `Unstar ${projectHeader ? 'project' : 'session'}` : `Star ${projectHeader ? 'project' : 'session'}`}
        >
          <Star size={12} fill={isStarred ? 'currentColor' : 'none'} />
        </button>
        {session.status === 'stopped' && (
          <button
            onClick={handleStart}
            className="p-1 transition-colors hover:bg-[#262626] text-diff-add"
            title="Start session"
          >
            <Play size={12} />
          </button>
        )}
        {session.status === 'running' && (
          <button
            onClick={handleStop}
            className="p-1 transition-colors hover:bg-[#262626] text-fg-3 hover:text-fg"
            title="Stop session"
          >
            <Square size={12} />
          </button>
        )}
        {!isSSH && onTeleportRequest && (
          <button
            onClick={handleTeleport}
            className="p-1 transition-colors hover:bg-[#262626] text-fg-4 hover:text-fg-2"
            title="Teleport to SSH remote"
          >
            <Upload size={12} />
          </button>
        )}
        {isSSH && (
          <button
            onClick={handleReconnect}
            className="p-1 transition-colors hover:bg-[#262626] text-fg-4 hover:text-fg-2"
            title="Reconnect SSH session"
          >
            <RefreshCw size={12} />
          </button>
        )}
        {isSSH && onDownload && (
          <button
            onClick={handleDownload}
            className="p-1 transition-colors hover:bg-[#262626] text-fg-4 hover:text-fg-2"
            title="Download to local folder"
          >
            <Download size={12} />
          </button>
        )}
        <button
          onClick={handleCommandCenterToggle}
          className={`p-1 transition-colors ${
            isInCommandCenter
              ? 'text-accent hover:bg-accent/20'
              : 'text-fg-4 hover:text-fg-2 hover:bg-[#262626]'
          }`}
          title={isInCommandCenter ? 'Remove from Command Center' : 'Add to Command Center'}
        >
          <LayoutGrid size={12} />
        </button>
        <button
          onClick={handleDelete}
          className="p-1 transition-colors hover:bg-diff-del/15 text-fg-4 hover:text-diff-del"
          title="Delete session"
        >
          <Trash2 size={12} />
        </button>
      </div>
  );

  if (compact) {
    // Codex-style right-side status glyph: spinner while working, amber dot when
    // it needs you, red ✕ on error. Idle rows show nothing.
    const statusGlyph = session.status === 'error' ? (
      <X size={11} strokeWidth={2.6} className="text-diff-del" aria-label="Error" />
    ) : activity === 'waiting' ? (
      <span className="w-[7px] h-[7px] rounded-full bg-amber shadow-[0_0_0_3px_rgba(240,180,41,0.18)]" aria-label="Needs you" />
    ) : activity === 'active' || isAnimating ? (
      <Loader2 size={11} strokeWidth={2.4} className="animate-spin text-accent" aria-label="Running" />
    ) : isUnread ? (
      <span className="w-[7px] h-[7px] rounded-full bg-accent" aria-label="Unread" />
    ) : null;
    return (
      <div
        onClick={onClick}
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData('text/session-id', session.id);
          e.dataTransfer.effectAllowed = 'copy';
        }}
        title={[rowTooltip, secondaryStatus].filter(Boolean).join('\n')}
        className={`relative h-7 pr-2 rounded-md flex items-center gap-1.5 cursor-pointer transition-colors group ${
          rowPaddingClass || (leadingIcon ? 'pl-2.5' : 'pl-8')
        } ${isActive ? 'bg-claude-surface-hover' : 'hover:bg-claude-surface-hover/60'}`}
        style={session.gstackMode && GSTACK_MODE_META[session.gstackMode]
          ? { boxShadow: `inset 2px 0 0 ${GSTACK_MODE_META[session.gstackMode].color}` }
          : undefined}
      >
        {leadingIcon && (
          <span className="w-[14px] mr-0.5 flex-shrink-0 flex items-center justify-center text-fg-4">{leadingIcon}</span>
        )}
        {isRenaming ? (
          <input
            ref={inputRef}
            type="text"
            value={editedName}
            onChange={(e) => setEditedName(e.target.value)}
            onBlur={saveRename}
            onKeyDown={handleKeyDown}
            className="flex-1 min-w-0 text-[14px] bg-ink-3 shadow-[inset_0_0_0_1px_rgb(var(--accent-rgb))] px-1 py-0.5 text-fg outline-none"
            onClick={(e) => e.stopPropagation()}
          />
        ) : (
          <span
            className={`min-w-0 truncate text-[14px] leading-[18px] ${
              activity === 'waiting' ? 'text-amber' : isActive || isUnread ? 'text-fg' : 'text-fg-2'
            } ${isUnread && !isActive ? 'font-medium' : ''}`}
            onDoubleClick={handleDoubleClick}
          >
            {resolvedDisplayName}
          </span>
        )}
        {harness !== 'claude' && !isRenaming && (
          <span className="flex-shrink-0 font-mono text-[10.5px] leading-none px-[5px] py-[2px] uppercase text-fg-3 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.16)]">
            {harness}
          </span>
        )}
        <span className="ml-auto flex-shrink-0 flex items-center gap-1.5">
          {statusGlyph}
          <PullRequestStatusIcon sessionId={session.id} branch={session.branch} size={10} />
          <span className="font-mono text-[11.5px] text-fg-5">
            {formatRelativeDate(new Date(session.updatedAt))}
          </span>
        </span>
        {hoverActions}
      </div>
    );
  }

  return (
    <div
      onClick={onClick}
      role="button"
      tabIndex={0}
      aria-current={isActive ? 'page' : undefined}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          onClick();
        }
      }}
      title={projectHeader ? `${session.sshConfig ? `${session.sshConfig.username}@${session.sshConfig.host}:${session.sshConfig.port || 22}:` : ''}${session.sshConfig?.remoteWorkdir || session.worktreePath || session.repoPath}` : rowTooltip}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData('text/session-id', session.id);
        e.dataTransfer.effectAllowed = 'copy';
      }}
      className={`relative px-2.5 py-2 rounded-md cursor-pointer transition-colors group ${
        isActive
          ? 'bg-claude-surface-hover'
          : 'hover:bg-claude-surface-hover/60'
      }`}
      style={{
        borderLeft: session.gstackMode && GSTACK_MODE_META[session.gstackMode]
          ? `2px solid ${GSTACK_MODE_META[session.gstackMode].color}`
          : '2px solid transparent',
      }}
    >
      <div className="flex items-start gap-2.5">
        {projectHeader ? (isSSH ? <Server size={14} className="flex-shrink-0 text-fg-4" /> : <Folder size={14} className="flex-shrink-0 text-fg-4" />) : renderStatusDot()}

        {/* Content — takes full width */}
        <div className="flex-1 min-w-0">
          {isRenaming ? (
            <input
              ref={inputRef}
              type="text"
              value={editedName}
              onChange={(e) => setEditedName(e.target.value)}
              onBlur={saveRename}
              onKeyDown={handleKeyDown}
              className="text-[14px] w-full bg-ink-3 shadow-[inset_0_0_0_1px_rgb(var(--accent-rgb))] px-1 py-0.5 text-fg outline-none"
              onClick={(e) => e.stopPropagation()}
            />
          ) : (
            <div className="flex items-center gap-1.5 group/name min-w-0">
              <h4
                className={`text-[14px] leading-[18px] ${projectHeader || isActive ? 'font-medium text-fg' : 'text-fg-2'} truncate cursor-text`}
                onDoubleClick={handleDoubleClick}
              >
                {resolvedDisplayName}
              </h4>
              {!projectHeader && harness !== 'claude' && (
                <span className="flex-shrink-0 font-mono text-[10.5px] leading-none px-[5px] py-[2px] uppercase text-fg-3 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.16)]">
                  {harness}
                </span>
              )}
              <button
                onClick={handleEditClick}
                className="opacity-0 group-hover/name:opacity-100 focus:opacity-100 p-0.5 hover:bg-[#262626] transition-opacity flex-shrink-0"
                style={{ borderRadius: 0 }}
                title="Rename session"
              >
                <Pencil size={10} className="text-fg-4" />
              </button>
            </div>
          )}
          <div className={`flex items-center gap-1.5 mt-0.5 h-4 text-[12.5px] min-w-0 ${activity === 'waiting' ? 'text-amber' : 'text-fg-3'}`}>
            {session.gstackMode && GSTACK_MODE_META[session.gstackMode] && (
              <span
                className="font-mono text-[10px] font-semibold px-1 flex-shrink-0"
                style={{ backgroundColor: GSTACK_MODE_META[session.gstackMode].color, color: '#0A0A0A' }}
              >
                {GSTACK_MODE_META[session.gstackMode].shortName}
              </span>
            )}
            {secondaryStatus ? (
              <span className="truncate">{secondaryStatus}</span>
            ) : (
              <>
                {(isSSH || isWorktree) && getSessionIcon()}
                <span className="font-mono text-[12px] truncate">
                  {session.branch}
                </span>
              </>
            )}
            <PullRequestStatusIcon sessionId={session.id} branch={session.branch} size={10} />
          </div>
        </div>
        <div className="flex items-center gap-1 flex-shrink-0 mt-0.5">
          {isStarred && <button onClick={handleStarToggle} className="text-amber/80 hover:text-amber" title={projectHeader ? 'Unstar project' : 'Unstar session'}><Star size={8} fill="currentColor" strokeWidth={0} /></button>}
          {!projectHeader && <span className="font-mono text-[11.5px] text-fg-4">{formatRelativeDate(new Date(session.updatedAt))}</span>}
        </div>
      </div>

      {hoverActions}
    </div>
  );
}
