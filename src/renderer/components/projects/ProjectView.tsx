import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Crown, MessagesSquare } from 'lucide-react';
import type { Session } from '../../../shared/types';
import type { AgentBusLogEntry, AgentBusMessageState, Project } from '../../../shared/types/workspace';
import { useDefaultCaptainModel } from '../../hooks/useDefaultCaptainModel';
import { captainLabel, captainModelFor, captainStateLabel, isCrewCaptain } from '../../../shared/utils/captain';
import { relativeTime } from '../../../shared/utils/factory-columns';
import { useCaptainStore } from '../../stores/captain.store';
import { formatModelLabel } from '../../../shared/utils/model-labels';
import { useSessionStore } from '../../stores/session.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import ChatContainer from '../chat/ChatContainer';
import { MainTopBarLeading, TOPBAR_HEIGHT_CLASS, dragStyle, noDragStyle, useTopBarControls } from '../layout/topbar';
import { AnchoredPopover, MenuItem } from './workspace-ui';

const SPLIT_KEY = 'grep-project-view-split';
const DEFAULT_SPLIT = 40;
const MIN_SPLIT = 26;
const MAX_SPLIT = 70;
const LOG_OPEN_KEY = 'grep-project-view-messages-open';
const EMPTY_LOG: AgentBusLogEntry[] = [];

export const CAPTAIN_STATE_TONE: Record<AgentBusMessageState, string> = {
  queued: 'text-amber',
  delivered: 'text-diff-add',
  failed: 'text-diff-del',
};

