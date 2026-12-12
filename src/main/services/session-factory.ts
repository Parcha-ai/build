/**
 * Session factory: the single place sessions are created.
 *
 * - createLocalSession(): body of DEV_CREATE_SESSION (local folder, optional worktree).
 * - createSshSession(): body of SSH_CREATE_SESSION (stores the session as
 *   'creating', connects + runs pre-session setup in the background).
 *
 * The legacy IPC handlers and workspace CHAT_CREATE_IN_PROJECT both call these.
 * SSH passphrases are NEVER persisted: see machine-secrets.service.ts.
 */
import { BrowserWindow } from 'electron';
import { v4 as uuid } from 'uuid';
import simpleGit from 'simple-git';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { exec } from 'child_process';
import { promisify } from 'util';
import { CachedStore } from '../cached-store';
import { getSessionStoreName } from '../store-names';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import type { RemoteWorktreeConfig, Session, SSHConfig } from '../../shared/types';
import { normalizeRemoteWorkdir } from '../../shared/utils/remote-workdir';
import { sshService } from './ssh.service';
import { validateRemoteWorktreeConfig } from './remote-worktree';
import { machineSecrets, stripPassphrase } from './machine-secrets.service';

const execAsync = promisify(exec);

// CachedStore instances are shared per name, so this is cheap.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sessionStore = (): any => new CachedStore({ name: getSessionStoreName() });

export interface LocalSessionInput {
  name: string;
  repoPath: string;
  branch: string;
  createWorktree?: boolean;
  /**
   * When set, the worktree gets a NEW branch `<prefix><id8>` based on `branch`
   * (instead of checking out `branch`, which fails if it's already checked out).
   */
  worktreeBranchPrefix?: string;
  machineId?: string;
  projectId?: string;
  model?: string;
  role?: 'captain';
  captainScope?: 'crew';
  /** The Captain that started this chat. */
  captainSessionId?: string;
  /** Sidebar project label; defaults to the session name. */
  projectName?: string;
}

export interface SshSessionInput {
  name: string;
  sshConfig: SSHConfig;
  resumeSessionId?: string;
  parentSessionId?: string;
  /** Create a structured remote Git worktree after connecting. */
  worktree?: RemoteWorktreeConfig;
  /** Sidebar project label for top-level sessions; defaults to the session name. */
  projectName?: string;
  machineId?: string;
  projectId?: string;
  model?: string;
  role?: 'captain';
  captainScope?: 'crew';
  /** The Captain that started this chat. */
  captainSessionId?: string;
  /** Keep `name` even after a worktree script moves the working directory. */
  preserveName?: boolean;
  /** Workspace status hooks (not persisted). */
  onConnected?: (session: Session) => void;
  onConnectError?: (session: Session, error: unknown) => void;
}

/**
 * Resolve a path to its main git repository.
 * If the path is inside a worktree, returns the main repo path.
 * Otherwise returns the path as-is.
 */
export async function getMainRepoPath(repoPath: string): Promise<string> {
  const git = simpleGit(repoPath);
  try {
    // Check if this is a worktree by looking at the git dir
    const gitDir = await git.raw(['rev-parse', '--git-dir']);
    const trimmedGitDir = gitDir.trim();

    // If git-dir contains '.git/worktrees/', this is a worktree
    if (trimmedGitDir.includes('.git/worktrees/') || trimmedGitDir.includes('/.git/worktrees/')) {
      // Get the common (main) git dir
      const commonGitDir = await git.raw(['rev-parse', '--git-common-dir']);
      const trimmedCommonDir = commonGitDir.trim();

      // The main repo path is the parent of the .git directory
      // commonGitDir returns something like "/path/to/main/repo/.git"
      const mainRepoPath = path.dirname(trimmedCommonDir);
      console.log(`[Worktree] Resolved worktree at ${repoPath} to main repo at ${mainRepoPath}`);
      return mainRepoPath;
    }
  } catch (error) {
    // Not a worktree or error - use as-is
    console.log(`[Worktree] Path ${repoPath} is not a worktree, using as main repo`);
  }
  return repoPath;
}

/**
 * Generate a stable hash for a path to use as directory name
 */
export function getPathHash(repoPath: string): string {
  return crypto.createHash('md5').update(repoPath).digest('hex').substring(0, 8);
}

