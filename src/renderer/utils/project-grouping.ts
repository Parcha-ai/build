import type { MachineKind } from '../../shared/types/workspace';
import type { Session } from '../../shared/types';
import {
  getSessionProjectKey,
  projectKeyString,
  type SessionProjectKey,
} from '../../shared/utils/project-identity';

// Identity logic lives in shared/ so the main-process workspace registry can
// reuse it. Re-exported here to keep existing imports stable.
export {
  getSessionProjectKey,
  projectKeyString,
  normalizePath,
  resolveRepoFromPath,
  isTempDir,
} from '../../shared/utils/project-identity';
export type { SessionProjectKey } from '../../shared/utils/project-identity';

export interface ProjectGroup extends SessionProjectKey {
  /** Stable grouping key (also used to persist collapse state). */
  key: string;
  kind: MachineKind;
  /** Display name (projectName, disambiguated as "parent/name" on collisions). */
  name: string;
  sessions: Session[];
  lastActivity: number;
}

/**
 * Sidebar project grouping.
 *
 * Every session (Claude Code, Codex, any harness) is filed under the project it
 * belongs to. Worktrees resolve to their parent repo, so a session running in
 * `repo/.claude/worktrees/foo`, `~/.codex/worktrees/ab12/repo` or a pool slot
 * `~/worktrees/pool/jaws/repo` lands under the same "repo" project as one
 * running in the main checkout.
 *
 * Identity is derived purely from the session's stored paths (no FS / git calls),
 * so it is cheap enough to recompute on every store update.
 */

const sessionTime = (s: Session) => {
  const t = new Date(s.updatedAt).getTime();
  return Number.isFinite(t) ? t : 0;
};

/**
 * Group sessions into projects ({machine, folder}), sessions newest-first,
 * projects ordered by most recent session activity.
 */
export function groupSessionsByProject(sessions: Session[]): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>();

  for (const session of sessions) {
    const pk = getSessionProjectKey(session);
    const key = projectKeyString(pk);
    let group = groups.get(key);
    if (!group) {
      group = {
        ...pk,
        key,
        kind: session.agentrunConfig ? 'agentrun' : pk.machineId === 'local' ? 'local' : 'ssh',
        name: pk.projectName,
        sessions: [],
        lastActivity: 0,
      };
      groups.set(key, group);
    }
    group.sessions.push(session);
    group.lastActivity = Math.max(group.lastActivity, sessionTime(session));
  }

  // Worktrees whose root is only known by name (codex worktrees, pool slots)
  // join the project with that name on the same machine when exactly one exists.
  const rootedByName = new Map<string, ProjectGroup[]>();
  for (const g of groups.values()) {
    if (!g.folderPath) continue;
    const k = `${g.machineId}::${g.projectName}`;
    rootedByName.set(k, [...(rootedByName.get(k) || []), g]);
  }
  for (const [key, g] of Array.from(groups.entries())) {
    if (g.folderPath) continue;
    const candidates = rootedByName.get(`${g.machineId}::${g.projectName}`);
    if (candidates && candidates.length === 1) {
      const target = candidates[0];
      target.sessions.push(...g.sessions);
      target.lastActivity = Math.max(target.lastActivity, g.lastActivity);
      groups.delete(key);
    }
  }

  const result = Array.from(groups.values());

  // Disambiguate distinct roots on one machine that share a folder name: "org/repo".
  const nameCounts = new Map<string, number>();
  result.forEach(g => {
    const k = `${g.machineId}::${g.projectName}`;
    nameCounts.set(k, (nameCounts.get(k) || 0) + 1);
  });
  result.forEach(g => {
    if (g.folderPath && (nameCounts.get(`${g.machineId}::${g.projectName}`) || 0) > 1) {
      const parts = g.folderPath.split('/').filter(Boolean);
      if (parts.length >= 2) g.name = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
    }
  });

  result.forEach(g => g.sessions.sort((a, b) => sessionTime(b) - sessionTime(a)));
  result.sort((a, b) => b.lastActivity - a.lastActivity);
  return result;
}
