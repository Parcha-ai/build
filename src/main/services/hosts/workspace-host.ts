import { execFile } from 'child_process';
import type { SandboxState } from '../../../shared/types/agentrun';
import { computerFor } from '../agentrun/computer-client';
import { ComputerGit } from '../agentrun/computer-git';
import { ComputerFiles } from '../agentrun/computer-files';
import { spawnComputerTerminal } from '../agentrun/computer-terminal';
import type { Session, SSHConfig } from '../../../shared/types';
import { sessionBackend, type SessionBackend } from '../../../shared/utils/session-backend';
import { sshService } from '../ssh.service';
import { listFilesRecursive, readLocalFile, writeLocalFile, type FileEntry } from './local-files';
import { spawnLocalTerminal, spawnSshTerminal } from './terminal-process';

type Capability = 'exec' | 'pty' | 'files.read' | 'files.write' | 'git' | 'ports';
type HostState = SandboxState;

export interface HostProcess {
  readonly id: string;
  onData(listener: (text: string) => void): void;
  onExit(listener: (reason?: string) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

interface HostFiles {
  list(): Promise<FileEntry[]>;
  read(path: string): Promise<string>;
  write(path: string, content: string): Promise<void>;
}

// SSH has branch and PR lookups but no adapter for local GitService mutations.
type GitTarget =
  | { kind: 'local' }
  | { kind: 'ssh'; config: SSHConfig }
  | { kind: 'agentrun'; git: ComputerGit };

export interface WorkspaceHost {
  readonly kind: SessionBackend;
  readonly capabilities: ReadonlySet<Capability>;
  state(): Promise<HostState>;
  wake(): Promise<void>;
  exec(argv: [string, ...string[]]): Promise<string>;
  spawn(id: string): Promise<HostProcess>;
  readonly files: HostFiles;
  git(): GitTarget;
  require(capability: Capability): void;
}

abstract class ReadyHost {
  readonly capabilities: ReadonlySet<Capability> = new Set(['exec', 'pty', 'files.read', 'files.write', 'git']);
  constructor(protected readonly session: Session) {}
  async state(): Promise<HostState> { return { kind: 'ready' }; }
  async wake(): Promise<void> { /* Already ready. */ }
  require(capability: Capability): void {
    if (!this.capabilities.has(capability)) throw new Error('This workspace does not support ' + capability);
  }
}

// Docker sessions mount a Mac checkout. Only their interactive shell runs
// inside the container, as before.
class LocalHost extends ReadyHost implements WorkspaceHost {
  constructor(session: Session, readonly kind: 'local' | 'docker') { super(session); }
  private get root() { return this.session.worktreePath || this.session.repoPath; }
  readonly files: HostFiles = {
    list: () => listFilesRecursive(this.root, this.root),
    read: readLocalFile,
    write: (path, content) => writeLocalFile(this.root, path, content),
  };
  async spawn(id: string) {
    return spawnLocalTerminal(this.session, id, this.session.containerId);
  }
  exec([file, ...args]: [string, ...string[]]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(file, args, { cwd: this.root, timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
        if (error && !(file === 'grep' && error.code === 1)) reject(error);
        else resolve(stdout);
      });
    });
  }
  git(): GitTarget { return { kind: 'local' }; }
}

class SshHost extends ReadyHost implements WorkspaceHost {
  readonly kind = 'ssh';
  constructor(session: Session, private readonly config: SSHConfig) { super(session); }
  readonly files: HostFiles = {
    list: () => sshService.listRemoteFilesRecursive(this.session.id, this.config, this.session.worktreePath, this.session.worktreePath),
    read: path => sshService.readRemoteFile(this.session.id, this.config, path),
    write: (path, content) => sshService.writeRemoteFile(this.session.id, this.config, path, content),
  };
  spawn(id: string) { return spawnSshTerminal(this.session.id, id, this.config); }
  exec(argv: [string, ...string[]]): Promise<string> {
    // ssh2 takes a single shell command. Quote every argument, including search text.
    const command = argv.map(arg => "'" + arg.replace(/'/g, "'\\''") + "'").join(' ');
    return sshService.runRemoteCommand(this.session.id, this.config, command);
  }
  git(): GitTarget { return { kind: 'ssh', config: this.config }; }
}

class AgentRunHost implements WorkspaceHost {
  readonly kind = 'agentrun';
  readonly capabilities: ReadonlySet<Capability>;
  constructor(private readonly session: Session) {
    this.capabilities = new Set<Capability>(session.agentrunConfig?.runId ? ['exec', 'pty', 'files.read', 'files.write', 'git'] : []);
  }
  private get client() {
    const config = this.session.agentrunConfig;
    if (!config) throw new Error('Missing AgentRun configuration.');
    return computerFor(config);
  }
  async state(): Promise<HostState> {
    if (!this.session.agentrunConfig?.runId) return { kind: 'starting', reason: 'Send a message to start this run.' };
    return this.client.state();
  }
  async wake() { await this.client.wake(); }
  async spawn(id: string) {
    const client = this.client;
    await client.ready('processes');
    return spawnComputerTerminal(client, id);
  }
  async exec(argv: [string, ...string[]]) {
    const result = await this.client.exec(argv);
    if (result.timedOut) throw new Error('Sandbox command timed out.');
    if (result.truncated) throw new Error('Sandbox command output was truncated. Narrow the request.');
    if (result.exitCode !== 0 && !(argv[0] === 'grep' && result.exitCode === 1)) {
      throw new Error(result.stderr.trim() || 'Sandbox command failed (' + (result.signal ?? result.exitCode) + ').');
    }
    return result.stdout;
  }
  readonly files: HostFiles = {
    list: async () => new ComputerFiles(this.client).list(),
    read: async path => new ComputerFiles(this.client).read(path),
    write: async (path, content) => new ComputerFiles(this.client).write(path, content),
  };
  git(): GitTarget {
    this.require('git');
    return { kind: 'agentrun', git: new ComputerGit(this.client) };
  }
  require(capability: Capability): void {
    if (capability === 'ports') throw new Error('AgentRun ports are unavailable.');
    if (!this.capabilities.has(capability)) throw new Error('Send a message to start this run.');
  }
}

export function hostFor(session: Session | null | undefined): WorkspaceHost {
  if (!session) throw new Error('Chat not found. Workspace access is disabled.');
  const kind = sessionBackend(session);
  switch (kind) {
    case 'local':
    case 'docker': return new LocalHost(session, kind);
    case 'ssh':
      if (!session.sshConfig) throw new Error('Missing SSH configuration.');
      return new SshHost(session, session.sshConfig);
    case 'agentrun': return new AgentRunHost(session);
    default: throw new Error('Unsupported workspace host.');
  }
}
