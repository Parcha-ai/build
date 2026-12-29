import type { AgentRunSessionConfig } from './agentrun';
// Core Types for Build

// OpenClaw Gateway configuration
export interface OpenClawConfig {
  gatewayUrl: string;       // e.g. "http://myserver:18789"
  gatewayPassword?: string; // Bearer token for auth (never persisted for SSH-backed Hermes)
  provider?: 'openclaw' | 'hermes';
  remoteSessionId?: string; // Stable Hermes API-server session identity
  credentialSource?: {
    type: 'ssh-file';
    sshConfig: SSHConfig;
    remotePath: string;
  };
}

export type ManagedAgentRole = 'manager' | 'builder' | 'reviewer' | 'researcher' | 'custom';
export type ManagedAgentStatus = 'idle' | 'starting' | 'working' | 'blocked' | 'reviewing' | 'done' | 'failed';

export type JobRoomEntryType = 'finding' | 'decision' | 'question' | 'answer' | 'blocker' | 'handoff' | 'artifact' | 'status';

export interface JobRoomEntry {
  id: string;
  jobId: string;
  authorAgentId: string;
  authorLabel: string;
  type: JobRoomEntryType;
  body: string;
  addressedTo?: string[];
  relatedEntryId?: string;
  createdAt: string;
}

export interface ManagedJobRoom {
  id: string;
  rootSessionId: string;
  title: string;
  objective: string;
  entries: JobRoomEntry[];
  createdAt: string;
  updatedAt: string;
}

/** One-time request to create a new branch and checkout on an SSH host. */
export interface RemoteWorktreeConfig {
  branch: string;
  baseRef?: string;
  rootPath: string;
}

// SSH configuration for remote execution
export interface SSHConfig {
  host: string;
  port: number;           // Default: 22
  username: string;
  /** Path to a local private key. Optional when authenticating via ssh-agent. */
  privateKeyPath?: string;
  remoteWorkdir: string;  // Working directory on remote machine
  /**
   * Key passphrase. RUNTIME ONLY: never persisted. Stripped before sessions are
   * written to disk; held by machine-secrets.service (memory, or safeStorage
   * when the user opts to remember it).
   */
  passphrase?: string;
  /** Workspace Machine this config was built from (see shared/types/workspace.ts). */
  machineId?: string;
  /** 'agent' = ssh-agent / IdentityAgent only; 'key' (default) = identity file (+ agent fallback). */
  authMethod?: 'key' | 'agent';
  /** Explicit agent socket (IdentityAgent from `ssh -G`); defaults to $SSH_AUTH_SOCK. */
  agentSocket?: string;
  worktreeScript?: string; // Optional script to run on remote to set up worktree
  syncSettings?: boolean;  // If true, sync ~/.claude settings to remote before starting
  // Explicit opt-in. When false/omitted, preserve the remote machine's own
  // GitHub identity and authentication (for example, a bot account).
  forwardGitHubCredentials?: boolean;
}

/** Reusable SSH connection managed in Settings. Secrets are never persisted here. */
export interface RemoteProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  privateKeyPath: string;
  defaultDirectory: string;
  worktreeRoot: string;
  syncSettings: boolean;
  forwardGitHubCredentials: boolean;
}

// Saved SSH config (persisted to electron-store, no passphrase)
export interface SavedSSHConfig {
  host: string;
  port: string;
  username: string;
  privateKeyPath: string;
  remoteWorkdir: string;
  sessionName: string;
  worktreeScript: string;
  worktreeRoot?: string;
  syncSettings: boolean;
  forwardGitHubCredentials?: boolean;
}

export interface SSHResumeCandidate {
  sessionId: string;
  backend: 'claude';
  mtime: number;
  localSessionId?: string;
  localSessionName?: string;
}

export type PullRequestLifecycle = 'draft' | 'iterating' | 'ready';
export type PullRequestCheckState = 'none' | 'pending' | 'failing' | 'passing';

export interface PullRequestStatus {
  number: number;
  url: string;
  title: string;
  lifecycle: PullRequestLifecycle;
  checks: PullRequestCheckState;
  reviewDecision?: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | string;
  mergeStateStatus?: string;
  mergeable?: string;
  updatedAt?: string;
}

export interface PullRequestStatusResult {
  available: boolean;
  status: PullRequestStatus | null;
}

/** Any-state PR lookup used by the Software Factory board. */
export type BoardPullRequestState = 'OPEN' | 'MERGED' | 'CLOSED';

export interface BoardPullRequest extends PullRequestStatus {
  state: BoardPullRequestState;
  isDraft: boolean;
  mergedAt?: string;
  closedAt?: string;
  /** Source branch of the PR (gh headRefName). */
  headRefName?: string;
}

/**
 * Why a board PR lookup produced no data:
 * - no-branch: session has no usable branch (or sits on main/master)
 * - no-repo: worktree missing / not a git repo / remote not resolvable
 * - gh-unavailable: gh CLI missing, unauthenticated, or the call failed
 * - shared-checkout: other chats run in the same folder, so its current branch
 *   (and that branch's PR) can't be pinned on this chat
 */
export type BoardPullRequestUnavailableReason = 'no-branch' | 'no-repo' | 'gh-unavailable' | 'shared-checkout';

