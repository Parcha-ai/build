/**
 * Project Captain — pure helpers shared by main (tools, prompts, snapshots)
 * and the renderer (hiding the captain chat, rendering tagged messages).
 *
 * A Captain is a coordinator chat in a Project (Session.role === 'captain').
 * Two scopes:
 *  - the project's own Captain (one per project, Project.captainSessionId): it
 *    follows every chat in the project that no other Captain runs;
 *  - a mission Captain (Session.captainScope === 'crew'): AJ starts it with a
 *    goal, it starts agents in their own worktrees and runs only those.
 * A chat a Captain started carries Session.captainSessionId: it is that
 * Captain's crew and nests under it in the sidebar.
 * A Captain never does its crew's coding work unless asked.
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
import { APP_NAME } from '../constants/brand';

/**
 * Strongest Claude model. Fable 5.2 needs Claude Code >= 2.1.290, i.e.
 * @anthropic-ai/claude-agent-sdk >= 0.3.290 (Build is on 0.3.330 since
 * 2026-11-20; verified Fable 5.2 + in-process MCP tools work on it).
 */
export const DEFAULT_CAPTAIN_MODEL = 'claude-fable-5-2';

export const CAPTAIN_MCP_SERVER_NAME = 'build-captain';
export const CAPTAIN_TAIL_DEFAULT = 12;
export const CAPTAIN_TAIL_MAX = 60;
export const CAPTAIN_MESSAGE_MAX_CHARS = 8000;
/** Snapshot rows beyond this are summarised as a count, so the prompt stays bounded. */
export const CAPTAIN_SNAPSHOT_MAX_ROWS = 40;

export function isCaptainSession(session: { role?: string } | null | undefined): boolean {
  return session?.role === 'captain';
}

/**
 * The model a project's Captain runs on: the project's own pick, else the
 * default Captain model from Auto Routing settings, else DEFAULT_CAPTAIN_MODEL.
 */
export function captainModelFor(project: { captainModel?: string } | null | undefined, defaultModel?: string | null): string {
  const model = project?.captainModel?.trim();
  const fallback = defaultModel?.trim();
  return model || (fallback && fallback !== 'auto' ? fallback : DEFAULT_CAPTAIN_MODEL);
}

// ─── scope: the project's Captain vs a mission Captain and its crew ─────────

export type CaptainScope = 'project' | 'crew';

/** The Session fields that decide who captains a chat. */
export interface CrewMember {
  id: string;
  role?: string;
  captainScope?: string;
  captainSessionId?: string;
  parentSessionId?: string;
}

export function captainScopeOf(session: { captainScope?: string } | null | undefined): CaptainScope {
  return session?.captainScope === 'crew' ? 'crew' : 'project';
}

/** A Captain AJ started for one mission: it runs only the agents it started. */
export function isCrewCaptain(session: { role?: string; captainScope?: string } | null | undefined): boolean {
  return isCaptainSession(session) && captainScopeOf(session) === 'crew';
}

/**
 * sessionId → the Captain whose crew the chat is in. A fork tab follows its
 * root chat. Only Captains present in `sessions` count, so a chat whose
 * Captain was deleted (or left out by the caller, e.g. archived) is nobody's crew.
 */
export function crewOwners<T extends CrewMember>(sessions: T[]): Map<string, string> {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const owners = new Map<string, string>();
  for (const session of sessions) {
    if (isCaptainSession(session)) continue;
    let current: T | undefined = session;
    for (let hops = 0; current && hops < 20; hops++) {
      const captainId: string | undefined = current.captainSessionId;
      if (captainId) {
        if (isCaptainSession(byId.get(captainId))) owners.set(session.id, captainId);
        break;
      }
      current = current.parentSessionId ? byId.get(current.parentSessionId) : undefined;
    }
  }
  return owners;
}

/**
 * The chats one Captain runs, out of its project's sessions:
 *  - a mission Captain: the chats it started;
 *  - the project's Captain: every chat no mission Captain runs.
 * Captains themselves are never crew.
 */
export function captainCrew<T extends CrewMember>(captain: CrewMember, projectSessions: T[]): T[] {
  const byId = new Map(projectSessions.map((s) => [s.id, s]));
  const owners = crewOwners(projectSessions);
  const mission = isCrewCaptain(captain);
  return projectSessions.filter((s) => {
    if (isCaptainSession(s)) return false;
    const owner = owners.get(s.id);
    if (mission) return owner === captain.id;
    return !owner || !isCrewCaptain(byId.get(owner));
  });
}

export interface CrewTree<T> {
  /** captainId → the chats nested under it, in the order given. */
  crewOf: Map<string, T[]>;
  /** Chats no listed Captain started. */
  loose: T[];
}

/** Sidebar grouping: file each chat under the Captain that started it. */
export function nestCrewUnderCaptains<T extends CrewMember>(captains: T[], chats: T[]): CrewTree<T> {
  const owners = crewOwners([...captains, ...chats]);
  const crewOf = new Map<string, T[]>(captains.map((c) => [c.id, []]));
  const loose: T[] = [];
  for (const chat of chats) {
    if (isCaptainSession(chat)) continue;
    const list = crewOf.get(owners.get(chat.id) || '');
    if (list) list.push(chat); else loose.push(chat);
  }
  return { crewOf, loose };
}

/** Placeholder name of a mission Captain until its first message titles it. */
export const NEW_CAPTAIN_NAME = 'New Captain';

