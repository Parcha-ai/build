/**
 * Workspace IPC: Machines → Projects → Chats. Contract: src/shared/types/workspace.ts.
 */
import { agentRunServersService } from '../services/agentrun/agentrun-servers.service';
import { createAgentRunSession } from './agentrun.ipc';
import { agentRunMachineId } from '../../shared/utils/agentrun-project';
import { sessionBackend } from '../../shared/utils/session-backend';
import { hasStartedSdkSession } from '../../shared/utils/sdk-session';
import { BrowserWindow, dialog, shell, type IpcMain } from 'electron';
import Store from 'electron-store';
import { promises as fsp } from 'fs';
import * as path from 'path';
import { v4 as uuid } from 'uuid';
import simpleGit from 'simple-git';
import { CachedStore } from '../cached-store';
import { getSessionStoreName } from '../store-names';
import type { SavedSSHConfig, Session, SSHConfig, StarredProject } from '../../shared/types';
import {
  WORKSPACE_CHANNELS,
  type AddProjectInput,
  type ChatBranchList,
  type CreateChatInProjectOptions,
  type StartCaptainOptions,
  type Machine,
  type MachineDraft,
  type MachineStatus,
  type Project,
  type RemoteDirEntry,
} from '../../shared/types/workspace';
import { assertSshMachine, resolveMachineEndpoint } from '../services/machine-endpoint';
import { sshService, toSSHConnectError } from '../services/ssh.service';
import {
  listHostAliases,
  resolveAlias,
  expandTilde,
  type ResolvedSshAlias,
} from '../services/ssh-config.service';
import {
  machineSecrets,
  migrateSessionPassphrases,
  passphraseStrippingReplacer,
  secretKeysForConfig,
} from '../services/machine-secrets.service';
import { workspaceRegistry, LOCAL_MACHINE_ID, type ProjectPatch } from '../services/workspace-registry.service';
import { readCodexProjects } from '../services/codex-projects.service';
import { configureCodexThreadImport, importCodexThreadsNow, scheduleCodexThreadImport } from '../services/codex-threads.service';
import { createLocalSession, createLocalWorktreeCheckout, createSshSession, getPathHash } from '../services/session-factory';
import { transcriptService } from '../services/transcript.service';
import { captainService } from '../services/captain.service';
import { agentBus } from '../services/agent-bus.service';
import { buildHq } from '../services/build-hq.service';
import { sessionDiscoveryEvents, SessionService } from '../services/session.service';

// Last line of defence: no SSH passphrase is ever written to the sessions file,
// whichever code path put it in the cache. Registered at import time, before
// any debounced flush can run.
CachedStore.setDiskReplacer(getSessionStoreName(), passphraseStrippingReplacer);

const SETTINGS_SYNC_INTERVAL_MS = 12 * 60 * 60 * 1000;
const MAX_BROWSE_ENTRIES = 2000;

