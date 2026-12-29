/**
 * Pure mapping helpers for codex-threads.service (no Electron / IO), so they
 * can be verified with scripts/verify-codex-thread-import.ts.
 */
import { v4 as uuid } from 'uuid';
import { stripHarnessPreamble } from '../../shared/utils/harness-preamble';
import type { Session } from '../../shared/types';
import type { Machine, Project } from '../../shared/types/workspace';
import { normalizePath } from '../../shared/utils/project-identity';
import type { CodexThreadPlacement } from './codex-projects.service';
import type { TranscriptEntry } from './transcript.service';

const TOOL_OUTPUT_CHARS = 4_000;

/** The subset of the app-server Thread object we rely on. */
export interface CodexThread {
  id: string;
  name?: string | null;
  preview?: string;
  cwd?: string;
  model?: string | null;
  createdAt?: number;
  updatedAt?: number;
  originator?: string;
  source?: unknown;
  parentThreadId?: string | null;
  ephemeral?: boolean;
  gitInfo?: { branch?: string | null } | null;
  turns?: CodexTurn[];
}

export interface CodexTurn {
  id: string;
  startedAt?: number | null;
  completedAt?: number | null;
  status?: string;
  items?: Array<Record<string, unknown>>;
}

export function isUserFacingThread(t: CodexThread): boolean {
  if (!t?.id || t.ephemeral) return false;
  if (t.originator === 'grep-build') return false; // Build's own native threads
  if (t.parentThreadId) return false; // sub-agents / forks spawned by a parent
  // Interactive desktop/CLI threads only; headless `exec` runs and sub-agents
  // (object-shaped sources) never appear in the Codex sidebar.
  return t.source === 'vscode' || t.source === 'cli' || t.source === 'appServer';
}

// ─── Thread → Build project placement ──────────────────────────────────────

const basename = (p: string) => p.split('/').filter(Boolean).pop() || '';

/** Codex worktrees live at ~/.codex/worktrees/<id>/<repo>; the repo name ties them to a project. */
export function codexWorktreeRepoName(cwd: string): string | undefined {
  const m = /\/\.codex\/worktrees\/[^/]+\/([^/]+)/.exec(cwd);
  return m?.[1];
}

export interface MachineProjects {
  machine: Machine;
  /** ExternalProject.key → Build project. */
  byKey: Map<string, Project>;
  /** Build projects that came from Codex on this machine (cwd fallback). */
  projects: Project[];
}

export function placeThread(
  thread: CodexThread,
  mp: MachineProjects,
  placement: CodexThreadPlacement,
): Project | undefined {
  if (mp.machine.kind === 'agentrun' || placement.projectless.has(thread.id)) return undefined;
  const assignedKey = placement.projectKeyByThread.get(thread.id);
  if (assignedKey) return mp.byKey.get(assignedKey); // assigned elsewhere (other host) → not ours
  // Unassigned (e.g. threads created by other app-server clients): file by cwd
  // the way the Codex sidebar does — exact folder, codex worktree repo name,
  // then the deepest containing project (never the bare home folder).
  const cwd = normalizePath(thread.cwd || '');
  if (!cwd) return undefined;
  const exact = mp.projects.find((p) => p.path === cwd);
  if (exact) return exact;
  const repo = codexWorktreeRepoName(cwd);
  if (repo) {
    const named = mp.projects.filter((p) => p.path && basename(p.path) === repo);
    return named.length === 1 ? named[0] : undefined;
  }
  let best: Project | undefined;
  for (const p of mp.projects) {
    if (!p.path || p.path === mp.machine.homeDir || p.path === '/') continue;
    if (cwd.startsWith(`${p.path}/`) && (!best?.path || p.path.length > best.path.length)) best = p;
  }
  return best;
}

// ─── Titles and transcripts ────────────────────────────────────────────────

