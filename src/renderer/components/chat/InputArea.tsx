import React, { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from 'react';
import FloatingAboveAnchor from './FloatingAboveAnchor';
import { X, Image, FileCode, Target, File, Folder, Brain, Square, Code, Smartphone, RefreshCw, Paperclip, Workflow, MoreHorizontal, Shield, ChevronDown, Check, Plus, ArrowUp, Lightbulb, RadioTower, Zap, FileType, ShieldQuestion, ShieldOff, ShieldX, PencilLine, ClipboardList, MessageSquare } from 'lucide-react';
import NewChatSettingsRow from './NewChatSettingsRow';
import { agentRunChoiceBlock, AgentRunModelButton, AgentRunModelNotice, AgentRunModelPicker, RetryEarlierSend } from './AgentRunModelPicker';
import { isCaptainSession } from '../../../shared/utils/captain';
import { annotationChipLabel, annotationOf } from '../../../shared/utils/browser-annotations';
import { siblingWorkspace } from '../../utils/sibling-workspace';
import { useChatDraftStore } from '../../stores/chat-draft.store';
import { admitAgentRunDraft, agentRunInput, agentRunPlaceholder, composerGStack, showComposerAction } from '../../utils/session-input';
import { useSessionStore, type PermissionMode, type ThinkingMode, type EffortLevel, migrateThinkingMode, normalizePermissionModeForModel, getSupportedPermissionModes, supportsEffortLevel } from '../../stores/session.store';
import { getKnownModelPricing } from '../../../shared/config/model-pricing';
import { useUIStore } from '../../stores/ui.store';
import { useAudioStore } from '../../stores/audio.store';
import MentionAutocomplete, { type Mention } from './MentionAutocomplete';
import CommandAutocomplete, { type CommandAutocompleteHandle } from './CommandAutocomplete';
import { MessageQueuePanel } from './MessageQueuePanel';
import ConnectionBanner from './ConnectionBanner';
import SecureInput from './SecureInput';
import CompactionSwitchNotice from './CompactionSwitchNotice';
import { VoiceComposerControl, type VoiceComposerControlHandle, type VoiceComposerRemoteState } from './VoiceComposerControl';
import { DictationButton } from './DictationButton';
import { AutoRouteBadge, formatHarnessModelLabel, inferHarnessFromModel } from './AutoRouteBadge';
import { GSTACK_MODE_META } from '../../../shared/types';
import { PARABLE_MODE_ID } from '../../../shared/config/parable';
import { getBrowserPartitionId } from '../../../shared/utils/browser-partition';
import { APP_VOICE_SESSION_ID } from '../../utils/voice-session-directory';

// Permission mode config for UI - using terminal-style prompts
const PERMISSION_MODE_CONFIG: Record<PermissionMode, { prompt: string; label: string; color: string; description: string }> = {
  auto: {
    prompt: '⚡',
    label: 'AUTO',
    color: 'text-accent-text',
    description: 'Smart auto-approve — Claude decides when to ask',
  },
  acceptEdits: {
    prompt: '>>',
    label: 'ACCEPT EDITS',
    color: 'text-fg-2',
    description: 'Auto-accept edits',
  },
  default: {
    prompt: '>',
    label: 'ASK',
    color: 'text-amber',
    description: 'Require approval',
  },
  bypassPermissions: {
    prompt: '>>>',
    label: 'BYPASS',
    color: 'text-diff-del-text',
    description: 'Bypass all permissions — full autonomous',
  },
  plan: {
    prompt: '?',
    label: 'PLAN',
    color: 'text-accent-text',
    description: 'Planning mode (no execution)',
  },
  dontAsk: {
    prompt: '#',
    label: 'DENY',
    color: 'text-fg-4',
    description: "Don't ask (deny if not pre-approved)",
  },
};

// Effort level config for UI (replaces thinking mode)
const EFFORT_LEVEL_CONFIG: Record<ThinkingMode, { label: string; color: string; description: string }> = {
  // Legacy values (for backward compatibility during migration)
  off: {
    label: 'LOW',
    color: '',
    description: 'Fast & efficient - minimal thinking',
  },
  thinking: {
    label: 'MED',
    color: '',
    description: 'Balanced - moderate thinking (10k tokens)',
  },
  ultrathink: {
    label: 'HIGH',
    color: 'is-accent',
    description: 'Full capability - deep thinking (default)',
  },
  // New effort levels
  low: {
    label: 'LOW',
    color: '',
    description: 'Fast & efficient - minimal thinking',
  },
  medium: {
    label: 'MED',
    color: '',
    description: 'Balanced - moderate thinking (10k tokens)',
  },
  high: {
    label: 'HIGH',
    color: 'is-accent',
    description: 'Full capability - deep thinking (default)',
  },
  xhigh: {
    label: 'XHIGH',
    color: 'is-accent',
    description: 'Extended deep thinking - more thorough reasoning',
  },
  max: {
    label: 'MAX',
    color: 'is-accent',
    description: 'Maximum capability',
  },
  ultra: {
    label: 'ULTRA',
    color: 'text-pink-400',
    description: 'Maximum reasoning with automatic task delegation',
  },
};

// Icon per approval mode. The composer shows just the icon (tinted by mode
// colour); the menu shows icon + label + description.
const PERMISSION_MODE_ICON: Record<PermissionMode, typeof Shield> = {
  auto: Zap,
  acceptEdits: PencilLine,
  default: ShieldQuestion,
  bypassPermissions: ShieldOff,
  plan: ClipboardList,
  dontAsk: ShieldX,
};

const PERMISSION_MODE_NAME: Record<PermissionMode, string> = {
  auto: 'Auto',
  acceptEdits: 'Accept edits',
  default: 'Ask',
  bypassPermissions: 'Bypass',
  plan: 'Plan',
  dontAsk: 'Deny unapproved',
};

// Effort reads as signal bars: one bar per level, lit up to the current one.
const EFFORT_BAR_LEVEL: Record<string, number> = { LOW: 1, MED: 2, HIGH: 3, XHIGH: 4, MAX: 5 };

function EffortBars({ label, className = '' }: { label: string; className?: string }) {
  const lit = EFFORT_BAR_LEVEL[label] ?? 3;
  return (
    <svg width="15" height="13" viewBox="0 0 15 13" className={className} aria-hidden="true">
      {[0, 1, 2, 3, 4].map((i) => {
        const h = 3 + i * 2.5;
        return (
          <rect
            key={i}
            x={i * 3}
            y={13 - h}
            width="2"
            height={h}
            rx="0.8"
            fill="currentColor"
            opacity={i < lit ? 1 : 0.22}
          />
        );
      })}
    </svg>
  );
}

// Human-readable effort names for the composer pill (mockup: "Ultrathink").
const EFFORT_DISPLAY_NAME: Record<string, string> = {
  LOW: 'Low effort',
  MED: 'Medium effort',
  HIGH: 'High effort',
  XHIGH: 'Extra-high effort',
  MAX: 'Max effort',
};

interface SystemInfo {
  tools: string[];
  model: string;
}

type SlashCommandItem = {
  name: string;
  description: string;
  scope: string;
  itemType: string;
  gstackId?: string | null;
  cascadeEnabled?: boolean;
};

type ExtensionScanResult = {
  commands: SlashCommandItem[];
  skills: any[];
  agents: any[];
  gstackCommands: SlashCommandItem[];
  failed: boolean;
};

const EXTENSION_SCAN_CACHE_TTL_MS = 5 * 60 * 1000;
// Below this toolbar width the mode/effort pills drop their text labels.
const TOOLBAR_COMPACT_WIDTH = 440;
const extensionScanCache = new Map<string, {
  expiresAt: number;
  promise: Promise<ExtensionScanResult>;
}>();

// Command Center can mount multiple composers. Track this one, not the globally active tab.
function useComposerGStack(sessionId: string) {
  const mountedId = useRef<string | null>(null);
  useLayoutEffect(() => {
    mountedId.current = sessionId;
    return () => { mountedId.current = null; };
  }, [sessionId]);
  return useMemo(() => composerGStack(sessionId, () =>
    useSessionStore.getState().sessions.find((s) => s.id === mountedId.current)
  ), [sessionId]);
}

// GStack skill launcher — discovers real gstack skills from disk and invokes them via /command messages
function GStackLauncher({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const gstack = useComposerGStack(sessionId);
  const menuRef = useRef<HTMLDivElement>(null);
  const [skills, setSkills] = useState<Array<{ id: string; name: string; shortName: string; description: string; color: string; category: string }>>([]);
  const [isInstalled, setIsInstalled] = useState(true);
  const [isInstalling, setIsInstalling] = useState(false);
  const sendMessage = useSessionStore((s) => s.sendMessage);

  useEffect(() => {
    gstack.isInstalled().then(installed => {
      setIsInstalled(installed);
      if (installed) {
        gstack.getModes().then(setSkills).catch((error) => {
          console.warn('[GStackLauncher] Failed to load modes:', error);
        });
      }
    }).catch((error) => {
      console.warn('[GStackLauncher] Failed to check installation:', error);
    });
  }, [gstack]);

  useEffect(() => {
    const handleMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) onClose();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [onClose]);

  const handleInstall = async () => {
    setIsInstalling(true);
    const result = await gstack.install();
    setIsInstalling(false);
    if (result.success) {
      setIsInstalled(true);
      const modes = await gstack.getModes();
      setSkills(modes);
    }
  };

  const handleSelect = (skillId: string) => {
    onClose();
    // Send /{skillId} as a message — Claude Code invokes the real gstack skill
    sendMessage(sessionId, `/${skillId}`);
  };

  // Group skills by category
  const categories = ['Strategy', 'Design', 'Development', 'Testing', 'Analysis', 'Safety'];
  const grouped = categories.map(cat => ({
    label: cat,
    skills: skills.filter(s => s.category === cat),
  })).filter(g => g.skills.length > 0);

  return (
    <div
      ref={menuRef}
      className="build-composer-menu fixed w-72 z-50 overflow-hidden"
      style={{ bottom: '80px', maxHeight: 'calc(100vh - 120px)' }}
    >
      <div className="build-composer-menu-label flex items-center justify-between">
        <span>GStack Skills</span>
        {isInstalled && (
          <span className="font-mono normal-case tracking-normal text-[10.5px] text-fg-5">{skills.length} skills</span>
        )}
      </div>

      {!isInstalled ? (
        <div className="p-3 text-center">
          <p className="text-[12.5px] text-fg-3 mb-3">
            GStack is not installed. Install Garry Tan's Claude Code operating system?
          </p>
          <button
            onClick={handleInstall}
            disabled={isInstalling}
            className="h-8 px-3 bg-fg text-ink-0 text-[12.5px] font-semibold hover:bg-white disabled:opacity-50"
          >
            {isInstalling ? 'Installing...' : 'Install GStack'}
          </button>
        </div>
      ) : (
        <div className="max-h-[400px] overflow-y-auto">
          {grouped.map((group, gi) => (
            <div key={group.label}>
              {gi > 0 && <div className="build-composer-menu-divider" />}
              <div className="build-composer-menu-label">
                {group.label}
              </div>
              {group.skills.map((skill) => (
                <button
                  key={skill.id}
                  onClick={() => handleSelect(skill.id)}
                  className="build-composer-menu-item !gap-2 !py-1.5"
                >
                  <span
                    className="text-[9px] font-bold font-mono px-1 flex-shrink-0"
                    style={{ backgroundColor: `${skill.color}25`, color: skill.color }}
                  >
                    {skill.shortName}
                  </span>
                  <div className="min-w-0">
                    <span className="font-mono text-[12px] text-fg truncate block">/{skill.id}</span>
                    <span className="text-[11.5px] text-fg-3 truncate block">{skill.description}</span>
                  </div>
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface InputAreaProps {
  sessionId: string;
  disabled?: boolean;
  systemInfo?: SystemInfo | null;
  isStreaming?: boolean;
}

interface Attachment {
  type: 'file' | 'image' | 'dom_element' | 'mention';
  name: string;
  content: string;
  screenshot?: string;
  path?: string;
  metadata?: Record<string, unknown>;
  subType?: 'file' | 'folder' | 'symbol'; // For mentions: preserves the original type
}

// Stable empty arrays to avoid reference changes when session data is missing
const EMPTY_QUEUE: never[] = [];
const EMPTY_MODELS: never[] = [];
const EMPTY_ATTACHMENTS: Attachment[] = [];
const composerTextDrafts = new Map<string, string>();
const composerAttachmentDrafts = new Map<string, Attachment[]>();
const PLAN_MODE_NUDGE_SUPPRESSED_KEY = 'grep-plan-mode-nudge-suppressed';
const SUBMITTED_INPUT_ECHO_SUPPRESS_MS = 60_000;
const MAX_PASTED_FILE_BYTES = 5 * 1024 * 1024;
const TEXT_FILE_EXTENSIONS = new Set([
  'csv', 'tsv', 'txt', 'md', 'markdown', 'json', 'jsonl', 'yaml', 'yml', 'toml',
  'xml', 'html', 'css', 'js', 'jsx', 'ts', 'tsx', 'py', 'rb', 'go', 'rs', 'java',
  'kt', 'swift', 'c', 'cc', 'cpp', 'h', 'hpp', 'sql', 'sh', 'bash', 'zsh', 'env',
  'log', 'psv',
]);

function isPlanModeNudgeSuppressed(): boolean {
  try {
    return localStorage.getItem(PLAN_MODE_NUDGE_SUPPRESSED_KEY) === 'true';
  } catch {
    return false;
  }
}

function suppressPlanModeNudge(): void {
  try {
    localStorage.setItem(PLAN_MODE_NUDGE_SUPPRESSED_KEY, 'true');
  } catch {
    // Ignore storage errors.
  }
}

function isSupportedTextFile(file: File): boolean {
  if (file.type.startsWith('text/')) return true;
  if (file.type === 'application/json' || file.type === 'application/xml') return true;
  if (file.type === 'text/csv' || file.type === 'application/csv') return true;
  const ext = file.name.split('.').pop()?.toLowerCase();
  return !!ext && TEXT_FILE_EXTENSIONS.has(ext);
}

function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
    reader.readAsText(file);
  });
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result as string;
      resolve(dataUrl.split(',')[1] || dataUrl);
    };
    reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

const MAX_DROPPED_FILE_BYTES = 25 * 1024 * 1024;
/** Files attached by path are copied to the agent, not read into the app; this only stops accidents. */
const MAX_PATH_ATTACHMENT_BYTES = 4 * 1024 * 1024 * 1024;

function formatAttachmentSize(bytes: number): string {
  return bytes >= 1024 * 1024 * 1024 ? `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 / 1024))} MB`;
}

function shouldSuggestPlanModeNudge(
  text: string,
  attachments: Attachment[],
  currentModel: string,
  currentMode: PermissionMode,
  cascadeActive: boolean,
): boolean {
  if (currentModel === 'auto' || currentModel === PARABLE_MODE_ID || cascadeActive || currentMode === 'plan' || isPlanModeNudgeSuppressed()) return false;

  const trimmed = text.trim();
  if (!trimmed) return false;

  const lower = trimmed.toLowerCase();
  const hasVisualContext = attachments.some((attachment) => attachment.type === 'image' || attachment.type === 'dom_element');
  const broadScope = /\b(site|website|landing|homepage|hero|page|section|sections|overall|whole|entire|full|all|end[- ]to[- ]end|rewrite)\b/.test(lower);
  const planningIntent = /\b(plan|strategy|positioning|messaging|narrative|information architecture|content strategy|copy strategy|rewrite strategy|approach|direction)\b/.test(lower);
  const copyRewriteIntent = /\b(copy|rewrite|messaging|headline|tagline|value prop|value proposition|tone|voice|content|landing page|website)\b/.test(lower);
  const largeEnough = trimmed.length > 180;

  if (planningIntent && (broadScope || hasVisualContext || largeEnough)) return true;
  return copyRewriteIntent && broadScope && (hasVisualContext || trimmed.length > 120);
}

function InputArea({ sessionId, disabled, systemInfo, isStreaming: isStreamingProp }: InputAreaProps) {
  // Composer text is deliberately local. Putting keystrokes in the global UI
  // store invalidated every mounted panel/webview and could steal focus after
  // each character. The module cache preserves drafts across session-tab
  // mounts without broadcasting each keystroke through the whole app.
  const [message, setLocalMessage] = useState(() => composerTextDrafts.get(sessionId) || '');
  const setMessage = useCallback((next: React.SetStateAction<string>) => {
    setLocalMessage((current) => {
      const resolved = typeof next === 'function' ? next(current) : next;
      if (resolved) composerTextDrafts.set(sessionId, resolved);
      else composerTextDrafts.delete(sessionId);
      return resolved;
    });
  }, [sessionId]);
  useEffect(() => {
    setLocalMessage(composerTextDrafts.get(sessionId) || '');
  }, [sessionId]);
  const [, refreshAttachments] = useState(0);
  const attachments = composerAttachmentDrafts.get(sessionId) || EMPTY_ATTACHMENTS;
  const setAttachments = useCallback((next: React.SetStateAction<Attachment[]>) => {
    const current = composerAttachmentDrafts.get(sessionId) || EMPTY_ATTACHMENTS;
    const resolved = typeof next === 'function' ? next(current) : next;
    if (resolved.length > 0) composerAttachmentDrafts.set(sessionId, resolved);
    else composerAttachmentDrafts.delete(sessionId);
    refreshAttachments((revision) => revision + 1);
  }, [sessionId]);
  const [showMentions, setShowMentions] = useState(false);
  const [mentionQuery, setMentionQuery] = useState('');
  const [mentionPosition, setMentionPosition] = useState({ top: 0, left: 0 });
  const [mentionStartIndex, setMentionStartIndex] = useState(-1);
  const [escapeKeyCount, setEscapeKeyCount] = useState(0);
  const [escapeTimeout, setEscapeTimeout] = useState<NodeJS.Timeout | null>(null);
  const [showEscapeWarning, setShowEscapeWarning] = useState(false);
  const [showPlanModeNudge, setShowPlanModeNudge] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  // Why a file could not be attached; shown above the box for a few seconds.
  const [attachNotice, setAttachNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!attachNotice) return;
    const timer = setTimeout(() => setAttachNotice(null), 8000);
    return () => clearTimeout(timer);
  }, [attachNotice]);

  // GStack skill launcher
  const [showGStack, setShowGStack] = useState(false);
  const [isCompactToolbar, setIsCompactToolbar] = useState(false);
  const [showToolbarOverflow, setShowToolbarOverflow] = useState(false);
  const [remoteVoiceStatus, setRemoteVoiceStatus] = useState<VoiceComposerRemoteState>({ available: false, active: false, busy: false });
  const voiceControlRef = useRef<VoiceComposerControlHandle>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const toolbarOverflowRef = useRef<HTMLDivElement>(null);

  // Message history state
  const [messageHistory, setMessageHistory] = useState<string[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const historyDropdownRef = useRef<HTMLDivElement>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Dictated text goes in at the caret (or the end), spaced from what is around it.
  const insertDictation = useCallback((text: string) => {
    const el = textareaRef.current;
    setMessage((current) => {
      const at = el && document.activeElement === el ? el.selectionStart ?? current.length : current.length;
      const before = current.slice(0, at);
      const after = current.slice(at);
      const lead = before && !/\s$/.test(before) ? ' ' : '';
      const tail = after && !/^\s/.test(after) ? ' ' : '';
      return `${before}${lead}${text}${tail}${after}`;
    });
    requestAnimationFrame(() => el?.focus());
  }, [setMessage]);
  const containerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragCounterRef = useRef(0);
  const commandAutocompleteRef = useRef<CommandAutocompleteHandle>(null);
  const blurFromBrowserEditRef = useRef(false);
  const submittedInputRef = useRef<{ texts: string[]; at: number } | null>(null);

  // Helper to safely get selection position
  const getSelectionStart = (): number | undefined => {
    return textareaRef.current?.selectionStart ?? undefined;
  };

  const rememberSubmittedInput = useCallback((...texts: Array<string | undefined>) => {
    const normalizedTexts = texts
      .map((text) => (text || '').trim())
      .filter((text, index, list) => text.length > 0 && list.indexOf(text) === index);
    submittedInputRef.current = normalizedTexts.length > 0
      ? { texts: normalizedTexts, at: Date.now() }
      : null;
  }, []);

  const suppressSubmittedInputEcho = useCallback((text: string, source: string) => {
    const submitted = submittedInputRef.current;
    const normalizedText = text.trim();
    if (!submitted || !normalizedText) return false;
    if (Date.now() - submitted.at > SUBMITTED_INPUT_ECHO_SUPPRESS_MS) return false;
    if (!submitted.texts.includes(normalizedText)) return false;
    console.warn(`[InputArea] Suppressing stale submitted input echo from ${source}`);
    return true;
  }, []);

  // Per-session data selectors — only re-render when THIS session's data changes
  const chatSession = useSessionStore((s) => s.sessions.find((session) => session.id === sessionId));
  const { config: agentRun, error: unavailable } = agentRunInput(chatSession);
  const nativeComposer = Boolean(chatSession && !agentRun && !unavailable);
  const gstack = useComposerGStack(sessionId);
  const agentRunStatus = useSessionStore((s) => s.agentRunStatus[sessionId]);
  const awaitingAgentRunApproval = useSessionStore((s) => Boolean(agentRun && s.pendingPermission[sessionId]));
  const agentRunError = agentRunStatus?.localError || agentRunStatus?.error;
  const agentRunStarted = Boolean(agentRun?.runId || agentRun?.effort);
  const modelOptions = agentRun?.runId ? agentRunStatus?.modelOptions : undefined;
  const modelChoice = useSessionStore(s => agentRun?.runId ? s.agentRunChoice[sessionId] : undefined);
  const setAgentRunChoice = useSessionStore(s => s.setAgentRunChoice);
  const [modelDialogSession, setModelDialogSession] = useState<string>();
  const displayedModel = modelChoice?.model || modelOptions?.currentModel || agentRun?.model || agentRun?.harness;
  const displayedEffort = modelChoice ? modelChoice.effort : modelOptions?.currentEffort || agentRun?.effort;
  const canPickEffort = !modelOptions?.reason && modelOptions?.models.some(row =>
    row.id === displayedModel && !row.reason && row.efforts.length &&
    (row.id === modelOptions.currentModel ? modelOptions.effortOnly : modelOptions.direct));
  const admitting = useRef(false);
  const isStreamingState = useSessionStore(useCallback((s) => s.isStreaming[sessionId] || false, [sessionId]));
  const isProcessingQueueState = useSessionStore(useCallback((s) => s.isProcessingQueue[sessionId] || false, [sessionId]));
  const currentMode = useSessionStore(useCallback((s) => normalizePermissionModeForModel(
    s.selectedModel[sessionId] || 'auto',
    s.permissionMode[sessionId],
  ), [sessionId]));
  const contextUsage = useSessionStore(useCallback((s) => s.contextUsage[sessionId] || null, [sessionId]));
  const currentThinkingMode = useSessionStore((s) => agentRun?.effort || s.thinkingMode[sessionId] || (agentRun ? 'high' : 'thinking'));
  const currentHtmlMode = useSessionStore(useCallback((s) => s.htmlRenderMode[sessionId] || 'md', [sessionId]));
  const activeGStackMode = useSessionStore(useCallback((s) => s.gstackMode[sessionId] || null, [sessionId]));
  const cascadeActive = useSessionStore(useCallback((s) => Boolean(s.cascadeMode[sessionId]), [sessionId]));
  const queuedMessages = useSessionStore(useCallback((s) => s.messageQueue[sessionId] || EMPTY_QUEUE, [sessionId]));
  const currentModel = useSessionStore(useCallback((s) => s.selectedModel[sessionId] || 'auto', [sessionId]));
  const activeStreamModel = useSessionStore(useCallback((s) => s.activeStreamModel[sessionId], [sessionId]));
  const activeParableAgent = useSessionStore(useCallback((s) => {
    const monitors = s.monitorInstances[sessionId] || [];
    return [...monitors].reverse().find((monitor) => (
      monitor.active && monitor.kind === 'subagent' && /\bparable[-\w]*/i.test(monitor.description)
    ));
  }, [sessionId]));
  const autoRouteDecision = useSessionStore(useCallback((s) => s.autoRouteDecision[sessionId] || null, [sessionId]));
  const compactionSwitch = useSessionStore(useCallback((s) => s.compactionSwitch[sessionId] || null, [sessionId]));
  const availableModels = useSessionStore((s) => s.availableModels || EMPTY_MODELS);
  const fastMode = useSessionStore((s) => s.fastMode);
  const toggleFastMode = useSessionStore((s) => s.toggleFastMode);

  // Action selectors — stable references, never cause re-renders
  const sendMessage = useSessionStore((s) => s.sendMessage);
  const interruptAndSend = useSessionStore((s) => s.interruptAndSend);
  const askBtw = useSessionStore((s) => s.askBtw);
  const remoteControl = useSessionStore(useCallback((s) => s.remoteControl[sessionId] || null, [sessionId]));
  const pendingPlanApproval = useSessionStore(useCallback((s) => s.pendingPlanApproval[sessionId] || null, [sessionId]));
  const rejectPlan = useSessionStore((s) => s.rejectPlan);
  const cyclePermissionMode = useSessionStore((s) => s.cyclePermissionMode);
  const setGStackMode = useSessionStore((s) => s.setGStackMode);
  const setCascadeMode = useSessionStore((s) => s.setCascadeMode);
  const setPermissionMode = useSessionStore((s) => s.setPermissionMode);
  const cycleThinkingMode = useSessionStore((s) => s.cycleThinkingMode);
  const setThinkingMode = useSessionStore((s) => s.setThinkingMode);
  const cycleHtmlRenderMode = useSessionStore((s) => s.cycleHtmlRenderMode);
  const setSelectedModel = useSessionStore((s) => s.setSelectedModel);
  const dismissCompactionSwitch = useSessionStore((s) => s.dismissCompactionSwitch);
  const handoffCompactionModel = useSessionStore((s) => s.handoffCompactionModel);
  const restoreCompactionModel = useSessionStore((s) => s.restoreCompactionModel);
  const loadAvailableModels = useSessionStore((s) => s.loadAvailableModels);

  // UI store — fine-grained selectors
  const selectedElement = useUIStore((s) => s.selectedElement);
  const setSelectedElement = useUIStore((s) => s.setSelectedElement);
  const sessionInspectorActive = useUIStore((s) => s.sessionInspectorActive);
  const setSessionInspectorActive = useUIStore((s) => s.setSessionInspectorActive);

  // Audio store — fine-grained selectors
  const setAudioMode = useAudioStore((s) => s.setAudioMode);
  // Realtime voice is owned by the app and remains active while tabs change.
  const isVoiceModeActive = useAudioStore((s) => Boolean(s.voiceModeStates[APP_VOICE_SESSION_ID]?.isConnected));
  const isVoiceModeConnecting = useAudioStore((s) => Boolean(s.voiceModeStates[APP_VOICE_SESSION_ID]?.isConnecting));
  const isActiveComposer = useSessionStore(useCallback((s) => s.activeSessionId === sessionId, [sessionId]));
  const voiceComposerExpanded = isActiveComposer && (isVoiceModeActive || isVoiceModeConnecting);

  // Command/Skill/Agent autocomplete state
  const [showCommands, setShowCommands] = useState(false);
  const [commandQuery, setCommandQuery] = useState('');
  const [commandType, setCommandType] = useState<'command' | 'skill' | 'agent'>('command');
  const [commandPosition, setCommandPosition] = useState({ top: 0, left: 0 });
  const [commandStartIndex, setCommandStartIndex] = useState(-1);
  const [commands, setCommands] = useState<any[]>([]);
  const [skills, setSkills] = useState<any[]>([]);
  const [agents, setAgents] = useState<any[]>([]);
  // Re-scan commands/skills when the chat's folder changes (e.g. it moves into a worktree),
  // and again when the menu opens after a scan failed (remote host unreachable).
  const sessionProjectPath = useSessionStore(useCallback((s) => s.sessions.find((x) => x.id === sessionId)?.worktreePath || '', [sessionId]));
  const [extensionReload, setExtensionReload] = useState(0);
  const extensionScanFailedRef = useRef(false);

  const modeConfig = PERMISSION_MODE_CONFIG[currentMode];
  const permissionModeTitle = `${modeConfig.description} (click to change)`;
  // Apply migration for legacy thinking mode values
  const migratedThinkingMode = migrateThinkingMode(currentThinkingMode);
  const effortConfig = EFFORT_LEVEL_CONFIG[migratedThinkingMode] || EFFORT_LEVEL_CONFIG['high'];

  const isSending = isStreamingState || isProcessingQueueState || (isStreamingProp ?? false);
  const modelBlock = agentRunChoiceBlock(modelOptions, modelChoice, isSending);
  // Don't count messages as "queued" when they're being actively injected
  // into a live stream — they've already been sent to Claude via streamInput.
  const effectiveQueuedCount = (isProcessingQueueState && isStreamingState) ? 0 : queuedMessages.length;
  const hasQueuedMessages = effectiveQueuedCount > 0;
  const modeChangeDisabled = disabled || isSending || hasQueuedMessages;

  // The toolbar now keeps only six inline controls; everything else lives in
  // the always-present "⋯" menu. In narrow panes (command-center cells, split
  // views) the pills collapse to icon-only instead of spilling actions.
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar) return;

    let animationFrame = 0;
    const updateCompact = () => {
      cancelAnimationFrame(animationFrame);
      animationFrame = requestAnimationFrame(() => {
        const next = toolbar.clientWidth > 0 && toolbar.clientWidth < TOOLBAR_COMPACT_WIDTH;
        setIsCompactToolbar((current) => current === next ? current : next);
      });
    };

    updateCompact();
    const resizeObserver = typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(updateCompact);
    resizeObserver?.observe(toolbar);
    window.addEventListener('resize', updateCompact);

    return () => {
      cancelAnimationFrame(animationFrame);
      resizeObserver?.disconnect();
      window.removeEventListener('resize', updateCompact);
    };
  }, []);

  useEffect(() => {
    if (isSending || hasQueuedMessages) {
      setShowPlanModeNudge(false);
    }
  }, [isSending, hasQueuedMessages]);

  // Model selector state
  const [showModelDropdown, setShowModelDropdown] = useState(false);
  const [hoverHarness, setHoverHarness] = useState<string | null>(null);
  const hoverHarnessTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const setHoverHarnessDebounced = useCallback((key: string) => {
    if (hoverHarnessTimer.current) clearTimeout(hoverHarnessTimer.current);
    hoverHarnessTimer.current = setTimeout(() => setHoverHarness(key), 120);
  }, []);
  const modelDropdownRef = useRef<HTMLDivElement>(null);
  const modelMenuRef = useRef<HTMLDivElement>(null);

  // Effort level selector state
  const [showEffortDropdown, setShowEffortDropdown] = useState(false);
  const effortDropdownRef = useRef<HTMLDivElement>(null);
  const [showModeMenu, setShowModeMenu] = useState(false);
  const modeMenuRef = useRef<HTMLDivElement>(null);

  // Get current model display name
  const currentModelInfo = useMemo(() => {
    const model = availableModels.find(m => m.id === currentModel);
    return model || { id: currentModel, name: currentModel.split('-').slice(1, 3).join(' ').toUpperCase(), description: '' };
  }, [availableModels, currentModel]);
  const isAutoRouteActive = Boolean(
    autoRouteDecision?.resolvedModel &&
    (currentModel === 'auto' || activeStreamModel === autoRouteDecision.resolvedModel),
  );
  const autoRouteModelInfo = useMemo(() => {
    if (!isAutoRouteActive || !autoRouteDecision?.resolvedModel) return undefined;
    return availableModels.find(m => m.id === autoRouteDecision.resolvedModel);
  }, [availableModels, autoRouteDecision?.resolvedModel, isAutoRouteActive]);
  const actualActiveModel = useMemo(() => {
    if (!isSending) return currentModel === 'auto' ? undefined : currentModel;
    if (activeStreamModel && activeStreamModel !== 'auto') return activeStreamModel;
    if (isAutoRouteActive && autoRouteDecision?.resolvedModel) return autoRouteDecision.resolvedModel;
    if (systemInfo?.model && systemInfo.model !== 'auto') return systemInfo.model;
    return currentModel === 'auto' ? undefined : currentModel;
  }, [activeStreamModel, autoRouteDecision?.resolvedModel, currentModel, isAutoRouteActive, isSending, systemInfo?.model]);
  const actualActiveModelInfo = useMemo(() => {
    if (!actualActiveModel) return undefined;
    return availableModels.find(m => m.id === actualActiveModel);
  }, [actualActiveModel, availableModels]);
  const actualActiveHarness = isAutoRouteActive && autoRouteDecision?.resolvedModel === actualActiveModel && autoRouteDecision?.resolvedHarness
    ? autoRouteDecision.resolvedHarness
    : inferHarnessFromModel(actualActiveModel);
  const actualActiveModelLabel = currentModel === PARABLE_MODE_ID && actualActiveModel === PARABLE_MODE_ID
    ? 'PARABLE'
    : formatHarnessModelLabel(
      actualActiveHarness,
      actualActiveModel,
      actualActiveModelInfo?.name,
    );
  const parableAgentLabel = activeParableAgent?.description.match(/\b(parable[-\w]*)/i)?.[1];
  const selectedModelLabel = currentModel === 'auto'
    ? 'AUTO'
    : currentModel === PARABLE_MODE_ID
      ? 'PARABLE'
      : formatHarnessModelLabel(inferHarnessFromModel(currentModel), currentModel, currentModelInfo.name) || currentModelInfo.name;
  const autoRouteScope = autoRouteDecision
    ? autoRouteDecision.categoryLabel || autoRouteDecision.categoryId || autoRouteDecision.tier
    : undefined;
  const isManagerWorkersActive = isAutoRouteActive && autoRouteDecision?.orchestration?.mode === 'manager-workers';
  const modelButtonTitle = isSending && actualActiveModelLabel
    ? `Using ${actualActiveModelLabel}${isManagerWorkersActive ? ". Manager + workers" : ""}${isAutoRouteActive && autoRouteDecision && autoRouteScope ? `. Auto Build scope: ${autoRouteDecision.domain && autoRouteDecision.domain !== 'general' ? `${autoRouteScope}:${autoRouteDecision.domain}` : autoRouteScope}` : ''}`
    : `${currentModelInfo.description || selectedModelLabel} (click to change)`;

  // Load available models on mount
  useEffect(() => {
    if (nativeComposer && availableModels.length === 0) {
      loadAvailableModels();
    }
  }, [nativeComposer]);

  // Load message history for the active tab/session.
  useEffect(() => {
    let nextHistory: string[] = [];
    try {
      const stored = localStorage.getItem(`grep-history-${sessionId}`);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) {
          nextHistory = parsed.filter((item): item is string => typeof item === 'string');
        }
      }
    } catch {
      // Ignore parse errors
    }
    setShowMentions(false);
    setMentionQuery('');
    setMentionStartIndex(-1);
    setShowCommands(false);
    setCommandQuery('');
    setCommandStartIndex(-1);
    setMessageHistory(nextHistory);
    setShowHistory(false);
    setHistoryIndex(-1);
  }, [sessionId]);

  // Close history dropdown on outside click
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (historyDropdownRef.current && !historyDropdownRef.current.contains(event.target as Node)) {
        setShowHistory(false);
        setHistoryIndex(-1);
      }
    };
    if (showHistory) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [showHistory]);

  // Close model dropdown on outside click
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (modelDropdownRef.current && !modelDropdownRef.current.contains(event.target as Node)
        && !modelMenuRef.current?.contains(event.target as Node)) {
        setShowModelDropdown(false);
        if (hoverHarnessTimer.current) clearTimeout(hoverHarnessTimer.current);
      }
    };
    if (showModelDropdown) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [showModelDropdown]);

  // Close effort dropdown on outside click
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (effortDropdownRef.current && !effortDropdownRef.current.contains(event.target as Node)) {
        setShowEffortDropdown(false);
      }
    };
    if (showEffortDropdown) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [showEffortDropdown]);

  // Close approval-mode menu on outside click
  useEffect(() => {
    if (!showModeMenu) return;
    const handleClickOutside = (event: MouseEvent) => {
      if (modeMenuRef.current && !modeMenuRef.current.contains(event.target as Node)) {
        setShowModeMenu(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [showModeMenu]);

  // Close the compact toolbar menu on outside click or Escape.
  useEffect(() => {
    if (!showToolbarOverflow) return;

    const handleMouseDown = (event: MouseEvent) => {
      if (toolbarOverflowRef.current && !toolbarOverflowRef.current.contains(event.target as Node)) {
        setShowToolbarOverflow(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowToolbarOverflow(false);
    };

    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [showToolbarOverflow]);

  // Listen for text edit events to blur/disable input while editing in browser
  useEffect(() => {
    const handleTextEditActive = (event: CustomEvent<{ active: boolean; sessionId?: string }>) => {
      if (event.detail.sessionId && event.detail.sessionId !== sessionId) {
        return;
      }

      if (event.detail.active) {
        // Blur the textarea when text editing starts
        blurFromBrowserEditRef.current = document.activeElement === textareaRef.current;
        textareaRef.current?.blur();
      } else if (blurFromBrowserEditRef.current) {
        blurFromBrowserEditRef.current = false;
        textareaRef.current?.focus();
      }
    };

    window.addEventListener('grep-text-edit-active', handleTextEditActive as EventListener);
    return () => window.removeEventListener('grep-text-edit-active', handleTextEditActive as EventListener);
  }, [sessionId]);

  // Annotation sent with Shift+Enter: submit once the attachment is in state.
  const autoSubmitRef = useRef(false);
  const handleSubmitRef = useRef<((planNudgeAction?: 'switch-to-plan' | 'keep-current' | 'suppress') => Promise<void>) | null>(null);
  useEffect(() => {
    if (!autoSubmitRef.current) return;
    autoSubmitRef.current = false;
    void handleSubmitRef.current?.('suppress');
  }, [attachments]);

  // Listen for insert-chat events from browser preview - adds element context as attachments (chips)
  useEffect(() => {
    interface InsertChatDetail {
      sessionId: string;
      content: string;
      screenshot?: string;
      elementContext?: {
        selector: string;
        outerHTML: string;
        tagName: string;
        reactComponent?: string;
      };
      annotation?: { comment: string; pin?: number; sendNow?: boolean };
    }
    const handleInsertChat = (event: CustomEvent<InsertChatDetail>) => {
      const { sessionId: targetSessionId, content, screenshot, elementContext, annotation } = event.detail;
      // Accept events from this session OR its root (BrowserPreview uses root session ID)
      const sessions = useSessionStore.getState().sessions;
      const thisSession = sessions.find(s => s.id === sessionId);
      const rootId = thisSession?.parentSessionId || sessionId;
      if (targetSessionId !== sessionId && targetSessionId !== rootId) return;

      console.log('[InputArea] Received grep-insert-chat event');

      const newAttachments: Attachment[] = [];

      // Add element context as a dom_element attachment (shows as chip, sent as context)
      // When both element context AND screenshot exist, combine into one chip
      // (don't create two separate chips for a single inspector click)
      if (elementContext) {
        const displayName = elementContext.reactComponent
          ? `<${elementContext.reactComponent}>`
          : elementContext.selector || `<${elementContext.tagName.toLowerCase()}>`;

        newAttachments.push({
          type: 'dom_element',
          name: displayName,
          content: elementContext.outerHTML,
          screenshot: screenshot || undefined,
          ...(annotation ? { metadata: { annotation: annotation.comment, pin: annotation.pin } } : {}),
        } as Attachment);
      } else if (screenshot) {
        // Standalone screenshot (no element context) — e.g., screenshot button
        newAttachments.push({
          type: 'image',
          name: 'screenshot.png',
          content: screenshot,
        });
      }

      // Add attachments (context shown as chips, no visible text)
      if (newAttachments.length > 0) {
        setAttachments(prev => [...prev, ...newAttachments]);
      }
      // Shift+Enter on an annotation: send what's in the composer now.
      if (annotation?.sendNow) {
        autoSubmitRef.current = true;
        return;
      }

      // Only set message if there's explicit content (not element metadata)
      if (content && content.trim()) {
        if (suppressSubmittedInputEcho(content, 'browser-insert-chat')) {
          setTimeout(() => {
            textareaRef.current?.focus();
          }, 100);
          return;
        }
        setMessage(prev => {
          if (prev.trim()) {
            return prev + '\n\n' + content;
          }
          return content;
        });
      }

      // Focus the textarea
      setTimeout(() => {
        textareaRef.current?.focus();
      }, 100);
    };

    window.addEventListener('grep-insert-chat', handleInsertChat as EventListener);
    return () => window.removeEventListener('grep-insert-chat', handleInsertChat as EventListener);
  }, [sessionId, setAttachments, setMessage, suppressSubmittedInputEcho]);

  // Listen for send-annotation events - sends IMMEDIATELY AND populates input for editing option
  useEffect(() => {
    const handleSendAnnotation = (event: CustomEvent<{ sessionId: string; content: string; screenshot?: string; alsoPopulateInput?: boolean }>) => {
      const { sessionId: targetSessionId, content, screenshot, alsoPopulateInput } = event.detail;
      const sessions = useSessionStore.getState().sessions;
      const thisSession = sessions.find(s => s.id === sessionId);
      const rootId = thisSession?.parentSessionId || sessionId;
      if (targetSessionId !== sessionId && targetSessionId !== rootId) return;

      console.log('[InputArea] Received grep-send-annotation event - sending immediately');

      // Build attachments array if there's a screenshot
      const annotationAttachments: Attachment[] = [];
      if (screenshot) {
        annotationAttachments.push({
          type: 'image',
          name: 'element-screenshot.png',
          content: screenshot,
        });
      }

      // Send the message immediately
      sendMessage(sessionId, content, annotationAttachments.length > 0 ? annotationAttachments : undefined);

      // Also populate the input and attachments so user can see/edit for next annotation
      if (alsoPopulateInput) {
        if (!suppressSubmittedInputEcho(content, 'send-annotation')) {
          setMessage(content);
        }
        if (screenshot) {
          setAttachments([{
            type: 'image',
            name: 'element-screenshot.png',
            content: screenshot,
          }]);
        }
      }
    };

    window.addEventListener('grep-send-annotation', handleSendAnnotation as EventListener);
    return () => window.removeEventListener('grep-send-annotation', handleSendAnnotation as EventListener);
  }, [sessionId, sendMessage, setAttachments, setMessage, suppressSubmittedInputEcho]);

  // Handle selected element from browser inspector
  useEffect(() => {
    console.log('[InputArea] selectedElement changed:', selectedElement);
    if (selectedElement) {
      const element = selectedElement as {
        selector: string;
        outerHTML: string;
        screenshot?: string;
        tagName?: string;
        reactComponent?: string;
      };
      console.log('[InputArea] Adding DOM element attachment:', element.selector);

      setAttachments((prev) => {
        const newAttachments = [...prev];

        // Add the DOM element info
        const displayName = element.reactComponent
          ? `${element.reactComponent} (${element.tagName})`
          : element.selector || 'DOM Element';

        newAttachments.push({
          type: 'dom_element' as const,
          name: displayName,
          content: element.outerHTML || '',
        });

        // Add screenshot if available
        if (element.screenshot && element.screenshot.length > 0) {
          console.log('[InputArea] Adding element screenshot, size:', element.screenshot.length);
          newAttachments.push({
            type: 'image' as const,
            name: `element-screenshot-${Date.now()}.png`,
            content: element.screenshot,
          });
        }

        console.log('[InputArea] New attachments count:', newAttachments.length);
        return newAttachments;
      });
      useUIStore.getState().setSelectedElement(null);
    }
  }, [selectedElement, setAttachments]);

  // Load commands, skills, and agents when session changes
  useEffect(() => {
    if (!nativeComposer) return;
    // Always seed the builtin commands so the autocomplete works even if
    // session lookup or extensions IPC fails (e.g. SSH session before worktree
    // is set up). These are the always-available items.
    const builtinCommands: SlashCommandItem[] = [
      { name: 'codex', description: 'Get a second opinion from OpenAI Codex', scope: 'builtin', itemType: 'codex' },
      { name: 'cascade', description: 'Enable Cascade evidence-gated workflow for the selected model', scope: 'builtin', itemType: 'cascade', cascadeEnabled: true },
      { name: 'cascade-off', description: 'Disable Cascade workflow', scope: 'builtin', itemType: 'cascade', cascadeEnabled: false },
      { name: 'monitor', description: '[Claude Code] Watch a long-running process and stream events', scope: 'builtin', itemType: 'claude-code' },
      { name: 'loop', description: '[Claude Code] Run a prompt on a recurring interval', scope: 'builtin', itemType: 'claude-code' },
    ];
    setCommands(builtinCommands as any);

    const currentSession = useSessionStore.getState().sessions.find(s => s.id === sessionId);
    if (!currentSession) return;

    const projectPath = currentSession.worktreePath;
    const cacheKey = `${sessionId}:${projectPath || ''}`;
    const now = Date.now();
    const cached = extensionScanCache.get(cacheKey);

    let cancelled = false;
    let entry = cached && cached.expiresAt > now ? cached : null;
    if (!entry) {
      let failed = false;
      const settle = <T,>(promise: Promise<T>, fallback: T): Promise<T> => promise.catch((err) => {
        failed = true;
        console.warn('[InputArea] Extension scan failed; will retry when the menu opens:', err);
        return fallback;
      });
      const promise = Promise.all([
        settle(window.electronAPI.extensions.scanCommands({ sessionId, projectPath }), []),
        settle(window.electronAPI.extensions.scanSkills({ sessionId, projectPath }), []),
        settle(window.electronAPI.extensions.scanAgents({ sessionId, projectPath }), []),
        settle(gstack.getModes(), []),
      ]).then(([cmds, skls, agts, gstackModes]) => {
        // Never cache a partial result; the next open of the menu scans again.
        if (failed) extensionScanCache.delete(cacheKey);
        const gstackCommands: SlashCommandItem[] = (gstackModes || []).map((mode: { id: string; shortName: string; description: string }) => ({
          name: mode.shortName.toLowerCase(),
          description: `[GStack] ${mode.description}`,
          scope: 'gstack',
          itemType: 'gstack',
          gstackId: mode.id,
        }));
        gstackCommands.push({
          name: 'gstack-off',
          description: '[GStack] Deactivate current workflow mode',
          scope: 'gstack',
          itemType: 'gstack',
          gstackId: null,
        });
        return {
          commands: cmds || [],
          skills: skls || [],
          agents: agts || [],
          gstackCommands,
          failed,
        };
      });
      entry = { expiresAt: now + EXTENSION_SCAN_CACHE_TTL_MS, promise };
      extensionScanCache.set(cacheKey, entry);
    }

    entry.promise.then(({ commands: loadedCommands, skills: loadedSkills, agents: loadedAgents, gstackCommands, failed }) => {
      if (cancelled) return;
      extensionScanFailedRef.current = failed;
      setCommands([...loadedCommands, ...gstackCommands, ...builtinCommands] as any);
      setSkills(loadedSkills);
      setAgents(loadedAgents);
    }).catch(err => {
      extensionScanCache.delete(cacheKey);
      if (cancelled) return;
      console.error('[InputArea] Error loading extensions:', err);
    });

    return () => {
      cancelled = true;
    };
  }, [sessionId, sessionProjectPath, extensionReload, nativeComposer, gstack]);

  useEffect(() => {
    if (showCommands && extensionScanFailedRef.current) {
      extensionScanFailedRef.current = false;
      setExtensionReload((n) => n + 1);
    }
  }, [showCommands]);

  // Detect @ mentions, slash commands, and @agent mentions in text
  const handleInputChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    const cursorPos = e.target.selectionStart;
    setMessage(value);
    // A remote slash command or @mention belongs to the remote harness.
    if (!nativeComposer) return;

    const textBeforeCursor = value.slice(0, cursorPos);

    // Check for slash commands anywhere in input (similar to @mention detection)
    const lastSlashIndex = textBeforeCursor.lastIndexOf('/');
    if (lastSlashIndex !== -1) {
      const textAfterSlash = textBeforeCursor.slice(lastSlashIndex + 1);
      const charBeforeSlash = value[lastSlashIndex - 1];
      const isValidStart = lastSlashIndex === 0 || /\s/.test(charBeforeSlash);
      const hasNoSpaces = !/\s/.test(textAfterSlash);

      if (isValidStart && hasNoSpaces) {
        // Position autocomplete above the input container
        if (containerRef.current) {
          const containerRect = containerRef.current.getBoundingClientRect();

          // Position above the input area (dropdown height ~250px, add margin)
          setCommandPosition({
            top: Math.max(10, containerRect.top - 270), // Ensure at least 10px from top
            left: containerRect.left
          });
        }

        setShowCommands(true);
        setCommandType('command');
        setCommandQuery(textAfterSlash);
        setCommandStartIndex(lastSlashIndex);
        setShowMentions(false);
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

      if (isValidStart && hasNoSpaces) {
        // Check if it's @agent- pattern (for subagents)
        if (textAfterAt.startsWith('agent-')) {
          // Position autocomplete above the input container
          if (containerRef.current) {
            const containerRect = containerRef.current.getBoundingClientRect();

            // Position above the input area (dropdown height ~250px, add margin)
            setCommandPosition({
              top: Math.max(10, containerRect.top - 270), // Ensure at least 10px from top
              left: containerRect.left
            });
          }

          setShowCommands(true);
          setCommandType('agent');
          setCommandQuery(textAfterAt.replace('agent-', ''));
          setCommandStartIndex(lastAtIndex);
          setShowMentions(false);
          return;
        }

        // Regular file @mention
        setShowMentions(true);
        setMentionQuery(textAfterAt);
        setMentionStartIndex(lastAtIndex);
        setMentionPosition({ top: -310, left: 0 });
        setShowCommands(false);
        return;
      }
    }

    // No autocomplete triggers found
    setShowMentions(false);
    setMentionQuery('');
    setMentionStartIndex(-1);
    setShowCommands(false);
    setCommandQuery('');
    setCommandStartIndex(-1);
  }, [setMessage, nativeComposer]);

  // Handle mention selection
  const handleMentionSelect = useCallback(
    (mention: Mention) => {
      // Replace @query with mention
      const beforeMention = message.slice(0, mentionStartIndex);
      const afterMention = message.slice(getSelectionStart() || mentionStartIndex);

      // Remove the @query text and add a placeholder marker
      setMessage(beforeMention + afterMention);

      // Add mention as attachment
      setAttachments((prev) => [
        ...prev,
        {
          type: 'mention',
          name: mention.displayName,
          content: mention.path,
          path: mention.path,
          subType: mention.type, // Preserve whether it's a file, folder, or symbol
        },
      ]);

      setShowMentions(false);
      setMentionQuery('');
      setMentionStartIndex(-1);

      // Focus back on textarea
      textareaRef.current?.focus();
    },
    [message, mentionStartIndex, setAttachments, setMessage]
  );

  // Handle command/skill/agent selection
  const handleCommandSelect = useCallback(
    (item: any) => {
      const itemType = item.itemType || commandType;

      // Detect whether the autocomplete was opened by typing "/" (inline mode)
      // or by clicking the slash button (popover mode). In inline mode, a "/"
      // exists at commandStartIndex and needs to be replaced. In popover mode,
      // there's no "/" in the text — we insert fresh at the cursor.
      const isInlineMode = message[commandStartIndex] === '/';

      if (itemType === 'codex') {
        // Switch to Codex model — messages route through Codex SDK in the same chat
        const { availableModels, setSelectedModel } = useSessionStore.getState();
        const defaultCodexModel = availableModels.find((model) => model.id.startsWith('codex:'))?.id || 'codex:gpt-6-sol';
        setSelectedModel(sessionId, defaultCodexModel);
        if (isInlineMode) {
          const beforeCommand = message.slice(0, commandStartIndex);
          setMessage(beforeCommand.trim());
        }
        // In popover mode: codex just switches model, no text change
      } else if (itemType === 'gstack') {
        // GStack mode activation/deactivation — set the mode and clear the slash command from input
        const gstackId = item.gstackId || null;
        setGStackMode(sessionId, gstackId as import('../../../shared/types').GStackMode | null);
        if (isInlineMode) {
          const beforeCommand = message.slice(0, commandStartIndex);
          setMessage(beforeCommand.trim());
        }
        // In popover mode: mode activation only, no text change
      } else if (itemType === 'cascade') {
        // Cascade is an independent workflow overlay. Toggling it must never
        // change the selected model or any GStack/parallel execution mode.
        setCascadeMode(sessionId, item.cascadeEnabled !== false);
        if (isInlineMode) {
          const beforeCommand = message.slice(0, commandStartIndex);
          setMessage(beforeCommand.trim());
        }
      } else if (itemType === 'command' || itemType === 'skill' || itemType === 'claude-code') {
        // Keep the invocation compact in the composer and transcript. The
        // main-process send boundary resolves its exact project/user workflow
        // definition for whichever harness ultimately handles the turn.
        if (isInlineMode) {
          const before = message.slice(0, commandStartIndex);
          const after = message.slice(getSelectionStart() || commandStartIndex);
          setMessage(before + `/${item.name}` + after);
        } else {
          // Popover mode: insert /name at cursor
          const before = message.slice(0, commandStartIndex);
          const after = message.slice(commandStartIndex);
          setMessage(before + `/${item.name} ` + after);
        }
      } else if (itemType === 'agent') {
        // Replace @agent-name with just the agent mention
        if (isInlineMode) {
          const before = message.slice(0, commandStartIndex);
          const after = message.slice(getSelectionStart() || commandStartIndex);
          setMessage(before + `@agent-${item.name}` + after);
        } else {
          const before = message.slice(0, commandStartIndex);
          const after = message.slice(commandStartIndex);
          setMessage(before + `@agent-${item.name} ` + after);
        }
      }

      setShowCommands(false);
      setCommandQuery('');
      setCommandStartIndex(-1);
      textareaRef.current?.focus();
    },
    [message, commandStartIndex, commandType, sessionId, setCascadeMode, setGStackMode]
  );

  // Save message to history
  const saveToHistory = useCallback((msg: string) => {
    if (!msg.trim()) return;

    setMessageHistory(prev => {
      // Don't add duplicates of the last entry
      if (prev.length > 0 && prev[0] === msg) return prev;

      // Add to front, limit to 50 entries
      const newHistory = [msg, ...prev.filter(h => h !== msg)].slice(0, 50);

      // Persist to localStorage
      try {
        localStorage.setItem(`grep-history-${sessionId}`, JSON.stringify(newHistory));
      } catch {
        // Ignore storage errors
      }

      return newHistory;
    });
  }, [sessionId]);

  // Select a history item
  const selectHistoryItem = useCallback((item: string) => {
    setMessage(item);
    setShowHistory(false);
    setHistoryIndex(-1);
    textareaRef.current?.focus();
  }, [setMessage]);

  const handleSubmit = async (planNudgeAction?: 'switch-to-plan' | 'keep-current' | 'suppress') => {
    if (!message.trim() && attachments.length === 0) return;
    if (disabled || awaitingAgentRunApproval || modelBlock || unavailable || !chatSession) return;

    // Intercept /btw — ephemeral side question (not added to history)
    const trimmed = message.trim();
    const cascadeCommand = trimmed.match(/^\/cascade(?:\s+(on|off))?$/i);
    if (!agentRun && (cascadeCommand || /^\/cascade-off$/i.test(trimmed))) {
      const enabled = !/^\/cascade-off$/i.test(trimmed) && cascadeCommand?.[1]?.toLowerCase() !== 'off';
      setCascadeMode(sessionId, enabled);
      setMessage('');
      textareaRef.current?.focus();
      return;
    }

    if (!agentRun && /^\/btw\s+/i.test(trimmed)) {
      const question = trimmed.replace(/^\/btw\s+/i, '').trim();
      if (question) {
        rememberSubmittedInput(trimmed, question);
        setMessage('');
        await askBtw(sessionId, question);
        return;
      }
    }

    // If waiting for plan approval, treat input as plan feedback
    if (nativeComposer && pendingPlanApproval && trimmed) {
      rememberSubmittedInput(trimmed);
      setMessage('');
      setAttachments([]);
      await rejectPlan(sessionId, trimmed);
      return;
    }

    // Note: We don't block on isSending - the store handles queueing if already streaming

    if (planNudgeAction === 'suppress') {
      suppressPlanModeNudge();
    }

    if (planNudgeAction === 'switch-to-plan') {
      setSelectedModel(sessionId, 'auto', 'plan-nudge');
      setPermissionMode(sessionId, 'plan');
    }

    if (
      !planNudgeAction &&
      !agentRun &&
      !isSending &&
      !hasQueuedMessages &&
      // A Captain coordinates; plan mode would only stop it from messaging its crew.
      !isCaptainSession(useSessionStore.getState().sessions.find((s) => s.id === sessionId)) &&
      shouldSuggestPlanModeNudge(message, attachments, currentModel, currentMode, cascadeActive)
    ) {
      setShowPlanModeNudge(true);
      textareaRef.current?.focus();
      return;
    }

    setShowPlanModeNudge(false);

    // Rejected remote drafts can contain credentials. Keep them out of localStorage.
    if (nativeComposer) saveToHistory(message.trim());

    // Deactivate audio mode when typing manually
    setAudioMode(sessionId, false);

    // Build message with file context
    let fullMessage = message.trim();

    // Add file mentions to the message
    const fileMentions = attachments.filter((a) => a.type === 'mention');
    if (fileMentions.length > 0) {
      const fileContext = fileMentions
        .map((m) => `@${m.name}`)
        .join(', ');
      if (fullMessage) {
        fullMessage = `[Files: ${fileContext}]\n\n${fullMessage}`;
      } else {
        fullMessage = `Looking at: ${fileContext}`;
      }
    }

    const otherAttachments = attachments.filter((a) => a.type !== 'mention');
    const annotationComments = otherAttachments.map(annotationOf).filter((c): c is string => !!c);
    if (!fullMessage && annotationComments.length) {
      // Annotation-only send: the comments are the message.
      fullMessage = annotationComments.length === 1
        ? annotationComments[0]
        : annotationComments.map((comment, index) => `${index + 1}. ${comment}`).join('\n');
    }
    if (!fullMessage && (agentRun || otherAttachments.some((attachment) => attachment.type === 'file'))) {
      fullMessage = 'Use the attached file(s) as input for the current task.';
    }
    console.log('[InputArea] Submitting with attachments:', otherAttachments.length);
    otherAttachments.forEach((a, i) => {
      console.log(`[InputArea] Attachment ${i}: type=${a.type}, name=${a.name}, content length=${a.content?.length || 0}`);
    });

    // Capture attachments before clearing state
    const attachmentsToSend = otherAttachments.length > 0 ? [...otherAttachments] : undefined;

    // "New worktree" chats get their checkout before the first turn; on failure
    // the text stays in the composer and the settings row shows why.
    if (agentRun) {
      if (admitting.current) return;
      admitting.current = true;
      try {
        const accepted = await admitAgentRunDraft(
          () => sendMessage(sessionId, fullMessage, attachmentsToSend, { throwOnAdmissionError: true, useAgentRunChoice: true }),
          () => {
            // The user can begin a new draft while IPC confirms admission.
            setMessage((current) => current === message ? '' : current);
            setAttachments((current) => current === attachments ? [] : current);
          },
        );
        if (!accepted) return;
      } finally {
        admitting.current = false;
      }
    } else {
      if (useChatDraftStore.getState().preparing[sessionId]) return;
      if (!(await useSessionStore.getState().ensureDraftWorktree(sessionId))) return;
    }

    rememberSubmittedInput(message.trim(), fullMessage);
    if (nativeComposer) {
      setMessage('');
      setAttachments([]);
    }
    if (otherAttachments.some((attachment) => annotationOf(attachment) !== null)) {
      // The browser clears its annotation pins once they're sent.
      window.dispatchEvent(new CustomEvent('grep-annotations-sent', { detail: { sessionId } }));
    }

    if (!agentRun) await sendMessage(sessionId, fullMessage, attachmentsToSend);
  };
  handleSubmitRef.current = handleSubmit;

  const handleStopStreaming = useCallback(() => {
    if (isSending) {
      // Use store's cancelStream to preserve partial content
      useSessionStore.getState().cancelStream(sessionId);
    }
  }, [isSending, sessionId]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // Command autocomplete keyboard control — all via ref, no window listeners
    if (showCommands && commandAutocompleteRef.current) {
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          commandAutocompleteRef.current.moveSelection('down');
          return;
        case 'ArrowUp':
          e.preventDefault();
          commandAutocompleteRef.current.moveSelection('up');
          return;
        case 'Tab':
        case 'Enter':
          e.preventDefault();
          commandAutocompleteRef.current.selectCurrent();
          return;
        case 'Escape':
          e.preventDefault();
          commandAutocompleteRef.current.dismiss();
          return;
      }
    }

    // Mention autocomplete — still uses its own handler for arrows/enter
    if (showMentions && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter')) {
      return;
    }

    // Handle history navigation
    if (showHistory && messageHistory.length > 0) {
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHistoryIndex(prev => Math.min(prev + 1, messageHistory.length - 1));
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHistoryIndex(prev => {
          if (prev <= 0) {
            setShowHistory(false);
            return -1;
          }
          return prev - 1;
        });
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        if (historyIndex >= 0 && historyIndex < messageHistory.length) {
          selectHistoryItem(messageHistory[historyIndex]);
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setShowHistory(false);
        setHistoryIndex(-1);
        return;
      }
    }

    // ArrowUp at start of input or empty input shows history
    if (e.key === 'ArrowUp' && messageHistory.length > 0) {
      const textarea = textareaRef.current;
      const cursorAtStart = !textarea || textarea.selectionStart === 0;
      const inputEmpty = !message.trim();

      if (cursorAtStart || inputEmpty) {
        e.preventDefault();
        setShowHistory(true);
        setHistoryIndex(0);
        return;
      }
    }

    // Shift+Tab to cycle permission modes
    if (e.key === 'Tab' && e.shiftKey) {
      e.preventDefault();
      if (modeChangeDisabled) return;
      cyclePermissionMode(sessionId);
      return;
    }

    // Option+Enter: Create conversation fork and send message to fork
    if (e.key === 'Enter' && e.altKey && !e.shiftKey) {
      e.preventDefault();
      if (agentRun) {
        setAttachNotice('AgentRun cannot fork this run. Start a new chat instead.');
        return;
      }

      const trimmedMessage = message.trim();
      if (!trimmedMessage) return; // Don't fork on empty input

      // Create fork BEFORE sending message
      useSessionStore.getState().createForkFromCurrent(trimmedMessage);

      // Clear input (message already sent to fork)
      rememberSubmittedInput(trimmedMessage);
      setMessage('');
      setAttachments([]);
      return;
    }

    // Cmd+[: Previous fork tab
    if (e.key === '[' && e.metaKey) {
      e.preventDefault();
      useSessionStore.getState().cycleForkTabs('prev');
      return;
    }

    // Cmd+]: Next fork tab
    if (e.key === ']' && e.metaKey) {
      e.preventDefault();
      useSessionStore.getState().cycleForkTabs('next');
      return;
    }

    // Cmd+T: New fresh tab in same session group (NOT a fork — Option+Enter forks with transcript)
    if (e.key === 't' && e.metaKey && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      const state = useSessionStore.getState();
      const target = siblingWorkspace(state.sessions, sessionId);
      if (target?.source.sshConfig) {
        const { root, source: currentSession } = target;
        const rootId = root.id;

        // Strip worktreeScript — reuse existing directory, don't re-run setup
        const { worktreeScript: _, ...cleanConfig } = currentSession.sshConfig as any;
        window.electronAPI.ssh.createSession({
          name: `${root.name} (new)`,
          sshConfig: { ...cleanConfig, syncSettings: false },
        }).then(async (newSession) => {
          if (!newSession) return;
          // Add as sibling tab in the fork group
          await window.electronAPI.sessions.update(newSession.id, { parentSessionId: rootId, isRoot: false } as any);
          if (root) {
            const children = [...(root.childSessionIds || [])];
            if (!children.includes(newSession.id)) {
              children.push(newSession.id);
              await window.electronAPI.sessions.update(rootId, { childSessionIds: children, isRoot: true } as any);
            }
          }
          state.loadSessions();
          state.setActiveSession(newSession.id);
        }).catch(err => console.error('[InputArea] Cmd+T new tab failed:', err));
      }
      return;
    }

    // Cmd+S: Open new session dialog
    if (e.key === 's' && e.metaKey && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      useUIStore.getState().openNewSessionDialog();
      return;
    }

    // Cmd+F: Let system handle (find in editor/page) — don't intercept

    if (agentRun && e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.altKey) {
      e.preventDefault();
      void handleSubmit();
      return;
    }

    // Cmd/Ctrl+Shift+Enter: Fast Stack — stop the active turn, fork its
    // conversation once, and run this prompt immediately in the same chat pane.
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey) {
      e.preventDefault();
      const trimmedMessage = message.trim();
      if (!trimmedMessage && attachments.length === 0) return;
      const { fastStack } = useSessionStore.getState();
      rememberSubmittedInput(trimmedMessage);
      setMessage('');
      setAttachments([]);
      void fastStack(sessionId, trimmedMessage, attachments);
      return;
    }

    // Cmd/Ctrl+Enter: Force send — interrupt current stream and send immediately
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      const trimmedMessage = message.trim();
      if (!trimmedMessage && attachments.length === 0) return;
      const { interruptAndSend } = useSessionStore.getState();
      rememberSubmittedInput(trimmedMessage);
      setMessage('');
      setAttachments([]);
      interruptAndSend(sessionId, trimmedMessage, attachments);
      return;
    }

    // Regular Enter (without Alt): Send message (queues if streaming)
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      handleSubmit();
    }

    if (e.key === 'Escape') {
      // Close autocompletes first
      if (showMentions) {
        setShowMentions(false);
        return;
      }
      if (showCommands) {
        setShowCommands(false);
        return;
      }

      // Double-escape to stop streaming
      if (isSending) {
        // Clear any existing timeout
        if (escapeTimeout) {
          clearTimeout(escapeTimeout);
        }

        const newCount = escapeKeyCount + 1;
        setEscapeKeyCount(newCount);

        if (newCount >= 2) {
          // Stop streaming
          handleStopStreaming();
          setEscapeKeyCount(0);
          setEscapeTimeout(null);
          setShowEscapeWarning(false);
        } else {
          // Show warning on first press
          setShowEscapeWarning(true);

          // Set timeout to reset counter and hide warning
          const timeout = setTimeout(() => {
            setEscapeKeyCount(0);
            setEscapeTimeout(null);
            setShowEscapeWarning(false);
          }, 500); // 500ms window for double-escape
          setEscapeTimeout(timeout);
        }
      }
    }
  };

  const removeAttachment = (index: number) => {
    setAttachments((prev) => prev.filter((_, i) => i !== index));
  };

  const processFiles = useCallback(async (files: FileList | File[]) => {
    const fileArray = Array.from(files);
    for (const file of fileArray) {
      // A file from disk that is binary or large goes by its path: main copies it
      // to the agent, so it never passes through IPC or the message store.
      const sourcePath = window.electronAPI.files?.pathFor(file) || '';
      const isImage = file.type.startsWith('image/');
      const isText = isSupportedTextFile(file);
      const byPath = Boolean(sourcePath) && (file.size > MAX_DROPPED_FILE_BYTES || (!isImage && !isText));
      if (!byPath && file.size > MAX_DROPPED_FILE_BYTES) {
        setAttachNotice(`${file.name} (${formatAttachmentSize(file.size)}) is too large to attach from here. Drop it from Finder instead, so it's sent by path.`);
        continue;
      }
      if (byPath && file.size > MAX_PATH_ATTACHMENT_BYTES) {
        setAttachNotice(`${file.name} is ${formatAttachmentSize(file.size)}; the limit is ${formatAttachmentSize(MAX_PATH_ATTACHMENT_BYTES)}.`);
        continue;
      }

      try {
        if (byPath) {
          setAttachments(prev => [...prev, {
            type: 'file',
            name: file.name,
            content: '',
            metadata: { mimeType: file.type || 'application/octet-stream', size: file.size, sourcePath, source: 'file-path' },
          }]);
        } else if (isImage) {
          const base64Data = await readFileAsBase64(file);
          setAttachments(prev => [...prev, {
            type: 'image',
            name: file.name || `image-${Date.now()}.${file.type.split('/')[1] || 'png'}`,
            content: base64Data,
          }]);
        } else if (isText) {
          const content = await readFileAsText(file);
          setAttachments(prev => [...prev, {
            type: 'file',
            name: file.name,
            content,
            metadata: { mimeType: file.type || 'text/plain', size: file.size, source: 'file-drop' },
          }]);
        } else {
          const base64Data = await readFileAsBase64(file);
          setAttachments(prev => [...prev, {
            type: 'file',
            name: file.name,
            content: base64Data,
            metadata: { mimeType: file.type || 'application/octet-stream', size: file.size, encoding: 'base64', source: 'file-drop' },
          }]);
        }
        console.log(`[InputArea] Attached file: ${file.name} (${file.type}, ${file.size} bytes${byPath ? ', by path' : ''})`);
      } catch (err) {
        console.error(`[InputArea] Failed to read file ${file.name}:`, err);
        setAttachNotice(`Couldn't attach ${file.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }, [setAttachments]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  }, []);

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current++;
    if (e.dataTransfer?.types.includes('Files')) {
      setIsDragging(true);
    }
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current--;
    if (dragCounterRef.current === 0) {
      setIsDragging(false);
    }
  }, []);

  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = 0;
    setIsDragging(false);

    const files = e.dataTransfer?.files;
    if (files && files.length > 0) {
      await processFiles(files);
    }
  }, [processFiles]);

  const handleFileInputChange = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      await processFiles(files);
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }, [processFiles]);

  // Handle paste event for images
  const handlePaste = async (e: React.ClipboardEvent) => {
    const clipboardData = e.clipboardData;
    if (!clipboardData) {
      console.log('[InputArea] No clipboardData available');
      return;
    }

    const items = clipboardData.items;
    const files = clipboardData.files;

    console.log('[InputArea] Paste event - items:', items?.length || 0, 'files:', files?.length || 0);
    console.log('[InputArea] Available types:', clipboardData.types.join(', '));

    // Try files first (more reliable for some browsers)
    if (files && files.length > 0) {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        console.log('[InputArea] File from clipboardData.files:', file.name, file.type, file.size);
        if (file.type.startsWith('image/')) {
          e.preventDefault();
          await processImageFile(file);
        } else if (isSupportedTextFile(file)) {
          e.preventDefault();
          await processTextFile(file);
        } else if (window.electronAPI.files?.pathFor(file)) {
          // A file copied in Finder (zip, PDF, …): attach it by path.
          e.preventDefault();
          await processFiles([file]);
        }
      }
    }

    // Also check items (DataTransferItemList)
    if (items) {
      const itemsArray = Array.from(items);
      for (const item of itemsArray) {
        console.log('[InputArea] Clipboard item - type:', item.type, 'kind:', item.kind);

        // Check for image types (including variations)
        const isImage = item.type.startsWith('image/') ||
                       item.type === 'image' ||
                       (item.kind === 'file' && item.type.includes('image'));

        if (isImage && item.kind === 'file') {
          e.preventDefault();

          const file = item.getAsFile();
          if (!file) {
            console.log('[InputArea] Could not get file from clipboard item');
            continue;
          }

          // Check if we already processed this file from clipboardData.files
          // (some browsers provide the same file in both places)
          const alreadyProcessed = attachments.some(a =>
            a.type === 'image' && a.name.includes(`${file.size}`)
          );
          if (!alreadyProcessed) {
            await processImageFile(file);
          }
        } else if (item.kind === 'file') {
          const file = item.getAsFile();
          if (!file || !isSupportedTextFile(file)) continue;
          e.preventDefault();

          const alreadyProcessed = attachments.some(a =>
            a.type === 'file' && a.name === file.name && a.metadata?.size === file.size
          );
          if (!alreadyProcessed) {
            await processTextFile(file);
          }
        }
      }
    }

    async function processTextFile(file: File) {
      console.log('[InputArea] Processing text file:', file.name, file.type, file.size);
      if (file.size > MAX_PASTED_FILE_BYTES) {
        console.warn('[InputArea] Pasted file too large to attach:', file.name, file.size);
        return;
      }

      try {
        const content = await readFileAsText(file);
        const fileAttachment: Attachment = {
          type: 'file',
          name: file.name || `pasted-file-${Date.now()}.txt`,
          content,
          metadata: {
            mimeType: file.type || 'text/plain',
            size: file.size,
            source: 'clipboard-file',
          },
        };

        setAttachments(prev => [...prev, fileAttachment]);
        console.log('[InputArea] Text file pasted and attached:', fileAttachment.name, 'content length:', content.length);
      } catch (error) {
        console.error('[InputArea] Failed to read pasted text file:', error);
      }
    }

    async function processImageFile(file: File) {
      console.log('[InputArea] Processing image file:', file.name, file.type, file.size);

      return new Promise<void>((resolve) => {
        const reader = new FileReader();

        reader.onload = () => {
          const base64 = reader.result as string;
          console.log('[InputArea] FileReader completed, result length:', base64?.length || 0);

          // Extract just the base64 data (remove data:image/xxx;base64, prefix)
          const base64Data = base64.split(',')[1] || base64;
          console.log('[InputArea] Base64 data extracted, length:', base64Data.length);

          const imageAttachment: Attachment = {
            type: 'image',
            name: `pasted-image-${Date.now()}.${file.type.split('/')[1] || 'png'}`,
            content: base64Data,
          };

          setAttachments(prev => {
            console.log('[InputArea] Adding attachment to state. Current count:', prev.length);
            return [...prev, imageAttachment];
          });
          console.log('[InputArea] Image pasted and attached:', imageAttachment.name, 'content length:', base64Data.length);
          resolve();
        };

        reader.onerror = (error) => {
          console.error('[InputArea] FileReader error:', error);
          resolve();
        };

        reader.readAsDataURL(file);
      });
    }
  };

  // Get inspector state for this session
  const inspectorActive = sessionInspectorActive[sessionId] || false;

  const handleInspectElement = () => {
    // Toggle inspector - if already active, turn it off
    if (inspectorActive) {
      setSessionInspectorActive(sessionId, false);
    } else {
      setSessionInspectorActive(sessionId, true);
      const uiState = useUIStore.getState();
      const sessionState = useSessionStore.getState();
      const owner = sessionState.sessions.find((session) => session.id === sessionId);
      if (owner) {
        const existing = uiState.browserTabs.find((tab) => tab.ownerSessionId === sessionId);
        if (existing) uiState.setActiveBrowserTab(existing.id);
        else uiState.createBrowserTab(
          owner.id,
          getBrowserPartitionId(owner.id, sessionState.sessions),
          owner.lastBrowserUrl || `http://localhost:${owner.ports?.web || 3000}`,
        );
      }
      uiState.enableSessionBrowser(sessionId);
    }
  };

  // Auto-resize textarea — on content change AND on width change. Measuring
  // only on content change froze a two-line height whenever the composer first
  // mounted narrow (placeholder wrapped) and later widened.
  useEffect(() => {
    const elem = textareaRef.current;
    if (!elem) return;
    const fit = () => {
      elem.style.height = 'auto';
      elem.style.height = `${Math.min(elem.scrollHeight, 200)}px`;
    };
    fit();
    let lastWidth = elem.offsetWidth;
    const observer = new ResizeObserver(() => {
      if (elem.offsetWidth !== lastWidth) {
        lastWidth = elem.offsetWidth;
        fit();
      }
    });
    observer.observe(elem);
    return () => observer.disconnect();
  }, [message]);

  // Voice mode hotkeys: DISABLED
  // CMD shortcuts were causing accidental voice mode triggers
  // Users should click the microphone button to toggle voice mode

  const getAttachmentIcon = (attachment: Attachment) => {
    switch (attachment.type) {
      case 'dom_element':
        return <Target size={12} className="text-fg-3" />;
      case 'image':
        return <Image size={12} className="text-fg-3" />;
      case 'mention':
        // Use the actual subType instead of guessing from the name
        if (attachment.subType === 'folder') {
          return <Folder size={12} className="text-fg-3" />;
        } else if (attachment.subType === 'symbol') {
          return <Code size={12} className="text-fg-3" />;
        } else {
          return <File size={12} className="text-fg-3" />;
        }
      default:
        return <FileCode size={12} className="text-fg-3" />;
    }
  };

  // Secondary controls that live in the always-present "⋯" menu. Toggles keep
  // their state visible via a check in the menu and an accent dot on "⋯".
  const toolbarActions: Array<{
    id: string;
    label: string;
    title: string;
    icon: React.ReactNode;
    onSelect: () => void;
    disabled?: boolean;
    active?: boolean;
    meta?: string;
    keepOpen?: boolean;
  }> = [
    {
      id: 'cascade',
      label: 'Cascade workflow',
      title: cascadeActive
        ? `Cascade workflow is active for ${selectedModelLabel}. Click to disable.`
        : `Enable Cascade workflow for ${selectedModelLabel}. The selected model will not change.`,
      icon: <Workflow size={14} />,
      onSelect: () => setCascadeMode(sessionId, !cascadeActive),
      disabled: disabled || isSending,
      active: cascadeActive,
    },
    {
      id: 'gstack',
      label: activeGStackMode ? `GStack: ${GSTACK_MODE_META[activeGStackMode]?.shortName || activeGStackMode}` : 'GStack skills',
      title: 'GStack Skills',
      icon: <span className="font-mono text-[12px] font-bold leading-none">G</span>,
      onSelect: () => setShowGStack((current) => !current),
      disabled,
      active: Boolean(activeGStackMode),
    },
    {
      id: 'inspect',
      label: inspectorActive ? 'Cancel inspector' : 'Inspect element',
      title: inspectorActive ? 'Cancel inspector (click again)' : 'Inspect element',
      icon: <Target size={14} />,
      onSelect: handleInspectElement,
      disabled,
      active: inspectorActive,
    },
    {
      id: 'html-mode',
      label: 'HTML responses',
      title: currentHtmlMode === 'html' ? 'HTML mode: Claude responds in styled HTML (click to switch to Markdown)' : 'Markdown mode (click to switch to HTML)',
      icon: <FileType size={14} />,
      onSelect: () => cycleHtmlRenderMode(sessionId),
      disabled,
      active: currentHtmlMode === 'html',
      meta: currentHtmlMode === 'html' ? 'HTML' : 'MD',
      keepOpen: true,
    },
    {
      id: 'speed',
      label: 'Fast mode',
      title: fastMode ? 'Fast mode on (click for standard)' : 'Standard speed (click for fast mode)',
      icon: <Zap size={14} />,
      onSelect: () => toggleFastMode(),
      disabled,
      active: fastMode,
      meta: fastMode ? 'FAST' : 'STD',
      keepOpen: true,
    },
    {
      id: 'continue',
      label: 'Continue',
      title: 'Continue with next turn',
      icon: <RefreshCw size={14} />,
      onSelect: () => { void sendMessage(sessionId, 'continue', undefined, agentRun ? { useAgentRunChoice: true } : undefined); },
      disabled: disabled || !!modelBlock || awaitingAgentRunApproval,
    },
    {
      id: 'remote',
      label: remoteControl ? 'Stop phone control' : 'Control from phone',
      title: remoteControl ? 'Remote control active — click to stop' : 'Control from phone',
      icon: <Smartphone size={14} />,
      onSelect: () => {
        if (remoteControl) {
          useSessionStore.getState().stopRemoteControl(sessionId);
        } else {
          useSessionStore.getState().startRemoteControl(sessionId);
        }
      },
      disabled,
      active: Boolean(remoteControl),
    },
    {
      id: 'remote-voice',
      label: remoteVoiceStatus.active ? 'Remote Agent (live)' : 'Deploy Remote Agent',
      title: !remoteVoiceStatus.available
        ? 'Remote Agent currently supports SSH sessions'
        : remoteVoiceStatus.active
          ? 'Remote Agent is live — show QR code and Tailnet URL'
          : 'Deploy Remote Agent with voice and chat to this SSH session',
      icon: <RadioTower size={14} />,
      onSelect: () => voiceControlRef.current?.triggerRemoteVoice(),
      disabled: disabled || remoteVoiceStatus.busy || !remoteVoiceStatus.available,
      active: remoteVoiceStatus.active,
    },
  ];

  // Derive this on every render. The overflow menu can remain open across tab switches.
  const visibleToolbarActions = toolbarActions.filter((action) => showComposerAction(action.id, nativeComposer));
  const hasActiveHiddenToggle = visibleToolbarActions.some((action) => action.active);
  const canSubmit = !disabled && !awaitingAgentRunApproval && !modelBlock && (message.trim().length > 0 || attachments.length > 0);

  if (unavailable) return <div role="alert" className="p-3 text-[12px] text-amber">{unavailable}</div>;

  return (
    <div className="build-composer-wrap">
      {/* Remote machine connection state (Codex-style "Connecting to M…") */}
      <ConnectionBanner sessionId={sessionId} />

      {/* Message Queue Panel */}
      {!agentRun && <MessageQueuePanel sessionId={sessionId} />}
      {agentRun && (awaitingAgentRunApproval || agentRunError || agentRunStatus?.notice || agentRunStatus?.heldModelSend) && (
        <div role={agentRunError ? 'alert' : 'status'} className={`mb-2 break-words text-[12px] ${agentRunError ? 'text-amber' : 'text-fg-3'}`}>
          {agentRunError || (awaitingAgentRunApproval ? 'Approve or deny the request before sending.' : agentRunStatus?.notice)}
          {agentRunStatus?.heldModelSend && <RetryEarlierSend key={sessionId} sessionId={sessionId} />}
          {agentRunStatus?.failedText && (
            <button
              type="button"
              className="ml-2 underline"
              disabled={Boolean(message)}
              onClick={() => { setMessage(agentRunStatus.failedText || ''); textareaRef.current?.focus(); }}
            >
              Restore message
            </button>
          )}
        </div>
      )}

      {agentRun && <AgentRunModelNotice choice={modelChoice} reason={modelBlock || modelOptions?.reason}
        onClear={() => setAgentRunChoice(sessionId)} />}
      {modelDialogSession === sessionId && modelOptions && !modelOptions.reason && (
        <AgentRunModelPicker key={`${sessionId}:${modelOptions.revision}`} options={modelOptions} choice={modelChoice} busy={isSending}
          onClose={() => setModelDialogSession(undefined)}
          onChoose={choice => {
            setAgentRunChoice(sessionId, choice);
            setModelDialogSession(undefined);
          }} />
      )}

      {/* Fresh project chat: machine · project · Additional settings (New worktree, Branch) */}
      <NewChatSettingsRow sessionId={sessionId} />

      <div
        ref={containerRef}
        className={`build-composer-shell relative flex flex-col gap-2 ${voiceComposerExpanded ? 'build-composer-voice-active' : ''} ${isDragging ? 'is-dragging' : ''}`}
        data-voice-composer-active={voiceComposerExpanded || undefined}
        onDragOver={handleDragOver}
        onDragEnter={handleDragEnter}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {/* Hidden file input for paperclip button */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={handleFileInputChange}
        />

        {/* Drag overlay */}
        {isDragging && (
          <div className="absolute inset-0 z-50 flex items-center justify-center bg-ink-0/80 border border-dashed border-accent pointer-events-none">
            <div className="flex items-center gap-2 text-accent-text font-mono text-[12px] tracking-[0.04em]">
              <Paperclip size={16} />
              <span>DROP FILES TO ATTACH</span>
            </div>
          </div>
        )}

        {compactionSwitch && (
          <CompactionSwitchNotice
            notice={compactionSwitch}
            availableModels={availableModels}
            onDismiss={() => dismissCompactionSwitch(sessionId)}
            onHandoff={(model) => handoffCompactionModel(sessionId, model)}
            onSwitchBack={() => restoreCompactionModel(sessionId)}
          />
        )}

        {currentModel === 'auto' && autoRouteDecision?.planningGate?.action === 'start' && (
          <div className="flex items-center justify-between gap-3 bg-accent/[0.08] px-3 py-2 shadow-[inset_0_0_0_1px_rgba(76,154,255,0.3)]">
            <div className="min-w-0">
              <div className="text-[11px] font-medium uppercase tracking-[0.04em] text-accent-text">
                Pre-build 80/20 scope
              </div>
              <div className="truncate text-[11.5px] text-fg-3" title={autoRouteDecision.planningGate.reason}>
                {autoRouteDecision.planningGate.reason}
              </div>
            </div>
            <button
              type="button"
              onClick={() => void (async () => {
                if (pendingPlanApproval) {
                  await rejectPlan(sessionId, 'User explicitly chose “Build now anyway”.');
                }
                await interruptAndSend(sessionId, '/build-now');
              })()}
              className="flex-none h-7 px-2.5 text-[12px] text-fg-2 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.14)] hover:bg-white/[0.04] hover:text-amber"
              title="Interrupt the scope pass and execute the original request with Auto Build's configured Execution model"
            >
              Build now anyway
            </button>
          </div>
        )}

        {currentModel === 'auto' && autoRouteDecision?.planningGate?.action === 'suggest' && (
          <div className="flex items-center justify-between gap-3 bg-ink-4/60 px-3 py-2 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.07)]">
            <div className="min-w-0 truncate text-[12px] text-fg-3" title={autoRouteDecision.planningGate.reason}>
              This change may benefit from a quick 80/20 first-slice choice.
            </div>
            <button
              type="button"
              onClick={() => void interruptAndSend(sessionId, '/80-20-first')}
              className="flex-none h-7 px-2.5 text-[12px] text-accent-text bg-accent/[0.13] shadow-[inset_0_0_0_1px_rgba(76,154,255,0.35)] hover:bg-accent/20"
            >
              Run 80/20
            </button>
          </div>
        )}

        {/* Mention Autocomplete */}
        {nativeComposer && showMentions && (
        <MentionAutocomplete
          sessionId={sessionId}
          query={mentionQuery}
          position={mentionPosition}
          onSelect={handleMentionSelect}
          onClose={() => setShowMentions(false)}
        />
      )}

      {/* Command/Skill/Agent Autocomplete */}
      {nativeComposer && showCommands && (
        <CommandAutocomplete
          ref={commandAutocompleteRef}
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

      {nativeComposer && showPlanModeNudge && !showCommands && !showMentions && (
        <div className="build-composer-menu absolute bottom-full left-0 right-0 mb-2 z-50 !p-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
            <Brain size={14} className="text-accent-text mt-0.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="text-[13px] text-fg">This looks like planning or copy strategy.</div>
              <div className="text-[11.5px] text-fg-3 mt-1">
                Switch from {currentModelInfo.name} to Auto Build Plan before sending?
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 sm:justify-end">
              <button
                type="button"
                onClick={() => void handleSubmit('switch-to-plan')}
                className="h-7 px-2.5 text-[12px] font-semibold bg-fg text-ink-0 hover:bg-white"
              >
                Plan
              </button>
              <button
                type="button"
                onClick={() => void handleSubmit('keep-current')}
                className="h-7 px-2.5 text-[12px] text-fg-2 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.14)] hover:bg-white/[0.04] hover:text-fg"
              >
                No
              </button>
              <button
                type="button"
                onClick={() => void handleSubmit('suppress')}
                className="h-7 px-2.5 text-[12px] text-fg-2 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.14)] hover:bg-white/[0.04] hover:text-fg"
              >
                Don't ask again
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Message History Dropdown */}
      {showHistory && messageHistory.length > 0 && (
        <div
          ref={historyDropdownRef}
          className="build-composer-menu absolute bottom-full left-0 right-0 mb-2 max-h-64 overflow-y-auto z-50"
        >
          <div className="build-composer-menu-label flex items-center justify-between">
            <span>History</span>
            <span className="font-mono normal-case tracking-normal text-[10.5px] text-fg-5">↑↓ navigate • Enter select • Esc close</span>
          </div>
          {messageHistory.map((item, index) => (
            <button
              key={index}
              onClick={() => selectHistoryItem(item)}
              className={`build-composer-menu-item ${
                index === historyIndex ? 'is-selected' : ''
              }`}
            >
              <div className="truncate">{item}</div>
            </button>
          ))}
        </div>
      )}

      {/* Attachments - brutalist badges */}
      {attachNotice && (
        <div role="alert" data-attach-notice className="mb-1.5 flex items-start gap-2 border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-[12px] text-red-300">
          <span className="min-w-0 flex-1">{attachNotice}</span>
          <button type="button" onClick={() => setAttachNotice(null)} className="text-red-300/70 hover:text-red-200" aria-label="Dismiss">×</button>
        </div>
      )}
      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {(() => {
            const notes = attachments.map(annotationOf).filter((c): c is string => c !== null);
            if (!notes.length) return null;
            return (
              <div
                className="flex items-center gap-1.5 bg-ink-4 py-1 pl-1.5 pr-1 text-[12px] text-fg-2"
                title={notes.map((note, i) => `${i + 1}. ${note || '(no comment)'}`).join('\n')}
                data-annotation-chip
              >
                <MessageSquare size={12} className="text-fg-3" />
                <span className="text-[12px] text-fg-2">{annotationChipLabel(notes.length)}</span>
                <button
                  onClick={() => {
                    setAttachments((prev) => prev.filter((a) => annotationOf(a) === null));
                    window.dispatchEvent(new CustomEvent('grep-annotations-sent', { detail: { sessionId } }));
                  }}
                  className="p-0.5 text-fg-4 hover:bg-white/[0.06] hover:text-fg"
                  title="Remove annotations"
                >
                  <X size={10} />
                </button>
              </div>
            );
          })()}
          {attachments.map((attachment, index) => annotationOf(attachment) !== null ? null : (
            <div
              key={index}
              className="flex items-center gap-1.5 bg-ink-4 py-1 pl-1.5 pr-1 text-[12px] text-fg-2"
            >
              {getAttachmentIcon(attachment)}
              <span className="truncate max-w-[180px] font-mono text-[11.5px] text-fg-2">
                {attachment.name}
              </span>
              <button
                onClick={() => removeAttachment(index)}
                className="p-0.5 text-fg-4 hover:bg-white/[0.06] hover:text-fg"
              >
                <X size={10} />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Escape warning message */}
      {showEscapeWarning && (
        <div className="px-3 py-2 bg-amber/10 shadow-[inset_0_0_0_1px_rgba(240,180,41,0.45)] flex items-center gap-2 animate-fade-in">
          <span className="text-amber text-[12.5px]">
            Press ESC again to stop Claudette
          </span>
        </div>
      )}

      {/* Input row - CLI style - always visible */}
      <div className="flex flex-col gap-1.5">
        {/* Prompt + Input */}
        <div className="flex items-center gap-2">
          {/* Secure Input */}
          <div className="flex-1 relative min-w-0">
            <SecureInput
              ref={textareaRef}
              value={message}
              onChange={handleInputChange}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              placeholder={disabled ? 'Session inactive' : isVoiceModeActive ? 'Add context or type a message…' : agentRun ? agentRunPlaceholder(isSending, agentRunStatus?.canSteer) : isSending ? `Queue a follow-up — it lands when this turn ends${hasQueuedMessages ? ` (${effectiveQueuedCount} queued)` : ''}` : 'Message Build — / commands, @ files'}
              disabled={disabled}
              className={`w-full py-0.5 resize-none focus:outline-none disabled:opacity-40 disabled:cursor-not-allowed min-h-[22px] max-h-[200px] bg-transparent text-[14px] text-fg placeholder:text-fg-5 leading-[22px] caret-accent ${
                useAudioStore.getState().recordingStates[sessionId]?.isRecording ? 'border-l-2 border-diff-del pl-2' : ''
              }`}
              rows={1}
            />
          </div>
        </div>

        {/* Toolbar (Graphite): [+] [mode] [effort] [⋯] ······ [model ⌄] [mic] [send/stop] */}
        <div
          ref={toolbarRef}
          className="build-composer-toolbar flex min-w-0 items-center gap-1.5 text-[12.5px] text-fg-3"
        >
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={disabled}
            className="build-composer-icon-btn"
            title={agentRunStarted && agentRunStatus?.messageFiles === false
              ? 'This AgentRun server only accepts files when you start a chat.'
              : 'Attach files (or drag & drop)'}
            aria-label="Attach files"
          >
            <Plus size={15} strokeWidth={2} />
          </button>

          {agentRun ? (
            <span title="AgentRun manages approvals on the server" aria-label="Server approvals"><Shield size={15} /></span>
          ) : <div className="relative flex-none" ref={modeMenuRef}>
            {(() => {
              const ModeIcon = PERMISSION_MODE_ICON[currentMode] || Shield;
              return (
                <button
                  type="button"
                  onClick={() => setShowModeMenu((v) => !v)}
                  disabled={modeChangeDisabled}
                  className={`build-composer-icon-btn is-ghost ${modeConfig.color} ${showModeMenu ? '!bg-white/[0.06]' : ''}`}
                  title={`Approvals: ${PERMISSION_MODE_NAME[currentMode]} — ${modeConfig.description} · ⇧Tab to cycle`}
                  aria-label={`Approval mode: ${PERMISSION_MODE_NAME[currentMode]}`}
                  aria-haspopup="menu"
                  aria-expanded={showModeMenu}
                >
                  <ModeIcon size={15} strokeWidth={1.8} />
                </button>
              );
            })()}
            {showModeMenu && (
              <div role="menu" className="build-composer-menu absolute bottom-full left-0 mb-2 z-50 min-w-64">
                <div className="build-composer-menu-label">Approvals</div>
                {getSupportedPermissionModes(currentModel).map((mode) => {
                  const cfg = PERMISSION_MODE_CONFIG[mode];
                  const Icon = PERMISSION_MODE_ICON[mode] || Shield;
                  return (
                    <button
                      key={mode}
                      type="button"
                      role="menuitemradio"
                      aria-checked={mode === currentMode}
                      onClick={() => {
                        setPermissionMode(sessionId, mode);
                        setShowModeMenu(false);
                      }}
                      className={`build-composer-menu-item ${mode === currentMode ? 'is-selected' : ''}`}
                    >
                      <Icon size={15} strokeWidth={1.8} className={`flex-none ${cfg.color}`} />
                      <div className="min-w-0 flex-1">
                        <div className="text-[12.5px] text-fg">{PERMISSION_MODE_NAME[mode]}</div>
                        <div className="text-[11.5px] text-fg-3">{cfg.description}</div>
                      </div>
                      {mode === currentMode && <Check size={14} strokeWidth={2.4} className="flex-none text-accent" />}
                    </button>
                  );
                })}
                <div className="build-composer-menu-divider" />
                <div className="px-2.5 pb-1 pt-0.5 font-mono text-[10.5px] text-fg-5">⇧Tab cycles modes</div>
              </div>
            )}
          </div>}

          <div className="relative flex-none" ref={effortDropdownRef}>
            <button
              type="button"
              onClick={() => agentRunStarted ? setModelDialogSession(sessionId) : setShowEffortDropdown(!showEffortDropdown)}
              disabled={disabled || (agentRunStarted && !canPickEffort)}
              className={`build-composer-icon-btn is-ghost ${effortConfig.color === 'is-accent' ? 'text-accent-text' : ''} ${showEffortDropdown ? '!bg-white/[0.06]' : ''}`}
              title={agentRunStarted ? modelOptions?.reason || `Effort: ${displayedEffort || 'server default'}. ${canPickEffort ? 'Change for the next message.' : 'Start a new chat to change it.'}` : `${EFFORT_DISPLAY_NAME[effortConfig.label] || effortConfig.label} — ${effortConfig.description}`}
              aria-label={agentRunStarted ? `Effort: ${displayedEffort || 'server default'}` : EFFORT_DISPLAY_NAME[effortConfig.label] || effortConfig.label}
              aria-haspopup={agentRunStarted ? 'dialog' : 'menu'}
              aria-expanded={agentRunStarted ? modelDialogSession === sessionId : showEffortDropdown}
            >
              <EffortBars label={agentRunStarted ? (displayedEffort === 'medium' ? 'MED' : displayedEffort?.toUpperCase() || '') : effortConfig.label} />
            </button>
            {showEffortDropdown && !agentRunStarted && (
              <div className="build-composer-menu absolute bottom-full left-0 mb-2 z-50 min-w-60">
                <div className="build-composer-menu-label">Effort</div>
                {(['low', 'medium', 'high', 'xhigh', 'max', ...(!agentRun && supportsEffortLevel(currentModel, 'ultra') ? ['ultra'] : [])] as EffortLevel[]).map((level) => {
                  const config = EFFORT_LEVEL_CONFIG[level];
                  const isDisabled = !supportsEffortLevel(currentModel, level);

                  return (
                    <button
                      key={level}
                      onClick={() => {
                        if (!isDisabled) {
                          setThinkingMode(sessionId, level);
                          setShowEffortDropdown(false);
                        }
                      }}
                      disabled={isDisabled}
                      className={`build-composer-menu-item ${
                        level === migratedThinkingMode ? 'is-selected' : ''
                      } ${isDisabled ? 'opacity-40 cursor-not-allowed' : ''}`}
                    >
                      <EffortBars label={config.label} className={level === migratedThinkingMode ? 'text-accent-text' : 'text-fg-3'} />
                      <div className="min-w-0 flex-1">
                        <div className="text-[12.5px] text-fg">{(EFFORT_DISPLAY_NAME[config.label] || config.label).replace(/ effort$/, '')}</div>
                        <div className="text-[11.5px] text-fg-3">
                          {config.description}
                          {isDisabled && ' (not supported by this model)'}
                        </div>
                      </div>
                      {level === migratedThinkingMode && <Check size={14} strokeWidth={2.4} className="flex-none text-accent" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Everything else lives here; always present. */}
          <div ref={toolbarOverflowRef} className="relative flex-none">
            <button
              type="button"
              onClick={() => setShowToolbarOverflow((current) => !current)}
              data-testid="toolbar-overflow-toggle"
              aria-expanded={showToolbarOverflow}
              aria-haspopup="menu"
              className={`build-composer-icon-btn is-ghost relative ${
                showToolbarOverflow ? '!bg-white/[0.06] !text-fg' : ''
              }`}
              title={hasActiveHiddenToggle ? 'More actions (some are on)' : 'More actions'}
              aria-label="More actions"
            >
              <MoreHorizontal size={15} />
              {hasActiveHiddenToggle && <span className="build-composer-overflow-dot" aria-hidden="true" />}
            </button>

            {showToolbarOverflow && (
              <div
                role="menu"
                className="build-composer-menu absolute bottom-full left-0 z-50 mb-2 min-w-60"
              >
                {visibleToolbarActions.map((action) => (
                  <button
                    key={action.id}
                    type="button"
                    role={action.meta || action.active !== undefined ? 'menuitemcheckbox' : 'menuitem'}
                    aria-checked={action.active !== undefined ? Boolean(action.active) : undefined}
                    onClick={() => {
                      if (!action.keepOpen) setShowToolbarOverflow(false);
                      action.onSelect();
                    }}
                    disabled={action.disabled}
                    data-testid={action.id === 'cascade' ? 'cascade-mode-toggle' : `toolbar-action-${action.id}`}
                    title={action.title}
                    className="build-composer-menu-item !py-1.5 !text-[12.5px]"
                  >
                    <span className={`flex h-4 w-4 flex-none items-center justify-center ${action.active ? 'text-accent-text' : 'text-fg-3'}`}>{action.icon}</span>
                    <span className="flex-1">{action.label}</span>
                    {action.meta && (
                      <span className={`font-mono text-[10.5px] ${action.active ? 'text-accent-text' : 'text-fg-5'}`}>{action.meta}</span>
                    )}
                    {action.active && !action.meta && <Check size={14} strokeWidth={2.4} className="flex-none text-accent" />}
                  </button>
                ))}
                {contextUsage && (
                  <>
                    <div className="build-composer-menu-divider" />
                    <div
                      className="flex items-center gap-2 px-2.5 py-1.5 text-[12px] text-fg-4"
                      title={`${contextUsage.inputTokens.toLocaleString()} / ${contextUsage.contextWindowSize.toLocaleString()} tokens (${contextUsage.percentage}%)`}
                    >
                      <span className="flex-1">Context</span>
                      <div className="h-1 w-12 overflow-hidden bg-white/10">
                        <div
                          className={`h-full ${
                            contextUsage.percentage >= 75 ? 'bg-diff-del' :
                            contextUsage.percentage >= 50 ? 'bg-amber' :
                            'bg-accent'
                          }`}
                          style={{ width: `${Math.min(100, contextUsage.percentage)}%` }}
                        />
                      </div>
                      <span className="font-mono text-[10.5px] tabular-nums">{contextUsage.percentage}%</span>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>

          <div className="ml-auto flex min-w-0 items-center gap-1.5">
            {agentRun ? (
              <AgentRunModelButton label={displayedModel || agentRun.harness} options={modelOptions}
                disabled={disabled} onOpen={() => setModelDialogSession(sessionId)} />
            ) : <div className="relative min-w-0" ref={modelDropdownRef}>
              <button
                type="button"
                onClick={() => setShowModelDropdown(!showModelDropdown)}
                disabled={disabled}
                className="build-composer-text-btn min-w-0 max-w-full overflow-hidden"
                title={modelButtonTitle}
              >
              {currentModel === 'auto' ? (
                autoRouteDecision ? (
                  <AutoRouteBadge
                    tier={autoRouteDecision.tier}
                    categoryId={autoRouteDecision.categoryId}
                    categoryLabel={autoRouteDecision.categoryLabel}
                    domain={autoRouteDecision.domain}
                    resolvedHarness={actualActiveHarness || autoRouteDecision.resolvedHarness}
                    modelLabel={actualActiveModelInfo?.name || autoRouteModelInfo?.name}
                    compact={!isSending}
                    planningGateAction={autoRouteDecision.planningGate?.action}
                  />
                ) : (
                  <span className="font-mono text-[11px]">
                    <span className="text-accent-text font-medium">AUTO</span>
                  </span>
                )
              ) : currentModel === PARABLE_MODE_ID ? (
                <span
                  className="inline-flex min-w-0 max-w-[220px] items-center gap-1.5 bg-amber/10 px-2 py-0.5 text-[10px] font-mono uppercase text-amber shadow-[inset_0_0_0_1px_rgba(240,180,41,0.35)]"
                  title={modelButtonTitle}
                >
                  <span className="font-bold tracking-wider">PARABLE</span>
                  {isSending && (parableAgentLabel || (actualActiveModelLabel !== 'PARABLE' ? actualActiveModelLabel : undefined)) && (
                    <span className="min-w-0 truncate opacity-70">{parableAgentLabel || actualActiveModelLabel}</span>
                  )}
                </span>
              ) : (
                <span className="min-w-0 truncate">{isSending && actualActiveModelLabel ? actualActiveModelLabel : selectedModelLabel}</span>
              )}
                {isManagerWorkersActive && <span className="shrink-0 text-[9px] text-accent-text">Manager + workers</span>}
                <ChevronDown size={11} strokeWidth={2.4} className="flex-none text-fg-4" />
              </button>
            {showModelDropdown && (() => {
              // Two-level menu: Harness → Models

              const groups: Record<string, typeof availableModels> = {};
              const groupOrder = ['claude', 'cursor', 'codex', 'antigravity', 'opencode', 'prime', 'custom'];
              const groupLabels: Record<string, string> = {
                claude: 'Claude',
                cursor: 'Cursor',
                codex: 'Codex',
                antigravity: 'Antigravity',
                opencode: 'DeepSeek',
                prime: 'Prime Agent',
                custom: 'Custom',
              };

              const autoModel = availableModels.find(m => m.id === 'auto');
              const parableModel = availableModels.find(m => m.id === PARABLE_MODE_ID);

              for (const model of availableModels) {
                if (model.id === 'auto' || model.id === PARABLE_MODE_ID) continue;
                let group = 'claude';
                if (model.id.startsWith('codex:')) group = 'codex';
                else if (model.id.startsWith('cursor:')) group = 'cursor';
                else if (model.id.startsWith('antigravity:')) group = 'antigravity';
                else if (model.id.startsWith('opencode:')) group = 'opencode';
                else if (model.id.startsWith('prime:')) group = 'prime';
                else if (model.id.startsWith('custom:')) group = 'custom';
                if (!groups[group]) groups[group] = [];
                groups[group].push(model);
              }

              // Recently used: last 3
              const recentIds: string[] = JSON.parse(localStorage.getItem('grep-recent-models') || '[]').slice(0, 3);
              const recentModels = recentIds
                .map(id => availableModels.find(m => m.id === id))
                .filter((model): model is (typeof availableModels)[number] => Boolean(model) && model?.id !== 'auto' && model?.id !== PARABLE_MODE_ID);

              const selectModel = (modelId: string) => {
                setSelectedModel(sessionId, modelId);
                setShowModelDropdown(false);
                const recent = JSON.parse(localStorage.getItem('grep-recent-models') || '[]') as string[];
                const updated = [modelId, ...recent.filter(id => id !== modelId)].slice(0, 5);
                localStorage.setItem('grep-recent-models', JSON.stringify(updated));
              };

              // Workflow modes do not highlight a concrete executor harness.
              let currentHarness = currentModel === 'auto' || currentModel === PARABLE_MODE_ID ? '' : 'claude';
              if (currentModel.startsWith('codex:')) currentHarness = 'codex';
              else if (currentModel.startsWith('cursor:')) currentHarness = 'cursor';
              // Retired gemini:* selections run on Antigravity.
              else if (currentModel.startsWith('antigravity:') || currentModel.startsWith('gemini:')) currentHarness = 'antigravity';
              else if (currentModel.startsWith('opencode:')) currentHarness = 'opencode';
              else if (currentModel.startsWith('prime:')) currentHarness = 'prime';
              else if (currentModel.startsWith('custom:')) currentHarness = 'custom';

              const activeHarness = hoverHarness || currentHarness;
              const activeModels = groups[activeHarness] || [];

              return (
                <FloatingAboveAnchor ref={modelMenuRef} anchor={modelDropdownRef.current} className="flex items-end">
                  {/* Level 1: Harness list */}
                  <div className="build-composer-menu min-w-40 max-h-[var(--menu-max-h)] overflow-y-auto">
                    {/* Auto Build mode — intelligent routing */}
                    {autoModel && (
                      <>
                        <button
                          onClick={() => selectModel('auto')}
                          className={`build-composer-menu-item ${
                            currentModel === 'auto' ? 'is-selected' : ''
                          }`}
                        >
                          <span className="flex-1">Auto Build</span>
                          {currentModel === 'auto' && <Check size={14} strokeWidth={2.4} className="flex-none text-accent" />}
                        </button>
                      </>
                    )}
                    {/* Parable mode — Claude Code is the meta-harness */}
                    {parableModel && (
                      <button
                        onClick={() => selectModel(PARABLE_MODE_ID)}
                        className={`build-composer-menu-item ${
                          currentModel === PARABLE_MODE_ID ? 'is-selected' : ''
                        }`}
                      >
                        <span className="flex-1">Parable</span>
                        {currentModel === PARABLE_MODE_ID && <Check size={14} strokeWidth={2.4} className="flex-none text-accent" />}
                      </button>
                    )}
                    {(autoModel || parableModel) && <div className="build-composer-menu-divider" />}
                    {/* Recently used quick-picks */}
                    {recentModels.length > 0 && (
                      <>
                        <div className="build-composer-menu-label">
                          Recent
                        </div>
                        {recentModels.map(m => (
                          <button
                            key={`recent-${m.id}`}
                            onClick={() => selectModel(m.id)}
                            className={`build-composer-menu-item !py-1.5 !text-[12.5px] ${
                              m.id === currentModel ? 'is-selected' : ''
                            }`}
                          >
                            <span className="min-w-0 flex-1 truncate">{m.name}</span>
                            {m.id === currentModel && <Check size={14} strokeWidth={2.4} className="flex-none text-accent" />}
                          </button>
                        ))}
                        <div className="build-composer-menu-divider" />
                      </>
                    )}
                    {/* Harness options */}
                    {groupOrder.map(key => {
                      const models = groups[key];
                      if (!models || models.length === 0) return null;
                      const isActive = activeHarness === key;
                      const hasCurrentModel = models.some(m => m.id === currentModel);
                      return (
                        <button
                          key={key}
                          onMouseEnter={() => setHoverHarnessDebounced(key)}
                          onClick={() => { if (hoverHarnessTimer.current) clearTimeout(hoverHarnessTimer.current); setHoverHarness(key); }}
                          className={`build-composer-menu-item justify-between ${
                            isActive ? 'is-selected' : ''
                          }`}
                        >
                          <span className="flex items-center gap-2">
                            {hasCurrentModel && <span className="h-1.5 w-1.5 flex-none rounded-full bg-accent" />}
                            {groupLabels[key]}
                          </span>
                          <span className="text-[12px] text-fg-4">›</span>
                        </button>
                      );
                    })}
                  </div>
                  {/* Level 2: Models for selected harness */}
                  <div className="build-composer-menu -ml-px min-w-52 max-h-[min(18rem,var(--menu-max-h))] overflow-y-auto">
                    <div className="build-composer-menu-label sticky top-0 bg-ink-3">
                      {groupLabels[activeHarness]} Models
                    </div>
                    {activeModels.map(model => {
                      // Tier by real list price (blended in/out per 1M), not by model name.
                      const price = getKnownModelPricing(model.id.replace(/^[a-z]+:/, ''));
                      const blended = price ? price.input + price.output / 4 : undefined;
                      const costTier = blended === undefined ? '' : blended >= 12 ? '$$$' : blended >= 2 ? '$$' : '$';
                      const costColor = 'text-fg-4';
                      return (
                      <button
                        key={model.id}
                        onClick={() => selectModel(model.id)}
                        className={`build-composer-menu-item ${
                          model.id === currentModel ? 'is-selected' : ''
                        }`}
                      >
                        <span className="min-w-0 flex-1 truncate">{model.name.replace(/ \(Cursor\)| \(Codex\)/, '')}</span>
                        <span className={`font-mono text-[10.5px] ${costColor}`}>{costTier}</span>
                        {model.id === currentModel && <Check size={14} strokeWidth={2.4} className="flex-none text-accent" />}
                      </button>
                      );
                    })}
                  </div>
                </FloatingAboveAnchor>
              );
            })()}
            </div>}

            <VoiceComposerControl
              ref={voiceControlRef}
              active={isActiveComposer}
              disabled={disabled}
              sessionId={sessionId}
              showRemoteButton={false}
              onRemoteStateChange={setRemoteVoiceStatus}
            />
            <DictationButton
              sessionId={sessionId}
              disabled={disabled}
              onTranscript={insertDictation}
            />

            {/* AgentRun can accept instructions without interrupting the turn. */}
            {isSending && (
              <button
                type="button"
                onClick={handleStopStreaming}
                className="build-composer-send"
                title="Stop (ESC ESC)"
                aria-label="Stop"
              >
                <Square size={12} fill="currentColor" strokeWidth={0} />
              </button>
            )}
            {(!isSending || (agentRun && canSubmit)) && (
              <button
                type="button"
                onClick={() => { void handleSubmit(); }}
                disabled={!canSubmit}
                className="build-composer-send"
                title="Send (⏎)"
                aria-label="Send"
                data-testid="composer-send"
              >
                <ArrowUp size={16} strokeWidth={2.2} />
              </button>
            )}
          </div>

          {nativeComposer && showGStack && (
            <GStackLauncher
              sessionId={sessionId}
              onClose={() => setShowGStack(false)}
            />
          )}
        </div>
      </div>
      </div>

    </div>
  );
}

// ChatContainer receives token-frequency stream updates. Keep its large input
// tree out of those renders unless one of the input's own props or fine-grained
// store selectors actually changes.
export default React.memo(InputArea);