export interface BoardPullRequestResult {
  available: boolean;
  reason?: BoardPullRequestUnavailableReason;
  branch?: string;
  pr: BoardPullRequest | null;
  fetchedAt: number;
}

export interface Session {
  id: string;
  name: string;
  /** Durable project/sidebar label, independent of conversation titles. */
  projectName?: string;
  nativeProjectName?: string;
  nativeProjectPath?: string;
  nativeProjectPinned?: boolean;
  projectNameManuallySet?: boolean;
  projectStarredOverride?: boolean;
  /** Origin of a conversation discovered on a saved SSH remote. */
  remoteImportedProjectName?: string;
  remoteProfileId?: string;
  remoteNativeSessionId?: string;
  remoteHarness?: 'claude' | 'codex';
  repoPath: string;
  worktreePath: string;
  branch: string;
  containerId?: string;
  sshConfig?: SSHConfig;  // Present if this is an SSH remote session
  /** Workspace Machine id ('local' | 'ssh-discovered:<alias>' | 'ssh-managed:<uuid>'). */
  machineId?: string;
  /** Workspace Project id the chat was created in. */
  projectId?: string;
  /** 'captain' = a coordinator chat; shown as a crown row with its crew nested under it, never as a task card. */
  role?: 'captain';
  /**
   * Captains only. 'crew' = a Captain AJ started for one mission: it runs only the
   * agents it started. Absent = the project's own Captain, which follows the whole project.
   */
  captainScope?: 'crew';
  /** The Captain that started this chat: the chat is part of that Captain's crew and nests under it. */
  captainSessionId?: string;
  openclawConfig?: OpenClawConfig; // Present if this is an OpenClaw Gateway session
  agentrunConfig?: AgentRunSessionConfig; // Present when this chat's turns run on an AgentRun server
  managedJobId?: string; // Shared Job Room / managed-work identifier for this tab group
  managedAgentRole?: ManagedAgentRole; // Each sibling session is one independently-running agent tab
  managedAgentLabel?: string;
  managedAgentStatus?: ManagedAgentStatus;
  remoteAgentProvider?: 'hermes' | 'openclaw';
  status: SessionStatus;
  ports: PortAllocation;
  createdAt: Date;
  updatedAt: Date;
  setupScript: string;
  isDevMode?: boolean; // True for local dev sessions (no Docker)
  isTeleported?: boolean; // True for sessions imported from claude.ai/code
  lastBrowserUrl?: string; // Last URL visited in browser preview
  model?: string; // Selected Claude model for this session
  autoBuildForcedPlanMode?: boolean; // True when Auto Build temporarily forced plan mode for this session
  autoBuildPrePlanPermissionMode?: string; // Permission mode to restore after Auto Build's forced plan mode
  worktreeInstructions?: string; // Setup instructions to send to Claude when session starts
  worktreeInstructionsSent?: boolean; // Track if instructions have been sent
  errorMessage?: string; // Error message when status is 'error'
  setupOutput?: string; // Output from worktree setup script (for SSH sessions)
  // Fork/worktree relationship
  isWorktree?: boolean; // True if this is a worktree fork of another repo
  parentRepoPath?: string; // Path to the parent repo this was forked from
  forkName?: string; // Silly memorable name for this fork (e.g., "fuzzy-tiger")
  // Teleportation tracking
  teleportedFrom?: string; // Original local session ID if teleported to SSH
  downloadedFrom?: string; // Session ID of source SSH session (reverse teleport)
  sdkSessionId?: string; // Claude Agent SDK session ID for transcript resumption
  forkFromSdkSessionId?: string; // One-shot remote fork source; cleared after the first forked query starts
  fastStackCount?: number; // Number of one-shot in-place Fast Stack forks applied to this Build session
  lastFastStackAt?: Date | string;
  relatedSessionIds?: string[]; // Alternate local/SDK IDs that resolve to the same conversation
  continuedFromSessionId?: string; // Existing local Build session that this session resumed from
  // Starring/favorites
  isStarred?: boolean; // True if session is starred
  starredAt?: Date; // When it was starred (for stable ordering)
  // Computer Use API iteration tracking (per-session counter for Stop hook)
  computerUseIterations?: number; // Current iteration count (for Stop hook)
  // Conversation fork relationships (separate from git worktree forks)
  parentSessionId?: string; // ID of parent session (null for root conversation)
  childSessionIds?: string[]; // Array of child fork session IDs
  forkPoint?: string; // Message ID where this fork was created from parent
  manualName?: string; // User-renamed session/sidebar title. Takes precedence over automatic tab titles.
  manuallyRenamedAt?: Date | string; // Set when the user explicitly renames the session.
  aiGeneratedName?: string; // AI-generated short name (2-3 words) for fork tabs
  autoTitleGeneratedAt?: Date | string; // Set after the one allowed automatic session title
  isRoot?: boolean; // True for original conversation (no parent)
  forkCreatedAt?: Date; // When this conversation fork was created
  gstackMode?: string; // Active GStack skill name (dynamic, from disk)
  cascadeMode?: boolean; // Evidence-gated Cascade workflow overlay (independent of model)
  tabHidden?: boolean; // True if user closed this tab (persists across restarts)
  htmlRenderMode?: 'md' | 'html'; // Per-session HTML rendering mode
  // Auto-archive (derived by main on list; stored outside the session record — see session-activity.service).
  lastActivityAt?: string; // Latest REAL user/agent activity (transcript writes, native thread mtime). Unlike updatedAt.
  archivedAt?: string; // Set by the 30-day idle sweep or a manual archive
  unarchivedAt?: string; // Manual unarchive; restarts the 30-day clock
}

