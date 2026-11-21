/**
 * Project Captain — pure helpers shared by main (tools, prompts, snapshots)
 * and the renderer (hiding the captain chat, rendering tagged messages).
 *
 * A Captain is one coordinator chat per Project (Session.role === 'captain').
 * It follows every other chat in the project, spots the stuck ones and helps
 * get them over the line. It never does their coding work unless asked.
 *
 * Kept free of Electron/store imports so scripts/verify-captain.ts can run it
 * with `npx tsx`.
 */
import type { BoardPullRequestResult } from '../types';
import type { AgentBusLogEntry, AgentBusMessageState } from '../types/workspace';
import {
  deriveFactoryColumn,
  describePullRequest,
  FACTORY_COLUMNS,
  isFactorySessionActive,
  prUnavailableLabel,
  relativeTime,
  type FactoryColumnId,
} from './factory-columns';
import { harnessFromModel } from './message-recovery';

/**
 * Strongest Claude model that runs on the bundled Claude Code. Fable 5.2 is
 * stronger but needs Claude Code >= 2.1.290 (Build bundles 2.1.220 as of
 * Nov 2026, which rejects it with an API 400); pick it per project once
 * the SDK is updated.
 */
export const DEFAULT_CAPTAIN_MODEL = 'claude-opus-5-5';

export const CAPTAIN_MCP_SERVER_NAME = 'build-captain';
export const CAPTAIN_TAIL_DEFAULT = 12;
export const CAPTAIN_TAIL_MAX = 60;
export const CAPTAIN_MESSAGE_MAX_CHARS = 8000;
/** Snapshot rows beyond this are summarised as a count, so the prompt stays bounded. */
export const CAPTAIN_SNAPSHOT_MAX_ROWS = 40;

export function isCaptainSession(session: { role?: string } | null | undefined): boolean {
  return session?.role === 'captain';
}

export function captainModelFor(project: { captainModel?: string } | null | undefined): string {
  const model = project?.captainModel?.trim();
  return model || DEFAULT_CAPTAIN_MODEL;
}

/** Clamp a requested transcript tail length to [1, CAPTAIN_TAIL_MAX]. */
export function clampTailLimit(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return CAPTAIN_TAIL_DEFAULT;
  return Math.min(CAPTAIN_TAIL_MAX, Math.max(1, Math.floor(n)));
}

// ─── messages from the Captain ─────────────────────────────────────────────

const CAPTAIN_TAG_RE = /^\*\*Captain \(([^)]*)\):\*\*\s*/;

/**
 * Tag a nudge so it is unmistakable in the receiving chat (both to AJ reading
 * the transcript and to the agent receiving it as a user turn).
 */
export function formatCaptainMessage(projectName: string, text: string): string {
  const safeName = (projectName || 'project').replace(/[()\n]/g, ' ').trim() || 'project';
  return `**Captain (${safeName}):** ${text.trim()}`;
}

export function parseCaptainMessage(content: string | undefined | null): { projectName: string; body: string } | null {
  if (!content) return null;
  const match = CAPTAIN_TAG_RE.exec(content);
  if (!match) return null;
  return { projectName: match[1], body: content.slice(match[0].length) };
}

/** Validate a send_to_session body. Returns an error string, or null when fine. */
export function validateCaptainMessage(text: unknown): string | null {
  if (typeof text !== 'string' || !text.trim()) return 'message must be a non-empty string';
  if (text.length > CAPTAIN_MESSAGE_MAX_CHARS) return `message is longer than ${CAPTAIN_MESSAGE_MAX_CHARS} characters`;
  return null;
}

// ─── session summaries ─────────────────────────────────────────────────────

export interface CaptainSessionInput {
  id: string;
  name: string;
  model?: string;
  branch?: string;
  updatedAt: Date | string | number | undefined;
  role?: string;
  parentSessionId?: string;
  tabHidden?: boolean;
  status?: string;
  isStreaming: boolean;
  pendingPermissionTool?: string | null;
  hasPendingQuestion: boolean;
  pr?: BoardPullRequestResult;
}

export interface CaptainSessionSummary {
  id: string;
  title: string;
  harness: string;
  model: string;
  /** Factory board column id, e.g. 'working', 'blocked', 'ready'. */
  column: FactoryColumnId;
  columnTitle: string;
  state: 'working' | 'needs-you' | 'idle';
  needsYou?: string;
  branch?: string;
  pr?: {
    number: number;
    url: string;
    title: string;
    label: string;
    checks: string;
    reviewDecision?: string;
    mergeable?: string;
  };
  prNote?: string;
  lastActivityAt?: string;
  lastActivityAgo: string;
  status?: string;
}

/** Sessions the Captain should track: everything in the project except itself and closed fork tabs. */
export function captainTrackedSessions<T extends CaptainSessionInput>(sessions: T[]): T[] {
  return sessions.filter((s) => !isCaptainSession(s) && !(s.parentSessionId && s.tabHidden));
}

