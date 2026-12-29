import { gitCapabilities } from '../../../shared/utils/session-backend';
import { useWorkspaceNotice, useWorkspaceTargetId } from '../../hooks/useWorkspaceNotice';
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  FileText,
  Hash,
  X,
  Loader2,
  Terminal,
  Globe,
  GitBranch,
  Settings,
  PanelLeftClose,
  Brain,
  Shield,
  Zap,
  Command,
  Layout,
  MessageSquare,
} from 'lucide-react';
import { useEditorStore } from '../../stores/editor.store';
import { useSessionStore, PermissionMode, ThinkingMode, getSupportedPermissionModes, isCodexModel, normalizePermissionModeForModel } from '../../stores/session.store';
import { useUIStore } from '../../stores/ui.store';
import type { Session } from '../../../shared/types';

interface FileEntry {
  name: string;
  path: string;
  relativePath: string;
  type: 'file' | 'folder';
  extension?: string;
}

interface SymbolEntry {
  name: string;
  kind: string;
  path: string;
  relativePath: string;
  lineNumber: number;
  detail: string;
}

interface CommandEntry {
  id: string;
  label: string;
  description: string;
  icon: React.ReactNode;
  category: 'view' | 'agent' | 'git' | 'settings';
  shortcut?: string;
  action: () => void;
}

type SearchMode = 'all' | 'files' | 'symbols' | 'commands' | 'sessions';

interface SearchResult {
  type: 'file' | 'symbol' | 'command' | 'session';
  id: string;
  name: string;
  path?: string;
  relativePath?: string;
  detail?: string;
  lineNumber?: number;
  icon: React.ReactNode;
  shortcut?: string;
  action?: () => void;
  sessionId?: string;
}

function getSessionLocation(session: Session): string {
  if (session.sshConfig) {
    return `${session.sshConfig.username}@${session.sshConfig.host}:${session.sshConfig.remoteWorkdir}`;
  }
  return session.worktreePath || session.repoPath || session.id;
}

function getSessionSearchFields(session: Session): string[] {
  return [
    session.name,
    session.id,
    session.sdkSessionId,
    ...(session.relatedSessionIds || []),
    session.branch,
    session.worktreePath,
    session.repoPath,
    session.sshConfig?.host,
    session.sshConfig?.remoteWorkdir,
  ].filter((value): value is string => Boolean(value));
}

function getSessionIds(session: Session): string[] {
  const ids = [
    session.id,
    session.sdkSessionId,
    ...(session.relatedSessionIds || []),
  ].filter((value): value is string => Boolean(value));
  return Array.from(new Set(ids));
}

function getSessionSearchScore(session: Session, searchQuery: string): number {
  if (!searchQuery) return 0;

  const name = (session.name || '').toLowerCase();
  const sessionIds = getSessionIds(session).map((id) => id.toLowerCase());
  const branch = (session.branch || '').toLowerCase();

  if (sessionIds.some((id) => id === searchQuery)) return 100;
  if (sessionIds.some((id) => id.startsWith(searchQuery))) return 90;
  if (name.startsWith(searchQuery)) return 80;
  if (name.includes(searchQuery)) return 70;
  if (branch.startsWith(searchQuery)) return 60;
  if (branch.includes(searchQuery)) return 50;
  return 10;
}

export function gitSearchCommands(session: Session | undefined, targetId: string | null | undefined, action: () => void): CommandEntry[] {
  if (!session || session.id !== targetId) return [];
  const can = gitCapabilities(session);
  const commands: CommandEntry[] = [];
  const icon = <GitBranch size={16} className="text-fg-4" />;
  if (can.changes) {
    commands.push({ id: 'git-commit', label: 'Git: Commit', description: 'Create a new commit', shortcut: '⌘⏎', category: 'git', icon, action });
  }
  if (can.sync) {
    commands.push(
      { id: 'git-push', label: 'Git: Push', description: 'Push changes to remote', shortcut: '⌘⇧U', category: 'git', icon, action },
      { id: 'git-pull', label: 'Git: Pull', description: 'Pull changes from remote', shortcut: '⌘⇧D', category: 'git', icon, action },
    );
  }
  return commands;
}