// GStack mode is now a dynamic string (skill ID from disk), not a fixed union
export type GStackMode = string;

// Legacy meta kept for backwards compatibility — new skills use dynamic metadata from disk
export const GSTACK_MODE_META: Record<string, { color: string; shortName: string }> = {
  'plan-ceo-review': { color: '#f59e0b', shortName: 'CEO' },
  'plan-eng-review': { color: '#3b82f6', shortName: 'ENG' },
  'design-consultation': { color: '#ec4899', shortName: 'DES' },
  'review':   { color: '#ef4444', shortName: 'REV' },
  'ship':     { color: '#22c55e', shortName: 'SHIP' },
  'qa':       { color: '#a855f7', shortName: 'QA' },
  'browse':   { color: '#06b6d4', shortName: 'BRW' },
  'retro':    { color: '#f97316', shortName: 'RET' },
  'office-hours': { color: '#10b981', shortName: 'OH' },
  'investigate':  { color: '#8b5cf6', shortName: 'INV' },
  'careful':      { color: '#dc2626', shortName: 'CFL' },
  'freeze':       { color: '#64748b', shortName: 'FRZ' },
  'guard':        { color: '#b91c1c', shortName: 'GRD' },
  'document-release': { color: '#0ea5e9', shortName: 'DOC' },
  'autoplan':         { color: '#7c3aed', shortName: 'APL' },
  'cso':              { color: '#991b1b', shortName: 'CSO' },
  'sdd':              { color: '#0d9488', shortName: 'SDD' },
};

// 'gemini' is the retired Gemini CLI harness, kept only so old transcripts and
// metadata still type-check; new turns on `gemini:*` models run on 'antigravity'.
export type Harness = 'claude' | 'codex' | 'cursor' | 'antigravity' | 'gemini' | 'opencode' | 'prime' | 'custom';

// Auto Build mode — intelligent model routing and harness orchestration
export type TaskTier = 'plan' | 'build' | 'verify' | 'refine';
export type TaskDomain = 'copy' | 'frontend' | 'backend' | 'fullstack' | 'debug' | 'ops' | 'docs' | 'data' | 'general';
export type MetaHarnessSpeed = 'auto' | 'standard' | 'fast';
export type MetaWorkflowMode = 'auto' | 'single' | 'lead-with-delegates' | 'sequential' | 'dynamic' | 'manager-workers';
export type MetaVerificationMode = 'auto' | 'none' | 'optional' | 'required';
export type PlanningGateAction = 'none' | 'suggest' | 'start';
export type PlanningGateChangeKind = 'feature' | 'bug' | 'update' | 'migration' | 'general';

export interface PlanningGateDecision {
  action: PlanningGateAction;
  confidence: number;
  reason: string;
  changeKind: PlanningGateChangeKind;
}

export interface AutoPlanningState {
  status: 'interview' | 'awaiting-approval';
  originalRequest: string;
  model: string;
  confidence: number;
  reason: string;
  changeKind: PlanningGateChangeKind;
  startedAt: number;
  updatedAt: number;
  questionCount?: number;
  scopeChoiceConfirmed?: boolean;
  planFilePath?: string;
}

export interface MetaHarnessPolicy {
  effort?: string;
  speed?: MetaHarnessSpeed;
  workflow?: MetaWorkflowMode;
  budgetUsd?: number;
  verification?: MetaVerificationMode;
}

export interface MetaMissionControlPolicy extends MetaHarnessPolicy {
  controllerHarness: 'meta';
  requestedTier: TaskTier;
  leadTier: TaskTier;
  leadHarness: Harness;
  leadModel: string;
  categoryId?: string;
  categoryLabel?: string;
}

export interface OrchestrationStage extends MetaHarnessPolicy {
  tier: TaskTier;
  harness: Harness;
  model: string;
  fallbackModels?: string[];
  purpose: string;
  required: boolean;
  trigger: 'now' | 'after-plan' | 'after-build' | 'on-failure' | 'manual-follow-up';
}

export interface OrchestrationPlan {
  mode: 'single' | 'lead-with-delegates' | 'sequential' | 'manager-workers';
  leadHarness: Harness;
  leadModel: string;
  stages: OrchestrationStage[];
  contextPolicy: {
    includeTranscript: boolean;
    includeTranscriptReferences: boolean;
    includePlanFileReference: boolean;
    avoidBulkContextOnHandoff: boolean;
    maxHandoffConversationChars: number;
    includeProjectInstructions: boolean;
    includeSkills: boolean;
    includeAgents: boolean;
    includeMemories: boolean;
  };
  handoffPrompt: string;
}

export interface GoalOrchestration {
  objective: string;
  source: 'slash-command' | 'ralph-loop';
}