/**
 * Get the last N path segments from a path (truncate from left)
 * e.g., "/home/ubuntu/dev/parcha/grep3" with 2 segments -> "parcha/grep3"
 */
export function getPathTail(path: string, segments = 2): string {
  const parts = path.split('/').filter(Boolean);
  if (parts.length <= segments) {
    return parts.join('/');
  }
  return parts.slice(-segments).join('/');
}

/**
 * Send setup progress to all renderer windows
 */
export function sendSetupProgress(sessionId: string, status: 'running' | 'completed' | 'error', message?: string, output?: string, error?: string): void {
  const windows = BrowserWindow.getAllWindows();
  for (const win of windows) {
    win.webContents.send(IPC_CHANNELS.SSH_SETUP_PROGRESS, { sessionId, status, message, output, error });
  }
}

export function findMatchingLocalSession(config: SSHConfig, remoteSdkSessionId: string): { sessionId: string; name?: string } | undefined {
  const storedSessions = (sessionStore().get('sessions') as Record<string, Session | undefined> | undefined) || {};
  const sdkMappings = (sessionStore().get('sdkSessionMappings') as Record<string, string | undefined> | undefined) || {};

  for (const [localSessionId, candidate] of Object.entries(storedSessions)) {
    if (!candidate?.sshConfig) {
      continue;
    }
    if (sdkMappings[localSessionId] !== remoteSdkSessionId) {
      continue;
    }
    if (candidate.sshConfig.host !== config.host || candidate.sshConfig.username !== config.username) {
      continue;
    }

    const candidateWorkdir = candidate.sshConfig.remoteWorkdir || candidate.worktreePath || candidate.repoPath;
    if (candidateWorkdir !== config.remoteWorkdir) {
      continue;
    }

    return {
      sessionId: localSessionId,
      name: candidate.name,
    };
  }

  return undefined;
}

export interface LocalWorktreeCheckout {
  worktreePath: string;
  parentRepoPath: string;
  /** New branch when a prefix was given; undefined means the base branch was checked out directly. */
  branch?: string;
  worktreeInstructions?: string;
}

/**
 * Create a Git worktree for a Build chat under ~/.claudette/worktrees/{repo-hash}/wt-{id8},
 * always from the main repo (no nested worktrees), then run the repo's
 * .claudette/worktree-setup.sh or load worktree-setup.md. Returns null when
 * repoPath is not a Git repo; throws when git refuses.
 */
export async function createLocalWorktreeCheckout(opts: {
  repoPath: string;
  baseBranch: string;
  sessionId: string;
  branchPrefix?: string;
}): Promise<LocalWorktreeCheckout | null> {
  const mainRepoPath = await getMainRepoPath(opts.repoPath);
  const git = simpleGit(mainRepoPath);
  if (!(await git.checkIsRepo())) return null;

  const worktreeDirName = `wt-${opts.sessionId.substring(0, 8)}`;
  const centralWorktreesDir = path.join(os.homedir(), '.claudette', 'worktrees', getPathHash(mainRepoPath));
  const worktreePath = path.join(centralWorktreesDir, worktreeDirName);
  await fs.mkdir(centralWorktreesDir, { recursive: true });

  console.log(`[Worktree] Creating worktree at ${worktreePath} from main repo ${mainRepoPath}`);
  let branch: string | undefined;
  if (opts.branchPrefix) {
    branch = `${opts.branchPrefix}${opts.sessionId.substring(0, 8)}`;
    await git.raw(['worktree', 'add', '-b', branch, worktreePath, opts.baseBranch]);
  } else {
    await git.raw(['worktree', 'add', worktreePath, opts.baseBranch]);
  }

  let worktreeInstructions: string | undefined;
  const claudetteDir = path.join(opts.repoPath, '.claudette');
  const scriptPath = path.join(claudetteDir, 'worktree-setup.sh');
  const instructionsPath = path.join(claudetteDir, 'worktree-setup.md');
  const [scriptExists, instructionsExist] = await Promise.all([
    fs.access(scriptPath).then(() => true).catch(() => false),
    fs.access(instructionsPath).then(() => true).catch(() => false),
  ]);
  if (scriptExists) {
    console.log(`[Worktree Setup] Executing script: ${scriptPath}`);
    try {
      const { stdout, stderr } = await execAsync(`bash "${scriptPath}"`, {
        cwd: worktreePath,
        env: { ...process.env, WORKTREE_PATH: worktreePath, REPO_PATH: opts.repoPath },
      });
      console.log(`[Worktree Setup] Script output:`, stdout);
      if (stderr) console.warn(`[Worktree Setup] Script stderr:`, stderr);
    } catch (error) {
      console.error(`[Worktree Setup] Script execution failed:`, error);
    }
  } else if (instructionsExist) {
    // Sent as the chat's first message.
    worktreeInstructions = await fs.readFile(instructionsPath, 'utf-8');
    console.log(`[Worktree Setup] Instructions loaded (will be sent as first message):`, worktreeInstructions.substring(0, 100) + '...');
  }
  return { worktreePath, parentRepoPath: mainRepoPath, branch, worktreeInstructions };
}

