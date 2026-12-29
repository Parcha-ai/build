import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  ArrowUp,
  CircleCheck,
  CircleDashed,
  CircleX,
  Crown,
  GitBranch,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Loader2,
  MessageSquare,
  Server,
} from 'lucide-react';
import type { BoardPullRequestResult, ChatMessage, Session } from '../../../shared/types';
import type { AgentBusLogEntry } from '../../../shared/types/workspace';
import { captainStateLabel } from '../../../shared/utils/captain';
import { useSessionStore, harnessFromModel } from '../../stores/session.store';
import { useFactoryStore } from '../../stores/factory.store';
import { getSessionDisplayName } from '../../utils/session-display';
import { canSendMessageToSession } from '../../utils/session-input';
import {
  describePullRequest,
  prUnavailableLabel,
  relativeTime,
  type FactoryColumnId,
} from '../../utils/factory-columns';

const EMPTY_MESSAGES: ChatMessage[] = [];
const TIMELINE_ITEMS = 4;

interface FactoryCardProps {
  session: Session;
  column: FactoryColumnId;
  prResult: BoardPullRequestResult | undefined;
  isStreaming: boolean;
  needsYou: boolean;
  needsYouLabel: string | null;
  /** Project view: captain <-> this chat messages (oldest first). */
  captainThread?: AgentBusLogEntry[];
  /** Shown under the Archived filter: offers Unarchive instead of Archive. */
  archived?: boolean;
  onOpen: (sessionId: string) => void;
  /** Open a web link (the PR) inside the app. Absent: links open in the system browser. */
  onOpenLink?: (url: string) => void;
}

const CAPTAIN_TONE: Record<AgentBusLogEntry['state'], string> = {
  queued: 'text-amber',
  delivered: 'text-diff-add',
  failed: 'text-diff-del',
};