type TestResult = MachineStatus & {
  homeDir?: string;
  codexInstalled?: boolean;
  claudeInstalled?: boolean;
  /** Typed SSH failure code (e.g. 'passphrase-required'), additive to the contract. */
  errorCode?: string;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sessionStore = (): any => new CachedStore({ name: getSessionStoreName() });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let settingsStoreInstance: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const settingsStore = (): any => (settingsStoreInstance ||= new Store({ name: 'claudette-settings' }));

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/** Quote a remote path for sh, keeping a leading '~' expandable via $HOME. */
function quoteRemotePath(p: string): string {
  if (p === '~') return '"$HOME"';
  if (p.startsWith('~/')) return `"$HOME"/${quote(p.slice(2))}`;
  return quote(p);
}

// ─── SSH config from a Machine ─────────────────────────────────────────────

export { resolveMachineEndpoint } from '../services/machine-endpoint';

function serverIdFor(machine: Machine): string {
  if (!machine.serverId) throw new Error('This AgentRun machine has no saved server.');
  return machine.serverId;
}

function savedMachine(serverId: string): Machine {
  const machine = workspaceRegistry.getMachine(agentRunMachineId(serverId));
  if (!machine) throw new Error('AgentRun machine no longer exists.');
  return machine;
}

async function refreshAgentRun(machine: Machine): Promise<MachineStatus> {
  await agentRunServersService.refresh(serverIdFor(machine));
  const status = workspaceRegistry.snapshot().statuses[machine.id];
  if (!status) throw new Error('AgentRun machine no longer exists.');
  return status;
}

const poolKey = (machineId: string) => `machine:${machineId}`;

/** Run a command over the pooled per-machine connection (reconnects if it dropped). */
async function runOnMachine(machine: Machine, command: string): Promise<string> {
  const config = await resolveMachineEndpoint(machine);
  const key = poolKey(machine.id);
  try {
    return await sshService.runRemoteCommand(key, config, command);
  } catch (error) {
    // A stale pooled socket: drop it and retry once with a fresh connection.
    if (!sshService.isConnected(key)) throw error;
    sshService.disconnect(key);
    return sshService.runRemoteCommand(key, config, command);
  }
}

async function ensureHomeDir(machine: Machine): Promise<string> {
  assertSshMachine(machine);
  if (machine.homeDir) return machine.homeDir;
  const out = (await runOnMachine(machine, 'printf "%s\\n" "$HOME"')).trim().split('\n').pop() || '';
  if (!out.startsWith('/')) throw new Error(`Could not determine $HOME on ${machine.displayName}`);
  await workspaceRegistry.setHomeDir(machine.id, out);
  return out;
}

async function probeMachine(machine: Machine, withCli: boolean): Promise<TestResult> {
  workspaceRegistry.setStatus(machine.id, 'connecting');
  try {
    const script = [
      'printf "HOME=%s\\n" "$HOME"',
      ...(withCli
        ? [
            'PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.bun/bin:$HOME/.cargo/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"',
            'command -v claude >/dev/null 2>&1 && echo CLAUDE=1 || echo CLAUDE=0',
            'command -v codex >/dev/null 2>&1 && echo CODEX=1 || echo CODEX=0',
          ]
        : []),
    ].join('; ');
    const out = await runOnMachine(machine, script);
    const homeDir = out.match(/^HOME=(.*)$/m)?.[1]?.trim();
    if (homeDir?.startsWith('/')) await workspaceRegistry.setHomeDir(machine.id, homeDir);
    const status = workspaceRegistry.setStatus(machine.id, 'connected');
    return {
      ...status,
      homeDir,
      ...(withCli
        ? { claudeInstalled: /^CLAUDE=1$/m.test(out), codexInstalled: /^CODEX=1$/m.test(out) }
        : {}),
    };
  } catch (error) {
    const typed = toSSHConnectError(error, { host: machine.hostname || machine.alias || '', port: machine.port || 22 });
    const status = workspaceRegistry.setStatus(machine.id, 'error', typed.message);
    return { ...status, errorCode: typed.code };
  }
}

/** One-off probe for an unsaved MachineDraft (temporary connection, closed afterwards). */
async function probeDraft(draft: MachineDraft): Promise<TestResult> {
  assertSshMachine(draft);
  const key = `machine-test:${uuid()}`;
  const checkedAt = Date.now();
  try {
    const config = await resolveMachineEndpoint(draft);
    const out = await sshService.runRemoteCommand(
      key,
      config,
      [
        'printf "HOME=%s\\n" "$HOME"',
        'PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.bun/bin:$HOME/.cargo/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"',
        'command -v claude >/dev/null 2>&1 && echo CLAUDE=1 || echo CLAUDE=0',
        'command -v codex >/dev/null 2>&1 && echo CODEX=1 || echo CODEX=0',
      ].join('; '),
    );
    return {
      machineId: '',
      state: 'connected',
      checkedAt,
      homeDir: out.match(/^HOME=(.*)$/m)?.[1]?.trim(),
      claudeInstalled: /^CLAUDE=1$/m.test(out),
      codexInstalled: /^CODEX=1$/m.test(out),
    };
  } catch (error) {
    const typed = toSSHConnectError(error, { host: draft.hostname || draft.alias || '', port: draft.port || 22 });
    return { machineId: '', state: 'error', error: typed.message, errorCode: typed.code, checkedAt };
  } finally {
    sshService.disconnect(key);
  }
}

// ─── Browsing ──────────────────────────────────────────────────────────────

async function browseLocal(dir?: string): Promise<{ path: string; parent?: string; entries: RemoteDirEntry[] }> {
  const target = path.resolve(expandTilde(dir?.trim() || '~'));
  const dirents = await fsp.readdir(target, { withFileTypes: true });
  const entries: RemoteDirEntry[] = [];
  for (const d of dirents) {
    if (d.name.startsWith('.')) continue;
    const full = path.join(target, d.name);
    let isDirectory = d.isDirectory();
    if (d.isSymbolicLink()) isDirectory = await fsp.stat(full).then((s) => s.isDirectory(), () => false);
    const isGitRepo = isDirectory ? await fsp.access(path.join(full, '.git')).then(() => true, () => false) : undefined;
    entries.push({ name: d.name, path: full, isDirectory, ...(isDirectory ? { isGitRepo } : {}) });
    if (entries.length >= MAX_BROWSE_ENTRIES) break;
  }
  entries.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
  const parent = path.dirname(target);
  return { path: target, ...(parent !== target ? { parent } : {}), entries };
}

async function browseRemote(machine: Machine, dir?: string): Promise<{ path: string; parent?: string; entries: RemoteDirEntry[] }> {
  const home = await ensureHomeDir(machine);
  let target = dir?.trim() || home;
  if (target === '~') target = home;
  else if (target.startsWith('~/')) target = `${home}/${target.slice(2)}`;
  if (!target.startsWith('/')) throw new Error(`Path must be absolute: ${target}`);
  target = path.posix.normalize(target);
  // One round trip: canonical cwd, then "<type>\t<name>" per entry (g = git repo dir).
  const command = [
    `cd ${quote(target)} || exit 66`,
    'pwd -P',
    'echo ___ENTRIES___',
    `ls -1Ap 2>/dev/null | head -n ${MAX_BROWSE_ENTRIES} | while IFS= read -r e; do`,
    '  case "$e" in */) n="${e%/}"; if [ -e "$n/.git" ]; then printf "g\\t%s\\n" "$n"; else printf "d\\t%s\\n" "$n"; fi ;;',
    '  *) printf "f\\t%s\\n" "$e" ;; esac',
    'done',
  ].join('\n');
  let out: string;
  try {
    out = await runOnMachine(machine, command);
  } catch (error) {
    throw new Error(`Cannot list ${target} on ${machine.displayName}: ${error instanceof Error ? error.message.trim() : error}`);
  }
  const [head, body = ''] = out.split('___ENTRIES___');
  const cwd = head.trim().split('\n').pop() || target;
  const entries: RemoteDirEntry[] = [];
  for (const line of body.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 1) continue;
    const kind = line.slice(0, tab);
    const name = line.slice(tab + 1);
    if (!name || name.startsWith('.')) continue;
    const isDirectory = kind === 'd' || kind === 'g';
    entries.push({
      name,
      path: cwd === '/' ? `/${name}` : `${cwd}/${name}`,
      isDirectory,
      ...(isDirectory ? { isGitRepo: kind === 'g' } : {}),
    });
  }
  entries.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
  return { path: cwd, ...(cwd !== '/' ? { parent: path.posix.dirname(cwd) } : {}), entries };
}