export async function createLocalSession(data: LocalSessionInput): Promise<Session> {
  const sessionId = uuid();
  let worktreePath = data.repoPath;
  let worktreeInstructions: string | undefined;
  let isWorktree = false;
  let parentRepoPath: string | undefined;
  let forkName: string | undefined;
  let worktreeBranch: string | undefined;

  // If creating a worktree, set up a new worktree directory
  if (data.createWorktree) {
    try {
      const checkout = await createLocalWorktreeCheckout({
        repoPath: data.repoPath,
        baseBranch: data.branch,
        sessionId,
        branchPrefix: data.worktreeBranchPrefix,
      });
      if (checkout) {
        worktreePath = checkout.worktreePath;
        worktreeBranch = checkout.branch;
        worktreeInstructions = checkout.worktreeInstructions;
        parentRepoPath = checkout.parentRepoPath;
        isWorktree = true;
      }
    } catch (error) {
      console.error('Failed to create worktree:', error);
      // Fall back to using the main repo path
      worktreePath = data.repoPath;
    }
  }

  // For worktrees, use the fork name as the session name
  const sessionName = isWorktree && forkName ? forkName : data.name;

  const session: Session = {
    id: sessionId,
    name: sessionName,
    projectName: data.projectName || data.name || sessionName,
    repoPath: data.repoPath,
    worktreePath: worktreePath,
    branch: isWorktree && worktreeBranch ? worktreeBranch : data.branch,
    status: 'running', // Dev sessions are always "running"
    ports: {
      web: 3000,
      api: 8080,
      debug: 9229,
    },
    createdAt: new Date(),
    updatedAt: new Date(),
    setupScript: '',
    isDevMode: true, // Flag for dev mode sessions
    worktreeInstructions, // Setup instructions to send to Claude
    worktreeInstructionsSent: false, // Track if instructions have been sent
    // Fork/worktree tracking
    isWorktree,
    parentRepoPath,
    forkName,
    ...(data.model ? { model: data.model } : {}),
    ...(data.machineId ? { machineId: data.machineId } : {}),
    ...(data.projectId ? { projectId: data.projectId } : {}),
    ...(data.role ? { role: data.role } : {}),
    ...(data.role && data.captainScope ? { captainScope: data.captainScope } : {}),
    ...(data.captainSessionId ? { captainSessionId: data.captainSessionId } : {}),
  };

  // Save session
  sessionStore().set(`sessions.${sessionId}`, session);
  return session;
}

