/**
 * Read-only import of the Codex desktop app's project list, so folders AJ
 * already set up in Codex (local and on SSH machines) show up in Build's
 * sidebar without having to start a Build chat in each one first.
 *
 * Source: ~/.codex/.codex-global-state.json — `remote-projects`,
 * `local-projects`, `codex-managed-remote-connections`, `pinned-project-ids`.
 * NEVER written to: ~/.codex is Codex's state and is treated as read-only.
 */
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';

export type ExternalProjectHost =
  | { kind: 'local' }
  /** An SSH host: matched against Build machines by alias or user@host. */
  | { kind: 'ssh'; alias?: string; host?: string; username?: string }
  /** A host we can't identify (e.g. Codex remote-control): matched by remote $HOME. */
  | { kind: 'remote-unknown' };

export interface ExternalProject {
  /** Stable key so each external project is imported once ('codex:<id>'). */
  key: string;
  host: ExternalProjectHost;
  path: string;
  name: string;
  pinned: boolean;
}

interface CodexRemoteProject {
  id?: string;
  hostId?: string;
  remotePath?: string;
  label?: string;
}

interface CodexLocalProject {
  id?: string;
  name?: string;
  rootPaths?: string[];
}

interface CodexManagedConnection {
  hostId?: string;
  displayName?: string;
  alias?: string | null;
  hostname?: string | null;
}

/** Local folders Codex lists that are app internals, not projects. */
function isNoiseLocalPath(p: string): boolean {
  const home = os.homedir();
  return (
    p === home ||
    p.startsWith(`${home}/Library/`) ||
    p.startsWith(`${home}/.codex`) ||
    p.startsWith('/Applications/') ||
    p.startsWith('/Volumes/') ||
    p.startsWith('/private/') ||
    p.startsWith('/tmp/')
  );
}

function parseUserHost(value: string | null | undefined): { host?: string; username?: string } {
  const v = (value || '').trim();
  if (!v) return {};
  const at = v.lastIndexOf('@');
  return at > 0 ? { username: v.slice(0, at), host: v.slice(at + 1) } : { host: v };
}

/** Pure: turn a parsed Codex global-state object into ExternalProjects. */
export function codexProjectsFromState(state: Record<string, unknown>): ExternalProject[] {
  const pinned = new Set(Array.isArray(state['pinned-project-ids']) ? (state['pinned-project-ids'] as string[]) : []);
  const managed = new Map<string, CodexManagedConnection>();
  for (const c of (Array.isArray(state['codex-managed-remote-connections'])
    ? state['codex-managed-remote-connections']
    : []) as CodexManagedConnection[]) {
    if (c?.hostId) managed.set(c.hostId, c);
  }

  const hostFor = (hostId: string): ExternalProjectHost => {
    const conn = managed.get(hostId);
    if (conn) {
      const { host, username } = parseUserHost(conn.hostname);
      return { kind: 'ssh', alias: conn.alias || undefined, host: host || conn.displayName || undefined, username };
    }
    const discovered = /^remote-ssh-discovered:(.+)$/.exec(hostId);
    if (discovered) return { kind: 'ssh', alias: discovered[1] };
    const managedId = /^remote-ssh-codex-managed:(.+)$/.exec(hostId);
    if (managedId) return { kind: 'ssh', host: managedId[1] };
    return { kind: 'remote-unknown' };
  };

  const out: ExternalProject[] = [];
  for (const rp of (Array.isArray(state['remote-projects']) ? state['remote-projects'] : []) as CodexRemoteProject[]) {
    if (!rp?.id || !rp.hostId || !rp.remotePath?.startsWith('/')) continue;
    out.push({
      key: `codex:${rp.id}`,
      host: hostFor(rp.hostId),
      path: rp.remotePath,
      name: rp.label?.trim() || path.posix.basename(rp.remotePath) || rp.remotePath,
      pinned: pinned.has(rp.id),
    });
  }

  const locals = state['local-projects'];
  if (locals && typeof locals === 'object') {
    for (const lp of Object.values(locals as Record<string, CodexLocalProject>)) {
      const root = lp?.rootPaths?.[0];
      if (!lp?.id || !root?.startsWith('/') || isNoiseLocalPath(root)) continue;
      out.push({
        key: `codex:${lp.id}`,
        host: { kind: 'local' },
        path: root,
        name: lp.name?.trim() || path.basename(root),
        pinned: pinned.has(lp.id),
      });
    }
  }
  return out;
}

/** Parsed ~/.codex/.codex-global-state.json, or null when missing/unreadable. */
export async function readCodexGlobalState(
  codexHome = path.join(os.homedir(), '.codex'),
): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fsp.readFile(path.join(codexHome, '.codex-global-state.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Read Codex's project list. Returns [] when Codex isn't installed or the file is unreadable. */
export async function readCodexProjects(codexHome = path.join(os.homedir(), '.codex')): Promise<ExternalProject[]> {
  const state = await readCodexGlobalState(codexHome);
  return state ? codexProjectsFromState(state) : [];
}

export interface CodexThreadPlacement {
  /** Codex thread id → ExternalProject.key ('codex:<projectId>') it is filed under. */
  projectKeyByThread: Map<string, string>;
  /** Threads the user explicitly keeps out of every project. */
  projectless: Set<string>;
}

/**
 * Where the Codex desktop sidebar files each thread. Codex threads carry no
 * project themselves (app-server `projectId` is null); the desktop keeps the
 * mapping in `thread-project-assignments`, and a thread's cwd often differs
 * from its project folder (e.g. ~/.codex/worktrees/<id>/repo, pool slots).
 */
export function codexThreadPlacementFromState(state: Record<string, unknown>): CodexThreadPlacement {
  const projectKeyByThread = new Map<string, string>();
  const assignments = state['thread-project-assignments'];
  if (assignments && typeof assignments === 'object') {
    for (const [threadId, value] of Object.entries(assignments as Record<string, { projectId?: unknown }>)) {
      if (typeof value?.projectId === 'string' && value.projectId) {
        projectKeyByThread.set(threadId, `codex:${value.projectId}`);
      }
    }
  }
  const projectless = new Set(
    Array.isArray(state['projectless-thread-ids'])
      ? (state['projectless-thread-ids'] as unknown[]).filter((id): id is string => typeof id === 'string')
      : [],
  );
  return { projectKeyByThread, projectless };
}
