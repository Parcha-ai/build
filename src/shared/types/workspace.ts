/**
 * Codex-style workspace model: Machines → Projects → Chats.
 * Spec: .notes/codex-sidebar-study.md and the Codex app study (Nov 2026).
 *
 * - A Machine is "This Mac" or a remote host reached over OpenSSH or AgentRun.
 *   Ids encode their origin, like Codex: 'local', 'ssh-discovered:<alias>'
 *   (from ~/.ssh/config, resolved with `ssh -G`), 'ssh-managed:<uuid>'
 *   (added by hand), 'agentrun:<serverId>' (self-hosted). NO secrets are stored on a Machine.
 * - A Project is a folder or an AgentRun GitHub repository. Removing a project only removes
 *   metadata; files and chats are untouched.
 * - A chat (Session) is created inside a project with one click and inherits
 *   the machine + folder.
 */

export type MachineKind = 'local' | 'ssh' | 'agentrun';
export type MachineSource = 'local' | 'discovered' | 'managed';

export type MachineConnectionState =
  | 'connected'
  | 'signed-out'
  | 'unreachable'
  | 'refused'
  | 'connecting'
  | 'disconnected'
  | 'error'
  | 'unknown';

export interface Machine {
  id: string;
  kind: MachineKind;
  /** AgentRun only. Sign-in material stays in the server service. */
  serverId?: string;
  serverUrl?: string;
  source: MachineSource;
  displayName: string;           // "This Mac", "M"
  /** ~/.ssh/config Host alias. When set, connections use the alias via `ssh -G` resolution. */
  alias?: string;
  /** Resolved / entered target. */
  hostname?: string;             // real host (HostName)
  username?: string;
  port?: number;
  /** Identity file path. Omit to rely on ssh-agent / IdentityAgent / ssh config. */
  identityFile?: string;
  /** IdentityAgent socket from `ssh -G` (1Password / Secretive agents). */
  identityAgent?: string;
  /** Remote $HOME learned on first successful connect (canonicalises '~'). */
  homeDir?: string;
  /** Accent colour for the machine badge (Codex "Connection color"). */
  color?: string;
  syncSettings?: boolean;              // sync ~/.claude settings before first chat (throttled)
  forwardGitHubCredentials?: boolean;  // explicit opt-in
  /** Legacy grouping keys (e.g. 'ssh:user@host') so pre-registry sessions map onto this machine. */
  legacyKeys: string[];
  lastConnectedAt?: number;
  lastSettingsSyncAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export type ProjectLocation = { path: string; repo?: never } | { repo: string; path?: never };
export type AddProjectInput = { machineId: string; name?: string } & ProjectLocation;

export type Project = ProjectLocation & {
  id: string;                    // uuid
  machineId: string;             // 'local' or a Machine.id
  name: string;                  // defaults to basename, user-renamable
  pinned?: boolean;
  /** Manual order (lower first); undefined = sort by recency. */
  order?: number;
  source: 'user' | 'migrated';
  /** "Remove project" hides it; chats are never deleted. */
  hidden?: boolean;
  /** Folder no longer exists (checked lazily). */
  missing?: boolean;
  /** Default model for quick chats in this project. */
  lastModel?: string;
  /** Codex "Local vs Worktree" run mode remembered per project. */
  runMode?: 'local' | 'worktree';
  /**
   * The project's own Captain: one coordinator chat (Session.role === 'captain'), created lazily.
   * A project can also hold mission Captains (Session.captainScope === 'crew'), started by hand.
   */
  captainSessionId?: string;
  /** Model the Captain runs on (default DEFAULT_CAPTAIN_MODEL in shared/utils/captain.ts). */
  captainModel?: string;
  /** Captain wakes on crew events (turn finished, needs permission/answer, errored). Default on; false turns it off. */
  captainWatchesCrew?: boolean;
  createdAt: number;
  updatedAt: number;
  lastOpenedAt?: number;
};

export interface MachineStatus {
  machineId: string;
  state: MachineConnectionState;
  error?: string;
  checkedAt: number;
}

export interface WorkspaceSnapshot {
  machines: Machine[];
  projects: Project[];
  statuses: Record<string, MachineStatus>;
}

/** An alias found in ~/.ssh/config (wildcards skipped), resolved via `ssh -G`. */
export interface DiscoveredSshHost {
  alias: string;
  hostname?: string;
  username?: string;
  port?: number;
  identityFile?: string;
  identityAgent?: string;
  proxyJump?: string;            // ssh2 can't do ProxyJump yet → UI warns
  alreadyAdded: boolean;
}

export interface MachineDraft {
  /** Omitted by existing SSH forms. */
  kind?: 'ssh' | 'agentrun';
  serverUrl?: string;
  displayName: string;
  alias?: string;
  hostname?: string;
  username?: string;
  port?: number;
  identityFile?: string;
  syncSettings?: boolean;
  forwardGitHubCredentials?: boolean;
  color?: string;
}

export interface RemoteDirEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  isGitRepo?: boolean;
}

