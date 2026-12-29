import { useWorkspaceNotice, useWorkspaceTargetId } from './hooks/useWorkspaceNotice';
import React, { useEffect, useLayoutEffect, useState, useMemo, useRef, memo } from 'react';
import { useAuthStore } from './stores/auth.store';
import { useSessionStore } from './stores/session.store';
import { useUIStore } from './stores/ui.store';
import { useEditorStore } from './stores/editor.store';
import { initializeTTSListeners, useAudioStore } from './stores/audio.store';
import Sidebar from './components/layout/Sidebar';
import MainContent from './components/layout/MainContent';
import QPanel from './components/dot/QPanel';
import StatusBar from './components/layout/StatusBar';
import LoginScreen from './components/auth/LoginScreen';
import SettingsDialog from './components/settings/SettingsDialog';
import WorkspaceDialogs from './components/projects/WorkspaceDialogs';
import { newChatInCurrentProject } from './stores/workspace.store';
import ApiKeyOnboarding from './components/onboarding/ApiKeyOnboarding';
import QuickSearch from './components/editor/QuickSearch';
import FileContentSearch from './components/editor/FileContentSearch';
import SessionSwitcher from './components/session/SessionSwitcher';
import QMDPrompt from './components/qmd/QMDPrompt';
import { Terminal, Globe, PanelRight, Settings, PanelLeft, PanelLeftClose, Monitor, AlertTriangle, Package, FileText, FileCode, ClipboardList, GitBranch, Plus, Activity, Code2, LayoutGrid, MoreHorizontal, Check } from 'lucide-react';
import DockerHealthDashboard from './components/docker/DockerHealthDashboard';
import OpenDesignIcon from './components/design/OpenDesignIcon';
import { getBrowserPartitionId } from '../shared/utils/browser-partition';
import { openLinkInAppBrowser } from './utils/open-link-in-browser';
import BrowserSessionTab from './components/preview/BrowserSessionTab';
import BrowserPreviewBoundary from './components/preview/BrowserPreviewBoundary';
import { TopBarControlsContext, SidePanelMenuContext, SidebarTopStrip, type SidePanelMenu } from './components/layout/topbar';
import { VoiceLiveIndicator } from './components/layout/VoiceLiveIndicator';
import { startUnreadTracking } from './stores/unread.store';
import type { BrowserChatInsertPayload } from '../shared/types';
import { APP_NAME } from '../shared/constants/brand';

// Check if we're running in Electron (has electronAPI) or browser preview mode
const isElectron = typeof window !== 'undefined' && !!window.electronAPI;
const PRIMARY_MODIFIER_KEY: 'metaKey' | 'ctrlKey' = /mac/i.test(navigator.platform) ? 'metaKey' : 'ctrlKey';
// Preview Mode Component - shown when running outside Electron
function PreviewMode() {
  return (
    <div className="h-screen w-screen flex flex-col bg-claude-bg">
      {/* Preview mode banner */}
      <div className="h-10 bg-amber-500/20 border-b border-amber-500/50 flex items-center justify-center gap-2 px-4">
        <AlertTriangle size={16} className="text-amber-400" />
        <span className="text-amber-200 text-sm font-mono">
          PREVIEW MODE - Running outside Electron (no backend connection)
        </span>
      </div>

      {/* Mock UI */}
      <div className="flex-1 flex flex-col">
        {/* Title bar */}
        <div className="h-8 bg-claude-surface border-b border-claude-border flex items-center justify-between px-4">
          <div className="flex items-center gap-2">
            <Monitor size={14} className="text-claude-accent" />
            <span className="text-sm font-mono text-claude-text">CLAUDETTE</span>
          </div>
          <div className="flex items-center gap-2 text-claude-text-secondary">
            <Terminal size={14} />
            <Globe size={14} />
            <Settings size={14} />
          </div>
        </div>

        {/* Main content */}
        <div className="flex-1 flex">
          {/* Sidebar mock */}
          <div className="w-64 bg-claude-surface border-r border-claude-border p-4">
            <div className="text-xs font-mono text-claude-text-secondary mb-4" style={{ letterSpacing: '0.1em' }}>
              SESSIONS
            </div>
            <div className="space-y-2">
              {['claudette', 'my-project', 'demo-app'].map((name) => (
                <div
                  key={name}
                  className="px-3 py-2 bg-claude-bg border border-claude-border text-sm font-mono text-claude-text-secondary"
                >
                  {name}
                </div>
              ))}
            </div>
          </div>

          {/* Chat mock */}
          <div className="flex-1 flex flex-col">
            <div className="flex-1 p-4 space-y-4 overflow-auto">
              <p className="text-claude-text-secondary italic text-sm font-mono">
                Hello! How can I help you today?
              </p>
              <div className="text-claude-text font-mono text-sm">
                This is a preview of the Claudette UI. In preview mode, you can explore
                the interface but backend features (chat, terminal, git) are unavailable.
              </div>
              <div className="mt-8 p-4 border border-claude-border bg-claude-surface">
                <div className="text-xs font-mono text-claude-text-secondary mb-2" style={{ letterSpacing: '0.1em' }}>
                  PREVIEW MODE INFO
                </div>
                <ul className="text-sm font-mono text-claude-text-secondary space-y-1">
                  <li>• UI components render correctly</li>
                  <li>• No Electron IPC available</li>
                  <li>• No backend services</li>
                  <li>• Useful for UI development</li>
                </ul>
              </div>
            </div>

            {/* Input mock */}
            <div className="border-t border-claude-border p-4">
              <div className="flex items-center gap-2">
                <span className="text-green-400 font-bold">{'>>'}</span>
                <input
                  type="text"
                  placeholder="type here... (preview mode - not functional)"
                  disabled
                  className="flex-1 bg-transparent text-claude-text-secondary font-mono text-sm focus:outline-none"
                />
              </div>
              <div className="mt-1 text-[9px] text-claude-text-secondary font-mono" style={{ letterSpacing: '0.05em' }}>
                AUTO @ THINK @ FILE ENTER SEND
              </div>
            </div>
          </div>
        </div>

        {/* Status bar mock */}
        <div className="h-8 bg-claude-surface border-t border-claude-border flex items-center px-4 text-[11px] font-mono text-claude-text-secondary">
          <span className="text-amber-400">PREVIEW MODE</span>
          <div className="flex-1" />
          <span>CLAUDETTE v1.0.0</span>
        </div>
      </div>
    </div>
  );
}

