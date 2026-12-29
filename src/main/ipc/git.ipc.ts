import { OwnerGit } from '../services/agentrun/owner-git';
import { agentRunServersService } from '../services/agentrun/agentrun-servers.service';
import { app, IpcMain, BrowserWindow } from 'electron';
import { CachedStore } from '../cached-store';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import { hostFor } from '../services/hosts/workspace-host';
import { GitService } from '../services/git.service';
import { sshService } from '../services/ssh.service';
import { getSessionStoreName } from '../store-names';
import { dedupeSessionsByConversation, isStalePullRequestForSession, withoutOwnTranscriptMirrors } from '../../shared/utils/factory-columns';
import { isCaptainSession } from '../../shared/utils/captain';
import type { FileChange, GitIdentity, OwnerGitAction, BoardPullRequestResult, PullRequestStatus, PullRequestStatusResult, Session } from '../../shared/types';
import { latestReferencedPullRequest, normalizeGitHubRepository, parsePullRequestStatus } from '../../shared/utils/pull-request-status';
import { transcriptService } from '../services/transcript.service';
import * as fsp from 'fs/promises';

const ownerGit = new OwnerGit(() => app.getPath('userData'));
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

// Resolve before any cache, watcher, GitService or gh lookup. Never treat a
// missing record or a failed remote operation as a local checkout.
function gitWorkspace(sessionId: string) {
  const session = getStoredSession(sessionId);
  if (!session || session.id !== sessionId) throw new Error(`Session ${sessionId} not found`);
  const host = hostFor(session);
  return { session, host, target: host.git() };
}

function requireLocalGit(sessionId: string): void {
  const { target } = gitWorkspace(sessionId);
  if (target.kind === 'agentrun') throw new Error('This local Git operation is unavailable for AgentRun.');
  if (target.kind !== 'local') throw new Error('This Git operation is not available over SSH.');
}

function sandboxGit(sessionId: string) {
  const { target } = gitWorkspace(sessionId);
  if (target.kind !== 'agentrun') throw new Error('This Git operation requires an AgentRun sandbox.');
  return target.git;
}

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
  if (!session || session.id !== sessionId) return unavailableBoardResult('no-repo');
  try {
    if (hostFor(session).git().kind === 'agentrun') return unavailableBoardResult('no-repo');
  } catch {
    return unavailableBoardResult('no-repo');
  }
  const { createdAt } = session;
  // 1. The PR this chat itself linked. Stored branches go stale: imported Codex
  //    threads keep the branch they started on, several chats share one remote
  //    checkout, and agents switch branches mid-chat (e.g. a chat recorded on
  //    aj/console-provider-icons that shipped #3414 from aj/agent-sync-move).
  const referenced = await lookupReferencedPullRequest(session).catch(() => null);
  if (referenced?.pr && !isStalePullRequestForSession(referenced.pr, createdAt)) return referenced;
  // A folder several chats run in is on one branch at a time; that branch (and its PR)
  // isn't evidence about any one of them.
  if (sharesCheckoutWithOtherChats(sessionId)) return unavailableBoardResult('shared-checkout');
  // 2. Fall back to the branch's PR. The cache is per branch; staleness is per chat.
  const result = await lookupBranchPullRequest(session);
  if (result.pr && isStalePullRequestForSession(result.pr, createdAt)) {
    return { ...result, pr: null };
  }
  return result;
}

function checkoutKey(session: Session): string | null {
  if (session.agentrunConfig) return null;
  const folder = (session.worktreePath || session.repoPath || '').replace(/\/+$/, '');
  if (!folder) return null;
  const machine = session.sshConfig ? `${session.sshConfig.username || ''}@${session.sshConfig.host}:${session.sshConfig.port || 22}` : 'local';
  return `${machine}|${folder}`;
}

let checkoutCounts: { at: number; counts: Map<string, number> } | null = null;

/** True when another conversation (not a fork of this one, not a Captain) runs in the same folder. */
function sharesCheckoutWithOtherChats(sessionId: string): boolean {
  const session = getStoredSession(sessionId);
  const key = session ? checkoutKey(session) : null;
  if (!session || !key) return false;
  if (!checkoutCounts || Date.now() - checkoutCounts.at > 30_000) {
    const owned = Object.values((sessionStore.get('sessions') || {}) as Record<string, Session>).filter((s) => s && s.id);
    const discovered = Object.values((sessionStore.get('discoveredSessions') || {}) as Record<string, Session>).filter((s) => s && s.id);
    // A chat's own transcript is also discovered on disk (under its SDK session id). That mirror
    // is the chat itself, not a second chat in the folder: counting it took PR status away from
    // every local chat, including each agent a Captain starts in its own worktree.
    const mirrors = withoutOwnTranscriptMirrors(owned, discovered, (sessionStore.get('sdkSessionMappings') || {}) as Record<string, string>);
    const all = [...owned, ...mirrors].filter((s) => !isCaptainSession(s) && !s.parentSessionId);
    const counts = new Map<string, number>();
    for (const s of dedupeSessionsByConversation(all)) {
      const k = checkoutKey(s);
      if (k) counts.set(k, (counts.get(k) || 0) + 1);
    }
    checkoutCounts = { at: Date.now(), counts };
  }
  return (checkoutCounts.counts.get(key) || 0) > 1;
}