export interface RoutingDecision {
  tier: TaskTier;
  categoryId?: string;
  categoryLabel?: string;
  domain?: TaskDomain;
  resolvedModel: string;
  resolvedHarness?: Harness;
  resolvedEffort?: string;
  resolvedSpeed?: MetaHarnessSpeed;
  workflow?: MetaWorkflowMode;
  budgetUsd?: number;
  verification?: MetaVerificationMode;
  confidence: number;
  reason: string;
  method: 'heuristic' | 'controller';
  enableGoals?: boolean;
  goal?: GoalOrchestration;
  planningGate?: PlanningGateDecision;
  missionControl?: MetaMissionControlPolicy;
  orchestration?: OrchestrationPlan;
}

export interface AutoRouterCategoryConfig extends MetaHarnessPolicy {
  id: string;
  label?: string;
  description?: string;
  model: string;
  tier?: TaskTier;
  keywords?: string[];
  domains?: TaskDomain[];
}

export interface AutoRouterConfig {
  enabled: boolean;
  prePlanEnabled: boolean;
  prePlanModel: string;
  prModel: string;
  planModel: string;
  buildModel: string;
  verifyModel: string;
  refineModel: string;
  fallbackModel: string;
  prEffort?: string;
  planEffort?: string;
  buildEffort?: string;
  verifyEffort?: string;
  refineEffort?: string;
  fallbackEffort?: string;
  prSpeed?: MetaHarnessSpeed;
  planSpeed?: MetaHarnessSpeed;
  buildSpeed?: MetaHarnessSpeed;
  verifySpeed?: MetaHarnessSpeed;
  refineSpeed?: MetaHarnessSpeed;
  fallbackSpeed?: MetaHarnessSpeed;
  prWorkflow?: MetaWorkflowMode;
  planWorkflow?: MetaWorkflowMode;
  buildWorkflow?: MetaWorkflowMode;
  verifyWorkflow?: MetaWorkflowMode;
  refineWorkflow?: MetaWorkflowMode;
  fallbackWorkflow?: MetaWorkflowMode;
  prBudgetUsd?: number;
  planBudgetUsd?: number;
  buildBudgetUsd?: number;
  verifyBudgetUsd?: number;
  refineBudgetUsd?: number;
  fallbackBudgetUsd?: number;
  prVerification?: MetaVerificationMode;
  planVerification?: MetaVerificationMode;
  buildVerification?: MetaVerificationMode;
  verifyVerification?: MetaVerificationMode;
  refineVerification?: MetaVerificationMode;
  fallbackVerification?: MetaVerificationMode;
  categories?: AutoRouterCategoryConfig[];
  costAware: boolean;
  costThresholdPercent: number;
}

// Parable mode — Claude Code is the meta-harness and delegates implementation
// to a configurable cast of executor models. This is intentionally separate
// from Auto Build's application-owned router and helper-stage orchestration.
export type ParableTaskClass =
  | 'mechanical'
  | 'feature'
  | 'refactor_wide'
  | 'gnarly'
  | 'review'
  | 'smoke_test';

export interface ParableExecutorConfig {
  id: string;
  model: string;
  enabled: boolean;
  effort?: string;
  taskClasses: ParableTaskClass[];
  useFor?: string;
  avoidFor?: string;
  costIn?: number;
  costOut?: number;
  cacheIn?: number;
  contextKtok?: number;
  maxMinutes?: number;
}

export interface ParableCheckConfig {
  id: string;
  run: string;
  cwd?: string;
  when: Array<'post-implement' | 'pre-commit'>;
  timeoutMinutes?: number;
  grep?: string;
}

export interface ParableConfig {
  brainModel: string;
  defaultExecutor: string;
  defaultReviewer: string;
  maxParallel: number;
  repoNotes?: string;
  executors: ParableExecutorConfig[];
  checks: ParableCheckConfig[];
}

export type ParableVendor = 'claude' | 'chatgpt' | 'xai';

export interface ParableProviderAuthStatus {
  present: boolean;
  recordCount: number;
}

export interface ParableSubscriptionStatus {
  configured: boolean;
  ready: boolean;
  runtimeInstalled: boolean;
  runtimeVersion?: string;
  configDir: string;
  configPath: string;
  launcherPath: string;
  vendors: ParableVendor[];
  providers: Record<ParableVendor, ParableProviderAuthStatus>;
  error?: string;
}

export type ParableAuthPhase = 'idle' | 'starting' | 'waiting' | 'complete' | 'error' | 'cancelled';

export interface ParableAuthRunState {
  running: boolean;
  output: string;
  exitCode?: number;
  vendor?: ParableVendor;
  phase?: ParableAuthPhase;
  authorizationUrl?: string;
  userCode?: string;
}

export interface SessionPhase {
  lastTierUsed?: TaskTier;
  hasPlanContext: boolean;
  hasBuildContext: boolean;
  recentTiers: TaskTier[];
}

export type SessionStatus = 'creating' | 'starting' | 'setup' | 'running' | 'stopping' | 'stopped' | 'error';

// Setup progress event for worktree initialization
export interface SetupProgressEvent {
  sessionId: string;
  status: 'running' | 'completed' | 'error';
  message?: string;
  output?: string;
  error?: string;
}