/** Collapsible captain <-> agent message log under the project board. */
export function CaptainMessageLog({ projectId, captainId }: { projectId: string; captainId?: string }) {
  const projectLog = useCaptainStore(useCallback((s) => s.logs[projectId] || EMPTY_LOG, [projectId]));
  // A mission Captain's view lists only its own messages, not the whole project's.
  const log = useMemo(
    () => (captainId ? projectLog.filter((e) => e.fromSessionId === captainId || e.toSessionId === captainId) : projectLog),
    [projectLog, captainId],
  );
  const load = useCaptainStore((s) => s.load);
  const [open, setOpen] = useState(() => {
    try { return localStorage.getItem(LOG_OPEN_KEY) !== 'false'; } catch { return true; }
  });
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => { void load(projectId); }, [projectId, load]);
  useEffect(() => {
    if (open && listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [open, log.length]);
  const toggle = () => setOpen((value) => {
    try { localStorage.setItem(LOG_OPEN_KEY, String(!value)); } catch { /* storage unavailable */ }
    return !value;
  });
  const queued = log.filter((e) => e.state === 'queued').length;
  return (
    <div className="flex flex-shrink-0 flex-col border-t border-line bg-ink-0" data-captain-log={projectId}>
      <button
        type="button"
        onClick={toggle}
        className="flex h-[34px] flex-shrink-0 items-center gap-2 px-4 text-left hover:bg-white/[0.03]"
        aria-expanded={open}
      >
        <MessagesSquare size={13} strokeWidth={1.8} className="text-fg-4" />
        <span className="text-[12.5px] font-medium text-fg-2">Messages</span>
        <span className="font-mono text-[11px] text-fg-5">{log.length}</span>
        {queued > 0 && <span className="text-[11px] text-amber">{queued} queued</span>}
        <div className="flex-1" />
        {open ? <ChevronDown size={13} className="text-fg-4" /> : <ChevronUp size={13} className="text-fg-4" />}
      </button>
      {open && (
        <div ref={listRef} className="max-h-[220px] min-h-[64px] overflow-y-auto px-2 pb-2">
          {log.length === 0 && (
            <div className="px-2 py-3 text-[12px] text-fg-5">No messages yet. When the Captain nudges a chat, it shows up here.</div>
          )}
          {log.map((entry) => (
            <div key={entry.id} className="flex gap-2.5 rounded-md px-2 py-1.5 hover:bg-white/[0.03]" data-captain-log-entry={entry.id} data-state={entry.state}>
              <span className="w-[34px] flex-shrink-0 pt-px text-right font-mono text-[10.5px] text-fg-5" title={new Date(entry.createdAt).toLocaleString()}>
                {relativeTime(entry.createdAt) || 'now'}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-1.5 text-[11.5px]">
                  <Crown size={10} className="flex-shrink-0 text-accent" />
                  <span className="truncate font-medium text-fg-2">{entry.fromTitle}</span>
                  <span className="text-fg-5">→</span>
                  <span className="truncate font-medium text-fg-2">{entry.toTitle}</span>
                  <span className={`ml-auto flex-shrink-0 text-[10.5px] ${CAPTAIN_STATE_TONE[entry.state]}`} title={entry.error}>
                    {captainStateLabel(entry.state)}
                  </span>
                </div>
                <div className="line-clamp-3 break-words text-[12px] leading-[17px] text-fg-3">{entry.text}</div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** The Captain chat's share of the window, as a percentage (side panel gets the rest). */
export function readSplit(): number {
  try {
    const value = Number(localStorage.getItem(SPLIT_KEY));
    return Number.isFinite(value) && value >= MIN_SPLIT && value <= MAX_SPLIT ? value : DEFAULT_SPLIT;
  } catch {
    return DEFAULT_SPLIT;
  }
}

/** "Captain model" picker: every harness model Build offers (Auto excluded — the Captain is a fixed role). */
export function CaptainModelMenu({
  project,
  anchor,
  onClose,
}: {
  project: Project;
  anchor: HTMLElement | null;
  onClose: () => void;
}) {
  const availableModels = useSessionStore((s) => s.availableModels);
  const loadAvailableModels = useSessionStore((s) => s.loadAvailableModels);
  const setCaptainModel = useWorkspaceStore((s) => s.setCaptainModel);
  const updateProject = useWorkspaceStore((s) => s.updateProject);
  const defaultCaptainModel = useDefaultCaptainModel();
  const current = captainModelFor(project, defaultCaptainModel);
  const watching = project.captainWatchesCrew !== false;
  useEffect(() => {
    if (availableModels.length === 0) void loadAvailableModels();
  }, [availableModels.length, loadAvailableModels]);
  const models = availableModels.filter((m) => m.id !== 'auto');
  return (
    <AnchoredPopover anchor={anchor} onClose={onClose} width={260}>
      <button
        type="button"
        role="switch"
        aria-checked={watching}
        onClick={() => { void updateProject(project.id, { captainWatchesCrew: !watching }); }}
        className="flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left hover:bg-white/[0.05]"
        data-captain-watch-toggle={watching ? 'on' : 'off'}
      >
        <span className="min-w-0 flex-1">
          <span className="block text-[12.5px] text-fg">Captain watches crew</span>
          <span className="block text-[11px] leading-[1.4] text-fg-4">Wakes when a chat finishes, errors, or waits on you, and reports only what needs you.</span>
        </span>
        <span className={`mt-0.5 flex h-[16px] w-[28px] flex-shrink-0 items-center rounded-full p-[2px] transition-colors ${watching ? 'bg-accent' : 'bg-white/[0.14]'}`}>
          <span className={`h-[12px] w-[12px] rounded-full bg-white transition-transform ${watching ? 'translate-x-[12px]' : ''}`} />
        </span>
      </button>
      <div className="mx-2 my-1 h-px bg-line" />
      <div className="px-2.5 pb-1 pt-1.5 text-[11px] uppercase tracking-[0.04em] text-fg-5">Captain model</div>
      <div className="max-h-[360px] overflow-y-auto">
        {models.length === 0 && <div className="px-2.5 py-1.5 text-[12px] text-fg-4">Loading models…</div>}
        {models.map((model) => (
          <MenuItem
            key={model.id}
            selected={model.id === current}
            onClick={() => { onClose(); void setCaptainModel(project.id, model.id); }}
            hint={model.id === current ? '✓' : undefined}
          >
            {model.name || formatModelLabel(model.id) || model.id}
          </MenuItem>
        ))}
      </div>
    </AnchoredPopover>
  );
}

/**
 * Project view: a Captain's chat. The Factory board and the agents opened from
 * it are tabs in the side panel (MainContent, CaptainSidePanel), ahead of any
 * browser tabs. The project's own Captain gets the whole project's board; a
 * mission Captain gets the board of its crew, the agents it started.
 */

export default function ProjectView({ session, project }: {
  session: Session;
  project: Project | undefined;
}) {
  const controls = useTopBarControls();
  const [modelAnchor, setModelAnchor] = useState<HTMLElement | null>(null);
  const defaultCaptainModel = useDefaultCaptainModel();
  const availableModels = useSessionStore((s) => s.availableModels);

  const mission = isCrewCaptain(session);

  const selectedModel = useSessionStore((s) => s.selectedModel[session.id]);
  const captainModel = mission
    ? (selectedModel && selectedModel !== 'auto' ? selectedModel : session.model && session.model !== 'auto' ? session.model : captainModelFor(project, defaultCaptainModel))
    : captainModelFor(project, defaultCaptainModel);
  const modelLabel = availableModels.find((m) => m.id === captainModel)?.name || formatModelLabel(captainModel) || captainModel;

  return (
    <div className="flex h-full min-h-0 flex-col" data-project-view={project?.id || ''}>
      <div
        className={`titlebar-drag-region ${TOPBAR_HEIGHT_CLASS} flex flex-shrink-0 items-center gap-3 border-b border-line bg-ink-0 pl-3 pr-3`}
        style={dragStyle}
      >
        <MainTopBarLeading />
        {/* Title group: it clips when a side panel leaves the Captain chat a narrow column. */}
        <div className="flex min-w-0 flex-1 items-center gap-3 overflow-hidden">
        <span className="min-w-0 flex-shrink truncate text-[13.5px] font-semibold text-fg" style={{ letterSpacing: '-0.02em' }}>
          {project?.name || 'Project'}
        </span>
        {project && mission && (
          <span
            className="flex h-[24px] min-w-0 items-center gap-1.5 rounded-[7px] px-2 text-[12px] text-fg-3"
            title="A Captain you started: it runs the agents it starts, in their own worktrees"
            data-mission-captain={session.id}
            data-captain-model={captainModel}
          >
            <Crown size={12} strokeWidth={1.9} className="flex-shrink-0 text-amber" />
            <span className="min-w-0 truncate">Captain · {captainLabel(session, 'New mission')}</span>
            <span className="flex-shrink-0 text-fg-5">· {modelLabel}</span>
          </span>
        )}
        {project && !mission && (
          <button
            type="button"
            onClick={(e) => setModelAnchor(modelAnchor ? null : e.currentTarget)}
            className="titlebar-no-drag flex h-[24px] min-w-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] px-2 text-[12px] text-fg-3 hover:bg-white/[0.06] hover:text-fg"
            style={noDragStyle}
            title="Model the Captain runs on"
            data-captain-model={captainModel}
          >
            <Crown size={12} strokeWidth={1.9} className="flex-shrink-0 text-accent" />
            <span className="min-w-0 truncate">Captain · {modelLabel}</span>
            <ChevronDown size={11} strokeWidth={2.2} className="text-fg-5" />
          </button>
        )}
        </div>
        <div className="titlebar-no-drag flex flex-shrink-0 items-center" style={noDragStyle}>{controls}</div>
      </div>

      <div className="flex min-h-0 flex-1 overflow-hidden" data-captain-chat>
        <ChatContainer session={session} />
      </div>

      {modelAnchor && project && (
        <CaptainModelMenu project={project} anchor={modelAnchor} onClose={() => setModelAnchor(null)} />
      )}
    </div>
  );
}