// Only the transcript tail is scanned: the latest link wins, and big Codex
// transcripts (several MB) stay cheap. Keyed by size+mtime so polls reuse it.
const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
const referencedPrNumberCache = new Map<string, { stamp: string; repository: string; number: number | null }>();

async function referencedPullRequestNumber(sessionId: string, repository: string): Promise<number | null> {
  const file = transcriptService.getTranscriptPath(sessionId);
  const stat = await fsp.stat(file).catch(() => null);
  if (!stat) return null;
  const stamp = `${stat.size}:${stat.mtimeMs}`;
  const cached = referencedPrNumberCache.get(sessionId);
  if (cached && cached.stamp === stamp && cached.repository === repository) return cached.number;
  const handle = await fsp.open(file, 'r');
  let text = '';
  try {
    const length = Math.min(stat.size, TRANSCRIPT_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, stat.size - length);
    text = buffer.toString('utf8');
  } finally {
    await handle.close();
  }
  const number = latestReferencedPullRequest(text, repository);
  referencedPrNumberCache.set(sessionId, { stamp, repository, number });
  return number;
}

async function lookupReferencedPullRequest(session: Session): Promise<BoardPullRequestResult | null> {
  const sessionId = session.id;
  const worktreePath = session.sshConfig ? undefined : (session.worktreePath || session.repoPath);
  const repository = session.sshConfig
    ? await resolveRemoteRepository(session)
    : (worktreePath ? await gitService.getLocalRepository(worktreePath) : null);
  if (!repository) return null;
  const number = await referencedPullRequestNumber(sessionId, repository);
  if (!number) return null;

  const cacheKey = `${repository}#pr-${number}`;
  const cached = boardPrCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const pending = boardPrPending.get(cacheKey);
  if (pending) return pending;
  const lookup = withBoardLookupSlot(async (): Promise<BoardPullRequestResult> => {
    try {
      const pr = await gitService.getPullRequestByNumber(number, { repository });
      const value: BoardPullRequestResult = { available: true, ...(pr?.headRefName ? { branch: pr.headRefName } : {}), pr, fetchedAt: Date.now() };
      boardPrCache.set(cacheKey, { value, expiresAt: Date.now() + BOARD_PR_TTL_MS });
      return value;
    } catch {
      const value = unavailableBoardResult('gh-unavailable');
      boardPrCache.set(cacheKey, { value, expiresAt: Date.now() + BOARD_PR_FAILURE_TTL_MS });
      return value;
    } finally {
      boardPrPending.delete(cacheKey);
    }
  });
  boardPrPending.set(cacheKey, lookup);
  return lookup;
}

