import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Crown, Kanban, MessagesSquare, X } from 'lucide-react';
import type { Session } from '../../../shared/types';
import type { AgentBusLogEntry, AgentBusMessageState, Project } from '../../../shared/types/workspace';
import { useDefaultCaptainModel } from '../../hooks/useDefaultCaptainModel';
import { captainLabel, captainModelFor, captainStateLabel, distinctCrewName, isCrewCaptain } from '../../../shared/utils/captain';
import { harnessFromModel } from '../../../shared/utils/message-recovery';
import { getSessionDisplayName } from '../../utils/session-display';
import { FACTORY_TAB, closeCaptainTab, openCaptainTab, pruneCaptainTabs, readCaptainTabs, writeCaptainTabs, type CaptainTabs } from '../../utils/captain-tabs';
import HarnessIcon from '../brand/HarnessIcon';
import { relativeTime } from '../../../shared/utils/factory-columns';
import { useCaptainStore } from '../../stores/captain.store';
import { formatModelLabel } from '../../../shared/utils/model-labels';
import { useSessionStore } from '../../stores/session.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { useUIStore } from '../../stores/ui.store';
import { useEditorStore } from '../../stores/editor.store';
import { openLinkInAppBrowser } from '../../utils/open-link-in-browser';
import ChatContainer from '../chat/ChatContainer';
import FactoryBoard from '../factory/FactoryBoard';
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
function CaptainMessageLog({ projectId, captainId }: { projectId: string; captainId?: string }) {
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

function readSplit(): number {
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
 * Project view: a Captain's chat on the left, the Factory board on the right
 * (resizable split). The project's own Captain gets the whole project's board;
 * a mission Captain gets the board of its crew, the agents it started.
 *
 * Side panels work as in any chat (MainContent draws them to the right): with
 * the browser or another panel open, the Captain chat sits beside it and the
 * board is hidden (kept mounted) until the panel closes.
 */

/** One agent opened from the board, shown in the right side's tab. */
function AgentTabPane({ session }: { session: Session }) {
  const loadMessages = useSessionStore((s) => s.loadMessages);
  useEffect(() => {
    void loadMessages(session.id);
  }, [session.id, loadMessages]);
  return <ChatContainer session={session} />;
}

/** Factory first, then one tab per agent opened from it. */
function CaptainTabStrip({ state, sessions, onSelect, onClose }: {
  state: CaptainTabs;
  sessions: Session[];
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}) {
  const names = sessions.map(getSessionDisplayName);
  const tabClass = (active: boolean) =>
    `group flex h-[26px] min-w-0 max-w-[200px] flex-shrink items-center gap-1.5 rounded-[7px] px-2 text-[12px] transition-colors ${
      active ? 'bg-white/[0.08] text-fg' : 'text-fg-4 hover:bg-white/[0.04] hover:text-fg-2'
    }`;
  return (
    <div className="flex h-[36px] flex-shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-ink-0 px-2" role="tablist" data-captain-tabs>
      <button
        type="button"
        role="tab"
        aria-selected={state.active === FACTORY_TAB}
        onClick={() => onSelect(FACTORY_TAB)}
        className={`${tabClass(state.active === FACTORY_TAB)} flex-shrink-0`}
        data-captain-tab={FACTORY_TAB}
      >
        <Kanban size={12} strokeWidth={1.9} className="flex-shrink-0" />
        Factory
      </button>
      {sessions.map((s, index) => {
        const active = state.active === s.id;
        const label = distinctCrewName(names[index], names);
        return (
          <div
            key={s.id}
            role="tab"
            tabIndex={0}
            aria-selected={active}
            title={names[index]}
            onClick={() => onSelect(s.id)}
            onKeyDown={(e) => { if (e.key === 'Enter') onSelect(s.id); }}
            onAuxClick={(e) => { if (e.button === 1) onClose(s.id); }}
            className={`${tabClass(active)} cursor-pointer`}
            data-captain-tab={s.id}
          >
            <HarnessIcon harness={harnessFromModel(s.model)} size={11} />
            <span className="min-w-0 truncate">{label}</span>
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onClose(s.id); }}
              className={`-mr-1 flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-[4px] text-fg-5 hover:bg-white/[0.1] hover:text-fg ${active ? '' : 'opacity-0 group-hover:opacity-100'}`}
              aria-label={`Close ${names[index]}`}
              data-captain-tab-close={s.id}
            >
              <X size={11} strokeWidth={2.2} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** Close every side panel of the active chat, so the board shows again. */
function closeSidePanels(): void {
  const ui = useUIStore.getState();
  if (ui.isBrowserPanelOpen) ui.toggleBrowserPanel();
  if (ui.isGitPanelOpen) ui.toggleGitPanel();
  if (ui.isExtensionsPanelOpen) ui.toggleExtensionsPanel();
  if (ui.isPlanPanelOpen) ui.togglePlanPanel();
  if (ui.isHtmlPanelOpen) ui.toggleHtmlPanel();
  if (ui.isMarkdownPanelOpen) ui.toggleMarkdownPanel();
  if (ui.isDesignPanelOpen) ui.toggleDesignPanel();
  const editor = useEditorStore.getState();
  if (editor.isEditorOpen) editor.closeEditor();
}

export default function ProjectView({ session, project, sidePanelOpen = false }: {
  session: Session;
  project: Project | undefined;
  /** A side panel (browser, git, editor…) is open beside this view: the board steps aside. */
  sidePanelOpen?: boolean;
}) {
  const controls = useTopBarControls();
  const [split, setSplit] = useState(readSplit);
  const [resizing, setResizing] = useState(false);
  const [modelAnchor, setModelAnchor] = useState<HTMLElement | null>(null);
  const defaultCaptainModel = useDefaultCaptainModel();
  const containerRef = useRef<HTMLDivElement>(null);
  const availableModels = useSessionStore((s) => s.availableModels);

  const onResizeStart = useCallback((event: React.MouseEvent) => {
    event.preventDefault();
    setResizing(true);
    const onMove = (e: MouseEvent) => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect || rect.width === 0) return;
      const pct = ((e.clientX - rect.left) / rect.width) * 100;
      setSplit(Math.min(MAX_SPLIT, Math.max(MIN_SPLIT, pct)));
    };
    const onUp = () => {
      setResizing(false);
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      setSplit((value) => {
        try { localStorage.setItem(SPLIT_KEY, String(Math.round(value))); } catch { /* storage unavailable */ }
        return value;
      });
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }, []);

  const mission = isCrewCaptain(session);

  // Right side tabs: Factory first, then the agents opened from its cards.
  const [tabState, setTabState] = useState<CaptainTabs>(() => readCaptainTabs(session.id));
  const tabsFor = useRef(session.id);
  useEffect(() => {
    if (tabsFor.current === session.id) return;
    tabsFor.current = session.id;
    setTabState(readCaptainTabs(session.id));
  }, [session.id]);
  const updateTabs = useCallback((next: (prev: CaptainTabs) => CaptainTabs) => {
    setTabState((prev) => {
      const value = next(prev);
      if (value !== prev) writeCaptainTabs(session.id, value);
      return value;
    });
  }, [session.id]);
  const allSessions = useSessionStore((s) => s.sessions);
  const tabSessions = useMemo(
    () => tabState.tabs.map((id) => allSessions.find((s) => s.id === id)).filter((s): s is Session => Boolean(s)),
    [tabState.tabs, allSessions],
  );
  useEffect(() => {
    if (allSessions.length === 0) return;
    updateTabs((prev) => pruneCaptainTabs(prev, (id) => allSessions.some((s) => s.id === id)));
  }, [allSessions, updateTabs]);
  const openAgentTab = useCallback((id: string) => updateTabs((prev) => openCaptainTab(prev, id)), [updateTabs]);
  const closeAgentTab = useCallback((id: string) => updateTabs((prev) => closeCaptainTab(prev, id)), [updateTabs]);
  const activeAgent = tabState.active === FACTORY_TAB ? undefined : tabSessions.find((s) => s.id === tabState.active);
  // A PR link on a board card opens in the in-app browser, beside the Captain chat.
  const openLink = useCallback((url: string) => {
    void openLinkInAppBrowser(url, session.id, { forceInApp: true, newTab: true });
  }, [session.id]);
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
        {project && mission && !sidePanelOpen && (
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
        {project && !mission && !sidePanelOpen && (
          <button
            type="button"
            onClick={(e) => setModelAnchor(modelAnchor ? null : e.currentTarget)}
            className="titlebar-no-drag flex h-[24px] items-center gap-1.5 rounded-[7px] px-2 text-[12px] text-fg-3 hover:bg-white/[0.06] hover:text-fg"
            style={noDragStyle}
            title="Model the Captain runs on"
            data-captain-model={captainModel}
          >
            <Crown size={12} strokeWidth={1.9} className="text-accent" />
            Captain · {modelLabel}
            <ChevronDown size={11} strokeWidth={2.2} className="text-fg-5" />
          </button>
        )}
        </div>
        {sidePanelOpen && (
          <button
            type="button"
            onClick={closeSidePanels}
            className="titlebar-no-drag flex h-[24px] flex-shrink-0 items-center gap-1.5 rounded-[7px] px-2 text-[12px] text-fg-3 hover:bg-white/[0.06] hover:text-fg"
            style={noDragStyle}
            title="Close the side panel and show the board again"
            data-show-board
          >
            <Kanban size={12} strokeWidth={1.9} />
            Board
          </button>
        )}
        <div className="titlebar-no-drag flex flex-shrink-0 items-center" style={noDragStyle}>{controls}</div>
      </div>

      <div ref={containerRef} className={`flex min-h-0 flex-1 overflow-hidden ${resizing ? 'select-none' : ''}`}>
        <div
          className="flex min-w-0 overflow-hidden"
          style={sidePanelOpen ? { flexBasis: '100%', flexShrink: 1, flexGrow: 1 } : { flexBasis: `${split}%`, flexShrink: 0, flexGrow: 0 }}
          data-captain-chat
        >
          <ChatContainer session={session} />
        </div>
        <div
          className={`w-px flex-shrink-0 cursor-col-resize bg-line transition-colors hover:bg-accent/60 ${resizing ? 'bg-accent/60' : ''} ${sidePanelOpen ? 'hidden' : ''}`}
          onMouseDown={onResizeStart}
          role="separator"
          aria-orientation="vertical"
          title="Drag to resize"
        />
        <div className={`min-w-0 flex-1 flex-col overflow-hidden ${sidePanelOpen ? 'hidden' : 'flex'}`} data-project-board>
          {project ? (
            <>
              <CaptainTabStrip state={tabState} sessions={tabSessions} onSelect={openAgentTab} onClose={closeAgentTab} />
              {/* The board stays mounted behind an agent tab, so it keeps its scroll and filters. */}
              <div className={`min-h-0 flex-1 flex-col overflow-hidden ${activeAgent ? 'hidden' : 'flex'}`} data-captain-factory-pane>
                <div className="min-h-0 flex-1 overflow-hidden"><FactoryBoard projectId={project.id} captainId={mission ? session.id : undefined} onOpenLink={openLink} onOpenSession={openAgentTab} /></div>
                <CaptainMessageLog projectId={project.id} captainId={mission ? session.id : undefined} />
              </div>
              {activeAgent && (
                <div className="flex min-h-0 flex-1 overflow-hidden" data-captain-agent-pane={activeAgent.id}>
                  <AgentTabPane key={activeAgent.id} session={activeAgent} />
                </div>
              )}
            </>
          ) : <div className="flex h-full items-center justify-center text-[13px] text-fg-4">Project not found.</div>}
        </div>
      </div>

      {modelAnchor && project && (
        <CaptainModelMenu project={project} anchor={modelAnchor} onClose={() => setModelAnchor(null)} />
      )}
    </div>
  );
}
