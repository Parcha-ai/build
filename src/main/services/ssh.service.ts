import { skillDescription } from './skill-description';
import { REMOTE_SESSION_SCAN, parseRemoteSessionScan, RemoteSessionScanResult } from './remote-session-scan';
import { Client, ClientChannel, ConnectConfig, utils as ssh2Utils } from 'ssh2';
import { Readable, Writable, PassThrough } from 'stream';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { BrowserWindow } from 'electron';
import type { ParableSubscriptionStatus, ParableVendor, SSHConfig, RemoteWorktreeConfig } from '../../shared/types';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import { REMOTE_DETACHED_BRIDGE_SCRIPT } from './remote-bridge-script';
import { filterRemoteClaudeEnvironment } from '../utils/remote-claude-env';
import { filterParableClaudeArguments } from '../utils/parable-claude-args';
import {
  MCP_REMOTE_AUTH_DIR_NAME,
  ensurePinnedMcpRemoteAuthDirectory,
} from '../utils/mcp-remote-auth';
import { normalizeRemoteWorkdir } from '../../shared/utils/remote-workdir';
import { buildRemoteWorktreeCommand, parseRemoteWorktreeResult, type RemoteWorktreeResult } from './remote-worktree';
import { machineSecrets } from './machine-secrets.service';
import { APP_NAME } from '../../shared/constants/brand';

// ─── Connection config (auth) ───────────────────────────────────────────────

export type SSHConnectErrorCode =
  | 'auth-failed'
  | 'passphrase-required'
  | 'no-credentials'
  | 'key-unreadable'
  | 'proxy-unsupported'
  | 'refused'
  | 'host-not-found'
  | 'timeout'
  | 'unknown';

/** Typed SSH connection failure. `code` lets the UI react (e.g. prompt for a passphrase). */
export class SSHConnectError extends Error {
  readonly code: SSHConnectErrorCode;
  constructor(code: SSHConnectErrorCode, message: string) {
    super(message);
    this.name = 'SSHConnectError';
    this.code = code;
  }
}

const expandHomePath = (p: string): string =>
  p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;

