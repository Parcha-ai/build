import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronRight, Folder, FolderX, MoreHorizontal, Pin, PinOff, SquarePen, Pencil, FolderOpen,
  CheckCheck, GitBranch, Server, Trash2, Loader2, Crown, History,
} from 'lucide-react';
import type { Session } from '../../../shared/types';
import type { Machine, MachineConnectionState, Project } from '../../../shared/types/workspace';
import { useWorkspaceStore, isRemoteMachine } from '../../stores/workspace.store';
import { useUnreadStore } from '../../stores/unread.store';
import { useSessionStore } from '../../stores/session.store';
import { AnchoredPopover, ConfirmDialog, ConnectionDot, MenuItem, connectionLabel } from './workspace-ui';
import { CaptainModelMenu } from './ProjectView';
import { captainModelFor, nestCrewUnderCaptains } from '../../../shared/utils/captain';
import { useDefaultCaptainModel } from '../../hooks/useDefaultCaptainModel';
import { formatModelLabel } from '../../../shared/utils/model-labels';
import { APP_NAME } from '../../../shared/constants/brand';

const PROJECT_SESSION_LIMIT = 5;
/** Crew rows shown under one Captain before "Show more". */
const CREW_LIMIT = 6;
const CREW_COLLAPSE_KEY = 'grep-captain-crew-collapsed';

