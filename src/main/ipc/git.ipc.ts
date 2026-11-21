import { IpcMain, BrowserWindow } from 'electron';
import { CachedStore } from '../cached-store';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import { GitService } from '../services/git.service';
import { sshService } from '../services/ssh.service';
import { getSessionStoreName } from '../store-names';
import type { BoardPullRequestResult, PullRequestStatus, PullRequestStatusResult, Session } from '../../shared/types';
import { normalizeGitHubRepository, parsePullRequestStatus } from '../../shared/utils/pull-request-status';

const gitService = new GitService();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sessionStore = new CachedStore({ name: getSessionStoreName() }) as any;
const pullRequestStatusCache = new Map<string, { value: PullRequestStatusResult; expiresAt: number }>();
const pullRequestStatusPending = new Map<string, Promise<PullRequestStatusResult>>();
const MAX_CONCURRENT_REMOTE_PULL_REQUEST_LOOKUPS = 2;
let activeRemotePullRequestLookups = 0;
const remotePullRequestLookupWaiters: Array<() => void> = [];

async function withRemotePullRequestLookupSlot<T>(lookup: () => Promise<T>): Promise<T> {
  if (activeRemotePullRequestLookups >= MAX_CONCURRENT_REMOTE_PULL_REQUEST_LOOKUPS) {
    await new Promise<void>((resolve) => remotePullRequestLookupWaiters.push(resolve));
  }
  activeRemotePullRequestLookups += 1;
  try {
    return await lookup();
  } finally {
    activeRemotePullRequestLookups = Math.max(0, activeRemotePullRequestLookups - 1);
    remotePullRequestLookupWaiters.shift()?.();
  }
}

function getRemotePullRequestLookupSessionId(session: Session): string {
  const config = session.sshConfig!;
  return `pr-status:${config.username}@${config.host}:${config.port || 22}:${config.privateKeyPath || ''}`;
}

const getStoredSession = (sessionId: string): Session | undefined => {
  return (sessionStore.get(`sessions.${sessionId}`)
    || sessionStore.get(`discoveredSessions.${sessionId}`)) as Session | undefined;
};

// ── Software Factory board: any-state PR lookups ─────────────────────────
// Keyed by repo target + branch so sibling sessions on one branch share a
// single gh call. Successes live 60s; failures back off for 5 minutes so a
// missing/unauthenticated gh never hammers the CLI.
const BOARD_PR_TTL_MS = 60_000;
const BOARD_PR_FAILURE_TTL_MS = 5 * 60_000;
const BOARD_REMOTE_REPO_TTL_MS = 10 * 60_000;
const BOARD_MAX_SESSIONS_PER_CALL = 200;
const BOARD_MAX_CONCURRENT_LOOKUPS = 4;
const BOARD_SKIPPED_BRANCHES = new Set(['main', 'master', 'HEAD']);
const boardPrCache = new Map<string, { value: BoardPullRequestResult; expiresAt: number }>();
const boardPrPending = new Map<string, Promise<BoardPullRequestResult>>();
const boardRemoteRepoCache = new Map<string, { repository: string | null; expiresAt: number }>();
let activeBoardLookups = 0;
const boardLookupWaiters: Array<() => void> = [];