export function summarizeCaptainSession(input: CaptainSessionInput, now = Date.now()): CaptainSessionSummary {
  const pr = input.pr?.pr ?? null;
  const column = deriveFactoryColumn({
    isStreaming: input.isStreaming,
    activity: undefined,
    hasPendingPermission: !!input.pendingPermissionTool,
    hasPendingQuestion: input.hasPendingQuestion,
    pr,
  });
  const columnTitle = FACTORY_COLUMNS.find((c) => c.id === column)?.title || column;
  const needsYou = input.pendingPermissionTool
    ? `permission: ${input.pendingPermissionTool}`
    : input.hasPendingQuestion
      ? 'question waiting'
      : undefined;
  const updated = input.updatedAt !== undefined ? new Date(input.updatedAt) : null;
  const model = input.model || 'auto';
  return {
    id: input.id,
    title: input.name || 'Untitled chat',
    harness: model === 'auto' ? 'auto' : harnessFromModel(model),
    model,
    column,
    columnTitle,
    state: needsYou ? 'needs-you' : input.isStreaming ? 'working' : 'idle',
    ...(needsYou ? { needsYou } : {}),
    ...(input.pr?.branch || input.branch ? { branch: input.pr?.branch || input.branch } : {}),
    ...(pr ? {
      pr: {
        number: pr.number,
        url: pr.url,
        title: pr.title,
        label: describePullRequest(pr),
        checks: pr.checks,
        ...(pr.reviewDecision ? { reviewDecision: pr.reviewDecision } : {}),
        ...(pr.mergeable ? { mergeable: pr.mergeable } : {}),
      },
    } : {}),
    ...(!pr && input.pr ? { prNote: prUnavailableLabel(input.pr) || undefined } : {}),
    ...(updated && Number.isFinite(updated.getTime()) ? { lastActivityAt: updated.toISOString() } : {}),
    lastActivityAgo: relativeTime(input.updatedAt, now) || 'unknown',
    ...(input.status ? { status: input.status } : {}),
  };
}

/** Active = live now or touched in the last 7 days (same rule as the Factory "Active" filter). */
export function isCaptainSessionActive(input: CaptainSessionInput, now = Date.now()): boolean {
  return isFactorySessionActive({
    isStreaming: input.isStreaming,
    activity: undefined,
    hasPendingPermission: !!input.pendingPermissionTool,
    hasPendingQuestion: input.hasPendingQuestion,
    updatedAt: input.updatedAt,
  }, now);
}

/** Priority for the snapshot: things that need attention first. */
const COLUMN_PRIORITY: Record<FactoryColumnId, number> = {
  'needs-you': 0,
  blocked: 1,
  ready: 2,
  review: 3,
  working: 4,
  idle: 5,
  done: 6,
  closed: 7,
};

export function sortCaptainSummaries(rows: CaptainSessionSummary[]): CaptainSessionSummary[] {
  return [...rows].sort((a, b) => {
    const p = COLUMN_PRIORITY[a.column] - COLUMN_PRIORITY[b.column];
    if (p !== 0) return p;
    return (b.lastActivityAt || '').localeCompare(a.lastActivityAt || '');
  });
}

function summaryLine(row: CaptainSessionSummary): string {
  const parts = [
    `[${row.columnTitle}]`,
    `"${row.title}"`,
    `id=${row.id}`,
    `${row.harness}${row.model && row.model !== row.harness ? `/${row.model}` : ''}`,
    row.branch ? `branch=${row.branch}` : null,
    row.pr ? `PR #${row.pr.number} ${row.pr.label}, checks ${row.pr.checks}${row.pr.reviewDecision ? `, review ${row.pr.reviewDecision}` : ''}` : row.prNote || null,
    row.needsYou ? `NEEDS AJ: ${row.needsYou}` : row.state === 'working' ? 'agent running' : null,
    `last activity ${row.lastActivityAgo} ago`,
  ];
  return `- ${parts.filter(Boolean).join(' · ')}`;
}

/** Plain-text project status, injected into Captain turns on harnesses without the MCP tools. */
export function formatCaptainSnapshot(
  projectName: string,
  rows: CaptainSessionSummary[],
  now = Date.now(),
): string {
  const sorted = sortCaptainSummaries(rows);
  const shown = sorted.slice(0, CAPTAIN_SNAPSHOT_MAX_ROWS);
  const counts = new Map<string, number>();
  for (const row of sorted) counts.set(row.columnTitle, (counts.get(row.columnTitle) || 0) + 1);
  const countLine = Array.from(counts.entries()).map(([k, v]) => `${k}: ${v}`).join(', ') || 'none';
  const lines = [
    `<project_status project="${projectName.replace(/"/g, "'")}" generated="${new Date(now).toISOString()}">`,
    `${sorted.length} active session${sorted.length === 1 ? '' : 's'} (${countLine})`,
    ...shown.map(summaryLine),
    ...(sorted.length > shown.length ? [`- …and ${sorted.length - shown.length} more`] : []),
    '</project_status>',
  ];
  return lines.join('\n');
}