// ─── Backfill ──────────────────────────────────────────────────────────────

async function resolveAllAliases(): Promise<ResolvedSshAlias[]> {
  const aliases = listHostAliases();
  const settled = await Promise.allSettled(aliases.map((a) => resolveAlias(a)));
  return settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
}

let aliasCache: { at: number; value: Promise<ResolvedSshAlias[]> } | null = null;
function cachedAliases(): Promise<ResolvedSshAlias[]> {
  if (!aliasCache || Date.now() - aliasCache.at > 5 * 60 * 1000) {
    aliasCache = { at: Date.now(), value: resolveAllAliases().catch(() => []) };
  }
  return aliasCache.value;
}

export async function runWorkspaceBackfill(opts: { resyncExternal?: boolean } = {}): Promise<{ projectsAdded: number; projectsPinned: number }> {
  const store = sessionStore();
  const stored = Object.values((store.get('sessions', {}) || {}) as Record<string, Session>);
  const discovered = Object.values((store.get('discoveredSessions', {}) || {}) as Record<string, Session>);
  const pruned = SessionService.prunedSessionsForBackfill;
  const settings = settingsStore();
  const byHost = (settings.get('sshConfigsByHost') || {}) as Record<string, SavedSSHConfig>;
  const last = settings.get('lastSSHConfig') as SavedSSHConfig | null;
  const starred = (settings.get('starredProjects') || []) as StarredProject[];
  const result = await workspaceRegistry.backfill({
    sessions: [...stored, ...discovered, ...pruned].filter((s): s is Session => !!s && typeof s === 'object'),
    savedSshConfigs: [...Object.values(byHost), ...(last ? [last] : [])],
    starredProjects: Array.isArray(starred) ? starred : [],
    aliases: await cachedAliases(),
    externalProjects: await readCodexProjects(),
    resyncExternal: opts.resyncExternal,
  });
  if (result.machinesAdded.length || result.projectsAdded.length || result.projectsPinned.length) {
    console.log(
      `[Workspace] Backfill: +${result.machinesAdded.length} machines, +${result.projectsAdded.length} projects, ${result.projectsPinned.length} pinned`,
    );
  }
  // Chats inside the imported Codex projects (throttled, runs in the background).
  if (!opts.resyncExternal) scheduleCodexThreadImport();
  return { projectsAdded: result.projectsAdded.length, projectsPinned: result.projectsPinned.length };
}

let backfillTimer: NodeJS.Timeout | null = null;
function scheduleBackfill(delayMs = 1500): void {
  if (backfillTimer) clearTimeout(backfillTimer);
  backfillTimer = setTimeout(() => {
    backfillTimer = null;
    runWorkspaceBackfill().catch((error) => console.error('[Workspace] Backfill failed:', error));
  }, delayMs);
}

