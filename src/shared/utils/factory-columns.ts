/**
 * Software Factory — pure column derivation.
 *
 * Kept free of store/React imports so scripts/verify-factory-columns.ts can
 * exercise it directly with `npx tsx`.
 *
 * Precedence (first match wins):
 *   1. needs-you  — pending permission/question, or activity === 'waiting'.
 *                   A human-blocked agent outranks every PR state.
 *   2. PR-derived — when the branch has a PR, GitHub is the source of truth:
 *        MERGED → done, CLOSED → closed,
 *        OPEN + (CHANGES_REQUESTED | checks failing | merge conflict) → blocked,
 *        OPEN + APPROVED + not draft + checks not failing/pending → ready,
 *        OPEN otherwise (draft, review pending, checks running) → review.
 *      A streaming agent on a PR'd branch stays in its PR column; the card
 *      shows a "working" pulse instead of jumping columns.
 *   3. working    — streaming / activity 'active', no PR.
 *   4. idle       — nothing running, no PR (or PR info unavailable).
 */
import type { BoardPullRequest, BoardPullRequestResult, Session } from '../types';

export type FactoryColumnId =
  | 'needs-you'
  | 'working'
  | 'idle'
  | 'review'
  | 'blocked'
  | 'ready'
  | 'done'
  | 'closed';

export interface FactoryColumnDef {
  id: FactoryColumnId;
  title: string;
  hint: string;
  /** Tailwind text class for the column dot. */
  tone: 'amber' | 'accent' | 'muted' | 'danger' | 'success' | 'merged';
}

export const FACTORY_COLUMNS: FactoryColumnDef[] = [
  { id: 'needs-you', title: 'Needs you', hint: 'Waiting on a permission, question or your reply', tone: 'amber' },
  { id: 'working', title: 'Working', hint: 'Agent is running, no PR yet', tone: 'accent' },
  { id: 'idle', title: 'Idle · No PR', hint: 'Nothing running and no PR for the branch', tone: 'muted' },
  { id: 'review', title: 'PR open', hint: 'Draft or awaiting review / checks', tone: 'accent' },
  { id: 'blocked', title: 'Changes / CI', hint: 'Changes requested, failing checks or conflicts', tone: 'danger' },
  { id: 'ready', title: 'Ready to merge', hint: 'Approved and green', tone: 'success' },
  { id: 'done', title: 'Merged', hint: 'PR merged', tone: 'merged' },
  { id: 'closed', title: 'Closed', hint: 'PR closed without merging', tone: 'muted' },
];

export type FactoryActivity = 'active' | 'waiting' | 'idle' | undefined;

export interface FactoryColumnInput {
  isStreaming: boolean;
  activity: FactoryActivity;
  hasPendingPermission: boolean;
  hasPendingQuestion: boolean;
  pr: BoardPullRequest | null | undefined;
}

/**
 * A branch's merged/closed PR belongs to an earlier round of work when it was
 * merged/closed before this chat even started (e.g. a long-lived branch whose
 * first PR merged weeks ago). Such a PR says nothing about this chat.
 */
export function isStalePullRequestForSession(
  pr: Pick<BoardPullRequest, 'state' | 'mergedAt' | 'closedAt'> | null | undefined,
  sessionCreatedAt: Date | string | number | undefined,
): boolean {
  if (!pr || (pr.state !== 'MERGED' && pr.state !== 'CLOSED')) return false;
  const ended = Date.parse(pr.mergedAt || pr.closedAt || '');
  const created = sessionCreatedAt === undefined ? NaN : new Date(sessionCreatedAt).getTime();
  return Number.isFinite(ended) && Number.isFinite(created) && ended < created;
}

export function isPullRequestBlocked(pr: BoardPullRequest): boolean {
  const review = (pr.reviewDecision || '').toUpperCase();
  const mergeState = (pr.mergeStateStatus || '').toUpperCase();
  const mergeable = (pr.mergeable || '').toUpperCase();
  return review === 'CHANGES_REQUESTED'
    || pr.checks === 'failing'
    || mergeable === 'CONFLICTING'
    || mergeState === 'DIRTY';
}

export function isPullRequestReady(pr: BoardPullRequest): boolean {
  if (pr.isDraft) return false;
  if (pr.checks === 'failing' || pr.checks === 'pending') return false;
  const review = (pr.reviewDecision || '').toUpperCase();
  const mergeState = (pr.mergeStateStatus || '').toUpperCase();
  // APPROVED is the explicit signal; CLEAN covers repos without required
  // reviews where GitHub already reports the PR as mergeable.
  return review === 'APPROVED' || mergeState === 'CLEAN';
}