/** Comment-style captain line with a count badge; click expands the thread. */
function CaptainThread({ thread, sessionId }: { thread: AgentBusLogEntry[]; sessionId: string }) {
  const [expanded, setExpanded] = useState(false);
  const latest = thread[thread.length - 1];
  const shown = expanded ? thread : [latest];
  return (
    <div
      className="flex flex-col gap-1 rounded-md px-2 py-1.5"
      style={{ background: 'rgb(var(--accent-rgb)/0.07)', boxShadow: 'inset 0 0 0 1px rgb(var(--accent-rgb)/0.16)' }}
      onClick={(event) => { event.stopPropagation(); setExpanded((v) => !v); }}
      onKeyDown={(event) => event.stopPropagation()}
      role="button"
      tabIndex={0}
      title={expanded ? 'Collapse Captain thread' : 'Show Captain thread'}
      data-captain-thread={sessionId}
      data-captain-thread-count={thread.length}
    >
      {shown.map((entry) => {
        const fromCaptain = entry.toSessionId === sessionId;
        return (
          <div key={entry.id} className="flex min-w-0 gap-1.5">
            <Crown size={11} className={`mt-[3px] flex-shrink-0 ${fromCaptain ? 'text-accent' : 'text-fg-4'}`} />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-1.5 text-[10.5px]">
                <span className="font-medium text-accent-text">{fromCaptain ? 'Captain' : 'Reply to Captain'}</span>
                <span className="text-fg-5">{relativeTime(entry.createdAt) || 'now'}</span>
                <span className={CAPTAIN_TONE[entry.state]}>· {captainStateLabel(entry.state)}</span>
                {!expanded && thread.length > 1 && (
                  <span className="ml-auto rounded-full bg-accent/20 px-1.5 font-mono text-[9.5px] text-accent-text">{thread.length}</span>
                )}
              </div>
              <div className={`break-words text-[12px] leading-[17px] text-fg-2 ${expanded ? '' : 'line-clamp-2'}`}>{entry.text}</div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

interface TimelineItem {
  id: string;
  author: 'you' | 'agent';
  agentName: string;
  text: string;
  timestamp: Date | string | undefined;
  toolCount: number;
}

const HARNESS_LABEL: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  antigravity: 'Antigravity',
  gemini: 'Gemini',
  opencode: 'OpenCode',
  prime: 'Prime',
  custom: 'Agent',
};

/** Strip injected scaffolding (sync blocks, reminders) and markdown noise. */
function summarize(content: string, max = 240): string {
  const text = (content || '')
    .replace(/<(conversation_sync|system-reminder|command-[a-z-]+|local-command-stdout)[^>]*>[\s\S]*?<\/\1>/g, ' ')
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_`>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/**
 * Collapse a transcript tail into comment-thread items: each user message is
 * one "You" comment; each run of assistant messages is one agent turn (last
 * non-empty text, tool calls counted).
 */
function buildTimeline(messages: ChatMessage[], fallbackAgent: string): TimelineItem[] {
  const items: TimelineItem[] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'user') {
      const text = summarize(message.content, 200);
      if (!text) continue;
      items.push({ id: message.id, author: 'you', agentName: 'You', text, timestamp: message.timestamp, toolCount: 0 });
      continue;
    }
    const agentName = HARNESS_LABEL[message.harness || ''] || fallbackAgent;
    const text = summarize(message.content);
    const tools = message.toolCalls?.length || 0;
    const last = items[items.length - 1];
    if (last && last.author === 'agent') {
      if (text) last.text = text;
      last.toolCount += tools;
      last.timestamp = message.timestamp || last.timestamp;
      last.id = message.id;
      continue;
    }
    items.push({ id: message.id, author: 'agent', agentName, text, timestamp: message.timestamp, toolCount: tools });
  }
  return items.filter((item) => item.text || item.toolCount > 0).slice(-TIMELINE_ITEMS);
}

function machineLabel(session: Session): string {
  if (session.agentrunConfig) return session.agentrunConfig.serverUrl;
  if (session.sshConfig?.host) return session.sshConfig.host;
  if (session.machineId?.startsWith('ssh-discovered:')) return session.machineId.slice('ssh-discovered:'.length);
  if (session.machineId && session.machineId !== 'local') return 'remote';
  return 'local';
}

function projectLabel(session: Session): string {
  if (session.agentrunConfig) return session.agentrunConfig.repo || 'AgentRun';
  const source = session.sshConfig ? (session.worktreePath || session.repoPath) : (session.repoPath || session.worktreePath);
  return (source || '').split('/').filter(Boolean).pop() || 'project';
}

function modelTag(model: string | undefined): string | null {
  if (!model) return null;
  return model
    .replace(/^(codex|cursor|antigravity|gemini|opencode|prime):/, '')
    .replace(/^claude-/, '')
    .replace(/-\d{8}$/, '')
    .replace(/\[1m\]$/, '')
    .replace(/-/g, ' ')
    .toUpperCase();
}

function PullRequestChip({ result, onOpenLink }: { result: BoardPullRequestResult | undefined; onOpenLink?: (url: string) => void }) {
  if (!result) {
    return <span className="inline-flex items-center gap-1 text-[11px] text-fg-5"><Loader2 size={10} className="animate-spin" />PR</span>;
  }
  const pr = result.pr;
  if (!pr) {
    const label = prUnavailableLabel(result);
    return label ? <span className="text-[11px] text-fg-5" title={result.reason ? `PR lookup: ${result.reason}` : undefined}>{label}</span> : null;
  }
  const Icon = pr.state === 'MERGED' ? GitMerge
    : pr.state === 'CLOSED' ? GitPullRequestClosed
      : pr.isDraft ? GitPullRequestDraft
        : GitPullRequest;
  const tone = pr.state === 'MERGED' ? 'text-fg-2'
    : pr.state === 'CLOSED' ? 'text-fg-5'
      : pr.isDraft ? 'text-fg-3'
        : 'text-accent-text';
  return (
    <button
      type="button"
      className={`inline-flex h-[20px] items-center gap-1 rounded-sm px-1.5 text-[11px] font-medium hover:bg-white/[0.06] ${tone}`}
      style={{ boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.1)' }}
      title={`${pr.title} · open on GitHub`}
      data-pr-link={pr.url}
      onClick={(event) => {
        event.stopPropagation();
        // Captain mode opens the PR in the in-app browser beside the Captain; the Factory overview has no side panel.
        if (onOpenLink) onOpenLink(pr.url);
        else void window.electronAPI.app.openExternal(pr.url);
      }}
    >
      <Icon size={11} strokeWidth={2} />
      <span className="font-mono">#{pr.number}</span>
      <span>{describePullRequest(pr)}</span>
    </button>
  );
}

function SignalRow({ result }: { result: BoardPullRequestResult | undefined }) {
  const pr = result?.pr;
  if (!pr || pr.state !== 'OPEN') return null;
  const review = (pr.reviewDecision || '').toUpperCase();
  const checks = pr.checks;
  const conflict = (pr.mergeable || '').toUpperCase() === 'CONFLICTING' || (pr.mergeStateStatus || '').toUpperCase() === 'DIRTY';
  return (
    <div className="flex items-center gap-3 text-[11px] text-fg-4">
      {checks !== 'none' && (
        <span className={`inline-flex items-center gap-1 ${checks === 'failing' ? 'text-diff-del' : checks === 'passing' ? 'text-diff-add' : 'text-fg-3'}`}>
          {checks === 'failing' ? <CircleX size={11} /> : checks === 'passing' ? <CircleCheck size={11} /> : <CircleDashed size={11} className="animate-spin [animation-duration:3s]" />}
          CI {checks}
        </span>
      )}
      {review && (
        <span className={review === 'APPROVED' ? 'text-diff-add' : review === 'CHANGES_REQUESTED' ? 'text-diff-del' : 'text-fg-4'}>
          {review === 'APPROVED' ? 'Approved' : review === 'CHANGES_REQUESTED' ? 'Changes requested' : 'Review required'}
        </span>
      )}
      {conflict && <span className="text-amber">Conflicts</span>}
    </div>
  );
}

function FactoryCardImpl({ session, column, prResult, isStreaming, needsYou, needsYouLabel, captainThread, archived = false, onOpen, onOpenLink }: FactoryCardProps) {
  const sessionId = session.id;
  const cardRef = useRef<HTMLDivElement>(null);
  const [isVisible, setIsVisible] = useState(false);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);

  const storeMessages = useSessionStore(useCallback((s) => s.messages[sessionId] || EMPTY_MESSAGES, [sessionId]));
  const streamTail = useSessionStore(useCallback(
    (s) => (s.isStreaming[sessionId] ? (s.currentStreamContent[sessionId] || '').slice(-400) : ''),
    [sessionId],
  ));
  const selectedModel = useSessionStore(useCallback((s) => s.selectedModel[sessionId], [sessionId]));
  const preview = useFactoryStore(useCallback((s) => s.previews[sessionId], [sessionId]));
  const ensurePreview = useFactoryStore((s) => s.ensurePreview);
  const queuePullRequest = useFactoryStore((s) => s.queuePullRequest);

  const updatedAtMs = new Date(session.updatedAt).getTime() || 0;

  // Lazy: only fetch a transcript tail once the card is (nearly) on screen.
  useEffect(() => {
    const node = cardRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setIsVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setIsVisible(true);
      },
      { rootMargin: '200px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // The board prefetches PRs for the most recent sessions; anything past
  // that cap resolves when it scrolls into view.
  const hasPrResult = !!prResult;
  useEffect(() => {
    if (isVisible && !hasPrResult) queuePullRequest(sessionId);
  }, [isVisible, hasPrResult, sessionId, queuePullRequest]);

  // Messages already hydrated in session.store are live; only fall back to
  // the factory preview fetch when the chat has never been opened.
  const hasLiveMessages = storeMessages.length > 0;
  useEffect(() => {
    if (!isVisible || hasLiveMessages) return;
    void ensurePreview(sessionId, updatedAtMs);
  }, [isVisible, hasLiveMessages, sessionId, updatedAtMs, ensurePreview]);

  // A finished turn changes the tail; refresh the preview when streaming ends.
  const wasStreaming = useRef(isStreaming);
  useEffect(() => {
    if (wasStreaming.current && !isStreaming && isVisible && !hasLiveMessages) {
      void ensurePreview(sessionId, Date.now(), true);
    }
    wasStreaming.current = isStreaming;
  }, [isStreaming, isVisible, hasLiveMessages, sessionId, ensurePreview]);

  const model = session.agentrunConfig?.model || selectedModel || session.model;
  const agentName = session.agentrunConfig?.harness || HARNESS_LABEL[harnessFromModel(model)] || 'Agent';
  const messages = hasLiveMessages ? storeMessages.slice(-24) : (preview?.messages || EMPTY_MESSAGES);
  const timeline = useMemo(() => buildTimeline(messages, agentName), [messages, agentName]);
  const loadingPreview = isVisible && !hasLiveMessages && !preview;

  const canSend = canSendMessageToSession(session);
  const handleSend = useCallback(async () => {
    const text = draft.trim();
    if (!text || sending || !canSend) return;
    setSending(true);
    try {
      const store = useSessionStore.getState();
      // Same preconditions Command Center establishes before its composer
      // sends: hydrate history first so the new turn appends to it, and wake
      // a stopped session.
      if ((store.messages[sessionId] || []).length === 0) {
        await store.loadMessages(sessionId);
      }
      if (session.status === 'stopped') {
        await useSessionStore.getState().startSession(sessionId);
      }
      await useSessionStore.getState().sendMessage(sessionId, text, undefined, { returnAfterAdmission: true });
      setDraft('');
    } catch (error) {
      console.error('[Factory] comment send failed:', error);
    } finally {
      setSending(false);
    }
  }, [draft, sending, canSend, sessionId, session.status]);

  const accentShadow = needsYou
    ? 'inset 0 0 0 1px rgba(240,180,41,0.45)'
    : isStreaming
      ? 'inset 0 0 0 1px rgb(var(--accent-rgb)/0.4)'
      : 'inset 0 0 0 1px rgba(255,255,255,0.07)';
  const tag = modelTag(model);
  // In a folder shared with other chats, the stored branch is just what the checkout was on
  // when this chat started; show a branch only when this chat's own PR names it.
  const branch = prResult?.branch || (prResult?.reason === 'shared-checkout' ? undefined : session.branch);

  return (
    <div
      ref={cardRef}
      role="button"
      tabIndex={0}
      data-factory-card={sessionId}
      data-factory-column={column}
      onClick={() => onOpen(sessionId)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && event.target === event.currentTarget) onOpen(sessionId);
      }}
      className="group flex flex-col gap-2 rounded-lg bg-ink-2 p-3 text-left transition-colors hover:bg-[#1A1A1A] cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-accent"
      style={{ boxShadow: accentShadow }}
    >
      {/* Title row */}
      <div className="flex items-start gap-2 min-w-0">
        <span
          className={`mt-[5px] h-[7px] w-[7px] flex-shrink-0 rounded-full ${
            needsYou ? 'bg-amber' : isStreaming ? 'bg-accent status-pulse' : ''
          }`}
          style={!needsYou && !isStreaming ? { boxShadow: 'inset 0 0 0 1.5px rgba(255,255,255,0.22)' } : undefined}
        />
        <div className="min-w-0 flex-1">
          {/* The name wraps: a card is only useful when you can read which agent it is. */}
          <div className="break-words text-[13px] font-medium leading-[18px] text-fg [overflow-wrap:anywhere]" data-factory-title>
            {getSessionDisplayName(session)}
          </div>
          {tag && (
            <div className="mt-1 flex" data-factory-runtime>
              <span
                className="max-w-full truncate rounded-sm px-1.5 py-[1px] font-mono text-[9.5px] text-fg-3"
                style={{ boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.14)' }}
                title={model}
              >
                {tag}
              </span>
            </div>
          )}
          <div className="mt-1 flex items-center gap-1.5 truncate text-[11px] text-fg-4">
            <span className="truncate">{projectLabel(session)}</span>
            <span className="text-fg-5">·</span>
            <Server size={10} className="flex-shrink-0 text-fg-5" />
            <span className="truncate">{machineLabel(session)}</span>
          </div>
        </div>
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            void window.electronAPI.sessions.setArchived(sessionId, !archived).catch(() => undefined);
          }}
          className={`flex h-[18px] w-[18px] flex-shrink-0 items-center justify-center rounded text-fg-4 hover:bg-white/[0.08] hover:text-fg ${
            archived ? '' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
          }`}
          title={archived ? 'Unarchive' : 'Archive'}
          data-factory-archive={archived ? 'unarchive' : 'archive'}
        >
          {archived ? <ArchiveRestore size={12} /> : <Archive size={12} />}
        </button>
      </div>

      {/* Branch + PR */}
      <div className="flex items-center gap-2 min-w-0">
        {branch && (
          <span className="flex min-w-0 items-center gap-1 font-mono text-[11px] text-fg-4" title={branch}>
            <GitBranch size={10} className="flex-shrink-0" />
            <span className="truncate">{branch}</span>
          </span>
        )}
        <div className="flex-1" />
        <PullRequestChip result={prResult} onOpenLink={onOpenLink} />
      </div>
      <SignalRow result={prResult} />

      {needsYouLabel && (
        <div className="rounded-sm px-2 py-1 text-[11.5px] font-medium text-amber" style={{ background: 'rgba(240,180,41,0.08)' }}>
          {needsYouLabel}
        </div>
      )}

      {captainThread && captainThread.length > 0 && <CaptainThread thread={captainThread} sessionId={sessionId} />}

      {/* Comment thread: latest agent turns + your messages */}
      <div className="flex flex-col gap-1.5 border-t border-line pt-2">
        {loadingPreview && <div className="text-[11px] text-fg-5">Loading turns…</div>}
        {!loadingPreview && timeline.length === 0 && !streamTail && (
          <div className="text-[11px] text-fg-5">No turns yet</div>
        )}
        {timeline.map((item) => (
          <div key={item.id} className="flex gap-2 min-w-0">
            <span
              className={`mt-[1px] flex h-[16px] w-[16px] flex-shrink-0 items-center justify-center rounded-full text-[8.5px] font-semibold ${
                item.author === 'you' ? 'bg-accent/20 text-accent-text' : 'bg-white/[0.07] text-fg-3'
              }`}
            >
              {item.author === 'you' ? 'Y' : item.agentName.charAt(0)}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-1.5 text-[10.5px]">
                <span className={item.author === 'you' ? 'font-medium text-fg-2' : 'font-medium text-fg-3'}>{item.agentName}</span>
                <span className="text-fg-5">{relativeTime(item.timestamp)}</span>
                {item.toolCount > 0 && <span className="text-fg-5">· {item.toolCount} tool{item.toolCount === 1 ? '' : 's'}</span>}
              </div>
              {item.text && (
                <div className={`line-clamp-3 break-words text-[12px] leading-[17px] ${item.author === 'you' ? 'text-fg-2' : 'text-fg-3'}`}>
                  {item.text}
                </div>
              )}
            </div>
          </div>
        ))}
        {streamTail && (
          <div className="flex gap-2 min-w-0">
            <span className="mt-[1px] flex h-[16px] w-[16px] flex-shrink-0 items-center justify-center rounded-full bg-accent/15 text-[8.5px] font-semibold text-accent-text">
              {agentName.charAt(0)}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-[10.5px] font-medium text-accent-text text-shimmer">{agentName} · working</div>
              <div className="line-clamp-2 break-words text-[12px] leading-[17px] text-fg-3">{summarize(streamTail, 180)}</div>
            </div>
          </div>
        )}
      </div>

      {/* Inline comment → sends a message to this session */}
      <div
        className="flex items-end gap-1.5 rounded-md bg-ink-1 px-2 py-1.5"
        style={{ boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.06)' }}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <MessageSquare size={11} className="mb-[3px] flex-shrink-0 text-fg-5" />
        <textarea
          value={draft}
          rows={1}
          disabled={!canSend || sending}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void handleSend();
            }
          }}
          placeholder={canSend ? (isStreaming ? 'Comment (queued after this turn)…' : 'Comment to the agent…') : 'Session unavailable'}
          className="max-h-[80px] min-h-[18px] flex-1 resize-none bg-transparent text-[12px] leading-[18px] text-fg placeholder:text-fg-5 outline-none"
          data-factory-comment={sessionId}
        />
        <button
          type="button"
          disabled={!draft.trim() || sending || !canSend}
          onClick={() => void handleSend()}
          className="flex h-[18px] w-[18px] flex-shrink-0 items-center justify-center rounded-full bg-accent text-white disabled:bg-white/10 disabled:text-fg-5"
          title="Send to agent (Enter)"
        >
          {sending ? <Loader2 size={10} className="animate-spin" /> : <ArrowUp size={11} strokeWidth={2.4} />}
        </button>
      </div>
    </div>
  );
}

const FactoryCard = React.memo(FactoryCardImpl);
export default FactoryCard;