// ─── Chat creation ─────────────────────────────────────────────────────────

async function currentBranch(repoPath: string): Promise<string> {
  try {
    const git = simpleGit(repoPath);
    if (!(await git.checkIsRepo())) return 'main';
    const branch = (await git.revparse(['--abbrev-ref', 'HEAD'])).trim();
    return branch && branch !== 'HEAD' ? branch : 'HEAD';
  } catch {
    return 'main';
  }
}

/** Remote worktree script. Contract with runWorktreeScript: last stdout line = cwd. */
export function buildRemoteWorktreeScript(projectPath: string, baseBranch: string | undefined, id8: string): string {
  const base = baseBranch?.trim() || 'HEAD';
  if (!/^[A-Za-z0-9._/@^~-]+$/.test(base) || base.startsWith('-')) throw new Error(`Invalid base branch: ${base}`);
  const wt = `"$HOME/.claudette/worktrees/${getPathHash(projectPath)}/wt-${id8}"`;
  return [
    `mkdir -p "$HOME/.claudette/worktrees/${getPathHash(projectPath)}"`,
    `git -C ${quoteRemotePath(projectPath)} worktree add ${wt} -b ${quote(`build/${id8}`)} ${quote(base)} >&2`,
    `cd ${wt}`,
    'pwd',
  ].join(' && ');
}

async function createChatInProject(opts: CreateChatInProjectOptions, sender?: Electron.WebContents): Promise<Session> {
  if (!opts?.projectId) throw new Error('projectId is required');
  const project = workspaceRegistry.getProject(opts.projectId);
  if (!project) throw new Error(`Unknown project: ${opts.projectId}`);
  const machine = workspaceRegistry.getMachine(project.machineId);
  if (!machine) throw new Error(`Project "${project.name}" belongs to a removed machine`);
  const isCaptain = opts.role === 'captain';
  // Captain-only fields: a mission Captain's scope, and the crew link of a chat a Captain starts.
  const captainFields = {
    ...(isCaptain ? { role: 'captain' as const } : {}),
    ...(isCaptain && opts.captainScope === 'crew' ? { captainScope: 'crew' as const } : {}),
    ...(!isCaptain && opts.captainSessionId ? { captainSessionId: opts.captainSessionId } : {}),
  };
  const name = opts.name?.trim() || (isCaptain ? `Captain · ${project.name}` : 'New chat');
  // The Captain always runs in the project folder itself, never a worktree.
  const runMode = isCaptain ? 'local' : (opts.runMode ?? project.runMode ?? 'local');
  const model = opts.model || (isCaptain ? undefined : project.lastModel);

  if (machine.kind === 'agentrun') {
    if (!project.repo || !opts.harness) throw new Error('Choose a repository and an AgentRun harness.');
    if (isCaptain || opts.captainSessionId || opts.runMode === 'worktree' || opts.baseBranch) {
      throw new Error('AgentRun projects do not support Captains or worktrees.');
    }
    const chat = await createAgentRunSession({
      serverId: serverIdFor(machine), name, repo: project.repo, harness: opts.harness, model: opts.model,
      box: opts.box, payer: opts.payer, confirmUnknownPayer: opts.confirmUnknownPayer,
      clientTools: opts.clientTools,
    }, project, sender);
    workspaceRegistry.touchProject(project.id, { lastModel: opts.model });
    return chat;
  }
  if (!project.path) throw new Error('This project has no folder.');
  let session: Session;
  if (machine.id === LOCAL_MACHINE_ID) {
    const exists = await fsp.stat(project.path).then((s) => s.isDirectory(), () => false);
    if (!exists) throw new Error(`Folder not found: ${project.path}`);
    const branch = opts.baseBranch?.trim() || (await currentBranch(project.path));
    session = await createLocalSession({
      name,
      repoPath: project.path,
      branch,
      createWorktree: runMode === 'worktree',
      ...(runMode === 'worktree' ? { worktreeBranchPrefix: 'build/' } : {}),
      machineId: machine.id,
      projectId: project.id,
      projectName: project.name,
      model,
      ...captainFields,
    });
  } else {
    const base = await resolveMachineEndpoint(machine);
    const syncDue =
      machine.syncSettings !== false &&
      Date.now() - (machine.lastSettingsSyncAt || 0) > SETTINGS_SYNC_INTERVAL_MS;
    const sshConfig: SSHConfig = {
      ...base,
      remoteWorkdir: project.path,
      machineId: machine.id,
      syncSettings: syncDue,
      ...(runMode === 'worktree'
        ? { worktreeScript: buildRemoteWorktreeScript(project.path, opts.baseBranch, uuid().replace(/-/g, '').slice(0, 8)) }
        : {}),
    };
    workspaceRegistry.setStatus(machine.id, 'connecting');
    session = await createSshSession({
      name,
      sshConfig,
      machineId: machine.id,
      projectId: project.id,
      projectName: project.name,
      model,
      ...captainFields,
      preserveName: true,
      onConnected: () => {
        workspaceRegistry.setStatus(machine.id, 'connected');
        if (syncDue) workspaceRegistry.markSettingsSynced(machine.id);
      },
      onConnectError: (_s, error) => {
        workspaceRegistry.setStatus(machine.id, 'error', toSSHConnectError(error, sshConfig).message);
      },
    });
  }
  if (!isCaptain) workspaceRegistry.touchProject(project.id, { lastModel: opts.model });
  return session;
}