export interface PortAllocation {
  web: number;
  api: number;
  debug: number;
}

export interface GitHubUser {
  id: number;
  login: string;
  name: string;
  email: string;
  avatarUrl: string;
}

export interface GitHubRepo {
  id: number;
  name: string;
  fullName: string;
  description: string;
  private: boolean;
  cloneUrl: string;
  sshUrl: string;
  defaultBranch: string;
  updatedAt: string;
}

export interface Commit {
  hash: string;
  message: string;
  author: string;
  authorEmail: string;
  date: Date;
  parents: string[];
}

export interface Branch {
  name: string;
  current: boolean;
  remote?: string;
  commit: string;
}

export interface GitReview {
  repo: string;
  branch: string;
  commit: string;
}

export type OwnerGitAction =
  | { kind: 'access' | 'review' | 'pull' }
  | { kind: 'check'; review?: GitReview }
  | { kind: 'push'; review: GitReview; confirmDefault?: boolean };

export type OwnerGitResult =
  | { kind: 'access'; enabled: boolean; pending?: GitReview }
  | { kind: 'review'; review: GitReview }
  | { kind: 'done'; message: string }
  | { kind: 'error'; code: string; message: string; pending?: GitReview };

export interface GitIdentity {
  name: string;
  email: string;
}

export interface GitStatus {
  current: string | null;
  tracking: string | null;
  files: FileChange[];
  ahead: number;
  behind: number;
}

export interface FileChange {
  staged?: boolean;
  unstaged?: boolean;
  untracked?: boolean;
  originalPath?: string;
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  status: 'pending' | 'running' | 'completed' | 'error';
  result?: unknown;
  error?: string;
  startedAt?: Date;
  completedAt?: Date;
  agentId?: string; // null/undefined = lead agent, string = teammate (parent_tool_use_id from SDK)
}

// Agent colour palette for teammate identification
export const AGENT_COLORS = [
  '#3B82F6', // blue
  '#8B5CF6', // violet
  '#EC4899', // pink
  '#F59E0B', // amber
  '#10B981', // emerald
  '#06B6D4', // cyan
  '#F97316', // orange
  '#6366F1', // indigo
] as const;

export interface AgentInfo {
  id: string;        // parent_tool_use_id from SDK
  name?: string;     // Agent name if available (e.g., "bond", "explore")
  color: string;     // Assigned colour from AGENT_COLORS palette
}

// Content block for interleaved rendering of text and tool calls
export interface ContentBlock {
  type: 'text' | 'tool_use';
  text?: string; // For text blocks
  toolCallId?: string; // For tool_use blocks - reference to toolCalls array
  agentId?: string; // Which agent produced this block (null = lead agent)
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string; // Combined text content (for backwards compat and search)
  contentBlocks?: ContentBlock[]; // Ordered blocks for interleaved rendering
  toolCalls?: ToolCall[];
  attachments?: Attachment[];
  timestamp: Date;
  interrupted?: boolean; // True if message was interrupted before completion
  harness?: Harness; // Which AI harness produced/received this message
  metadata?: {
    workflowCompletedScope?: TaskTier;
    workflowFailures?: Array<{
      harness: Harness;
      model?: string;
      error?: string;
    }>;
    [key: string]: unknown;
  };
}

export interface Attachment {
  type: 'file' | 'image' | 'dom_element';
  name: string;
  content: string;
  screenshot?: string;
  metadata?: Record<string, unknown>;
}

export interface DOMElementContext {
  tagName: string;
  id?: string;
  className?: string;
  selector: string;
  innerHTML: string;
  outerHTML: string;
  textContent?: string;
  attributes: { name: string; value: string }[];
  computedStyles: Record<string, string>;
  boundingRect: DOMRect;
}

// Browser previews can live in the main window or a detached browser window.
// Route captured visual context through main so it reaches the intended chat
// composer regardless of which renderer owns the webview.
export interface BrowserChatInsertPayload {
  sessionId: string;
  content: string;
  screenshot?: string;
  elementContext?: {
    selector: string;
    outerHTML: string;
    tagName: string;
    reactComponent?: string;
  };
  /** An inline inspector annotation (comment pinned to the element). */
  annotation?: {
    comment: string;
    pin?: number;
    /** Shift+Enter: send at once instead of adding to the composer. */
    sendNow?: boolean;
  };
}

export interface ArcBrowserProfile {
  id: string;
  name: string;
  isDefault: boolean;
  cookieCount: number;
}

export interface ArcCookieImportResult {
  profileId: string;
  profileName: string;
  imported: number;
  skipped: number;
  failed: number;
  importedAt: string;
}

/** Outcome of one Arc sync across every Build browser (see shared/utils/arc-sync.ts). */
export interface ArcSyncResult extends ArcCookieImportResult {
  /** How many Build browsers got cookies (chat browser, Q, Calendar). */
  browsers: number;
  /** True when only cookies changed in Arc since the last sync were copied. */
  incremental: boolean;
}

/**
 * The one Arc sync setting for the whole app. Sign-ins from the chosen Arc
 * profile go into every Build browser, not one chat's. Never carries cookie values.
 */