export interface CreateChatInProjectOptions {
  /** Required for an AgentRun project. */
  harness?: string;
  /** Confirm the place and the payer shown in AgentRun New Chat. */
  box?: string;
  payer?: string;
  confirmUnknownPayer?: boolean;
  clientTools?: import('./agentrun').AgentRunClientTool[];
  projectId: string;
  name?: string;
  model?: string;
  /** Override the project's remembered run mode. */
  runMode?: 'local' | 'worktree';
  /** Branch to base a worktree on (default: current branch). */
  baseBranch?: string;
  /** Internal: create a Captain session (always runs in the project folder). */
  role?: 'captain';
  /** Internal, with role 'captain': 'crew' = a mission Captain that runs only the agents it starts. */
  captainScope?: 'crew';
  /** Internal: the Captain starting this chat (the chat joins that Captain's crew). */
  captainSessionId?: string;
}

/** Options for "Start a Captain" in a project (a mission Captain with its own nested crew). */
export interface StartCaptainOptions {
  name?: string;
  model?: string;
}

/**
 * IPC channel names (renderer → main unless noted). Exposed on
 * window.electronAPI.workspace in preload.ts.
 */
/** Local branches of a project chat's repository, for the new-chat Branch picker. */
export interface ChatBranchList {
  branches: string[];
  current?: string;
}

export const WORKSPACE_CHANNELS = {
  SNAPSHOT: 'workspace:snapshot',                     // () => WorkspaceSnapshot
  CHANGED: 'workspace:changed',                       // main → renderer event: WorkspaceSnapshot
  REFRESH_FROM_CODEX: 'workspace:refresh-from-codex', // () => { projectsAdded, projectsPinned }   (re-read Codex projects + threads now)
  // Machines
  MACHINES_DISCOVER: 'workspace:machines-discover',   // () => DiscoveredSshHost[]
  MACHINES_ADD_DISCOVERED: 'workspace:machines-add-discovered', // (aliases: string[]) => Machine[]
  MACHINES_ADD: 'workspace:machines-add',             // (draft: MachineDraft) => Machine
  MACHINES_UPDATE: 'workspace:machines-update',       // (id, patch: Partial<MachineDraft>) => Machine
  MACHINES_REMOVE: 'workspace:machines-remove',       // (id) => void   (projects hidden, chats kept)
  MACHINES_TEST: 'workspace:machines-test',           // (id | MachineDraft) => MachineStatus & { homeDir?, codexInstalled?, claudeInstalled? }
  MACHINES_CONNECT: 'workspace:machines-connect',     // (id) => MachineStatus   (Reconnect)
  MACHINES_BROWSE: 'workspace:machines-browse',       // (machineId, path?) => { path: string; parent?: string; entries: RemoteDirEntry[] }
  MACHINES_SET_PASSPHRASE: 'workspace:machines-set-passphrase', // (id, passphrase, remember: boolean) => void (memory, or safeStorage if remember)
  // Projects
  PROJECTS_PICK_LOCAL: 'workspace:projects-pick-local', // () => Project | null   (native folder dialog, then add)
  PROJECTS_ADD: 'workspace:projects-add',             // (AddProjectInput) => Project
  PROJECTS_UPDATE: 'workspace:projects-update',       // (id, patch: { name?, pinned?, order?, runMode?, lastModel? }) => Project
  PROJECTS_REMOVE: 'workspace:projects-remove',       // (id) => void   (hide only)
  PROJECTS_MOVE: 'workspace:projects-move',           // (id, beforeId | null, opts?: { order?: string[]; pinned?: boolean }) => void
  PROJECTS_REVEAL: 'workspace:projects-reveal',       // (id) => void   (local: Finder)
  // Chats
  CHAT_CREATE_IN_PROJECT: 'workspace:chat-create-in-project', // (opts: CreateChatInProjectOptions) => Session
  CHAT_LIST_BRANCHES: 'workspace:chat-list-branches', // (sessionId) => ChatBranchList   (project repo, local or SSH)
  CHAT_PREPARE_WORKTREE: 'workspace:chat-prepare-worktree', // (sessionId, baseBranch?) => Session   (before the first turn only)
  // Captain (per-project coordinator chat)
  CAPTAIN_ENSURE: 'workspace:captain-ensure',         // (projectId) => Session   (creates lazily)
  CAPTAIN_PROMOTE: 'workspace:captain-promote',       // (sessionId) => Session   (an existing chat becomes a mission Captain)
  CAPTAIN_DEMOTE: 'workspace:captain-demote',         // (sessionId) => Session   (a Captain goes back to a regular chat)
  CAPTAIN_START: 'workspace:captain-start',           // (projectId, opts?: StartCaptainOptions) => Session   (a new mission Captain)
  CAPTAIN_DELIVER: 'workspace:captain-deliver',       // main → renderer event: AgentBusDelivery
  CAPTAIN_DELIVER_ACK: 'workspace:captain-deliver-ack', // (id, state: 'delivered' | 'queued' | 'failed', error?) => void
  CAPTAIN_MESSAGES_LIST: 'workspace:captain-messages-list', // (projectId) => AgentBusLogEntry[]
  CAPTAIN_MESSAGES_CHANGED: 'workspace:captain-messages-changed', // main → renderer event: AgentBusLogEntry
} as const;

/**
 * One captain <-> agent message, persisted per project (capped) by the main
 * process agent bus and shown in the Project view's message log + cards.
 */
export type AgentBusMessageState = 'queued' | 'delivered' | 'failed';

export interface AgentBusLogEntry {
  id: string;
  projectId: string;
  fromSessionId: string;
  toSessionId: string;
  fromTitle: string;
  toTitle: string;
  /** Message body without the "Captain (...)" tag. */
  text: string;
  state: AgentBusMessageState;
  error?: string;
  createdAt: number;
  updatedAt: number;
}
