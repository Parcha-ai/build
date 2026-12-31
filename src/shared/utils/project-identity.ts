import { agentRunMachineId, normalizeGitHubRepo } from './agentrun-project';
import type { Session } from '../types';

/**
 * Project identity: which project (machine + folder) a session belongs to.
 *
 * Worktrees resolve to their parent repo, so a session running in
 * `repo/.claude/worktrees/foo`, `~/.codex/worktrees/ab12/repo` or a pool slot
 * `~/worktrees/pool/jaws/repo` lands under the same "repo" project as one
 * running in the main checkout.
 *
 * Pure path logic (no FS / git calls). Shared by the renderer's sidebar
 * grouping and the main-process workspace registry backfill.
 */

/**
 * A project = a folder on a machine. Machine is 'local' or a saved SSH host;
 * folderPath is the main repo root with worktrees collapsed into it.
 * This is the identity a future Projects/Machines registry should key on.
 */
export interface SessionProjectKey {
  /** 'local' or 'ssh:<user>@<host>'. */
  machineId: string;
  /** 'This Mac' or the SSH host/alias. */
  machineLabel: string;
  /**
   * Repo root on that machine. Undefined when the session runs in a worktree
   * whose root can't be read off the path (e.g. ~/.codex/worktrees/<id>/repo);
   * grouping then folds it into the same-named project on that machine.
   */
  folderPath?: string;
  /** Repo folder name. */
  projectName: string;
}

export interface ResolvedPath {
  /** Repo root, when the path tells us exactly where it is. */
  root?: string;
  /** Repo name. */
  name: string;
  /** True when only the repo name is known (worktree outside the repo). */
  nameOnly?: boolean;
}

const basename = (p: string): string => {
  const parts = p.split('/').filter(Boolean);
  return parts[parts.length - 1] || '/';
};

export function normalizePath(p: string | undefined | null): string {
  if (!p) return '';
  let out = p.replace(/\/{2,}/g, '/');
  if (out.length > 1) out = out.replace(/\/+$/, '');
  return out;
}

export const isTempDir = (p: string): boolean =>
  p === '/tmp' || p.startsWith('/tmp/') ||
  /^\/(private\/)?var\/folders\/[^/]+\/[^/]+\/T(\/|$)/.test(p) ||
  p === '/private/tmp' || p.startsWith('/private/tmp/');

const isHomeDir = (p: string) => /^\/(Users|home)\/[^/]+$/.test(p) || p === '/root';

/**
 * Resolve a working directory to the repo it belongs to.
 * Exported for tests / reuse.
 */
export function resolveRepoFromPath(rawPath: string): ResolvedPath {
  const p = normalizePath(rawPath);
  if (!p) return { name: 'Unknown', nameOnly: true };

  if (isTempDir(p)) return { name: 'tmp', nameOnly: true };
  if (isHomeDir(p)) return { root: p, name: '~' };

  let m: RegExpMatchArray | null;

  // Claude Code worktrees live inside the repo: <repo>/.claude/worktrees/<name>
  if ((m = p.match(/^(.*)\/\.claude\/worktrees\/[^/]+(?:\/.*)?$/)) && m[1]) {
    return { root: m[1], name: basename(m[1]) };
  }

  // Codex worktrees: ~/.codex/worktrees/<hash>/<repo>
  if ((m = p.match(/\/\.codex\/worktrees\/[^/]+\/([^/]+)/))) {
    return { name: m[1], nameOnly: true };
  }

  // Worktree pool slots: ~/worktrees/pool/<slot>/<repo>
  if ((m = p.match(/\/worktrees\/pool\/[^/]+\/([^/]+)/))) {
    return { name: m[1], nameOnly: true };
  }

  // Build-managed per-session clones: …/sessions/<uuid>/<repo>
  if ((m = p.match(/\/Application Support\/[^/]+\/sessions\/[^/]+\/([^/]+)/))) {
    return { name: m[1], nameOnly: true };
  }

  // Branch-named worktrees: ~/worktrees/<repo>/<branch-slug>
  if ((m = p.match(/\/worktrees\/([^/]+)\/[^/]+$/)) && m[1] !== 'pool') {
    return { name: m[1], nameOnly: true };
  }

  // Legacy Build worktrees without a recorded parent (hash-named dirs).
  if (/\/\.claudette(-worktrees|\/worktrees)\//.test(p)) {
    return { name: 'Build worktrees', nameOnly: true };
  }

  return { root: p, name: basename(p) };
}

export function getSessionProjectKey(session: Session): SessionProjectKey {
  // AgentRun chats live on their server, filed by repository when they have one.
  const agentrun = session.agentrunConfig;
  if (agentrun) {
    let host = agentrun.serverUrl;
    try { host = new URL(agentrun.serverUrl).host; } catch { /* keep the raw address */ }
    return {
      machineId: agentRunMachineId(agentrun.serverId),
      machineLabel: host,
      folderPath: '',
      projectName: normalizeGitHubRepo(agentrun.repo || '') || agentrun.repo || 'AgentRun',
    };
  }
  const ssh = session.sshConfig;
  const path = session.worktreePath || session.repoPath || ssh?.remoteWorkdir || '';
  const machineId = ssh ? `ssh:${ssh.username}@${ssh.host}` : 'local';
  const machineLabel = ssh ? ssh.host : 'This Mac';

  // Conversations discovered on a remote (remote-session-discovery) carry the
  // native app's project root; cwd descendants belong to that project.
  const nativeRoot = normalizePath(session.nativeProjectPath);
  const cwd = normalizePath(path);
  if (nativeRoot.startsWith('/') && nativeRoot !== '/' && (cwd === nativeRoot || cwd.startsWith(`${nativeRoot}/`) || !cwd)) {
    return {
      machineId,
      machineLabel,
      folderPath: nativeRoot,
      projectName: session.nativeProjectName?.trim() || basename(nativeRoot),
    };
  }

  // Build's own worktree forks record their parent repo explicitly.
  const source = !ssh && session.isWorktree && session.parentRepoPath ? session.parentRepoPath : path;
  const resolved = resolveRepoFromPath(source);
  return {
    machineId,
    machineLabel,
    folderPath: resolved.root,
    projectName: resolved.name,
  };
}

/** Grouping key string for a SessionProjectKey (before name-only folding). */
export function projectKeyString(k: SessionProjectKey): string {
  return k.folderPath ? `${k.machineId}::${k.folderPath}` : `${k.machineId}::name:${k.projectName}`;
}
