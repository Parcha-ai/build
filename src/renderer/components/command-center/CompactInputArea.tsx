import React, { useState, useRef, useCallback, useEffect } from 'react';
import { Square } from 'lucide-react';
import { workspaceUnavailableMessage } from '../../../shared/utils/session-backend';
import { useSessionStore, type PermissionMode } from '../../stores/session.store';
import CommandAutocomplete from '../chat/CommandAutocomplete';
import type { AgentDefinition, Command, Skill } from '../../../shared/types';

const PERMISSION_PROMPTS: Record<PermissionMode, { prompt: string; color: string }> = {
  auto: { prompt: '⚡', color: 'text-accent-text' },
  acceptEdits: { prompt: '>>', color: 'text-fg-3' },
  default: { prompt: '>', color: 'text-amber' },
  bypassPermissions: { prompt: '>>>', color: 'text-diff-del-text' },
  plan: { prompt: '?', color: 'text-accent-text' },
  dontAsk: { prompt: '#', color: 'text-fg-5' },
};

interface CompactInputAreaProps {
  sessionId: string;
  disabled?: boolean;
  isStreaming: boolean;
}

type ExtensionScanResult = {
  commands: Command[];
  skills: Skill[];
  agents: AgentDefinition[];
};

const EXTENSION_SCAN_CACHE_TTL_MS = 5 * 60 * 1000;
const extensionScanCache = new Map<string, {
  expiresAt: number;
  promise: Promise<ExtensionScanResult>;
}>();