async function withBoardLookupSlot<T>(lookup: () => Promise<T>): Promise<T> {
  if (activeBoardLookups >= BOARD_MAX_CONCURRENT_LOOKUPS) {
    await new Promise<void>((resolve) => boardLookupWaiters.push(resolve));
  }
  activeBoardLookups += 1;
  try {
    return await lookup();
  } finally {
    activeBoardLookups = Math.max(0, activeBoardLookups - 1);
    boardLookupWaiters.shift()?.();
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

function unavailableBoardResult(reason: BoardPullRequestResult['reason'], branch?: string): BoardPullRequestResult {
  return { available: false, reason, ...(branch ? { branch } : {}), pr: null, fetchedAt: Date.now() };
}

/** SSH sessions: resolve owner/name from the remote's origin once per host+workdir. */
async function resolveRemoteRepository(session: Session): Promise<string | null> {
  const config = session.sshConfig!;
  const remoteWorkdir = session.worktreePath || config.remoteWorkdir;
  const key = `${config.username}@${config.host}:${config.port || 22}:${remoteWorkdir || '~'}`;
  const cached = boardRemoteRepoCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.repository;
  const remoteUrl = await withRemotePullRequestLookupSlot(() => withTimeout(
    sshService.getRemoteOriginUrl(getRemotePullRequestLookupSessionId(session), config, remoteWorkdir),
    15_000,
  )).catch(() => null);
  const repository = remoteUrl ? normalizeGitHubRepository(remoteUrl) : null;
  boardRemoteRepoCache.set(key, { repository, expiresAt: Date.now() + BOARD_REMOTE_REPO_TTL_MS });
  return repository;
}

export async function lookupBoardPullRequest(sessionId: string): Promise<BoardPullRequestResult> {
  const session = getStoredSession(sessionId);
  if (!session) return unavailableBoardResult('no-repo');
  if (session.openclawConfig) return unavailableBoardResult('no-repo');

  let target: { worktreePath?: string; repository?: string };
  let branch: string | null;
  if (session.sshConfig) {
    branch = session.branch || null;
    if (!branch || BOARD_SKIPPED_BRANCHES.has(branch)) return unavailableBoardResult('no-branch', branch || undefined);
    const repository = await resolveRemoteRepository(session);
    if (!repository) return unavailableBoardResult('no-repo', branch);
    target = { repository };
  } else {
    const worktreePath = session.worktreePath || session.repoPath;
    branch = (worktreePath ? await gitService.getLocalBranch(worktreePath) : null) || null;
    if (!worktreePath || !branch) return unavailableBoardResult('no-repo');
    if (BOARD_SKIPPED_BRANCHES.has(branch)) return unavailableBoardResult('no-branch', branch);
    target = { worktreePath };
  }

  const cacheKey = `${target.repository || target.worktreePath}#${branch}`;
  const cached = boardPrCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const pending = boardPrPending.get(cacheKey);
  if (pending) return pending;

  const resolvedBranch = branch;
  const lookup = withBoardLookupSlot(async (): Promise<BoardPullRequestResult> => {
    try {
      const pr = await gitService.getPullRequestAnyStateForRepository(resolvedBranch, target);
      const value: BoardPullRequestResult = { available: true, branch: resolvedBranch, pr, fetchedAt: Date.now() };
      boardPrCache.set(cacheKey, { value, expiresAt: Date.now() + BOARD_PR_TTL_MS });
      return value;
    } catch {
      const value = unavailableBoardResult('gh-unavailable', resolvedBranch);
      boardPrCache.set(cacheKey, { value, expiresAt: Date.now() + BOARD_PR_FAILURE_TTL_MS });
      return value;
    } finally {
      boardPrPending.delete(cacheKey);
    }
  });
  boardPrPending.set(cacheKey, lookup);
  return lookup;
}

// Set up branch change callback to emit to all windows
gitService.onBranchChange((sessionId, branch) => {
  BrowserWindow.getAllWindows().forEach((window) => {
    window.webContents.send(IPC_CHANNELS.GIT_BRANCH_CHANGED, { sessionId, branch });
  });
});

export function registerGitHandlers(ipcMain: IpcMain): void {
  // Software Factory: batch any-state PR lookup. Each session resolves
  // independently; one slow/broken repo never fails the batch.
  ipcMain.handle(IPC_CHANNELS.GIT_PULL_REQUEST_BOARD, async (_, sessionIds: unknown) => {
    if (!Array.isArray(sessionIds)) return {};
    const ids = Array.from(new Set(
      sessionIds.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length < 256),
    )).slice(0, BOARD_MAX_SESSIONS_PER_CALL);
    const entries = await Promise.all(ids.map(async (id) => {
      const result = await lookupBoardPullRequest(id).catch(() => unavailableBoardResult('gh-unavailable'));
      return [id, result] as const;
    }));
    return Object.fromEntries(entries) as Record<string, BoardPullRequestResult>;
  });

  ipcMain.handle(IPC_CHANNELS.GIT_STATUS, async (_, sessionId: string) => {
    const session = getStoredSession(sessionId);
    if (session?.sshConfig) {
      const branch = await sshService.getRemoteBranch(sessionId, session.sshConfig).catch(() => null);
      return {
        current: branch || session.branch || null,
        tracking: null,
        files: [],
        ahead: 0,
        behind: 0,
      };
    }

    try {
      return await gitService.getStatus(sessionId);
    } catch {
      // Session directory doesn't exist or session not found — return safe default
      return { current: null, tracking: null, files: [], ahead: 0, behind: 0 };
    }
  });

  ipcMain.handle(IPC_CHANNELS.GIT_LOG, async (_, sessionId: string, limit?: number) => {
    // SSH sessions have no local worktree — local git would always fail
    if (getStoredSession(sessionId)?.sshConfig) return [];
    try {
      return await gitService.getLog(sessionId, limit);
    } catch {
      return [];
    }
  });

  ipcMain.handle(IPC_CHANNELS.GIT_BRANCHES, async (_, sessionId: string) => {
    if (getStoredSession(sessionId)?.sshConfig) return [];
    try {
      return await gitService.getBranches(sessionId);
    } catch {
      // Must stay an array — the renderer maps/filters this directly
      return [];
    }
  });

  ipcMain.handle(IPC_CHANNELS.GIT_CHECKOUT, async (_, sessionId: string, branch: string) => {
    return gitService.checkout(sessionId, branch);
  });

  ipcMain.handle(IPC_CHANNELS.GIT_DIFF, async (_, sessionId: string, commitHash?: string) => {
    if (getStoredSession(sessionId)?.sshConfig) return '';
    try {
      return await gitService.getDiff(sessionId, commitHash);
    } catch {
      return '';
    }
  });

  ipcMain.handle(IPC_CHANNELS.GIT_COMMIT, async (_, sessionId: string, message: string) => {
    return gitService.commit(sessionId, message);
  });

  ipcMain.handle(IPC_CHANNELS.GIT_PUSH, async (_, sessionId: string) => {
    return gitService.push(sessionId);
  });

  ipcMain.handle(IPC_CHANNELS.GIT_PULL, async (_, sessionId: string) => {
    return gitService.pull(sessionId);
  });

  ipcMain.handle(IPC_CHANNELS.GIT_CLONE, async (_, url: string, targetPath: string) => {
    return gitService.clone(url, targetPath);
  });

  // Get current branch for SSH sessions (runs git rev-parse on the remote)
  ipcMain.handle(IPC_CHANNELS.GIT_REMOTE_BRANCH, async (_, sessionId: string) => {
    const session = getStoredSession(sessionId);
    if (!session?.sshConfig) return null;
    return sshService.getRemoteBranch(sessionId, session.sshConfig);
  });

  // Branch watching handlers
  ipcMain.handle(IPC_CHANNELS.GIT_WATCH_BRANCH, async (_, sessionId: string) => {
    const session = getStoredSession(sessionId);
    if (session?.sshConfig) {
      const branch = await sshService.getRemoteBranch(sessionId, session.sshConfig).catch(() => null);
      return { success: true, branch: branch || undefined };
    }

    return gitService.watchBranch(sessionId);
  });

  ipcMain.handle(IPC_CHANNELS.GIT_UNWATCH_BRANCH, async (_, sessionId: string) => {
    gitService.unwatchBranch(sessionId);
    return { success: true };
  });

  ipcMain.handle(IPC_CHANNELS.GIT_PULL_REQUEST_STATUS, async (_, sessionId: string) => {
    const session = getStoredSession(sessionId);
    if (!session) return { available: false, status: null } satisfies PullRequestStatusResult;
    const cacheKey = `${sessionId}:${session.branch}`;
    const cached = pullRequestStatusCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    const pending = pullRequestStatusPending.get(cacheKey);
    if (pending) return pending;

    const lookup = (async (): Promise<PullRequestStatusResult> => {
      try {
        let value: PullRequestStatus | null;
        if (session.sshConfig) {
          value = await withRemotePullRequestLookupSlot(async () => {
            const remoteWorkdir = session.worktreePath || session.sshConfig!.remoteWorkdir;
            const lookupSessionId = getRemotePullRequestLookupSessionId(session);
            try {
              return parsePullRequestStatus(await sshService.getRemotePullRequestJson(
                lookupSessionId,
                session.sshConfig!,
                session.branch,
                remoteWorkdir,
              ));
            } catch {
              const remoteUrl = await sshService.getRemoteOriginUrl(
                lookupSessionId,
                session.sshConfig!,
                remoteWorkdir,
              );
              const repository = remoteUrl ? normalizeGitHubRepository(remoteUrl) : null;
              return repository
                ? gitService.getPullRequestStatusForRepository(session.branch, { repository })
                : null;
            }
          });
        } else {
          value = await gitService.getPullRequestStatus(sessionId);
        }
        const result = { available: true, status: value } satisfies PullRequestStatusResult;
        pullRequestStatusCache.set(cacheKey, { value: result, expiresAt: Date.now() + 45_000 });
        return result;
      } catch {
        // A missing gh CLI, absent auth, or a repository without a GitHub remote
        // should not add noise to the UI or production logs. Retry after a
        // longer cooldown so configuring auth later recovers automatically.
        const result = { available: false, status: null } satisfies PullRequestStatusResult;
        pullRequestStatusCache.set(cacheKey, { value: result, expiresAt: Date.now() + 5 * 60_000 });
        return result;
      } finally {
        pullRequestStatusPending.delete(cacheKey);
      }
    })();
    pullRequestStatusPending.set(cacheKey, lookup);
    return lookup;
  });
}