function readCrewCollapse(): Record<string, boolean> {
  try {
    const parsed = JSON.parse(localStorage.getItem(CREW_COLLAPSE_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * One Captain in the sidebar tree: its crown row, then the agents it started,
 * indented under it along a guide line. The chevron in the gutter folds the crew.
 */
function CaptainNode({
  captainId, row, crew, isSessionActive, renderSession,
}: {
  captainId: string;
  /** The Captain's own row (crown + title). */
  row: React.ReactNode;
  crew: Session[];
  isSessionActive: (s: Session) => boolean;
  renderSession: ProjectRowProps['renderSession'];
}) {
  const [collapsed, setCollapsed] = useState(() => !!readCrewCollapse()[captainId]);
  const [showAll, setShowAll] = useState(false);
  const sessionActivity = useSessionStore((s) => s.sessionActivity);
  const toggle = (event: React.MouseEvent) => {
    event.stopPropagation();
    setCollapsed((value) => {
      const next = !value;
      try {
        const stored = readCrewCollapse();
        if (next) stored[captainId] = true; else delete stored[captainId];
        localStorage.setItem(CREW_COLLAPSE_KEY, JSON.stringify(stored));
      } catch { /* storage unavailable */ }
      return next;
    });
  };
  // Folded or cut short, the open chat and any agent that is working or waiting still show.
  const live = (s: Session) => isSessionActive(s) || sessionActivity[s.id] === 'active' || sessionActivity[s.id] === 'waiting';
  const head = collapsed ? [] : showAll ? crew : crew.slice(0, CREW_LIMIT);
  const shown = crew.filter((s) => head.includes(s) || live(s));
  const cut = !collapsed && crew.length > CREW_LIMIT;
  return (
    <div data-captain-node={captainId} data-crew-count={crew.length}>
      <div className="relative">
        {crew.length > 0 && (
          <button
            type="button"
            onClick={toggle}
            className="absolute left-[10px] top-1/2 z-10 flex h-[18px] w-[18px] -translate-y-1/2 items-center justify-center rounded-sm text-fg-5 hover:bg-[#262626] hover:text-fg"
            aria-expanded={!collapsed}
            aria-label={collapsed ? `Show crew (${crew.length})` : 'Hide crew'}
            title={collapsed ? `Show crew (${crew.length})` : 'Hide crew'}
            data-crew-toggle={captainId}
          >
            <ChevronRight size={11} strokeWidth={2.4} className={`transition-transform ${collapsed ? '' : 'rotate-90'}`} />
          </button>
        )}
        {row}
      </div>
      {(shown.length > 0 || cut) && (
        <div className="ml-[38px] mt-px flex flex-col gap-px border-l border-white/[0.09]" data-captain-crew={captainId}>
          {shown.map((s) => renderSession(s, { nested: true, siblings: crew }))}
          {cut && (
            <button
              onClick={() => setShowAll((v) => !v)}
              className="h-6 pl-3 pr-2.5 text-left rounded-md text-[12.5px] text-fg-5 hover:text-fg-2 hover:bg-claude-surface-hover transition-colors"
            >
              {showAll ? 'Show less' : `Show ${crew.length - CREW_LIMIT} more`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

const NO_CAPTAINS: Session[] = [];

interface ProjectRowProps {
  project: Project;
  machine?: Machine;
  state: MachineConnectionState;
  sessions: Session[];
  /** Mission Captains started in this project (newest first). */
  captains?: Session[];
  /** All sessions (incl. forks) belonging to the project, for "Mark all as read". */
  allSessionIds: string[];
  collapsed: boolean;
  containsActive: boolean;
  onToggle: () => void;
  isSessionActive: (s: Session) => boolean;
  /** `captain`: a mission Captain's crown row. `nested`: a chat in a Captain's crew. */
  renderSession: (s: Session, opts?: { nested?: boolean; captain?: boolean; siblings?: Session[] }) => React.ReactNode;
  /** Drag-to-reorder handlers for the header (supplied by the sidebar list). */
  dragProps?: React.HTMLAttributes<HTMLDivElement>;
  /** Show the drop line above this project. */
  dropBefore?: boolean;
  isDragging?: boolean;
}

export default function ProjectRow({
  project, machine, state, sessions, captains = NO_CAPTAINS, allSessionIds, collapsed, containsActive, onToggle, isSessionActive, renderSession,
  dragProps, dropBefore, isDragging,
}: ProjectRowProps) {
  const updateProject = useWorkspaceStore((s) => s.updateProject);
  const defaultCaptainModel = useDefaultCaptainModel();
  const removeProject = useWorkspaceStore((s) => s.removeProject);
  const revealProject = useWorkspaceStore((s) => s.revealProject);
  const requestChat = useWorkspaceStore((s) => s.requestChat);
  const startCaptain = useWorkspaceStore((s) => s.startCaptain);
  const editConnection = useWorkspaceStore((s) => s.editConnection);
  const unreadMap = useUnreadStore((s) => s.unread);
  const markManyRead = useUnreadStore((s) => s.markManyRead);
  const sessionActivity = useSessionStore((s) => s.sessionActivity);
  const openProjectView = useWorkspaceStore((s) => s.openProjectView);
  // Project view is up when the active chat is this project's Captain.
  const projectViewActive = useSessionStore((s) => !!project.captainSessionId && s.activeSessionId === project.captainSessionId);
  const [captainModelAnchor, setCaptainModelAnchor] = useState<HTMLElement | null>(null);
  const captainWorking = useSessionStore((s) => !!project.captainSessionId && !!s.isStreaming[project.captainSessionId]);
  const captainUnread = useUnreadStore((s) => !!project.captainSessionId && !!s.unread[project.captainSessionId]);
  const [opening, setOpening] = useState(false);
  const [startingCaptain, setStartingCaptain] = useState(false);

  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState(project.name);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [creating, setCreating] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hoverRect, setHoverRect] = useState<DOMRect | null>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const headerRef = useRef<HTMLDivElement>(null);

  const agentRun = !!project.repo || machine?.kind === 'agentrun';
  const remote = isRemoteMachine(machine) || project.machineId !== 'local';
  const machineName = machine?.displayName || (remote ? project.machineId.replace(/^ssh-(discovered|managed):/, '') : 'This Mac');

  const chatCount = sessions.length;
  const unreadCount = allSessionIds.filter((id) => unreadMap[id]).length;
  const activeCount = sessions.filter((s) => sessionActivity[s.id] === 'active').length;
  const waitingCount = sessions.filter((s) => sessionActivity[s.id] === 'waiting').length;

  // Chats a Captain started nest under that Captain; the rest are the project's loose chats.
  const { crewOf, loose } = useMemo(() => {
    const own: Session[] = project.captainSessionId
      ? [{ id: project.captainSessionId, role: 'captain' } as Session]
      : [];
    return nestCrewUnderCaptains([...own, ...captains], sessions);
  }, [project.captainSessionId, captains, sessions]);
  const ownCrew = (project.captainSessionId && crewOf.get(project.captainSessionId)) || NO_CAPTAINS;

  let visible = showAll ? loose : loose.slice(0, PROJECT_SESSION_LIMIT);
  if (!showAll) {
    const hiddenActive = loose.slice(PROJECT_SESSION_LIMIT).filter(isSessionActive);
    if (hiddenActive.length) visible = [...visible, ...hiddenActive];
  }

  const newChat = useCallback(async (runMode?: 'local' | 'worktree') => {
    if (creating) return;
    setCreating(true);
    setError(null);
    try {
      await requestChat(project, runMode);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  }, [requestChat, creating, project]);

  const newCaptain = useCallback(async () => {
    if (startingCaptain) return;
    setStartingCaptain(true);
    setError(null);
    try {
      await startCaptain(project.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingCaptain(false);
    }
  }, [startCaptain, startingCaptain, project.id]);

  const openView = useCallback(async () => {
    if (opening) return;
    setOpening(true);
    setError(null);
    try {
      await openProjectView(project.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setOpening(false);
    }
  }, [openProjectView, opening, project.id]);

  useEffect(() => { if (!renaming) setDraftName(project.name); }, [project.name, renaming]);
  useEffect(() => () => { if (hoverTimer.current) clearTimeout(hoverTimer.current); }, []);

  const commitRename = () => {
    const name = draftName.trim();
    setRenaming(false);
    if (name && name !== project.name) void updateProject(project.id, { name }).catch((e) => setError(String(e?.message || e)));
  };

  const onHeaderEnter = () => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(() => {
      if (headerRef.current) setHoverRect(headerRef.current.getBoundingClientRect());
    }, 650);
  };
  const onHeaderLeave = () => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    setHoverRect(null);
  };

  const stats = [
    machineName,
    `${chatCount} chat${chatCount === 1 ? '' : 's'}`,
    activeCount ? `${activeCount} active` : null,
    unreadCount ? `${unreadCount} unread` : null,
    waitingCount ? `${waitingCount} waiting` : null,
  ].filter(Boolean).join(' · ');

  const menuOpen = !!menuAnchor;
  const closeMenu = () => setMenuAnchor(null);

  return (
    <div className={`relative ${project.missing || isDragging ? 'opacity-50' : ''}`}>
      {dropBefore && <div className="pointer-events-none absolute -top-px left-2 right-2 h-0.5 rounded-full bg-accent" />}
      <div
        ref={headerRef}
        onMouseEnter={onHeaderEnter}
        onMouseLeave={onHeaderLeave}
        draggable={!renaming && !!dragProps}
        {...(renaming ? {} : dragProps)}
        className={`group/project relative h-8 flex items-center rounded-md hover:bg-claude-surface-hover transition-colors ${menuOpen || projectViewActive ? 'bg-claude-surface-hover' : ''}`}
      >
        {renaming ? (
          <div className="h-full flex-1 min-w-0 pl-2.5 pr-1 flex items-center gap-2">
            <Folder size={14} strokeWidth={1.8} className="flex-shrink-0 text-fg-4" />
            <input
              autoFocus
              value={draftName}
              onChange={(e) => setDraftName(e.target.value)}
              onBlur={commitRename}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitRename();
                if (e.key === 'Escape') { e.stopPropagation(); setRenaming(false); setDraftName(project.name); }
              }}
              className="flex-1 min-w-0 h-6 px-1.5 rounded-sm bg-ink-3 text-[14px] text-fg shadow-[inset_0_0_0_1px_rgb(var(--accent-rgb)/0.6)] focus:outline-none"
            />
          </div>
        ) : (
          <div className="h-full flex-1 min-w-0 pl-1 pr-1 flex items-center gap-1 text-left">
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onToggle(); }}
              className="relative w-[22px] h-[22px] flex-shrink-0 flex items-center justify-center rounded-sm text-fg-4 hover:text-fg"
              aria-expanded={!collapsed}
              aria-label={collapsed ? `Expand ${project.name}` : `Collapse ${project.name}`}
              data-project-toggle={project.id}
            >
              {project.missing
                ? <FolderX size={14} strokeWidth={1.8} className="group-hover/project:opacity-0 transition-opacity" />
                : <Folder size={14} strokeWidth={1.8} className="group-hover/project:opacity-0 transition-opacity" />}
              <ChevronRight
                size={13}
                strokeWidth={2.2}
                className={`absolute opacity-0 group-hover/project:opacity-100 transition-all ${collapsed ? '' : 'rotate-90'}`}
              />
            </button>
            <button
              type="button"
              onClick={() => { if (agentRun) onToggle(); else void openView(); }}
              onDoubleClick={() => setRenaming(true)}
              className="h-full flex-1 min-w-0 flex items-center gap-2 text-left"
              title={agentRun ? project.repo : `Open ${project.name}: Captain + board`}
              data-project-open={project.id}
            >
            <span className={`min-w-0 truncate text-[14px] ${projectViewActive || containsActive ? 'text-fg' : 'text-fg-2'} ${projectViewActive ? 'font-medium' : ''}`}>{project.name}</span>
            {opening && <Loader2 size={11} className="flex-shrink-0 animate-spin text-fg-4" />}
            {collapsed && (unreadCount > 0 || waitingCount > 0) && (
              <span className={`w-[6px] h-[6px] flex-shrink-0 rounded-full ${waitingCount > 0 ? 'bg-amber' : 'bg-accent'}`} />
            )}
            {remote && (
              <span className="min-w-0 flex-shrink flex items-center gap-1.5 text-[13px] text-fg-5 group-hover/project:hidden">
                <span className="truncate">{machineName}</span>
                <ConnectionDot state={state} />
              </span>
            )}
            </button>
          </div>
        )}
        {!renaming && (
          <div className={`flex-shrink-0 items-center gap-px pr-1 ${menuOpen || creating || startingCaptain ? 'flex' : 'hidden group-hover/project:flex'}`}>
            <button
              onClick={(e) => { e.stopPropagation(); setHoverRect(null); setMenuAnchor(menuOpen ? null : e.currentTarget); }}
              className="w-6 h-6 flex items-center justify-center rounded-sm hover:bg-[#262626] text-fg-4 hover:text-fg"
              title="Project actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
            >
              <MoreHorizontal size={14} />
            </button>
            {!agentRun && (
              <button
                onClick={(e) => { e.stopPropagation(); setHoverRect(null); void newCaptain(); }}
                disabled={project.missing}
                className="w-6 h-6 flex items-center justify-center rounded-sm hover:bg-[#262626] text-fg-4 hover:text-amber disabled:opacity-40"
                title={`Start a Captain in ${project.name}: give it a goal and it runs its own agents in worktrees`}
                data-start-captain={project.id}
              >
                {startingCaptain ? <Loader2 size={13} className="animate-spin" /> : <Crown size={13} strokeWidth={1.8} />}
              </button>
            )}
            <button
              onClick={(e) => { e.stopPropagation(); void newChat('local'); }}
              disabled={project.missing}
              className="w-6 h-6 flex items-center justify-center rounded-sm hover:bg-[#262626] text-fg-4 hover:text-fg disabled:opacity-40"
              title={`Start new chat in ${project.name}`}
            >
              {creating ? <Loader2 size={13} className="animate-spin" /> : <SquarePen size={13} strokeWidth={1.8} />}
            </button>
          </div>
        )}
      </div>

      {error && (
        <div className="mx-2.5 mb-1 px-2 py-1 rounded-md text-[12.5px] text-diff-del-text bg-[rgba(248,81,73,0.09)] flex items-start gap-2">
          <span className="flex-1 min-w-0 break-words">{error}</span>
          <button className="text-fg-4 hover:text-fg" onClick={() => setError(null)}>×</button>
        </div>
      )}

      {menuOpen && (
        <AnchoredPopover anchor={menuAnchor} onClose={closeMenu} width={220}>
          <MenuItem
            icon={project.pinned ? <PinOff size={13} /> : <Pin size={13} />}
            onClick={() => { closeMenu(); void updateProject(project.id, { pinned: !project.pinned }); }}
          >
            {project.pinned ? 'Unpin' : 'Pin'}
          </MenuItem>
          {!agentRun && <>
            <MenuItem icon={<Crown size={13} />} onClick={() => { closeMenu(); void openView(); }} disabled={project.missing}>
              Open project Captain
            </MenuItem>
            <MenuItem icon={<Crown size={13} className="text-amber" />} onClick={() => { closeMenu(); void newCaptain(); }} disabled={project.missing}>
              Start a Captain
            </MenuItem>
            <MenuItem
              icon={<Crown size={13} className="opacity-60" />}
              hint={formatModelLabel(captainModelFor(project, defaultCaptainModel)) || captainModelFor(project, defaultCaptainModel)}
              onClick={() => { const anchor = menuAnchor; closeMenu(); setCaptainModelAnchor(anchor); }}
            >
              Captain model
            </MenuItem>
          </>}
          <div className="build-composer-menu-divider" />
          <MenuItem icon={<Pencil size={13} />} onClick={() => { closeMenu(); setRenaming(true); }}>Rename</MenuItem>
          {!remote && (
            <MenuItem icon={<FolderOpen size={13} />} onClick={() => { closeMenu(); void revealProject(project.id); }} disabled={project.missing}>
              Reveal in Finder
            </MenuItem>
          )}
          <MenuItem
            icon={<CheckCheck size={13} />}
            disabled={unreadCount === 0}
            onClick={() => { closeMenu(); markManyRead(allSessionIds); }}
          >
            Mark all as read
          </MenuItem>
          <div className="build-composer-menu-divider" />
          <MenuItem icon={<SquarePen size={13} />} onClick={() => { closeMenu(); void newChat('local'); }} disabled={project.missing}>
            New chat
          </MenuItem>
          {agentRun && machine?.serverId && <MenuItem icon={<History size={13} />} onClick={() => {
            closeMenu();
            useWorkspaceStore.getState().setAgentRunChat({ machine, existing: true });
          }}>Open existing chat on server…</MenuItem>}
          {!agentRun && <MenuItem icon={<GitBranch size={13} />} onClick={() => { closeMenu(); void newChat('worktree'); }} disabled={project.missing}>
            New chat in worktree
          </MenuItem>}
          {remote && (
            <MenuItem icon={<Server size={13} />} onClick={() => { closeMenu(); editConnection(project.machineId); }}>
              Edit connection…
            </MenuItem>
          )}
          <div className="build-composer-menu-divider" />
          <MenuItem icon={<Trash2 size={13} />} danger onClick={() => { closeMenu(); setConfirmRemove(true); }}>
            Remove project
          </MenuItem>
        </AnchoredPopover>
      )}

      {captainModelAnchor && (
        <CaptainModelMenu project={project} anchor={captainModelAnchor} onClose={() => setCaptainModelAnchor(null)} />
      )}

      {confirmRemove && (
        <ConfirmDialog
          title={`Remove ${project.name}?`}
          body={`This only removes the project from ${APP_NAME}. Files and existing chats won't be deleted.`}
          confirmLabel="Remove project"
          danger
          onCancel={() => setConfirmRemove(false)}
          onConfirm={() => { setConfirmRemove(false); void removeProject(project.id).catch((e) => setError(String(e?.message || e))); }}
        />
      )}

      {hoverRect && !menuOpen && !renaming && createPortal(
        <div
          className="fixed z-[55] w-[260px] p-3 rounded-lg bg-ink-3 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1),0_16px_40px_rgba(0,0,0,0.45)] font-sans pointer-events-none"
          style={{ top: Math.min(hoverRect.top, window.innerHeight - 140), left: hoverRect.right + 8 }}
        >
          <div className="flex items-center gap-2">
            <Folder size={13} className="text-fg-4" />
            <span className="flex-1 min-w-0 truncate text-[14px] font-semibold text-fg">{project.name}</span>
            {project.pinned && <Pin size={11} className="text-fg-4" />}
          </div>
          <div className="mt-1.5 text-[13px] text-fg-3">{stats}</div>
          {remote && (
            <div className="mt-1 flex items-center gap-1.5 text-[13px] text-fg-4">
              <ConnectionDot state={state} />
              {connectionLabel(state)}
            </div>
          )}
          <div className="mt-1.5 font-mono text-[12px] text-fg-5 break-all">{project.repo ?? project.path}</div>
          {project.missing && <div className="mt-1.5 text-[13px] text-amber">Folder not found</div>}
        </div>,
        document.body,
      )}

      {!collapsed && (
        <div className="flex flex-col gap-px mt-px mb-1.5">
          {project.captainSessionId && (
            <CaptainNode
              captainId={project.captainSessionId}
              crew={ownCrew}
              isSessionActive={isSessionActive}
              renderSession={renderSession}
              row={(
                <button
                  type="button"
                  onClick={() => { void openView(); }}
                  className={`group h-7 w-full pl-8 pr-2.5 flex items-center gap-2 rounded-md text-left text-[14px] transition-colors ${
                    projectViewActive ? 'bg-claude-surface-hover text-fg' : 'text-fg-2 hover:text-fg hover:bg-claude-surface-hover'
                  }`}
                  title={`Captain of ${project.name}: coordinates this project's chats`}
                  data-captain-row={project.id}
                >
                  <Crown size={13} strokeWidth={2.2} className="shrink-0 text-amber" />
                  <span className="truncate flex-1">Captain</span>
                  {captainWorking && <Loader2 size={12} className="shrink-0 animate-spin text-fg-4" />}
                  {!captainWorking && captainUnread && <span className="shrink-0 w-1.5 h-1.5 rounded-full bg-accent" />}
                </button>
              )}
            />
          )}
          {captains.map((captain) => (
            <CaptainNode
              key={captain.id}
              captainId={captain.id}
              crew={crewOf.get(captain.id) || NO_CAPTAINS}
              isSessionActive={isSessionActive}
              renderSession={renderSession}
              row={renderSession(captain, { captain: true })}
            />
          ))}
          {visible.map((s) => renderSession(s))}
          {loose.length > PROJECT_SESSION_LIMIT && (
            <button
              onClick={() => setShowAll((v) => !v)}
              className="h-7 pl-8 pr-2.5 text-left rounded-md text-[13px] text-fg-4 hover:text-fg-2 hover:bg-claude-surface-hover transition-colors"
            >
              {showAll ? 'Show less' : 'Show more'}
            </button>
          )}
          {sessions.length === 0 && captains.length === 0 && (
            <div className="h-7 pl-8 flex items-center text-[13px] text-fg-5">
              {project.missing ? 'Folder not found' : 'No chats'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