// Isolated clock component — ticks every second without re-rendering the rest of the app
const StatusBarClock = memo(function StatusBarClock() {
  const [currentTime, setCurrentTime] = useState(new Date());

  useEffect(() => {
    const interval = setInterval(() => setCurrentTime(new Date()), 1000);
    return () => clearInterval(interval);
  }, []);

  const pad = (n: number) => n.toString().padStart(2, '0');
  const normalTime = `${pad(currentTime.getHours())}:${pad(currentTime.getMinutes())}:${pad(currentTime.getSeconds())}`;

  return (
    <div className="flex items-center gap-2 text-fg-2 transition-colors">
      <span className="font-mono text-[12px] tabular-nums">{normalTime}</span>
    </div>
  );
});

// Segmented title-bar toggle: 28×24, active #262626
const segBtn = (active: boolean) =>
  `w-7 h-6 rounded-[8px] flex items-center justify-center transition-colors ${
    active ? 'bg-[#262626] text-fg' : 'text-fg-4 hover:text-fg-2'
  }`;

interface TitleBarMenuItem {
  label: string;
  icon: React.ReactNode;
  active: boolean;
  onClick: () => void;
}

// Overflow "⋯" for the less-used panel toggles — keeps the segmented group compact.
function TitleBarMoreMenu({ items }: { items: TitleBarMenuItem[] }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const anyActive = items.some((item) => item.active);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        className={`${segBtn(open)} relative`}
        title="More panels & settings"
      >
        <MoreHorizontal size={14} />
        {anyActive && !open && (
          <span className="absolute top-[3px] right-[4px] w-[5px] h-[5px] rounded-full bg-accent" />
        )}
      </button>
      {open && (
        <div className="absolute right-0 top-[calc(100%+6px)] z-[100] w-52 py-1 bg-ink-3 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1),0_12px_40px_rgba(0,0,0,0.35)]">
          {items.map((item) => (
            <button
              key={item.label}
              onClick={() => { item.onClick(); setOpen(false); }}
              className="w-full h-8 px-3 flex items-center gap-2.5 text-left text-[13px] text-fg-2 hover:bg-claude-surface-hover hover:text-fg transition-colors"
            >
              <span className={item.active ? 'text-accent' : 'text-fg-4'}>{item.icon}</span>
              <span className="flex-1">{item.label}</span>
              {item.active && <Check size={12} className="text-accent" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// Main App component that requires Electron
function ElectronApp() {
  const [isDockerHealthOpen, setDockerHealthOpen] = useState(false);
  const { user, isLoading, isDevMode } = useAuthStore();
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const workspaceTargetId = useWorkspaceTargetId();
  const designNotice = useWorkspaceNotice('files');
  const isSidebarOpen = useUIStore((s) => s.isSidebarOpen);
  const isQPanelOpen = useUIStore((s) => s.isQPanelOpen);
  const isTerminalPanelOpen = useUIStore((s) => s.isTerminalPanelOpen);
  const isBrowserPanelOpen = useUIStore((s) => s.isBrowserPanelOpen);
  const isExtensionsPanelOpen = useUIStore((s) => s.isExtensionsPanelOpen);
  const isPlanPanelOpen = useUIStore((s) => s.isPlanPanelOpen);
  const isDesignPanelOpen = useUIStore((s) => s.isDesignPanelOpen);
  const isDesignTakeoverActive = useUIStore(
    (s) => !!(activeSessionId && s.sessionDesignTakeover[activeSessionId])
  );
  const isHtmlPanelOpen = useUIStore((s) => s.isHtmlPanelOpen);
  const isGitPanelOpen = useUIStore((s) => s.isGitPanelOpen);
  const isMarkdownPanelOpen = useUIStore((s) => s.isMarkdownPanelOpen);
  const toggleMarkdownPanel = useUIStore((s) => s.toggleMarkdownPanel);
  const toggleSidebar = useUIStore((s) => s.toggleSidebar);
  const toggleTerminalPanel = useUIStore((s) => s.toggleTerminalPanel);
  const toggleBrowserPanel = useUIStore((s) => s.toggleBrowserPanel);
  const toggleExtensionsPanel = useUIStore((s) => s.toggleExtensionsPanel);
  const togglePlanPanel = useUIStore((s) => s.togglePlanPanel);
  const toggleHtmlPanel = useUIStore((s) => s.toggleHtmlPanel);
  const toggleGitPanel = useUIStore((s) => s.toggleGitPanel);
  const isCommandCenterActive = useUIStore((s) => s.isCommandCenterActive);
  const toggleCommandCenter = useUIStore((s) => s.toggleCommandCenter);
  const cycleSplitRatio = useUIStore((s) => s.cycleSplitRatio);
  const openSettings = useUIStore((s) => s.openSettings);
  const hasApiKey = useUIStore((s) => s.hasApiKey);
  const setActivePanelSession = useUIStore((s) => s.setActivePanelSession);
  const isEditorOpen = useEditorStore((s) => s.isEditorOpen);
  const openEditor = useEditorStore((s) => s.openEditor);
  const closeEditor = useEditorStore((s) => s.closeEditor);
  const setActiveEditorSession = useEditorStore((s) => s.setActiveSession);

  // Panel layout and editor tabs belong to the exact conversation session.
  // Hydrate before paint so switching sessions never flashes or inherits the
  // previous session's right-side workspace.
  useLayoutEffect(() => {
    setActivePanelSession(activeSessionId);
    setActiveEditorSession(activeSessionId);
  }, [activeSessionId, setActiveEditorSession, setActivePanelSession]);

  // Toggle editor panel
  const toggleEditorPanel = () => {
    if (isEditorOpen) {
      closeEditor();
    } else {
      openEditor();
    }
  };
  // Design mode toggle — design always takes over the full space (chat included)
  const toggleDesignMode = async () => {
    const sid = useSessionStore.getState().activeSessionId;
    if (!sid) return;
    const ui = useUIStore.getState();
    if (ui.sessionDesignTakeover[sid]) {
      ui.setDesignTakeover(sid, false);
      return;
    }
    if (designNotice) {
      ui.toggleDesignPanel();
      return;
    }
    const existing = ui.sessionDesignPanels[sid];
    if (existing) {
      ui.showDesignPanel(sid, existing, true);
      return;
    }
    try {
      const ws = await window.electronAPI.design.ensureWorkspace(sid);
      useUIStore.getState().showDesignPanel(sid, { url: ws.panelUrl, workspaceDir: ws.workspaceDir }, true);
    } catch (error) {
      console.error('[App] Could not start design workspace:', error);
      useUIStore.getState().toggleDesignPanel(); // fall back to panel empty-state (shows the error path)
    }
  };


  const [isInitialized, setIsInitialized] = useState(false);


  // Codex-style unread dots: mark chats whose turn finished while unseen.
  useEffect(() => startUnreadTracking(), []);

  useEffect(() => {
    const init = async () => {
      // Initialize global TTS event listeners (only once)
      initializeTTSListeners();

      // Load audio settings for voice features
      await useAudioStore.getState().loadSettings();

      await useAuthStore.getState().checkAuth();

      // Show onboarding for new users (no API key and haven't completed onboarding before).
      const hasKey = await useUIStore.getState().checkApiKey();
      const settings = await window.electronAPI?.settings?.get?.();
      if (!hasKey && !settings?.onboardingSkipped) {
        useUIStore.getState().openOnboarding();
      }

      setIsInitialized(true);
    };
    init();
  }, []);

  // Global keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const primaryModifierPressed = e[PRIMARY_MODIFIER_KEY];

      // Cmd+Shift+Y: Toggle app-level voice mode. The main-process bridge
      // handles packaged builds and embedded browser focus; this path keeps
      // the shortcut working in the renderer-only development environment.
      if (primaryModifierPressed && e.shiftKey && !e.altKey && e.code === 'KeyY') {
        e.preventDefault();
        if (!e.repeat) window.dispatchEvent(new CustomEvent('grep-voice-toggle'));
        return;
      }

      // Cmd+Shift+G: Toggle Command Center
      if (primaryModifierPressed && e.shiftKey && e.key === 'g') {
        e.preventDefault();
        useUIStore.getState().toggleCommandCenter();
        return;
      }

      // Cmd+Shift+B: Toggle Software Factory board
      if (primaryModifierPressed && e.shiftKey && !e.altKey && e.code === 'KeyB') {
        e.preventDefault();
        if (!e.repeat) useUIStore.getState().toggleFactory();
        return;
      }

      // Cmd+Shift+A: Toggle Agent View
      if (primaryModifierPressed && e.shiftKey && (e.key === 'a' || e.key === 'A')) {
        e.preventDefault();
        useUIStore.getState().toggleAgentView();
        return;
      }

      // Cmd+Shift+F: File Content Search
      if (primaryModifierPressed && e.shiftKey && e.key === 'f') {
        e.preventDefault();
        useEditorStore.getState().toggleFileSearch();
        return;
      }

      // Cmd+K: Quick Search
      if (primaryModifierPressed && e.key === 'k') {
        e.preventDefault();
        console.log('[App] CMD+K pressed - toggling QuickSearch');
        useEditorStore.getState().toggleQuickSearch();
        return;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Sidebar "New chat" row → same one-click chat as ⌘N.
  useEffect(() => {
    const onNewChat = () => { void newChatInCurrentProject(); };
    window.addEventListener('build:new-chat-in-project', onNewChat);
    return () => window.removeEventListener('build:new-chat-in-project', onNewChat);
  }, []);

  // Native shortcut bridge from the main process for packaged builds
  useEffect(() => {
    const unsubscribe = window.electronAPI.app.onShortcutTriggered(({ action }) => {
      switch (action) {
        case 'toggle-voice-mode':
          window.dispatchEvent(new CustomEvent('grep-voice-toggle'));
          return;
        case 'toggle-command-center':
          useUIStore.getState().toggleCommandCenter();
          return;
        case 'toggle-agent-view':
          useUIStore.getState().toggleAgentView();
          return;
        case 'toggle-factory':
          useUIStore.getState().toggleFactory();
          return;
        case 'toggle-file-search':
          useEditorStore.getState().toggleFileSearch();
          return;
        case 'toggle-quick-search':
          useEditorStore.getState().toggleQuickSearch();
          return;
        case 'new-session':
          useUIStore.getState().openNewSessionDialog();
          return;
        case 'new-chat-in-project':
          void newChatInCurrentProject();
          return;
        case 'browser-refresh': {
          const uiState = useUIStore.getState();
          if (!uiState.isBrowserPanelOpen) {
            return;
          }
          const sessionState = useSessionStore.getState();
          const selectedSession = sessionState.sessions.find((session) => session.id === sessionState.activeSessionId);
          const partitionId = selectedSession
            ? getBrowserPartitionId(selectedSession.id, sessionState.sessions)
            : null;
          const activeBrowserTab = partitionId
            ? uiState.browserTabs.find((tab) => tab.id === uiState.activeBrowserTabIdsByPartition[partitionId])
            : null;
          if (!activeBrowserTab) {
            return;
          }

          window.dispatchEvent(new CustomEvent('grep-browser-refresh', {
            detail: { sessionId: activeBrowserTab.ownerSessionId, browserTabId: activeBrowserTab.id },
          }));
          return;
        }
        case 'save-or-new-session':
          if (useEditorStore.getState().isEditorOpen) {
            window.dispatchEvent(new CustomEvent('grep-shortcut', {
              detail: { action: 'save' },
            }));
          } else {
            useUIStore.getState().openNewSessionDialog();
          }
          return;
        case 'close-editor-tab':
          if (useEditorStore.getState().isEditorOpen) {
            window.dispatchEvent(new CustomEvent('grep-shortcut', {
              detail: { action: 'close-tab' },
            }));
          }
          return;
        case 'fork-empty':
          if (useSessionStore.getState().activeSessionId) {
            void useSessionStore.getState().createForkFromCurrent('');
          }
          return;
        case 'prev-fork':
          useSessionStore.getState().cycleForkTabs('prev');
          return;
        case 'next-fork':
          useSessionStore.getState().cycleForkTabs('next');
          return;
        // Ctrl+Tab session switching handled entirely by useSessionSwitcher hook
        case 'background-task':
          if (!useSessionStore.getState().activeSessionId) {
            return;
          }
          window.dispatchEvent(new CustomEvent('grep-shortcut', {
            detail: {
              action: 'background-task',
              sessionId: useSessionStore.getState().activeSessionId,
            },
          }));
          return;
      }
    });

    return () => {
      unsubscribe();
    };
  }, []);

  // Auto-open browser panel when Stagehand browser tools are used
  useEffect(() => {
    const unsubscribe = window.electronAPI.browser.onBrowserUpdate((data: { sessionId: string; screenshot: string; url?: string; timestamp: string }) => {
      const uiState = useUIStore.getState();
      const sessionState = useSessionStore.getState();
      const owner = sessionState.sessions.find((session) => session.id === data.sessionId);
      if (!owner) return;
      const existing = uiState.browserTabs.find((tab) => tab.ownerSessionId === data.sessionId);
      if (existing) {
        uiState.setActiveBrowserTab(existing.id);
        if (data.url) uiState.updateBrowserTabUrl(existing.id, data.url);
      } else {
        uiState.createBrowserTab(
          owner.id,
          getBrowserPartitionId(owner.id, sessionState.sessions),
          data.url || owner.lastBrowserUrl || `http://localhost:${owner.ports?.web || 3000}`,
        );
      }
      uiState.enableSessionBrowser(data.sessionId);
    });

    return () => {
      unsubscribe();
    };
  }, []);

  // Browser screenshots and inspector captures may originate in the detached
  // browser window. Retarget the browser tab owner's event to the visible chat
  // in the same fork family, then deliver one ordinary local composer event.
  useEffect(() => {
    const unsubscribe = window.electronAPI.browser.onChatInsert((payload: BrowserChatInsertPayload) => {
      const sessionState = useSessionStore.getState();
      const uiState = useUIStore.getState();
      const visibleChatSessionId = uiState.isCommandCenterActive
        ? uiState.commandCenterFocusedSessionId
        : uiState.isAgentViewActive
          ? uiState.agentViewSelectedSessionId
          : sessionState.activeSessionId;
      const sourceSession = sessionState.sessions.find((session) => session.id === payload.sessionId);
      const visibleSession = sessionState.sessions.find((session) => session.id === visibleChatSessionId);
      const targetSessionId = sourceSession && visibleSession
        && getBrowserPartitionId(sourceSession.id, sessionState.sessions) === getBrowserPartitionId(visibleSession.id, sessionState.sessions)
        ? visibleSession.id
        : payload.sessionId;

      window.dispatchEvent(new CustomEvent('grep-insert-chat', {
        detail: { ...payload, sessionId: targetSessionId },
      }));
    });

    return unsubscribe;
  }, []);

  // Open browser panel when requested by main process (for Stagehand initialization)
  useEffect(() => {
    const unsubscribe = window.electronAPI.browser.onBrowserOpenPanel((data: { sessionId?: string; url?: string; newTab?: boolean }) => {
      if (data.url) {
        void openLinkInAppBrowser(data.url, data.sessionId, data.newTab ? { newTab: true } : {});
        return;
      }
      if (!data.sessionId) return;
      console.log('[App] Browser panel open requested for session:', data.sessionId);
      const uiState = useUIStore.getState();
      const sessionState = useSessionStore.getState();
      const owner = sessionState.sessions.find((session) => session.id === data.sessionId);
      if (owner && !uiState.browserTabs.some((tab) => tab.ownerSessionId === owner.id)) {
        uiState.createBrowserTab(
          owner.id,
          getBrowserPartitionId(owner.id, sessionState.sessions),
          owner.lastBrowserUrl || `http://localhost:${owner.ports?.web || 3000}`,
        );
      }
      uiState.enableSessionBrowser(data.sessionId);
    });

    return () => {
      unsubscribe();
    };
  }, []);

  // Switch RHS to the design panel when the agent activates design mode
  useEffect(() => {
    const unsubscribe = window.electronAPI.design.onDesignOpenPanel((data: { sessionId: string; url: string; workspaceDir: string; takeover?: boolean }) => {
      console.log('[App] Design panel open requested for session:', data.sessionId, data.url, 'takeover:', data.takeover);
      useUIStore.getState().showDesignPanel(data.sessionId, { url: data.url, workspaceDir: data.workspaceDir }, data.takeover);
    });

    return () => {
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    // Load sessions when authenticated OR in dev mode
    if (user || isDevMode) {
      const store = useSessionStore.getState();
      store.loadSessions().then(() => {
        // After sessions are loaded, check for auto-resume (Build It mode interrupted)
        useSessionStore.getState().checkAndAutoResume();
      });
      const unsubscribeSession = store.subscribeToSessionChanges();
      const unsubscribeSetup = store.subscribeToSetupProgress();
      const unsubscribeCompaction = store.subscribeToCompaction();
      const unsubscribeAutoResume = store.setupAutoResumeOnClose();
      const unsubscribeClaude = store.subscribeToClaude();
      const unsubscribeBgTasks = store.subscribeToBackgroundTasks();
      const unsubscribeBtw = store.subscribeToBtw();
      const unsubscribeRC = store.subscribeToRemoteControl();
      const unsubscribeCodex = store.subscribeToCodex();
      return () => {
        unsubscribeSession();
        unsubscribeSetup();
        unsubscribeCompaction();
        unsubscribeAutoResume();
        unsubscribeClaude();
        unsubscribeBgTasks();
        unsubscribeBtw();
        unsubscribeRC();
        unsubscribeCodex();
      };
    }
  }, [user, isDevMode]);

  if (!isInitialized || isLoading) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-claude-bg">
        <div className="flex flex-col items-center gap-4">
          <div className="w-8 h-8 border-2 border-accent border-t-transparent rounded-full animate-spin" />
          <p className="text-[13px] text-fg-3">Loading {APP_NAME}...</p>
        </div>
      </div>
    );
  }

  // Show login if not authenticated AND not in dev mode
  if (!user && !isDevMode) {
    return <LoginScreen />;
  }

  // Same rule MainContent uses to show the right-hand side panel.
  const isSidePanelOpen = isTerminalPanelOpen || (isCommandCenterActive
    ? (isGitPanelOpen || isEditorOpen || isExtensionsPanelOpen || isPlanPanelOpen || isHtmlPanelOpen || isMarkdownPanelOpen || isDesignPanelOpen)
    : (isBrowserPanelOpen || isGitPanelOpen || isEditorOpen || isExtensionsPanelOpen || isPlanPanelOpen || isHtmlPanelOpen || isMarkdownPanelOpen || isDesignPanelOpen));

  // While the side panel is open its "+" menu carries these, so the chat
  // header doesn't have to.
  const sidePanelMenu: SidePanelMenu = {
    items: [
      { key: 'browser', label: 'Browser', icon: <Globe size={13} />, active: isBrowserPanelOpen, onClick: toggleBrowserPanel },
      { key: 'git', label: 'Git', icon: <GitBranch size={13} />, active: isGitPanelOpen, onClick: toggleGitPanel },
      { key: 'editor', label: 'Editor (Files)', icon: <Code2 size={13} />, active: isEditorOpen, onClick: toggleEditorPanel },
      { key: 'plan', label: 'Plan', icon: <ClipboardList size={13} />, active: isPlanPanelOpen, onClick: togglePlanPanel },
      { key: 'design', label: 'Design', icon: <OpenDesignIcon size={13} />, active: isDesignTakeoverActive || isDesignPanelOpen, onClick: () => { void toggleDesignMode(); } },
      { key: 'extensions', label: 'Extensions', icon: <Package size={13} />, active: isExtensionsPanelOpen, onClick: toggleExtensionsPanel },
      { key: 'html', label: 'HTML preview', icon: <FileText size={13} />, active: isHtmlPanelOpen, onClick: toggleHtmlPanel },
      { key: 'split', label: 'Cycle split layout', icon: <PanelRight size={13} />, active: false, onClick: cycleSplitRatio, secondary: true },
      { key: 'docker', label: 'Docker health', icon: <Activity size={13} />, active: isDockerHealthOpen, onClick: () => setDockerHealthOpen(true), secondary: true },
      { key: 'settings', label: 'Settings', icon: <Settings size={13} />, active: false, onClick: openSettings, secondary: true },
    ],
    closeAll: () => {
      const ui = useUIStore.getState();
      if (ui.isTerminalPanelOpen) ui.toggleTerminalPanel();
      if (ui.isBrowserPanelOpen) ui.toggleBrowserPanel();
      if (ui.isGitPanelOpen) ui.toggleGitPanel();
      if (ui.isExtensionsPanelOpen) ui.toggleExtensionsPanel();
      if (ui.isPlanPanelOpen) ui.togglePlanPanel();
      if (ui.isHtmlPanelOpen) ui.toggleHtmlPanel();
      if (ui.isMarkdownPanelOpen) ui.toggleMarkdownPanel();
      if (ui.isDesignPanelOpen) ui.toggleDesignPanel();
      if (useEditorStore.getState().isEditorOpen) closeEditor();
    },
  };

  const topBarControls = (
    <div className="flex flex-shrink-0 items-center gap-3">
        <VoiceLiveIndicator />
        {/* Panel toggles — ONE segmented group. Hidden while the side panel
            is open: its "+" menu offers the same panels. */}
        {!isSidePanelOpen && <div
          className="titlebar-no-drag flex items-center gap-0.5 p-[3px] rounded-[11px] bg-[#181818] shadow-[inset_0_0_0_1px_rgba(255,255,255,0.06)]"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <button
            onClick={toggleTerminalPanel}
            className={segBtn(isTerminalPanelOpen)}
            title="Toggle Terminal"
          >
            <Terminal size={14} />
          </button>
          <button
            onClick={toggleBrowserPanel}
            className={segBtn(isBrowserPanelOpen)}
            title="Toggle Browser"
          >
            <Globe size={14} />
          </button>
          <button
            onClick={toggleGitPanel}
            className={segBtn(isGitPanelOpen)}
            title="Toggle Git"
          >
            <GitBranch size={14} />
          </button>
          <button
            onClick={toggleEditorPanel}
            className={segBtn(isEditorOpen)}
            title="Toggle Editor (Files)"
          >
            <Code2 size={14} />
          </button>
          <button
            onClick={togglePlanPanel}
            className={segBtn(isPlanPanelOpen)}
            title="Toggle Plan"
          >
            <ClipboardList size={14} />
          </button>
          <button
            onClick={toggleDesignMode}
            className={segBtn(isDesignTakeoverActive || isDesignPanelOpen)}
            title="Toggle Design Mode"
          >
            <OpenDesignIcon size={15} />
          </button>
          <TitleBarMoreMenu
            items={[
              { label: 'Extensions', icon: <Package size={13} />, active: isExtensionsPanelOpen, onClick: toggleExtensionsPanel },
              { label: 'HTML preview', icon: <FileText size={13} />, active: isHtmlPanelOpen, onClick: toggleHtmlPanel },
              { label: 'Cycle split layout', icon: <PanelRight size={13} />, active: false, onClick: cycleSplitRatio },
              { label: 'Docker health', icon: <Activity size={13} />, active: isDockerHealthOpen, onClick: () => setDockerHealthOpen(true) },
              { label: 'Settings', icon: <Settings size={13} />, active: false, onClick: openSettings },
            ]}
          />
        </div>}

        {/* Command Center */}
        <button
          onClick={toggleCommandCenter}
          className={`titlebar-no-drag h-[28px] w-[28px] rounded-[8px] justify-center flex items-center text-[12px] transition-colors ${
            isCommandCenterActive
              ? 'bg-[#262626] text-fg shadow-[inset_0_0_0_1px_rgba(255,255,255,0.14)]'
              : 'text-fg-2 hover:text-fg shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1)] hover:shadow-[inset_0_0_0_1px_rgba(255,255,255,0.18)]'
          }`}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          title="Command Center (Cmd+Shift+G)"
        >
          <LayoutGrid size={14} strokeWidth={1.8} />
        </button>
    </div>
  );

  return (
    <div className="h-screen w-screen flex flex-col bg-claude-bg overflow-hidden">
      {/* Main layout — Codex-style: no full-width title bar; each column owns
          its slice of the top row (see components/layout/topbar.tsx). */}
      <TopBarControlsContext.Provider value={topBarControls}>
      <SidePanelMenuContext.Provider value={sidePanelMenu}>
      <div className="flex-1 flex overflow-hidden">
        {/* Sidebar */}
        {isSidebarOpen && (
          <div className="flex min-h-0 flex-col border-r border-line bg-ink-0">
            <SidebarTopStrip />
            <div className="flex min-h-0 flex-1">
              <Sidebar />
            </div>
          </div>
        )}

        {/* Main content area */}
        <MainContent />

        {/* Q (ChatGPT Dot) — optional third column */}
        {isQPanelOpen && <QPanel />}
      </div>
      </SidePanelMenuContext.Provider>
      </TopBarControlsContext.Provider>

      {/* Status bar */}
      <StatusBar center={<StatusBarClock />} />

      {/* Settings Dialog */}
      <SettingsDialog />
      <WorkspaceDialogs />

      <DockerHealthDashboard isOpen={isDockerHealthOpen} onClose={() => setDockerHealthOpen(false)} />

      {/* API Key Onboarding */}
      <ApiKeyOnboarding />

      {/* Quick Search (Cmd+K) */}
      <QuickSearch key={`quick-${activeSessionId}-${workspaceTargetId}`} />

      {/* File Content Search (Cmd+Shift+F) */}
      <FileContentSearch key={`content-${activeSessionId}-${workspaceTargetId}`} />

      {/* Session Switcher (Ctrl+Tab) */}
      <SessionSwitcher />

      {/* QMD Semantic Search Prompt */}
      <QMDPrompt />
    </div>
  );
}

// Browser-only mode — rendered in the pop-out browser window
function BrowserOnlyApp() {
  const sessions = useSessionStore((s) => s.sessions);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const browserTabs = useUIStore((s) => s.browserTabs);
  const activeBrowserTabIdsByPartition = useUIStore((s) => s.activeBrowserTabIdsByPartition);
  const createBrowserTab = useUIStore((s) => s.createBrowserTab);
  const setActiveBrowserTab = useUIStore((s) => s.setActiveBrowserTab);
  const updateBrowserTabUrl = useUIStore((s) => s.updateBrowserTabUrl);

  const [ready, setReady] = useState(false);
  useEffect(() => {
    const init = async () => {
      await useAuthStore.getState().checkAuth();
      await useSessionStore.getState().loadSessions();
      setReady(true);
    };
    init();
  }, []);

  const mountedBrowserTabs = useMemo(() => browserTabs.filter((tab) => (
    sessions.some((session) => session.id === tab.ownerSessionId)
  )), [browserTabs, sessions]);
  const fallbackOwner = sessions.find((session) => session.id === activeSessionId) || sessions[0];
  const activeBrowserPartitionId = fallbackOwner
    ? getBrowserPartitionId(fallbackOwner.id, sessions)
    : null;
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
  const activeBrowserRuntimeSession = fallbackOwner || activeBrowserOwnerSession;

  useEffect(() => {
    if (!ready || !fallbackOwner) return;
    if (browserTabsForPartition.length === 0) {
      createBrowserTab(
        fallbackOwner.id,
        getBrowserPartitionId(fallbackOwner.id, sessions),
        fallbackOwner.lastBrowserUrl || `http://localhost:${fallbackOwner.ports?.web || 3000}`,
      );
    } else if (!activeBrowserTabId || !browserTabsForPartition.some((tab) => tab.id === activeBrowserTabId)) {
      setActiveBrowserTab(browserTabsForPartition[0].id);
    }
  }, [activeBrowserTabId, browserTabsForPartition, createBrowserTab, fallbackOwner, ready, sessions, setActiveBrowserTab]);

  if (!ready || !activeBrowserTab || !activeBrowserRuntimeSession) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-claude-bg">
        <p className="text-fg-3 text-[13px]">Loading browser...</p>
      </div>
    );
  }

  const BrowserPreview = React.lazy(() => import('./components/preview/BrowserPreview'));

  return (
    <div className="h-screen w-screen flex flex-col bg-claude-bg">
      {/* Independent browser workspace tabs */}
      <div
        className="h-8 bg-ink-0 border-b border-line flex items-center"
        style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      >
        <div className="flex-1 flex items-center overflow-x-auto" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
          {browserTabsForPartition.map((tab) => (
            <BrowserSessionTab
              key={tab.id}
              tab={tab}
              ownerSession={sessions.find((session) => session.id === tab.ownerSessionId)}
              isActive={tab.id === activeBrowserTab.id}
              onActivate={() => setActiveBrowserTab(tab.id)}
              compact
            />
          ))}
          <button
            type="button"
            onClick={() => {
              if (!fallbackOwner) return;
              createBrowserTab(
                fallbackOwner.id,
                getBrowserPartitionId(fallbackOwner.id, sessions),
                fallbackOwner.lastBrowserUrl || `http://localhost:${fallbackOwner.ports?.web || 3000}`,
              );
            }}
            className="h-8 px-2 text-fg-4 hover:text-fg hover:bg-claude-surface-hover"
            title="New browser tab"
          >
            <Plus size={13} />
          </button>
        </div>
      </div>
      {/* Saved tabs retain their URL, but only the visible tab owns a Chromium
          guest. Hidden webviews remain full renderer processes and previously
          caused every persisted Build session to come alive on app startup. */}
      <div className="flex-1 overflow-hidden relative">
        <React.Suspense fallback={<div className="flex-1 flex items-center justify-center"><p className="text-claude-text-secondary">Loading...</p></div>}>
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
        </React.Suspense>
      </div>
    </div>
  );
}

// Root component - decides which mode to render
export default function App() {
  if (!isElectron) {
    return <PreviewMode />;
  }

  // Check for browser-only mode (pop-out window)
  const urlParams = new URLSearchParams(window.location.search);
  if (urlParams.get('mode') === 'browser') {
    return <BrowserOnlyApp />;
  }

  return <ElectronApp />;
}
