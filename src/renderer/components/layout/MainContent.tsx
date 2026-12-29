import { useWorkspaceNotice } from '../../hooks/useWorkspaceNotice';
import React, { useState, useCallback, useEffect, useMemo } from 'react';
import { useSessionStore } from '../../stores/session.store';
import { useUIStore } from '../../stores/ui.store';
import { useEditorStore } from '../../stores/editor.store';
import ChatContainer from '../chat/ChatContainer';
import ForkTabs, { SESSION_TAB_DRAG_TYPE } from '../chat/ForkTabs';
import TerminalContainer, { TerminalTabs } from '../terminal/TerminalContainer';
import { useTerminalStore } from '../../stores/terminal.store';
import BrowserPreview from '../preview/BrowserPreview';
import BrowserSessionTab from '../preview/BrowserSessionTab';
import BrowserPreviewBoundary from '../preview/BrowserPreviewBoundary';
import HtmlArtifactPanel from '../preview/HtmlArtifactPanel';
import MarkdownResponsePanel from '../preview/MarkdownResponsePanel';
import GitExplorer from '../git/GitExplorer';
import EditorPanel from '../editor/EditorPanel';
import ExtensionsExplorer from '../extensions/ExtensionsExplorer';
import PlanPanel from '../plan/PlanPanel';
import DesignPanel from '../design/DesignPanel';
import SetupProgress from '../session/SetupProgress';
import CommandCenterGrid from '../command-center/CommandCenterGrid';
import AgentView from '../agent-view/AgentView';
import FactoryBoard from '../factory/FactoryBoard';
import { CaptainSideContent, CaptainSideTabs } from '../projects/CaptainSidePanel';
import { useCaptainTabs, useCaptainTabsStore } from '../../stores/captain-tabs.store';
import { FACTORY_TAB, PANELS_TAB } from '../../utils/captain-tabs';
import ProjectView, { readSplit as readCaptainSplit } from '../projects/ProjectView';
import { isCaptainSession } from '../../../shared/utils/captain';
import { useWorkspaceStore } from '../../stores/workspace.store';
import TasksWorkspace from '../tasks/TasksWorkspace';
import JobRoomPanel from '../managed-work/JobRoomPanel';
import EmptyState from './EmptyState';
import SidePanelAddMenu from './SidePanelAddMenu';
import { X, GripVertical, GripHorizontal, Smartphone, Monitor, ArrowLeft, Plus } from 'lucide-react';
import { getSessionDisplayName } from '../../utils/session-display';
import { getBrowserPartitionId } from '../../../shared/utils/browser-partition';
import { MainTopBarLeading, useTopBarControls, useSidePanelMenu, dragStyle, noDragStyle, TOPBAR_HEIGHT_CLASS } from './topbar';

/** Main-column top row for non-chat views (Command Center, Agent view, setup). */
function GenericTopBar({ title }: { title: string }) {
  const controls = useTopBarControls();
  return (
    <div
      className={`titlebar-drag-region ${TOPBAR_HEIGHT_CLASS} flex flex-shrink-0 items-center gap-3 border-b border-line bg-ink-0 pl-3 pr-3`}
      style={dragStyle}
    >
      <MainTopBarLeading />
      <span className="min-w-0 flex-1 truncate text-[13.5px] font-semibold text-fg" style={{ letterSpacing: '-0.02em' }}>{title}</span>
      <div className="titlebar-no-drag flex items-center" style={noDragStyle}>{controls}</div>
    </div>
  );
}

const PRIMARY_MODIFIER_KEY: 'metaKey' | 'ctrlKey' = /mac/i.test(navigator.platform) ? 'metaKey' : 'ctrlKey';

function WorkspaceNotice({ message }: { message: React.ReactNode }) {
  return <div role="status" className="flex h-full items-center justify-center px-6 text-center text-[13px] text-fg-4 break-words">{message}</div>;
}