export interface ArcSyncState {
  /** The Arc profile Build follows (set by the first sync). */
  profileId?: string;
  profileName?: string;
  /** Keep following Arc without being asked (on by default once a profile is chosen). */
  auto: boolean;
  syncing: boolean;
  lastSyncAt?: string;
  lastResult?: ArcSyncResult;
  /** Why the last sync failed. An automatic sync stops retrying until a manual one works. */
  lastError?: string;
}

/** 1Password CLI availability, as seen by the main process. Never carries secrets. */
export interface OnePasswordStatus {
  installed: boolean;
  version?: string;
  accountCount: number;
  /** Actionable, user-facing explanation when 1Password can't be used yet. */
  error?: string;
  errorCode?: OnePasswordErrorCode;
}

export type OnePasswordErrorCode =
  | 'not-installed'
  | 'integration-off'
  | 'app-unavailable'
  | 'auth-cancelled'
  | 'timeout'
  | 'unknown';

/** Login item metadata for the picker. Titles/usernames/URLs only: no secrets. */
export interface OnePasswordLoginSummary {
  /** Opaque key: `<accountUuid>:<itemId>`. */
  key: string;
  title: string;
  username?: string;
  vault: string;
  urls: string[];
  /** 0 = unrelated, 1 = same site (eTLD+1), 2 = same host, 3 = same origin. */
  matchScore: number;
}

export interface OnePasswordListResult {
  logins: OnePasswordLoginSummary[];
  /** Accounts that could not be listed (e.g. Touch ID cancelled for one of them). */
  warnings: string[];
}

export interface BrowserFillCredentialsRequest {
  sessionId: string;
  webContentsId: number;
  itemKey: string;
  submit?: boolean;
  /** Only set after the user explicitly confirms filling a login saved for another site. */
  allowSiteMismatch?: boolean;
}

export interface BrowserFillCredentialsResult {
  success: boolean;
  filled: Array<'username' | 'password' | 'one-time-code'>;
  error?: string;
  /** True when the refusal was the anti-phishing site check (UI may offer a confirm). */
  siteMismatch?: boolean;
  itemSites?: string[];
}

export interface ContainerStats {
  cpuPercent: number;
  memoryUsage: number;
  memoryLimit: number;
  networkRx: number;
  networkTx: number;
}

export interface FocusTask {
  id: string;
  title: string;
  order: number;
  status: 'pending' | 'active' | 'done';
  sessionId?: string;
  createdAt: string;
  completedAt?: string;
  subtasks?: FocusSubtask[];
  /** Explicitly allows Pomodoro focus without navigating to a Build session. */
  pomodoroExternal?: boolean;
  remoteVersion?: number;
  responsibility?: 'mine' | 'delegated' | 'shared' | 'unknown';
  dueAt?: string;
  manuallyPinned?: boolean;
  externalIdentifier?: string;
  externalUrl?: string;
  externalStateType?: string;
  externalStateName?: string;
  externalTeamId?: string;
  externalTeamKey?: string;
  externalTeamName?: string;
  externalProjectId?: string;
  externalProjectName?: string;
  externalPriority?: number;
  externalPriorityLabel?: string;
  externalPrioritySortOrder?: number;
  externalSortOrder?: number;
  externalFocusGroup?: 'urgent' | 'cycle' | 'active' | 'triage' | 'backlog' | 'completed';
  /** Context for a nested assigned issue; never an actionable assigned task itself. */
  externalParent?: { id: string; identifier: string; title: string; url: string; priority?: number; createdAt?: string; stateType?: string };
  externalCycleIsActive?: boolean;
  externalLabels?: Array<{ id: string; name: string; color?: string }>;
  externalCycleId?: string;
  externalCycleName?: string;
  externalCycleNumber?: number;
  externalCycleStartsAt?: string;
  externalCycleEndsAt?: string;
}

/** Roma task-tracker connection state (Settings → Connections). */
export interface RomaStatus {
  connected: boolean;
  /** An OAuth sign-in is waiting for the browser. */
  connecting: boolean;
  account?: string;
  lists?: import('../utils/roma-mapping').RomaList[];
  selectedListId?: string | null;
  selectedListName?: string;
  webOrigin?: string;
  error?: string;
  /** Roma offers delete_items (soft delete, recoverable ~30 days). */
  canDelete?: boolean;
}

export interface FocusSubtask {
  id: string;
  title: string;
  done: boolean;
}

export type PomodoroStatus = 'idle' | 'running' | 'paused' | 'completed';

export interface PomodoroState {
  status: PomodoroStatus;
  taskId?: string;
  taskTitle?: string;
  subtaskId?: string;
  subtaskTitle?: string;
  sessionId?: string;
  external: boolean;
  durationSeconds: number;
  remainingSeconds: number;
  startedAt?: number;
  endsAt?: number;
  completedAt?: number;
}

export interface PomodoroStartRequest {
  taskId: string;
  taskTitle: string;
  subtaskId: string;
  subtaskTitle: string;
  sessionId?: string;
  external?: boolean;
  durationMinutes?: number;
}

export interface PomodoroUIRequest {
  action: 'start-first' | 'open-active';
  taskId?: string;
  sessionId?: string;
}

