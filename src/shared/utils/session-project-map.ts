/**
 * Session → Project mapping (pure). Shared by the renderer sidebar/board and
 * the main-process Captain tools so both agree on which chats are in a project.
 */
import type { Session } from '../types';
import type { Machine, Project, WorkspaceSnapshot } from '../types/workspace';
import { agentRunMachineId, normalizeGitHubRepo } from './agentrun-project';
import { getSessionProjectKey, normalizePath } from './project-identity';

// ---------------------------------------------------------------------------
// Session → Project mapping
// ---------------------------------------------------------------------------

export const STANDALONE_BUCKET = '__chats__';

/** Session.projectId is added by the main process; read it defensively. */
export function sessionProjectId(session: Session): string | undefined {
  const id = (session as Session & { projectId?: unknown }).projectId;
  return typeof id === 'string' && id ? id : undefined;
}

const basename = (p: string) => {
  const parts = p.split('/').filter(Boolean);
  return parts[parts.length - 1] || '/';
};

/** Canonicalise a folder path on a machine ('~' → homeDir, no trailing slash). */
export function canonicalPath(path: string | undefined, machine?: Machine): string {
  if (!path) return '';
  let p = path.trim();
  if (machine?.homeDir && (p === '~' || p.startsWith('~/'))) p = machine.homeDir + p.slice(1);
  return normalizePath(p);
}

/** Find the registry machine a session runs on (via legacy keys, alias or host). */
export function machineForSession(session: Session, machines: Machine[]): Machine | undefined {
  const pk = getSessionProjectKey(session);
  if (session.agentrunConfig) return machines.find((m) => m.id === pk.machineId);
  if (pk.machineId === 'local') return machines.find((m) => m.id === 'local' || m.source === 'local');
  const byLegacy = machines.find((m) => m.legacyKeys?.includes(pk.machineId));
  if (byLegacy) return byLegacy;
  const ssh = session.sshConfig;
  if (!ssh) return undefined;
  return (
    machines.find((m) => m.alias && m.alias === ssh.host) ||
    machines.find((m) => m.hostname === ssh.host && (!m.username || !ssh.username || m.username === ssh.username))
  );
}

export interface SessionProjectMap {
  /** projectId → root sessions (newest first). Includes empty arrays for every visible project. */
  byProject: Map<string, Session[]>;
  /** Sessions with no project (the standalone "Chats" bucket), newest first. */
  standalone: Session[];
  /** sessionId → projectId (or STANDALONE_BUCKET). Covers forks/children too. */
  projectOf: Map<string, string>;
}

/**
 * Sidebar order key: real activity (messages, agent work, native thread time).
 * Never updatedAt: main stamps it on every record edit (open, status, model, rename),
 * so using it made chats jump around as they were clicked. Without recorded activity,
 * fall back to createdAt, which never moves.
 */
export function sidebarActivityMs(s: Pick<Session, 'lastActivityAt' | 'createdAt'>): number {
  return toMs(s.lastActivityAt) || toMs(s.createdAt);
}
function toMs(value: unknown): number {
  if (!value) return 0;
  const t = new Date(value as string).getTime();
  return Number.isFinite(t) ? t : 0;
}
const sessionTime = (s: Session) => sidebarActivityMs(s);

/**
 * Map each session to a registry project:
 *  1. session.projectId (set by the main process for chats created in a project);
 *  2. machine (legacyKeys / alias / host) + canonical folder path — exact match,
 *     else the deepest project folder that contains the session's folder;
 *  3. name fold: worktrees whose root is only known by repo name (Codex worktrees,
 *     pool slots) join the one project on that machine with that folder name;
 *  4. otherwise the standalone "Chats" bucket.
 * Sessions that land in a hidden (removed) project are not shown at all —
 * removing a project hides it from Build without deleting its chats.
 */
export function mapSessionsToProjects(sessions: Session[], snapshot: WorkspaceSnapshot | null): SessionProjectMap {
  const byProject = new Map<string, Session[]>();
  const standalone: Session[] = [];
  const projectOf = new Map<string, string>();
  const projects = snapshot?.projects ?? [];
  const machines = snapshot?.machines ?? [];
  const projectById = new Map(projects.map((p) => [p.id, p]));
  const machineById = new Map(machines.map((m) => [m.id, m]));

  for (const p of projects) if (!p.hidden) byProject.set(p.id, []);

  const projectsByMachine = new Map<string, Array<{ project: Project; path: string }>>();
  const repos = new Map<string, Project>();
  for (const p of projects) {
    if (p.repo !== undefined) {
      repos.set(`${p.machineId}/${p.repo}`, p);
      continue;
    }
    const list = projectsByMachine.get(p.machineId) || [];
    list.push({ project: p, path: canonicalPath(p.path, machineById.get(p.machineId)) });
    projectsByMachine.set(p.machineId, list);
  }

  const resolve = (session: Session): Project | undefined => {
    // Older chats may have no stamps, or an incorrect local stamp. Never
    // fold these by display name: the user can rename either project.
    if (session.agentrunConfig) {
      const { serverId, repo } = session.agentrunConfig;
      const normalized = normalizeGitHubRepo(repo || '');
      return normalized ? repos.get(`${agentRunMachineId(serverId)}/${normalized}`) : undefined;
    }
    const explicit = sessionProjectId(session);
    if (explicit && projectById.get(explicit)?.path) return projectById.get(explicit);
    const machine = machineForSession(session, machines);
    if (!machine) return undefined;
    const candidates = projectsByMachine.get(machine.id);
    if (!candidates?.length) return undefined;
    const pk = getSessionProjectKey(session);
    if (pk.folderPath) {
      const folder = canonicalPath(pk.folderPath, machine);
      const exact = candidates.find((c) => c.path === folder);
      if (exact) return exact.project;
      let best: { project: Project; path: string } | undefined;
      for (const c of candidates) {
        if (c.path && c.path !== '/' && folder.startsWith(c.path + '/') && (!best || c.path.length > best.path.length)) best = c;
      }
      if (best) return best.project;
    }
    const named = candidates.filter((c) => basename(c.path) === pk.projectName || c.project.name === pk.projectName);
    if (named.length === 1) return named[0].project;
    return undefined;
  };

  const roots = sessions.filter((s) => !s.parentSessionId);
  for (const session of roots) {
    const project = resolve(session);
    if (project) {
      projectOf.set(session.id, project.id);
      if (!project.hidden) byProject.get(project.id)?.push(session);
    } else {
      projectOf.set(session.id, STANDALONE_BUCKET);
      standalone.push(session);
    }
  }
  // Children (fork tabs) belong to their root's project.
  for (const s of sessions) {
    if (!s.parentSessionId) continue;
    projectOf.set(s.id, projectOf.get(s.parentSessionId) ?? resolve(s)?.id ?? STANDALONE_BUCKET);
  }

  for (const list of byProject.values()) list.sort((a, b) => sessionTime(b) - sessionTime(a));
  standalone.sort((a, b) => sessionTime(b) - sessionTime(a));
  return { byProject, standalone, projectOf };
}