export async function createSshSession(data: SshSessionInput): Promise<Session> {
  console.log('[SSH IPC] Creating SSH session:', data.name);

  try {
    const sessionId = uuid();
    if (data.worktree) {
      if (data.resumeSessionId || data.sshConfig.worktreeScript?.trim()) {
        throw new Error('A new remote Git worktree cannot also resume a session or run a worktree script.');
      }
      validateRemoteWorktreeConfig(data.sshConfig.remoteWorkdir, data.worktree, sessionId);
    }
    const normalizedRemoteWorkdir = normalizeRemoteWorkdir(data.sshConfig.remoteWorkdir) || '~';
    // Runtime config (may carry a passphrase) is used to connect; the
    // persisted copy never does. machine-secrets holds the passphrase so
    // later reconnects (which only see the stored config) can fill it in.
    const sshConfig: SSHConfig = {
      ...data.sshConfig,
      remoteWorkdir: normalizedRemoteWorkdir,
      ...(data.machineId ? { machineId: data.machineId } : {}),
    };
    machineSecrets.captureFromConfig(sshConfig);
    const persistedSshConfig: SSHConfig = stripPassphrase(sshConfig);

    // Create session object
    // Use host:parent/folder format for name if no custom name provided
    const folderPath = getPathTail(normalizedRemoteWorkdir, 2);
    const defaultName = `${sshConfig.host}:${folderPath}`;
    const session: Session = {
      id: sessionId,
      name: data.name || data.worktree?.branch || defaultName,
      ...(!data.parentSessionId
        ? { projectName: data.projectName || data.name || data.worktree?.branch || defaultName }
        : {}),
      repoPath: normalizedRemoteWorkdir, // Remote path
      worktreePath: normalizedRemoteWorkdir,
      branch: data.worktree?.branch || 'main',
      sshConfig: persistedSshConfig,
      status: 'creating',
      ports: { web: 0, api: 0, debug: 0 },
      createdAt: new Date(),
      updatedAt: new Date(),
      setupScript: '',
      isDevMode: true, // Mark as dev mode (no Docker)
      ...(data.resumeSessionId ? { sdkSessionId: data.resumeSessionId } : {}),
      ...(data.parentSessionId ? { parentSessionId: data.parentSessionId } : {}),
      ...(data.model ? { model: data.model } : {}),
      ...(data.machineId ? { machineId: data.machineId } : {}),
      ...(data.projectId ? { projectId: data.projectId } : {}),
      ...(data.role ? { role: data.role } : {}),
      ...(data.role && data.captainScope ? { captainScope: data.captainScope } : {}),
      ...(data.captainSessionId ? { captainSessionId: data.captainSessionId } : {}),
    };

    const localResumeSource = data.resumeSessionId
      ? findMatchingLocalSession(data.sshConfig, data.resumeSessionId)
      : undefined;
    if (localResumeSource) {
      session.continuedFromSessionId = localResumeSource.sessionId;
    }

    // Persist the session in 'creating' state BEFORE kicking off SSH work so
    // the renderer can close its dialog and show streaming setup progress in
    // the chat view straight away (non-blocking session creation).
    sessionStore().set(`sessions.${sessionId}`, session);
    if (data.resumeSessionId) {
      sessionStore().set(`sdkSessionMappings.${sessionId}`, data.resumeSessionId);
    } else {
      // Mark as a brand-new session so getMessages() won't search for old transcripts
      // at the same remote path. The sentinel 'new' is replaced with the real SDK session
      // ID on first message send (claude.service.ts stores it on system_id receipt).
      sessionStore().set(`sdkSessionMappings.${sessionId}`, 'new');
    }

    // Emit an initial progress event so the chat view renders a setup block
    // immediately, before any remote work has started.
    sendSetupProgress(sessionId, 'running', 'Connecting to remote host...');

    // Broadcast session status updates to the renderer so the sidebar/chat
    // stays in sync as setup progresses. Uses the existing status-changed
    // channel already handled by the renderer.
    const broadcastStatus = () => {
      const wins = BrowserWindow.getAllWindows();
      for (const win of wins) {
        if (!win.isDestroyed()) {
          win.webContents.send(IPC_CHANNELS.SESSION_STATUS_CHANGED, session);
        }
      }
    };

    // Run SSH connect + setup asynchronously so the IPC call returns
    // immediately. Progress and terminal state changes reach the renderer
    // via SSH_SETUP_PROGRESS and SESSION_STATUS_CHANGED events.
    (async () => {
      try {
        await sshService.connect(sessionId, sshConfig);
        sendSetupProgress(sessionId, 'running', 'Connected to remote host');
        data.onConnected?.(session);
        if (!sessionStore().get(`sessions.${sessionId}`)) {
          // Deleted while connecting.
          sshService.disconnect(sessionId);
          return;
        }

        if (data.worktree) {
          sendSetupProgress(sessionId, 'running', 'Creating remote Git worktree...');
          const created = await sshService.createRemoteWorktree(
            sessionId, sshConfig, data.worktree,
            (output) => sendSetupProgress(sessionId, 'running', undefined, output),
          );
          session.repoPath = created.repositoryPath;
          session.parentRepoPath = created.repositoryPath;
          session.worktreePath = created.workingDirectory;
          session.branch = created.branch;
          session.isWorktree = true;
          sshConfig.remoteWorkdir = created.workingDirectory;
          if (session.sshConfig) session.sshConfig.remoteWorkdir = created.workingDirectory;
          // Persist the created checkout before optional settings work.
          if (sessionStore().get(`sessions.${sessionId}`)) {
            sessionStore().set(`sessions.${sessionId}`, session);
          }
          sendSetupProgress(sessionId, 'running', `Worktree created: ${created.workingDirectory}`);
        }

        if (sshConfig.worktreeScript || sshConfig.syncSettings !== false) {
          console.log('[SSH IPC] Running pre-session setup...');
          const setupResult = await sshService.runPreSessionSetup(
            sessionId,
            sshConfig,
            (message) => {
              console.log('[SSH IPC] Setup progress:', message);
              sendSetupProgress(sessionId, 'running', undefined, message);
            }
          );

          if (!setupResult.success) {
            console.error('[SSH IPC] Pre-session setup failed:', setupResult.error);
            session.status = 'error';
            session.errorMessage = session.isWorktree
              ? `${setupResult.error || 'Settings setup failed.'} The worktree was preserved at ${session.worktreePath} on branch ${session.branch}.`
              : setupResult.error;
            sendSetupProgress(sessionId, 'error', undefined, undefined, session.errorMessage);
          } else {
            if (setupResult.workingDirectory) {
              console.log('[SSH IPC] Updating session worktreePath to:', setupResult.workingDirectory);
              const workingDirectory = normalizeRemoteWorkdir(setupResult.workingDirectory);
              session.worktreePath = workingDirectory;
              // Structured worktrees retain their canonical source repo;
              // setup changes the checkout cwd, not the repository identity.
              if (!data.worktree) session.repoPath = workingDirectory;
              if (session.sshConfig) {
                session.sshConfig.remoteWorkdir = workingDirectory;
              }
              // Keep the live connection's config in step (it was the same
              // object before persisted/runtime copies were split).
              sshConfig.remoteWorkdir = workingDirectory;
              if (!data.preserveName && !data.name && !data.worktree) {
                const folderPath2 = getPathTail(workingDirectory, 2);
                session.name = `${sshConfig.host}:${folderPath2}`;
              }
            }
            if (setupResult.setupOutput) {
              session.setupOutput = setupResult.setupOutput;
            }
            session.status = 'running';
            sendSetupProgress(sessionId, 'completed', 'Setup completed successfully');
          }
        } else {
          // Even when the user opts out of the broader Claude settings
          // copy, initialize MCP once as part of session setup. This is
          // deliberately outside model-turn startup.
          void sshService.syncMcpConfigsToRemote(sessionId, sshConfig).catch((error) => {
            console.warn('[SSH IPC] Background MCP session setup failed:', error);
          });
          session.status = 'running';
          sendSetupProgress(sessionId, 'completed', 'Connected');
        }
      } catch (connError) {
        console.error('[SSH IPC] Failed to establish SSH connection:', connError);
        session.status = 'error';
        const detail = connError instanceof Error ? connError.message : 'Connection failed';
        session.errorMessage = session.isWorktree
          ? `${detail} The worktree was preserved at ${session.worktreePath} on branch ${session.branch}.`
          : detail;
        data.onConnectError?.(session, connError);
        sendSetupProgress(sessionId, 'error', undefined, undefined, session.errorMessage);
      } finally {
        session.updatedAt = new Date();
        // A deletion during setup must not resurrect the session record.
        if (sessionStore().get(`sessions.${sessionId}`)) {
          sessionStore().set(`sessions.${sessionId}`, session);
          broadcastStatus();
        } else {
          sshService.disconnect(sessionId);
        }
        console.log('[SSH IPC] SSH session setup finished:', sessionId, 'status:', session.status);
      }
    })();

    // Return immediately with the pending session so the dialog can close.
    console.log('[SSH IPC] SSH session record created (setup running async):', sessionId);
    return session;
  } catch (error) {
    console.error('[SSH IPC] Failed to create SSH session:', error);
    throw error;
  }
}