export function deriveFactoryColumn(input: FactoryColumnInput): FactoryColumnId {
  if (input.hasPendingPermission || input.hasPendingQuestion || input.activity === 'waiting') {
    return 'needs-you';
  }
  const pr = input.pr;
  if (pr) {
    if (pr.state === 'MERGED') return 'done';
    if (pr.state === 'CLOSED') return 'closed';
    if (isPullRequestBlocked(pr)) return 'blocked';
    if (isPullRequestReady(pr)) return 'ready';
    return 'review';
  }
  if (input.isStreaming || input.activity === 'active') return 'working';
  return 'idle';
}

export const FACTORY_ACTIVE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** "Active agent" filter: live right now, or touched within the last 7 days. */
export function isFactorySessionActive(
  input: { isStreaming: boolean; activity: FactoryActivity; hasPendingPermission: boolean; hasPendingQuestion: boolean; updatedAt: Date | string | number | undefined },
  now = Date.now(),
): boolean {
  if (input.isStreaming || input.activity === 'active' || input.activity === 'waiting') return true;
  if (input.hasPendingPermission || input.hasPendingQuestion) return true;
  const updated = input.updatedAt ? new Date(input.updatedAt).getTime() : NaN;
  return Number.isFinite(updated) && now - updated <= FACTORY_ACTIVE_WINDOW_MS;
}

/** Short label for a PR chip, e.g. "#42 Draft", "#42 Merged". */
export function describePullRequest(pr: BoardPullRequest): string {
  if (pr.state === 'MERGED') return 'Merged';
  if (pr.state === 'CLOSED') return 'Closed';
  if (pr.isDraft) return 'Draft';
  return 'Open';
}

export function prUnavailableLabel(result: BoardPullRequestResult | undefined): string | null {
  if (!result) return null;
  if (result.available) return result.pr ? null : 'No PR';
  if (result.reason === 'no-branch') {
    if (result.branch === 'HEAD') return 'Detached HEAD';
    return result.branch ? 'Default branch' : 'No branch';
  }
  if (result.reason === 'no-repo') return 'No repo';
  if (result.reason === 'shared-checkout') return 'Shared folder';
  return 'No PR info';
}

/** Compact "3m", "4h", "2d" relative time. */
export function relativeTime(value: Date | string | number | undefined, now = Date.now()): string {
  if (value === undefined || value === null) return '';
  const t = new Date(value).getTime();
  if (!Number.isFinite(t)) return '';
  const diff = Math.max(0, now - t);
  const m = Math.floor(diff / 60_000);
  if (m < 1) return 'now';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d`;
  return `${Math.floor(d / 30)}mo`;
}

/** The native conversation a chat is bound to, or null when Build owns it alone. */
export function conversationKey(session: Pick<Session, 'id' | 'remoteHarness' | 'remoteNativeSessionId' | 'sshConfig'>): string | null {
  if (!session.remoteNativeSessionId) return null;
  const host = session.sshConfig ? `${session.sshConfig.username}@${session.sshConfig.host}:${session.sshConfig.port || 22}` : 'local';
  return `${host}|${session.remoteHarness || ''}|${session.remoteNativeSessionId}`;
}

/**
 * Local discovery mirrors that are NOT a Build-owned chat's own transcript.
 * Discovery lists every Claude Code transcript on disk under its SDK session
 * id, including the transcripts of Build's own chats. Such a mirror is the
 * same conversation as its chat (matched by the chat's SDK session id), not
 * another chat working in the same folder.
 */
export function withoutOwnTranscriptMirrors<T extends { id: string; sdkSessionId?: string; relatedSessionIds?: string[] }>(
  owned: T[],
  discovered: T[],
  sdkSessionMappings: Record<string, string | undefined> = {},
): T[] {
  const own = new Set<string>();
  for (const session of owned) {
    own.add(session.id);
    for (const id of [session.sdkSessionId, sdkSessionMappings[session.id], ...(session.relatedSessionIds || [])]) {
      if (id) own.add(id);
    }
  }
  return discovered.filter((mirror) => !own.has(mirror.id) && !(mirror.sdkSessionId && own.has(mirror.sdkSessionId)));
}

/**
 * One entry per underlying conversation. Remote discovery mirrors (`remote-*`)
 * and Build-owned chats can both point at the same native thread; show the
 * Build-owned one, else the most recently updated.
 */
export function dedupeSessionsByConversation<T extends Pick<Session, 'id' | 'remoteHarness' | 'remoteNativeSessionId' | 'sshConfig' | 'updatedAt'>>(sessions: T[]): T[] {
  const winner = new Map<string, T>();
  const rank = (s: T) => [s.id.startsWith('remote-') ? 0 : 1, new Date(s.updatedAt).getTime() || 0];
  for (const session of sessions) {
    const key = conversationKey(session);
    if (!key) continue;
    const current = winner.get(key);
    if (!current) { winner.set(key, session); continue; }
    const [a1, a2] = rank(session);
    const [b1, b2] = rank(current);
    if (a1 > b1 || (a1 === b1 && a2 > b2)) winner.set(key, session);
  }
  return sessions.filter((session) => {
    const key = conversationKey(session);
    return !key || winner.get(key) === session;
  });
}