function resolveAgentSocket(config: SSHConfig): string | undefined {
  const candidate = config.agentSocket || process.env.SSH_AUTH_SOCK;
  if (!candidate || candidate.toLowerCase() === 'none') return undefined;
  const socketPath = expandHomePath(candidate);
  try {
    return fs.existsSync(socketPath) ? socketPath : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Build the ssh2 ConnectConfig for an SSHConfig. Single source of truth for
 * all connect sites.
 *
 * - Fills a missing passphrase from machine-secrets (passphrases are never persisted).
 * - authMethod 'agent' (or no privateKeyPath): authenticate through
 *   agentSocket (IdentityAgent) or $SSH_AUTH_SOCK.
 * - Key auth: reads the key; the agent is added as a fallback. An encrypted key
 *   without a passphrase falls back to the agent, else throws 'passphrase-required'.
 */
export function buildConnectConfig(config: SSHConfig, extra: Partial<ConnectConfig> = {}): ConnectConfig {
  const filled = machineSecrets.fillPassphrase(config);
  const agent = resolveAgentSocket(filled);
  const connectConfig: ConnectConfig = {
    host: filled.host,
    port: filled.port || 22,
    username: filled.username,
    ...extra,
  };

  const keyPath = filled.privateKeyPath?.trim() ? expandHomePath(filled.privateKeyPath.trim()) : undefined;
  if (filled.authMethod !== 'agent' && keyPath) {
    let privateKey: Buffer | undefined;
    try {
      privateKey = fs.readFileSync(keyPath);
    } catch {
      if (!agent) throw new SSHConnectError('key-unreadable', `Cannot read private key: ${filled.privateKeyPath}`);
      console.warn(`[SSH] Cannot read ${filled.privateKeyPath}; falling back to ssh-agent`);
    }
    if (privateKey) {
      const parsed = ssh2Utils.parseKey(privateKey, filled.passphrase);
      if (parsed instanceof Error) {
        const needsPassphrase = /passphrase|encrypted/i.test(parsed.message);
        if (agent) {
          console.warn(`[SSH] Key ${filled.privateKeyPath} unusable (${parsed.message}); using ssh-agent`);
        } else if (needsPassphrase) {
          throw new SSHConnectError(
            filled.passphrase ? 'auth-failed' : 'passphrase-required',
            filled.passphrase
              ? `Wrong passphrase for ${filled.privateKeyPath}`
              : `The key ${filled.privateKeyPath} is passphrase-protected. Enter its passphrase or add it to ssh-agent.`,
          );
        } else {
          throw new SSHConnectError('key-unreadable', `Cannot parse private key ${filled.privateKeyPath}: ${parsed.message}`);
        }
      } else {
        connectConfig.privateKey = privateKey;
        if (filled.passphrase) connectConfig.passphrase = filled.passphrase;
      }
    }
  }

  if (agent) connectConfig.agent = agent;
  if (!connectConfig.privateKey && !connectConfig.agent) {
    throw new SSHConnectError(
      'no-credentials',
      filled.authMethod === 'agent' || !keyPath
        ? 'No SSH agent is available. Start ssh-agent (or set IdentityAgent) or choose an identity file.'
        : `No usable credentials for ${filled.username}@${filled.host}.`,
    );
  }
  return connectConfig;
}

/** Map a raw ssh2/socket error to a typed SSHConnectError with a readable message. */
export function toSSHConnectError(error: unknown, config: Pick<SSHConfig, 'host' | 'port'>): SSHConnectError {
  if (error instanceof SSHConnectError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const level = (error as { level?: string } | null)?.level;
  if (level === 'client-authentication' || /authentication|All configured authentication methods failed/i.test(message)) {
    return new SSHConnectError('auth-failed', 'Authentication failed. Check the username, identity file, passphrase or ssh-agent keys.');
  }
  if (/ECONNREFUSED/.test(message)) return new SSHConnectError('refused', `Connection refused. Is SSH running on ${config.host}:${config.port || 22}?`);
  if (/ENOTFOUND|EAI_AGAIN/.test(message)) return new SSHConnectError('host-not-found', `Host not found: ${config.host}`);
  if (/ETIMEDOUT|timeout|Timed out/i.test(message)) return new SSHConnectError('timeout', `Connection timed out. Check if ${config.host} is reachable.`);
  return new SSHConnectError('unknown', message);
}

const ANSI_ESCAPE = String.fromCharCode(27);
const ANSI_COLOR_CODE_RE = new RegExp(`${ANSI_ESCAPE}\\[[0-9;]*m`, 'g');
const LEGACY_BUNDLED_ADHD_SKILL_SHA256 = '944ddb6a03cdbeff392d81f26f4486f3f20e23285c37bed2e50f1eb9c9b089ca';
const DETACHED_EXIT_POLL_MS = 3_000;

/**
 * Interface matching the Claude Agent SDK's SpawnedProcess
 * Used to wrap SSH exec channels for remote Claude Code execution
 */
export interface SpawnedProcess {
  stdin: Writable;
  stdout: Readable;
  readonly killed: boolean;
  readonly exitCode: number | null;
  /** Remote bridge directory, when this process uses the detached SSH bridge. */
  readonly remoteBridgeJobDir?: string;
  kill(signal: NodeJS.Signals): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  once(event: 'error', listener: (error: Error) => void): void;
  off(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  off(event: 'error', listener: (error: Error) => void): void;
}

/**
 * SDK's spawn options passed to spawnClaudeCodeProcess hook
 */
export interface SDKSpawnOptions {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string | undefined>;
  signal: AbortSignal;
}

interface RemoteCommandProcessOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  closeStdinOnEnd?: boolean;
  /** Persistent harness turns must never degrade to connection-owned SSH exec. */
  requireDetached?: boolean;
  /** Stable harness identifier for recovery when `command` is a shell wrapper. */
  recoveryCommand?: string;
}

/**
 * Remove Claude SDK arguments that are only valid on the desktop host before
 * launching the globally installed Claude CLI on an SSH host.
 *
 * `--mcp-config` is an option/value pair. Filtering only its JSON value (which
 * commonly contains local node_modules paths) leaves a bare flag behind and
 * makes the remote CLI consume the following option as its value, then exit.
 * Remote MCP configuration is synchronized separately, so remove the pair
 * atomically, including the `--mcp-config=...` spelling.
 */
export function filterRemoteClaudeArguments(args: string[]): string[] {
  const filtered: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === '--mcp-config') {
      const safeConfig = filterRemoteMcpConfig(args[index + 1]);
      index += 1;
      if (safeConfig) filtered.push('--mcp-config', safeConfig);
      continue;
    }
    if (arg.startsWith('--mcp-config=')) {
      const safeConfig = filterRemoteMcpConfig(arg.slice('--mcp-config='.length));
      if (safeConfig) filtered.push(`--mcp-config=${safeConfig}`);
      continue;
    }

    // The SDK may prepend its local CLI executable. The remote process uses
    // the globally installed `claude` command instead.
    if (arg.includes('claude-agent-sdk') || arg.includes('cli.js') || arg.includes('node_modules')) {
      console.log('[SSH Service] Filtering out local CLI path from args:', arg);
      continue;
    }

    filtered.push(arg);
  }

  return filtered;
}

const REMOTE_LOOPBACK_MCP_BRIDGES = new Set(['claudette-design', 'build-captain']);

function filterRemoteMcpConfig(rawConfig?: string): string | undefined {
  if (!rawConfig) return undefined;
  try {
    const parsed = JSON.parse(rawConfig) as { mcpServers?: Record<string, unknown> };
    const safeServers: Record<string, unknown> = {};
    for (const [name, rawServer] of Object.entries(parsed.mcpServers || {})) {
      const server = rawServer as { type?: string; url?: string; command?: string; args?: unknown; env?: unknown };
      // Build's own loopback HTTP bridges, reverse-tunnelled to the remote host
      // (Design mode, the Project Captain's tools).
      const isLoopbackBridge = REMOTE_LOOPBACK_MCP_BRIDGES.has(name)
        && server.type === 'http'
        && /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(server.url || '');
      const args = Array.isArray(server.args) && server.args.every((arg) => typeof arg === 'string')
        ? server.args as string[]
        : [];
      const isPinnedRemoteWrapper = server.type === 'stdio'
        && server.command === 'npx'
        && args[0] === '-y'
        && args[1] === 'mcp-remote@0.1.38'
        && typeof args[2] === 'string'
        && /^https?:\/\//.test(args[2]);
      if (isLoopbackBridge || isPinnedRemoteWrapper) safeServers[name] = server;
    }
    return Object.keys(safeServers).length > 0
      ? JSON.stringify({ mcpServers: safeServers })
      : undefined;
  } catch {
    return undefined;
  }
}

// Bridge job commands that resumeRemoteTurn knows how to replay. Every harness
// spawned through the detached bridge survives disconnects; recovery
// additionally needs a stream parser for the command's stdout format.
// 'gemini' stays so in-flight jobs from the retired Gemini CLI harness can still be replayed.
const RECOVERABLE_BRIDGE_COMMANDS = new Set(['claude', 'codex', 'cursor', 'agy', 'gemini', 'opencode']);

interface DetachedRemoteBridgeConfig {
  jobDir: string;
  socketPath: string;
  logPath: string;
  exitPath: string;
  eofPath: string;
  pidPath: string;
  command: string;
  recoveryCommand?: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface DetachedRemoteBridgeJob {
  jobDir: string;
  socketPath: string;
  logPath: string;
  exitPath: string;
  eofPath: string;
  pidPath: string;
  pid?: string;
  command?: string;
  active: boolean;
  completed: boolean;
  recovered: boolean;
  idle: boolean;
  hasMetadata: boolean;
  hasExitFile: boolean;
  exitCode?: number | null;
  logBytes: number;
  updatedAt: number;
}

export interface AttachedDetachedRemoteProcess {
  process: SpawnedProcess;
  job: DetachedRemoteBridgeJob;
}

interface RemoteBridgeInstall {
  bridgePath: string;
  nodeCommand: string;
}


export interface SSHConnectionTestResult {
  success: boolean;
  error?: string;
  errorCode?: SSHConnectErrorCode;
  claudeCodeVersion?: string;
  hostname?: string;
  cliCapabilities?: RemoteCliCapabilities;
  setupWarning?: string;
  missingCliInstallCommands?: RemoteCliSetupCommand[];
}

export interface SSHConnectionInfo {
  client: Client;
  config: SSHConfig;
}

export interface RecoverableRemoteProcessOptions {
  closeAfter?: boolean;
}

interface RemoteBridgeLookupOptions {
  connectionSessionId?: string;
  throwOnError?: boolean;
}

export interface RemoteCliCapabilities {
  claude: boolean;
  codex: boolean;
  cursor: boolean;
  antigravity: boolean;
  opencode: boolean;
  prime: boolean;
}

export interface RemoteCliSetupCommand {
  harness: keyof RemoteCliCapabilities;
  label: string;
  command: string;
  docsUrl: string;
}

type RemoteCommandItem = { name: string; path: string; content: string; description?: string; scope: 'user' | 'project' };
type RemoteSkillItem = { name: string; path: string; content: string; description?: string; scope: 'user' | 'project' };
type RemoteAgentItem = { name: string; description: string; systemPrompt: string; disallowedTools?: string[]; scope: 'user' | 'project' };

const REMOTE_CLI_SETUP_COMMANDS: Record<keyof RemoteCliCapabilities, RemoteCliSetupCommand> = {
  claude: {
    harness: 'claude',
    label: 'Claude Code',
    command: 'npm install -g @anthropic-ai/claude-code',
    docsUrl: 'https://docs.anthropic.com/claude-code',
  },
  codex: {
    harness: 'codex',
    label: 'Codex',
    command: 'npm install -g @openai/codex',
    docsUrl: 'https://github.com/openai/codex',
  },
  cursor: {
    harness: 'cursor',
    label: 'Cursor Agent',
    command: 'curl https://cursor.com/install -fsS | bash',
    docsUrl: 'https://cursor.com/cli',
  },
  antigravity: {
    harness: 'antigravity',
    label: 'Antigravity CLI',
    command: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    docsUrl: 'https://antigravity.google/docs/install?tab=cli',
  },
  opencode: {
    harness: 'opencode',
    label: 'OpenCode',
    command: 'npm install -g opencode-ai',
    docsUrl: 'https://opencode.ai/docs',
  },
  prime: {
    harness: 'prime',
    label: 'Prime Agent',
    command: 'curl -fsSL https://app.primeintellect.ai/prime-agent/install.sh | sh',
    docsUrl: 'https://github.com/PrimeIntellect-ai/prime-agent',
  },
};

/**
 * Service for managing SSH connections and remote process execution
 */
export class SSHService {
  private sendParableSetupProgress(
    sessionId: string,
    status: 'running' | 'completed' | 'error',
    message: string,
    output?: string,
  ): void {
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send(IPC_CHANNELS.SSH_SETUP_PROGRESS, {
        sessionId,
        status,
        message,
        ...(output ? { output } : {}),
        ...(status === 'error' ? { error: message } : {}),
      });
    }
  }

  private connections: Map<string, SSHConnectionInfo> = new Map();
  private connectionTimeout = 30000; // 30 seconds

  // Performance optimization: Cache remote transcripts with TTL
  private sshTranscriptCache = new Map<string, {
    content: string;
    fetchedAt: number;
    sessionId: string;
  }>();
  private readonly SSH_CACHE_TTL = 5 * 60 * 1000; // 5 minutes
  private remoteCliCapabilitiesCache = new Map<string, {
    capabilities: RemoteCliCapabilities;
    fetchedAt: number;
  }>();
  private remoteCliCapabilitiesDetections = new Map<string, Promise<RemoteCliCapabilities>>();
  private readonly REMOTE_CLI_CAPABILITIES_TTL = 5 * 60 * 1000; // 5 minutes
  private remoteCodexSandboxCache = new Map<string, {
    supported: boolean;
    reason?: string;
    fetchedAt: number;
  }>();
  private remoteCodexSandboxDetections = new Map<string, Promise<{ supported: boolean; reason?: string }>>();
  private readonly REMOTE_CODEX_SANDBOX_TTL = 10 * 60 * 1000; // 10 minutes
  private migratedLegacyOutputSkills = new Set<string>();
  private remoteGitHubCliAuthCache = new Map<string, { available: boolean; fetchedAt: number }>();
  private readonly REMOTE_GITHUB_AUTH_TTL = 10 * 60 * 1000;
  private remoteBridgeReady = new Map<string, Promise<RemoteBridgeInstall>>();
  private remoteBridgeValidatedAt = new Map<string, number>();
  private activeTunnels: Set<string> = new Set();
  // A normal foreground result can leave the stream-json bridge alive for a
  // short stdin/iterator unwind window. During that window the renderer must
  // not mistake the already-delivered job for a detached turn that needs
  // replay. The guard is installed synchronously before remote cleanup starts.
  private completedTurnCleanupGuards = new Map<string, number>();
  private readonly COMPLETED_TURN_CLEANUP_GUARD_MS = 30_000;

  private hasCompletedTurnCleanupGuard(sessionId: string): boolean {
    const expiresAt = this.completedTurnCleanupGuards.get(sessionId) || 0;
    if (expiresAt <= Date.now()) {
      this.completedTurnCleanupGuards.delete(sessionId);
      return false;
    }
    return true;
  }

  // MCP sync caches — avoid re-uploading when nothing has changed
  private mcpAuthSyncCache = new Map<string, { lastSyncedAt: number; localFingerprint: string }>();
  private readonly MCP_AUTH_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
  private harnessMcpSyncCache = new Map<string, { lastSyncedAt: number; fingerprint: string }>();
  private readonly HARNESS_MCP_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
  private mcpConfigSyncInFlight = new Map<string, Promise<{ success: boolean; error?: string }>>();
  private remoteExtensionScanCache = new Map<string, {
    fetchedAt: number;
    value?: unknown;
    promise?: Promise<unknown>;
  }>();
  private readonly REMOTE_EXTENSION_SCAN_TTL_MS = 10 * 60 * 1000; // 10 minutes

  private getSafeSessionId(sessionId: string): string {
    return sessionId.replace(/[^a-zA-Z0-9_-]/g, '-');
  }

  private getMcpConfigSyncKey(config: SSHConfig): string {
    const username = config.username || '';
    const host = config.host || '';
    const port = config.port || 22;
    const keyPath = config.privateKeyPath || '';
    return `${username}@${host}:${port}|${keyPath}`;
  }

  private getDetachedBridgeSessionDir(sessionId: string): string {
    return `/tmp/claudette-ssh-bridge/${this.getSafeSessionId(sessionId)}`;
  }

  private getRemoteWorkdirCdCommand(remoteWorkdir: string): string {
    remoteWorkdir = normalizeRemoteWorkdir(remoteWorkdir) || '.';
    const quotedWorkdir = this.quoteForShell(remoteWorkdir);
    const displayWorkdir = this.quoteForShell(remoteWorkdir || '~');
    return [
      `workdir=${quotedWorkdir}`,
      'case "$workdir" in "~") workdir="$HOME" ;; "~/"*) workdir="$HOME/${workdir#\\~/}" ;; esac',
      `if ! test -d "$workdir"; then echo "Remote workdir not found: ${displayWorkdir}" >&2; exit 66; fi`,
      'cd "$workdir"',
    ].join('; ');
  }

  private buildSessionEnvProcessLoop(sessionId: string, body: string): string {
    const safeSessionId = this.quoteForShell(this.getSafeSessionId(sessionId));
    return [
      `safe_session=${safeSessionId}`,
      'for envfile in /proc/[0-9]*/environ; do',
      'test -r "$envfile" || continue',
      'pid="${envfile#/proc/}"',
      'pid="${pid%/environ}"',
      'grep -azqx "CLAUDETTE_SESSION_ID=$safe_session" "$envfile" 2>/dev/null || continue',
      body,
      'done',
    ].join('\n');
  }

  private buildKillSessionEnvProcessesCommand(sessionId: string): string {
    return this.buildSessionEnvProcessLoop(
      sessionId,
      [
        'test "$pid" = "$$" -o "$pid" = "$PPID" && continue',
        'pkill -P "$pid" 2>/dev/null || true',
        'kill "$pid" 2>/dev/null || true',
        'sleep 0.1',
        'pkill -9 -P "$pid" 2>/dev/null || true',
        'kill -9 "$pid" 2>/dev/null || true',
      ].join('; ')
    );
  }

  private async assertRemoteWorkdirExists(sessionId: string, config: SSHConfig, remoteWorkdir?: string): Promise<void> {
    remoteWorkdir = normalizeRemoteWorkdir(remoteWorkdir);
    if (!remoteWorkdir || remoteWorkdir === '.') return;

    const client = await this.getConnection(sessionId, config);
    try {
      await this.execCommand(client, `${this.getRemoteWorkdirCdCommand(remoteWorkdir)}; printf __claudette_workdir_ok__`);
    } catch (error) {
      const detail = error instanceof Error && error.message.trim() ? ` (${error.message.trim()})` : '';
      throw new Error(`Remote workdir not found on ${config.host}: ${remoteWorkdir}${detail}`);
    }
  }

  /** False only when the host answered and the folder is gone; connection trouble throws. */
  async remoteWorkdirExists(sessionId: string, config: SSHConfig, remoteWorkdir: string): Promise<boolean> {
    const dir = normalizeRemoteWorkdir(remoteWorkdir);
    if (!dir || dir === '.') return true;
    const client = await this.getConnection(sessionId, config);
    const out = await this.execCommand(client, `(${this.getRemoteWorkdirCdCommand(dir)}) >/dev/null 2>&1 && printf yes || printf no`);
    return out.trim() !== 'no';
  }

  private clearActiveTunnels(sessionId: string): void {
    const prefix = `${sessionId}:`;
    for (const key of [...this.activeTunnels]) {
      if (key.startsWith(prefix)) {
        this.activeTunnels.delete(key);
      }
    }
  }

  /**
   * Test an SSH connection and report supported remote harness CLIs.
   */
  async testConnection(config: SSHConfig): Promise<SSHConnectionTestResult> {
    const client = new Client();

    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        client.end();
        resolve({ success: false, error: 'Connection timeout after 30 seconds' });
      }, this.connectionTimeout);

      client.on('ready', async () => {
        clearTimeout(timeout);

        try {
          const capabilities = this.parseRemoteCliCapabilities(
            await this.execCommand(client, this.buildRemoteCliDetectionCommand(config))
          );
          const hasHarnessCli = Object.values(capabilities).some(Boolean);

          if (!hasHarnessCli) {
            const missingCliInstallCommands = this.getMissingRemoteCliSetupCommands(capabilities);
            client.end();
            resolve({
              success: false,
              error: 'No supported harness CLI is installed on the remote machine. Install Claude Code, Codex, Cursor Agent, Antigravity CLI, OpenCode, or Prime Agent first.',
              cliCapabilities: capabilities,
              missingCliInstallCommands,
            });
            return;
          }

          let claudeCodeVersion: string | undefined;
          if (capabilities.claude) {
            const versionResult = await this.execCommand(
              client,
              `${this.getRemoteCommandPathPrefix(config)}\nclaude --version 2>/dev/null || true`
            );
            claudeCodeVersion = versionResult.trim() || undefined;
          }

          // Get hostname for display
          const hostnameResult = await this.execCommand(client, 'hostname');
          const hostname = hostnameResult.trim();
          const missingCliInstallCommands = this.getMissingRemoteCliSetupCommands(capabilities);
          const missingHarnesses = missingCliInstallCommands.map((command) => command.label);
          const setupWarning = missingHarnesses.length > 0
            ? `Missing remote harness CLIs: ${missingHarnesses.join(', ')}. Those harnesses will be skipped until installed.`
            : undefined;

          client.end();
          resolve({
            success: true,
            hostname,
            claudeCodeVersion,
            cliCapabilities: capabilities,
            setupWarning,
            missingCliInstallCommands,
          });
        } catch (error) {
          client.end();
          resolve({
            success: false,
            error: `Failed to verify Claude Code: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      });

      client.on('error', (err) => {
        clearTimeout(timeout);
        const typed = toSSHConnectError(err, config);
        resolve({ success: false, error: typed.message, errorCode: typed.code });
      });

      let connectConfig: ConnectConfig;
      try {
        connectConfig = buildConnectConfig(config, { readyTimeout: this.connectionTimeout });
      } catch (error) {
        clearTimeout(timeout);
        const typed = toSSHConnectError(error, config);
        resolve({ success: false, error: typed.message, errorCode: typed.code });
        return;
      }

      client.connect(connectConfig);
    });
  }

  async installRemoteCli(
    config: SSHConfig,
    harness: keyof RemoteCliCapabilities,
  ): Promise<{ success: true; output: string; capabilities: RemoteCliCapabilities }> {
    const setup = REMOTE_CLI_SETUP_COMMANDS[harness];
    if (!setup) throw new Error(`Unsupported remote harness setup request: ${String(harness)}`);
    const setupSessionId = `remote-cli-setup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await this.connect(setupSessionId, config);
    try {
      const output = await this.runRemoteCommand(
        setupSessionId,
        config,
        `set -eu\n${setup.command}\nprintf '\\n__build_cli_setup_complete__\\n'`,
      );
      this.remoteCliCapabilitiesCache.delete(this.getRemoteCliCapabilitiesCacheKey(config));
      const capabilities = await this.detectRemoteCliCapabilities(setupSessionId, config, { force: true });
      if (!capabilities[harness]) {
        throw new Error(`${setup.label} installation completed, but ${APP_NAME} cannot find its command on the remote PATH.`);
      }
      return { success: true, output, capabilities };
    } finally {
      this.disconnect(setupSessionId);
    }
  }

  private stripPathLineSuffix(filePath: string): string {
    const match = filePath.match(/^(.+):(\d+)(?::\d+)?$/);
    if (!match) return filePath;
    const basePath = match[1];
    if (!basePath.includes('/') && !basePath.includes('\\')) return filePath;
    return basePath;
  }

  /** Run a short command over a reusable SSH connection. */
  async runRemoteCommand(sessionId: string, config: SSHConfig, command: string): Promise<string> {
    if (!this.connections.has(sessionId)) {
      await this.connect(sessionId, config);
    }
    const connectionInfo = this.connections.get(sessionId);
    if (!connectionInfo) throw new Error('SSH connection could not be established.');
    return this.execCommand(connectionInfo.client, command);
  }

  /** Point a live connection's config at a new working directory (e.g. a chat's fresh worktree). */
  setConnectionWorkdir(sessionId: string, remoteWorkdir: string): void {
    const info = this.connections.get(sessionId);
    if (info) info.config = { ...info.config, remoteWorkdir };
  }

  /** A mutation is issued once; transport errors never trigger a blind retry. */
  async createRemoteWorktree(
    sessionId: string,
    config: SSHConfig,
    worktree: RemoteWorktreeConfig,
    onProgress?: (output: string) => void,
  ): Promise<RemoteWorktreeResult> {
    const command = buildRemoteWorktreeCommand(config.remoteWorkdir, worktree, sessionId);
    const client = await this.getConnection(sessionId, config);
    const output = await new Promise<string>((resolve, reject) => {
      let settled = false;
      let channel: ClientChannel | undefined;
      let stdout = '';
      let stderr = '';
      const cleanup = () => {
        client.off('close', onConnectionError);
        client.off('error', onConnectionError);
      };
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        if (error) reject(error); else resolve(stdout);
      };
      const timer = setTimeout(() => {
        finish(new Error('Remote worktree creation timed out. Its outcome is uncertain; inspect the repository before retrying.'));
        channel?.close();
      }, 120_000);
      const onConnectionError = () => finish(new Error('SSH disconnected during worktree creation. Inspect the repository before retrying.'));
      client.once('close', onConnectionError);
      client.once('error', onConnectionError);
      client.exec(command, (error, stream) => {
        if (error) { finish(error); return; }
        channel = stream;
        if (settled) { stream.close(); return; }
        stream.setEncoding('utf8');
        stream.stderr.setEncoding('utf8');
        const accept = (text: string, isError: boolean) => {
          if (isError) stderr += text; else stdout += text;
          if (stdout.length + stderr.length > 1024 * 1024) {
            finish(new Error('Remote worktree output exceeded its limit. Inspect the repository before retrying.'));
            stream.close();
            return;
          }
          onProgress?.(text);
        };
        stream.on('data', (data: string) => accept(data, false));
        stream.stderr.on('data', (data: string) => accept(data, true));
        stream.once('error', (error: Error) => finish(new Error(`${error.message} Worktree creation may have completed; inspect the repository before retrying.`)));
        stream.once('close', (code: number | null) => finish(code === 0 ? undefined : new Error(stderr.trim() || `Git worktree creation failed (exit ${code ?? 'unknown'}). Inspect the repository before retrying.`)));
      });
    });
    return parseRemoteWorktreeResult(output);
  }

  /**
   * Read a file from the remote machine
   */
  async readRemoteFile(sessionId: string, config: SSHConfig, filePath: string): Promise<string> {
    const normalizedFilePath = this.stripPathLineSuffix(filePath);
    const connectionInfo = this.connections.get(sessionId);
    if (!connectionInfo) {
      throw new Error(`No SSH connection found for session ${sessionId}`);
    }

    // Use cat to read the file, escape single quotes in path
    const escapedPath = normalizedFilePath.replace(/'/g, "'\\''");
    const command = `cat '${escapedPath}'`;

    try {
      const content = await this.execCommand(connectionInfo.client, command);
      return content;
    } catch (error) {
      throw new Error(`Failed to read remote file ${normalizedFilePath}: ${(error as Error).message}`);
    }
  }

  async downloadRemoteFile(
    sessionId: string,
    config: SSHConfig,
    remotePath: string,
    localPath: string,
  ): Promise<void> {
    const client = await this.getConnection(sessionId, config);
    await this.downloadFile(client, this.stripPathLineSuffix(remotePath), localPath);
  }

  /**
   * Write content to a remote file via SSH
   * Creates parent directories if they don't exist
   * Creates temporary connection if one doesn't exist
   */
  async writeRemoteFile(sessionId: string, config: SSHConfig, filePath: string, content: string): Promise<void> {
    const normalizedFilePath = this.stripPathLineSuffix(filePath);
    try {
      const client = await this.getConnection(sessionId, config);

      // Escape single quotes in path
      const escapedPath = normalizedFilePath.replace(/'/g, "'\\''");

      // Create parent directory first (mkdir -p)
      const dir = normalizedFilePath.substring(0, normalizedFilePath.lastIndexOf('/'));
      if (dir) {
        const escapedDir = dir.replace(/'/g, "'\\''");
        await this.execCommand(client, `mkdir -p '${escapedDir}'`);
      }

      // Write content using cat with heredoc (handles multiline content properly)
      const command = `cat > '${escapedPath}' << 'GREP_EOF'\n${content}\nGREP_EOF`;
      await this.execCommand(client, command);

      console.log('[SSH Service] Wrote remote file:', normalizedFilePath);
    } catch (error) {
      throw new Error(`Failed to write remote file ${normalizedFilePath}: ${(error as Error).message}`);
    }
  }

  /**
   * Upload one managed directory without syncing the user's full Claude
   * configuration. Mode-specific runtimes (such as Parable) use this path so
   * an SSH turn does not block while recursively copying ~/.claude/skills.
   */
  async syncLocalDirectoryToRemote(
    sessionId: string,
    config: SSHConfig,
    localDir: string,
    remoteDir: string,
  ): Promise<string> {
    try {
      const client = await this.getConnection(sessionId, config);
      const remoteHome = (await this.execCommand(client, 'printf %s "$HOME"')).trim();
      const expandedRemoteDir = remoteDir === '~'
        ? remoteHome
        : remoteDir.startsWith('~/')
          ? `${remoteHome}/${remoteDir.slice(2)}`
          : remoteDir;

      console.log(`[SSH Service] Syncing managed directory ${localDir} -> ${expandedRemoteDir}`);
      await Promise.race([
        this.uploadDirectoryViaSftp(client, localDir, expandedRemoteDir),
        new Promise<never>((_resolve, reject) => setTimeout(
          () => reject(new Error('remote upload timed out after 60 seconds')),
          60_000,
        )),
      ]);
      return expandedRemoteDir;
    } catch (error) {
      throw new Error(`Failed to sync managed directory ${localDir}: ${(error as Error).message}`);
    }
  }

  async ensureRemoteParableRuntime(
    sessionId: string,
    config: SSHConfig,
    localSkillDir: string,
    vendors: ParableVendor[],
    localConfigText: string,
  ): Promise<{ skillDir: string; status: ParableSubscriptionStatus }> {
    const initial = await this.getRemoteParableSubscriptionStatus(sessionId, config);

    try {
      if (!initial.ready) {
        this.sendParableSetupProgress(sessionId, 'running', 'Preparing Parable on this remote host…', 'Checking remote Parable runtime\n');
      }
      const remoteSkillDir = await this.syncLocalDirectoryToRemote(
        sessionId,
        config,
        localSkillDir,
        '~/.claude/skills/parable-build',
      );
      const client = await this.getConnection(sessionId, config);
      let status = await this.getRemoteParableSubscriptionStatus(sessionId, config);
      if (!status.runtimeInstalled || !status.configured) {
        this.sendParableSetupProgress(sessionId, 'running', 'Installing Parable runtime and proxy…', 'Uploaded bundled Parable runtime\nInstalling remote prerequisites and pinned proxy (first use only)\n');
        const vendorList = (['claude', 'chatgpt', 'xai'] as ParableVendor[])
          .filter((vendor) => vendor === 'claude' || vendors.includes(vendor))
          .join(',');
        const setup = [
          'set -eu',
          'if ! command -v go >/dev/null 2>&1; then',
          '  if sudo -n true >/dev/null 2>&1; then sudo apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq golang-go;',
          '  else echo "Go is required; install Go on this SSH host or enable passwordless sudo." >&2; exit 1; fi',
          'fi',
          'mkdir -p "$HOME/.config/parable" && chmod 700 "$HOME/.config/parable"',
          `timeout 30m flock "$HOME/.config/parable/.build-setup.lock" ${this.quoteForShell(`${remoteSkillDir}/parable.sh`)} --non-interactive --vendors ${this.quoteForShell(vendorList)} --build-proxy --no-auth`,
          '"$HOME/.local/bin/parable" install',
        ].join('\n');
        await this.execCommand(client, setup);
        status = await this.getRemoteParableSubscriptionStatus(sessionId, config);
      }

      // Build's Parable settings are authoritative for SSH turns. Credentials
      // stay in Parable's private auth directory, but parable.toml contains no
      // provider tokens and must follow the user to each remote host. Without
      // this sync, a ready host can retain stale generated agents (for example
      // claude-opus-5 after the catalog moved to claude-opus-4-8).
      if (!localConfigText.trim()) {
        throw new Error('Local Parable configuration is empty; save or repair it before starting a remote turn.');
      }
      const remoteConfigPath = `${status.configDir}/parable.toml`;
      const temporaryConfigPath = `${status.configDir}/.parable.toml.build-${process.pid}-${Date.now()}.tmp`;
      await this.execCommand(client, `mkdir -p ${this.quoteForShell(status.configDir)} && chmod 700 ${this.quoteForShell(status.configDir)}`);
      await this.writeRemoteFile(sessionId, config, temporaryConfigPath, localConfigText.endsWith('\n') ? localConfigText : `${localConfigText}\n`);
      try {
        await this.execCommand(
          client,
          `PARABLE_CONFIG=${this.quoteForShell(temporaryConfigPath)} python3 ${this.quoteForShell(`${remoteSkillDir}/scripts/parable.py`)} config --validate`
          + ` && chmod 600 ${this.quoteForShell(temporaryConfigPath)}`
          + ` && mv -f ${this.quoteForShell(temporaryConfigPath)} ${this.quoteForShell(remoteConfigPath)}`,
        );
      } catch (error) {
        await this.execCommand(client, `rm -f ${this.quoteForShell(temporaryConfigPath)}`).catch(() => undefined);
        throw new Error(`Remote Parable settings validation failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      await this.execCommand(client, `${this.quoteForShell(status.launcherPath)} install`);

      if (!status.ready) {
        this.sendParableSetupProgress(sessionId, 'running', 'Syncing Parable subscription credentials…', 'Runtime and proxy installed\nCopying non-overwriting credential records\n');
        await this.syncLocalParableAuthToRemote(sessionId, config);
        status = await this.getRemoteParableSubscriptionStatus(sessionId, config);
      }
      status = await this.getRemoteParableSubscriptionStatus(sessionId, config);
      if (!status.ready) throw new Error(status.error || 'Remote Parable did not become ready after setup.');
      this.sendParableSetupProgress(sessionId, 'completed', 'Parable is ready on the remote host', 'Remote runtime, proxy, configuration, and credentials verified\n');
      return { skillDir: remoteSkillDir, status };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.sendParableSetupProgress(sessionId, 'error', `Remote Parable setup failed: ${message}`);
      throw error;
    }
  }

  async getRemoteParableSubscriptionStatus(
    sessionId: string,
    config: SSHConfig,
  ): Promise<ParableSubscriptionStatus> {
    const client = await this.getConnection(sessionId, config);
    const remoteHome = (await this.execCommand(client, 'printf %s "$HOME"')).trim();
    const configDir = `${remoteHome}/.config/parable`;
    const configPath = `${configDir}/parable.toml`;
    const manifestPath = `${configDir}/setup.json`;
    const launcherPath = `${remoteHome}/.local/bin/parable`;
    const emptyProviders = {
      claude: { present: false, recordCount: 0 },
      chatgpt: { present: false, recordCount: 0 },
      xai: { present: false, recordCount: 0 },
    };
    const base: ParableSubscriptionStatus = {
      configured: false,
      ready: false,
      runtimeInstalled: false,
      configDir,
      configPath,
      launcherPath,
      vendors: [],
      providers: emptyProviders,
    };
    try {
      const state = await this.execCommand(
        client,
        `test -x ${this.quoteForShell(launcherPath)} && test -f ${this.quoteForShell(manifestPath)} && test -f ${this.quoteForShell(configPath)} && echo ready || echo missing`,
      );
      if (state.trim().split('\n').pop() !== 'ready') return base;
      const manifest = JSON.parse(await this.execCommand(
        client,
        `cat ${this.quoteForShell(manifestPath)}`,
      )) as { vendors?: unknown };
      const supported: ParableVendor[] = ['claude', 'chatgpt', 'xai'];
      const vendors = Array.isArray(manifest.vendors)
        ? manifest.vendors.filter((vendor): vendor is ParableVendor => (
            typeof vendor === 'string' && supported.includes(vendor as ParableVendor)
          ))
        : [];
      const auth = JSON.parse(await this.execCommand(
        client,
        `${this.quoteForShell(launcherPath)} auth status --json`,
      )) as {
        directoryModeValid?: boolean;
        scanned?: boolean;
        providers?: Partial<Record<ParableVendor, { present: boolean; recordCount: number }>>;
        records?: { allModesValid?: boolean };
      };
      const providers = {
        claude: { ...emptyProviders.claude, ...auth.providers?.claude },
        chatgpt: { ...emptyProviders.chatgpt, ...auth.providers?.chatgpt },
        xai: { ...emptyProviders.xai, ...auth.providers?.xai },
      };
      const configured = vendors.includes('claude');
      const ready = Boolean(
        configured
        && auth.directoryModeValid
        && auth.scanned
        && auth.records?.allModesValid
        && vendors.every((vendor) => providers[vendor].present),
      );
      return {
        ...base,
        configured,
        ready,
        runtimeInstalled: true,
        vendors,
        providers,
      };
    } catch (error) {
      return {
        ...base,
        error: `Remote Parable status failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  async syncLocalParableAuthToRemote(sessionId: string, config: SSHConfig): Promise<{ copied: number; host: string }> {
    const localAuthDir = path.join(os.homedir(), '.cli-proxy-api');
    const entries = fs.readdirSync(localAuthDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'));
    if (!entries.length) throw new Error('No local Parable credential records were found.');

    const client = await this.getConnection(sessionId, config);
    const remoteHome = (await this.execCommand(client, 'printf %s "$HOME"')).trim();
    const remoteStatus = await this.getRemoteParableSubscriptionStatus(sessionId, config);
    if (!remoteStatus.configured || !remoteStatus.runtimeInstalled) {
      throw new Error('Set up Parable on the SSH host before copying credentials.');
    }
    const remoteAuthDir = `${remoteHome}/.cli-proxy-api`;
    await this.execCommand(client, `mkdir -p ${this.quoteForShell(remoteAuthDir)} && chmod 700 ${this.quoteForShell(remoteAuthDir)}`);
    let copied = 0;
    for (const entry of entries) {
      const localPath = path.join(localAuthDir, entry.name);
      const stat = fs.lstatSync(localPath);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const remotePath = `${remoteAuthDir}/${entry.name}`;
      const exists = (await this.execCommand(client, `test -e ${this.quoteForShell(remotePath)} && echo yes || echo no`)).trim().endsWith('yes');
      if (exists) {
        continue;
      }
      const temporary = `${remotePath}.claudette-${process.pid}.tmp`;
      await this.uploadFile(client, localPath, temporary);
      await this.execCommand(client, `chmod 600 ${this.quoteForShell(temporary)} && mv ${this.quoteForShell(temporary)} ${this.quoteForShell(remotePath)}`);
      copied += 1;
    }
    const verified = await this.getRemoteParableSubscriptionStatus(sessionId, config);
    if (!verified.providers.claude.present) {
      throw new Error('Credentials were copied, but remote Parable did not recognize a Claude authorization record.');
    }
    return { copied, host: config.host };
  }

  /**
   * List contents of a remote directory
   * Returns an array of file/directory info with name, type, and permissions
   */
  async listRemoteDirectory(
    config: SSHConfig,
    remotePath: string
  ): Promise<Array<{ name: string; type: 'file' | 'directory'; permissions: string }>> {
    // Create a temporary connection for browsing
    const client = new Client();

    return new Promise((resolve, reject) => {
      client.on('ready', async () => {
        try {
          // Expand tilde to absolute path
          const expandedPath = remotePath.startsWith('~')
            ? (await this.execCommand(client, `echo ${remotePath}`)).trim()
            : remotePath;

          // Use find with printf for reliable parsing
          // Format: type|permissions|name (one per line)
          const escapedPath = expandedPath.replace(/'/g, "'\\''");
          const command = `find '${escapedPath}' -maxdepth 1 -mindepth 1 -printf '%y|%M|%f\\n' 2>/dev/null || echo "ERROR: Directory not found"`;
          const output = await this.execCommand(client, command);

          if (output.startsWith('ERROR:') || output.trim() === '') {
            // Try fallback with ls -1 and test -d for each entry
            const lsCommand = `cd '${escapedPath}' && ls -1A 2>/dev/null || echo "ERROR: Directory not found"`;
            const lsOutput = await this.execCommand(client, lsCommand);

            if (lsOutput.startsWith('ERROR:')) {
              client.end();
              reject(new Error('Directory not found or inaccessible'));
              return;
            }

            const names = lsOutput.trim().split('\n').filter(n => n.trim());
            const entries: Array<{ name: string; type: 'file' | 'directory'; permissions: string }> = [];

            // For each name, check if it's a directory
            for (const name of names) {
              const testCmd = `test -d '${escapedPath}/${name.replace(/'/g, "'\\''")}' && echo "d" || echo "f"`;
              const typeResult = await this.execCommand(client, testCmd);
              const type = typeResult.trim() === 'd' ? 'directory' : 'file';

              entries.push({
                name,
                type,
                permissions: type === 'directory' ? 'drwxr-xr-x' : '-rw-r--r--', // Dummy permissions
              });
            }

            client.end();
            resolve(entries);
            return;
          }

          // Parse find output
          const lines = output.trim().split('\n').filter(line => line.trim());
          const entries: Array<{ name: string; type: 'file' | 'directory'; permissions: string }> = [];

          for (const line of lines) {
            // Format: type|permissions|name
            const parts = line.split('|');
            if (parts.length === 3) {
              const [typeChar, permissions, name] = parts;

              // Skip symbolic links (l), sockets (s), etc - only include files (f) and directories (d)
              if (typeChar === 'f' || typeChar === 'd') {
                entries.push({
                  name: name.trim(),
                  type: typeChar === 'd' ? 'directory' : 'file',
                  permissions: permissions.trim(),
                });
              }
            }
          }

          client.end();
          resolve(entries);
        } catch (error) {
          client.end();
          reject(error);
        }
      });

      client.on('error', (err) => {
        reject(err);
      });

      // Connect with provided SSH config
      let connectConfig: ConnectConfig;
      try {
        connectConfig = buildConnectConfig(config);
      } catch (error) {
        reject(toSSHConnectError(error, config));
        return;
      }

      client.connect(connectConfig);
    });
  }

  /**
   * Recursively list all files in a remote directory (for QuickSearch)
   * Returns FileEntry[] format matching local fs.ipc.ts listFilesRecursive
   * Creates a temporary connection if one doesn't exist
   */
  async listRemoteFilesRecursive(
    sessionId: string,
    config: SSHConfig,
    remotePath: string,
    basePath: string,
    maxDepth = 30,
    currentDepth = 0
  ): Promise<Array<{
    name: string;
    path: string;
    relativePath: string;
    type: 'file' | 'folder';
    extension?: string;
  }>> {
    if (currentDepth >= maxDepth) return [];

    // Check if we have an existing connection, otherwise create temporary one
    const existingConnection = this.connections.get(sessionId);
    const client = existingConnection?.client || new Client();
    const needsCleanup = !existingConnection;

    try {
      // If no existing connection, establish temporary one
      if (!existingConnection) {
        console.log('[SSH] Creating temporary connection for file listing');
        await new Promise<void>((resolve, reject) => {
          client.on('ready', () => resolve());
          client.on('error', (err) => reject(err));

          let connectConfig: ConnectConfig;
          try {
            connectConfig = buildConnectConfig(config);
          } catch (error) {
            reject(toSSHConnectError(error, config));
            return;
          }

          client.connect(connectConfig);
        });
      }

      const entries: Array<{
        name: string;
        path: string;
        relativePath: string;
        type: 'file' | 'folder';
        extension?: string;
      }> = [];

      // Directories to skip (same as local listing)
      const IGNORED_DIRS = new Set([
        'node_modules', '.git', '.next', '__pycache__', '.pytest_cache',
        'dist', 'build', '.venv', 'venv', '.idea', '.vscode', 'coverage',
        '.cache', '.turbo',
      ]);

      // Use find command with printf to get type info in one pass (much faster!)
      const escapedPath = remotePath.replace(/'/g, "'\\''");

      // Build exclusion patterns for find command
      const excludePatterns = Array.from(IGNORED_DIRS)
        .map(dir => `-path '*/${dir}' -o -path '*/${dir}/*'`)
        .join(' -o ');

      // Find with printf format: type|fullpath (f=file, d=directory)
      // This avoids 5000 separate SSH commands to check each file type!
      const command = `find '${escapedPath}' \\( ${excludePatterns} \\) -prune -o -printf '%y|%p\\n' 2>/dev/null | head -n 5000`;

      const output = await this.execCommand(client, command);
      const lines = output.trim().split('\n').filter(l => l.trim());

      for (const line of lines) {
        const [typeChar, fullPath] = line.split('|');
        if (!fullPath || fullPath === remotePath) continue;

        const name = fullPath.split('/').pop() || '';

        // Skip hidden files except .env
        if (name.startsWith('.') && !name.startsWith('.env')) continue;

        // typeChar: 'f' = file, 'd' = directory
        const type = typeChar === 'd' ? 'folder' : 'file';

        // Skip if it's a directory in ignored list
        if (type === 'folder' && IGNORED_DIRS.has(name)) continue;

        const relativePath = fullPath.substring(basePath.length + 1); // +1 to remove leading slash

        entries.push({
          name,
          path: fullPath,
          relativePath,
          type,
          extension: type === 'file' ? name.split('.').pop()?.toLowerCase() : undefined,
        });
      }

      console.log(`[SSH] Listed ${entries.length} remote files from ${remotePath}`);

      return entries;
    } catch (error) {
      console.error(`[SSH] Error listing remote directory ${remotePath}:`, error);
      return [];
    } finally {
      // Clean up temporary connection
      if (needsCleanup) {
        client.end();
      }
    }
  }

  /**
   * Best-effort cleanup for stale Build bridge jobs across active SSH connections.
   * Removes recovered bridge jobs and abandoned inactive jobs older than 6 hours.
   */
  async killAllRemoteProcesses(): Promise<void> {
    for (const [sessionId, conn] of this.connections.entries()) {
      try {
        const bridgeDir = this.getDetachedBridgeSessionDir(sessionId);
        // Only clean up RECOVERED or STALE bridge jobs — never kill active ones,
        // and never delete completed output that has not been replayed into the
        // Build transcript yet. A turn that finished while the app was closed is
        // exactly what the startup reattach probe needs to recover; deleting it
        // here loses the turn's output. A job is safe to clean only if:
        //   - It completed AND was marked recovered (output already replayed), OR
        //   - Its process is inactive AND its directory is older than 6 hours
        await this.execCommand(conn.client,
          `if test -d ${this.quoteForShell(bridgeDir)}; then ` +
          `for jobdir in ${this.quoteForShell(bridgeDir)}/*/; do ` +
          'test -d "$jobdir" || continue; ' +
          'pid="$(cat "$jobdir/pid" 2>/dev/null || true)"; ' +
          'active=0; test -n "$pid" && kill -0 "$pid" 2>/dev/null && active=1; ' +
          'completed=0; recovered=0; stale=0; ' +
          // exit.json is authoritative. A stdout result only completes inactive jobs;
          // Claude Code can emit result before async subagents finish.
          'if test -f "$jobdir/exit.json"; then completed=1; ' +
          'elif test "$active" = "0" && test -f "$jobdir/stdout.log" && grep -q \'"type":"result"\' "$jobdir/stdout.log" 2>/dev/null; then completed=1; fi; ' +
          // Check if the job output was already replayed into the transcript
          'test -f "$jobdir/recovered.json" && recovered=1; ' +
          // Check if directory is older than 6 hours (abandoned)
          'find "$jobdir" -maxdepth 0 -mmin +360 2>/dev/null | grep -q . && stale=1; ' +
          // A long-running live agent is not stale. Age is only a cleanup signal
          // after its process is gone.
          'if { [ "$completed" = "1" ] && [ "$recovered" = "1" ]; } || { [ "$active" = "0" ] && [ "$stale" = "1" ]; }; then ' +
          'test -n "$pid" && kill "$pid" 2>/dev/null || true; ' +
          'test -n "$pid" && pkill -P "$pid" 2>/dev/null || true; ' +
          'rm -rf "$jobdir"; ' +
          'fi; ' +
          'done; ' +
          'fi; ' +
          'true'
        );
        console.log(`[SSH Service] Cleaned up stale remote processes via connection ${sessionId}`);
      } catch (error) {
        console.warn(`[SSH Service] Failed to clean stale remote processes for ${sessionId}:`, error);
      }
    }
  }

  /**
   * Kill remote processes for a single Build SSH session.
   * Uses bridge pid files and legacy per-session tmux names instead of pkill-ing
   * every Claude process owned by the remote user.
   */
  async killRemoteProcesses(sessionId: string, config: SSHConfig): Promise<void> {
    try {
      const client = await this.getConnection(sessionId, config);
      const bridgeDir = this.getDetachedBridgeSessionDir(sessionId);
      const legacyPrefix = `/tmp/grep-${sessionId.substring(0, 8)}`;
      const legacyTmuxName = `grep-${sessionId.substring(0, 8)}`;

      await this.execCommand(client,
        `if test -d ${this.quoteForShell(bridgeDir)}; then ` +
        // Kill ALL processes tracked by pid files (not just claude — includes bridge, tail)
        `for pidfile in ${this.quoteForShell(bridgeDir)}/*/pid; do ` +
        'test -f "$pidfile" || continue; ' +
        'pid="$(cat "$pidfile" 2>/dev/null || true)"; ' +
        'test -n "$pid" && kill "$pid" 2>/dev/null || true; ' +
        // Also kill the process tree (tail watchers are children of the bridge)
        'test -n "$pid" && pkill -P "$pid" 2>/dev/null || true; ' +
        'done; ' +
        'sleep 0.2; ' +
        `for pidfile in ${this.quoteForShell(bridgeDir)}/*/pid; do ` +
        'test -f "$pidfile" || continue; ' +
        'pid="$(cat "$pidfile" 2>/dev/null || true)"; ' +
        'test -n "$pid" && kill -9 "$pid" 2>/dev/null || true; ' +
        'test -n "$pid" && pkill -9 -P "$pid" 2>/dev/null || true; ' +
        'done; ' +
        'for proc in $(ps -eo pid=,args= | awk -v dir=' + this.quoteForShell(bridgeDir) + ' \'index($0, dir)>0 {print $1}\'); do ' +
        'test "$proc" = "$$" -o "$proc" = "$PPID" && continue; ' +
        'kill "$proc" 2>/dev/null || true; ' +
        'done; ' +
        `rm -rf ${this.quoteForShell(bridgeDir)}; ` +
        'fi; ' +
        this.buildKillSessionEnvProcessesCommand(sessionId) + '; ' +
        `tmux kill-session -t ${this.quoteForShell(legacyTmuxName)} 2>/dev/null || true; ` +
        `rm -f ${this.quoteForShell(`${legacyPrefix}-in`)} ${this.quoteForShell(`${legacyPrefix}-out`)} ${this.quoteForShell(`${legacyPrefix}-output.log`)} 2>/dev/null || true; ` +
        'true'
      );
      console.log(`[SSH Service] Killed remote processes for session ${sessionId}`);
    } catch (error) {
      // Non-fatal — connection might already be dead
      console.warn(`[SSH Service] Failed to kill remote processes for ${sessionId}:`, error);
    }
  }

  /**
   * Reap detached bridge jobs before a foreground turn starts.
   *
   * A Claude Code process can emit a `result` and then stay alive for background
   * task notifications. That is useful while the turn owns the stream, but it is
   * unsafe once the user starts a new foreground turn: the old process can keep
   * editing files while the new one edits the same workspace. This cleanup is
   * intentionally session-scoped and leaves job logs in place for diagnostics.
   */
  async cleanupDetachedBridgeProcessesForNewTurn(
    sessionId: string,
    config: SSHConfig,
    options: { killActive?: boolean; completedTurn?: boolean } = {}
  ): Promise<void> {
    if (options.completedTurn) {
      this.completedTurnCleanupGuards.set(
        sessionId,
        Date.now() + this.COMPLETED_TURN_CLEANUP_GUARD_MS,
      );
    }
    let cleanupSucceeded = false;
    try {
      const client = await this.getConnection(sessionId, config);
      const bridgeDir = this.getDetachedBridgeSessionDir(sessionId);
      const killActive = options.killActive ? '1' : '0';
      const completedTurn = options.completedTurn ? '1' : '0';
      const recoveredPayload = JSON.stringify({
        recoveredAt: new Date().toISOString(),
        reason: options.killActive ? 'new_foreground_turn' : 'completed_process_reaped',
      });

      await this.execCommand(client,
        `bridge_dir=${this.quoteForShell(bridgeDir)}; ` +
        `kill_active=${this.quoteForShell(killActive)}; ` +
        `completed_turn=${this.quoteForShell(completedTurn)}; ` +
        `recovered_payload=${this.quoteForShell(recoveredPayload)}; ` +
        'if test -d "$bridge_dir"; then ' +
        'for jobdir in "$bridge_dir"/*; do ' +
        'test -d "$jobdir" || continue; ' +
        'pid="$(cat "$jobdir/pid" 2>/dev/null || true)"; ' +
        'active=0; test -n "$pid" && kill -0 "$pid" 2>/dev/null && active=1; ' +
        'completed=0; ' +
        'if test -f "$jobdir/exit.json"; then completed=1; ' +
        'elif test "$active" = "0" && test -f "$jobdir/stdout.log" && grep -q \'"type":"result"\' "$jobdir/stdout.log" 2>/dev/null; then completed=1; fi; ' +
        // A completedTurn caller has already received a terminal SDK result
        // and verified that no blocking Bash/Agent work remains. Only that
        // explicit boundary may retire an active bridge containing a result.
        'if test "$completed_turn" = "1" && test -f "$jobdir/stdout.log" && grep -q \'"type":"result"\' "$jobdir/stdout.log" 2>/dev/null; then completed=1; fi; ' +
        'should_kill=0; ' +
        'if test "$active" = "1" && test "$completed" = "1"; then should_kill=1; fi; ' +
        'if test "$active" = "1" && test "$kill_active" = "1"; then should_kill=1; fi; ' +
        'if test "$should_kill" = "1"; then ' +
        'if test -n "$pid"; then ' +
        'pkill -P "$pid" 2>/dev/null || true; ' +
        'kill "$pid" 2>/dev/null || true; ' +
        'sleep 0.2; ' +
        'pkill -9 -P "$pid" 2>/dev/null || true; ' +
        'kill -9 "$pid" 2>/dev/null || true; ' +
        'fi; ' +
        'for proc in $(ps -eo pid=,args= | awk -v dir="$jobdir" \'index($0, dir)>0 {print $1}\'); do ' +
        'test "$proc" = "$$" -o "$proc" = "$PPID" && continue; ' +
        'kill "$proc" 2>/dev/null || true; ' +
        'done; ' +
        'printf %s "$recovered_payload" > "$jobdir/recovered.json" 2>/dev/null || true; ' +
        'rm -f "$jobdir/stdin.sock" "$jobdir/stdin.eof" 2>/dev/null || true; ' +
        'fi; ' +
        'done; ' +
        'if test "$kill_active" = "1"; then ' +
        'for proc in $(ps -eo pid=,args= | awk -v dir="$bridge_dir" \'index($0, dir)>0 {print $1}\'); do ' +
        'test "$proc" = "$$" -o "$proc" = "$PPID" && continue; ' +
        'kill "$proc" 2>/dev/null || true; ' +
        'done; ' +
        this.buildKillSessionEnvProcessesCommand(sessionId) + '; ' +
        'fi; ' +
        'fi; true'
      );
      cleanupSucceeded = true;
      console.log(`[SSH Service] Reaped detached bridge processes for ${sessionId} (killActive=${options.killActive ? 'yes' : 'no'})`);
    } catch (error) {
      console.warn(`[SSH Service] Failed to reap detached bridge processes for ${sessionId}:`, error);
    } finally {
      // On success the remote job is recovered/killed and no guard is needed.
      // On failure retain the short TTL so a transient cleanup error cannot
      // immediately replay the just-rendered answer as a new turn.
      if (options.completedTurn && cleanupSucceeded) {
        this.completedTurnCleanupGuards.delete(sessionId);
      }
    }
  }

  async hasActiveRemoteProcess(sessionId: string, config: SSHConfig): Promise<boolean> {
    try {
      const client = await this.getConnection(sessionId, config);
      const legacyTmuxName = `grep-${sessionId.substring(0, 8)}`;
      const bridgeDir = this.getDetachedBridgeSessionDir(sessionId);
      // Keep turn admission to one cheap SSH round trip. All supported remote
      // harnesses now require the detached bridge, so scanning every process's
      // /proc/<pid>/environ is both obsolete and extremely expensive on busy
      // hosts. The tmux check retains compatibility with the pre-bridge runner.
      const output = await this.execCommand(client,
        `bridge_dir=${this.quoteForShell(bridgeDir)}; active=0; ` +
        'if test -d "$bridge_dir"; then ' +
        'for jobdir in "$bridge_dir"/*; do ' +
        'test -d "$jobdir" || continue; ' +
        'test -f "$jobdir/recovered.json" && continue; ' +
        'test -f "$jobdir/idle.json" && continue; ' +
        'pid="$(cat "$jobdir/pid" 2>/dev/null || true)"; ' +
        'if test -n "$pid" && kill -0 "$pid" 2>/dev/null; then active=1; break; fi; ' +
        'done; ' +
        'fi; ' +
        `if test "$active" = "0" && tmux has-session -t ${this.quoteForShell(legacyTmuxName)} 2>/dev/null; then active=1; fi; ` +
        'echo "$active"'
      );

      return output.trim().split('\n').pop() === '1';
    } catch (error) {
      console.warn(`[SSH Service] Failed to check active remote process for ${sessionId}:`, error);
      return false;
    }
  }

  private parseDetachedBridgeJobs(output: string): DetachedRemoteBridgeJob[] {
    return output
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line): DetachedRemoteBridgeJob | null => {
        const [jobDir, pid, command, active, completed, recovered, idle, hasMetadata, updatedAt, logBytes, logPath, exitPath, hasExitFile, exitCode] = line.split('\t');
        if (!jobDir) return null;
        const normalizedJobDir = jobDir.replace(/\/+$/, '');
        const parsedExitCode = exitCode === 'null'
          ? null
          : exitCode && /^-?\d+$/.test(exitCode)
            ? Number(exitCode)
            : undefined;
        return {
          jobDir: normalizedJobDir,
          socketPath: `${normalizedJobDir}/stdin.sock`,
          logPath: logPath || `${normalizedJobDir}/stdout.log`,
          exitPath: exitPath || `${normalizedJobDir}/exit.json`,
          eofPath: `${normalizedJobDir}/stdin.eof`,
          pidPath: `${normalizedJobDir}/pid`,
          pid: pid || undefined,
          command: command || undefined,
          active: active === '1',
          completed: completed === '1',
          recovered: recovered === '1',
          idle: idle === '1',
          hasMetadata: hasMetadata === '1',
          hasExitFile: hasExitFile === '1',
          exitCode: parsedExitCode,
          logBytes: Number(logBytes || 0) || 0,
          updatedAt: Number(updatedAt || 0) || 0,
        };
      })
      .filter((job): job is DetachedRemoteBridgeJob => Boolean(job));
  }

  async listDetachedBridgeJobs(
    sessionId: string,
    config: SSHConfig,
    options: RemoteBridgeLookupOptions = {}
  ): Promise<DetachedRemoteBridgeJob[]> {
    try {
      const client = await this.getConnection(options.connectionSessionId || sessionId, config);
      const bridgeDir = this.getDetachedBridgeSessionDir(sessionId);
      const output = await this.execCommand(client,
        `if test -d ${this.quoteForShell(bridgeDir)}; then ` +
        `for jobdir in ${this.quoteForShell(bridgeDir)}/*; do ` +
        'test -d "$jobdir" || continue; ' +
        'pidfile="$jobdir/pid"; log="$jobdir/stdout.log"; exitfile="$jobdir/exit.json"; recoveredfile="$jobdir/recovered.json"; ' +
        'pid="$(cat "$pidfile" 2>/dev/null || true)"; ' +
        'cmdname="$(sed -n \'s/^[[:space:]]*"recoveryCommand"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p\' "$jobdir/config.json" 2>/dev/null | head -1)"; ' +
        'test -n "$cmdname" || cmdname="$(sed -n \'s/^[[:space:]]*"command"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p\' "$jobdir/config.json" 2>/dev/null | head -1)"; ' +
        'test -n "$cmdname" || cmdname="$(sed -n \'s/^[[:space:]]*"command"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p\' "$jobdir/metadata.json" 2>/dev/null | head -1)"; ' +
        'active=0; test -n "$pid" && kill -0 "$pid" 2>/dev/null && active=1; ' +
        'hasexit=0; test -f "$exitfile" && hasexit=1; ' +
        'exitcode=""; test "$hasexit" = "1" && exitcode="$(sed -n \'s/.*"code"[[:space:]]*:[[:space:]]*\\(-\\{0,1\\}[0-9][0-9]*\\|null\\).*/\\1/p\' "$exitfile" 2>/dev/null | head -1)"; ' +
        'completed=0; ' +
        'if test "$hasexit" = "1"; then completed=1; ' +
        'elif test "$active" = "0" && test -f "$log" && grep -q \'"type":"result"\' "$log" 2>/dev/null; then completed=1; fi; ' +
        'recovered=0; test -f "$recoveredfile" && recovered=1; ' +
        'idle=0; test -f "$jobdir/idle.json" && idle=1; ' +
        'metadata=0; test -f "$jobdir/metadata.json" && metadata=1; ' +
        'updated="$(stat -c %Y "$jobdir" 2>/dev/null || stat -f %m "$jobdir" 2>/dev/null || echo 0)"; ' +
        'bytes="$(wc -c < "$log" 2>/dev/null || echo 0)"; ' +
        'printf "%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$jobdir" "$pid" "$cmdname" "$active" "$completed" "$recovered" "$idle" "$metadata" "$updated" "$bytes" "$log" "$exitfile" "$hasexit" "$exitcode"; ' +
        'done; ' +
        'fi; true'
      );
      return this.parseDetachedBridgeJobs(output).sort((a, b) => b.updatedAt - a.updatedAt);
    } catch (error) {
      console.warn(`[SSH Service] Failed to list detached bridge jobs for ${sessionId}:`, error);
      if (options.throwOnError) {
        throw error;
      }
      return [];
    }
  }

  async getLatestRecoverableRemoteProcess(
    sessionId: string,
    config: SSHConfig,
    options: RemoteBridgeLookupOptions = {}
  ): Promise<DetachedRemoteBridgeJob | null> {
    const jobs = await this.listDetachedBridgeJobs(sessionId, config, options);
    const recentCompletedCutoff = Math.floor((Date.now() - 24 * 60 * 60 * 1000) / 1000);
    return jobs.find((job) => {
      if (job.recovered) return false;
      if (job.idle) return false;
      // Recovery replay needs a harness-specific stream parser; only commands
      // with one registered in resumeRemoteTurn are recoverable.
      if (job.command && !RECOVERABLE_BRIDGE_COMMANDS.has(job.command)) return false;
      if (job.active) return true;
      if (!job.hasMetadata) return false;
      if (job.logBytes <= 0) return false;
      if (job.hasExitFile && job.exitCode !== 0) return false;
      return job.completed && job.updatedAt >= recentCompletedCutoff;
    }) || null;
  }

  async hasRecoverableRemoteProcess(
    sessionId: string,
    config: SSHConfig,
    options: RecoverableRemoteProcessOptions = {}
  ): Promise<boolean> {
    if (this.hasCompletedTurnCleanupGuard(sessionId)) {
      return false;
    }
    if (options.closeAfter) {
      const recoverabilityProbeSessionId = [
        sessionId,
        'recoverable-probe',
        Date.now().toString(),
        Math.random().toString(16).slice(2),
      ].join('-');
      try {
        return Boolean(await this.getLatestRecoverableRemoteProcess(sessionId, config, {
          connectionSessionId: recoverabilityProbeSessionId,
        }));
      } finally {
        console.log(`[SSH Service] Closing one-shot recoverability probe connection for ${sessionId}`);
        this.closeSshConnection(recoverabilityProbeSessionId);
      }
    }

    return Boolean(await this.getLatestRecoverableRemoteProcess(sessionId, config));
  }

  /**
   * Ask the bridge to close the child's stdin. Recovery calls this after a
   * replayed turn reaches its terminal result: the app that spawned the job
   * died before it could send EOF, so harnesses that wait for more stdin
   * (claude --input-format stream-json) would otherwise idle forever as
   * zombie processes and keep hasActiveRemoteProcess pinned true.
   */
  async signalDetachedBridgeJobStdinEof(sessionId: string, config: SSHConfig, jobDir: string): Promise<void> {
    try {
      const safeJobDir = jobDir.replace(/\/+$/, '');
      if (!safeJobDir.startsWith(this.getDetachedBridgeSessionDir(sessionId) + '/')) {
        throw new Error('Refusing to signal stdin EOF for unrelated bridge job');
      }
      const client = await this.getConnection(sessionId, config);
      await this.execCommand(
        client,
        `touch ${this.quoteForShell(`${safeJobDir}/stdin.eof`)}`
      );
    } catch (error) {
      console.warn(`[SSH Service] Failed to signal stdin EOF for bridge job of ${sessionId}:`, error);
    }
  }

  async markDetachedBridgeJobRecovered(sessionId: string, config: SSHConfig, jobDir: string): Promise<void> {
    try {
      const safeJobDir = jobDir.replace(/\/+$/, '');
      if (!safeJobDir.startsWith(this.getDetachedBridgeSessionDir(sessionId) + '/')) {
        throw new Error('Refusing to mark unrelated bridge job as recovered');
      }
      const client = await this.getConnection(sessionId, config);
      const payload = JSON.stringify({ recoveredAt: new Date().toISOString() });
      await this.execCommand(
        client,
        `printf %s ${this.quoteForShell(payload)} > ${this.quoteForShell(`${safeJobDir}/recovered.json`)}`
      );
    } catch (error) {
      console.warn(`[SSH Service] Failed to mark bridge job recovered for ${sessionId}:`, error);
    }
  }

  async setDetachedBridgeJobIdle(
    sessionId: string,
    config: SSHConfig,
    jobDir: string,
    idle: boolean,
  ): Promise<void> {
    const safeJobDir = jobDir.replace(/\/+$/, '');
    if (!safeJobDir.startsWith(this.getDetachedBridgeSessionDir(sessionId) + '/')) {
      throw new Error('Refusing to update idle state for unrelated bridge job');
    }
    const client = await this.getConnection(sessionId, config);
    const marker = `${safeJobDir}/idle.json`;
    if (idle) {
      const payload = JSON.stringify({ idleAt: new Date().toISOString() });
      await this.execCommand(client, `printf %s ${this.quoteForShell(payload)} > ${this.quoteForShell(marker)}`);
    } else {
      await this.execCommand(client, `rm -f ${this.quoteForShell(marker)}`);
    }
  }

  /**
   * Get the current git branch on the remote for an SSH session.
   * Returns the branch name or null if not a git repo / connection failed.
   */
  async getRemoteBranch(sessionId: string, config: SSHConfig): Promise<string | null> {
    try {
      const client = await this.getConnection(sessionId, config);
      const quotedWorkdir = this.quoteForShell(config.remoteWorkdir || '~');
      const result = await this.execCommand(client, `
workdir=${quotedWorkdir}
case "$workdir" in
  "~") workdir="$HOME" ;;
  "~/"*) workdir="$HOME/\${workdir#\\~/}" ;;
esac
git -C "$workdir" rev-parse --abbrev-ref HEAD 2>/dev/null || true
`);
      const branch = result.trim();
      return branch || null;
    } catch (error) {
      console.warn(`[SSH Service] Failed to get remote branch for ${sessionId}:`, error);
      return null;
    }
  }

  async getRemotePullRequestJson(
    sessionId: string,
    config: SSHConfig,
    branch: string,
    remoteWorkdir?: string,
  ): Promise<string> {
    const cacheKey = this.getRemoteCliCapabilitiesCacheKey(config);
    const cachedAuth = this.remoteGitHubCliAuthCache.get(cacheKey);
    if (
      cachedAuth
      && !cachedAuth.available
      && Date.now() - cachedAuth.fetchedAt < this.REMOTE_GITHUB_AUTH_TTL
    ) {
      throw new Error('Remote GitHub CLI authentication is unavailable');
    }
    const fields = [
      'number',
      'url',
      'title',
      'isDraft',
      'reviewDecision',
      'mergeStateStatus',
      'mergeable',
      'statusCheckRollup',
      'updatedAt',
    ].join(',');
    const command = [
      this.getRemoteCommandPathPrefix(config),
      this.getRemoteWorkdirCdCommand(remoteWorkdir || config.remoteWorkdir || '~'),
      [
        'gh', 'pr', 'list',
        '--head', branch,
        '--state', 'open',
        '--limit', '1',
        '--json', fields,
      ].map((part) => this.quoteForShell(part)).join(' '),
    ].join('; ');

    const client = await this.getConnection(sessionId, config);
    try {
      const output = await this.execCommand(client, command);
      this.remoteGitHubCliAuthCache.set(cacheKey, { available: true, fetchedAt: Date.now() });
      return output;
    } catch (error) {
      this.remoteGitHubCliAuthCache.set(cacheKey, { available: false, fetchedAt: Date.now() });
      throw error;
    }
  }

  async getRemoteOriginUrl(
    sessionId: string,
    config: SSHConfig,
    remoteWorkdir?: string,
  ): Promise<string | null> {
    try {
      const client = await this.getConnection(sessionId, config);
      const command = [
        this.getRemoteWorkdirCdCommand(remoteWorkdir || config.remoteWorkdir || '~'),
        'git remote get-url origin',
      ].join('; ');
      const output = await this.execCommand(client, command);
      return output.trim() || null;
    } catch {
      return null;
    }
  }

  /**
   * Execute a command on the remote and return stdout.
   * Public to allow IPC layer to query remote state (e.g. git branch, remote URL).
   */
  /**
   * Start a long-lived remote command and hand back its raw channel, so the
   * caller can stream stdout/stderr and write to stdin interactively (e.g. a
   * CLI sign-in that prints a URL and then waits for a pasted code).
   */
  async openInteractiveCommand(sessionId: string, config: SSHConfig, command: string): Promise<ClientChannel> {
    const client = await this.getConnection(sessionId, config);
    return new Promise((resolve, reject) => {
      client.exec(command, {}, (err, channel) => (err ? reject(err) : resolve(channel)));
    });
  }

  execCommand(client: Client, command: string, options?: { pty?: boolean }): Promise<string> {
    return new Promise((resolve, reject) => {
      const execOptions = options?.pty ? { pty: true } : {};
      client.exec(command, execOptions, (err, channel) => {
        if (err) {
          reject(err);
          return;
        }

        let stdout = '';
        let stderr = '';

        channel.on('data', (data: Buffer) => {
          stdout += data.toString();
        });

        if (channel.stderr) {
          channel.stderr.on('data', (data: Buffer) => {
            stderr += data.toString();
          });
        }

        channel.on('close', (code: number) => {
          if (code !== 0 && stderr) {
            reject(new Error(stderr));
          } else {
            resolve(stdout);
          }
        });
      });
    });
  }

  /**
   * Create a persistent connection for a session
   */
  async connect(sessionId: string, config: SSHConfig): Promise<void> {
    // Close existing connection if any
    this.disconnect(sessionId);

    const client = new Client();

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        client.end();
        reject(new Error('Connection timeout'));
      }, this.connectionTimeout);

      client.on('ready', () => {
        clearTimeout(timeout);
        this.connections.set(sessionId, { client, config });
        this.startHealthCheck(sessionId);
        console.log(`[SSH Service] Connected to ${config.host} for session ${sessionId}`);

        resolve();
      });

      client.on('error', (err) => {
        clearTimeout(timeout);
        // Auth failures become typed errors so the UI can prompt for a
        // passphrase or point at ssh-agent; network errors keep their raw
        // message for the existing retry/reconnect heuristics.
        const typed = toSSHConnectError(err, config);
        reject(typed.code === 'auth-failed' ? typed : err);
      });

      client.on('close', () => {
        this.connections.delete(sessionId);
        this.clearActiveTunnels(sessionId);
        console.log(`[SSH Service] Connection closed for session ${sessionId}`);

        // Stop health checks for this connection
        this.stopHealthCheck(sessionId);

        // Clean up MCP stdio bridges for this session
        import('./mcp-stdio-bridge.service').then(({ mcpStdioBridgeService }) => {
          mcpStdioBridgeService.stopBridgesForSession(sessionId).catch((err) => {
            console.warn('[SSH Service] Error stopping MCP bridges on close:', err);
          });
        }).catch(() => {
          // Module not available, ignore
        });

        // Notify renderer of connection loss for immediate UI feedback
        try {
          // BrowserWindow is unavailable when the SSH service is exercised by
          // the standalone live verifier outside Electron.
          const windows = typeof BrowserWindow?.getAllWindows === 'function'
            ? BrowserWindow.getAllWindows()
            : [];
          for (const win of windows) {
            win.webContents.send(IPC_CHANNELS.SSH_CONNECTION_LOST, { sessionId, reason: 'SSH connection closed unexpectedly' });
          }
        } catch (e) {
          console.error('[SSH Service] Failed to send connection-lost event:', e);
        }
      });

      let connectConfig: ConnectConfig;
      try {
        connectConfig = buildConnectConfig(config, {
          readyTimeout: this.connectionTimeout,
          keepaliveInterval: 10000, // Keep connection alive
          keepaliveCountMax: 3,
        });
      } catch (error) {
        clearTimeout(timeout);
        reject(toSSHConnectError(error, config));
        return;
      }

      client.connect(connectConfig);
    });
  }

  /**
   * Get or create a connection for a session
   */
  private async getConnection(
    sessionId: string,
    config: SSHConfig,
    options?: { livenessProbe?: boolean }
  ): Promise<Client> {
    // By default we skip the active liveness probe. A 30s periodic health check
    // already runs per connection (startHealthCheck), and the cheap socket
    // `destroyed / !writable` check below catches truly dead connections for
    // ~0ms. The active probe adds 40-80ms RTT per call which slows every
    // transcript fetch on SSH sessions. Callers that need extra certainty
    // (e.g. a one-shot operation that won't retry) can pass
    // `{ livenessProbe: true }` explicitly.
    const existing = this.connections.get(sessionId);
    if (existing) {
      // Cheap socket check — half-dead TCP sockets can linger in the map
      // without triggering the 'close' event.
      const socket = (existing.client as any)._sock;
      if (socket && (socket.destroyed || !socket.writable)) {
        console.warn(`[SSH Service] Cached connection for ${sessionId} has a dead socket — removing stale entry`);
        this.connections.delete(sessionId);
        this.stopHealthCheck(sessionId);
        this.clearActiveTunnels(sessionId);
        // Fall through to create a new connection
      } else if (options?.livenessProbe) {
        // Active liveness probe — only run when the caller explicitly asks
        // for it. Covers the Tailscale edge case where TCP stays writable
        // while SSH is blocked.
        try {
          await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('SSH ping timeout')), 5000);
            existing.client.exec('echo ok', (err, channel) => {
              clearTimeout(timeout);
              if (err) return reject(err);
              channel.on('close', () => resolve());
              channel.on('data', () => undefined); // drain
              channel.stderr.on('data', () => undefined); // drain
            });
          });
          return existing.client;
        } catch (err) {
          console.warn(`[SSH Service] Cached connection for ${sessionId} failed liveness probe: ${err} — reconnecting`);
          existing.client.end();
          this.connections.delete(sessionId);
          this.stopHealthCheck(sessionId);
          this.clearActiveTunnels(sessionId);
          // Fall through to create a new connection
        }
      } else {
        // Socket appears healthy — reuse without an RTT-adding probe.
        return existing.client;
      }
    }

    // Deduplicate: if a connect is already in progress for this session, wait for it
    const pendingKey = `_pending_${sessionId}`;
    if ((this as any)[pendingKey]) {
      await (this as any)[pendingKey];
      const recheck = this.connections.get(sessionId);
      if (recheck) return recheck.client;
    }
    const connectPromise = this.connect(sessionId, config);
    (this as any)[pendingKey] = connectPromise;
    try {
      await connectPromise;
    } finally {
      delete (this as any)[pendingKey];
    }
    const conn = this.connections.get(sessionId);
    if (!conn) {
      throw new Error('Failed to establish connection');
    }
    return conn.client;
  }

  /**
   * Run an SSH exec with a single auto-reconnect on failure. Used for idempotent
   * read-only operations (transcript fetch/list) where the cost of a spurious
   * retry is low and the win from skipping the liveness probe is large.
   */
  private async execWithRetry(
    sessionId: string,
    config: SSHConfig,
    command: string,
    options?: { pty?: boolean }
  ): Promise<string> {
    const client = await this.getConnection(sessionId, config);
    try {
      return await this.execCommand(client, command, options);
    } catch (err) {
      console.warn(`[SSH Service] execWithRetry failed first attempt, reconnecting: ${err}`);
      // Drop the stale connection and try once more with a fresh one.
      const existing = this.connections.get(sessionId);
      if (existing) {
        try { existing.client.end(); } catch { /* best-effort */ }
        this.connections.delete(sessionId);
        this.stopHealthCheck(sessionId);
        this.clearActiveTunnels(sessionId);
      }
      const fresh = await this.getConnection(sessionId, config);
      return this.execCommand(fresh, command, options);
    }
  }

  private closeSshConnection(sessionId: string): void {
    this.stopHealthCheck(sessionId);

    const conn = this.connections.get(sessionId);
    if (conn) {
      try {
        conn.client.end();
      } catch (error) {
        console.error('[SSH Service] Error disconnecting:', error);
      }
      this.connections.delete(sessionId);
      this.clearActiveTunnels(sessionId);
    }
  }

  private getRemoteBridgeInstallKey(config: SSHConfig): string {
    return `${config.username}@${config.host}:${config.port || 22}`;
  }

  private quoteForShell(value: string): string {
    return `'${value.replace(/'/g, "'\\''")}'`;
  }

  private getRemoteCommandPathPrefix(config: SSHConfig): string {
    return `export PATH="/home/${config.username}/.local/bin:/home/${config.username}/.cursor/bin:/home/${config.username}/.bun/bin:/home/${config.username}/.npm-global/bin:/home/${config.username}/bin:$HOME/.local/bin:$HOME/.cursor/bin:$HOME/.bun/bin:$HOME/.npm-global/bin:$HOME/bin:$HOME/.cargo/bin:/usr/local/bin:/usr/bin:$PATH"; for d in "$HOME"/.nvm/versions/node/*/bin; do [ -d "$d" ] && PATH="$d:$PATH"; done; export PATH`;
  }

  private buildRemoteCliDetectionCommand(config: SSHConfig): string {
    return `
${this.getRemoteCommandPathPrefix(config)}
detect_cli() {
  key="$1"
  shift
  for bin in "$@"; do
    if command -v "$bin" >/dev/null 2>&1; then
      printf '%s=1\\n' "$key"
      return
    fi
  done
  printf '%s=0\\n' "$key"
}

detect_cli claude claude
detect_cli codex codex
detect_cli cursor cursor-agent agent
detect_cli opencode opencode npx
detect_cli antigravity agy
detect_cli prime prime-agent
`;
  }

  private parseRemoteCliCapabilities(output: string): RemoteCliCapabilities {
    const capabilities: RemoteCliCapabilities = {
      claude: false,
      codex: false,
      cursor: false,
      antigravity: false,
      opencode: false,
      prime: false,
    };

    for (const line of output.split('\n')) {
      const match = /^(claude|codex|cursor|antigravity|opencode|prime)=(0|1)$/.exec(line.trim());
      if (!match) continue;
      capabilities[match[1] as keyof RemoteCliCapabilities] = match[2] === '1';
    }

    return capabilities;
  }

  private getMissingRemoteCliSetupCommands(capabilities: RemoteCliCapabilities): RemoteCliSetupCommand[] {
    return (Object.keys(REMOTE_CLI_SETUP_COMMANDS) as Array<keyof RemoteCliCapabilities>)
      .filter((harness) => !capabilities[harness])
      .map((harness) => REMOTE_CLI_SETUP_COMMANDS[harness]);
  }

  private getRemoteCliCapabilitiesCacheKey(config: SSHConfig): string {
    return `${config.username}@${config.host}:${config.port || 22}`;
  }

  getCachedRemoteCliCapabilities(config: SSHConfig): RemoteCliCapabilities | undefined {
    const cached = this.remoteCliCapabilitiesCache.get(this.getRemoteCliCapabilitiesCacheKey(config));
    if (!cached || Date.now() - cached.fetchedAt >= this.REMOTE_CLI_CAPABILITIES_TTL) {
      return undefined;
    }
    return cached.capabilities;
  }

  async detectRemoteCliCapabilities(
    sessionId: string,
    config: SSHConfig,
    options?: { force?: boolean },
  ): Promise<RemoteCliCapabilities> {
    const cacheKey = this.getRemoteCliCapabilitiesCacheKey(config);
    const cached = this.getCachedRemoteCliCapabilities(config);
    if (!options?.force && cached) {
      return cached;
    }

    if (!options?.force) {
      const pending = this.remoteCliCapabilitiesDetections.get(cacheKey);
      if (pending) {
        return pending;
      }
    }

    const detection = (async () => {
      let capabilities: RemoteCliCapabilities = {
        claude: false,
        codex: false,
        cursor: false,
        antigravity: false,
        opencode: false,
        prime: false,
      };

      try {
        const client = await this.getConnection(sessionId, config);
        capabilities = this.parseRemoteCliCapabilities(
          await this.execCommand(client, this.buildRemoteCliDetectionCommand(config))
        );

        this.remoteCliCapabilitiesCache.set(cacheKey, {
          capabilities,
          fetchedAt: Date.now(),
        });
        console.log('[SSH Service] Remote CLI capabilities:', capabilities);
      } catch (error) {
        console.warn('[SSH Service] Failed to detect remote CLI capabilities:', error);
        if (cached) {
          return cached;
        }
      }

      return capabilities;
    })();

    if (!options?.force) {
      this.remoteCliCapabilitiesDetections.set(cacheKey, detection);
      try {
        return await detection;
      } finally {
        this.remoteCliCapabilitiesDetections.delete(cacheKey);
      }
    }

    return detection;
  }

  async detectRemoteCodexSandbox(
    sessionId: string,
    config: SSHConfig,
    options?: { force?: boolean },
  ): Promise<{ supported: boolean; reason?: string }> {
    const cacheKey = this.getRemoteCliCapabilitiesCacheKey(config);
    const cached = this.remoteCodexSandboxCache.get(cacheKey);
    if (
      !options?.force
      && cached
      && Date.now() - cached.fetchedAt < this.REMOTE_CODEX_SANDBOX_TTL
    ) {
      return { supported: cached.supported, reason: cached.reason };
    }

    if (!options?.force) {
      const pending = this.remoteCodexSandboxDetections.get(cacheKey);
      if (pending) return pending;
    }

    const detection = (async (): Promise<{ supported: boolean; reason?: string }> => {
      try {
        const client = await this.getConnection(sessionId, config);
        const output = await this.execCommand(client, `
${this.getRemoteCommandPathPrefix(config)}
if ! command -v codex >/dev/null 2>&1; then
  printf 'supported=0\\nreason=Codex CLI is unavailable\\n'
  exit 0
fi
probe_output="$(codex sandbox -- /bin/true 2>&1)"
probe_status=$?
if [ "$probe_status" -eq 0 ]; then
  printf 'supported=1\\n'
else
  printf 'supported=0\\n'
  printf 'reason=%s\\n' "$(printf '%s\\n' "$probe_output" | tail -n 1 | tr '\\n' ' ')"
fi
`);
        const supported = /^supported=1$/m.test(output);
        const reason = output.match(/^reason=(.+)$/m)?.[1]?.trim();
        const result = { supported, ...(reason ? { reason } : {}) };
        this.remoteCodexSandboxCache.set(cacheKey, {
          ...result,
          fetchedAt: Date.now(),
        });
        console.log(
          `[SSH Service] Remote Codex sandbox: ${supported ? 'supported' : 'unavailable'}`
          + `${reason ? ` (${reason})` : ''}`
        );
        return result;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.warn('[SSH Service] Failed to probe remote Codex sandbox:', reason);
        return { supported: false, reason };
      }
    })();

    if (!options?.force) {
      this.remoteCodexSandboxDetections.set(cacheKey, detection);
      try {
        return await detection;
      } finally {
        this.remoteCodexSandboxDetections.delete(cacheKey);
      }
    }

    return detection;
  }

  /**
   * v0.5.83 briefly installed the default output contract as a globally
   * discoverable Claude/Codex skill. Its "every message" trigger forces the
   * harness to shell-read SKILL.md on every turn even though Build now supplies
   * the complete contract once as native developer/system instructions.
   * Disable only byte-for-byte copies of that legacy bundled file and preserve
   * them beside the original path for recovery.
   */
  async disableLegacyBundledOutputSkills(sessionId: string, config: SSHConfig): Promise<string[]> {
    const cacheKey = this.getRemoteCliCapabilitiesCacheKey(config);
    if (this.migratedLegacyOutputSkills.has(cacheKey)) return [];

    const client = await this.getConnection(sessionId, config);
    const output = await this.execCommand(client, `
legacy_hash='${LEGACY_BUNDLED_ADHD_SKILL_SHA256}'
for skill_file in "$HOME/.codex/skills/i-have-adhd/SKILL.md" "$HOME/.claude/skills/i-have-adhd/SKILL.md"; do
  test -f "$skill_file" || continue
  if command -v sha256sum >/dev/null 2>&1; then
    actual_hash="$(sha256sum "$skill_file" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual_hash="$(shasum -a 256 "$skill_file" | awk '{print $1}')"
  else
    continue
  fi
  test "$actual_hash" = "$legacy_hash" || continue
  backup_path="${'${skill_file}'}.build-legacy-disabled-944ddb6a"
  if test -e "$backup_path"; then
    backup_path="${'${backup_path}'}-$(date +%s)"
  fi
  mv "$skill_file" "$backup_path"
  printf 'disabled=%s\\n' "$skill_file"
done
`);
    const disabled = output
      .split('\n')
      .filter((line) => line.startsWith('disabled='))
      .map((line) => line.slice('disabled='.length));
    this.migratedLegacyOutputSkills.add(cacheKey);
    if (disabled.length > 0) {
      console.log(`[SSH Service] Disabled legacy per-turn output skill copies: ${disabled.join(', ')}`);
    }
    return disabled;
  }

  private async ensureDetachedRemoteBridge(sessionId: string, config: SSHConfig): Promise<RemoteBridgeInstall> {
    const key = this.getRemoteBridgeInstallKey(config);
    const existing = this.remoteBridgeReady.get(key);
    if (existing) {
      const install = await existing;
      // The bridge executable is installed under the remote user's home, not
      // inside the per-turn /tmp job directory. Do not probe the same stable
      // file again for every channel and every turn. A launch failure still
      // clears this cache and performs one clean reinstall below.
      const lastValidatedAt = this.remoteBridgeValidatedAt.get(key) || 0;
      if (Date.now() - lastValidatedAt < 5 * 60_000) {
        return install;
      }
      try {
        const client = await this.getConnection(sessionId, config);
        const validation = await this.execCommand(
          client,
          `test -s ${this.quoteForShell(install.bridgePath)} && echo ready || echo missing`
        );
        if (validation.trim().split('\n').pop() === 'ready') {
          this.remoteBridgeValidatedAt.set(key, Date.now());
          return install;
        }
      } catch (error) {
        console.warn('[SSH Service] Failed to validate cached detached bridge install:', error);
      }

      // /tmp may be cleaned independently of the desktop app. Never retain a
      // promise that points at a vanished installer for the rest of app life.
      const current = this.remoteBridgeReady.get(key);
      if (current && current !== existing) {
        return current;
      }
      this.remoteBridgeReady.delete(key);
      this.remoteBridgeValidatedAt.delete(key);
      console.warn('[SSH Service] Cached detached bridge install is missing; reinstalling');
    }

    const promise = (async () => {
      const client = await this.getConnection(sessionId, config);

      const nodeResult = await this.execCommand(
        client,
        `${this.getRemoteCommandPathPrefix(config)} && (command -v node || command -v nodejs || echo "__NODE_NOT_FOUND__")`
      );
      const nodeCommand = nodeResult.trim().split('\n').find((line) => line.trim().length > 0) || '';
      if (!nodeCommand || nodeCommand === '__NODE_NOT_FOUND__') {
        throw new Error('Remote machine needs node or nodejs installed to keep SSH sessions running after disconnects.');
      }

      const homeResult = await this.execCommand(client, `printf '%s\n' "$HOME"`);
      const remoteHome = homeResult.trim().split('\n').filter(Boolean).pop() || '';
      if (!remoteHome.startsWith('/')) {
        throw new Error('Remote HOME is unavailable; cannot install the detached process bridge.');
      }
      const installDir = `${remoteHome.replace(/\/+$/, '')}/.build/bridge`;
      const bridgePath = `${installDir}/claudette-remote-bridge.js`;

      await this.execCommand(
        client,
        `mkdir -p ${this.quoteForShell(installDir)} ${this.quoteForShell('/tmp/claudette-ssh-bridge')} && `
        + `chmod 700 ${this.quoteForShell(installDir)} ${this.quoteForShell('/tmp/claudette-ssh-bridge')}`
      );
      await this.writeRemoteFile(sessionId, config, bridgePath, REMOTE_DETACHED_BRIDGE_SCRIPT);
      await this.execCommand(client, `chmod 700 ${this.quoteForShell(bridgePath)}`);

      return { bridgePath, nodeCommand };
    })().catch((error) => {
      this.remoteBridgeReady.delete(key);
      throw error;
    });

    this.remoteBridgeReady.set(key, promise);
    const install = await promise;
    this.remoteBridgeValidatedAt.set(key, Date.now());
    return install;
  }

  private createDetachedBridgeConfig(
    sessionId: string,
    options: RemoteCommandProcessOptions
  ): DetachedRemoteBridgeConfig {
    const jobId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const jobDir = `${this.getDetachedBridgeSessionDir(sessionId)}/${jobId}`;
    const env = Object.fromEntries(
      Object.entries(options.env || {}).filter(([, value]) => value !== undefined)
    ) as Record<string, string>;

    return {
      jobDir,
      socketPath: `${jobDir}/stdin.sock`,
      logPath: `${jobDir}/stdout.log`,
      exitPath: `${jobDir}/exit.json`,
      eofPath: `${jobDir}/stdin.eof`,
      pidPath: `${jobDir}/pid`,
      command: options.command,
      recoveryCommand: options.recoveryCommand,
      args: options.args,
      cwd: normalizeRemoteWorkdir(options.cwd) || '.',
      env,
    };
  }

  /**
   * A remote command that lives only as long as this SSH connection, with no
   * detached bridge job. For relays (e.g. `codex app-server proxy`) whose work
   * survives elsewhere: a stranded bridge job would look like a live turn.
   */
  createConnectionOwnedCommandProcess(
    sessionId: string,
    config: SSHConfig,
    options: RemoteCommandProcessOptions
  ): SpawnedProcess {
    return this.createDirectCommandProcess(sessionId, config, options);
  }

  private createDirectCommandProcess(
    sessionId: string,
    config: SSHConfig,
    options: RemoteCommandProcessOptions
  ): SpawnedProcess {
    const passThrough = {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
    };

    let channel: ClientChannel | null = null;
    let killed = false;
    let exitCode: number | null = null;
    const emitter = new EventEmitter();
    const closeStdinOnEnd = options.closeStdinOnEnd === true;
    let stdinEnded = false;

    const envExports = Object.entries(options.env || {})
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `export ${key}=${this.quoteForShell(value || '')}`);

    const escapedArgs = options.args.map((arg) => {
      if (arg.includes(' ') || arg.includes('"') || arg.includes("'") || arg.includes('{')) {
        return this.quoteForShell(arg);
      }
      return arg;
    }).join(' ');

    const command = [
      this.getRemoteCommandPathPrefix(config),
      options.cwd ? this.getRemoteWorkdirCdCommand(options.cwd) : '',
      ...envExports,
      `exec ${options.command} ${escapedArgs}`,
    ].filter(Boolean).join(' && ');

    const abortHandler = () => {
      killed = true;
      if (channel) {
        try {
          channel.signal('TERM');
          channel.close();
        } catch (error) {
          console.error('[SSH Service] Error closing direct SSH command on abort:', error);
        }
      }
    };
    options.signal?.addEventListener('abort', abortHandler);

    const pendingData: Buffer[] = [];
    let channelReady = false;

    passThrough.stdin.on('data', (data: Buffer) => {
      if (channelReady && channel) {
        channel.stdin.write(data);
      } else {
        pendingData.push(data);
      }
    });

    passThrough.stdin.on('end', () => {
      stdinEnded = true;
      if (closeStdinOnEnd && channelReady && channel) {
        channel.stdin.end();
      }
    });

    (async () => {
      try {
        const client = await this.getConnection(sessionId, config);
        client.exec(command, { pty: false }, (err, ch) => {
          if (err) {
            emitter.emit('error', err);
            passThrough.stdout.end();
            options.signal?.removeEventListener('abort', abortHandler);
            return;
          }

          channel = ch;
          channelReady = true;
          for (const data of pendingData) {
            ch.stdin.write(data);
          }
          pendingData.length = 0;
          if (stdinEnded && closeStdinOnEnd) {
            ch.stdin.end();
          }

          ch.on('data', (data: Buffer) => {
            passThrough.stdout.write(data);
          });

          ch.stderr.on('data', (data: Buffer) => {
            passThrough.stdout.write(data);
          });

          let exitEmitted = false;

          ch.on('exit', (code: number | null, signal: string | undefined) => {
            if (exitEmitted) return;
            exitEmitted = true;
            exitCode = code;
            emitter.emit('exit', code, signal as NodeJS.Signals | null);
          });

          ch.on('close', () => {
            // close fires after exit (or instead of exit on connection drop).
            // Only emit exit here if the exit event never fired — and use
            // code 1 (not undefined) so the SDK treats it as a real exit.
            if (!exitEmitted) {
              exitEmitted = true;
              exitCode = exitCode ?? 1;
              emitter.emit('exit', exitCode, null);
            }
            passThrough.stdout.end();
            options.signal?.removeEventListener('abort', abortHandler);
          });

          ch.on('error', (error: Error) => {
            emitter.emit('error', error);
          });
        });
      } catch (error) {
        emitter.emit('error', error instanceof Error ? error : new Error(String(error)));
        passThrough.stdout.end();
        options.signal?.removeEventListener('abort', abortHandler);
      }
    })();

    return {
      stdin: passThrough.stdin,
      stdout: passThrough.stdout,
      get killed() {
        return killed;
      },
      get exitCode() {
        return exitCode;
      },
      kill(signal: NodeJS.Signals): boolean {
        if (killed) return false;
        killed = true;
        if (channel) {
          try {
            channel.signal(signal === 'SIGKILL' ? 'KILL' : 'TERM');
            return true;
          } catch {
            try {
              channel.close();
              return true;
            } catch {
              return false;
            }
          }
        }
        return false;
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      on(event: string, listener: (...args: any[]) => void) {
        emitter.on(event, listener);
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      once(event: string, listener: (...args: any[]) => void) {
        emitter.once(event, listener);
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      off(event: string, listener: (...args: any[]) => void) {
        emitter.off(event, listener);
      },
    } as SpawnedProcess;
  }

  createDetachedCommandProcess(
    sessionId: string,
    config: SSHConfig,
    options: RemoteCommandProcessOptions
  ): SpawnedProcess {
    const passThrough = {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
    };

    let killed = false;
    let exitCode: number | null = null;
    const emitter = new EventEmitter();
    const bridge = this.createDetachedBridgeConfig(sessionId, options);
    const closeStdinOnEnd = options.closeStdinOnEnd === true;
    const pendingData: Buffer[] = [];
    let stdinBridgeChannel: ClientChannel | null = null;
    let stdinBridgeOpening: Promise<void> | null = null;
    let stdinBridgeReady = false;
    let stdinEnded = false;
    let stdinEofSignaled = false;
    let readerChannel: ClientChannel | null = null;
    let stdoutOffset = 0;
    let finalized = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let exitPoller: ReturnType<typeof setInterval> | null = null;
    let exitPollInFlight = false;
    let exitPollFailures = 0;
    let lastExitPollWarningAt = 0;
    let fallbackProcess: SpawnedProcess | null = null;
    let bridgeLaunched = false;

    const clearTimers = () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (exitPoller) {
        clearInterval(exitPoller);
        exitPoller = null;
      }
    };

    const scheduleReaderReconnect = () => {
      if (finalized || killed || reconnectTimer) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        attachReader().catch((error) => {
          console.warn('[SSH Service] Failed to reattach remote stdout bridge:', error);
          scheduleReaderReconnect();
        });
      }, 1000);
    };

    const signalRemoteStdinEof = async (): Promise<void> => {
      if (stdinEofSignaled || !closeStdinOnEnd || fallbackProcess) return;
      stdinEofSignaled = true;
      try {
        const client = await this.getConnection(sessionId, config);
        await this.execCommand(client, `touch ${this.quoteForShell(bridge.eofPath)}`);
      } catch (error) {
        stdinEofSignaled = false;
        throw error;
      }
    };

    const writeToStdinBridge = (data: Buffer): boolean => {
      if (!stdinBridgeReady || !stdinBridgeChannel) return false;
      stdinBridgeChannel.write(data);
      return true;
    };

    const endStdinBridge = (): void => {
      if (!stdinBridgeReady || !stdinBridgeChannel) return;
      stdinBridgeChannel.end();
    };

    const openStdinBridge = (): Promise<void> => {
      if (finalized || killed || fallbackProcess || stdinBridgeReady || stdinBridgeChannel) {
        return Promise.resolve();
      }
      if (!bridgeLaunched) {
        return Promise.resolve();
      }
      if (stdinBridgeOpening) {
        return stdinBridgeOpening;
      }

      stdinBridgeOpening = (async () => {
        const install = await this.ensureDetachedRemoteBridge(sessionId, config);
        const client = await this.getConnection(sessionId, config);
        const command = `${this.getRemoteCommandPathPrefix(config)} && ${install.nodeCommand} ${this.quoteForShell(install.bridgePath)} stdin ${this.quoteForShell(bridge.socketPath)}`;

        await new Promise<void>((resolve, reject) => {
          let settled = false;
          let readyBuffer = '';

          const fail = (error: Error) => {
            if (settled) return;
            settled = true;
            stdinBridgeReady = false;
            stdinBridgeChannel = null;
            reject(error);
          };

          const markReady = (channel: ClientChannel) => {
            if (settled) return;
            settled = true;
            stdinBridgeChannel = channel;
            stdinBridgeReady = true;

            const queuedBytes = pendingData.reduce((total, chunk) => total + chunk.length, 0);
            console.log(`[SSH Service] Remote stdin bridge ready for ${sessionId}; flushing ${queuedBytes} queued bytes`);

            for (const chunk of pendingData) {
              channel.write(chunk);
            }
            pendingData.length = 0;

            if (stdinEnded && closeStdinOnEnd) {
              channel.end();
              signalRemoteStdinEof().catch((error) => {
                console.warn('[SSH Service] Failed to signal remote stdin EOF:', error);
              });
            }

            resolve();
          };

          client.exec(command, (err, channel) => {
            if (err) {
              fail(err);
              return;
            }

            stdinBridgeChannel = channel;

            channel.on('data', (data: Buffer) => {
              if (settled) return;
              readyBuffer += data.toString('utf8');
              if (readyBuffer.includes('[stdin-ready]')) {
                markReady(channel);
              }
            });
            channel.on('close', () => {
              const wasReady = stdinBridgeReady;
              stdinBridgeReady = false;
              stdinBridgeChannel = null;
              if (!settled && !wasReady) {
                fail(new Error('Remote stdin bridge closed before it was ready'));
              }
            });
            channel.on('error', (error: Error) => {
              stdinBridgeReady = false;
              stdinBridgeChannel = null;
              if (!settled) {
                fail(error);
              }
            });
            channel.stderr.on('data', (data: Buffer) => {
              const message = data.toString('utf8').trim();
              if (message) {
                console.warn('[SSH Service] Remote stdin bridge stderr:', message);
                if (!settled) {
                  fail(new Error(message));
                }
              }
            });
          });
        });
      })().finally(() => {
        stdinBridgeOpening = null;
      });

      return stdinBridgeOpening;
    };

    const fetchRemainingOutput = async (): Promise<void> => {
      const client = await this.getConnection(sessionId, config);
      const remaining = await this.execCommand(
        client,
        `tail -c +${stdoutOffset + 1} ${this.quoteForShell(bridge.logPath)} 2>/dev/null || true`
      );
      if (remaining) {
        stdoutOffset += Buffer.byteLength(remaining);
        passThrough.stdout.write(Buffer.from(remaining));
      }
    };

    const finalize = async (code: number | null, signal: NodeJS.Signals | null, flushRemaining: boolean): Promise<void> => {
      if (finalized) return;
      finalized = true;
      clearTimers();

      if (readerChannel) {
        try {
          readerChannel.close();
        } catch {
          // Best-effort bridge teardown.
        }
        readerChannel = null;
      }
      if (stdinBridgeChannel) {
        try {
          stdinBridgeChannel.close();
        } catch {
          // Best-effort bridge teardown.
        }
        stdinBridgeChannel = null;
        stdinBridgeReady = false;
      }

      if (flushRemaining) {
        try {
          await fetchRemainingOutput();
        } catch (error) {
          console.warn('[SSH Service] Failed to fetch trailing remote bridge output:', error);
        }
      }

      exitCode = code;
      emitter.emit('exit', code, signal);
      passThrough.stdout.end();
      options.signal?.removeEventListener('abort', abortHandler);
      if (flushRemaining && !killed) {
        void this.markDetachedBridgeJobRecovered(sessionId, config, bridge.jobDir);
      }
    };

    const attachReader = async (): Promise<void> => {
      if (finalized || killed || readerChannel) return;
      const client = await this.getConnection(sessionId, config);
      const command = `touch ${this.quoteForShell(bridge.logPath)} && tail -c +${stdoutOffset + 1} -F ${this.quoteForShell(bridge.logPath)}`;

      await new Promise<void>((resolve, reject) => {
        client.exec(command, (err, channel) => {
          if (err) {
            reject(err);
            return;
          }

          readerChannel = channel;
          channel.on('data', (data: Buffer) => {
            stdoutOffset += data.length;
            passThrough.stdout.write(data);
          });
          channel.stderr.on('data', () => {
            // tail -F can emit transient reopen messages; ignore them.
          });
          channel.on('close', () => {
            readerChannel = null;
            if (!finalized && !killed) {
              scheduleReaderReconnect();
            }
          });
          channel.on('error', (error: Error) => {
            console.warn('[SSH Service] Detached stdout bridge error:', error.message);
          });

          resolve();
        });
      });
    };

    const pollForExit = async (): Promise<void> => {
      if (finalized || killed || exitPollInFlight) return;
      exitPollInFlight = true;
      try {
        const client = await this.getConnection(sessionId, config);
        const output = await this.execCommand(
          client,
          `test -f ${this.quoteForShell(bridge.exitPath)} && cat ${this.quoteForShell(bridge.exitPath)} || echo ""`
        );
        if (!output.trim()) {
          return;
        }

        let parsed: { code?: number | null; signal?: string | null } = {};
        try {
          parsed = JSON.parse(output.trim());
        } catch {
          parsed = {};
        }

        await finalize(
          typeof parsed.code === 'number' ? parsed.code : null,
          (parsed.signal as NodeJS.Signals | null) || null,
          true
        );
        exitPollFailures = 0;
      } catch (error) {
        exitPollFailures += 1;
        const now = Date.now();
        if (lastExitPollWarningAt === 0 || now - lastExitPollWarningAt >= 30_000) {
          console.warn(`[SSH Service] Detached bridge exit poll failed (${exitPollFailures} attempt${exitPollFailures === 1 ? '' : 's'}):`, error);
          lastExitPollWarningAt = now;
          exitPollFailures = 0;
        }
      } finally {
        exitPollInFlight = false;
      }
    };

    const abortHandler = () => {
      killed = true;
      if (fallbackProcess) {
        fallbackProcess.kill('SIGTERM');
        return;
      }
      if (readerChannel) {
        try {
          readerChannel.close();
        } catch {
          // Best-effort bridge teardown.
        }
      }
      if (stdinBridgeChannel) {
        try {
          stdinBridgeChannel.close();
        } catch {
          // Best-effort bridge teardown.
        }
      }
      void this.killDetachedProcess(sessionId, config, bridge).finally(() => {
        void finalize(exitCode, 'SIGTERM', false);
      });
    };

    options.signal?.addEventListener('abort', abortHandler);

    passThrough.stdin.on('data', (data: Buffer) => {
      if (writeToStdinBridge(data)) {
        return;
      }

      pendingData.push(data);
      if (bridgeLaunched) {
        void openStdinBridge().catch((error) => {
          console.warn('[SSH Service] Failed to attach remote stdin bridge:', error);
        });
      }
    });

    passThrough.stdin.on('end', () => {
      stdinEnded = true;
      if (closeStdinOnEnd && stdinBridgeReady && stdinBridgeChannel) {
        endStdinBridge();
        void signalRemoteStdinEof().catch((error) => {
          console.warn('[SSH Service] Failed to signal remote stdin EOF:', error);
        });
      }
    });

    void (async () => {
      try {
        const launchState = await this.launchDetachedRemoteBridge(sessionId, config, bridge);
        bridgeLaunched = true;
        // Both channels depend on the detached process, but not on each other.
        // Opening them in sequence adds a full SSH round trip to every remote
        // harness turn before its first JSON-RPC request can be written.
        await Promise.all([
          attachReader(),
          launchState === 'running' ? openStdinBridge() : Promise.resolve(),
        ]);
        exitPoller = setInterval(() => {
          void pollForExit();
        }, DETACHED_EXIT_POLL_MS);
        if (launchState === 'exited') {
          void pollForExit();
        }
      } catch (error) {
        if (bridgeLaunched) {
          console.warn('[SSH Service] Detached bridge launched but initial attach failed; retrying:', error);
          scheduleReaderReconnect();
          void openStdinBridge().catch((attachError) => {
            console.warn('[SSH Service] Failed to reattach remote stdin bridge:', attachError);
          });
          exitPoller = setInterval(() => {
            void pollForExit();
          }, DETACHED_EXIT_POLL_MS);
          return;
        }

        if (error instanceof Error && error.message.includes('Remote workdir not found')) {
          console.warn('[SSH Service] Detached bridge refused missing remote workdir:', error.message);
          emitter.emit('error', error);
          passThrough.stdout.end();
          options.signal?.removeEventListener('abort', abortHandler);
          return;
        }

        if (options.requireDetached) {
          const detachedError = new Error(
            `Persistent remote process could not start because the detached SSH bridge failed: ${error instanceof Error ? error.message : String(error)}`
          );
          console.error('[SSH Service] Refusing direct SSH fallback for persistent harness turn:', detachedError);
          clearTimers();
          emitter.emit('error', detachedError);
          passThrough.stdout.end();
          options.signal?.removeEventListener('abort', abortHandler);
          return;
        }

        console.warn('[SSH Service] Detached bridge unavailable, falling back to direct SSH exec:', error);
        const direct = this.createDirectCommandProcess(sessionId, config, options);
        fallbackProcess = direct;

        passThrough.stdin.removeAllListeners('data');
        passThrough.stdin.removeAllListeners('end');
        passThrough.stdin.on('data', (data: Buffer) => {
          direct.stdin.write(data);
        });
        passThrough.stdin.on('end', () => {
          if (closeStdinOnEnd) {
            direct.stdin.end();
          }
        });
        direct.stdout.on('data', (data: Buffer) => {
          passThrough.stdout.write(data);
        });
        direct.on('exit', (code, signal) => {
          exitCode = code;
          emitter.emit('exit', code, signal);
          passThrough.stdout.end();
        });
        direct.on('error', (err) => {
          emitter.emit('error', err);
          passThrough.stdout.end();
        });

        if (pendingData.length > 0) {
          for (const chunk of pendingData) {
            direct.stdin.write(chunk);
          }
          pendingData.length = 0;
        }
        if (stdinEnded && closeStdinOnEnd) {
          direct.stdin.end();
        }
      }
    })();

    return {
      stdin: passThrough.stdin,
      stdout: passThrough.stdout,
      get killed() {
        return killed;
      },
      get exitCode() {
        return exitCode;
      },
      remoteBridgeJobDir: bridge.jobDir,
      kill: (signal: NodeJS.Signals) => {
        if (killed) return false;
        killed = true;
        if (fallbackProcess) {
          return fallbackProcess.kill(signal);
        }
        void this.killDetachedProcess(sessionId, config, bridge).finally(() => {
          void finalize(exitCode, signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM', false);
        });
        return true;
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      on(event: string, listener: (...args: any[]) => void) {
        emitter.on(event, listener);
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      once(event: string, listener: (...args: any[]) => void) {
        emitter.once(event, listener);
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      off(event: string, listener: (...args: any[]) => void) {
        emitter.off(event, listener);
      },
    } as SpawnedProcess;
  }

  private createDetachedBridgeConfigFromJob(job: DetachedRemoteBridgeJob): DetachedRemoteBridgeConfig {
    return {
      jobDir: job.jobDir,
      socketPath: job.socketPath,
      logPath: job.logPath,
      exitPath: job.exitPath,
      eofPath: job.eofPath,
      pidPath: job.pidPath,
      command: 'claude',
      recoveryCommand: job.command,
      args: [],
      cwd: '.',
      env: {},
    };
  }

  async attachLatestDetachedCommandProcess(
    sessionId: string,
    config: SSHConfig,
    signal?: AbortSignal
  ): Promise<AttachedDetachedRemoteProcess | null> {
    // Reattach callers need to distinguish "there is no job" from "the SSH
    // transport is currently unavailable". The latter must remain retryable
    // across laptop sleep and network changes.
    const job = await this.getLatestRecoverableRemoteProcess(sessionId, config, { throwOnError: true });
    if (!job) {
      return null;
    }

    const process = this.attachDetachedCommandProcess(sessionId, config, job, signal);
    return { process, job };
  }

  private attachDetachedCommandProcess(
    sessionId: string,
    config: SSHConfig,
    job: DetachedRemoteBridgeJob,
    signal?: AbortSignal
  ): SpawnedProcess {
    const passThrough = {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
    };

    const bridge = this.createDetachedBridgeConfigFromJob(job);
    const emitter = new EventEmitter();
    let killed = false;
    let exitCode: number | null = null;
    const pendingData: Buffer[] = [];
    let stdinBridgeChannel: ClientChannel | null = null;
    let stdinBridgeOpening: Promise<void> | null = null;
    let stdinBridgeReady = false;
    let stdinReconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let readerChannel: ClientChannel | null = null;
    let stdoutOffset = 0;
    let finalized = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let exitPoller: ReturnType<typeof setInterval> | null = null;
    let exitPollInFlight = false;
    let exitPollFailures = 0;
    let lastExitPollWarningAt = 0;

    const clearTimers = () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (exitPoller) {
        clearInterval(exitPoller);
        exitPoller = null;
      }
      if (stdinReconnectTimer) {
        clearTimeout(stdinReconnectTimer);
        stdinReconnectTimer = null;
      }
    };

    const scheduleStdinReconnect = () => {
      if (finalized || killed || stdinReconnectTimer || pendingData.length === 0) return;
      stdinReconnectTimer = setTimeout(() => {
        stdinReconnectTimer = null;
        void openStdinBridge().catch((error) => {
          console.warn('[SSH Service] Failed to reattach recovered remote stdin bridge:', error);
          scheduleStdinReconnect();
        });
      }, 1000);
    };

    const openStdinBridge = (): Promise<void> => {
      if (finalized || killed || stdinBridgeReady || stdinBridgeChannel) {
        return Promise.resolve();
      }
      if (stdinBridgeOpening) return stdinBridgeOpening;

      stdinBridgeOpening = (async () => {
        const install = await this.ensureDetachedRemoteBridge(sessionId, config);
        const client = await this.getConnection(sessionId, config);
        const command = `${this.getRemoteCommandPathPrefix(config)} && ${install.nodeCommand} ${this.quoteForShell(install.bridgePath)} stdin ${this.quoteForShell(bridge.socketPath)}`;

        await new Promise<void>((resolve, reject) => {
          let settled = false;
          let readyBuffer = '';

          const fail = (error: Error) => {
            if (settled) return;
            settled = true;
            stdinBridgeReady = false;
            stdinBridgeChannel = null;
            reject(error);
          };

          client.exec(command, (err, channel) => {
            if (err) {
              fail(err);
              return;
            }

            stdinBridgeChannel = channel;
            channel.on('data', (data: Buffer) => {
              if (settled) return;
              readyBuffer += data.toString('utf8');
              if (!readyBuffer.includes('[stdin-ready]')) return;

              settled = true;
              stdinBridgeReady = true;
              const queuedBytes = pendingData.reduce((total, chunk) => total + chunk.length, 0);
              console.log(`[SSH Service] Recovered remote stdin bridge ready for ${sessionId}; flushing ${queuedBytes} queued bytes`);
              for (const chunk of pendingData) channel.write(chunk);
              pendingData.length = 0;
              resolve();
            });
            channel.on('close', () => {
              const wasReady = stdinBridgeReady;
              stdinBridgeReady = false;
              stdinBridgeChannel = null;
              if (!settled && !wasReady) {
                fail(new Error('Recovered remote stdin bridge closed before it was ready'));
              } else if (!finalized && !killed && pendingData.length > 0) {
                scheduleStdinReconnect();
              }
            });
            channel.on('error', (error: Error) => {
              stdinBridgeReady = false;
              stdinBridgeChannel = null;
              if (!settled) fail(error);
              else scheduleStdinReconnect();
            });
            channel.stderr.on('data', (data: Buffer) => {
              const message = data.toString('utf8').trim();
              if (message && !settled) fail(new Error(message));
            });
          });
        });
      })().finally(() => {
        stdinBridgeOpening = null;
      });

      return stdinBridgeOpening;
    };

    passThrough.stdin.on('data', (data: Buffer) => {
      if (stdinBridgeReady && stdinBridgeChannel) {
        stdinBridgeChannel.write(data);
        return;
      }
      pendingData.push(data);
      void openStdinBridge().catch((error) => {
        console.warn('[SSH Service] Recovered remote stdin bridge unavailable; retrying:', error);
        scheduleStdinReconnect();
      });
    });

    const scheduleReaderReconnect = () => {
      if (finalized || killed || reconnectTimer) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        attachReader().catch((error) => {
          console.warn('[SSH Service] Failed to reattach recovered remote stdout bridge:', error);
          scheduleReaderReconnect();
        });
      }, 1000);
    };

    const fetchRemainingOutput = async (): Promise<void> => {
      const client = await this.getConnection(sessionId, config);
      const remaining = await this.execCommand(
        client,
        `tail -c +${stdoutOffset + 1} ${this.quoteForShell(bridge.logPath)} 2>/dev/null || true`
      );
      if (remaining) {
        stdoutOffset += Buffer.byteLength(remaining);
        passThrough.stdout.write(Buffer.from(remaining));
      }
    };

    const finalize = async (code: number | null, signalName: NodeJS.Signals | null, flushRemaining: boolean): Promise<void> => {
      if (finalized) return;
      finalized = true;
      clearTimers();

      if (readerChannel) {
        try {
          readerChannel.close();
        } catch {
          // Best-effort bridge teardown.
        }
        readerChannel = null;
      }
      if (stdinBridgeChannel) {
        try {
          stdinBridgeChannel.close();
        } catch {
          // Best-effort bridge teardown.
        }
        stdinBridgeChannel = null;
        stdinBridgeReady = false;
      }

      if (flushRemaining) {
        try {
          await fetchRemainingOutput();
        } catch (error) {
          console.warn('[SSH Service] Failed to fetch trailing recovered bridge output:', error);
        }
      }

      exitCode = code;
      emitter.emit('exit', code, signalName);
      passThrough.stdout.end();
      signal?.removeEventListener('abort', abortHandler);
    };

    const attachReader = async (): Promise<void> => {
      if (finalized || killed || readerChannel) return;
      const client = await this.getConnection(sessionId, config);
      const command = `touch ${this.quoteForShell(bridge.logPath)} && tail -c +${stdoutOffset + 1} -F ${this.quoteForShell(bridge.logPath)}`;

      await new Promise<void>((resolve, reject) => {
        client.exec(command, (err, channel) => {
          if (err) {
            reject(err);
            return;
          }

          readerChannel = channel;
          channel.on('data', (data: Buffer) => {
            stdoutOffset += data.length;
            passThrough.stdout.write(data);
          });
          channel.stderr.on('data', () => {
            // tail -F can emit transient reopen messages; ignore them.
          });
          channel.on('close', () => {
            readerChannel = null;
            if (!finalized && !killed) {
              scheduleReaderReconnect();
            }
          });
          channel.on('error', (error: Error) => {
            console.warn('[SSH Service] Recovered stdout bridge error:', error.message);
          });

          resolve();
        });
      });
    };

    const pollForExit = async (): Promise<void> => {
      if (finalized || killed || exitPollInFlight) return;
      exitPollInFlight = true;
      try {
        const client = await this.getConnection(sessionId, config);
        const output = await this.execCommand(
          client,
          `pid="$(cat ${this.quoteForShell(bridge.pidPath)} 2>/dev/null || true)"; ` +
          'active=0; test -n "$pid" && kill -0 "$pid" 2>/dev/null && active=1; ' +
          `if test -f ${this.quoteForShell(bridge.exitPath)}; then ` +
          `echo __EXIT__; cat ${this.quoteForShell(bridge.exitPath)}; ` +
          'elif test "$active" = "1"; then ' +
          'echo __RUNNING__; ' +
          `elif test -f ${this.quoteForShell(bridge.logPath)} && grep -q '"type":"result"' ${this.quoteForShell(bridge.logPath)} 2>/dev/null; then ` +
          'echo __RESULT__; ' +
          'else echo __GONE__; fi'
        );
        const trimmed = output.trim();
        if (!trimmed || trimmed === '__RUNNING__') {
          return;
        }

        if (trimmed.startsWith('__EXIT__')) {
          const rawJson = trimmed.replace(/^__EXIT__\s*/, '');
          let parsed: { code?: number | null; signal?: string | null } = {};
          try {
            parsed = JSON.parse(rawJson);
          } catch {
            parsed = {};
          }
          await finalize(
            typeof parsed.code === 'number' ? parsed.code : null,
            (parsed.signal as NodeJS.Signals | null) || null,
            true
          );
          return;
        }

        if (trimmed === '__RESULT__') {
          await finalize(0, null, true);
          return;
        }

        if (trimmed === '__GONE__') {
          await finalize(1, null, true);
        }
        exitPollFailures = 0;
      } catch (error) {
        exitPollFailures += 1;
        const now = Date.now();
        if (lastExitPollWarningAt === 0 || now - lastExitPollWarningAt >= 30_000) {
          console.warn(`[SSH Service] Recovered bridge exit poll failed (${exitPollFailures} attempt${exitPollFailures === 1 ? '' : 's'}):`, error);
          lastExitPollWarningAt = now;
          exitPollFailures = 0;
        }
      } finally {
        exitPollInFlight = false;
      }
    };

    const abortHandler = () => {
      killed = true;
      if (readerChannel) {
        try {
          readerChannel.close();
        } catch {
          // Best-effort bridge teardown.
        }
      }
      if (stdinBridgeChannel) {
        try {
          stdinBridgeChannel.close();
        } catch {
          // Best-effort local detach.
        }
      }
      // Aborting a recovered reader is a local detach, not user intent to kill
      // the surviving remote turn. Explicit cancel calls kill()/bridge cleanup.
      void finalize(exitCode, 'SIGTERM', false);
    };

    signal?.addEventListener('abort', abortHandler);

    void (async () => {
      try {
        if (job.completed && !job.active) {
          await finalize(job.hasExitFile ? job.exitCode ?? 1 : 0, null, true);
          return;
        }

        await attachReader();
        await openStdinBridge();
        exitPoller = setInterval(() => {
          void pollForExit();
        }, DETACHED_EXIT_POLL_MS);
        void pollForExit();
      } catch (error) {
        console.warn('[SSH Service] Initial recovered bridge attach failed; retrying:', error);
        scheduleReaderReconnect();
        exitPoller = setInterval(() => {
          void pollForExit();
        }, DETACHED_EXIT_POLL_MS);
      }
    })();

    return {
      stdin: passThrough.stdin,
      stdout: passThrough.stdout,
      get killed() {
        return killed;
      },
      get exitCode() {
        return exitCode;
      },
      kill: (signalName: NodeJS.Signals) => {
        if (killed) return false;
        killed = true;
        void this.killDetachedProcess(sessionId, config, bridge).finally(() => {
          void finalize(exitCode, signalName === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM', false);
        });
        return true;
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      on(event: string, listener: (...args: any[]) => void) {
        emitter.on(event, listener);
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      once(event: string, listener: (...args: any[]) => void) {
        emitter.once(event, listener);
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      off(event: string, listener: (...args: any[]) => void) {
        emitter.off(event, listener);
      },
    } as SpawnedProcess;
  }

  private async launchDetachedRemoteBridge(
    sessionId: string,
    config: SSHConfig,
    bridge: DetachedRemoteBridgeConfig,
    attempt = 0,
  ): Promise<'running' | 'exited'> {
    await this.assertRemoteWorkdirExists(sessionId, config, bridge.cwd);
    const install = await this.ensureDetachedRemoteBridge(sessionId, config);
    const client = await this.getConnection(sessionId, config);

    await this.execCommand(
      client,
      `mkdir -p ${this.quoteForShell(bridge.jobDir)} && chmod 700 ${this.quoteForShell(bridge.jobDir)}`
    );
    await this.execCommand(
      client,
      `find ${this.quoteForShell(this.getDetachedBridgeSessionDir(sessionId))} -mindepth 1 -maxdepth 1 -type d -mmin +360 -exec rm -rf {} + 2>/dev/null || true`
    );
    await this.writeRemoteFile(sessionId, config, `${bridge.jobDir}/config.json`, JSON.stringify(bridge, null, 2));
    await this.writeRemoteFile(sessionId, config, `${bridge.jobDir}/metadata.json`, JSON.stringify({
      sessionId,
      safeSessionId: this.getSafeSessionId(sessionId),
      createdAt: new Date().toISOString(),
      command: bridge.recoveryCommand || bridge.command,
      args: bridge.args,
      cwd: bridge.cwd,
    }, null, 2));
    await this.execCommand(
      client,
      `chmod 600 ${this.quoteForShell(`${bridge.jobDir}/config.json`)} ${this.quoteForShell(`${bridge.jobDir}/metadata.json`)}`
    );

    const launcherLogPath = `${bridge.jobDir}/launcher.log`;
    const startCommand = `${this.getRemoteCommandPathPrefix(config)} && (nohup ${install.nodeCommand} ${this.quoteForShell(install.bridgePath)} spawn ${this.quoteForShell(`${bridge.jobDir}/config.json`)} >${this.quoteForShell(launcherLogPath)} 2>&1 </dev/null & echo __claudette_bridge_started__)`;
    await new Promise<void>((resolve, reject) => {
      client.exec(startCommand, (err, channel) => {
        if (err) {
          reject(err);
          return;
        }

        let settled = false;
        let stderr = '';
        const timeout = setTimeout(() => {
          if (settled) return;
          settled = true;
          try {
            channel.close();
          } catch {
            // The background bridge is detached; channel close is best-effort.
          }
          resolve();
        }, 3000);

        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          try {
            channel.close();
          } catch {
            // The background bridge is detached; channel close is best-effort.
          }
          resolve();
        };

        channel.on('data', (data: Buffer) => {
          if (data.toString('utf8').includes('__claudette_bridge_started__')) {
            finish();
          }
        });
        channel.stderr.on('data', (data: Buffer) => {
          stderr += data.toString('utf8');
        });
        channel.on('close', (code: number) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          if (code !== 0 && stderr.trim()) {
            reject(new Error(stderr.trim()));
          } else {
            resolve();
          }
        });
      });
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const ready = await this.execCommand(
        client,
        `if test -S ${this.quoteForShell(bridge.socketPath)} && test -f ${this.quoteForShell(bridge.logPath)}; then echo running; `
        + `elif test -f ${this.quoteForShell(bridge.exitPath)} && test -f ${this.quoteForShell(bridge.logPath)}; then echo exited; `
        + `else echo waiting; fi`
      );
      const state = ready.trim().split('\n').pop();
      if (state === 'running' || state === 'exited') {
        await this.execCommand(client, `rm -f ${this.quoteForShell(launcherLogPath)}`);
        return state;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    const diagnostic = await this.execCommand(
      client,
      `if test -s ${this.quoteForShell(launcherLogPath)}; then tail -c 2000 ${this.quoteForShell(launcherLogPath)}; `
      + `elif test -s ${this.quoteForShell(bridge.exitPath)}; then cat ${this.quoteForShell(bridge.exitPath)}; `
      + `else echo 'bridge produced no launcher diagnostics'; fi`
    ).catch(() => 'bridge diagnostics unavailable');

    const installKey = this.getRemoteBridgeInstallKey(config);
    this.remoteBridgeReady.delete(installKey);
    this.remoteBridgeValidatedAt.delete(installKey);
    if (attempt === 0) {
      console.warn(`[SSH Service] Detached bridge did not become ready; reinstalling once (${diagnostic.trim()})`);
      await this.killDetachedProcess(sessionId, config, bridge).catch(() => undefined);
      await this.execCommand(
        client,
        `rm -f ${[
          bridge.socketPath,
          bridge.logPath,
          bridge.exitPath,
          bridge.eofPath,
          bridge.pidPath,
          launcherLogPath,
        ].map((path) => this.quoteForShell(path)).join(' ')}`
      );
      return this.launchDetachedRemoteBridge(sessionId, config, bridge, attempt + 1);
    }

    throw new Error(`Timed out waiting for detached remote process bridge: ${diagnostic.trim()}`);
  }

  private async killDetachedProcess(
    sessionId: string,
    config: SSHConfig,
    bridge: DetachedRemoteBridgeConfig
  ): Promise<void> {
    const client = await this.getConnection(sessionId, config);
    await this.execCommand(
      client,
      `if test -f ${this.quoteForShell(bridge.pidPath)}; then kill $(cat ${this.quoteForShell(bridge.pidPath)}) 2>/dev/null || true; fi`
    );
  }

  /**
   * Create a remote process that satisfies SpawnedProcess interface
   * Used by Claude Agent SDK's spawnClaudeCodeProcess hook
   */
  createRemoteProcess(
    sessionId: string,
    config: SSHConfig,
    sdkOptions: SDKSpawnOptions
  ): SpawnedProcess {
    // Build environment exports - only include essential variables for Claude.
    // We explicitly whitelist rather than blacklist to avoid sending unrelated local machine paths/configs.
    // If the app has an Anthropic API key configured, pass it through so the next remote turn uses it
    // immediately instead of relying on whatever OAuth/auth state exists on the remote host.
    const filteredEnv: Record<string, string | undefined> = filterRemoteClaudeEnvironment(sdkOptions.env);
    filteredEnv.CLAUDETTE_SESSION_ID = this.getSafeSessionId(sessionId);

    // Build the command using the SDK's args
    // The SDK passes args like: ["/path/to/cli.js", "--output-format", "stream-json", "--verbose", ...]
    // The first arg may be the local path to the CLI file - we need to filter it out
    // because we'll use the globally installed 'claude' command on the remote machine
    const filteredArgs = filterRemoteClaudeArguments(sdkOptions.args);

    console.log('[SSH Service] Config:', JSON.stringify(config, null, 2));
    console.log('[SSH Service] SDK args (original):', sdkOptions.args);
    console.log('[SSH Service] SDK args (filtered):', filteredArgs);

    // Use the detached bridge instead of direct SSH exec. The bridge keeps the
    // remote Claude process alive across SSH transport drops, streams stdout
    // from an append-only log, and avoids the old tmux/FIFO deadlocks.
    return this.createDetachedCommandProcess(sessionId, config, {
      command: 'claude',
      args: filteredArgs,
      cwd: config.remoteWorkdir,
      env: filteredEnv,
      signal: sdkOptions.signal,
      closeStdinOnEnd: true,
      requireDetached: true,
    });
  }

  createRemoteParableProcess(
    sessionId: string,
    config: SSHConfig,
    sdkOptions: SDKSpawnOptions,
    launcherPath: string,
  ): SpawnedProcess {
    const filteredEnv: Record<string, string | undefined> = filterRemoteClaudeEnvironment(sdkOptions.env);
    filteredEnv.CLAUDETTE_SESSION_ID = this.getSafeSessionId(sessionId);
    const claudeArgs = filterParableClaudeArguments(
      filterRemoteClaudeArguments(sdkOptions.args),
    );
    console.log('[SSH Service] Creating Parable-wrapped remote Claude process:', {
      launcherPath,
      args: claudeArgs,
    });
    return this.createDetachedCommandProcess(sessionId, config, {
      command: launcherPath,
      args: ['--brain', 'auto', '--', ...claudeArgs],
      cwd: config.remoteWorkdir,
      env: filteredEnv,
      signal: sdkOptions.signal,
      closeStdinOnEnd: true,
      requireDetached: true,
      recoveryCommand: 'claude',
    });
  }

  /**
   * Create an interactive shell for terminal use
   */
  async createShell(
    sessionId: string,
    config: SSHConfig
  ): Promise<ClientChannel> {
    const client = await this.getConnection(sessionId, config);

    return new Promise((resolve, reject) => {
      client.shell(
        {
          term: 'xterm-256color',
          cols: 80,
          rows: 24,
        },
        (err, channel) => {
          if (err) {
            reject(err);
            return;
          }

          // Change to remote workdir
          channel.write(`cd "${config.remoteWorkdir}" && clear\n`);
          resolve(channel);
        }
      );
    });
  }

  /**
   * Resize a shell channel
   */
  resizeShell(channel: ClientChannel, cols: number, rows: number): void {
    try {
      channel.setWindow(rows, cols, 0, 0);
    } catch (error) {
      console.error('[SSH Service] Failed to resize shell:', error);
    }
  }

  /**
   * Disconnect a session's SSH connection
   */
  disconnect(sessionId: string): void {
    this.closeSshConnection(sessionId);

    // Clean up MCP stdio bridges for this session
    import('./mcp-stdio-bridge.service').then(({ mcpStdioBridgeService }) => {
      mcpStdioBridgeService.stopBridgesForSession(sessionId).catch((err) => {
        console.warn('[SSH Service] Error stopping MCP bridges for session:', err);
      });
    }).catch(() => {
      // Module not available, ignore
    });
  }

  // ssh2 already sends protocol keepalives every 10 seconds. Older builds also
  // opened `echo ok` exec channels while a harness was busy. Those channels
  // competed with detached output, stdin, MCP, and exit-poll channels and made
  // healthy long turns report false timeouts. Keep this API for callers, but do
  // not add a second heartbeat mechanism.
  private activeSessionIds = new Set<string>();

  markSessionActive(sessionId: string): void {
    this.activeSessionIds.add(sessionId);
  }

  markSessionInactive(sessionId: string): void {
    this.activeSessionIds.delete(sessionId);
  }

  private startHealthCheck(_sessionId: string): void { /* Health checks run per connection; nothing to start here. */ }

  /**
   * Stop the health check heartbeat for a session
   */
  private stopHealthCheck(sessionId: string): void {
    this.activeSessionIds.delete(sessionId);
  }

  /**
   * Check if a session has an active SSH connection
   */
  isConnected(sessionId: string): boolean {
    return this.connections.has(sessionId);
  }

  /**
   * Live SSH endpoints (one entry per connected session or pooled key).
   * Used by the workspace registry to derive machine status.
   */
  getConnectedEndpoints(): Array<{ connectionId: string; host: string; username: string; port: number; machineId?: string }> {
    return Array.from(this.connections.entries()).map(([connectionId, info]) => ({
      connectionId,
      host: info.config.host,
      username: info.config.username,
      port: info.config.port || 22,
      machineId: info.config.machineId,
    }));
  }

  /**
   * Disconnect all sessions
   */
  disconnectAll(): void {
    for (const sessionId of this.connections.keys()) {
      this.disconnect(sessionId);
    }
  }

  /**
   * Get GitHub token from gh CLI (handles keychain storage)
   */
  private async getGitHubToken(): Promise<string | null> {
    const { exec } = await import('child_process');
    const { promisify } = await import('util');
    const execAsync = promisify(exec);

    try {
      // gh auth token extracts the token regardless of storage method
      const { stdout } = await execAsync('gh auth token');
      return stdout.trim();
    } catch (error) {
      console.log('[SSH Service] Could not get GitHub token:', error);
      return null;
    }
  }

  /**
   * Get GitHub username from gh CLI
   */
  private async getGitHubUser(): Promise<string | null> {
    const { exec } = await import('child_process');
    const { promisify } = await import('util');
    const execAsync = promisify(exec);

    try {
      const { stdout } = await execAsync('gh api user --jq .login');
      return stdout.trim();
    } catch (error) {
      console.log('[SSH Service] Could not get GitHub user:', error);
      return null;
    }
  }

  /**
   * Sync local Claude settings to remote machine via SFTP
   * Syncs: ~/.claude/agents/, ~/.claude/commands/, ~/.claude/CLAUDE.md, ~/.claude/settings.json
   * GitHub identity/auth is a separate explicit opt-in. By default the remote
   * machine keeps its own user or bot credentials.
   */
  async syncSettings(sessionId: string, config: SSHConfig): Promise<{ success: boolean; error?: string }> {
    const os = await import('os');
    const path = await import('path');
    const fsPromises = await import('fs/promises');

    const homeDir = os.homedir();
    const claudeDir = path.join(homeDir, '.claude');
    const forwardGitHubCredentials = config.forwardGitHubCredentials === true;

    // Check if local .claude directory exists. MCP config/auth sync still runs
    // even if the user has not created local Claude settings yet.
    let hasClaudeDir = true;
    try {
      await fsPromises.access(claudeDir);
    } catch {
      console.log('[SSH Service] No local ~/.claude directory, skipping Claude file sync');
      hasClaudeDir = false;
    }

    let sftp: import('ssh2').SFTPWrapper | null = null;

    try {
      const client = await this.getConnection(sessionId, config);

      // Create SFTP session
      sftp = await new Promise<import('ssh2').SFTPWrapper>((resolve, reject) => {
        client.sftp((err, sftpSession) => {
          if (err) reject(err);
          else resolve(sftpSession);
        });
      });

      // Ensure remote directories exist
      console.log('[SSH Service] Creating remote directories...');
      await this.execCommand(
        client,
        `mkdir -p ~/.claude/agents ~/.claude/commands ~/.claude/skills${forwardGitHubCredentials ? ' ~/.config/gh' : ''}`
      );

      // Never even read the laptop's GitHub identity/token unless the user has
      // explicitly opted into forwarding it for this SSH host.
      const ghToken = forwardGitHubCredentials ? await this.getGitHubToken() : null;
      const ghUser = forwardGitHubCredentials ? await this.getGitHubUser() : null;
      let tempGhHostsPath: string | null = null;

      if (!forwardGitHubCredentials) {
        console.log('[SSH Service] GitHub credential forwarding disabled; preserving remote user/bot auth');
      }

      if (ghToken && ghUser) {
        console.log('[SSH Service] Creating GitHub hosts.yml for remote...');
        // Create a hosts.yml with the token embedded (for Linux remote without keychain)
        const hostsYml = `github.com:
    git_protocol: https
    user: ${ghUser}
    oauth_token: ${ghToken}
`;
        // Write to temp file
        const tmpDir = os.tmpdir();
        tempGhHostsPath = path.join(tmpDir, `gh-hosts-${sessionId}.yml`);
        await fsPromises.writeFile(tempGhHostsPath, hostsYml, { mode: 0o600 });
      }

      // Files/directories to sync
      const itemsToSync: Array<{ local: string; remote: string; isDir: boolean }> = [
        { local: path.join(claudeDir, 'agents'), remote: '.claude/agents', isDir: true },
        { local: path.join(claudeDir, 'commands'), remote: '.claude/commands', isDir: true },
        { local: path.join(claudeDir, 'skills'), remote: '.claude/skills', isDir: true },
        { local: path.join(claudeDir, 'CLAUDE.md'), remote: '.claude/CLAUDE.md', isDir: false },
        { local: path.join(claudeDir, 'settings.json'), remote: '.claude/settings.json', isDir: false },
      ];

      if (forwardGitHubCredentials) {
        // Git config carries the laptop user's commit identity. Keep it with
        // the same opt-in as GitHub authentication so bot remotes stay bots.
        itemsToSync.push({ local: path.join(homeDir, '.gitconfig'), remote: '.gitconfig', isDir: false });

        // Use the temporary hosts file with the extracted keychain token when
        // possible, otherwise forward the user's existing gh files.
        if (tempGhHostsPath) {
          itemsToSync.push({ local: tempGhHostsPath, remote: '.config/gh/hosts.yml', isDir: false });
        } else {
          itemsToSync.push({ local: path.join(homeDir, '.config', 'gh', 'hosts.yml'), remote: '.config/gh/hosts.yml', isDir: false });
        }
        itemsToSync.push({ local: path.join(homeDir, '.config', 'gh', 'config.yml'), remote: '.config/gh/config.yml', isDir: false });
      }

      // Helper to upload a file via SFTP
      const uploadFile = (localPath: string, remotePath: string): Promise<void> => {
        return new Promise((resolve, reject) => {
          sftp!.fastPut(localPath, remotePath, (err) => {
            if (err) {
              console.error(`[SSH Service] Failed to upload ${localPath}:`, err.message);
              reject(err);
            } else {
              resolve();
            }
          });
        });
      };

      // Helper to recursively upload a directory
      const uploadDir = async (localDir: string, remoteDir: string): Promise<void> => {
        // Ensure remote dir exists
        await new Promise<void>((resolve) => {
          sftp!.mkdir(remoteDir, () => resolve()); // Ignore error if exists
        });

        let entries;
        try {
          entries = await fsPromises.readdir(localDir, { withFileTypes: true });
        } catch (e) {
          console.log(`[SSH Service] Cannot read directory ${localDir}, skipping`);
          return;
        }

        for (const entry of entries) {
          const localPath = path.join(localDir, entry.name);
          const remotePath = `${remoteDir}/${entry.name}`;

          try {
            if (entry.isDirectory()) {
              await uploadDir(localPath, remotePath);
            } else if (entry.isFile()) {
              console.log(`[SSH Service] Uploading ${localPath} -> ${remotePath}`);
              await uploadFile(localPath, remotePath);
            }
          } catch (e) {
            console.error(`[SSH Service] Failed to sync ${localPath}:`, e);
            // Continue with other files
          }
        }
      };

      // Get remote home directory
      const homeResult = await this.execCommand(client, 'echo $HOME');
      const remoteHome = homeResult.trim();

      if (hasClaudeDir) {
        // Sync each item
        for (const item of itemsToSync) {
          try {
            const stat = await fsPromises.stat(item.local);
            const remotePath = `${remoteHome}/${item.remote}`;

            if (item.isDir && stat.isDirectory()) {
              console.log(`[SSH Service] Syncing directory ${item.local} -> ${remotePath}`);
              await uploadDir(item.local, remotePath);
            } else if (!item.isDir && stat.isFile()) {
              console.log(`[SSH Service] Syncing file ${item.local} -> ${remotePath}`);
              await uploadFile(item.local, remotePath);
            }
          } catch (e) {
            // File/dir doesn't exist locally, skip
            console.log(`[SSH Service] Skipping ${item.local} (does not exist or error)`);
          }
        }
      }

      // Configure git to use gh as credential helper on remote
      if (forwardGitHubCredentials && ghToken) {
        console.log('[SSH Service] Configuring git credential helper on remote...');
        try {
          await this.execCommand(client, 'git config --global credential.helper "!gh auth git-credential"');
        } catch (e) {
          console.log('[SSH Service] Could not configure git credential helper (gh may not be installed on remote)');
        }
      }

      // Start stdio-to-HTTP bridges for native MCP servers before syncing configs
      let bridgePorts: Map<string, number> | undefined;
      try {
        const { mcpStdioBridgeService } = await import('./mcp-stdio-bridge.service');
        const { mcpService: mcpSvc } = await import('./mcp.service');
        const nativeStdio = mcpSvc.getNativeStdioServers();
        if (Object.keys(nativeStdio).length > 0) {
          bridgePorts = await mcpStdioBridgeService.startBridgesForSession(sessionId, nativeStdio);
          console.log('[SSH Service] MCP bridges started:', [...(bridgePorts || [])].map(([id, p]) => `${id}:${p}`).join(', '));
        }
      } catch (err) {
        console.warn('[SSH Service] Could not start MCP stdio bridges:', err);
      }

      await this.syncBuildMcpServersInternal(client, false, bridgePorts);
      await this.syncMcpAuthInternal(client);
      await this.syncHarnessMcpConfigsInternal(client, false, bridgePorts);
      await this.setupMcpReverseTunnelsForSession(sessionId, config);

      // Clean up temp file
      if (tempGhHostsPath) {
        try {
          await fsPromises.unlink(tempGhHostsPath);
        } catch (e) {
          // Ignore cleanup errors
        }
      }

      console.log('[SSH Service] Settings sync completed successfully');
      return { success: true };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      console.error('[SSH Service] Settings sync failed:', errorMsg);
      return { success: false, error: errorMsg };
    } finally {
      // Always close SFTP session
      if (sftp) {
        try {
          sftp.end();
        } catch (e) {
          // Ignore close errors
        }
      }
    }
  }

  /**
   * Run a worktree setup script on the remote machine
   */
  async runWorktreeScript(
    sessionId: string,
    config: SSHConfig,
    script: string,
    onOutput?: (data: string) => void
  ): Promise<{ success: boolean; error?: string; output: string; workingDirectory?: string }> {
    try {
      const client = await this.getConnection(sessionId, config);

      return new Promise((resolve) => {
        // Run the script from HOME directory - the script is responsible for setting up the workdir
        // (e.g., creating a git worktree, cloning a repo, etc.)
        // We capture the LAST LINE of the script's stdout as the working directory
        // Convention: worktree scripts should output the target directory path as their last line
        // Source shell config files to get PATH set up properly for non-interactive SSH
        // Try multiple files since different systems use different configs
        const sourceCmd = `source ~/.bash_profile 2>/dev/null; source ~/.profile 2>/dev/null; source ~/.bashrc 2>/dev/null; true`;
        // Run script, then echo marker to separate script output from working directory
        // The working directory is captured BEFORE the marker by looking at the last line of script output.
        // The script is wrapped in a brace group on its own lines: scripts routinely
        // end with a trailing newline (or a comment), and naive `${script} && echo`
        // interpolation strands the `&& echo` on its own line — a bash syntax error
        // that aborts AFTER the script ran, falsely reporting setup failure.
        const trimmedScript = script.trim();
        if (!trimmedScript) {
          resolve({ success: false, error: 'Worktree setup script is empty', output: '' });
          return;
        }
        const command = `${sourceCmd}; cd ~ && {\n${trimmedScript}\n} && echo "___WORKDIR_END___"`;
        console.log('[SSH Service] Running worktree script:', command);

        client.exec(command, (err, channel) => {
          if (err) {
            resolve({ success: false, error: err.message, output: '' });
            return;
          }

          let stdout = '';
          let stderr = '';

          channel.on('data', (data: Buffer) => {
            const str = data.toString();
            stdout += str;
            if (onOutput) onOutput(str);
          });

          channel.stderr.on('data', (data: Buffer) => {
            const str = data.toString();
            stderr += str;
            if (onOutput) onOutput(str);
          });

          channel.on('close', (code: number) => {
            const output = stdout + (stderr ? `\n--- stderr ---\n${stderr}` : '');
            if (code !== 0) {
              // Include stderr in error message for better debugging
              const errorDetail = stderr.trim() || stdout.trim() || 'No output';
              resolve({
                success: false,
                error: `Script exited with code ${code}: ${errorDetail}`,
                output,
              });
            } else {
              // Extract the working directory from the output (last non-empty line BEFORE the marker)
              // Convention: worktree scripts output the target directory path as their last line
              let workingDirectory: string | undefined;
              const markerIndex = stdout.indexOf('___WORKDIR_END___');
              if (markerIndex !== -1) {
                // Get everything before the marker
                const beforeMarker = stdout.substring(0, markerIndex).trim();
                // Split into lines, filter out empty lines and ANSI color codes
                const lines = beforeMarker.split('\n')
                  .map(l => l.replace(ANSI_COLOR_CODE_RE, '').trim()) // Strip ANSI codes
                  .filter(l => l.length > 0);
                if (lines.length > 0) {
                  // Get the last line - should be the working directory path
                  workingDirectory = normalizeRemoteWorkdir(lines[lines.length - 1]);
                  console.log('[SSH Service] Captured working directory from script:', workingDirectory);
                }
              }
              console.log('[SSH Service] Worktree script completed successfully');
              resolve({ success: true, output, workingDirectory });
            }
          });
        });
      });
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      return { success: false, error: errorMsg, output: '' };
    }
  }

  /**
   * Run pre-session setup: worktree script (if provided) and settings sync (if enabled)
   * Returns the working directory if the worktree script outputs one (via pwd at end)
   */
  async runPreSessionSetup(
    sessionId: string,
    config: SSHConfig,
    onProgress?: (message: string) => void
  ): Promise<{ success: boolean; error?: string; workingDirectory?: string; setupOutput?: string }> {
    try {
      let workingDirectory: string | undefined;
      let setupOutput: string | undefined;

      // 1. Run worktree script if provided
      if (config.worktreeScript) {
        onProgress?.('Running worktree setup script...');
        const result = await this.runWorktreeScript(
          sessionId,
          config,
          config.worktreeScript,
          (output) => onProgress?.(output)
        );
        if (!result.success) {
          return { success: false, error: `Worktree script failed: ${result.error}` };
        }
        // Capture the working directory and output from the script
        workingDirectory = result.workingDirectory;
        setupOutput = result.output;
      }

      // One-time migrations belong to session setup, never the first model
      // turn after each app launch.
      try {
        await this.disableLegacyBundledOutputSkills(sessionId, config);
      } catch (error) {
        console.warn('[SSH Service] Could not migrate legacy remote output skill copies:', error);
      }

      // 2. Sync settings if enabled
      if (config.syncSettings !== false) { // Default to true
        onProgress?.('Syncing Claude settings to remote...');
        const syncResult = await this.syncSettings(sessionId, config);
        if (!syncResult.success) {
          // Don't fail the whole setup if sync fails, just log warning
          console.warn('[SSH Service] Settings sync failed, continuing anyway:', syncResult.error);
          onProgress?.(`Warning: Settings sync failed: ${syncResult.error}`);
        } else {
          onProgress?.('Settings synced successfully');
        }
      }

      return { success: true, workingDirectory, setupOutput };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      return { success: false, error: errorMsg };
    }
  }

  /**
   * Fetch a transcript file from the remote machine
   * Returns the content of the transcript file or null if not found
   */
  async fetchRemoteTranscript(
    sessionId: string,
    config: SSHConfig,
    sdkSessionId: string,
    remoteWorkdir: string,
    options?: { full?: boolean }
  ): Promise<string | null> {
    if (!/^[a-zA-Z0-9_-]{8,128}$/.test(sdkSessionId)) throw new Error('Invalid Claude session ID.');
    const cacheKey = JSON.stringify([config.host.toLowerCase(), config.username, config.port || 22, sdkSessionId, options?.full ? 'full' : 'recent']);

    // Check cache first (performance optimization)
    const cached = this.sshTranscriptCache.get(cacheKey);
    if (cached && (Date.now() - cached.fetchedAt) < this.SSH_CACHE_TTL) {
      console.log('[SSH Service] Using cached transcript for', sdkSessionId, `(age: ${Math.round((Date.now() - cached.fetchedAt) / 1000)}s)`);
      return cached.content;
    }

    try {
      const perfStart = performance.now();

      // Construct the expected path to the transcript file
      // Claude Code stores transcripts in ~/.claude/projects/<escaped-path>/<session-id>.jsonl
      // The escaped path replaces / with - and uses the absolute workdir path
      const escapedPath = remoteWorkdir.replace(/\//g, '-').replace(/^-/, '-');
      const transcriptPath = `"$HOME"/${this.quoteForShell(`.claude/projects/${escapedPath}/${sdkSessionId}.jsonl`)}`;

      console.log('[SSH Service] Fetching remote transcript:', transcriptPath);

      const readCommand = options?.full
        ? `cat ${transcriptPath} 2>/dev/null || echo "___TRANSCRIPT_NOT_FOUND___"`
        : `tail -n 500 ${transcriptPath} 2>/dev/null || echo "___TRANSCRIPT_NOT_FOUND___"`;
      // Reads are idempotent — use execWithRetry so we skip the liveness probe
      // but still survive a stale connection by auto-reconnecting once.
      const result = await this.execWithRetry(sessionId, config, readCommand);

      if (result.includes('___TRANSCRIPT_NOT_FOUND___')) {
        // Try alternative path format (just the directory name)
        const altPath = `"$HOME"/.claude/projects/*/${this.quoteForShell(`${sdkSessionId}.jsonl`)}`;
        console.log('[SSH Service] Trying alternative transcript path:', altPath);

        const altReadCommand = options?.full
          ? `cat ${altPath} 2>/dev/null || echo "___TRANSCRIPT_NOT_FOUND___"`
          : `tail -n 500 ${altPath} 2>/dev/null || echo "___TRANSCRIPT_NOT_FOUND___"`;
        const altResult = await this.execWithRetry(sessionId, config, altReadCommand);

        if (altResult.includes('___TRANSCRIPT_NOT_FOUND___')) {
          console.log('[SSH Service] Transcript not found on remote');
          return null;
        }

        // Cache the result (performance optimization)
        this.sshTranscriptCache.set(cacheKey, {
          content: altResult,
          fetchedAt: Date.now(),
          sessionId: sdkSessionId,
        });
        console.log(`[Perf] SSH transcript fetch took ${performance.now() - perfStart}ms (${altResult.length} bytes)`);
        return altResult;
      }

      // Cache the result (performance optimization)
      this.sshTranscriptCache.set(cacheKey, {
        content: result,
        fetchedAt: Date.now(),
        sessionId: sdkSessionId,
      });
      console.log(`[Perf] SSH transcript fetch took ${performance.now() - perfStart}ms (${result.length} bytes)`);
      return result;
    } catch (error) {
      console.error('[SSH Service] Failed to fetch remote transcript:', error);
      return null;
    }
  }

  /**
   * List available transcript files on the remote machine for a given workdir
   * Returns array of {filename, mtime} sorted by most recent
   */
  async scanRemoteSessions(sessionId: string, config: SSHConfig): Promise<RemoteSessionScanResult> {
    return parseRemoteSessionScan(await this.execDiscoveryCommand(sessionId, config, `python3 -c ${this.quoteForShell(REMOTE_SESSION_SCAN)}`, 90000));
  }

  private async execDiscoveryCommand(sessionId: string, config: SSHConfig, command: string, timeoutMs = 30000): Promise<string> {
    const client = await this.getConnection(sessionId, config);
    return new Promise((resolve, reject) => {
      let settled = false;
      let output = ''; let errors = ''; let channel: any;
      const finish = (error?: Error) => { if (settled) return; settled = true; clearTimeout(timer); channel?.close(); error ? reject(error) : resolve(output); };
      const timer = setTimeout(() => finish(new Error('Remote discovery timed out.')), timeoutMs);
      client.exec(command, (error, stream) => {
        channel = stream;
        if (settled) { stream?.close(); return; }
        if (error) { finish(error); return; }
        stream.setEncoding('utf8'); stream.stderr.setEncoding('utf8');
        stream.on('data', (data: string) => {
          output += data;
          if (/^(?:Login incorrect\s*)?login:\s*$/i.test(output.trim())) { finish(new Error('This SSH endpoint opens an interactive login prompt instead of executing commands. Check the saved remote username and SSH server configuration.')); return; }
          if (output.length > 8 * 1024 * 1024) finish(new Error('Remote discovery output exceeded its limit.'));
        });
        stream.stderr.on('data', (data: string) => { errors = (errors + data).slice(-2000); });
        stream.on('error', finish);
        stream.on('close', (code: number) => finish(code === 0 ? undefined : new Error(`Remote discovery failed (${code}): ${errors}`)));
      });
    });
  }

  async fetchRemoteCodexTranscript(sessionId: string, config: SSHConfig, nativeId: string, options?: { full?: boolean }): Promise<string> {
    if (!/^[a-zA-Z0-9_-]{8,128}$/.test(nativeId)) throw new Error('Invalid Codex thread ID.');
    const script = `import os,glob,json,sys
root=os.path.join(os.environ.get('CODEX_HOME',os.path.expanduser('~/.codex')),'sessions')
for p in glob.iglob(os.path.join(root,'**','*.jsonl'),recursive=True):
 try:
  with open(p,'rb') as f:
   first=f.readline(262144)
   r=json.loads(first)
   if r.get('type')!='session_meta' or r.get('payload',{}).get('id')!=sys.argv[1]:continue
   f.seek(0,2); size=f.tell()
   if sys.argv[2]=='full' and size>8000000:sys.stderr.write('Full Codex transcript exceeds the 8 MB limit.');sys.exit(2)
   f.seek(0 if sys.argv[2]=='full' else max(0,size-4000000))
   if f.tell():f.readline()
   sys.stdout.buffer.write(f.read(8000000));break
 except (OSError,ValueError):pass
`;
    return this.execDiscoveryCommand(sessionId, config, `python3 -c ${this.quoteForShell(script)} ${this.quoteForShell(nativeId)} ${options?.full ? 'full' : 'tail'}`);
  }

  async listRemoteTranscripts(
    sessionId: string,
    config: SSHConfig,
    remoteWorkdir: string
  ): Promise<Array<{ filename: string; sessionId: string; mtime: number }>> {
    try {
      // Construct the expected path to the transcripts directory
      const escapedPath = remoteWorkdir.replace(/\//g, '-').replace(/^-/, '-');
      const transcriptsDir = `"$HOME"/${this.quoteForShell(`.claude/projects/${escapedPath}`)}`;

      console.log('[SSH Service] Listing remote transcripts in:', transcriptsDir);

      // List .jsonl files with their modification times, excluding agent files.
      // Reads are idempotent — execWithRetry skips the liveness probe but
      // reconnects once on failure, preserving correctness at lower RTT cost.
      const result = await this.execWithRetry(
        sessionId,
        config,
        `find ${transcriptsDir} -maxdepth 1 -name "*.jsonl" ! -name "agent-*" -printf "%T@ %f\\n" 2>/dev/null | sort -rn || echo ""`
      );

      if (!result.trim()) {
        return [];
      }

      const transcripts: Array<{ filename: string; sessionId: string; mtime: number }> = [];
      for (const line of result.trim().split('\n')) {
        const match = line.match(/^(\d+\.?\d*)\s+(.+\.jsonl)$/);
        if (match) {
          const mtime = parseFloat(match[1]);
          const filename = match[2];
          const sessionId = filename.replace('.jsonl', '');
          transcripts.push({ filename, sessionId, mtime });
        }
      }

      return transcripts;
    } catch (error) {
      console.error('[SSH Service] Failed to list remote transcripts:', error);
      return [];
    }
  }

  /**
   * Performance optimization: Invalidate cached transcript for a session
   * Pass the remote Claude SDK session ID when available to force a refetch on next load.
   */
  invalidateTranscriptCache(sessionId: string): void {
    let invalidatedCount = 0;
    for (const [key, value] of this.sshTranscriptCache.entries()) {
      if (value.sessionId === sessionId) {
        this.sshTranscriptCache.delete(key);
        invalidatedCount++;
      }
    }
    if (invalidatedCount > 0) {
      console.log('[SSH Service] Invalidated', invalidatedCount, 'cached transcripts for', sessionId);
    }
  }

  private getRemoteExtensionScanCacheKey(kind: string, config: SSHConfig, remoteWorkdir: string): string {
    return [
      kind,
      config.username || '',
      config.host || '',
      config.port || 22,
      remoteWorkdir || config.remoteWorkdir || '~',
    ].join('|');
  }

  private async cachedRemoteExtensionScan<T>(
    kind: string,
    config: SSHConfig,
    remoteWorkdir: string,
    loader: () => Promise<T>
  ): Promise<T> {
    const key = this.getRemoteExtensionScanCacheKey(kind, config, remoteWorkdir);
    const existing = this.remoteExtensionScanCache.get(key);
    const now = Date.now();
    if (existing?.value !== undefined && now - existing.fetchedAt < this.REMOTE_EXTENSION_SCAN_TTL_MS) {
      return existing.value as T;
    }
    if (existing?.promise) {
      return existing.promise as Promise<T>;
    }

    const promise = loader().then((value) => {
      this.remoteExtensionScanCache.set(key, { fetchedAt: Date.now(), value });
      return value;
    }).catch((error) => {
      this.remoteExtensionScanCache.delete(key);
      throw error;
    });
    this.remoteExtensionScanCache.set(key, { fetchedAt: now, promise });
    return promise;
  }

  /**
   * Scan for commands on a remote machine via SSH
   */
  async scanRemoteCommands(
    sessionId: string,
    config: SSHConfig,
    remoteWorkdir: string
  ): Promise<RemoteCommandItem[]> {
    return this.cachedRemoteExtensionScan('commands', config, remoteWorkdir, async () => {
    const commands: RemoteCommandItem[] = [];

    try {
      const client = await this.getConnection(sessionId, config);

      // Scan user commands (~/.claude/commands)
      const userCommandsScript = `
        find "$HOME/.claude/commands" -maxdepth 4 -name "*.md" -type f 2>/dev/null | head -500 | while read f; do
          echo "___FILE_START___"
          echo "$f"
          cat "$f"
          echo "___FILE_END___"
        done
      `;
      const userResult = await this.execCommand(client, userCommandsScript);
      commands.push(...this.parseRemoteCommands(userResult, 'user'));

      const quotedWorkdir = this.quoteForShell(remoteWorkdir || config.remoteWorkdir || '~');

      // Scan project commands in remoteWorkdir
      const projectCommandsScript = `
        ROOT=${quotedWorkdir}
        case "$ROOT" in
          "~") ROOT="$HOME" ;;
          "~/"*) ROOT="$HOME/\${ROOT#~/}" ;;
        esac
        find "$ROOT/.claude/commands" -maxdepth 4 -name "*.md" -type f 2>/dev/null | head -500 | while read f; do
          echo "___FILE_START___"
          echo "$f"
          cat "$f"
          echo "___FILE_END___"
        done
      `;
      const projectResult = await this.execCommand(client, projectCommandsScript);
      commands.push(...this.parseRemoteCommands(projectResult, 'project'));

      return commands;
    } catch (error) {
      console.error('[SSH Service] Failed to scan remote commands:', error);
      // Throw so the failure is not cached as "none found"; callers retry later.
      throw error;
    }
    });
  }

  /**
   * Parse remote command output into Command objects
   */
  private parseRemoteCommands(
    output: string,
    scope: 'user' | 'project'
  ): Array<{ name: string; path: string; content: string; description?: string; scope: 'user' | 'project' }> {
    const commands: Array<{ name: string; path: string; content: string; description?: string; scope: 'user' | 'project' }> = [];

    const files = output.split('___FILE_START___').filter(f => f.trim());
    for (const fileBlock of files) {
      const endIdx = fileBlock.indexOf('___FILE_END___');
      if (endIdx === -1) continue;

      const content = fileBlock.substring(0, endIdx);
      const lines = content.trim().split('\n');
      if (lines.length < 2) continue;

      const filePath = lines[0].trim();
      const fileContent = lines.slice(1).join('\n');

      // Preserve nested Claude command namespaces: commands/review/pr.md is
      // invoked as /review:pr, matching the local extension scanner.
      const pathParts = filePath.split('/');
      const commandsIndex = pathParts.lastIndexOf('commands');
      const relativeParts = commandsIndex >= 0
        ? pathParts.slice(commandsIndex + 1)
        : pathParts.slice(-1);
      const lastPart = relativeParts.pop() || '';
      const name = [...relativeParts, lastPart.replace(/\.md$/, '')].filter(Boolean).join(':');

      // Extract description from first line if it's an HTML comment
      const firstLine = fileContent.split('\n')[0]?.trim() || '';
      const description = firstLine.startsWith('<!--') && firstLine.endsWith('-->')
        ? firstLine.replace(/^<!--\s*/, '').replace(/\s*-->$/, '')
        : undefined;

      commands.push({ name, path: filePath, content: fileContent, description, scope });
    }

    return commands;
  }

  /**
   * Scan for skills on a remote machine via SSH
   */
  async scanRemoteSkills(
    sessionId: string,
    config: SSHConfig,
    remoteWorkdir: string
  ): Promise<RemoteSkillItem[]> {
    return this.cachedRemoteExtensionScan('skills', config, remoteWorkdir, async () => {
    const skills: RemoteSkillItem[] = [];

    try {
      const client = await this.getConnection(sessionId, config);

      // Scan user skills: Claude's ~/.claude/skills, then the Agent Skills
      // (~/.agents/skills) and Codex (~/.codex/skills) user folders. Earlier
      // folders win on a name clash; hidden folders (Codex's .system) are skipped.
      const userSkillsScript = `
        for d in "$HOME/.claude/skills" "$HOME/.agents/skills" "$HOME/.codex/skills"; do
          find -L "$d" -maxdepth 3 -name "SKILL.md" -type f ! -path "$d/.*" 2>/dev/null | sort | head -500
        done | while read f; do
          echo "___FILE_START___"
          echo "$f"
          cat "$f"
          echo "___FILE_END___"
        done
      `;
      const userResult = await this.execCommand(client, userSkillsScript);
      skills.push(...this.parseRemoteSkills(userResult, 'user'));

      const quotedWorkdir = this.quoteForShell(remoteWorkdir || config.remoteWorkdir || '~');

      // Scan project skills
      const projectSkillsScript = `
        ROOT=${quotedWorkdir}
        case "$ROOT" in
          "~") ROOT="$HOME" ;;
          "~/"*) ROOT="$HOME/\${ROOT#~/}" ;;
        esac
        find -L "$ROOT/.claude/skills" "$ROOT/.agents/skills" -maxdepth 3 -name "SKILL.md" -type f 2>/dev/null | head -500 | while read f; do
          echo "___FILE_START___"
          echo "$f"
          cat "$f"
          echo "___FILE_END___"
        done
      `;
      const projectResult = await this.execCommand(client, projectSkillsScript);
      const projectSkills = this.parseRemoteSkills(projectResult, 'project');
      const projectNames = new Set(projectSkills.map((skill) => skill.name));
      // A project skill overrides a user skill of the same name.
      return [...projectSkills, ...skills.filter((skill) => !projectNames.has(skill.name))];
    } catch (error) {
      console.error('[SSH Service] Failed to scan remote skills:', error);
      // Throw so the failure is not cached as "none found"; callers retry later.
      throw error;
    }
    });
  }

  /**
   * Parse remote skill output into Skill objects
   */
  private parseRemoteSkills(
    output: string,
    scope: 'user' | 'project'
  ): Array<{ name: string; path: string; content: string; description?: string; scope: 'user' | 'project' }> {
    const skills: Array<{ name: string; path: string; content: string; description?: string; scope: 'user' | 'project' }> = [];

    const files = output.split('___FILE_START___').filter(f => f.trim());
    for (const fileBlock of files) {
      const endIdx = fileBlock.indexOf('___FILE_END___');
      if (endIdx === -1) continue;

      const content = fileBlock.substring(0, endIdx);
      const lines = content.trim().split('\n');
      if (lines.length < 2) continue;

      const filePath = lines[0].trim();
      const fileContent = lines.slice(1).join('\n');

      // Extract skill name from path (e.g., /path/to/skills/my-skill/SKILL.md -> my-skill)
      const pathParts = filePath.split('/');
      const skillMdIndex = pathParts.findIndex(p => p === 'SKILL.md');
      const name = skillMdIndex > 0 ? pathParts[skillMdIndex - 1] : 'unknown';
      const skillDir = pathParts.slice(0, skillMdIndex).join('/');

      if (skills.some((existing) => existing.name === name)) continue;
      skills.push({ name, path: skillDir, content: fileContent, description: skillDescription(fileContent), scope });
    }

    return skills;
  }

  /**
   * Scan for agents on a remote machine via SSH
   */
  async scanRemoteAgents(
    sessionId: string,
    config: SSHConfig,
    remoteWorkdir: string
  ): Promise<RemoteAgentItem[]> {
    return this.cachedRemoteExtensionScan('agents', config, remoteWorkdir, async () => {
    const agents: RemoteAgentItem[] = [];

    try {
      const client = await this.getConnection(sessionId, config);

      // Scan user agents (~/.claude/agents/*.md)
      const userAgentsScript = `
        find "$HOME/.claude/agents" -maxdepth 2 -name "*.md" -type f 2>/dev/null | head -500 | while read f; do
          echo "___FILE_START___"
          echo "$f"
          cat "$f"
          echo "___FILE_END___"
        done
      `;
      const userResult = await this.execCommand(client, userAgentsScript);
      agents.push(...this.parseRemoteAgents(userResult, 'user'));

      const quotedWorkdir = this.quoteForShell(remoteWorkdir || config.remoteWorkdir || '~');

      // Scan project agents
      const projectAgentsScript = `
        ROOT=${quotedWorkdir}
        case "$ROOT" in
          "~") ROOT="$HOME" ;;
          "~/"*) ROOT="$HOME/\${ROOT#~/}" ;;
        esac
        find "$ROOT/.claude/agents" -maxdepth 2 -name "*.md" -type f 2>/dev/null | head -500 | while read f; do
          echo "___FILE_START___"
          echo "$f"
          cat "$f"
          echo "___FILE_END___"
        done
      `;
      const projectResult = await this.execCommand(client, projectAgentsScript);
      agents.push(...this.parseRemoteAgents(projectResult, 'project'));

      return agents;
    } catch (error) {
      console.error('[SSH Service] Failed to scan remote agents:', error);
      // Throw so the failure is not cached as "none found"; callers retry later.
      throw error;
    }
    });
  }

  /**
   * Collect remote project/user instruction files for cross-harness context.
   * This is intentionally broader than slash-command scans: it includes the
   * instruction and rule files that local harnesses usually auto-discover.
   */
  async scanRemoteHarnessContextFiles(
    sessionId: string,
    config: SSHConfig,
    remoteWorkdir: string
  ): Promise<Array<{ label: string; filePath: string; content: string }>> {
    try {
      const client = await this.getConnection(sessionId, config);
      const quotedWorkdir = this.quoteForShell(remoteWorkdir || config.remoteWorkdir || '~');
      const script = `
ROOT=${quotedWorkdir}
case "$ROOT" in
  "~") ROOT="$HOME" ;;
  "~/"*) ROOT="$HOME/$(printf '%s' "$ROOT" | cut -c3-)" ;;
esac
if [ -d "$ROOT" ]; then
  ROOT="$(cd "$ROOT" && pwd)"
fi

emit_context_file() {
  label="$1"
  file="$2"
  [ -f "$file" ] || return
  echo "___FILE_START___"
  printf '%s\\n' "$label"
  printf '%s\\n' "$file"
  head -c 18000 "$file" 2>/dev/null
  printf '\\n___FILE_END___\\n'
}

if [ -d "$ROOT" ]; then
  find "$ROOT" \\
    \\( -path "*/.git/*" -o -path "*/node_modules/*" -o -path "*/.webpack/*" -o -path "*/out/*" -o -path "*/dist/*" -o -path "*/build/*" -o -path "*/coverage/*" -o -path "*/.claudette-worktrees/*" -o -path "*/worktrees/*" \\) -prune -o \\
    -type f \\( -name "CLAUDE.md" -o -name "AGENTS.md" -o -name "AGENT.md" -o -name "Agent.md" -o -name "agent.md" -o -name "agents.md" -o -name "GEMINI.md" -o -name "OPENCODE.md" -o -name "MEMORY.md" -o -name ".cursorrules" -o -name ".windsurfrules" -o -path "*/.github/copilot-instructions.md" -o -path "*/.cursor/rules/*.md" -o -path "*/.cursor/rules/*.mdc" -o -path "*/.claude/agents/*.md" -o -path "*/.claude/commands/*.md" -o -path "*/.claude/skills/*/SKILL.md" \\) \\
    -print 2>/dev/null | head -n 64 | while IFS= read -r f; do
      rel="\${f#$ROOT/}"
      case "$f" in
        */.claude/skills/*/SKILL.md) label="remote project skill: $(basename "$(dirname "$f")")" ;;
        */.claude/agents/*.md) label="remote project agent: $(basename "$f")" ;;
        */.claude/commands/*.md) label="remote project command: $rel" ;;
        */.cursor/rules/*) label="remote project cursor rule: $rel" ;;
        */MEMORY.md) label="remote project memory: $rel" ;;
        *) label="remote project $rel" ;;
      esac
      emit_context_file "$label" "$f"
    done
fi

emit_context_file "remote user CLAUDE.md" "$HOME/.claude/CLAUDE.md"
emit_context_file "remote user MEMORY.md" "$HOME/.claude/MEMORY.md"
emit_context_file "remote user codex AGENTS.md" "$HOME/.codex/AGENTS.md"
emit_context_file "remote user codex AGENT.md" "$HOME/.codex/AGENT.md"
emit_context_file "remote user codex agent.md" "$HOME/.codex/agent.md"
emit_context_file "remote user GEMINI.md" "$HOME/.gemini/GEMINI.md"
emit_context_file "remote user OPENCODE.md" "$HOME/.config/opencode/OPENCODE.md"
emit_context_file "remote user opencode AGENTS.md" "$HOME/.config/opencode/AGENTS.md"

find "$HOME/.claude/agents" -maxdepth 1 -name "*.md" -type f 2>/dev/null | head -n 12 | while IFS= read -r f; do
  emit_context_file "remote user agent: $(basename "$f")" "$f"
done

find "$HOME/.claude/commands" -name "*.md" -type f 2>/dev/null | head -n 8 | while IFS= read -r f; do
  emit_context_file "remote user command: $(basename "$f")" "$f"
done

# User skills are listed by the <skill_catalog>, not inlined.
`;

      const result = await this.execCommand(client, script);
      const files = this.parseRemoteHarnessContextFiles(result);
      console.log('[SSH Service] Found', files.length, 'remote harness context files');
      return files;
    } catch (error) {
      console.error('[SSH Service] Failed to scan remote harness context files:', error);
      return [];
    }
  }

  private parseRemoteHarnessContextFiles(output: string): Array<{ label: string; filePath: string; content: string }> {
    const files: Array<{ label: string; filePath: string; content: string }> = [];

    for (const fileBlock of output.split('___FILE_START___').filter(f => f.trim())) {
      const endIdx = fileBlock.indexOf('___FILE_END___');
      if (endIdx === -1) continue;

      const block = fileBlock.substring(0, endIdx).replace(/^\s*\n/, '');
      const lines = block.split('\n');
      const label = lines.shift()?.trim();
      const filePath = lines.shift()?.trim();
      const content = lines.join('\n').trim();
      if (!label || !filePath || !content) continue;

      files.push({ label, filePath, content });
    }

    return files;
  }

  /**
   * Parse remote agent output into AgentDefinition objects
   */
  private parseRemoteAgents(
    output: string,
    scope: 'user' | 'project'
  ): Array<{ name: string; description: string; systemPrompt: string; disallowedTools?: string[]; scope: 'user' | 'project' }> {
    const agents: Array<{ name: string; description: string; systemPrompt: string; disallowedTools?: string[]; scope: 'user' | 'project' }> = [];

    const files = output.split('___FILE_START___').filter(f => f.trim());
    for (const fileBlock of files) {
      const endIdx = fileBlock.indexOf('___FILE_END___');
      if (endIdx === -1) continue;

      const content = fileBlock.substring(0, endIdx);
      const lines = content.trim().split('\n');
      if (lines.length < 2) continue;

      const filePath = lines[0].trim();
      const fileContent = lines.slice(1).join('\n');

      // Extract agent name from path
      const fileName = filePath.split('/').pop() || '';
      const name = fileName.replace('.md', '');

      // Parse the agent markdown
      const agent = this.parseAgentMarkdown(fileContent, name, scope);
      if (agent) {
        agents.push(agent);
      }
    }

    return agents;
  }

  /**
   * Parse agent markdown content
   */
  private parseAgentMarkdown(
    content: string,
    name: string,
    scope: 'user' | 'project'
  ): { name: string; description: string; systemPrompt: string; disallowedTools?: string[]; scope: 'user' | 'project' } | null {
    const lines = content.split('\n');
    let description = '';
    let systemPrompt = '';
    let currentSection = '';

    for (const line of lines) {
      const trimmed = line.trim();

      if (trimmed.startsWith('# ')) {
        currentSection = 'description';
        continue;
      } else if (trimmed.startsWith('## System Prompt') || trimmed.startsWith('## Prompt')) {
        currentSection = 'systemPrompt';
        continue;
      }

      if (currentSection === 'description' && trimmed) {
        description += trimmed + ' ';
      } else if (currentSection === 'systemPrompt') {
        systemPrompt += line + '\n';
      }
    }

    if (!description || !systemPrompt) {
      return null;
    }

    return { name, description: description.trim(), systemPrompt: systemPrompt.trim(), scope };
  }

  /**
   * Install a skill on a remote machine via SSH
   * Runs npx skills add on the remote server
   */
  async installRemoteSkill(
    sessionId: string,
    config: SSHConfig,
    remoteWorkdir: string,
    source: string,
    options?: { global?: boolean; skills?: string[] }
  ): Promise<{ success: boolean; output: string; error?: string }> {
    try {
      const client = await this.getConnection(sessionId, config);

      // Build the npx skills add command
      const args = ['skills', 'add', source];

      // Add --yes flag for non-interactive mode
      args.push('-y');

      // Add global flag if specified
      if (options?.global) {
        args.push('-g');
      }

      // Add specific skills if provided
      if (options?.skills && options.skills.length > 0) {
        for (const skill of options.skills) {
          args.push('--skill', skill);
        }
      }

      // Target claude-code agent
      args.push('-a', 'claude-code');

      // Escape arguments for shell
      const escapedArgs = args.map(arg => {
        // If arg contains spaces or special chars, quote it
        if (/[\s'"`$\\]/.test(arg)) {
          return `'${arg.replace(/'/g, "'\\''")}'`;
        }
        return arg;
      });

      const command = `cd "${remoteWorkdir}" && npx ${escapedArgs.join(' ')}`;
      console.log('[SSH Service] Running remote install:', command);

      const output = await this.execCommand(client, command);
      console.log('[SSH Service] Install output:', output);

      return {
        success: true,
        output: output || 'Skill installed successfully on remote server',
      };
    } catch (error) {
      console.error('[SSH Service] Failed to install remote skill:', error);
      return {
        success: false,
        output: '',
        error: (error as Error).message,
      };
    }
  }

  /**
   * Teleport a local session to a remote SSH host
   * Copies transcript files and syncs settings so Claude can resume with full context
   */
  async teleportSession(
    localProjectPath: string,
    sdkSessionId: string | undefined,
    destinationConfig: SSHConfig,
    onProgress?: (message: string) => void
  ): Promise<{
    success: boolean;
    error?: string;
  }> {
    const teleportId = `teleport-${Date.now()}`;

    try {
      onProgress?.('Connecting to remote host...');
      await this.connect(teleportId, destinationConfig);

      const connInfo = this.connections.get(teleportId);
      if (!connInfo) {
        return { success: false, error: 'Failed to establish connection' };
      }

      const client = connInfo.client;

      // 1. Create the remote project directory in Claude's format
      // Claude Code stores transcripts in ~/.claude/projects/{escaped-path}/
      const escapedRemotePath = destinationConfig.remoteWorkdir.replace(/\//g, '-').replace(/^-/, '');
      const remoteProjectDir = `~/.claude/projects/-${escapedRemotePath}`;

      onProgress?.('Creating remote project directory...');
      await this.execCommand(client, `mkdir -p ${remoteProjectDir}`);

      // IMPORTANT: Get the absolute path for SFTP operations
      // SFTP doesn't understand tilde (~) paths, so we need to expand it
      const remoteProjectDirAbsolute = (await this.execCommand(client, `echo ${remoteProjectDir}`)).trim();

      // 2. Find and upload transcript files
      const path = await import('path');
      const os = await import('os');
      const fsPromises = await import('fs/promises');

      // Escape the local project path in Claude's format
      const escapedLocalPath = localProjectPath.replace(/\//g, '-').replace(/^-/, '');
      const localClaudePath = path.join(os.homedir(), '.claude', 'projects', `-${escapedLocalPath}`);

      onProgress?.('Checking for session transcript...');

      // Check if local transcript directory exists
      let files: string[];
      try {
        files = await fsPromises.readdir(localClaudePath);
      } catch (err) {
        // If local claude directory doesn't exist, that's fine - fresh session
        const errCode = (err as NodeJS.ErrnoException).code;
        if (errCode === 'ENOENT') {
          console.log('[SSH Service] No local Claude project directory found:', localClaudePath);
          onProgress?.('No existing transcripts (starting fresh)');
        } else {
          // Unexpected error reading directory - log it but continue
          console.error('[SSH Service] Error reading transcript directory:', err);
          onProgress?.('Warning: Could not read local transcript directory');
        }
        // Continue without transcripts
        files = [];
      }

      // If we have an SDK session ID, only upload that specific transcript
      // This ensures we teleport the exact conversation, not other sessions from the same worktree
      const transcriptFiles = sdkSessionId
        ? files.filter(f => f === `${sdkSessionId}.jsonl`)
        : files.filter(f => f.endsWith('.jsonl'));

      if (transcriptFiles.length === 0) {
        const msg = sdkSessionId
          ? `No transcript found for session ${sdkSessionId} (starting fresh)`
          : 'No transcript files found (new session will start fresh)';
        onProgress?.(msg);
        console.log('[SSH Service] Teleport:', msg);
      } else {
        onProgress?.(`Found ${transcriptFiles.length} transcript file(s), transferring...`);

        // Upload each transcript file via SFTP
        // DON'T catch errors here - upload failures should propagate
        for (const filename of transcriptFiles) {
          const localFilePath = path.join(localClaudePath, filename);
          // Use absolute path for SFTP (SFTP doesn't understand tilde paths)
          const remoteFilePath = `${remoteProjectDirAbsolute}/${filename}`;

          onProgress?.(`Uploading ${filename}...`);
          await this.uploadFile(client, localFilePath, remoteFilePath);
          console.log('[SSH Service] Successfully uploaded:', filename);
        }
      }

      // 3. Sync settings if enabled
      if (destinationConfig.syncSettings !== false) {
        onProgress?.('Syncing Claude settings...');
        try {
          await this.syncSettingsInternal(client, destinationConfig);
        } catch (err) {
          console.warn('[SSH Service] Settings sync failed, continuing:', err);
        }
      }

      onProgress?.('Teleportation complete!');
      return { success: true };

    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      console.error('[SSH Service] Teleport failed:', error);
      console.error('[SSH Service] Error details:', errorMsg);
      if (error instanceof Error && error.stack) {
        console.error('[SSH Service] Stack trace:', error.stack);
      }
      return { success: false, error: errorMsg };
    } finally {
      this.disconnect(teleportId);
    }
  }

  /**
   * Upload a file to the remote via SFTP
   */
  private uploadFile(client: Client, localPath: string, remotePath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      client.sftp((err, sftp) => {
        if (err) return reject(err);

        const readStream = fs.createReadStream(localPath);
        const writeStream = sftp.createWriteStream(remotePath);

        writeStream.on('close', () => {
          sftp.end();
          resolve();
        });

        writeStream.on('error', (error: Error) => {
          sftp.end();
          reject(error);
        });

        readStream.on('error', (error: Error) => {
          sftp.end();
          reject(error);
        });

        readStream.pipe(writeStream);
      });
    });
  }

  /**
   * Download a file from the remote via SFTP.
   * Mirror of uploadFile() — streams from remote to local, ensuring parent directories exist.
   */
  async downloadFile(client: Client, remotePath: string, localPath: string): Promise<void> {
    const path = await import('path');
    const fsPromises = await import('fs/promises');

    // Ensure the local parent directory exists before writing
    await fsPromises.mkdir(path.dirname(localPath), { recursive: true });

    return new Promise((resolve, reject) => {
      client.sftp((err, sftp) => {
        if (err) return reject(err);

        const readStream = sftp.createReadStream(remotePath);
        const writeStream = fs.createWriteStream(localPath);

        writeStream.on('close', () => {
          sftp.end();
          resolve();
        });

        writeStream.on('error', (error: Error) => {
          sftp.end();
          reject(error);
        });

        readStream.on('error', (error: Error) => {
          sftp.end();
          // Clean up partial file on error
          fs.unlink(localPath, () => { /* ignore cleanup errors */ });
          reject(error);
        });

        readStream.pipe(writeStream);
      });
    });
  }

  /**
   * Get the path to a remote transcript file for a given working directory.
   * Searches the remote ~/.claude/projects/ directory for transcript files.
   *
   * @param client - Active SSH client connection
   * @param remoteWorkingDir - The remote working directory (e.g. /home/ubuntu/dev/repo)
   * @param sdkSessionId - Optional specific SDK session ID to look for
   * @returns Full remote path to the transcript file, or null if not found
   */
  async getRemoteTranscriptPath(
    client: Client,
    remoteWorkingDir: string,
    sdkSessionId?: string
  ): Promise<string | null> {
    try {
      // Claude Code stores transcripts in ~/.claude/projects/{escaped-path}/
      // where slashes become dashes, prefixed with a leading dash
      const escapedPath = remoteWorkingDir.replace(/\//g, '-').replace(/^-/, '-');
      const projectDir = `~/.claude/projects/${escapedPath}`;

      if (sdkSessionId) {
        // Look for a specific transcript file
        const targetPath = `${projectDir}/${sdkSessionId}.jsonl`;
        const checkResult = await this.execCommand(
          client,
          `test -f "${targetPath}" && echo "${targetPath}" || echo ""`
        );

        if (checkResult.trim()) {
          return checkResult.trim();
        }

        // Fallback: glob search across all project directories
        console.log('[SSH Service] Transcript not at primary path, trying glob fallback');
        const globResult = await this.execCommand(
          client,
          `find ~/.claude/projects -maxdepth 2 -name "${sdkSessionId}.jsonl" -type f 2>/dev/null | head -1`
        );

        return globResult.trim() || null;
      }

      // No specific session ID — check if the project directory exists
      const dirCheck = await this.execCommand(
        client,
        `test -d "${projectDir}" && echo "${projectDir}" || echo ""`
      );

      return dirCheck.trim() || null;
    } catch (error) {
      console.error('[SSH Service] Failed to get remote transcript path:', error);
      return null;
    }
  }

  private async syncBuildMcpServersInternal(client: Client, strict = false, bridgePorts?: Map<string, number>): Promise<void> {
    try {
      const { mcpService } = await import('./mcp.service');
      const { servers, serverIds, removeServerIds } = mcpService.getClaudeMcpSyncDataForSSH(
        bridgePorts ?? new Map<string, number>(),
      );

      console.log('[SSH Service] Syncing Claude MCP servers to remote:', serverIds);

      const existingContent = await this.execCommand(client, 'cat ~/.claude/config.json 2>/dev/null || true');
      const configJson = mcpService.buildMergedMcpJson(existingContent, servers, removeServerIds);
      await this.execCommand(client, `mkdir -p ~/.claude && cat > ~/.claude/config.json << 'CONFIG_EOF'
${configJson}
CONFIG_EOF`);

      console.log('[SSH Service] MCP servers synced to remote ~/.claude/config.json');
    } catch (err) {
      console.warn('[SSH Service] Could not sync MCP servers to remote:', err);
      if (strict) throw err;
    }
  }

  private async uploadDirectoryViaSftp(client: Client, localDir: string, remoteDir: string): Promise<void> {
    const path = await import('path');
    const fsPromises = await import('fs/promises');
    const sftp = await new Promise<import('ssh2').SFTPWrapper>((resolve, reject) => {
      client.sftp((err, sftpSession) => {
        if (err) reject(err);
        else resolve(sftpSession);
      });
    });

    const mkdirp = async (dir: string): Promise<void> => {
      const normalized = path.posix.normalize(dir);
      const parts = normalized.split('/').filter(Boolean);
      let current = normalized.startsWith('/') ? '/' : '';

      for (const part of parts) {
        current = current === '/' ? `/${part}` : current ? `${current}/${part}` : part;
        await new Promise<void>((resolve, reject) => {
          sftp.mkdir(current, (err) => {
            if (!err) {
              resolve();
              return;
            }

            sftp.stat(current, (statErr, attrs) => {
              if (!statErr && attrs.isDirectory()) {
                resolve();
                return;
              }
              reject(err);
            });
          });
        });
      }
    };

    const uploadDir = async (sourceDir: string, targetDir: string): Promise<void> => {
      await mkdirp(targetDir);
      const entries = await fsPromises.readdir(sourceDir, { withFileTypes: true });
      const files: Array<{ localPath: string; remotePath: string }> = [];

      for (const entry of entries) {
        const localPath = path.join(sourceDir, entry.name);
        const remotePath = path.posix.join(targetDir, entry.name);

        if (entry.isDirectory()) {
          await uploadDir(localPath, remotePath);
          continue;
        }

        if (entry.isFile()) files.push({ localPath, remotePath });
      }

      // SFTP round-trip latency dominates these tiny OAuth cache files. Keep a
      // bounded pipeline instead of serializing fastPut + chmod for every file.
      const uploadFile = async ({ localPath, remotePath }: { localPath: string; remotePath: string }): Promise<void> => {
        const localStat = await fsPromises.stat(localPath);
        await new Promise<void>((resolve, reject) => {
          sftp.fastPut(localPath, remotePath, (err) => {
            if (err) return reject(err);
            sftp.chmod(remotePath, localStat.mode & 0o777, (chmodError) => {
              if (chmodError) reject(chmodError);
              else resolve();
            });
          });
        });
      };
      // ssh2's SFTP wrapper can stall when several fastPut operations share a
      // high-latency channel. These managed directories are tiny; sequential
      // transfer is both faster in practice and gives us deterministic failure.
      const concurrency = 1;
      for (let index = 0; index < files.length; index += concurrency) {
        await Promise.all(files.slice(index, index + concurrency).map(uploadFile));
      }
    };

    try {
      await uploadDir(localDir, remoteDir);
    } finally {
      sftp.end();
    }
  }

  private async syncMcpAuthInternal(client: Client, strict = false): Promise<void> {
    const path = await import('path');
    const os = await import('os');
    const fsPromises = await import('fs/promises');

    try {
      const localMcpAuth = path.join(os.homedir(), '.mcp-auth');
      const prepared = await ensurePinnedMcpRemoteAuthDirectory(localMcpAuth);
      const activeVersion = MCP_REMOTE_AUTH_DIR_NAME;
      const localActiveAuth = prepared.authDir;
      const authFiles = (await fsPromises.readdir(localActiveAuth, { withFileTypes: true }))
        .filter(entry => entry.isFile())
        .map(entry => entry.name)
        .sort();
      const authFileStats = await Promise.all(authFiles.map(async fileName => {
        const stat = await fsPromises.stat(path.join(localActiveAuth, fileName));
        return `${fileName}:${stat.size}:${stat.mtimeMs}`;
      }));
      const localFingerprint = `${activeVersion}|${authFileStats.join('|')}`;

      // Cache check: skip only when the nested auth state itself is unchanged.
      const clientConfig = (client as any).config || {};
      const cacheKey = `${clientConfig.username || 'unknown'}@${clientConfig.host || (client as any)._host || 'default'}`;
      const cached = this.mcpAuthSyncCache.get(cacheKey);

      if (cached &&
          Date.now() - cached.lastSyncedAt < this.MCP_AUTH_CACHE_TTL_MS &&
          cached.localFingerprint === localFingerprint) {
        console.log('[SSH Service] MCP auth tokens already synced (cached), skipping');
        return;
      }

      const remoteHome = (await this.execCommand(client, 'printf %s "$HOME"')).trim();
      const remoteMcpAuth = `${remoteHome || '~'}/.mcp-auth`;

      // Every Build-managed harness uses the pinned mcp-remote package, so only
      // the active version directory is required. Uploading years of stale
      // auth versions made this take long enough for the agent to start first
      // and open a duplicate OAuth flow.
      const remoteActiveAuth = `${remoteMcpAuth}/${activeVersion}`;
      console.log(`[SSH Service] Syncing MCP auth tokens to remote via SFTP (${activeVersion})...`);
      await this.uploadDirectoryViaSftp(client, localActiveAuth, remoteActiveAuth);
      await this.execCommand(client, `chmod -R go-rwx ${this.quoteForShell(remoteMcpAuth)} 2>/dev/null || true`);

      console.log('[SSH Service] MCP auth tokens synced to remote');
      this.mcpAuthSyncCache.set(cacheKey, { lastSyncedAt: Date.now(), localFingerprint });
    } catch (err) {
      console.warn('[SSH Service] Could not sync MCP auth tokens:', err);
      if (strict) throw err;
    }
  }

  private async readRemoteTextFileOrEmpty(client: Client, remotePath: string): Promise<string> {
    return this.execCommand(client, `cat ${this.quoteForShell(remotePath)} 2>/dev/null || true`);
  }

  private async writeRemoteTextFile(client: Client, remotePath: string, content: string): Promise<void> {
    const dir = remotePath.substring(0, remotePath.lastIndexOf('/'));
    const marker = `BUILD_MCP_EOF_${Date.now()}`;
    await this.execCommand(client, `mkdir -p ${this.quoteForShell(dir)} && cat > ${this.quoteForShell(remotePath)} << '${marker}'
${content}
${marker}`);
  }

  private async syncHarnessMcpConfigsInternal(client: Client, strict = false, bridgePorts?: Map<string, number>): Promise<void> {
    try {
      const { mcpService } = await import('./mcp.service');
      const { servers, serverIds, removeServerIds } = mcpService.getHarnessMcpSyncDataForSSH(
        bridgePorts ?? new Map<string, number>(),
      );
      const clientConfig = (client as any).config || {};
      const cacheKey = `${clientConfig.username || 'unknown'}@${clientConfig.host || (client as any)._host || 'default'}`;
      const fingerprint = JSON.stringify({ servers, removeServerIds });
      const cached = this.harnessMcpSyncCache.get(cacheKey);
      if (
        cached
        && Date.now() - cached.lastSyncedAt < this.HARNESS_MCP_CACHE_TTL_MS
        && cached.fingerprint === fingerprint
      ) {
        console.log('[SSH Service] Harness MCP configs already synced (cached), skipping');
        return;
      }

      if (serverIds.length === 0 && removeServerIds.length === 0) {
        console.log('[SSH Service] No harness MCP configs to sync');
        return;
      }

      const home = (await this.execCommand(client, 'printf %s "$HOME"')).trim() || '~';
      const cursorPath = `${home}/.cursor/mcp.json`;
      const geminiPath = `${home}/.gemini/settings.json`;
      const codexPath = `${home}/.codex/config.toml`;
      const opencodeDefaultPath = `${home}/.config/opencode/opencode.json`;
      const opencodeBuildPath = `${home}/.config/opencode/build-mcp.json`;

      const cursorJson = mcpService.buildMergedMcpJson(
        await this.readRemoteTextFileOrEmpty(client, cursorPath),
        servers,
        removeServerIds
      );
      await this.writeRemoteTextFile(client, cursorPath, cursorJson);

      const geminiJson = mcpService.buildMergedMcpJson(
        await this.readRemoteTextFileOrEmpty(client, geminiPath),
        servers,
        removeServerIds
      );
      await this.writeRemoteTextFile(client, geminiPath, geminiJson);

      const codexToml = mcpService.buildMergedCodexConfig(
        await this.readRemoteTextFileOrEmpty(client, codexPath),
        servers,
        removeServerIds
      );
      await this.writeRemoteTextFile(client, codexPath, codexToml);

      const opencodeJson = mcpService.buildMergedOpenCodeConfig(
        await this.readRemoteTextFileOrEmpty(client, opencodeDefaultPath),
        servers,
        removeServerIds,
        await this.readRemoteTextFileOrEmpty(client, opencodeBuildPath)
      );
      await this.writeRemoteTextFile(client, opencodeBuildPath, opencodeJson);

      console.log('[SSH Service] Harness MCP configs synced to remote Cursor/Gemini/Codex/OpenCode:', serverIds);
      this.harnessMcpSyncCache.set(cacheKey, { lastSyncedAt: Date.now(), fingerprint });
    } catch (err) {
      console.warn('[SSH Service] Could not sync harness MCP configs to remote:', err);
      if (strict) throw err;
    }
  }

  private async setupMcpReverseTunnelsForSession(sessionId: string, config: SSHConfig, strict = false): Promise<void> {
    try {
      const { mcpService } = await import('./mcp.service');
      const localhostPorts = mcpService.getLocalhostMcpPorts();

      for (const { serverId, port, url } of localhostPorts) {
        await this.setupReverseTunnel(sessionId, config, port);
        console.log(`[SSH Service] Reverse tunnel for ${serverId} MCP (${url}): remote:${port} -> local:${port}`);
      }

      // Also tunnel stdio bridge ports (these are localhost HTTP servers
      // wrapping native stdio MCP processes for remote consumption)
      try {
        const { mcpStdioBridgeService } = await import('./mcp-stdio-bridge.service');
        const bridgePorts = mcpStdioBridgeService.getBridgePorts();
        for (const { serverId, port } of bridgePorts) {
          await this.setupReverseTunnel(sessionId, config, port);
          console.log(`[SSH Service] Reverse tunnel for ${serverId} MCP bridge: remote:${port} -> local:${port}`);
        }
      } catch (err) {
        console.warn('[SSH Service] Could not set up MCP bridge reverse tunnels:', err);
      }
    } catch (err) {
      console.warn('[SSH Service] Could not set up MCP reverse tunnels:', err);
      if (strict) throw err;
    }
  }

  /**
   * Internal method to sync settings without creating a new connection
   */
  private async syncSettingsInternal(client: Client, config: SSHConfig): Promise<void> {
    const path = await import('path');
    const os = await import('os');
    const fsPromises = await import('fs/promises');

    // Read local settings
    const localSettingsPath = path.join(os.homedir(), '.claude', 'settings.json');

    try {
      const settingsContent = await fsPromises.readFile(localSettingsPath, 'utf-8');

      // Upload settings to remote
      await this.execCommand(client, 'mkdir -p ~/.claude');

      // Use a heredoc to write settings
      const escapedContent = settingsContent.replace(/'/g, "'\\''");
      await this.execCommand(client, `cat > ~/.claude/settings.json << 'SETTINGS_EOF'
${settingsContent}
SETTINGS_EOF`);

      console.log('[SSH Service] Settings synced to remote');
    } catch (err) {
      console.warn('[SSH Service] Could not read local settings:', err);
    }

    await this.syncBuildMcpServersInternal(client);

    // Sync skills to remote — rsync ~/.claude/skills/ (excluding binaries/node_modules)
    try {
      const localSkillsDir = path.join(os.homedir(), '.claude', 'skills');
      const stats = await fsPromises.stat(localSkillsDir).catch(() => null);
      if (stats?.isDirectory()) {
        const { execSync } = await import('child_process');
        const host = config.host;
        const user = config.username;
        const port = config.port || 22;
        const keyPath = config.privateKeyPath;
        const keyFlag = keyPath ? `-e "ssh -i ${keyPath} -p ${port} -o StrictHostKeyChecking=no"` : `-e "ssh -p ${port} -o StrictHostKeyChecking=no"`;

        // Ensure remote directory exists
        await this.execCommand(client, 'mkdir -p ~/.claude/skills');

        // rsync skills, excluding heavy build artifacts
        const rsyncCmd = `rsync -az --delete ${keyFlag} --exclude='node_modules' --exclude='dist' --exclude='.git' --exclude='*.node' --exclude='chromium*' ${localSkillsDir}/ ${user}@${host}:~/.claude/skills/`;
        console.log('[SSH Service] Syncing skills to remote...');
        execSync(rsyncCmd, { timeout: 60000, stdio: 'pipe' });
        console.log('[SSH Service] Skills synced to remote');
      }
    } catch (err) {
      console.warn('[SSH Service] Could not sync skills to remote:', err);
    }

    await this.syncMcpAuthInternal(client);
    await this.syncHarnessMcpConfigsInternal(client);
  }

  /**
   * Sync MCP servers to a specific SSH session's remote machine
   * Used when MCP servers are installed while SSH session is active
   */
  async syncMcpServersToSession(sessionId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const connection = this.connections.get(sessionId);
      if (!connection) {
        return { success: false, error: 'Session not found' };
      }

      const client = connection.client;
      console.log('[SSH Service] Syncing MCP servers/auth to session:', sessionId);

      // Start/reconcile stdio bridges
      let bridgePorts: Map<string, number> | undefined;
      try {
        const { mcpStdioBridgeService } = await import('./mcp-stdio-bridge.service');
        const { mcpService: mcpSvc } = await import('./mcp.service');
        const nativeStdio = mcpSvc.getNativeStdioServers();
        if (Object.keys(nativeStdio).length > 0) {
          bridgePorts = await mcpStdioBridgeService.startBridgesForSession(sessionId, nativeStdio);
        }
      } catch (err) {
        console.warn('[SSH Service] Could not start MCP stdio bridges for session sync:', err);
      }

      await this.syncBuildMcpServersInternal(client, true, bridgePorts);
      await this.syncMcpAuthInternal(client, true);
      await this.syncHarnessMcpConfigsInternal(client, true, bridgePorts);
      await this.setupMcpReverseTunnelsForSession(sessionId, connection.config, true);
      console.log('[SSH Service] MCP servers synced to remote for session:', sessionId);
      return { success: true };
    } catch (error) {
      console.error('[SSH Service] Error syncing MCP servers:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Put OAuth state on the SSH host before an MCP client is spawned. This is
   * deliberately separate from full MCP config/bridge reconciliation so a
   * resumed agent can start quickly without racing a browser auth prompt.
   */
  async syncMcpAuthToRemote(sessionId: string, config: SSHConfig): Promise<{ success: boolean; error?: string }> {
    try {
      const { mcpService: mcpSvc } = await import('./mcp.service');
      // Routine SSH startup is non-interactive. Missing OAuth servers are
      // omitted instead of opening another browser authorization flow.
      await mcpSvc.prepareConfiguredRemoteAuth();
      const client = await this.getConnection(sessionId, config);
      await this.syncMcpAuthInternal(client, true);
      return { success: true };
    } catch (error) {
      console.error('[SSH Service] Error syncing MCP auth to remote:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  async syncMcpConfigsToRemote(sessionId: string, config: SSHConfig): Promise<{ success: boolean; error?: string }> {
    const syncKey = this.getMcpConfigSyncKey(config);
    const inFlight = this.mcpConfigSyncInFlight.get(syncKey);
    if (inFlight) {
      console.log('[SSH Service] MCP config sync already running for remote, reusing promise:', syncKey);
      const result = await inFlight;
      if (result.success) {
        try {
          await this.setupMcpReverseTunnelsForSession(sessionId, config, true);
        } catch (error) {
          return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error',
          };
        }
      }
      return result;
    }

    const syncPromise = this.syncMcpConfigsToRemoteInternal(sessionId, config);
    this.mcpConfigSyncInFlight.set(syncKey, syncPromise);

    try {
      return await syncPromise;
    } finally {
      this.mcpConfigSyncInFlight.delete(syncKey);
    }
  }

  private async syncMcpConfigsToRemoteInternal(sessionId: string, config: SSHConfig): Promise<{ success: boolean; error?: string }> {
    try {
      // Discover OAuth cache locally before writing remote harness configs.
      // Unknown or missing remote MCP auth is omitted without opening a local
      // browser callback during an unrelated SSH session start.
      const { mcpService: mcpSvc } = await import('./mcp.service');
      await mcpSvc.prepareConfiguredRemoteAuth();
      const client = await this.getConnection(sessionId, config);
      console.log('[SSH Service] Syncing MCP configs to remote:', sessionId);

      // Start/reconcile stdio bridges before syncing configs
      let bridgePorts: Map<string, number> | undefined;
      try {
        const { mcpStdioBridgeService } = await import('./mcp-stdio-bridge.service');
        const nativeStdio = mcpSvc.getNativeStdioServers();
        if (Object.keys(nativeStdio).length > 0) {
          bridgePorts = await mcpStdioBridgeService.startBridgesForSession(sessionId, nativeStdio);
        }
      } catch (err) {
        console.warn('[SSH Service] Could not start MCP stdio bridges for sync:', err);
      }

      await this.syncBuildMcpServersInternal(client, true, bridgePorts);
      // Authentication must be present before the caller starts its harness.
      // Running this in the background caused every fresh mcp-remote process to
      // open another Notion OAuth flow while the token was still uploading.
      await this.syncMcpAuthInternal(client, true);
      console.log('[SSH Service] MCP auth token sync completed before harness start');
      await this.syncHarnessMcpConfigsInternal(client, true, bridgePorts);
      await this.setupMcpReverseTunnelsForSession(sessionId, config, true);

      return { success: true };
    } catch (error) {
      console.error('[SSH Service] Error syncing MCP configs to remote:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }
  /**
   * Public accessor for getting/creating SSH connections (used by Codex service).
   */
  async getConnectionForCodex(sessionId: string, config: SSHConfig): Promise<Client> {
    return this.getConnection(sessionId, config);
  }

  /**
   * Set up a reverse SSH tunnel so a local port is accessible on the remote machine.
   * Used for localhost MCP servers — the remote `claude` process connects to 127.0.0.1:port
   * which gets tunneled back to the local machine.
   */
  async setupReverseTunnel(sessionId: string, config: SSHConfig, localPort: number): Promise<void> {
    const tunnelKey = `${sessionId}:${localPort}`;
    if (this.activeTunnels.has(tunnelKey)) return; // Already set up

    const client = await this.getConnection(sessionId, config);

    return new Promise((resolve, reject) => {
      // forwardIn tells the remote sshd to listen on the given port
      // and forward connections back through the SSH tunnel to our local machine
      client.forwardIn('127.0.0.1', localPort, (err) => {
        if (err) {
          // EADDRINUSE means the port is already forwarded (from a previous session)
          if (
            err.message?.includes('address already in use') ||
            err.message?.includes('EADDRINUSE') ||
            err.message?.includes('Unable to bind')
          ) {
            console.log(`[SSH Service] Reverse tunnel port ${localPort} already in use on remote — reusing`);
            this.activeTunnels.add(tunnelKey);
            resolve();
            return;
          }
          reject(err);
          return;
        }

        this.activeTunnels.add(tunnelKey);
        console.log(`[SSH Service] Reverse tunnel active: remote:${localPort} → local:${localPort}`);

        // Handle incoming connections on the tunnel
        client.on('tcp connection', (info, accept) => {
          if (info.destPort === localPort) {
            const channel = accept();
            // Connect to the local port
            const socket = net.connect(localPort, '127.0.0.1', () => {
              channel.pipe(socket);
              socket.pipe(channel);
            });
            socket.on('error', () => channel.close());
            channel.on('close', () => socket.destroy());
          }
        });

        resolve();
      });
    });
  }

  /** Stop one managed reverse tunnel without closing the shared SSH session. */
  async teardownReverseTunnel(sessionId: string, remotePort: number): Promise<void> {
    const tunnelKey = `${sessionId}:${remotePort}`;
    const connection = this.connections.get(sessionId);
    if (!connection) {
      this.activeTunnels.delete(tunnelKey);
      return;
    }
    await new Promise<void>((resolve) => {
      connection.client.unforwardIn('127.0.0.1', remotePort, (error) => {
        if (error) console.warn(`[SSH Service] Could not stop reverse tunnel ${remotePort}:`, error.message);
        resolve();
      });
    });
    this.activeTunnels.delete(tunnelKey);
    console.log(`[SSH Service] Reverse tunnel stopped: remote:${remotePort}`);
  }
}

// Export singleton instance
export const sshService = new SSHService();