export default function QuickSearch() {
  const workspaceTargetId = useWorkspaceTargetId();
  const { isQuickSearchOpen, closeQuickSearch, openFile } = useEditorStore();
  const { activeSessionId, sessions, permissionMode, thinkingMode, selectedModel, setActiveSession, cyclePermissionMode, setPermissionMode, cycleThinkingMode, setThinkingMode } = useSessionStore();
  const {
    toggleSidebar,
    toggleTerminalPanel,
    toggleBrowserPanel,
    toggleGitPanel,
    openSettings,
    isTerminalPanelOpen,
    isBrowserPanelOpen,
    isGitPanelOpen,
    isSidebarOpen,
    isCommandCenterActive,
    toggleCommandCenter,
    cycleSplitRatio,
  } = useUIStore();

  const [query, setQuery] = useState('');
  const notice = useWorkspaceNotice('files', isQuickSearchOpen);
  const [fileError, setFileError] = useState('');
  const [symbolError, setSymbolError] = useState('');
  const [loadingSymbols, setLoadingSymbols] = useState(false);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [allFiles, setAllFiles] = useState<FileEntry[]>([]);
  const [searchMode, setSearchMode] = useState<SearchMode>('all');

  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);

  // Define all available commands
  const commands = useMemo((): CommandEntry[] => {
    const activeSession = sessions.find(session => session.id === activeSessionId);
    const currentModel = activeSessionId
      ? (selectedModel[activeSessionId] || activeSession?.model)
      : undefined;
    const isCodexSession = isCodexModel(currentModel);
    const supportedPermissionModes = getSupportedPermissionModes(currentModel);
    const currentPermissionMode = activeSessionId
      ? normalizePermissionModeForModel(currentModel, permissionMode[activeSessionId])
      : 'acceptEdits';
    const currentThinkingMode = activeSessionId ? (thinkingMode[activeSessionId] || 'thinking') : 'thinking';

    const permissionModeLabels: Record<PermissionMode, string> = {
      'auto': 'Auto',
      'acceptEdits': 'Accept Edits',
      'default': 'Default',
      'bypassPermissions': 'Bypass Permissions',
      'plan': 'Plan Mode',
      'dontAsk': "Don't Ask",
    };

    const thinkingModeLabels: Record<ThinkingMode, string> = {
      // Legacy values (for backward compatibility)
      'off': 'Low',
      'thinking': 'Medium',
      'ultrathink': 'High',
      // New effort levels
      'low': 'Low',
      'medium': 'Medium',
      'high': 'High',
      'xhigh': 'XHigh',
      'max': 'Max',
      'ultra': 'Ultra',
    };

    const permissionCommands: CommandEntry[] = [
      {
        id: 'cycle-permission-mode',
        label: 'Cycle Permission Mode',
        description: `Current: ${permissionModeLabels[currentPermissionMode]}`,
        icon: <Shield size={16} />,
        category: 'agent',
        shortcut: '⌘⇧M',
        action: () => activeSessionId && cyclePermissionMode(activeSessionId),
      },
      ...(supportedPermissionModes.includes('acceptEdits') ? [{
        id: 'set-permission-accept-edits',
        label: 'Set Permission: Accept Edits',
        description: isCodexSession ? 'Codex can edit inside the workspace without prompting' : 'Auto-accept file edits from Claude',
        icon: <Shield size={16} className="text-diff-add" />,
        category: 'agent' as const,
        shortcut: '⌘1',
        action: () => activeSessionId && setPermissionMode(activeSessionId, 'acceptEdits'),
      }] : []),
      ...(supportedPermissionModes.includes('default') ? [{
        id: 'set-permission-default',
        label: 'Set Permission: Default',
        description: 'Ask for confirmation on file edits',
        icon: <Shield size={16} className="text-amber" />,
        category: 'agent' as const,
        shortcut: '⌘2',
        action: () => activeSessionId && setPermissionMode(activeSessionId, 'default'),
      }] : []),
      ...(supportedPermissionModes.includes('plan') ? [{
        id: 'set-permission-plan',
        label: 'Set Permission: Plan Mode',
        description: isCodexSession ? 'Codex stays read-only and returns a plan' : 'Claude will only plan, not execute',
        icon: <Shield size={16} className="text-accent" />,
        category: 'agent' as const,
        shortcut: '⌘3',
        action: () => activeSessionId && setPermissionMode(activeSessionId, 'plan'),
      }] : []),
    ];

    return [
      // View commands
      {
        id: 'toggle-sidebar',
        label: 'Toggle Sidebar',
        description: isSidebarOpen ? 'Hide sidebar' : 'Show sidebar',
        icon: <PanelLeftClose size={16} />,
        category: 'view',
        shortcut: '⌘B',
        action: toggleSidebar,
      },
      {
        id: 'toggle-terminal',
        label: 'Toggle Terminal',
        description: isTerminalPanelOpen ? 'Hide terminal panel' : 'Show terminal panel',
        icon: <Terminal size={16} />,
        category: 'view',
        shortcut: '⌘J',
        action: toggleTerminalPanel,
      },
      {
        id: 'toggle-browser',
        label: 'Toggle Browser Preview',
        description: isBrowserPanelOpen ? 'Hide browser panel' : 'Show browser panel',
        icon: <Globe size={16} />,
        category: 'view',
        shortcut: '⌘⇧P',
        action: toggleBrowserPanel,
      },
      {
        id: 'toggle-git',
        label: 'Toggle Git Panel',
        description: isGitPanelOpen ? 'Hide git panel' : 'Show git panel',
        icon: <GitBranch size={16} />,
        category: 'view',
        shortcut: '⌘⇧G',
        action: toggleGitPanel,
      },
      {
        id: 'cycle-layout',
        label: 'Cycle Split Layout',
        description: 'Toggle between equal, main-focus, and side-focus layouts',
        icon: <Layout size={16} />,
        category: 'view',
        shortcut: '⌘\\',
        action: cycleSplitRatio,
      },
      {
        id: 'open-settings',
        label: 'Open Settings',
        description: 'Open application settings',
        icon: <Settings size={16} />,
        category: 'settings',
        shortcut: '⌘,',
        action: openSettings,
      },

      // Agent mode commands
      ...permissionCommands,

      // Effort level commands (formerly thinking mode)
      {
        id: 'cycle-effort-level',
        label: 'Cycle Effort Level',
        description: `Current: ${thinkingModeLabels[currentThinkingMode] || 'High'}`,
        icon: <Brain size={16} />,
        category: 'agent',
        shortcut: '⌘⇧T',
        action: () => activeSessionId && cycleThinkingMode(activeSessionId),
      },
      {
        id: 'set-effort-low',
        label: 'Set Effort: Low',
        description: 'Fast & efficient - minimal thinking',
        icon: <Brain size={16} className="text-fg-4" />,
        category: 'agent',
        shortcut: '⌘⇧1',
        action: () => activeSessionId && setThinkingMode(activeSessionId, 'low'),
      },
      {
        id: 'set-effort-medium',
        label: 'Set Effort: Medium',
        description: 'Balanced - moderate thinking (10k tokens)',
        icon: <Brain size={16} className="text-fg-4" />,
        category: 'agent',
        shortcut: '⌘⇧2',
        action: () => activeSessionId && setThinkingMode(activeSessionId, 'medium'),
      },
      {
        id: 'set-effort-high',
        label: 'Set Effort: High',
        description: 'Full capability - deep thinking (default)',
        icon: <Brain size={16} className="text-fg-4" />,
        category: 'agent',
        shortcut: '⌘⇧3',
        action: () => activeSessionId && setThinkingMode(activeSessionId, 'high'),
      },
      {
        id: 'set-effort-max',
        label: 'Set Effort: Max',
        description: 'Maximum capability (Opus only)',
        icon: <Zap size={16} className="text-fg-4" />,
        category: 'agent',
        shortcut: '⌘⇧4',
        action: () => activeSessionId && setThinkingMode(activeSessionId, 'max'),
      },

      ...gitSearchCommands(activeSession, workspaceTargetId, () => {
        if (!activeSession?.agentrunConfig || !isGitPanelOpen) toggleGitPanel();
        closeQuickSearch();
      }),
    ];
  }, [
    activeSessionId,
    workspaceTargetId,
    sessions,
    permissionMode,
    thinkingMode,
    selectedModel,
    isSidebarOpen,
    isTerminalPanelOpen,
    isBrowserPanelOpen,
    isGitPanelOpen,
    toggleSidebar,
    toggleTerminalPanel,
    toggleBrowserPanel,
    toggleGitPanel,
    openSettings,
    cycleSplitRatio,
    cyclePermissionMode,
    setPermissionMode,
    cycleThinkingMode,
    setThinkingMode,
    closeQuickSearch,
  ]);

  // Determine search mode based on prefix
  useEffect(() => {
    if (query.startsWith('>')) {
      setSearchMode('commands');
    } else if (query.startsWith('@')) {
      setSearchMode('symbols');
    } else if (query.startsWith('#')) {
      setSearchMode('sessions');
    } else if (query.startsWith('/')) {
      setSearchMode('files');
    } else {
      setSearchMode('all');
    }
  }, [query]);

  // Ignore results from an earlier open or a workspace that has gone to sleep.
  useEffect(() => {
    setAllFiles([]);
    setFileError('');
    setIsLoading(false);
    if (!isQuickSearchOpen || !activeSessionId || notice) return;
    let cancelled = false;
    setIsLoading(true);
    window.electronAPI.fs.listFiles(activeSessionId)
      .then(files => { if (!cancelled) setAllFiles(files); })
      .catch(error => { if (!cancelled) setFileError(String(error)); })
      .finally(() => { if (!cancelled) setIsLoading(false); });
    return () => { cancelled = true; };
  }, [isQuickSearchOpen, activeSessionId, notice]);

  // Focus input when opened
  useEffect(() => {
    if (isQuickSearchOpen && inputRef.current) {
      inputRef.current.focus();
      setQuery('');
      setSelectedIndex(0);
    }
  }, [isQuickSearchOpen]);

  // Filter results based on query and mode
  const filteredResults = useMemo(() => {
    const results: SearchResult[] = [];
    const searchQuery = query.replace(/^[>@/#]/, '').toLowerCase().trim();

    // Add commands - always search commands in 'all' mode or 'commands' mode
    if (searchMode === 'commands' || searchMode === 'all') {
      const filteredCommands = commands.filter(cmd => {
        if (!searchQuery) return true;
        return (
          cmd.label.toLowerCase().includes(searchQuery) ||
          cmd.description.toLowerCase().includes(searchQuery) ||
          cmd.category.toLowerCase().includes(searchQuery)
        );
      });

      // When no query in 'all' mode, only show a few commands
      // When there's a query, show all matching commands
      const commandsToShow = (!searchQuery && searchMode === 'all')
        ? filteredCommands.slice(0, 5)
        : filteredCommands;

      commandsToShow.forEach(cmd => {
        results.push({
          type: 'command',
          id: cmd.id,
          name: cmd.label,
          detail: cmd.description,
          icon: cmd.icon,
          shortcut: cmd.shortcut,
          action: cmd.action,
        });
      });
    }

    // Add sessions. Normal Cmd+K searches include matching sessions; # narrows to sessions.
    if (searchMode === 'sessions' || (searchMode === 'all' && searchQuery)) {
      const sessionResults = sessions
        .filter((session) => {
          if (!searchQuery) return true;
          return getSessionSearchFields(session)
            .some((field) => field.toLowerCase().includes(searchQuery));
        })
        .sort((a, b) => {
          const scoreDelta = getSessionSearchScore(b, searchQuery) - getSessionSearchScore(a, searchQuery);
          if (scoreDelta !== 0) return scoreDelta;
          return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
        })
        .slice(0, searchMode === 'all' ? 8 : 30);

      sessionResults.forEach((session) => {
        const sessionIds = getSessionIds(session).join(' / ');

        results.push({
          type: 'session',
          id: `session-${session.id}`,
          sessionId: session.id,
          name: session.name,
          relativePath: getSessionLocation(session),
          detail: `${session.branch || 'no branch'} - ${sessionIds}`,
          icon: <MessageSquare size={16} className={session.sshConfig ? 'text-accent' : 'text-fg-4'} />,
          shortcut: session.status,
        });
      });
    }

    // Add files
    if (!notice && (searchMode === 'files' || searchMode === 'all')) {
      const fileResults = allFiles
        .filter(f => {
          if (f.type !== 'file') return false;
          if (!searchQuery) return true;
          const name = f.name.toLowerCase();
          const path = f.relativePath.toLowerCase();

          // Check for fuzzy match
          if (name.includes(searchQuery) || path.includes(searchQuery)) {
            return true;
          }

          // Check for initials match (e.g., "qs" matches "QuickSearch")
          const initials = f.name
            .split(/[-_./]/)
            .map(part => part[0]?.toLowerCase())
            .join('');
          if (initials.includes(searchQuery)) {
            return true;
          }

          return false;
        })
        .slice(0, searchMode === 'all' ? 10 : 20);

      // Sort by relevance (exact name match first, then path match)
      fileResults.sort((a, b) => {
        if (!searchQuery) return 0;
        const aNameMatch = a.name.toLowerCase().startsWith(searchQuery);
        const bNameMatch = b.name.toLowerCase().startsWith(searchQuery);
        if (aNameMatch && !bNameMatch) return -1;
        if (!aNameMatch && bNameMatch) return 1;
        return a.relativePath.length - b.relativePath.length;
      });

      fileResults.forEach(f => {
        results.push({
          type: 'file',
          id: f.path,
          name: f.name,
          path: f.path,
          relativePath: f.relativePath,
          icon: <FileText size={16} className="text-fg-4" />,
        });
      });
    }

    // Add symbol search (async, handled separately)
    // Symbols are loaded via useEffect below

    return results;
  }, [query, searchMode, allFiles, commands, sessions, notice]);

  // Async symbol search
  useEffect(() => {
    setSymbolError('');
    setLoadingSymbols(false);
    if (!isQuickSearchOpen || searchMode !== 'symbols' || !activeSessionId) return;

    const searchQuery = query.replace(/^@/, '').trim();
    if (notice || searchQuery.length < 2) {
      setResults(filteredResults);
      return;
    }

    setLoadingSymbols(true);
    let cancelled = false;
    window.electronAPI.fs.searchSymbols(activeSessionId, searchQuery)
      .then((symbols: SymbolEntry[]) => {
        if (cancelled) return;
        const symbolResults: SearchResult[] = symbols.map(s => ({
          type: 'symbol' as const,
          id: `${s.path}:${s.lineNumber}`,
          name: s.name,
          path: s.path,
          relativePath: s.relativePath,
          detail: `${s.kind} - ${s.detail}`,
          lineNumber: s.lineNumber,
          icon: <Hash size={16} className="text-fg-4" />,
        }));
        setResults([...filteredResults, ...symbolResults]);
        setLoadingSymbols(false);
      })
      .catch((error) => {
        if (cancelled) return;
        setSymbolError(String(error));
        setResults(filteredResults);
        setLoadingSymbols(false);
      });
    return () => { cancelled = true; };
  }, [query, searchMode, activeSessionId, filteredResults, notice, isQuickSearchOpen]);

  // Update results when filtered results change (non-symbol modes)
  useEffect(() => {
    if (searchMode !== 'symbols') {
      setResults(filteredResults);
      setSelectedIndex(0);
    }
  }, [filteredResults, searchMode]);

  // Handle keyboard navigation
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setSelectedIndex(i => Math.min(i + 1, results.length - 1));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setSelectedIndex(i => Math.max(i - 1, 0));
        break;
      case 'Enter':
        e.preventDefault();
        if (results[selectedIndex]) {
          handleSelect(results[selectedIndex]);
        }
        break;
      case 'Escape':
        e.preventDefault();
        closeQuickSearch();
        break;
      case 'Tab':
        e.preventDefault();
        // Cycle through search modes
        if (e.shiftKey) {
          setQuery(prev => {
            if (prev.startsWith('>')) return '#' + prev.slice(1);
            if (prev.startsWith('#')) return '@' + prev.slice(1);
            if (prev.startsWith('@')) return '/' + prev.slice(1);
            if (prev.startsWith('/')) return prev.slice(1);
            return '>' + prev;
          });
        } else {
          setQuery(prev => {
            if (prev.startsWith('>')) return prev.slice(1);
            if (prev.startsWith('#')) return '>' + prev.slice(1);
            if (prev.startsWith('@')) return '#' + prev.slice(1);
            if (prev.startsWith('/')) return '@' + prev.slice(1);
            return '/' + prev;
          });
        }
        break;
    }
  }, [results, selectedIndex, closeQuickSearch]);

  // Handle selection
  const handleSelect = useCallback((result: SearchResult) => {
    if (result.type === 'command' && result.action) {
      result.action();
      closeQuickSearch();
    } else if (result.type === 'session' && result.sessionId) {
      if (isCommandCenterActive) {
        toggleCommandCenter();
      }
      setActiveSession(result.sessionId);
      closeQuickSearch();
    } else if (result.type === 'file' || result.type === 'symbol') {
      if (!notice && result.path && activeSessionId) {
        openFile(result.path, result.lineNumber, activeSessionId);
      }
      closeQuickSearch();
    }
  }, [isCommandCenterActive, toggleCommandCenter, setActiveSession, openFile, closeQuickSearch, notice, activeSessionId]);

  // Scroll selected item into view
  useEffect(() => {
    if (resultsRef.current) {
      const selectedElement = resultsRef.current.children[selectedIndex] as HTMLElement;
      if (selectedElement) {
        selectedElement.scrollIntoView({ block: 'nearest' });
      }
    }
  }, [selectedIndex]);

  // Handle click outside to close
  const handleBackdropClick = useCallback((e: React.MouseEvent) => {
    if (e.target === e.currentTarget) {
      closeQuickSearch();
    }
  }, [closeQuickSearch]);

  // Get placeholder text based on mode
  const getPlaceholder = () => {
    switch (searchMode) {
      case 'commands':
        return 'Type a command...';
      case 'sessions':
        return 'Search sessions by name or ID...';
      case 'symbols':
        return 'Search symbols...';
      case 'files':
        return 'Search files...';
      default:
        return 'Search sessions, files, symbols, or commands...';
    }
  };

  // Get mode indicator
  const getModeIndicator = () => {
    switch (searchMode) {
      case 'commands':
        return <span className="font-mono text-[9.5px] uppercase text-fg-3 px-1.5 py-0.5 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.16)]">Commands</span>;
      case 'sessions':
        return <span className="font-mono text-[9.5px] uppercase text-fg-3 px-1.5 py-0.5 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.16)]">Sessions</span>;
      case 'symbols':
        return <span className="font-mono text-[9.5px] uppercase text-fg-3 px-1.5 py-0.5 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.16)]">Symbols</span>;
      case 'files':
        return <span className="font-mono text-[9.5px] uppercase text-fg-3 px-1.5 py-0.5 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.16)]">Files</span>;
      default:
        return null;
    }
  };

  if (!isQuickSearchOpen) return null;
  const searchNotice = searchMode === 'commands' || searchMode === 'sessions'
    ? undefined : notice || (searchMode === 'symbols' ? symbolError : fileError);

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh] bg-black/60"
      onClick={handleBackdropClick}
    >
      <div className="w-[600px] max-w-[90vw] bg-ink-1 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1),0_12px_40px_rgba(0,0,0,0.45)] overflow-hidden">
        {/* Search input */}
        <div className="flex items-center gap-3 px-4 py-3 border-b border-line">
          <Command size={16} className="text-fg-4 flex-shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={getPlaceholder()}
            className="flex-1 bg-transparent text-fg text-[14px] outline-none placeholder:text-fg-5"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
          />
          {getModeIndicator()}
          {(isLoading || loadingSymbols) && <Loader2 size={15} className="text-accent animate-spin" />}
          <button
            onClick={closeQuickSearch}
            className="w-7 h-7 flex items-center justify-center hover:bg-claude-surface-hover transition-colors"
          >
            <X size={15} className="text-fg-4" />
          </button>
        </div>

        {searchNotice && (
          <div className="px-4 py-2 text-center text-fg-4 text-[13px]">{searchNotice}</div>
        )}
        {/* Results */}
        <div
          ref={resultsRef}
          className="max-h-[400px] overflow-y-auto"
        >
          {results.length === 0 ? searchNotice ? null : (
            <div className="px-4 py-8 text-center text-fg-4 text-[13px]">
              {query.trim() ? 'No results found' : (
                <div className="space-y-2">
                  <p>Type to search...</p>
                  <div className="flex justify-center gap-4 font-mono text-[10.5px] text-fg-5">
                    <span><kbd className="px-1 bg-ink-4 text-fg-3">&gt;</kbd> commands</span>
                    <span><kbd className="px-1 bg-ink-4 text-fg-3">#</kbd> sessions</span>
                    <span><kbd className="px-1 bg-ink-4 text-fg-3">@</kbd> symbols</span>
                    <span><kbd className="px-1 bg-ink-4 text-fg-3">/</kbd> files</span>
                  </div>
                </div>
              )}
            </div>
          ) : (
            results.map((result, index) => (
              <button
                key={result.id}
                onClick={() => handleSelect(result)}
                className={`w-full min-h-[36px] flex items-center gap-3 px-4 py-1.5 text-left transition-colors ${
                  index === selectedIndex
                    ? 'bg-[#262626] text-fg'
                    : 'text-fg-2 hover:bg-claude-surface-hover'
                }`}
              >
                <span className="flex-shrink-0">{result.icon}</span>
                <div className="flex-1 min-w-0">
                  <div className="text-[13px] truncate">
                    {result.name}
                  </div>
                  {result.detail && (
                    <div className="text-[11.5px] text-fg-4 truncate">
                      {result.relativePath && `${result.relativePath} - `}
                      {result.detail}
                    </div>
                  )}
                  {!result.detail && result.relativePath && (
                    <div className="font-mono text-[11px] text-fg-4 truncate">
                      {result.relativePath}
                    </div>
                  )}
                </div>
                {result.shortcut && (
                  <span className="font-mono text-[10.5px] text-fg-3 bg-ink-4 px-1.5 py-0.5">
                    {result.shortcut}
                  </span>
                )}
                {result.lineNumber && (
                  <span className="font-mono text-[11px] text-fg-5">
                    :{result.lineNumber}
                  </span>
                )}
              </button>
            ))
          )}
        </div>

        {/* Footer with hints */}
        <div className="px-4 py-2 border-t border-line font-mono text-[10.5px] text-fg-5 flex items-center gap-4">
          <span><kbd className="px-1 bg-ink-4 text-fg-3">↑↓</kbd> navigate</span>
          <span><kbd className="px-1 bg-ink-4 text-fg-3">↵</kbd> select</span>
          <span><kbd className="px-1 bg-ink-4 text-fg-3">tab</kbd> switch mode</span>
          <span><kbd className="px-1 bg-ink-4 text-fg-3">esc</kbd> close</span>
        </div>
      </div>
    </div>
  );
}
