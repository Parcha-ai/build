/**
 * AgentRun servers (contract `agentrun.v2/0`): self-hosted AgentRun servers Build
 * signs in to over HTTP, and the sessions whose runs execute there.
 */

export type AgentRunClientTool = 'preview_snapshot' | 'captain_status';

export interface AgentRunPayer {
  model: string;
  box: string;
  kind: 'api' | 'plan';
  /** Server-supplied display name only, never a credential. */
  account: string;
}

export interface AgentRunHarnessInfo {
  id: string;
  label: string;
  available: boolean;
  reason?: string;
  steer: boolean;
  defaultModel?: string;
  models: string[];
  readyModels?: string[];
  resume?: string;
  toolGate?: string;
  effortLevels?: string[];
  modelEffortLevels?: Record<string, string[]>;
  /** Optional explicit per-route evidence. Absent evidence requires explicit confirmation. */
  payers?: AgentRunPayer[];
}

export interface AgentRunBoxInfo {
  id: string;
  available: boolean;
  reason?: string;
}

/** What `GET /v2/capabilities` says, trimmed to what Build shows. */
export interface AgentRunCapabilitiesSummary {
  contract: string;
  clientToolHarnesses?: string[];
  ownerModel?: boolean;
  ownerModelDirect?: boolean;
  timelineSse?: boolean;
  /** Follow-up uploads available to a console key or owner session. */
  messageFiles?: boolean;
  operatorSystem?: boolean;
  /** Replay window for POST /runs/{id}/messages. */
  idempotencyTtlSeconds?: number;
  backend: 'local' | 'hosted' | string;
  serverName?: string;
  serverVersion?: string;
  harnesses: AgentRunHarnessInfo[];
  boxes: AgentRunBoxInfo[];
  defaultPlace?: string;
  defaultModel?: string;
  modelsReady?: boolean;
  defaultBox?: string;
}

export type AgentRunAuthKind = 'session' | 'apiKey';

export interface AgentRunServer {
  id: string;
  /** Origin the server is reached at, no trailing slash and no `/v2`. */
  url: string;
  label: string;
  authKind?: AgentRunAuthKind;
  /** True while Build holds a credential the server last accepted. */
  signedIn: boolean;
  /** The last live probe. Older server records have no probe state. */
  connectionState?: 'connected' | 'signed-out' | 'unreachable' | 'refused';
  capabilities?: AgentRunCapabilitiesSummary;
  /** Whether the server has an owner password (accounts on). */
  passwordSet?: boolean;
  addedAt: string;
  checkedAt?: string;
  lastError?: string;
}

/** Stored on a Session whose turns run on an AgentRun server. */
export interface AgentRunSessionConfig {
  clientTools?: AgentRunClientTool[];
  serverId: string;
  serverUrl: string;
  agentId: string;
  /** The route confirmed at creation. Legacy chats may have no evidence. */
  payer?: string;
  box?: string;
  harness: string;
  model?: string;
  /** The run that holds this chat's conversation; set by the first turn. */
  runId?: string;
  effort?: string;
  /** Legacy cursor. A RunSession only trusts a cursor stored with its rows. */
  cursor?: number;
  repo?: string;
}

export interface AgentRunCreateSessionInput {
  clientTools?: AgentRunClientTool[];
  serverId: string;
  name: string;
  harness: string;
  model?: string;
  /** The payer shown in the confirmation UI. Main independently checks it again. */
  payer?: string;
  /** True only when the user accepts the unreported billing warning in New Chat. */
  confirmUnknownPayer?: boolean;
  instructions?: string;
  repo?: string;
  /** Box id to run in (sandbox place), `runner` for no box; required on new chats. */
  box?: string;
}

export interface AgentRunSnapshot {
  sessionId: string;
  messages: import('./index').ChatMessage[];
  running: boolean;
  modelOptions?: AgentRunModelOptions;
  heldModelSend?: boolean;
  canSteer?: boolean;
  messageFiles?: boolean;
  runId?: string;
  effort?: string;
  notice?: string;
  error?: string;
  failedText?: string;
  permission?: import('./index').PermissionRequest;
}

export const AGENTRUN_RUN_STATUSES = [
  'queued', 'working', 'paused', 'input_required', 'completed', 'failed', 'cancelled',
] as const;

export interface AgentRunHistoryQuery {
  status?: string;
  cursor?: string;
}

/** Only picker metadata crosses IPC. Run input, output and agent definitions stay in main. */
export interface AgentRunHistoryItem {
  runId: string;
  title: string;
  agentId: string;
  agentName?: string;
  harness?: string;
  status: string;
  lastActivity?: string;
  unavailableReason?: string;
}

export interface AgentRunHistoryPage {
  runs: AgentRunHistoryItem[];
  nextCursor: string | null;
}

/** A draft selection is local to a composer until an explicit message is sent. */
export interface AgentRunModelChoice {
  model: string;
  effort?: string;
  revision: string;
  completedTurn?: string;
  payer?: string;
  confirmed?: boolean;
}

export interface AgentRunModelOptions {
  direct: boolean;
  directReason?: string;
  effortOnly: boolean;
  reason?: string;
  currentModel?: string;
  currentEffort?: string;
  currentPayer?: string;
  revision: string;
  completed: boolean;
  completedTurn?: string;
  models: Array<{ id: string; efforts: string[]; payer?: string; reason?: string }>;
}