// A starred sidebar project (a folder on a machine). `key` is
// projectKeyString({machineId, folderPath, projectName}) from renderer/utils/project-grouping.
export interface StarredProject {
  key: string;
  machineId: string;
  folderPath?: string;
  projectName: string;
  starredAt: string;
}

export interface GoogleCalendarEvent {
  id: string;
  calendarId: string;
  calendarName: string;
  title: string;
  start: string;
  end: string;
  colorId?: string;
  calendarColor?: string;
  isRed: boolean;
  taskId?: string;
  taskIdentifier?: string;
  sessionId?: string;
  htmlLink?: string;
}

export interface LegacyCalendarPomodoroState {
  active: boolean;
  awaitingPlan?: boolean;
  eventId?: string;
  taskId?: string;
  taskIdentifier?: string;
  sessionId?: string;
  title?: string;
  startedAt?: string;
  endsAt?: string;
  requiredChunks?: number;
  chunks?: string[];
  currentChunk?: number;
}

export interface AppSettings {
  theme: 'dark' | 'light' | 'system';
  /** Accent colour id (see renderer/utils/accent.ts); default 'blue'. */
  accentColor?: string;
  fontSize: number;
  fontFamily: string;
  anthropicApiKey?: string;
  githubToken?: string;
  defaultSetupScript: string;
  autoStartContainer: boolean;
  // HTTP(S) links matching these glob patterns open in Build's browser panel.
  // Other HTTP(S) links open in the system browser.
  inAppBrowserUrlPatterns?: string[];
  // Chrome extensions (1Password, Web Store installs) in Build's browser.
  // Undefined means enabled. Takes effect after an app restart.
  browserExtensionsEnabled?: boolean;
  // QMD semantic search settings
  qmdEnabled: boolean; // Global toggle for QMD semantic search
  // Ultra Plan mode - automatic task decomposition after plan approval
  ultraPlanMode: boolean; // Global toggle for Ultra Plan mode
  // GStack integration
  gstackEnabled: boolean; // Enable gstack skills and routing
  // Foundry settings (Azure-hosted Claude)
  foundryEnabled?: boolean;
  foundryBaseUrl?: string;
  foundryApiKey?: string;
  foundryDefaultSonnetModel?: string;
  foundryDefaultHaikuModel?: string;
  foundryDefaultOpusModel?: string;
  onboardingSkipped?: boolean;
  // Sidebar: starred (pinned) projects, keyed by {machineId, folderPath}
  starredProjects?: StarredProject[];
  // Cursor SDK (local sessions only)
  cursorApiKey?: string;
  // DeepSeek via OpenCode agent
  deepseekApiKey?: string;
  // Google Gemini CLI
  geminiApiKey?: string;
  // Z.AI GLM coding models via Claude Code / Codex-compatible endpoints
  zaiApiKey?: string;
  // Custom models via API proxy (e.g. Kimi K2.6 via Anthropic-compatible endpoint)
  customModels?: CustomModelConfig[];
  focusTasks?: FocusTask[];
  focusModeEnabled?: boolean;
  focusModeActiveTaskId?: string;
  // Where the sidebar to-do list lives: Build's own local list (default) or Roma.
  taskProvider?: 'local' | 'roma';
  // Build-only fields (order, session link, subtasks, pomodoro) for Roma-backed to-dos, keyed by 'roma:<itemId>'.
  romaTaskOverlay?: import('../utils/roma-mapping').RomaTaskOverlay;
  // Last Roma fetch, so the list renders offline / on cold start before the network answers.
  romaTaskCache?: import('../utils/roma-mapping').RomaTask[];
  // Linear-backed shared task list. OAuth is the production path; a personal
  // API key is supported for this single-user development slice.
  linearTasksEnabled?: boolean;
  linearApiKey?: string;
  linearTaskCache?: FocusTask[];
  linearTeam?: string;
  googleCalendarEnabled?: boolean;
  googleCalendarClientId?: string;
  googleCalendarClientSecret?: string;
  showClearContextOnPlanAccept?: boolean;
  autoRouterConfig?: AutoRouterConfig;
  parableConfig?: ParableConfig;
  // Product analytics / routing fine-tuning
  posthogApiKey?: string;
  posthogHost?: string;
}

export interface CustomModelConfig {
  id: string;          // Unique ID for the model picker (e.g. "kimi-k26")
  name: string;        // Display name (e.g. "Kimi K2.6")
  modelId: string;     // Model ID sent to the API (e.g. "kimi-k2.6-0528")
  baseUrl: string;     // API base URL (e.g. "https://api.moonshot.ai/anthropic")
  apiKey: string;      // API key for this endpoint
  description?: string;
}

// Permission request from Agent SDK
export interface PermissionRequest {
  sessionId: string;
  requestId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  message?: string;
}

// Permission response to Agent SDK
export interface PermissionResponse {
  requestId: string;
  approved: boolean;
  modifiedInput?: Record<string, unknown>;
  alwaysApprove?: boolean; // If true, save permission pattern to project settings
}

// Question types for AskUserQuestion tool
export interface QuestionOption {
  label: string;
  description: string;
}

export interface Question {
  question: string;
  header: string;
  options: QuestionOption[];
  multiSelect: boolean;
}

