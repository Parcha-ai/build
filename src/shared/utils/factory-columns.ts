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
import type { BoardPullRequest, BoardPullRequestResult } from '../types';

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