export default function CompactInputArea({ sessionId, disabled, isStreaming }: CompactInputAreaProps) {
  const [input, setInput] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const sendMessage = useSessionStore((s) => s.sendMessage);
  const interruptAndSend = useSessionStore((s) => s.interruptAndSend);
  const cancelStream = useSessionStore((s) => s.cancelStream);
  const permissionMode = useSessionStore(useCallback((s) => s.permissionMode[sessionId] || 'bypassPermissions', [sessionId]));

  // Command/skill autocomplete state
  const [showCommands, setShowCommands] = useState(false);
  const [commandQuery, setCommandQuery] = useState('');
  const [commandType, setCommandType] = useState<'command' | 'skill' | 'agent'>('command');
  const [commandPosition, setCommandPosition] = useState({ top: 0, left: 0 });
  const [commandStartIndex, setCommandStartIndex] = useState(-1);
  const [commands, setCommands] = useState<Command[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [agents, setAgents] = useState<AgentDefinition[]>([]);

  const currentSession = useSessionStore(s => s.sessions.find(item => item.id === sessionId));
  const projectPath = currentSession?.worktreePath;
  const canScan = !!currentSession && !workspaceUnavailableMessage(currentSession, 'files');

  // Clear the previous chat's menu before loading or consulting the cache.
  useEffect(() => {
    setCommands([]);
    setSkills([]);
    setAgents([]);
    if (!canScan) return;

    const cacheKey = `${sessionId}:${projectPath || ''}`;
    const now = Date.now();
    const cached = extensionScanCache.get(cacheKey);
    let cancelled = false;
    let entry = cached && cached.expiresAt > now ? cached : null;

    if (!entry) {
      const promise = Promise.all([
        window.electronAPI.extensions.scanCommands({ sessionId, projectPath }),
        window.electronAPI.extensions.scanSkills({ sessionId, projectPath }),
        window.electronAPI.extensions.scanAgents({ sessionId, projectPath }),
      ]).then(([cmds, skls, agts]) => ({
        commands: cmds || [],
        skills: skls || [],
        agents: agts || [],
      }));
      entry = { expiresAt: now + EXTENSION_SCAN_CACHE_TTL_MS, promise };
      extensionScanCache.set(cacheKey, entry);
    }

    entry.promise.then(({ commands, skills, agents }) => {
      if (cancelled) return;
      setCommands(commands);
      setSkills(skills);
      setAgents(agents);
    }).catch(err => {
      extensionScanCache.delete(cacheKey);
      if (cancelled) return;
      console.error('[CompactInputArea] Error loading extensions:', err);
    });

    return () => {
      cancelled = true;
    };
  }, [sessionId, projectPath, canScan]);

  const config = PERMISSION_PROMPTS[permissionMode];

  useEffect(() => {
    setInput('');
    setShowCommands(false);
    setCommandQuery('');
    setCommandStartIndex(-1);
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
  }, [sessionId]);

  const handleSend = useCallback(() => {
    const trimmed = input.trim();
    if (!trimmed || disabled) return;
    sendMessage(sessionId, trimmed);
    setInput('');
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
  }, [input, disabled, sessionId, sendMessage]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    const primaryEnter = e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey;
    if (primaryEnter) {
      e.preventDefault();
      const trimmed = input.trim();
      if (!trimmed || disabled) return;
      setInput('');
      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto';
      }
      if (isStreaming) {
        interruptAndSend(sessionId, trimmed);
      } else {
        sendMessage(sessionId, trimmed);
      }
      return;
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      handleSend();
    }
    if (e.key === 'Escape' && showCommands) {
      setShowCommands(false);
    }
  }, [disabled, handleSend, input, interruptAndSend, isStreaming, sendMessage, sessionId, showCommands]);

  const handleInput = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    const cursorPos = e.target.selectionStart;
    setInput(value);

    // Auto-resize
    const el = e.target;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 80) + 'px';

    if (!canScan) return;

    // Detect slash commands
    const textBeforeCursor = value.slice(0, cursorPos);
    const lastSlashIndex = textBeforeCursor.lastIndexOf('/');
    if (lastSlashIndex !== -1) {
      const textAfterSlash = textBeforeCursor.slice(lastSlashIndex + 1);
      const charBeforeSlash = value[lastSlashIndex - 1];
      const isValidStart = lastSlashIndex === 0 || /\s/.test(charBeforeSlash);
      const hasNoSpaces = !/\s/.test(textAfterSlash);

      if (isValidStart && hasNoSpaces) {
        if (containerRef.current) {
          const containerRect = containerRef.current.getBoundingClientRect();
          setCommandPosition({
            top: Math.max(10, containerRect.top - 270),
            left: containerRect.left,
          });
        }
        setShowCommands(true);
        setCommandType('command');
        setCommandQuery(textAfterSlash);
        setCommandStartIndex(lastSlashIndex);
        return;
      }
    }

    // Check for @agent- mentions
    const lastAtIndex = textBeforeCursor.lastIndexOf('@');
    if (lastAtIndex !== -1) {
      const textAfterAt = textBeforeCursor.slice(lastAtIndex + 1);
      const charBeforeAt = value[lastAtIndex - 1];
      const isValidStart = lastAtIndex === 0 || /\s/.test(charBeforeAt);
      const hasNoSpaces = !/\s/.test(textAfterAt);

      if (isValidStart && hasNoSpaces && textAfterAt.startsWith('agent-')) {
        if (containerRef.current) {
          const containerRect = containerRef.current.getBoundingClientRect();
          setCommandPosition({
            top: Math.max(10, containerRect.top - 270),
            left: containerRect.left,
          });
        }
        setShowCommands(true);
        setCommandType('agent');
        setCommandQuery(textAfterAt.replace('agent-', ''));
        setCommandStartIndex(lastAtIndex);
        return;
      }
    }

    setShowCommands(false);
    setCommandQuery('');
    setCommandStartIndex(-1);
  }, [canScan]);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handleCommandSelect = useCallback((item: any) => {
    const itemType = item.itemType || commandType;

    if (itemType === 'command' || itemType === 'skill') {
      const before = input.slice(0, commandStartIndex);
      setInput(before + `/${item.name}`);
    } else if (itemType === 'agent') {
      const before = input.slice(0, commandStartIndex);
      setInput(before + `@agent-${item.name}`);
    }

    setShowCommands(false);
    setCommandQuery('');
    setCommandStartIndex(-1);
    textareaRef.current?.focus();
  }, [input, commandStartIndex, commandType]);

  return (
    <div ref={containerRef} className="mx-2 mb-2 px-2.5 py-2 bg-ink-3 relative shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1),0_12px_40px_rgba(0,0,0,0.35)]">
      <div className="flex items-end gap-1.5">
        <span className={`${config.color} font-mono text-[11.5px] leading-6 flex-shrink-0`}>
          {config.prompt}
        </span>
        <textarea
          ref={textareaRef}
          value={input}
          onChange={handleInput}
          onKeyDown={handleKeyDown}
          placeholder={disabled ? 'Session not running' : 'Message...'}
          disabled={disabled}
          rows={1}
          className="flex-1 bg-transparent text-fg text-[13px] resize-none focus:outline-none placeholder:text-fg-4 leading-6 caret-accent"
          style={{ minHeight: '24px', maxHeight: '80px' }}
        />
        {isStreaming && (
          <button
            onClick={() => cancelStream(sessionId)}
            className="flex h-6 w-6 items-center justify-center bg-fg text-ink-0 hover:bg-white flex-shrink-0"
            title="Stop"
          >
            <Square size={10} fill="currentColor" strokeWidth={0} />
          </button>
        )}
      </div>

      {/* Command/Skill/Agent Autocomplete */}
      {canScan && showCommands && (
        <CommandAutocomplete
          query={commandQuery}
          type={commandType}
          commands={commands}
          skills={skills}
          agents={agents}
          position={commandPosition}
          onSelect={handleCommandSelect}
          onClose={() => setShowCommands(false)}
        />
      )}
    </div>
  );
}