export default function MainContent() {
  const extensionsNotice = useWorkspaceNotice('extensions');

  const sidePanelMenu = useSidePanelMenu();
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const sessions = useSessionStore((s) => s.sessions);
  const setActiveSession = useSessionStore((s) => s.setActiveSession);
  const activeSetupProgress = useSessionStore(useCallback(
    (s) => activeSessionId ? s.setupProgress[activeSessionId] || null : null,
    [activeSessionId],
  ));
  const isTerminalPanelOpen = useUIStore((s) => s.isTerminalPanelOpen);
  const isBrowserPanelOpen = useUIStore((s) => s.isBrowserPanelOpen);
  const isGitPanelOpen = useUIStore((s) => s.isGitPanelOpen);
  const gitNotice = useWorkspaceNotice('git', isGitPanelOpen);
  const isExtensionsPanelOpen = useUIStore((s) => s.isExtensionsPanelOpen);
  const isPlanPanelOpen = useUIStore((s) => s.isPlanPanelOpen);
  const isHtmlPanelOpen = useUIStore((s) => s.isHtmlPanelOpen);
  const isMarkdownPanelOpen = useUIStore((s) => s.isMarkdownPanelOpen);
  const isDesignPanelOpen = useUIStore((s) => s.isDesignPanelOpen);
  const sessionDesignTakeover = useUIStore((s) => s.sessionDesignTakeover);
  const sessionDesignPanels = useUIStore((s) => s.sessionDesignPanels);
  const setDesignTakeover = useUIStore((s) => s.setDesignTakeover);
  const toggleBrowserPanel = useUIStore((s) => s.toggleBrowserPanel);
  const toggleTerminalPanel = useUIStore((s) => s.toggleTerminalPanel);
  const openTerminal = useTerminalStore((s) => s.open);
  const setTerminalFront = useTerminalStore((s) => s.setFront);
  const terminalFront = useTerminalStore((s) => (activeSessionId ? s.bySession[activeSessionId]?.front ?? true : true));
  const toggleGitPanel = useUIStore((s) => s.toggleGitPanel);
  const toggleExtensionsPanel = useUIStore((s) => s.toggleExtensionsPanel);
  const splitRatio = useUIStore((s) => s.splitRatio);
  const panelSplitPercent = useUIStore((s) => s.panelSplitPercent);
  const setPanelSplitPercent = useUIStore((s) => s.setPanelSplitPercent);
  const viewportMode = useUIStore((s) => s.viewportMode);
  const toggleViewportMode = useUIStore((s) => s.toggleViewportMode);
  const mobileBrowserHeight = useUIStore((s) => s.mobileBrowserHeight);
  const setMobileBrowserHeight = useUIStore((s) => s.setMobileBrowserHeight);
  const browserTabs = useUIStore((s) => s.browserTabs);
  const activeBrowserTabIdsByPartition = useUIStore((s) => s.activeBrowserTabIdsByPartition);
  const sessionSplitPaneIds = useUIStore((s) => s.sessionSplitPaneIds);
  const setSessionSplitPane = useUIStore((s) => s.setSessionSplitPane);
  const createBrowserTab = useUIStore((s) => s.createBrowserTab);
  const setActiveBrowserTab = useUIStore((s) => s.setActiveBrowserTab);
  const updateBrowserTabUrl = useUIStore((s) => s.updateBrowserTabUrl);
  const isCommandCenterActive = useUIStore((s) => s.isCommandCenterActive);
  const commandCenterFocusedSessionId = useUIStore((s) => s.commandCenterFocusedSessionId);
  const setCommandCenterFocusedSession = useUIStore((s) => s.setCommandCenterFocusedSession);
  const isAgentViewActive = useUIStore((s) => s.isAgentViewActive);
  const isFactoryActive = useUIStore((s) => s.isFactoryActive);
  const isTasksViewActive = useUIStore((s) => s.isTasksViewActive);
  const agentViewSelectedSessionId = useUIStore((s) => s.agentViewSelectedSessionId);
  const isEditorOpen = useEditorStore((s) => s.isEditorOpen);
  const closeEditor = useEditorStore((s) => s.closeEditor);
  const terminalNotice = useWorkspaceNotice('terminal', isTerminalPanelOpen);
  const filesNotice = useWorkspaceNotice('files', isEditorOpen);
  const [isPanelResizing, setIsPanelResizing] = useState(false);
  const [isMobileBrowserResizing, setIsMobileBrowserResizing] = useState(false);
  const [isSessionSplitDropActive, setIsSessionSplitDropActive] = useState(false);
  const chatSplitAreaRef = React.useRef<HTMLDivElement>(null);
  const panelRowRef = React.useRef<HTMLDivElement>(null);
  const previousPrimarySessionIdRef = React.useRef<string | null>(null);

  // Intercept Cmd+R to ALWAYS prevent app reload, and refresh browser if panel is open
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e[PRIMARY_MODIFIER_KEY] && e.key === 'r') {
        // Always prevent Electron's default app reload
        e.preventDefault();
        e.stopPropagation();

        const sessionState = useSessionStore.getState();
        const uiState = useUIStore.getState();
        const selectedSession = sessionState.sessions.find((session) => session.id === sessionState.activeSessionId);
        const partitionId = selectedSession
          ? getBrowserPartitionId(selectedSession.id, sessionState.sessions)
          : null;
        const activeBrowserTab = partitionId
          ? uiState.browserTabs.find((tab) => tab.id === uiState.activeBrowserTabIdsByPartition[partitionId])
          : null;
        if (isBrowserPanelOpen && activeBrowserTab) {
          window.dispatchEvent(new CustomEvent('grep-browser-refresh', {
            detail: { sessionId: activeBrowserTab.ownerSessionId, browserTabId: activeBrowserTab.id }
          }));
        }
        // Otherwise, just do nothing (CMD+R is disabled)
      }
    };

    // Use capture phase to intercept before Electron's default handler
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isBrowserPanelOpen]);

  const activeSession = sessions.find((s) => s.id === activeSessionId);
  const [isJobRoomOpen, setIsJobRoomOpen] = useState(false);
  const managedRootId = activeSession?.parentSessionId || activeSession?.id || '';
  const managedAgents = managedRootId
    ? sessions.filter(session => session.id === managedRootId || session.parentSessionId === managedRootId)
    : [];
  const chatTargetSessionId = isCommandCenterActive
    ? commandCenterFocusedSessionId
    : isAgentViewActive
      ? agentViewSelectedSessionId
      : activeSessionId;
  const chatTargetSession = chatTargetSessionId
    ? sessions.find((s) => s.id === chatTargetSessionId) || null
    : null;
  const artifactTargetSessionId = chatTargetSessionId;
  const isSessionSetup = activeSession?.status === 'setup' || activeSetupProgress?.status === 'running';
  // Project view = the active chat is a project's Captain (and no other
  // full-width view is up): Captain chat on the left, project board on the right.
  const isProjectViewActive = isCaptainSession(activeSession)
    && !isFactoryActive && !isAgentViewActive && !isCommandCenterActive && !isSessionSetup;
  const projectViewProject = useWorkspaceStore(useCallback(
    (s) => (isProjectViewActive && activeSession?.projectId
      ? s.snapshot?.projects.find((p) => p.id === activeSession.projectId)
      : undefined),
    [isProjectViewActive, activeSession?.projectId],
  ));

  // Captain screen side panel tabs (Factory, opened agents) ahead of browser tabs.
  const captainSideId = isProjectViewActive && projectViewProject && activeSession ? activeSession.id : null;
  const captainTabs = useCaptainTabs(captainSideId);
  const selectCaptainTab = useCaptainTabsStore((s) => s.select);
  // The Factory board is a full-width overview: side panels (browser, git, editor…) are hidden
  // behind it. The project view (Captain mode) keeps them: with a panel open, the Captain chat
  // sits beside it like any chat and the board steps aside until the panel closes.
  const isOverviewActive = isFactoryActive;

  // When Command Center is deactivated, restore activeSessionId from the last focused cell
  const prevCommandCenterActive = React.useRef(isCommandCenterActive);
  useEffect(() => {
    if (prevCommandCenterActive.current && !isCommandCenterActive && commandCenterFocusedSessionId) {
      setActiveSession(commandCenterFocusedSessionId);
    }
    prevCommandCenterActive.current = isCommandCenterActive;
  }, [isCommandCenterActive, commandCenterFocusedSessionId, setActiveSession]);

  // In Command Center mode, browser opens as a separate Electron window
  useEffect(() => {
    if (isCommandCenterActive && isBrowserPanelOpen) {
      window.electronAPI?.app.openBrowserWindow();
    }
  }, [isCommandCenterActive, isBrowserPanelOpen]);

  // Listen for browser window being closed externally
  useEffect(() => {
    if (!window.electronAPI?.app.onBrowserWindowClosed) return;
    const unsubscribe = window.electronAPI.app.onBrowserWindowClosed(() => {
      // Don't close the browser panel state — just let the window close
      // User can reopen with the browser button
    });
    return unsubscribe;
  }, []);

  const mountedBrowserTabs = useMemo(() => browserTabs.filter((tab) => (
    sessions.some((session) => session.id === tab.ownerSessionId)
  )), [browserTabs, sessions]);
  const activeBrowserPartitionId = useMemo(() => (
    chatTargetSession ? getBrowserPartitionId(chatTargetSession.id, sessions) : null
  ), [chatTargetSession, sessions]);
  const browserTabsForPartition = useMemo(() => mountedBrowserTabs.filter((tab) => (
    tab.partitionId === activeBrowserPartitionId
  )), [activeBrowserPartitionId, mountedBrowserTabs]);
  const activeBrowserTabId = activeBrowserPartitionId
    ? activeBrowserTabIdsByPartition[activeBrowserPartitionId] || null
    : null;
  const activeBrowserTab = browserTabsForPartition.find((tab) => tab.id === activeBrowserTabId)
    || browserTabsForPartition[0]
    || null;
  const activeBrowserOwnerSession = activeBrowserTab
    ? sessions.find((session) => session.id === activeBrowserTab.ownerSessionId) || null
    : null;
  // A browser tab keeps the session that created it as its storage owner, but
  // the live webview must bind to the conversation currently using that fork
  // family's browser partition. Otherwise selecting a sibling fork can leave
  // the preview and browser tools registered to a stale/stopped owner session.
  const activeBrowserRuntimeSession = chatTargetSession || activeBrowserOwnerSession;

  const createTabForSession = useCallback((session = chatTargetSession) => {
    if (!session) return null;
    const partitionId = getBrowserPartitionId(session.id, sessions);
    const url = session.lastBrowserUrl || `http://localhost:${session.ports?.web || 3000}`;
    return createBrowserTab(session.id, partitionId, url);
  }, [chatTargetSession, createBrowserTab, sessions]);

  // Each root Build session/fork family owns an independent browser tab group.
  // Switching chat tabs inside the family keeps the same group, while switching
  // a left-sidebar Build session restores that group's selected browser tab.
  useEffect(() => {
    if (!isBrowserPanelOpen) return;
    if (browserTabsForPartition.length === 0) createTabForSession();
    else if (!activeBrowserTabId || !browserTabsForPartition.some((tab) => tab.id === activeBrowserTabId)) {
      setActiveBrowserTab(browserTabsForPartition[0].id);
    }
  }, [activeBrowserTabId, browserTabsForPartition, createTabForSession, isBrowserPanelOpen, setActiveBrowserTab]);

  const activeSessionGroupId = activeSession
    ? getBrowserPartitionId(activeSession.id, sessions)
    : null;
  const configuredSplitSessionId = activeSessionGroupId
    ? sessionSplitPaneIds[activeSessionGroupId] || null
    : null;
  const splitSession = configuredSplitSessionId
    ? sessions.find((session) => (
      session.id === configuredSplitSessionId
      && session.id !== activeSession?.id
      && getBrowserPartitionId(session.id, sessions) === activeSessionGroupId
    )) || null
    : null;

  // If the user selects the tab currently shown in the secondary pane, swap
  // the old primary into that pane instead of rendering the same chat twice.
  useEffect(() => {
    if (!activeSession || !activeSessionGroupId) {
      previousPrimarySessionIdRef.current = null;
      return;
    }

    const previousPrimaryId = previousPrimarySessionIdRef.current;
    if (configuredSplitSessionId === activeSession.id) {
      const previousPrimary = sessions.find((session) => session.id === previousPrimaryId);
      if (
        previousPrimary
        && previousPrimary.id !== activeSession.id
        && getBrowserPartitionId(previousPrimary.id, sessions) === activeSessionGroupId
      ) {
        setSessionSplitPane(activeSessionGroupId, previousPrimary.id);
      } else {
        setSessionSplitPane(activeSessionGroupId, null);
      }
    } else if (configuredSplitSessionId && !splitSession) {
      setSessionSplitPane(activeSessionGroupId, null);
    }

    previousPrimarySessionIdRef.current = activeSession.id;
  }, [activeSession, activeSessionGroupId, configuredSplitSessionId, sessions, setSessionSplitPane, splitSession]);

  useEffect(() => {
    const clearSplitDrop = () => setIsSessionSplitDropActive(false);
    window.addEventListener('dragend', clearSplitDrop);
    window.addEventListener('drop', clearSplitDrop);
    return () => {
      window.removeEventListener('dragend', clearSplitDrop);
      window.removeEventListener('drop', clearSplitDrop);
    };
  }, []);

  const handleSessionSplitDragOver = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes(SESSION_TAB_DRAG_TYPE)) return;
    // Tabs now live in the chat header (right side) — hovering the tab strip is
    // reorder territory, not the split-right drop zone.
    if ((event.target as HTMLElement | null)?.closest?.('[data-session-tab-strip]')) {
      setIsSessionSplitDropActive(false);
      return;
    }
    const bounds = event.currentTarget.getBoundingClientRect();
    const isRightDropZone = event.clientX >= bounds.left + bounds.width * 0.55;
    if (!isRightDropZone) {
      setIsSessionSplitDropActive(false);
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setIsSessionSplitDropActive(true);
  }, []);

  const handleSessionSplitDrop = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    if (!activeSession || !activeSessionGroupId) return;
    if ((event.target as HTMLElement | null)?.closest?.('[data-session-tab-strip]')) {
      setIsSessionSplitDropActive(false);
      return;
    }
    const droppedSessionId = event.dataTransfer.getData(SESSION_TAB_DRAG_TYPE);
    const droppedSession = sessions.find((session) => session.id === droppedSessionId);
    if (
      !droppedSession
      || droppedSession.id === activeSession.id
      || getBrowserPartitionId(droppedSession.id, sessions) !== activeSessionGroupId
    ) {
      setIsSessionSplitDropActive(false);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setSessionSplitPane(activeSessionGroupId, droppedSession.id);
    setIsSessionSplitDropActive(false);
  }, [activeSession, activeSessionGroupId, sessions, setSessionSplitPane]);

  const handleSessionSplitDragLeave = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    const nextTarget = event.relatedTarget as Node | null;
    if (nextTarget && event.currentTarget.contains(nextTarget)) return;
    setIsSessionSplitDropActive(false);
  }, []);

  // Calculate flex basis percentages based on split ratio
  const getFlexBasis = () => {
    // Use custom ratio if set (from dragging)
    if (panelSplitPercent !== null) {
      return { main: `${panelSplitPercent}%`, side: `${100 - panelSplitPercent}%` };
    }
    if (captainSideId) {
      const main = readCaptainSplit();
      return { main: `${main}%`, side: `${100 - main}%` };
    }

    switch (splitRatio) {
      case 'chat-quarter':
        return { main: '25%', side: '75%' };
      case 'main-focus':
        return { main: '66.67%', side: '33.33%' };
      case 'side-focus':
        return { main: '33.33%', side: '66.67%' };
      case 'equal':
      default:
        return { main: '50%', side: '50%' };
    }
  };

  const flexBasis = getFlexBasis();

  // Get the icon for viewport mode
  const getViewportIcon = () => {
    return viewportMode === 'mobile' ? <Smartphone size={14} /> : <Monitor size={14} />;
  };

  // Get tooltip text for viewport mode
  const getViewportTooltip = () => {
    return viewportMode === 'mobile' ? 'Mobile view (375px) - Click for Desktop' : 'Desktop view - Click for Mobile';
  };

  // Handle panel horizontal resize
  const handlePanelResizeMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsPanelResizing(true);

    // The handle sits in a display:contents wrapper (no box), so measure the panel row itself.
    const container = panelRowRef.current;
    if (!container) return;

    // Prevent text selection during drag
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    // Create an overlay to capture mouse events (prevents iframes from stealing them)
    const overlay = document.createElement('div');
    overlay.id = 'panel-resize-overlay';
    overlay.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:9999;cursor:col-resize';
    document.getElementById('panel-resize-overlay')?.remove();
    document.body.appendChild(overlay);

    const handleMouseMove = (e: MouseEvent) => {
      const containerRect = container.getBoundingClientRect();
      const mouseX = e.clientX - containerRect.left;
      const ratio = (mouseX / containerRect.width) * 100;
      const newRatio = Math.max(20, Math.min(80, ratio));
      setPanelSplitPercent(newRatio);
    };

    const handleMouseUp = () => {
      setIsPanelResizing(false);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      overlay.remove();
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
  }, [setPanelSplitPercent]);

  // Handle mobile browser vertical resize
  const handleMobileBrowserResizeMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsMobileBrowserResizing(true);

    const startY = e.clientY;
    const startHeight = mobileBrowserHeight;

    // Prevent text selection during drag
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'row-resize';

    // Create an overlay to capture mouse events
    const overlay = document.createElement('div');
    overlay.id = 'mobile-browser-resize-overlay';
    overlay.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:9999;cursor:row-resize';
    document.getElementById('mobile-browser-resize-overlay')?.remove();
    document.body.appendChild(overlay);

    const handleMouseMove = (e: MouseEvent) => {
      const delta = e.clientY - startY; // Down = increase height
      const newHeight = startHeight + delta;
      setMobileBrowserHeight(newHeight); // Clamping is done in the store
    };

    const handleMouseUp = () => {
      setIsMobileBrowserResizing(false);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      overlay.remove();
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
  }, [mobileBrowserHeight, setMobileBrowserHeight]);

  // (Hooks: keep above the early returns below.)
  // Opening a panel or switching browser tab brings it to the front of the
  // Captain's side panel (e.g. a PR link clicked on a board card).
  const panelSignature = [isBrowserPanelOpen, isGitPanelOpen, isEditorOpen, isExtensionsPanelOpen, isPlanPanelOpen, isHtmlPanelOpen, isMarkdownPanelOpen, isDesignPanelOpen, isTerminalPanelOpen].map(Number).join('');
  const lastPanelState = React.useRef({ signature: panelSignature, browserTab: activeBrowserTab?.id, captain: captainSideId, session: activeSession?.id });
  useEffect(() => {
    const last = lastPanelState.current;
    lastPanelState.current = { signature: panelSignature, browserTab: activeBrowserTab?.id, captain: captainSideId, session: activeSession?.id };
    // Another chat restores its own panels; nothing was opened.
    if (!activeSession || last.session !== activeSession.id) return;
    const opened = [...panelSignature].some((bit, i) => bit === '1' && last.signature[i] !== '1');
    const browserSwitched = isBrowserPanelOpen && activeBrowserTab?.id !== last.browserTab && Boolean(activeBrowserTab?.id);
    if (!opened && !browserSwitched) return;
    const terminalOpened = isTerminalPanelOpen && last.signature[panelSignature.length - 1] !== '1';
    setTerminalFront(activeSession.id, terminalOpened);
    if (captainSideId && last.captain === captainSideId) selectCaptainTab(captainSideId, PANELS_TAB);
  }, [panelSignature, activeBrowserTab?.id, captainSideId, isBrowserPanelOpen, isTerminalPanelOpen, activeSession, selectCaptainTab, setTerminalFront]);

  if (isTasksViewActive) {
    return <TasksWorkspace />;
  }

  if (!activeSession) {
    return <EmptyState />;
  }

  // Design session takeover — the Open Design canvas owns the whole view
  // (one chat: the design session's). The overlay below stays MOUNTED when
  // the user returns to coding (hidden via opacity/size, never display:none
  // or unmount) because the OD webview holds the design run's SSE stream —
  // destroying the webview cancels an in-flight design run.
  const designTakeoverActive = !!sessionDesignTakeover[activeSession.id];
  const activeDesignPanel = sessionDesignPanels[activeSession.id];
  const designOverlay = activeDesignPanel ? (
    <div
      className={`absolute z-30 flex flex-col bg-ink-0 ${
        designTakeoverActive
          ? 'inset-0'
          : 'w-px h-px overflow-hidden opacity-0 pointer-events-none bottom-0 right-0'
      }`}
      aria-hidden={!designTakeoverActive}
    >
      <div className="h-10 flex items-center justify-between px-3 border-b border-line bg-ink-0 flex-shrink-0">
        <button
          onClick={() => setDesignTakeover(activeSession.id, false)}
          className="flex items-center gap-1.5 h-[26px] px-2.5 text-[12px] text-fg-2 hover:text-fg shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1)] hover:bg-claude-surface-hover"
          title="Return to the coding session — design keeps running and context syncs back automatically"
        >
          <ArrowLeft size={14} />
          Back to coding session
        </button>
        <span className="text-[12px] text-fg-4 truncate">
          Design session — {getSessionDisplayName(activeSession)}
        </span>
      </div>
      <div className="flex-1 overflow-hidden">
        <DesignPanel sessionId={activeSession.id} chromeless />
      </div>
    </div>
  ) : null;

  // In Command Center mode, browser is a floating overlay — it doesn't consume side panel space
  const contentPanelsOpen = isCommandCenterActive
    ? (isGitPanelOpen || isEditorOpen || isExtensionsPanelOpen || isPlanPanelOpen || isHtmlPanelOpen || isMarkdownPanelOpen || isDesignPanelOpen)
    : (isBrowserPanelOpen || isGitPanelOpen || isEditorOpen || isExtensionsPanelOpen || isPlanPanelOpen || isHtmlPanelOpen || isMarkdownPanelOpen || isDesignPanelOpen);
  const otherPanelsOpen = contentPanelsOpen || isTerminalPanelOpen;
  // A Captain's screen always has the side panel: Factory and its agents are its first tabs.
  const hasSidePanel = otherPanelsOpen || Boolean(captainSideId);


  // With nothing else open there is only the board to show; a newly opened
  // panel or browser tab comes to the front.
  const captainSideActive = captainTabs.active === PANELS_TAB && !otherPanelsOpen ? FACTORY_TAB : captainTabs.active;
  const showCaptainSide = Boolean(captainSideId) && captainSideActive !== PANELS_TAB;
  // A terminal covers the other panels while its tab is selected.
  const showTerminal = isTerminalPanelOpen && !showCaptainSide && (terminalFront || !contentPanelsOpen);
  // Browser tabs lead back from a terminal; the other panels have no tab of their own, so they get one.
  const coveredPanels = isTerminalPanelOpen && !isBrowserPanelOpen ? [
    isGitPanelOpen && 'Git', isEditorOpen && 'Files', isExtensionsPanelOpen && 'Extensions', isPlanPanelOpen && 'Plan',
    isHtmlPanelOpen && 'Preview', isMarkdownPanelOpen && 'Document', isDesignPanelOpen && 'Design',
  ].filter(Boolean).join(', ') : '';
  const showPanels = () => {
    setTerminalFront(activeSession.id, false);
    if (captainSideId) selectCaptainTab(captainSideId, PANELS_TAB);
  };
  return (
    <div className="flex-1 flex flex-col overflow-hidden relative">
      {designOverlay}
      {/* Main panel area */}
      <div ref={panelRowRef} className="flex-1 flex overflow-hidden">
        {/* Primary content - chat or setup progress */}
        {/* In mobile browser mode, use flex-grow to take remaining space */}
        <div
          className={`flex flex-col overflow-hidden min-w-0 bg-ink-2 ${isPanelResizing ? '' : 'transition-all duration-200'}`}
          style={{
            flexBasis: hasSidePanel && !isOverviewActive ? flexBasis.main : '100%',
            flexShrink: 1,
            flexGrow: 1,
            // Keep the chat readable in narrow windows; the side panel gives way instead.
            minWidth: hasSidePanel && !isOverviewActive ? 'min(360px, 50%)' : 0,
          }}
        >
          {(isFactoryActive || isAgentViewActive || isCommandCenterActive || isSessionSetup) && (
            <GenericTopBar
              title={isFactoryActive ? 'Software Factory' : isAgentViewActive ? 'Agent view' : isCommandCenterActive ? 'Command Center' : (activeSession?.name || 'Setting up')}
            />
          )}
          {isFactoryActive ? (
            <FactoryBoard />
          ) : isProjectViewActive ? (
            <ProjectView session={activeSession} project={projectViewProject} />
          ) : isAgentViewActive ? (
            <AgentView />
          ) : isCommandCenterActive ? (
            <CommandCenterGrid />
          ) : isSessionSetup ? (
            <SetupProgress session={activeSession} progress={activeSetupProgress} />
          ) : (
            <>
              <div
                ref={chatSplitAreaRef}
                className="flex-1 min-h-0 flex overflow-hidden relative"
                onDragOver={handleSessionSplitDragOver}
                onDragLeave={handleSessionSplitDragLeave}
                onDrop={handleSessionSplitDrop}
              >
                <div className="flex-1 min-w-0 flex overflow-hidden">
                  <ChatContainer
                    session={activeSession}
                    hoistHeader
                    headerTabs={<ForkTabs sessionId={activeSession.id} variant="inline" isJobRoomOpen={isJobRoomOpen} onToggleJobRoom={() => setIsJobRoomOpen(open => !open)} />}
                  />
                </div>
                {splitSession && (
                  <>
                    <div className="w-px flex-shrink-0 bg-line" />
                    <div className="flex-1 min-w-0 flex overflow-hidden">
                      <ChatContainer
                        session={splitSession}
                        onClosePane={() => {
                          if (activeSessionGroupId) setSessionSplitPane(activeSessionGroupId, null);
                        }}
                      />
                    </div>
                  </>
                )}
                {isJobRoomOpen && (
                  <JobRoomPanel
                    rootSessionId={managedRootId}
                    activeSession={activeSession}
                    agents={managedAgents}
                    onClose={() => setIsJobRoomOpen(false)}
                  />
                )}
                {isSessionSplitDropActive && (
                  <div className="absolute z-40 top-1 bottom-1 right-1 w-[calc(50%_-_0.25rem)] pointer-events-none shadow-[inset_0_0_0_1.5px_rgb(var(--accent-rgb))] bg-accent/10 flex items-center justify-center">
                    <div className="px-3 py-1.5 bg-ink-3 shadow-[inset_0_0_0_1px_rgb(var(--accent-rgb)/0.35)] text-[12px] font-medium text-accent-text">
                      Split right
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* Resizable side panel. The Factory board is a full-width overview:
            hide (not unmount) the panels so webviews/terminals keep their state. */}
        {hasSidePanel && (
          <div className={isOverviewActive ? 'hidden' : 'contents'}>
            {/* Resize handle with split toggle button */}
            <div
              className={`relative z-20 w-px flex-shrink-0 flex flex-col items-center group cursor-col-resize ${
                isPanelResizing ? 'bg-accent' : 'bg-line hover:bg-accent/60'
              }`}
              onMouseDown={handlePanelResizeMouseDown}
              onDoubleClick={() => setPanelSplitPercent(null)}
              title="Drag to resize · double-click to reset"
            >
              {/* Wider invisible grab area; the visible divider stays 1px so nothing shifts on hover. */}
              <div className="absolute inset-y-0 -left-1 -right-1" aria-hidden="true" />
              {/* Viewport toggle button - appears on hover */}
              <button
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  setPanelSplitPercent(null); // Reset any custom drag ratio
                  toggleViewportMode();
                }}
                className="relative z-10 p-0.5 my-1 bg-ink-1 hover:bg-[#262626] text-fg-4 hover:text-fg transition-colors opacity-0 group-hover:opacity-100"
                title={getViewportTooltip()}
              >
                {getViewportIcon()}
              </button>

              {/* Drag handle visual */}
              <div className="flex-1 flex items-center justify-center opacity-0 group-hover:opacity-100">
                <GripVertical size={8} className="text-fg-4" />
              </div>
            </div>

            {/* Side panel container - horizontal layout for browser + extensions */}
            {/* In mobile mode with only browser panel, use fixed width for mobile device frame */}
            <div
              data-voice-capture-region="side-panel"
              className={`flex flex-col overflow-hidden bg-ink-1 ${isPanelResizing ? '' : 'transition-all duration-200'}`}
              style={{
                flexBasis: (viewportMode === 'mobile' && isBrowserPanelOpen && !showTerminal && !isGitPanelOpen && !isEditorOpen && !isExtensionsPanelOpen && !isPlanPanelOpen && !isHtmlPanelOpen && !isMarkdownPanelOpen)
                  ? '420px'  // 375px device + padding + border
                  : flexBasis.side,
                flexShrink: viewportMode === 'mobile' ? 0 : 1,
                minWidth: 0,
                flexGrow: 0,
              }}
            >
              {/* One header for the whole side panel: browser tabs (when the
                  browser is open), a "+" for a new tab or any other panel, and close. */}
              <div
                data-testid="side-panel-header"
                className="titlebar-drag-region h-11 flex-shrink-0 flex items-center justify-between border-b border-line bg-ink-0"
                style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
              >
                <div
                  className="titlebar-no-drag flex min-w-0 items-center gap-0.5 overflow-x-auto px-1.5 [scrollbar-width:none]"
                  style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
                >
                  {captainSideId && <CaptainSideTabs captainId={captainSideId} active={captainSideActive} />}
                  {isBrowserPanelOpen && browserTabsForPartition.map((tab) => (
                    <BrowserSessionTab
                      key={tab.id}
                      tab={tab}
                      ownerSession={sessions.find((session) => session.id === tab.ownerSessionId)}
                      isActive={!showCaptainSide && !showTerminal && activeBrowserTab?.id === tab.id}
                      onActivate={() => {
                        setActiveBrowserTab(tab.id);
                        showPanels();
                      }}
                    />
                  ))}
                  {coveredPanels && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={!showCaptainSide && !showTerminal}
                      onClick={showPanels}
                      className={`h-7 flex-shrink-0 whitespace-nowrap rounded-[8px] px-2.5 text-[12.5px] transition-colors ${!showCaptainSide && !showTerminal ? 'bg-white/[0.08] text-fg' : 'text-fg-4 hover:bg-white/[0.04] hover:text-fg-2'}`}
                    >
                      {coveredPanels}
                    </button>
                  )}
                  {isTerminalPanelOpen && !terminalNotice && (
                    <TerminalTabs
                      sessionId={activeSession.id}
                      isFront={showTerminal}
                      onActivate={() => { if (captainSideId) selectCaptainTab(captainSideId, PANELS_TAB); }}
                    />
                  )}
                  {isBrowserPanelOpen && !showTerminal && viewportMode === 'mobile' && (
                    <span className="ml-2 font-mono text-[11px] text-fg-4 whitespace-nowrap">
                      375 × {mobileBrowserHeight}
                    </span>
                  )}
                </div>
                {/* Outside the scrolling tab strip so its menu isn't clipped. */}
                {sidePanelMenu ? (
                  <div className="titlebar-no-drag" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
                    <SidePanelAddMenu
                      items={sidePanelMenu.items}
                      canOpenBrowserTab={Boolean(chatTargetSession)}
                      onNewBrowserTab={() => {
                        if (!isBrowserPanelOpen) toggleBrowserPanel();
                        createTabForSession();
                      }}
                      onNewTerminal={() => {
                        // Showing the panel starts the first terminal; otherwise add one.
                        const hasTerminals = Boolean(useTerminalStore.getState().bySession[activeSession.id]?.tabs.length);
                        if (!isTerminalPanelOpen) toggleTerminalPanel();
                        if (terminalNotice || (activeSession.agentrunConfig && !isTerminalPanelOpen)) setTerminalFront(activeSession.id, true);
                        else if (hasTerminals || isTerminalPanelOpen) void openTerminal(activeSession.id);
                        if (captainSideId) selectCaptainTab(captainSideId, PANELS_TAB);
                      }}
                    />
                  </div>
                ) : null}
                <div className="flex-1 self-stretch" />
                {(!captainSideId || otherPanelsOpen) && <button
                  onClick={() => {
                    sidePanelMenu?.closeAll();
                    if (captainSideId) selectCaptainTab(captainSideId, FACTORY_TAB);
                  }}
                  className="titlebar-no-drag w-7 h-7 mx-2 rounded-[8px] flex items-center justify-center hover:bg-white/[0.06] text-fg-4 hover:text-fg flex-shrink-0"
                  style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
                  title="Close side panel"
                  aria-label="Close side panel"
                >
                  <X size={14} />
                </button>}
              </div>
              <div className="relative flex flex-1 min-h-0 overflow-hidden">
              {/* Captain screen: the board / an agent covers the other panels (kept mounted beneath). */}
              {captainSideId && activeSession && projectViewProject && (
                <div className={`absolute inset-0 z-10 bg-ink-1 ${showCaptainSide ? 'flex' : 'hidden'}`}>
                  <CaptainSideContent captain={activeSession} project={projectViewProject} active={captainSideActive} />
                </div>
              )}
              {showTerminal && (
                <div className="absolute inset-0 z-10 bg-ink-term" data-terminal-pane>
                  {terminalNotice ? <WorkspaceNotice message={terminalNotice} /> : (
                    <TerminalContainer key={activeSession.id} session={activeSession} />
                  )}
                </div>
              )}
              {/* Left side of side panel: Browser, Git, Editor (stacked vertically) */}
              <div className={`flex flex-col overflow-hidden ${isExtensionsPanelOpen && isBrowserPanelOpen ? 'flex-1' : 'w-full h-full'}`}>
                {/* Browser panel — independent from chat/session tab selection. */}
                {isBrowserPanelOpen && (
                  <div className={`flex flex-col overflow-hidden ${isGitPanelOpen || isEditorOpen ? 'flex-1' : 'h-full'}`}>
                    {/* Browser content area - centred mobile viewport when in mobile mode */}
                    <div className={`flex-1 overflow-hidden relative ${viewportMode === 'mobile' ? 'bg-ink-0 flex flex-col items-center pt-4' : ''}`}>
                      {/* Mobile device frame when in mobile mode, full size in desktop mode */}
                      <div
                        className={`${viewportMode === 'mobile' ? 'relative overflow-hidden shadow-[0_0_0_4px_#2B2B2B,0_12px_40px_rgba(0,0,0,0.45)]' : 'absolute inset-0'}`}
                        style={viewportMode === 'mobile' ? { width: 375, height: mobileBrowserHeight } : undefined}
                      >
                        {/* Persist every tab's URL, but keep only the visible tab's
                            Chromium guest alive. A hidden <webview> still owns a
                            renderer process, so mounting the whole saved workspace
                            made inactive sessions consume gigabytes after restart. */}
                        {activeBrowserTab && activeBrowserRuntimeSession ? (
                          <div
                            key={activeBrowserTab.id}
                            data-browser-tab-id={activeBrowserTab.id}
                            data-browser-owner-session-id={activeBrowserTab.ownerSessionId}
                            className="absolute inset-0"
                          >
                            <BrowserPreviewBoundary tabId={activeBrowserTab.id}>
                              <BrowserPreview
                                session={activeBrowserRuntimeSession}
                                isVisible={true}
                                partitionId={activeBrowserTab.partitionId}
                                browserTabId={activeBrowserTab.id}
                                initialBrowserUrl={activeBrowserTab.url}
                                onBrowserUrlChange={(url) => updateBrowserTabUrl(activeBrowserTab.id, url)}
                              />
                            </BrowserPreviewBoundary>
                          </div>
                        ) : null}
                      </div>
                      {/* Vertical resize handle for mobile browser - only in mobile mode */}
                      {viewportMode === 'mobile' && (
                        <div
                          className={`w-[375px] h-3 mt-1 flex items-center justify-center cursor-row-resize hover:bg-ink-4 transition-colors ${
                            isMobileBrowserResizing ? 'bg-accent' : 'bg-ink-3'
                          }`}
                          onMouseDown={handleMobileBrowserResizeMouseDown}
                          title="Drag to resize mobile browser height"
                        >
                          <GripHorizontal size={12} className="text-fg-5" />
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* Horizontal divider when both panels open */}
                {isBrowserPanelOpen && isGitPanelOpen && (
                  <div className="h-px bg-line" />
                )}

                {/* Git panel */}
                {isGitPanelOpen && (
                  <div className={`flex flex-col overflow-hidden ${isBrowserPanelOpen ? 'h-[300px]' : isEditorOpen ? 'h-[200px]' : 'h-full'}`}>
                    <div className="h-[52px] flex-shrink-0 flex items-center justify-between px-3 border-b border-line bg-ink-1">
                      <span className="text-[12.5px] px-2.5 py-[5px] bg-[#262626] text-fg">Git Explorer</span>
                      <button
                        onClick={toggleGitPanel}
                        className="w-7 h-7 flex items-center justify-center hover:bg-claude-surface-hover text-fg-4 hover:text-fg"
                      >
                        <X size={14} />
                      </button>
                    </div>
                    <div className="flex-1 overflow-hidden">
                      {gitNotice ? <WorkspaceNotice message={gitNotice} /> : <GitExplorer session={activeSession} />}
                    </div>
                  </div>
                )}

                {/* Horizontal divider when editor is with other panels */}
                {isEditorOpen && (isBrowserPanelOpen || isGitPanelOpen) && (
                  <div className="h-px bg-line" />
                )}

                {/* Editor panel */}
                {isEditorOpen && (
                  <div className={`flex flex-col overflow-hidden ${(isBrowserPanelOpen || isGitPanelOpen) ? 'flex-1' : 'h-full'}`}>
                    {filesNotice ? <WorkspaceNotice message={filesNotice} /> : <EditorPanel onClose={closeEditor} sandboxId={activeSession.agentrunConfig ? activeSession.id : undefined} />}
                  </div>
                )}

                {/* Extensions panel - shown here only when browser is NOT open */}
                {isExtensionsPanelOpen && !isBrowserPanelOpen && (
                  <>
                    {(isGitPanelOpen || isEditorOpen) && (
                      <div className="h-px bg-line" />
                    )}
                    <div className={`flex flex-col overflow-hidden ${(isGitPanelOpen || isEditorOpen) ? 'flex-1' : 'h-full'}`}>
                      <div className="h-[52px] flex-shrink-0 flex items-center justify-between px-3 border-b border-line bg-ink-1">
                        <span className="text-[12.5px] px-2.5 py-[5px] bg-[#262626] text-fg">Extensions</span>
                        <button
                          onClick={toggleExtensionsPanel}
                          className="w-7 h-7 flex items-center justify-center hover:bg-claude-surface-hover text-fg-4 hover:text-fg"
                        >
                          <X size={14} />
                        </button>
                      </div>
                      <div className="flex-1 overflow-hidden">
                        {extensionsNotice ? <WorkspaceNotice message={extensionsNotice} /> : <ExtensionsExplorer sessionId={activeSession.id} projectPath={activeSession.worktreePath} />}
                      </div>
                    </div>
                  </>
                )}

                {/* Plan panel - shown when plan mode creates a plan */}
                {isPlanPanelOpen && !isBrowserPanelOpen && (
                  <>
                    {(isGitPanelOpen || isEditorOpen || isExtensionsPanelOpen) && (
                      <div className="h-px bg-line" />
                    )}
                    <div className={`flex flex-col overflow-hidden ${(isGitPanelOpen || isEditorOpen || isExtensionsPanelOpen) ? 'flex-1' : 'h-full'}`}>
                      <PlanPanel />
                    </div>
                  </>
                )}

                {/* HTML response artifact panel */}
                {isHtmlPanelOpen && !isBrowserPanelOpen && (
                  <>
                    {(isGitPanelOpen || isEditorOpen || isExtensionsPanelOpen || isPlanPanelOpen) && (
                      <div className="h-px bg-line" />
                    )}
                    <div className={`flex flex-col overflow-hidden ${(isGitPanelOpen || isEditorOpen || isExtensionsPanelOpen || isPlanPanelOpen) ? 'flex-1' : 'h-full'}`}>
                      <HtmlArtifactPanel sessionId={artifactTargetSessionId} />
                    </div>
                  </>
                )}

                {/* Markdown response reader panel */}
                {isMarkdownPanelOpen && !isBrowserPanelOpen && (
                  <>
                    {(isGitPanelOpen || isEditorOpen || isExtensionsPanelOpen || isPlanPanelOpen || isHtmlPanelOpen) && (
                      <div className="h-px bg-line" />
                    )}
                    <div className={`flex flex-col overflow-hidden ${(isGitPanelOpen || isEditorOpen || isExtensionsPanelOpen || isPlanPanelOpen || isHtmlPanelOpen) ? 'flex-1' : 'h-full'}`}>
                      <MarkdownResponsePanel sessionId={artifactTargetSessionId} />
                    </div>
                  </>
                )}

                {/* Design panel (empty-state / manual start only — once a
                    workspace exists, design renders via the persistent
                    takeover overlay so its webview is never destroyed) */}
                {isDesignPanelOpen && !isBrowserPanelOpen && !activeDesignPanel && (
                  <>
                    {(isGitPanelOpen || isEditorOpen || isExtensionsPanelOpen || isPlanPanelOpen || isHtmlPanelOpen || isMarkdownPanelOpen) && (
                      <div className="h-px bg-line" />
                    )}
                    <div className={`flex flex-col overflow-hidden ${(isGitPanelOpen || isEditorOpen || isExtensionsPanelOpen || isPlanPanelOpen || isHtmlPanelOpen || isMarkdownPanelOpen) ? 'flex-1' : 'h-full'}`}>
                      <DesignPanel sessionId={activeSession.id} />
                    </div>
                  </>
                )}
              </div>

              {/* Vertical divider between browser and extensions */}
              {isExtensionsPanelOpen && isBrowserPanelOpen && (
                <div className="w-px bg-line" />
              )}

              {/* Extensions panel - right side pane when browser is open */}
              {isExtensionsPanelOpen && isBrowserPanelOpen && (
                <div className="w-[300px] flex flex-col overflow-hidden border-l border-line">
                  <div className="h-[52px] flex-shrink-0 flex items-center justify-between px-3 border-b border-line bg-ink-1">
                    <span className="text-[12.5px] px-2.5 py-[5px] bg-[#262626] text-fg">Extensions</span>
                    <button
                      onClick={toggleExtensionsPanel}
                      className="w-7 h-7 flex items-center justify-center hover:bg-claude-surface-hover text-fg-4 hover:text-fg"
                    >
                      <X size={14} />
                    </button>
                  </div>
                  <div className="flex-1 overflow-hidden">
                    {extensionsNotice ? <WorkspaceNotice message={extensionsNotice} /> : <ExtensionsExplorer sessionId={activeSession.id} projectPath={activeSession.worktreePath} />}
                  </div>
                </div>
              )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* In Command Center mode, browser opens as a separate window — no inline overlay */}
    </div>
  );
}