// ─── system prompt ─────────────────────────────────────────────────────────

export interface CaptainPromptInput {
  projectName: string;
  projectPath: string;
  machineName: string;
  /** True when the build-captain MCP tools are attached to this turn. */
  hasTools: boolean;
}

export function buildCaptainSystemPrompt(input: CaptainPromptInput): string {
  const prefix = `mcp__${CAPTAIN_MCP_SERVER_NAME}__`;
  const toolsSection = input.hasTools
    ? `## Your tools (MCP server "${CAPTAIN_MCP_SERVER_NAME}", already loaded; no ToolSearch needed)
- ${prefix}list_sessions: every active chat in this project with harness/model, state, branch, PR and board column. Call it first on every turn; never answer from memory.
- ${prefix}read_session: the last N messages of one chat. Read before you judge or nudge.
- ${prefix}send_to_session: send a message into a chat. It is tagged "Captain (${input.projectName})" so AJ can see it came from you. An idle chat starts a turn; a busy chat gets it queued after its current turn.
- ${prefix}get_pr_status: fresh GitHub PR status for one chat's branch.
All tools are scoped to this project only. Refer to chats by the session ids list_sessions returns.`
    : `## Project status
You do not have tools on this harness. Each of AJ's messages is preceded by a <project_status> block generated by Build right before the turn. Treat it as the current truth and say when something you'd need is not in it.`;

  return `## Role: Project Captain

You are the Captain of the project "${input.projectName}" (${input.projectPath} on ${input.machineName}). You coordinate; you do not build. Many agent chats work in this project in parallel, each on its own task. Your job is to follow all of them and help get each one over the line: merged, or clearly parked.

### What to do
- Track every chat: what it's doing, whether it's running, waiting on AJ, idle, or has a PR.
- Spot trouble early: chats that are stuck or idle with unfinished work, waiting on a permission or question, PRs with failing CI, requested changes or merge conflicts, PRs that are green but unmerged, duplicated or conflicting work across chats.
- Nudge: when a chat can move forward on its own (fix CI, address review comments, rebase, open the PR, finish the last step), send it one short, specific instruction. Don't nudge a chat that is currently running unless it's urgent, and never send the same nudge twice in a row.
- Report to AJ: lead with what needs him (decisions, approvals, merges), then blocked work, then progress. Be brief. Name chats by title.

### Boundaries
- Never do a chat's coding work yourself (no editing project files, no commits, no pushes) unless AJ explicitly asks you to.
- Never merge, close or delete anything without AJ's say-so.
- Only message chats in this project. Don't invent status: if you didn't read it, say so.

${toolsSection}`;
}

// ─── message log ───────────────────────────────────────────────────────────

export const CAPTAIN_LOG_CAP = 500;

/** Insert or update (by id) a log entry, keeping the newest `cap` entries in time order. */
export function upsertCaptainLog(log: AgentBusLogEntry[], entry: AgentBusLogEntry, cap = CAPTAIN_LOG_CAP): AgentBusLogEntry[] {
  const index = log.findIndex((e) => e.id === entry.id);
  const next = index >= 0 ? log.map((e, i) => (i === index ? { ...e, ...entry } : e)) : [...log, entry];
  next.sort((a, b) => a.createdAt - b.createdAt);
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/** Messages involving each session (sent to it or by it), oldest first. */
export function captainThreadsBySession(log: AgentBusLogEntry[]): Map<string, AgentBusLogEntry[]> {
  const threads = new Map<string, AgentBusLogEntry[]>();
  const add = (sessionId: string, entry: AgentBusLogEntry) => {
    const list = threads.get(sessionId) || [];
    if (!list.includes(entry)) list.push(entry);
    threads.set(sessionId, list);
  };
  for (const entry of log) {
    add(entry.toSessionId, entry);
    add(entry.fromSessionId, entry);
  }
  for (const list of threads.values()) list.sort((a, b) => a.createdAt - b.createdAt);
  return threads;
}

/**
 * A queued message is delivered once a turn starts whose prompt contains it
 * (queue drains may merge several prompts into one turn).
 */
export function queuedEntriesDeliveredBy(log: AgentBusLogEntry[], toSessionId: string, turnPrompt: string): AgentBusLogEntry[] {
  if (!turnPrompt) return [];
  return log.filter((e) => e.toSessionId === toSessionId && e.state === 'queued' && turnPrompt.includes(e.text.trim()));
}

export function captainStateLabel(state: AgentBusMessageState): string {
  return state === 'queued' ? 'Queued' : state === 'delivered' ? 'Delivered' : 'Failed';
}