export interface QuestionRequest {
  sessionId: string;
  requestId: string;
  questions: Question[];
}

export interface QuestionResponse {
  requestId: string;
  answers: Record<string, string>;
}

// Extension types (commands, skills, agents)
export interface Command {
  name: string;
  path: string;
  content: string;
  description?: string;
  scope: 'user' | 'project';
}

export interface Skill {
  name: string;
  path: string;
  content: string;
  description?: string;
  scope: 'user' | 'project';
}

export interface AgentDefinition {
  name: string;
  description: string;
  systemPrompt: string;
  disallowedTools?: string[];
  model?: string;
  scope: 'user' | 'project';
}

// Browser snapshot types
export interface BrowserSnapshot {
  url: string;
  screenshot: string;
  html: string;
  timestamp: Date;
}

// Smart Compact types - context compaction with optional handoff
export interface CompactionStatus {
  sessionId: string;
  isCompacting: boolean;
  smartCompact?: {
    enabled: boolean;
    originalModel: string;
    compactingModel: string;
    reason: string; // e.g., "Model does not support extended context"
  };
  preTokens?: number;
  trigger?: 'manual' | 'auto';
}

export interface CompactionComplete {
  sessionId: string;
  preTokens: number;
  postTokens?: number;
  smartCompact?: {
    modelSwitched: boolean;
    restoredModel: string;
  };
}

// Plan approval types - for ExitPlanMode tool
export interface PlanApprovalRequest {
  sessionId: string;
  requestId: string;
  planContent: string;
  planFilePath?: string;
  allowedPrompts?: Array<{ tool: string; prompt: string }>;
}

export interface PlanApprovalResponse {
  requestId: string;
  approved: boolean;
  sessionId?: string;
  planContent?: string;
  planFilePath?: string;
  feedback?: string; // Optional feedback message when rejecting
}

// MCP Server types for display and management
export interface MCPServerTool {
  name: string;
  description: string;
}

export interface MCPServerInfo {
  id: string;
  name: string;
  description: string;
  version: string;
  status: 'active' | 'inactive' | 'error';
  type: 'sdk' | 'stdio' | 'http' | 'sse';
  tools: MCPServerTool[];
  errorMessage?: string;
  projectEnabled?: boolean;
}

// Marketplace types for browsing and installing MCP servers (from MCP Registry)
export interface MCPRegistryAuthField {
  key: string;
  label: string;
  secret: boolean;
}

export interface MCPRegistryPackage {
  registry_name: string; // 'npm' or 'docker'
  name: string;
  version?: string;
  runtime?: string;
  transport?: Array<{ type: string }>;
  environment_variables?: Array<{
    name: string;
    description?: string;
    required?: boolean;
    isSecret?: boolean;
  }>;
}

export interface MCPRegistryRemote {
  transport_type: string; // 'streamable-http', 'sse', etc.
  url: string;
  headers?: Array<{
    name: string;
    required?: boolean;
    isSecret?: boolean;
  }>;
}

export interface MarketplaceMCPServer {
  // Core identifiers
  id: string; // e.g., "ai.exa/exa"
  name: string; // Display name (from title or derived from id)
  description: string;
  version: string;

  // Source info
  repositoryUrl?: string;
  websiteUrl?: string;
  license?: string;

  // Installation methods
  packages?: MCPRegistryPackage[];
  remotes?: MCPRegistryRemote[];

  // Auth configuration (extracted from packages/remotes)
  authFields: MCPRegistryAuthField[];
  requiresAuth: boolean;

  // Display metadata
  icon?: string;
  keywords?: string[];
  isLatest?: boolean;
  publishedAt?: string;
}

// Plugin marketplace types
export interface PopularMarketplace {
  name: string;
  repo: string;
  description: string;
  official: boolean;
}

export interface PluginMarketplace {
  name: string;
  source: {
    source: 'github' | 'git' | 'local';
    repo?: string; // For github source
    url?: string; // For git source
    path?: string; // For local source
  };
  installLocation: string;
  lastUpdated?: string;
}

export interface InstalledPlugin {
  id: string; // e.g., "code-review@claude-plugins-official"
  name: string;
  version: string;
  scope: 'user' | 'project';
  enabled: boolean;
  marketplace: string;
}

export interface MarketplacePlugin {
  id: string; // Plugin name (e.g., "code-review")
  name: string; // Display name
  description: string;
  marketplace: string; // Marketplace name (e.g., "claude-plugins-official")
  marketplaceRepo?: string; // GitHub repo (e.g., "anthropics/claude-plugins-official")

  // Content types
  hasCommands?: boolean;
  hasSkills?: boolean;
  hasAgents?: boolean;
  hasHooks?: boolean;
  hasMcpServers?: boolean;

  // Status
  installed?: boolean;
  enabled?: boolean;
  installedVersion?: string;
}

// Download session config (reverse teleport: SSH -> local)
export interface DownloadSessionConfig {
  localRepoPath: string;      // Path to local git repo
  sessionName: string;         // Name for new local session
  branch?: string;             // Optional: specific branch to checkout
}

// Export audio types
export * from './audio';
export * from './agentrun';
export * from './realtime-voice';