function stripInjectedBlocks(text: string): string {
  return text
    .replace(/<([a-z_][\w-]*)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/^#+ (Files mentioned by the user|Browser comments|Referenced [^\n]*):?[\s\S]*?(?=^## My request:)/gim, '')
    .replace(/^## My request:\s*/gim, '');
}

export function codexThreadTitle(thread: Pick<CodexThread, 'name' | 'preview'>): string {
  const named = thread.name?.replace(/\s+/g, ' ').trim();
  if (named) return named.slice(0, 120);
  const line = stripInjectedBlocks(stripHarnessPreamble(thread.preview || ''))
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return line ? line.replace(/\s+/g, ' ').slice(0, 80) : 'Codex thread';
}

export const secToDate = (sec: number | null | undefined) => new Date((sec || Date.now() / 1000) * 1000);

const clip = (text: string, max = TOOL_OUTPUT_CHARS) =>
  text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more chars)` : text;

function userText(item: Record<string, unknown>): string {
  const content = Array.isArray(item.content) ? (item.content as Array<Record<string, unknown>>) : [];
  return content
    .map((c) => {
      if (c.type === 'text' && typeof c.text === 'string') return c.text;
      if (c.type === 'image' || c.type === 'localImage') return '[image]';
      if (c.type === 'mention' || c.type === 'skill') return typeof c.name === 'string' ? `@${c.name}` : '';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

type TranscriptToolCall = NonNullable<TranscriptEntry['toolCalls']>[number];

function toolCallFor(item: Record<string, unknown>): TranscriptToolCall | null {
  const id = String(item.id || uuid());
  const json = (v: unknown) => JSON.stringify(v ?? {});
  switch (item.type) {
    case 'commandExecution':
      return {
        id,
        name: 'Bash',
        input: json({ command: item.command, ...(item.cwd ? { cwd: item.cwd } : {}) }),
        result: JSON.stringify(clip(String(item.aggregatedOutput ?? ''))),
      };
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? (item.changes as Array<Record<string, unknown>>) : [];
      return {
        id,
        name: 'Edit',
        input: json({ files: changes.map((c) => c.path).filter(Boolean) }),
        result: JSON.stringify(clip(changes.map((c) => String(c.diff ?? '')).join('\n'))),
      };
    }
    case 'mcpToolCall':
      return {
        id,
        name: `mcp__${String(item.server ?? 'mcp')}__${String(item.tool ?? 'tool')}`,
        input: json(item.arguments),
        result: JSON.stringify(clip(JSON.stringify(item.result ?? item.error ?? ''))),
      };
    case 'webSearch':
      return { id, name: 'WebSearch', input: json({ query: item.query }) };
    default:
      return null;
  }
}

/** Pure: Codex thread turns → Build transcript entries (one user + one assistant entry per turn). */
export function codexTurnsToTranscript(thread: CodexThread): TranscriptEntry[] {
  const model = thread.model ? `codex:${thread.model}` : undefined;
  const entries: TranscriptEntry[] = [];
  for (const turn of thread.turns || []) {
    const items = turn.items || [];
    const startIso = secToDate(turn.startedAt ?? thread.createdAt).toISOString();
    const endIso = secToDate(turn.completedAt ?? turn.startedAt ?? thread.updatedAt).toISOString();
    const texts: string[] = [];
    const toolCalls: TranscriptToolCall[] = [];
    // The turn's remarks and tool calls in the order Codex made them, so a finished turn
    // can fold its working steps and show only the final answer (as Codex's app does).
    const contentBlocks: Array<{ type: 'text'; text: string } | { type: 'tool_use'; toolCallId: string }> = [];
    for (const item of items) {
      if (item.type === 'userMessage') {
        const text = stripHarnessPreamble(userText(item));
        if (text.trim()) {
          entries.push({ id: `codex-${String(item.id)}`, role: 'user', content: text, timestamp: startIso, harness: 'codex', model });
        }
      } else if (item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
        texts.push(item.text);
        contentBlocks.push({ type: 'text', text: item.text });
      } else {
        const call = toolCallFor(item);
        if (call) {
          toolCalls.push(call);
          contentBlocks.push({ type: 'tool_use', toolCallId: call.id });
        }
      }
    }
    if (texts.length || toolCalls.length) {
      entries.push({
        id: `codex-turn-${turn.id}`,
        role: 'assistant',
        content: texts.join('\n\n'),
        timestamp: endIso,
        harness: 'codex',
        model,
        ...(toolCalls.length ? { toolCalls } : {}),
        ...(toolCalls.length && texts.length ? { contentBlocks } : {}),
        ...(turn.status === 'interrupted' ? { interrupted: true } : {}),
      });
    }
  }
  return entries;
}

/**
 * File a chat that already owns a Codex thread (a remote-discovery mirror, or a
 * chat Build started) under the project Codex placed the thread in. Without it
 * the chat falls back to cwd matching, and Codex worktrees
 * (~/.codex/worktrees/<id>/<repo>) or a home-folder cwd land in the catch-all
 * home project. Never overrides a project the chat already has (a manual move).
 */
export function fileUnderCodexProject(store: { get(key: string): unknown; set(key: string, value: unknown): void }, sessionId: string, project: Pick<Project, 'id'>): boolean {
  const key = `sessions.${sessionId}`;
  const session = store.get(key) as Session | undefined;
  if (!session || session.projectId) return false;
  store.set(`${key}.projectId`, project.id);
  return true;
}

const comparable = (entry: Pick<TranscriptEntry, 'role' | 'content'>): string =>
  `${entry.role}:${stripHarnessPreamble(entry.content || '').replace(/\s+/g, ' ').trim()}`;

/**
 * Bring a chat's Build transcript up to date with its Codex thread. The thread
 * holds every turn, including the ones Build sent (Build resumes the same
 * thread), so its entries are authoritative. Build-only entries (another
 * harness's turns in a mixed chat, notices) are kept and slotted in by time.
 * Returns null when the transcript already has everything.
 */
export function mergeNativeCodexTranscript(build: TranscriptEntry[], native: TranscriptEntry[]): TranscriptEntry[] | null {
  if (!native.length) return null;
  const nativeKeys = new Set(native.map(comparable));
  const buildKeys = new Set(build.map(comparable));
  const missing = native.filter((entry) => !buildKeys.has(comparable(entry)));
  // Entries imported before turns kept their remark/tool order: take the ordered copy.
  const unordered = new Set(build.filter((entry) => !entry.contentBlocks?.length).map(comparable));
  const reordered = native.some((entry) => entry.contentBlocks?.length && unordered.has(comparable(entry)));
  if (!missing.length && !reordered) return null;
  const buildOnly = build.filter((entry) => !nativeKeys.has(comparable(entry)));
  const time = (entry: TranscriptEntry) => Date.parse(String(entry.timestamp || '')) || 0;
  return [...native, ...buildOnly]
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => time(a.entry) - time(b.entry) || a.index - b.index)
    .map(({ entry }) => entry);
}