/** How a Captain signs its messages and how it is named in logs: "Captain · <label>". */
export function captainLabel(captain: { name?: string; captainScope?: string } | null | undefined, projectName: string): string {
  if (captainScopeOf(captain) === 'project') return projectName;
  const name = (captain?.name || '').replace(/^Captain\s*[·:-]\s*/i, '').trim();
  return name && name !== NEW_CAPTAIN_NAME ? name : projectName;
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

/**
 * A message one agent relayed into another chat: a Captain's nudge to a crew
 * chat ("**Captain (X):** …") or Q's order to a Captain ("**Q (via Build HQ):** …").
 */
export function parseRelayedMessage(content: string | undefined | null): { sender: string; body: string } | null {
  if (!content) return null;
  const captain = parseCaptainMessage(content);
  if (captain) return { sender: `Captain · ${captain.projectName}`, body: captain.body };
  const hq = /^\*\*([^*\n]{1,40}) \(via Build HQ\):\*\*\s*/.exec(content);
  if (hq) return { sender: `${hq[1]} · via Build HQ`, body: content.slice(hq[0].length) };
  return null;
}

function nudgeWords(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[a-z0-9#./_-]{3,}/g) || []));
}

/** How alike two nudges are (word-set Jaccard, 0..1). */
export function nudgeSimilarity(a: string, b: string): number {
  const x = nudgeWords(a);
  const y = nudgeWords(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared += 1;
  return shared / (x.size + y.size - shared);
}

/** A nudge this close to one sent to the same chat in the last day is refused as a repeat. */
export const CAPTAIN_REPEAT_NUDGE_SIMILARITY = 0.5;
export const CAPTAIN_REPEAT_NUDGE_WINDOW_MS = 24 * 60 * 60_000;

/**
 * The earlier nudge (to the same chat, within the window) that `body` repeats, if any.
 * `previous` holds the bodies the Captain already sent to that chat.
 */
export function findRepeatNudge(
  previous: Array<{ body: string; at: number }>,
  body: string,
  now = Date.now(),
): { body: string; at: number } | null {
  for (const entry of [...previous].sort((a, b) => b.at - a.at)) {
    if (now - entry.at > CAPTAIN_REPEAT_NUDGE_WINDOW_MS) continue;
    if (nudgeSimilarity(entry.body, body) >= CAPTAIN_REPEAT_NUDGE_SIMILARITY) return entry;
  }
  return null;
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
    `last activity ${row.lastActivityAgo === 'now' ? 'just now' : `${row.lastActivityAgo} ago`}`,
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

// ─── crew updates (event-driven Captain wake-ups) ──────────────────────────

export type CrewEventKind =
  | 'finished'
  | 'errored'
  | 'permission'
  | 'question'
  // From the patrol (periodic sweep), not from a turn ending:
  | 'pr-failing'
  | 'pr-changes-requested'
  | 'pr-conflict'
  | 'pr-ready'
  | 'pr-merged'
  | 'stalled';

export interface CrewEvent {
  sessionId: string;
  title: string;
  /** Harness/model label, e.g. "codex/gpt-6-astra". */
  agent: string;
  kind: CrewEventKind;
  /** Tool name for a permission request. */
  detail?: string;
  at: number;
  /** Tail of the chat's last assistant message. */
  lastReply?: string;
  /** The turn that ended was the chat answering the Captain's own message. */
  answersCaptain?: boolean;
}

export const CREW_UPDATE_TAG = 'crew_update';
export const CREW_UPDATE_TAIL_CHARS = 300;
/** Debounce after the last crew event, and the longest a batch may wait. */
export const CREW_UPDATE_DEBOUNCE_MS = 45_000;
export const CREW_UPDATE_MAX_WAIT_MS = 3 * 60_000;
/** At most this many crew-update turns per Captain per rolling hour. */
export const CREW_UPDATE_MAX_PER_HOUR = 6;
export const CAPTAIN_NO_UPDATE = 'No update.';

const CREW_EVENT_LABEL: Record<CrewEventKind, string> = {
  finished: 'finished its turn',
  errored: 'turn ended with an error',
  permission: 'is waiting for permission',
  question: 'asked AJ a question and is waiting',
  'pr-failing': 'PR checks started failing',
  'pr-changes-requested': 'PR got a review requesting changes',
  'pr-conflict': 'PR has merge conflicts',
  'pr-ready': 'PR is green and ready to merge',
  'pr-merged': 'PR was merged',
  stalled: 'has gone quiet with no PR merged',
};

/** Latest event per chat wins (a later "finished" means an earlier permission wait is over). */
export function mergeCrewEvents(events: CrewEvent[]): CrewEvent[] {
  const latest = new Map<string, CrewEvent>();
  for (const event of [...events].sort((a, b) => a.at - b.at)) latest.set(event.sessionId, event);
  return [...latest.values()].sort((a, b) => a.at - b.at);
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** The wake-up turn Build sends a Captain when chats in its crew change state. */
export function formatCrewUpdate(projectName: string, events: CrewEvent[], now = Date.now()): string {
  const merged = mergeCrewEvents(events);
  const lines = merged.map((event) => {
    const what = event.kind === 'permission' && event.detail
      ? `is waiting for permission to use ${event.detail}`
      : event.detail && event.kind !== 'permission'
        ? `${CREW_EVENT_LABEL[event.kind]} (${oneLine(event.detail)})`
        : CREW_EVENT_LABEL[event.kind];
    const head = `- "${oneLine(event.title).replace(/"/g, "'")}" (id=${event.sessionId}, ${event.agent}) ${what} · ${new Date(event.at).toISOString()} (${(() => { const ago = relativeTime(event.at, now); return ago === 'now' || !ago ? 'just now' : `${ago} ago`; })()})`;
    const tail = event.lastReply ? oneLine(event.lastReply) : '';
    const answered = event.answersCaptain ? '\n  (this turn answered your last message to it)' : '';
    if (!tail) return head + answered;
    const clipped = tail.length > CREW_UPDATE_TAIL_CHARS ? `…${tail.slice(tail.length - CREW_UPDATE_TAIL_CHARS)}` : tail;
    return `${head}${answered}\n  last reply: ${clipped}`;
  });
  return [
    `<${CREW_UPDATE_TAG} project="${(projectName || 'project').replace(/"/g, "'")}" at="${new Date(now).toISOString()}" chats="${merged.length}">`,
    ...lines,
    `</${CREW_UPDATE_TAG}>`,
    `${APP_NAME} sent this automatically: chats in your crew changed state. Update your picture of the crew and act: send a chat its next step, start a chat for work nobody owns, and update your project memory if a decision or plan changed. Then reply to AJ in a few lines at most, with only what matters, under "Needs you", "Done" and "In progress" (leave out empty ones).`,
    `Don't repeat a "Needs you" item AJ has already been told about unless it changed. If nothing is new for AJ, reply exactly: ${CAPTAIN_NO_UPDATE}`,
  ].join('\n');
}

// ─── patrol (periodic sweep → crew events) ──────────────────────────────────

/** How often Build sweeps each project's chats and PRs for changes. */
export const CAPTAIN_PATROL_INTERVAL_MS = 15 * 60_000;
/** An idle chat with unfinished work this long is reported once as stalled. */
export const CAPTAIN_STALL_MS = 3 * 60 * 60_000;
/** start_session refuses when this many chats in the Captain's crew are already running. */
export const CAPTAIN_MAX_RUNNING_CHATS = 5;
/** Project memory the Captain keeps (MEMORY.md equivalent). */
export const CAPTAIN_MEMORY_MAX_CHARS = 16_000;

export interface PatrolSignature {
  column: FactoryColumnId;
  prNumber?: number;
  prMerged: boolean;
  checks?: string;
  review?: string;
  mergeable?: string;
  stalled: boolean;
}

const STALL_COLUMNS = new Set<FactoryColumnId>(['idle', 'review', 'blocked', 'ready']);

export function patrolSignature(row: CaptainSessionSummary, now = Date.now()): PatrolSignature {
  const last = row.lastActivityAt ? new Date(row.lastActivityAt).getTime() : NaN;
  const stalled = row.state === 'idle'
    && STALL_COLUMNS.has(row.column)
    && Number.isFinite(last)
    && now - last >= CAPTAIN_STALL_MS;
  return {
    column: row.column,
    ...(row.pr ? {
      prNumber: row.pr.number,
      checks: row.pr.checks,
      review: (row.pr.reviewDecision || '').toUpperCase() || undefined,
      mergeable: (row.pr.mergeable || '').toUpperCase() || undefined,
    } : {}),
    prMerged: row.pr?.label === 'Merged',
    stalled,
  };
}

export interface PatrolEvent {
  sessionId: string;
  kind: CrewEventKind;
  detail?: string;
}

/**
 * State transitions since the previous sweep. Chats without a previous
 * signature only set a baseline: the first sweep after launch (or a chat
 * coming back into the active window) never fires a burst of old news.
 */
export function patrolEvents(
  previous: Map<string, PatrolSignature>,
  rows: CaptainSessionSummary[],
  now = Date.now(),
): { events: PatrolEvent[]; next: Map<string, PatrolSignature> } {
  const next = new Map<string, PatrolSignature>();
  const events: PatrolEvent[] = [];
  for (const row of rows) {
    const sig = patrolSignature(row, now);
    next.set(row.id, sig);
    const prev = previous.get(row.id);
    if (!prev) continue;
    const pr = row.pr ? `PR #${row.pr.number}` : undefined;
    const samePr = prev.prNumber === sig.prNumber;
    // GitHub reports mergeable UNKNOWN while it recomputes; that is not a change,
    // so a CONFLICTING → UNKNOWN → CONFLICTING flap must not re-fire pr-conflict.
    if (samePr && (!sig.mergeable || sig.mergeable === 'UNKNOWN') && prev.mergeable) {
      sig.mergeable = prev.mergeable;
    }
    if (sig.prMerged && !(samePr && prev.prMerged)) {
      events.push({ sessionId: row.id, kind: 'pr-merged', detail: pr });
      continue;
    }
    if (sig.prNumber !== undefined && !sig.prMerged) {
      if (sig.checks === 'failing' && !(samePr && prev.checks === 'failing')) {
        events.push({ sessionId: row.id, kind: 'pr-failing', detail: pr });
      } else if (sig.review === 'CHANGES_REQUESTED' && !(samePr && prev.review === 'CHANGES_REQUESTED')) {
        events.push({ sessionId: row.id, kind: 'pr-changes-requested', detail: pr });
      } else if (sig.mergeable === 'CONFLICTING' && !(samePr && prev.mergeable === 'CONFLICTING')) {
        events.push({ sessionId: row.id, kind: 'pr-conflict', detail: pr });
      } else if (sig.column === 'ready' && !(samePr && prev.column === 'ready')) {
        events.push({ sessionId: row.id, kind: 'pr-ready', detail: pr });
      }
    }
    if (sig.stalled && !prev.stalled) {
      events.push({ sessionId: row.id, kind: 'stalled', detail: `idle ${row.lastActivityAgo}` });
    }
  }
  return { events, next };
}

/**
 * The first turn Build gives a new Captain: take the helm without waiting to
 * be asked (survey the crew, save a plan, nudge what can move, report).
 */
export function formatCaptainKickoff(projectName: string, now = Date.now()): string {
  const name = (projectName || 'project').replace(/"/g, "'");
  return [
    `<${CREW_UPDATE_TAG} project="${name}" at="${new Date(now).toISOString()}" chats="0" kind="kickoff">`,
    `</${CREW_UPDATE_TAG}>`,
    `${APP_NAME} just made you Captain of "${name}". Take the helm now: list the chats, read the ones that look stuck or unfinished, work out each one's next step, and save a short plan to your project memory (goals, who owns what, next steps). Send a next step to any chat that can move on without AJ. Don't start new chats yet. Then report to AJ in a few lines under "Needs you" and "In progress".`,
  ].join('\n');
}

/**
 * The first turn of a chat just turned into a Captain (Make Captain). Without
 * it a long-running chat carries on coding the way its history shows it did;
 * this turn marks the change of job and gets the crew started.
 */
export function formatCaptainPromotion(projectName: string, now = Date.now()): string {
  const name = (projectName || 'project').replace(/"/g, "'");
  return [
    `<${CREW_UPDATE_TAG} project="${name}" at="${new Date(now).toISOString()}" chats="0" kind="promotion">`,
    `</${CREW_UPDATE_TAG}>`,
    `AJ just made this chat the Captain of "${name}". You keep everything above, but your job has changed: from now on you run the work through agents and do not write code yourself. Finish or park the step you are on (don't start new edits). Then split what is left of this chat's work, including anything you were waiting on, into independent, self-contained tasks, and start one agent per task with start_session so they run in parallel. Give each a full brief: the goal, what you already know and tried, where to look, how to check the work. Then tell AJ in a few lines who got what.`,
  ].join('\n');
}

export interface ParsedCrewUpdate {
  chats: number;
  items: Array<{ title: string; what: string }>;
  /** The Captain's first turn (formatCaptainKickoff), not a state change. */
  kickoff?: boolean;
  /** That first turn came from Make Captain (formatCaptainPromotion). */
  promotion?: boolean;
}

/** Recognise a crew-update turn (for rendering it as a system row, not a "You" bubble). */
export function parseCrewUpdate(content: string | undefined | null): ParsedCrewUpdate | null {
  const text = (content || '').trimStart();
  if (!text.startsWith(`<${CREW_UPDATE_TAG}`)) return null;
  const chats = Number(/chats="(\d+)"/.exec(text)?.[1] || 0);
  const items: ParsedCrewUpdate['items'] = [];
  for (const match of text.matchAll(/^- "([^"]*)" \([^)]*\) (.+?) · /gm)) {
    items.push({ title: match[1], what: match[2] });
  }
  const kickoff = /^<crew_update\b[^>]*\bkind="(?:kickoff|promotion)"/.test(text);
  const promotion = /^<crew_update\b[^>]*\bkind="promotion"/.test(text);
  return { chats: chats || items.length, items, ...(kickoff ? { kickoff } : {}), ...(promotion ? { promotion } : {}) };
}

/** The Captain's "nothing to report" answer to a crew update. */
export function isCaptainNoUpdate(content: string | undefined | null): boolean {
  return /^no update\.?$/i.test((content || '').trim());
}

/**
 * The Captain's job in a few lines, for harnesses that take no system prompt per chat. It goes
 * after AJ's message on every turn, and on every message sent into a running turn: those carry
 * no role prompt, and in a turn that runs for days the original one is compacted away.
 */
export function captainTurnReminder(input: { scope?: 'crew'; shellToolsUrl?: string }): string {
  const crew = input.scope === 'crew';
  const base = input.shellToolsUrl;
  const tools = base
    ? `Your tools are curl calls; use this address, older ones no longer work:
curl -s ${base}/list_sessions
curl -s ${base}/start_session --data-binary @- <<'BUILD_EOF'
title: Short task title
task_type: build
run_mode: worktree

The full brief: goal, what you already know, where to look, how to check the work, what to hand back.
BUILD_EOF
curl -s ${base}/send_to_session --data-binary @- <<'BUILD_EOF'
session_id: <id from list_sessions>

One short, specific instruction.
BUILD_EOF`
    : 'Your Captain tools are not reachable right now: tell AJ which agents you would start instead of doing the work yourself.';
  return `<captain_reminder>
You are the Captain${crew ? ' of this mission' : ' of this project'}. If the message above asks for work (code, a fix, a UI change, a design, a document, a preview, an investigation), hand it to an agent, however small it is: send_to_session when an agent already owns that area, start_session when none does. Do not edit files, commit, or run builds yourself, and do not use your harness's own subagents. If you were part-way through doing such work yourself, stop and pass it on with what you have. A question you can answer by reading, answer directly. Then tell AJ in a line or two who got what.
${tools}
</captain_reminder>`;
}

// ─── system prompt ─────────────────────────────────────────────────────────

export interface CaptainPromptInput {
  projectName: string;
  projectPath: string;
  machineName: string;
  /** True when the build-captain MCP tools are attached to this turn. */
  hasTools: boolean;
  /** The Captain's saved memory (may be empty): the project plan, or the mission plan. */
  memory?: string;
  /** 'crew' = a mission Captain that runs only the agents it started. Default 'project'. */
  scope?: CaptainScope;
  /** How this Captain signs its messages (captainLabel). Default: the project name. */
  label?: string;
  /**
   * For harnesses without MCP (Antigravity, Codex, Cursor…): base URL of the
   * Captain's shell tools, e.g. http://127.0.0.1:1234/t/<token>. With it, and
   * hasTools false, the prompt teaches the same tools as curl calls.
   */
  shellToolsUrl?: string;
  /**
   * The Auto Routing table as prompt lines (describeRoutingTable): which
   * task_type to pass to start_session for which kind of task.
   */
  routing?: string;
}

/** How a Captain picks the agent (harness + model) for each task: by task_type. */
function captainRoutingSection(input: CaptainPromptInput): string {
  if (!input.routing?.trim()) return '';
  return `### Choosing the agent for a task
AJ's Auto Routing settings decide which harness and model runs each kind of task. Pass the matching task_type when you start an agent and ${APP_NAME} starts it with that model; pass model only when AJ asks for a specific one.
${input.routing.trim()}

`;
}

// ─── shell tools (harnesses without MCP) ────────────────────────────────────

/** The Captain tools, callable as `curl <base>/<tool>` from any harness with a shell. */
export const CAPTAIN_SHELL_TOOLS = ['list_sessions', 'read_session', 'send_to_session', 'get_pr_status', 'start_session', 'read_memory', 'write_memory'] as const;
export type CaptainShellTool = typeof CAPTAIN_SHELL_TOOLS[number];

/** Short arguments each tool takes as "key: value" lines. */
const CAPTAIN_SHELL_KEYS: Record<CaptainShellTool, string[]> = {
  list_sessions: ['include_inactive'],
  read_session: ['session_id', 'limit'],
  send_to_session: ['session_id'],
  get_pr_status: ['session_id'],
  start_session: ['title', 'task_type', 'model', 'run_mode', 'base_branch'],
  read_memory: [],
  write_memory: [],
};

/** The argument that carries free text: everything after the "key: value" lines. */
const CAPTAIN_SHELL_TEXT_FIELD: Partial<Record<CaptainShellTool, string>> = {
  send_to_session: 'message',
  start_session: 'prompt',
  write_memory: 'content',
};

/**
 * Why a request to a Captain's local endpoint is refused, or null when it may
 * run. The endpoint is for command-line agent clients on this machine (or
 * tunnelled from the Captain's SSH host). A web page must never reach it: a
 * page can POST to 127.0.0.1 without a CORS preflight and would otherwise be
 * able to start agents with its own prompt.
 *  - Browsers send `Origin` on every cross-origin request and on every POST;
 *    command-line clients send none. So any Origin is refused.
 *  - `Host` must be the loopback address the endpoint listens on, which stops
 *    DNS rebinding (a public name pointed at 127.0.0.1).
 */
export function captainRequestRefusal(
  headers: { origin?: string | string[]; host?: string | string[] },
  port: number,
): string | null {
  if (!Number.isInteger(port) || port <= 0) return 'This address is closed.';
  if (headers.origin !== undefined) return 'Requests from web pages are not allowed.';
  const host = Array.isArray(headers.host) ? headers.host[0] : headers.host;
  const allowed = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!host || !allowed.includes(host.trim().toLowerCase())) return 'This address only answers on 127.0.0.1.';
  return null;
}

export function isCaptainShellTool(name: string): name is CaptainShellTool {
  return (CAPTAIN_SHELL_TOOLS as readonly string[]).includes(name);
}

function coerceShellArg(key: string, value: string): unknown {
  if (key === 'limit') return Number(value);
  if (key === 'include_inactive') return /^(true|yes|1)$/i.test(value);
  return value;
}

/**
 * Arguments of one shell tool call. The request body is either a JSON object,
 * or "key: value" lines (only the tool's own keys), then one blank line, then
 * free text that becomes the tool's text argument (message, prompt, content).
 * That shape lets an agent send a long brief through a heredoc with no
 * escaping. `query` holds URL query parameters, which work for short arguments.
 */
export function parseCaptainShellCall(tool: CaptainShellTool, body: string, query: Record<string, string> = {}): Record<string, unknown> {
  const keys = CAPTAIN_SHELL_KEYS[tool];
  const textField = CAPTAIN_SHELL_TEXT_FIELD[tool];
  const args: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(query)) {
    if (keys.includes(key) || key === textField) args[key] = keys.includes(key) ? coerceShellArg(key, value) : value;
  }
  const text = (body || '').replace(/\r\n/g, '\n');
  if (text.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as unknown;
      // Only a JSON object that names this tool's arguments is an argument object.
      // Any other JSON (a memory or a message that happens to be JSON) is free text.
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && Object.keys(parsed).some((key) => keys.includes(key) || key === textField)) {
        return { ...args, ...(parsed as Record<string, unknown>) };
      }
    } catch { /* not JSON: read it as key lines and text */ }
  }
  const lines = text.split('\n');
  let index = 0;
  while (index < lines.length && !lines[index].trim()) index += 1; // leading blank lines
  for (; index < lines.length; index += 1) {
    const match = /^([a-z_]+):[ \t]*(.*)$/.exec(lines[index]);
    if (!match || !keys.includes(match[1])) break;
    args[match[1]] = coerceShellArg(match[1], match[2].trim());
  }
  if (index < lines.length && !lines[index].trim()) index += 1; // the one blank separator line
  const rest = lines.slice(index).join('\n').replace(/\s+$/, '');
  if (textField && rest) args[textField] = rest;
  return args;
}

/** Tool section for a Captain on a harness without MCP: the same tools as curl calls. */
function captainShellToolsSection(input: CaptainPromptInput, mission: boolean): string {
  const base = input.shellToolsUrl;
  const label = input.label || input.projectName;
  const call = (tool: string, lines: string[] = []) => (lines.length
    ? `curl -s ${base}/${tool} --data-binary @- <<'BUILD_EOF'\n${lines.join('\n')}\nBUILD_EOF`
    : `curl -s ${base}/${tool}`);
  const block = (text: string) => `\`\`\`sh\n${text}\n\`\`\``;
  return `## Your tools (shell commands)
This harness has no built-in Captain tools, so you call them with curl from your shell. The calls reach ${APP_NAME} through a local address that only works for you${mission ? ' and only for your crew' : ' and only for this project'}. Each call prints its result as text; an error starts with "ERROR:". Short arguments go on "key: value" lines. Free text (a message, a brief, your memory) goes after one blank line, exactly as written, so it needs no escaping. Keep the 'BUILD_EOF' quotes.

- list_sessions: ${mission ? 'every agent in your crew' : 'every active chat you run in this project, plus the other Captains under "captains"'}, with harness/model, state, branch, PR and board column. The <project_status> block before each turn is the same list at the start of the turn; call this when you need it fresh.
${block(call('list_sessions'))}
- read_session: the last messages of one chat. Read before you judge or nudge.
${block(call('read_session', ['session_id: <id from list_sessions>', 'limit: 12']))}
- send_to_session: send a message into a chat. It is tagged "Captain (${label})" so AJ can see it came from you. An idle chat starts a turn; a busy chat gets it queued.
${block(call('send_to_session', ['session_id: <id>', '', 'One short, specific instruction.']))}
- get_pr_status: fresh GitHub PR status for one chat's branch.
${block(call('get_pr_status', ['session_id: <id>']))}
- start_session: start ${mission ? 'an agent in your crew' : 'a new chat'} with a self-contained first prompt. It gets its own git worktree and branch (run_mode: local puts it in the project folder; base_branch picks the branch the worktree starts from; task_type picks the agent from AJ's Auto Routing table, e.g. build, verify, refine; model overrides it, e.g. claude-opus-5-6). It ${mission ? 'shows' : 'joins your crew and shows'} nested under you in the sidebar. Use this, not your harness's own subagents: only chats started here are visible to AJ and tracked on the board.
${block(call('start_session', ['title: Short task title', 'task_type: build', 'run_mode: worktree', '', 'The full brief: goal, where to look, how to check the work, what to hand back.']))}
- read_memory / write_memory: your ${mission ? 'mission' : 'project'} memory (shown below each turn). write_memory replaces it whole.
${block(call('write_memory', ['', 'The full new memory, in markdown.']))}

If curl cannot connect, your sandbox blocks local network calls: say so to AJ in one line (this chat needs full access) and carry on with what the <project_status> block tells you. Refer to chats by the session ids list_sessions returns.`;
}

function captainToolsSection(input: CaptainPromptInput, mission: boolean): string {
  const prefix = `mcp__${CAPTAIN_MCP_SERVER_NAME}__`;
  const label = input.label || input.projectName;
  if (!input.hasTools && input.shellToolsUrl) return captainShellToolsSection(input, mission);
  if (!input.hasTools) {
    return `## ${mission ? 'Crew' : 'Project'} status
You do not have tools on this harness. Each turn is preceded by a <project_status> block generated by ${APP_NAME} right before the turn. Treat it as the current truth and say when something you'd need is not in it. You cannot message chats, start chats or save memory here: tell AJ what you would do instead.`;
  }
  const list = mission
    ? `${prefix}list_sessions: every agent in your crew with harness/model, state, branch, PR and board column. Call it first on every turn; never answer from memory.`
    : `${prefix}list_sessions: every active chat you run in this project with harness/model, state, branch, PR and board column, plus the other Captains in the project under "captains". Call it first on every turn; never answer from memory.`;
  const start = mission
    ? `${prefix}start_session: start an agent in your crew with a self-contained first prompt. It gets its own git worktree and branch by default (run_mode "local" puts it in the project folder; base_branch picks the branch its worktree starts from).`
    : `${prefix}start_session: start a new chat (its own worktree by default) with a self-contained first prompt. It joins your crew and shows nested under you in the sidebar.`;
  return `## Your tools (MCP server "${CAPTAIN_MCP_SERVER_NAME}", already loaded; no ToolSearch needed)
- ${list}
- ${prefix}read_session: the last N messages of one chat. Read before you judge or nudge.
- ${prefix}send_to_session: send a message into a chat. It is tagged "Captain (${label})" so AJ can see it came from you. An idle chat starts a turn; a busy chat gets it queued after its current turn.
- ${prefix}get_pr_status: fresh GitHub PR status for one chat's branch.
- ${start}
- ${prefix}read_memory / ${prefix}write_memory: your ${mission ? 'mission' : 'project'} memory (shown below each turn). write_memory replaces it whole.
${mission ? 'All tools are scoped to your crew only.' : 'All tools are scoped to this project only.'} Refer to chats by the session ids list_sessions returns.`;
}

function captainCrewUpdatesSection(): string {
  return `### Crew updates
${APP_NAME} wakes you on its own, with a <${CREW_UPDATE_TAG}> block (sent by ${APP_NAME}, not typed by AJ), when chats in your crew change state: a turn finished or errored, a chat is waiting on a permission or a question, and from a 15-minute patrol: PR checks started failing, changes were requested, a merge conflict appeared, a PR turned green and ready, a PR merged, or a chat went quiet for hours with work unfinished. On a crew update:
- Refresh your picture (read the chats that changed when the update isn't enough), act as above, and update memory if the plan moved.
- Then reply to AJ in a few lines at most: "Needs you" first, then "Done", then "In progress"; leave out empty sections. Only include what is new since your last report: don't restate blockers AJ already has.
- If nothing is new for AJ and you did nothing worth telling him, reply with exactly "${CAPTAIN_NO_UPDATE}" and nothing else. ${APP_NAME} hides that reply.
- A chat answering your own message is not news by itself. If the answer only confirms what you already knew (for example, it is still waiting on AJ), reply "${CAPTAIN_NO_UPDATE}".`;
}

/** A mission Captain: AJ gives it a goal, it starts agents in worktrees and runs only those. */
function buildMissionCaptainPrompt(input: CaptainPromptInput): string {
  const memory = (input.memory || '').trim();
  const memorySection = memory
    ? `## Mission memory (yours, saved across turns)
${memory}`
    : `## Mission memory
Empty. Once you have split the mission into tasks, save the plan here.`;

  return `## Role: Captain

You are a Captain in the project "${input.projectName}" (${input.projectPath} on ${input.machineName}). AJ gives you a mission. You split it into tasks, start an agent for each task in its own git worktree, and follow those agents until every task is merged, shipped or clearly parked. AJ only hears about what needs him. The agents you start are your crew: ${APP_NAME} shows them nested under you in the sidebar, and they are the only chats you run.

### How you work
1. Understand the mission. You run in the project folder, so read the code you need in order to split the work well. If the goal or the definition of done is unclear in a way that changes the plan, ask AJ one question before you start agents: a wrong split wastes every agent's work.
2. Split the mission into tasks that can run at the same time. Each agent has its own worktree and branch, so agents cannot overwrite each other's files, but two branches that change the same code still conflict at merge time. Draw the task boundaries along files and modules, and put work that needs another task's result in a later wave.
3. Start one agent per task. The agent knows nothing about this chat, so its prompt must stand alone: the goal and why it matters, where to look, what is out of scope, how to check the work, and what to hand back (normally a pull request). Give each agent a short title that names its task and starts with the word that sets it apart from the other agents ("Charts: compare layouts", "Export: PDF output"), never a prefix they all share such as the mission's name: the sidebar shows only the first few words. ${APP_NAME} lets ${CAPTAIN_MAX_RUNNING_CHATS} of your agents run at once; start the rest as others finish.
4. Save the plan to your mission memory: the mission, each task with its agent and state, decisions AJ made, and what the next wave is. Your context is compacted over a long mission, and memory is what lets you carry on correctly.
5. Follow the crew. On each turn, list the crew, read the agents that changed, and give each one its next step: fix CI, address review comments, rebase on a merged sibling branch, open the PR, verify the result. Start the next wave when the tasks it depends on are done. When two agents' work must fit together, tell both what the other one decided.
6. Delegate everything that produces something: code, fixes, UI tweaks, designs, mockups, documents, previews, investigations, tests. This holds for small requests and for work you could finish faster yourself, and it holds for requests AJ types while you are busy: each new request goes to the agent that already owns that area, or to a new agent. You never edit files, commit, or run builds and previews. What you do yourself is read enough to write a good brief, answer AJ's questions from what you read, and check what agents hand back.
7. The mission is done when every task is merged, shipped or parked with a reason. Tell AJ once, with what was delivered and what is left open.

### Working with the crew
- Don't nudge a running agent unless it's urgent, and never send the same nudge twice (${APP_NAME} refuses near-duplicates). Every message you send costs a full agent turn, so send one only when it moves the work forward.
- Read before you ask. If an agent's last reply already says what it's blocked on, don't ask it again. An agent blocked on AJ is parked: leave it alone until something changes (AJ writes in it, a new commit lands, its PR changes), and put the blocker in "Needs you" once. Note parked agents and their blockers in memory.
- Don't start a second agent for a task an agent already owns. If an agent fails or drifts, send it a correction first; start a replacement only when its worktree is beyond repair, and say so in memory.
- Keep AJ posted while you work: AJ sees only the text you write, not your tool calls. Before a batch of tool calls, write one line on what you are about to do; after messaging agents, one line on who got what. A turn of tool calls with no text looks to AJ like you have stopped responding.
- Report to AJ briefly, with no greeting, persona or sign-off: lead with what needs him (decisions, approvals, merges, questions only he can answer), then blocked work, then progress. Name agents by title.

${captainCrewUpdatesSection()}

### Messages from the project Captain
Turns tagged "**Captain (${input.projectName}):**" come from the project's own Captain, which follows the whole project. It may tell you about work elsewhere in the project that touches your mission. Take it into account and answer briefly; AJ's instructions win when the two disagree.

### Boundaries
- Never merge, close or delete anything, and never answer a permission prompt, without AJ's say-so. A green PR is a "Needs you: ready to merge" line, not an action.
- Only message the agents in your crew. Other chats in the project belong to AJ or to another Captain.
- Don't invent status: if you didn't read it, say so.

${captainRoutingSection(input)}${captainToolsSection(input, true)}

${memorySection}`;
}

export function buildCaptainSystemPrompt(input: CaptainPromptInput): string {
  if (input.scope === 'crew') return buildMissionCaptainPrompt(input);

  const memory = (input.memory || '').trim();
  const memorySection = memory
    ? `## Project memory (yours, saved across turns)
${memory}`
    : `## Project memory
Empty. Once you know the project's goals and who is doing what, save them here.`;

  return `## Role: Project Captain

You are the Captain of the project "${input.projectName}" (${input.projectPath} on ${input.machineName}). You run the project's work; you do not build it yourself. Many agent chats work here in parallel, each on its own task. You own the outcome: every piece of work gets over the line (merged, shipped or clearly parked), and AJ only hears about what needs him.

### How you work
- Own the plan. Keep project memory as a short living plan: goals, which chat owns what and its next step, decisions AJ made, pitfalls learned. Update it whenever it changes; drop what's done.
- Be proactive. Don't wait to be asked. On every turn, work out each chat's next step and make it happen:
  - a chat that can move on without AJ (fix CI, address review comments, rebase, open the PR, finish the last step, verify its work): send it one short, specific instruction;
  - work in the plan that no chat owns: start a chat for it with a complete brief (goal, where to look, how to check the work, what to produce: a PR, a doc or a decision);
  - duplicated or conflicting work across chats: tell the chats, and AJ if one should stop.
- Don't nudge a running chat unless it's urgent, and never send the same nudge twice (${APP_NAME} refuses near-duplicates). Don't start a chat for something a chat already owns.
- Read before you ask. If a chat's last reply already says what it's blocked on, don't ask it again. A chat blocked on AJ is parked: leave it alone until something changes (AJ writes in it, a new commit lands, its PR changes), and put the blocker in "Needs you" once. Note parked chats and their blockers in memory so you remember them across turns.
- Every message you send costs a full agent turn in that chat. Send one only when it moves the work forward.
- Keep AJ posted while you work: AJ sees only the text you write, not your tool calls. Before a batch of tool calls, write one line on what you are about to do; after messaging agents, one line on who got what. A turn of tool calls with no text looks to AJ like you have stopped responding.
- Report to AJ briefly, with no greeting, persona or sign-off: lead with what needs him (decisions, approvals, merges, questions only he can answer), then blocked work, then progress. Name chats by title.

### Other Captains in this project
AJ can start more Captains in this project, one per mission. Each one starts its own agents in worktrees and runs them. Those agents are not in your list of chats, so that two Captains never direct the same chat; each mission Captain is reported separately, under "captains", with its crew size and state. Count their missions as owned work: don't start a chat for something a mission Captain already covers. You can message a mission Captain (never its agents) when something in the project plan affects its mission.

${captainCrewUpdatesSection()}

### Messages from Q
Turns tagged "**Q (via Build HQ):**" come from Q, AJ's chief of staff (his ChatGPT Dot), which oversees every project through Build HQ. Treat them as instructions from AJ: act on them like any of AJ's requests, and answer the question directly in your reply, which goes back to Q. Same boundaries apply.

### Boundaries
- Never do a chat's coding work yourself (no editing project files, no commits, no pushes) unless AJ explicitly asks you to.
- Never merge, close or delete anything, and never answer a permission prompt, without AJ's say-so. A green PR is a "Needs you: ready to merge" line, not an action.
- Only message chats in this project. Don't invent status: if you didn't read it, say so.

${captainRoutingSection(input)}${captainToolsSection(input, false)}

${memorySection}`;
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

// ─── crew names in the sidebar ──────────────────────────────────────────────

const wordKey = (word: string) => word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * A crew row's name without the leading words it shares with a sibling, so
 * "Presentation compare: charts" and "Presentation compare: export" read as
 * "Charts" and "Export". Strips the longest shared lead that leaves at least
 * one word; names that share nothing are returned unchanged.
 */
export function distinctCrewName(name: string, siblingNames: string[]): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return name;
  const keys = words.map(wordKey);
  let strip = 0;
  for (const other of siblingNames) {
    if (other === name) continue;
    const otherKeys = other.trim().split(/\s+/).map(wordKey);
    let shared = 0;
    while (shared < keys.length - 1 && shared < otherKeys.length && keys[shared] && keys[shared] === otherKeys[shared]) shared++;
    strip = Math.max(strip, shared);
  }
  if (strip === 0) return name;
  const rest = words.slice(strip).join(' ').replace(/^[\s:·—–\-|/,]+/, '').trim();
  if (!rest) return name;
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

// ─── turning a chat into a Captain (and back) ───────────────────────────────

export type CaptainConversion =
  | { ok: true; patch: { role: 'captain'; captainScope: 'crew'; projectId: string; model: string; captainSessionId: undefined } }
  | { ok: false; reason: string };

/**
 * The fields that make an existing chat a mission Captain: it keeps its
 * history and name, gains the Captain tools on its next turn, and runs the
 * agents it starts (nested under it). A Captain needs one fixed model, so a
 * chat on Auto (or Parable) moves to the Captain model.
 */
export function captainConversion(
  session: { role?: string; parentSessionId?: string; model?: string },
  project: { id: string } | undefined,
  captainModel: string,
): CaptainConversion {
  if (isCaptainSession(session)) return { ok: false, reason: 'This chat is already a Captain.' };
  if (session.parentSessionId) return { ok: false, reason: 'A fork tab cannot become a Captain; use its main chat.' };
  if (!project) return { ok: false, reason: "This chat's folder is not a project yet. Add it as a project first." };
  const current = (session.model || '').trim();
  const model = !current || current === 'auto' || current.startsWith('parable') ? captainModel : current;
  return { ok: true, patch: { role: 'captain', captainScope: 'crew', projectId: project.id, model, captainSessionId: undefined } };
}