// ─── New-chat worktree (before the first turn) ─────────────────────────────

const BRANCH_LIST_LIMIT = 200;
const SAFE_BRANCH = /^[A-Za-z0-9._/@+-]+$/;

function storedChat(sessionId: string): Session {
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('sessionId is required');
  const session = sessionStore().get(`sessions.${sessionId}`) as Session | undefined;
  if (!session || session.id !== sessionId) throw new Error('Chat not found');
  if (sessionBackend(session) === 'agentrun') {
    throw new Error('AgentRun chats do not support local or SSH branches and worktrees.');
  }
  return session;
}

function chatRuntimeSshConfig(session: Session): SSHConfig {
  const config = session.sshConfig as SSHConfig;
  const passphrase = machineSecrets.getForConfig(config);
  return passphrase ? { ...config, passphrase } : config;
}

/** Local branches of the chat's repository, newest commit first. */
async function listChatBranches(sessionId: string): Promise<ChatBranchList> {
  const session = storedChat(sessionId);
  const format = ['for-each-ref', '--sort=-committerdate', `--count=${BRANCH_LIST_LIMIT}`, '--format=%(refname:short)', 'refs/heads'];
  let lines: string[];
  let current: string | undefined;
  if (session.sshConfig) {
    const repo = session.repoPath || session.sshConfig.remoteWorkdir;
    if (!repo) return { branches: [] };
    const quoted = quoteRemotePath(repo);
    const out = await sshService.runRemoteCommand(
      sessionId,
      chatRuntimeSshConfig(session),
      `git -C ${quoted} symbolic-ref --quiet --short HEAD 2>/dev/null; echo __BUILD_BRANCHES__; git -C ${quoted} ${format.map(quoteRemotePath).join(' ')}`,
    );
    const [head, rest = ''] = out.split('__BUILD_BRANCHES__');
    current = head.trim().split('\n').pop()?.trim() || undefined;
    lines = rest.split('\n');
  } else {
    const repo = session.repoPath || session.worktreePath;
    if (!repo) return { branches: [] };
    const git = simpleGit(repo);
    current = (await git.raw(['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '')).trim() || undefined;
    lines = (await git.raw(format)).split('\n');
  }
  const branches = lines.map((l) => l.trim()).filter((l) => l && SAFE_BRANCH.test(l));
  return { branches, current };
}

/**
 * Turn a fresh project chat into a worktree chat before its first turn:
 * a new `build/<id8>` branch from baseBranch (default: the repo's current HEAD).
 */
async function prepareChatWorktree(sessionId: string, baseBranch?: string): Promise<Session> {
  const session = storedChat(sessionId);
  if (session.role === 'captain') throw new Error('The Captain always runs in the project folder.');
  if (session.isWorktree) return session;
  const started = Boolean(
    hasStartedSdkSession(session.sdkSessionId)
      || hasStartedSdkSession(sessionStore().get(`sdkSessionMappings.${sessionId}`) as string | undefined)
      || transcriptService.loadMessages(sessionId, 1).length,
  );
  if (started) throw new Error('This chat has already started; a worktree can only be chosen before the first message.');
  const base = baseBranch?.trim() || undefined;
  if (base && (!SAFE_BRANCH.test(base) || base.startsWith('-'))) throw new Error(`Invalid branch: ${base}`);
  const id8 = sessionId.replace(/-/g, '').slice(0, 8);

  let next: Session;
  if (session.sshConfig) {
    const source = session.repoPath || session.sshConfig.remoteWorkdir;
    if (!source) throw new Error('This chat has no project folder.');
    const created = await sshService.createRemoteWorktree(sessionId, chatRuntimeSshConfig(session), {
      branch: `build/${id8}`,
      ...(base ? { baseRef: base } : {}),
      rootPath: `~/.claudette/worktrees/${getPathHash(source)}`,
    });
    sshService.setConnectionWorkdir(sessionId, created.workingDirectory);
    next = {
      ...session,
      repoPath: created.repositoryPath,
      parentRepoPath: created.repositoryPath,
      worktreePath: created.workingDirectory,
      branch: created.branch,
      isWorktree: true,
      sshConfig: { ...session.sshConfig, remoteWorkdir: created.workingDirectory },
    };
  } else {
    const repo = session.repoPath || session.worktreePath;
    if (!repo) throw new Error('This chat has no project folder.');
    const checkout = await createLocalWorktreeCheckout({
      repoPath: repo,
      baseBranch: base || (await currentBranch(repo)),
      sessionId,
      branchPrefix: 'build/',
    });
    if (!checkout) throw new Error(`${repo} is not a Git repository.`);
    next = {
      ...session,
      worktreePath: checkout.worktreePath,
      parentRepoPath: checkout.parentRepoPath,
      branch: checkout.branch || base || session.branch,
      isWorktree: true,
      ...(checkout.worktreeInstructions
        ? { worktreeInstructions: checkout.worktreeInstructions, worktreeInstructionsSent: false }
        : {}),
    };
  }
  // Re-read: the chat may have been renamed while git ran.
  const latest = storedChat(sessionId);
  const merged: Session = {
    ...latest,
    repoPath: next.repoPath,
    parentRepoPath: next.parentRepoPath,
    worktreePath: next.worktreePath,
    branch: next.branch,
    isWorktree: true,
    ...(next.sshConfig ? { sshConfig: next.sshConfig } : {}),
    ...(next.worktreeInstructions ? { worktreeInstructions: next.worktreeInstructions, worktreeInstructionsSent: false } : {}),
  };
  sessionStore().set(`sessions.${sessionId}`, merged);
  console.log(`[Workspace] Chat ${sessionId.substring(0, 8)} now runs in worktree ${merged.worktreePath} (${merged.branch})`);
  return merged;
}

// ─── Registration ──────────────────────────────────────────────────────────

export function registerWorkspaceHandlers(ipcMain: IpcMain): void {
  // Phase 0: get passphrases out of claudette-sessions before anything else.
  try {
    migrateSessionPassphrases(sessionStore());
  } catch (error) {
    console.error('[Workspace] Passphrase migration failed:', error);
  }

  workspaceRegistry.configure({
    broadcast: (snapshot) => broadcast(WORKSPACE_CHANNELS.CHANGED, snapshot),
    liveEndpoints: () => sshService.getConnectedEndpoints(),
  });
  // Mirror existing servers before the first snapshot, including sign-ins
  // and changes made through the older AgentRun IPC surface.
  const syncServers = () => workspaceRegistry.syncAgentRunServers(agentRunServersService.list());
  syncServers();
  agentRunServersService.subscribe(syncServers);
  configureCodexThreadImport({ resolveEndpoint: resolveMachineEndpoint });

  // Backfill at startup and after each session discovery pass (debounced).
  scheduleBackfill(2000);
  sessionDiscoveryEvents.on('discovered', () => scheduleBackfill());

  ipcMain.handle(WORKSPACE_CHANNELS.SNAPSHOT, () => workspaceRegistry.snapshot());
  ipcMain.handle(WORKSPACE_CHANNELS.REFRESH_FROM_CODEX, async () => {
    const result = await runWorkspaceBackfill({ resyncExternal: true });
    await importCodexThreadsNow();
    console.log(`[Workspace] Refresh from Codex: +${result.projectsAdded} projects, ${result.projectsPinned} pinned`);
    return result;
  });

  // Machines
  ipcMain.handle(WORKSPACE_CHANNELS.MACHINES_DISCOVER, async () => {
    aliasCache = null;
    return workspaceRegistry.discover(await cachedAliases());
  });

  ipcMain.handle(WORKSPACE_CHANNELS.MACHINES_ADD_DISCOVERED, async (_e, aliases: string[]) => {
    if (!Array.isArray(aliases) || !aliases.every((a) => typeof a === 'string')) throw new Error('aliases must be a string[]');
    const resolved = await Promise.all(aliases.map((a) => resolveAlias(a)));
    const machines = workspaceRegistry.addDiscovered(resolved);
    scheduleBackfill(200); // map legacy sessions onto the new machines
    return machines;
  });

  ipcMain.handle(WORKSPACE_CHANNELS.MACHINES_ADD, async (_e, draft: MachineDraft) => {
    if (draft.kind === 'agentrun') {
      const server = await agentRunServersService.add(draft.serverUrl || '', draft.displayName);
      return savedMachine(server.id);
    }
    const machine = workspaceRegistry.addMachine(draft);
    scheduleBackfill(200);
    return machine;
  });

  ipcMain.handle(WORKSPACE_CHANNELS.MACHINES_UPDATE, async (_e, id: string, patch: Partial<MachineDraft>) => {
    const machine = workspaceRegistry.getMachine(id);
    if (machine?.kind === 'agentrun') {
      const server = await agentRunServersService.update(
        serverIdFor(machine), patch.serverUrl ?? machine.serverUrl ?? '', patch.displayName ?? machine.displayName,
      );
      return savedMachine(server.id);
    }
    return workspaceRegistry.updateMachine(id, patch || {});
  });

  ipcMain.handle(WORKSPACE_CHANNELS.MACHINES_REMOVE, (_e, id: string) => {
    const machine = workspaceRegistry.getMachine(id);
    if (machine?.kind === 'agentrun') return agentRunServersService.remove(serverIdFor(machine));
    const removed = workspaceRegistry.removeMachine(id);
    sshService.disconnect(poolKey(id));
    if (removed) machineSecrets.forget([removed.id, ...removed.legacyKeys]);
  });

  ipcMain.handle(WORKSPACE_CHANNELS.MACHINES_TEST, async (_e, idOrDraft: string | MachineDraft) => {
    if (typeof idOrDraft === 'string') {
      if (idOrDraft === LOCAL_MACHINE_ID) {
        return { machineId: LOCAL_MACHINE_ID, state: 'connected', checkedAt: Date.now() } satisfies MachineStatus;
      }
      const machine = workspaceRegistry.getMachine(idOrDraft);
      if (!machine) throw new Error(`Unknown machine: ${idOrDraft}`);
      if (machine.kind === 'agentrun') return refreshAgentRun(machine);
      return probeMachine(machine, true);
    }
    if (!idOrDraft || typeof idOrDraft !== 'object') throw new Error('Expected a machine id or draft');
    return probeDraft(idOrDraft);
  });

  ipcMain.handle(WORKSPACE_CHANNELS.MACHINES_CONNECT, async (_e, id: string): Promise<MachineStatus> => {
    if (id === LOCAL_MACHINE_ID) return { machineId: id, state: 'connected', checkedAt: Date.now() };
    const machine = workspaceRegistry.getMachine(id);
    if (!machine) throw new Error(`Unknown machine: ${id}`);
    if (machine.kind === 'agentrun') return refreshAgentRun(machine);
    sshService.disconnect(poolKey(id)); // Reconnect = fresh connection
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { homeDir: _h, claudeInstalled: _c, codexInstalled: _x, ...status } = await probeMachine(machine, false);
    return status;
  });

  ipcMain.handle(WORKSPACE_CHANNELS.MACHINES_BROWSE, async (_e, machineId: string, dir?: string) => {
    if (machineId === LOCAL_MACHINE_ID) return browseLocal(dir);
    const machine = workspaceRegistry.getMachine(machineId);
    if (!machine) throw new Error(`Unknown machine: ${machineId}`);
    return browseRemote(machine, dir);
  });

  ipcMain.handle(
    WORKSPACE_CHANNELS.MACHINES_SET_PASSPHRASE,
    (_e, id: string, passphrase: string, remember: boolean) => {
      const machine = workspaceRegistry.getMachine(id);
      if (!machine) throw new Error(`Unknown machine: ${id}`);
      assertSshMachine(machine);
      if (typeof passphrase !== 'string' || !passphrase) throw new Error('Passphrase is required');
      const keys = [
        machine.id,
        ...machine.legacyKeys,
        ...(machine.username && machine.hostname ? secretKeysForConfig({ host: machine.hostname, username: machine.username }) : []),
      ];
      const stored = machineSecrets.set(keys, passphrase, remember === true);
      if (remember && !stored) {
        console.warn(`[Workspace] safeStorage unavailable; passphrase for ${id} kept in memory only`);
      }
    },
  );

  // Projects
  ipcMain.handle(WORKSPACE_CHANNELS.PROJECTS_PICK_LOCAL, async (): Promise<Project | null> => {
    const win = BrowserWindow.getFocusedWindow();
    const options: Electron.OpenDialogOptions = {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Add Project Folder',
      buttonLabel: 'Add Project',
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return null;
    return workspaceRegistry.addProject({ machineId: LOCAL_MACHINE_ID, path: result.filePaths[0] });
  });

  ipcMain.handle(WORKSPACE_CHANNELS.PROJECTS_ADD, async (_e, input: AddProjectInput) => {
    if (!input?.machineId) throw new Error('machineId is required');
    const machine = workspaceRegistry.getMachine(input.machineId);
    // Canonicalise '~' against the real remote $HOME when we can reach it.
    if (machine?.kind === 'ssh' && !machine.homeDir && input.path?.startsWith('~')) {
      await ensureHomeDir(machine).catch(() => undefined);
    }
    return workspaceRegistry.addProject(input);
  });

  ipcMain.handle(WORKSPACE_CHANNELS.PROJECTS_UPDATE, (_e, id: string, patch: ProjectPatch) => {
    const project = workspaceRegistry.updateProject(id, patch || {});
    if (patch?.captainModel !== undefined) captainService.syncCaptainModel(project);
    return project;
  });

  ipcMain.handle(WORKSPACE_CHANNELS.PROJECTS_REMOVE, (_e, id: string) => {
    workspaceRegistry.removeProject(id);
  });

  ipcMain.handle(WORKSPACE_CHANNELS.PROJECTS_MOVE, (
    _e,
    id: string,
    beforeId: string | null,
    opts?: { order?: unknown; pinned?: unknown },
  ) => {
    const order = Array.isArray(opts?.order) ? opts!.order.filter((x): x is string => typeof x === 'string') : undefined;
    const pinned = typeof opts?.pinned === 'boolean' ? opts.pinned : undefined;
    workspaceRegistry.moveProject(id, beforeId ?? null, { order, pinned });
  });

  ipcMain.handle(WORKSPACE_CHANNELS.PROJECTS_REVEAL, async (_e, id: string) => {
    const project = workspaceRegistry.getProject(id);
    if (project?.repo) throw new Error('AgentRun repositories cannot be opened in Finder.');
    if (!project?.path || project.machineId !== LOCAL_MACHINE_ID) return;
    const error = await shell.openPath(project.path);
    if (error) throw new Error(error);
  });

  // Chats
  ipcMain.handle(WORKSPACE_CHANNELS.CHAT_CREATE_IN_PROJECT, (_e, opts: CreateChatInProjectOptions) =>
    // The renderer can't mint Captains or crew links: those come from captainService only.
    createChatInProject({ ...opts, role: undefined, captainScope: undefined, captainSessionId: undefined }, _e.sender),
  );
  ipcMain.handle(WORKSPACE_CHANNELS.CHAT_LIST_BRANCHES, (_e, sessionId: string) => listChatBranches(sessionId));
  ipcMain.handle(WORKSPACE_CHANNELS.CHAT_PREPARE_WORKTREE, (_e, sessionId: string, baseBranch?: string) =>
    prepareChatWorktree(sessionId, baseBranch),
  );

  // Captains: the project's own (created on first open) and mission Captains (started by hand).
  captainService.configureCreator({
    createCaptainChat: (projectId, model, opts) => createChatInProject({
      projectId, model, role: 'captain',
      ...(opts?.scope === 'crew' ? { captainScope: 'crew' as const } : {}),
      ...(opts?.name ? { name: opts.name } : {}),
    }),
    createChat: (opts) => createChatInProject({ ...opts, role: undefined, captainScope: undefined }),
  });
  // Build HQ: boss-level MCP tools for ChatGPT's Dot (Q), served on 127.0.0.1.
  buildHq.start().catch((error) => console.warn('[BuildHQ] start failed:', error));
  ipcMain.handle(WORKSPACE_CHANNELS.CAPTAIN_MESSAGES_LIST, (_e, projectId: string) =>
    (typeof projectId === 'string' && projectId ? agentBus.list(projectId) : []),
  );
  ipcMain.on(WORKSPACE_CHANNELS.CAPTAIN_DELIVER_ACK, (_e, id: unknown, state: unknown, error?: unknown) => {
    if (typeof id !== 'string' || (state !== 'delivered' && state !== 'queued' && state !== 'failed')) return;
    agentBus.ack(id, state, typeof error === 'string' ? error.slice(0, 500) : undefined);
  });
  ipcMain.handle(WORKSPACE_CHANNELS.CAPTAIN_ENSURE, (_e, projectId: string) => {
    if (typeof projectId !== 'string' || !projectId) throw new Error('projectId is required');
    return captainService.ensureCaptain(projectId);
  });
  ipcMain.handle(WORKSPACE_CHANNELS.CAPTAIN_PROMOTE, (_e, sessionId: string) => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('sessionId is required');
    return captainService.promoteToCaptain(sessionId);
  });
  ipcMain.handle(WORKSPACE_CHANNELS.CAPTAIN_DEMOTE, (_e, sessionId: string) => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('sessionId is required');
    return captainService.demoteCaptain(sessionId);
  });
  ipcMain.handle(WORKSPACE_CHANNELS.CAPTAIN_START, (_e, projectId: string, opts?: StartCaptainOptions) => {
    if (typeof projectId !== 'string' || !projectId) throw new Error('projectId is required');
    return captainService.startCaptain(projectId, {
      ...(typeof opts?.name === 'string' ? { name: opts.name } : {}),
      ...(typeof opts?.model === 'string' ? { model: opts.model } : {}),
    });
  });
}