async function lookupBranchPullRequest(session: Session): Promise<BoardPullRequestResult> {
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
    const { session, target } = gitWorkspace(sessionId);
    if (target.kind === 'agentrun') return target.git.getStatus();
    if (target.kind === 'ssh') {
      const branch = await sshService.getRemoteBranch(sessionId, target.config).catch(() => null);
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
    const { target } = gitWorkspace(sessionId);
    if (target.kind === 'agentrun') return target.git.getLog(limit);
    if (target.kind === 'ssh') return [];
    try {
      return await gitService.getLog(sessionId, limit);
    } catch {
      return [];
    }
  });

  ipcMain.handle(IPC_CHANNELS.GIT_BRANCHES, async (_, sessionId: string) => {
    const { target } = gitWorkspace(sessionId);
    if (target.kind === 'agentrun') return target.git.getBranches();
    if (target.kind === 'ssh') return [];
    try {
      return await gitService.getBranches(sessionId);
    } catch {
      // Must stay an array — the renderer maps/filters this directly
      return [];
    }
  });

  ipcMain.handle(IPC_CHANNELS.GIT_CHECKOUT, async (_, sessionId: string, branch: string, remote?: string) => {
    const { target } = gitWorkspace(sessionId);
    if (target.kind === 'agentrun') return target.git.checkout(branch, remote);
    if (target.kind !== 'local') throw new Error('Checkout is not available over SSH.');
    return gitService.checkout(sessionId, branch);
  });

  ipcMain.handle(IPC_CHANNELS.GIT_CREATE_BRANCH, (_, sessionId: string, branch: string) =>
    sandboxGit(sessionId).createBranch(branch));
  ipcMain.handle(IPC_CHANNELS.GIT_STAGE, (_, sessionId: string, paths: string[]) =>
    sandboxGit(sessionId).stage(paths));
  ipcMain.handle(IPC_CHANNELS.GIT_UNSTAGE, (_, sessionId: string, paths: string[]) =>
    sandboxGit(sessionId).unstage(paths));
  ipcMain.handle(IPC_CHANNELS.GIT_IDENTITY, (_, sessionId: string) =>
    sandboxGit(sessionId).getIdentity());

  ipcMain.handle(IPC_CHANNELS.GIT_DIFF, async (_, sessionId: string, commitHash?: string, file?: FileChange) => {
    const { target } = gitWorkspace(sessionId);
    if (target.kind === 'agentrun') return target.git.getDiff(commitHash, file);
    if (target.kind === 'ssh') return '';
    try {
      return await gitService.getDiff(sessionId, commitHash);
    } catch {
      return '';
    }
  });

  ipcMain.handle(IPC_CHANNELS.GIT_COMMIT, async (_, sessionId: string, message: string, identity?: GitIdentity) => {
    const { target } = gitWorkspace(sessionId);
    if (target.kind === 'agentrun') return target.git.commit(message, identity);
    if (target.kind !== 'local') throw new Error('Commit is not available over SSH.');
    return gitService.commit(sessionId, message);
  });

  ipcMain.handle(IPC_CHANNELS.GIT_OWNER, async (_, sessionId: string, action: OwnerGitAction) => {
    const { session, host, target } = gitWorkspace(sessionId);
    const config = session.agentrunConfig;
    if (target.kind !== 'agentrun' || !config?.runId) throw new Error('This operation requires an AgentRun checkout.');
    return ownerGit.execute(config, agentRunServersService.client(config.serverId), host, target.git, action);
  });

  ipcMain.handle(IPC_CHANNELS.GIT_PUSH, async (_, sessionId: string) => {
    requireLocalGit(sessionId);
    return gitService.push(sessionId);
  });

  ipcMain.handle(IPC_CHANNELS.GIT_PULL, async (_, sessionId: string) => {
    requireLocalGit(sessionId);
    return gitService.pull(sessionId);
  });

  ipcMain.handle(IPC_CHANNELS.GIT_CLONE, async (_, sessionId: string, url: string, targetPath: string) => {
    requireLocalGit(sessionId);
    return gitService.clone(url, targetPath);
  });

  // Get current branch for SSH sessions (runs git rev-parse on the remote)
  ipcMain.handle(IPC_CHANNELS.GIT_REMOTE_BRANCH, async (_, sessionId: string) => {
    const { target } = gitWorkspace(sessionId);
    if (target.kind !== 'ssh') return null;
    return sshService.getRemoteBranch(sessionId, target.config);
  });

  // Branch watching handlers
  ipcMain.handle(IPC_CHANNELS.GIT_WATCH_BRANCH, async (_, sessionId: string) => {
    const { target } = gitWorkspace(sessionId);
    if (target.kind === 'agentrun') return { success: false, error: 'Sandbox branch watching is unavailable.' };
    if (target.kind === 'ssh') {
      const branch = await sshService.getRemoteBranch(sessionId, target.config).catch(() => null);
      return { success: true, branch: branch || undefined };
    }

    return gitService.watchBranch(sessionId);
  });

  ipcMain.handle(IPC_CHANNELS.GIT_UNWATCH_BRANCH, async (_, sessionId: string) => {
    if (gitWorkspace(sessionId).target.kind === 'local') gitService.unwatchBranch(sessionId);
    return { success: true };
  });

  ipcMain.handle(IPC_CHANNELS.GIT_PULL_REQUEST_STATUS, async (_, sessionId: string) => {
    const { session, target } = gitWorkspace(sessionId);
    if (target.kind === 'agentrun') return { available: false, status: null };
    const cacheKey = `${sessionId}:${session.branch}`;
    const cached = pullRequestStatusCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    const pending = pullRequestStatusPending.get(cacheKey);
    if (pending) return pending;

    const lookup = (async (): Promise<PullRequestStatusResult> => {
      try {
        let value: PullRequestStatus | null;
        if (target.kind === 'ssh') {
          value = await withRemotePullRequestLookupSlot(async () => {
            const remoteWorkdir = session.worktreePath || target.config.remoteWorkdir;
            const lookupSessionId = getRemotePullRequestLookupSessionId(session);
            try {
              return parsePullRequestStatus(await sshService.getRemotePullRequestJson(
                lookupSessionId,
                target.config,
                session.branch,
                remoteWorkdir,
              ));
            } catch {
              const remoteUrl = await sshService.getRemoteOriginUrl(
                lookupSessionId,
                target.config,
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
