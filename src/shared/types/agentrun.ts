/**
 * AgentRun servers (contract `agentrun.v2/0`): self-hosted AgentRun servers Build
 * signs in to over HTTP, and the sessions whose runs execute there.
 */

export interface AgentRunHarnessInfo {
  id: string;
  label: string;
  available: boolean;
  reason?: string;
  steer: boolean;
  defaultModel?: string;
  models: string[];
}

export interface AgentRunBoxInfo {
  id: string;
  available: boolean;
  reason?: string;
}

/** What `GET /v2/capabilities` says, trimmed to what Build shows. */
export interface AgentRunCapabilitiesSummary {
  contract: string;
  timelineSse?: boolean;
  /** Follow-up uploads available to a console key or owner session. */
  messageFiles?: boolean;
  operatorSystem?: boolean;
  ownerGit?: boolean;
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
  capabilities?: AgentRunCapabilitiesSummary;
  /** Whether the server has an owner password (accounts on). */
  passwordSet?: boolean;
  addedAt: string;
  checkedAt?: string;
  lastError?: string;
}

/** Stored on a Session whose turns run on an AgentRun server. */
export interface AgentRunSessionConfig {
  baseBranch?: string;
  historyDepth?: number;
  serverId: string;
  serverUrl: string;
  agentId: string;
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
  baseBranch?: string;
  historyDepth?: number;
  serverId: string;
  name: string;
  harness: string;
  model?: string;
  instructions?: string;
  repo?: string;
  /** Box id to run in (sandbox place), `runner` for no box; absent takes the server's default place. */
  box?: string;
}

export interface AgentRunSnapshot {
  sessionId: string;
  messages: import('./index').ChatMessage[];
  running: boolean;
  canSteer?: boolean;
  messageFiles?: boolean;
  runId?: string;
  effort?: string;
  notice?: string;
  error?: string;
  failedText?: string;
  permission?: import('./index').PermissionRequest;
}

/** Safe to send to the renderer. Only an explicit user action can request wake. */
export interface SandboxState {
  kind: 'ready' | 'starting' | 'asleep' | 'gone' | 'refused';
  reason?: string;
  canWake?: boolean;
  processesEnded?: boolean;
}
