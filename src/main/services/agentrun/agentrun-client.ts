/**
 * Minimal HTTP client for an AgentRun server (contract `agentrun.v2/0`).
 *
 * Two credentials:
 * - `session`: the owner's sign-in cookie from `POST /v2/auth/sign-in`. The server
 *   treats cookie writes as page writes, so every non-GET carries `Origin` set to
 *   the server's own origin and a JSON body (or file bytes on the upload route).
 *   This is the only credential that may answer approvals.
 * - `bearer`: an `ar_key_…` API key, for everything but approvals and live views.
 */
import { createHash } from 'node:crypto';
import { readHarness } from './agentrun-harness';
import { isAgentRunToolOrigin } from '../../../shared/utils/agentrun-chat';
import type { AgentRunCapabilitiesSummary } from '../../../shared/types/agentrun';

export type AgentRunCredential = { kind: 'session'; cookie: string } | { kind: 'bearer'; token: string };

export class AgentRunApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterMs?: number,
    readonly retryable?: boolean,
    readonly reason?: string,
  ) {
    super(message);
    this.name = 'AgentRunApiError';
  }
}

/** A broken response to a write leaves its outcome unknown. Keep the original key. */
export class AgentRunProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentRunProtocolError';
  }
}

function parseReply<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new AgentRunProtocolError('AgentRun returned invalid JSON.');
  }
}

export interface AgentRunRunPending {
  kind: 'question' | 'approval' | 'budget' | 'browser' | 'computer' | 'stopped' | string;
  id?: string;
  tool?: string;
  call_id?: string;
  args_preview?: string;
  summary?: string;
  question?: string;
  cap_usd?: number;
  spent_usd?: number;
  suggested_cap_usd?: number;
  said?: string;
  instruction?: string;
}

export type AgentRunSelector = { expect_mode: 'follow_up'; follow_up_after: string } & (
  | { model: string; effort?: string; revision?: never }
  | { revision: string; effort: string; model?: never }
);

export interface AgentRunRun {
  completed_turn?: string;
  place?: { mode: string; box?: string };
  model_payer?: { now?: string };
  kind?: string;
  revision?: string;
  created_at?: string;
  updated_at?: string;
  ended_at?: string | null;
  last_progress_at?: string | null;
  archived_at?: string | null;
  imported_from?: unknown;
  native?: unknown;
  sdk?: unknown;
  cli_learning?: unknown;
  pane?: string;
  egress?: string;
  effort?: string;
  run_id: string;
  agent_id: string;
  status: string;
  state: string;
  title?: string;
  error?: { code?: string; message?: string } | null;
  result?: { text?: string; output?: unknown } | null;
  cost?: { usd?: number | null; basis?: string };
  pending?: AgentRunRunPending | null;
  /** GET /runs/{id} only. The runner can refuse a message after HTTP acceptance. */
  refused_messages?: Array<{ message_id: string; reason: string; refused_at: string }>;
  console_url?: string;
}

export interface AgentRunTimelineRow {
  id: string;
  kind: string;
  seq: number;
  timestamp?: string;
  created_at?: string;
  interrupted?: boolean;
  refused?: boolean;
  summary?: string | null;
  text?: string | null;
  tool_name?: string | null;
  tool_use_id?: string | null;
  tool_status?: 'success' | 'failed' | null;
  tool_input_preview?: string | null;
  tool_result_preview?: string | null;
  tool_input?: Record<string, unknown>;
  tool_result_text?: string | null;
  parent_tool_use_id?: string;
  usage?: { usd?: number | null; so_far_usd?: number | null };
}

export interface AgentRunMessageResult {
  run_id: string;
  message_id: string;
  mode: 'steer' | 'answer' | 'follow_up';
  status: string;
  state: string;
  poll_after_ms: number;
}

export interface AgentRunList {
  runs: Array<AgentRunRun & {
    agent_name?: string;
    title: string;
    created_at: string;
    ended_at: string | null;
    archived_at: string | null;
  }>;
  next_cursor: string | null;
}

export interface AgentRunTimelinePage {
  run_id: string;
  status: string;
  state: string;
  reset: boolean;
  rows: AgentRunTimelineRow[];
  drop: string[];
  next_after: number;
  unchanged: boolean;
  has_more: boolean;
  final: boolean;
  cost?: { usd?: number | null; basis?: string };
  poll_after_ms?: number;
}

export function normalizeServerUrl(input: string): string {
  let raw = input.trim();
  if (!raw) throw new Error('Enter the server address');
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
  const url = new URL(raw);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('The address must be http or https');
  // People paste the console or the API root; the client adds /v2 itself.
  const path = url.pathname.replace(/\/+$/, '').replace(/\/v2$/, '');
  return `${url.protocol}//${url.host}${path}`;
}

export function clientToolHarnesses(raw: Record<string, unknown>): string[] | undefined {
  const tools = (raw.features as { client_tools?: { version?: number; harnesses?: unknown } })?.client_tools;
  if (tools?.version === 1 && Array.isArray(tools.harnesses) && tools.harnesses.every(h => typeof h === 'string')) {
    return tools.harnesses;
  }
}

function summarizeCapabilities(raw: Record<string, unknown>): AgentRunCapabilitiesSummary {
  const features = raw.features as {
    timeline?: { sse?: boolean };
    messages?: { owner_model?: boolean; owner_model_direct?: boolean; durable_after_message?: boolean; files?: boolean };
    message_check?: boolean;
    operator_system?: boolean;
  } | undefined;
  const limits = raw.limits as { idempotency_ttl_s?: number } | undefined;
  const server = (raw.server || {}) as Record<string, unknown>;
  const places = (raw.places || {}) as Record<string, unknown>;
  const models = (raw.models || {}) as Record<string, unknown>;
  const harnesses = Array.isArray(raw.harnesses) ? raw.harnesses as Array<Record<string, unknown>> : [];
  const boxes = Array.isArray(places.boxes) ? places.boxes as Array<Record<string, unknown>> : [];
  const defaultPlace = (places.default_place || {}) as Record<string, unknown>;
  return {
    contract: String(raw.contract || ''),
    clientToolHarnesses: clientToolHarnesses(raw),
    ownerModel: features?.messages?.owner_model === true,
    ownerModelDirect: features?.messages?.owner_model_direct === true,
    timelineSse: features?.timeline?.sse === true,
    messageFiles: features?.messages?.files === true && features.message_check !== true,
    operatorSystem: features?.operator_system === true,
    idempotencyTtlSeconds: features?.messages?.durable_after_message ? 7 * 86_400 : limits?.idempotency_ttl_s,
    backend: String(raw.backend || 'local'),
    serverName: typeof server.name === 'string' ? server.name : undefined,
    serverVersion: typeof server.version === 'string' ? server.version : undefined,
    harnesses: harnesses.map(readHarness),
    boxes: boxes.map((b) => ({
      id: String(b.id),
      available: b.available === true,
      reason: typeof b.reason === 'string' ? b.reason : undefined,
    })),
    defaultPlace: typeof defaultPlace.mode === 'string' ? defaultPlace.mode : undefined,
    defaultModel: typeof models.default === 'string' ? models.default : undefined,
    modelsReady: typeof models.ready === 'boolean' ? models.ready : undefined,
  };
}

/** The session cookie a sign-in answer sets, as `name=value`. */
export function sessionCookieFrom(setCookie: string[]): string | null {
  for (const header of setCookie) {
    const pair = header.split(';')[0]?.trim();
    if (pair && /^(__Host-agentrun-session|agentrun-[\w-]*session)=/.test(pair) && pair.split('=')[1]) return pair;
  }
  return null;
}

async function checkResponse(response: Response): Promise<void> {
  if (response.ok) return;
  const body = await response.json().catch(() => undefined) as { error?: { code?: string; message?: string; retry_after_ms?: number; retryable?: boolean; details?: { reason?: string } } } | undefined;
  const error = body?.error;
  const retry = response.headers.get('retry-after');
  throw new AgentRunApiError(
    response.status,
    error?.code || `http_${response.status}`,
    error?.message || `AgentRun answered ${response.status}`,
    error?.retry_after_ms ?? (retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : undefined),
    typeof error?.retryable === 'boolean' ? error.retryable : undefined,
    typeof error?.details?.reason === 'string' ? error.details.reason : undefined,
  );
}

/** An incomplete page must never advance the caller's saved cursor. */
function checkPage(runId: string, page: AgentRunTimelinePage): AgentRunTimelinePage {
  if (page?.run_id !== runId || !Number.isSafeInteger(page.next_after) || page.next_after < 0
    || !Array.isArray(page.rows) || !page.rows.every(row => typeof row?.id === 'string' && row.id && typeof row.kind === 'string' && Number.isSafeInteger(row.seq))
    || !Array.isArray(page.drop) || !page.drop.every(id => typeof id === 'string')
    || typeof page.reset !== 'boolean' || typeof page.has_more !== 'boolean' || typeof page.final !== 'boolean'
    || typeof page.status !== 'string' || typeof page.state !== 'string') {
    throw new AgentRunProtocolError('AgentRun returned an invalid timeline page.');
  }
  return page;
}

export class AgentRunClient {
  constructor(readonly baseUrl: string, private credential?: AgentRunCredential) {}

  get ownerSession(): boolean { return this.credential?.kind === 'session' && !!this.credential.cookie; }

  /** Stable across a restart, never expose the owner cookie to the journal. */
  get toolOwner(): string | undefined {
    if (this.credential?.kind === 'session' && this.credential.cookie && isAgentRunToolOrigin(this.baseUrl)) {
      return createHash('sha256').update(this.credential.cookie).digest('hex');
    }
  }

  private origin(): string {
    return new URL(this.baseUrl).origin;
  }

  private headers(method: string, extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { accept: 'application/json', ...extra };
    if (this.credential?.kind === 'bearer') headers.authorization = `Bearer ${this.credential.token}`;
    if (this.credential?.kind === 'session') {
      headers.cookie = this.credential.cookie;
      if (method !== 'GET' && method !== 'HEAD') headers.origin = this.origin();
    }
    return headers;
  }

  async request<T>(method: string, path: string, body?: unknown, options?: { installation?: string; signal?: AbortSignal; timeoutMs?: number; idempotencyKey?: string; query?: Record<string, string | number | undefined> }): Promise<T> {
    const url = new URL(`${this.baseUrl}/v2${path}`);
    for (const [key, value] of Object.entries(options?.query || {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const extra: Record<string, string> = {};
    if (body !== undefined) extra['content-type'] = body instanceof Uint8Array ? 'application/octet-stream' : 'application/json';
    if (options?.installation) extra['AgentRun-Installation'] = options.installation;
    if (options?.idempotencyKey) extra['idempotency-key'] = options.idempotencyKey;
    const timeout = AbortSignal.timeout(options?.timeoutMs ?? 30_000);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const response = await fetch(url, {
      method,
      headers: this.headers(method, extra),
      body: body instanceof Uint8Array ? new Uint8Array(body) : JSON.stringify(body),
      signal,
      redirect: 'manual',
    });
    await checkResponse(response);
    if (response.status === 204) return undefined as T;
    return parseReply<T>(await response.text());
  }

  async capabilities(signal?: AbortSignal): Promise<AgentRunCapabilitiesSummary> {
    const raw = await this.request<Record<string, unknown>>('GET', '/capabilities', undefined, { timeoutMs: 15_000, signal });
    if (raw?.contract !== 'agentrun.v2/0') throw new Error(`Not an AgentRun server (contract ${String(raw?.contract || 'missing')})`);
    return summarizeCapabilities(raw);
  }

  authSession(): Promise<{ accounts: boolean; password_set: boolean; signed_in: boolean }> {
    return this.request('GET', '/auth/session', undefined, { timeoutMs: 15_000 });
  }

  /** Sign in as the owner; returns the session cookie. The password is never kept. */
  async signIn(password: string): Promise<string> {
    const response = await fetch(`${this.baseUrl}/v2/auth/sign-in`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', origin: this.origin() },
      body: JSON.stringify({ password }),
      signal: AbortSignal.timeout(20_000),
      redirect: 'manual',
    });
    if (!response.ok) {
      const json = await response.json().catch(() => undefined) as { error?: { code?: string; message?: string; retry_after_ms?: number } } | undefined;
      throw new AgentRunApiError(response.status, json?.error?.code || `http_${response.status}`, json?.error?.message || `Sign-in failed (${response.status})`, json?.error?.retry_after_ms);
    }
    const cookie = sessionCookieFrom(response.headers.getSetCookie());
    if (!cookie) throw new Error('The server signed in but sent no session cookie');
    this.credential = { kind: 'session', cookie };
    return cookie;
  }

  async signOut(): Promise<void> {
    await this.request('POST', '/auth/sign-out', {}).catch(() => undefined);
  }

  createAgent(definition: Record<string, unknown>, note?: string): Promise<{ agent_id?: string; id?: string }> {
    return this.request('POST', '/agents', { definition, ...(note ? { note } : {}) });
  }

  /** The caller owns each key and must persist it before the first attempt. */
  async createRun(agentId: string, body: Record<string, unknown>, idempotencyKey: string, signal?: AbortSignal): Promise<AgentRunRun> {
    const run = await this.request<AgentRunRun>('POST', `/agents/${encodeURIComponent(agentId)}/runs`, body, { idempotencyKey, signal });
    if (typeof run?.run_id !== 'string' || !run.run_id) throw new AgentRunProtocolError('AgentRun returned no run ID.');
    return run;
  }

  async uploadFile(path: string, bytes: Uint8Array, contentType: string | undefined, idempotencyKey: string, signal?: AbortSignal): Promise<string> {
    // The served API takes raw bytes in one request when the path is supplied.
    const result = await this.request<{ file: { file_id: string; status: string } }>('POST', '/files', bytes, {
      signal, idempotencyKey, query: { path, content_type: contentType },
    });
    if (typeof result?.file?.file_id !== 'string' || !result.file.file_id || result.file.status !== 'ready') {
      throw new AgentRunProtocolError('AgentRun did not confirm the file upload.');
    }
    return result.file.file_id;
  }

  listRuns(query: { agent?: string; status?: string; label?: string; cursor?: string; limit?: number } = {}, signal?: AbortSignal): Promise<AgentRunList> {
    return this.request('GET', '/runs', undefined, { query, signal });
  }

  agentRevisions(agentId: string, cursor?: string, signal?: AbortSignal): Promise<{
    revisions: Array<{ revision: string; definition: { name?: string; harness?: string; model?: string } }>;
    next_cursor: string | null;
  }> {
    return this.request('GET', `/agents/${encodeURIComponent(agentId)}/revisions`, undefined, {
      query: { limit: 100, cursor }, signal,
    });
  }

  getRun(runId: string, signal?: AbortSignal): Promise<AgentRunRun> {
    return this.request('GET', `/runs/${encodeURIComponent(runId)}`, undefined, { signal });
  }

  async sendMessage(runId: string, content: string, idempotencyKey: string, signal?: AbortSignal, fileIds?: string[], selector?: AgentRunSelector): Promise<AgentRunMessageResult> {
    const body = { content, ...selector, ...(fileIds?.length ? { file_ids: fileIds } : {}) };
    const reply = await this.request<AgentRunMessageResult>('POST', `/runs/${encodeURIComponent(runId)}/messages`, body, { idempotencyKey, signal });
    if (reply?.run_id !== runId || typeof reply.message_id !== 'string' || !reply.message_id || !['steer', 'answer', 'follow_up'].includes(reply.mode)) {
      throw new AgentRunProtocolError('AgentRun did not confirm the message.');
    }
    return reply;
  }

  stop(runId: string, signal?: AbortSignal, idempotencyKey?: string, lastMessageId?: string): Promise<unknown> {
    return this.request('POST', `/runs/${encodeURIComponent(runId)}/stop`, {}, { signal, idempotencyKey, query: { last_message_id: lastMessageId } });
  }

  answerApproval(runId: string, approvalId: string, decision: 'allow' | 'deny', note?: string, signal?: AbortSignal): Promise<unknown> {
    return this.request('POST', `/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(approvalId)}`, { decision, ...(note ? { note } : {}) }, { signal });
  }

  async timeline(runId: string, after: number | undefined, waitMs: number, signal?: AbortSignal): Promise<AgentRunTimelinePage> {
    return checkPage(runId, await this.request('GET', `/runs/${encodeURIComponent(runId)}/timeline`, undefined, {
      signal,
      timeoutMs: waitMs + 20_000,
      query: { after, wait_ms: waitMs, calls: 'whole' },
    }));
  }

  /** Read one connection. Only the RunSession knows which cursor was saved before a disconnect. */
  async *timelineSse(runId: string, after: number | undefined, signal?: AbortSignal): AsyncGenerator<AgentRunTimelinePage> {
    const headers = this.headers('GET', { accept: 'text/event-stream' });
    if (after !== undefined) headers['last-event-id'] = String(after);
    const connection = new AbortController();
    // The server sends a comment every 15s. A silent socket after sleep needs a fresh connection.
    const watchdog = setTimeout(() => connection.abort(), 45_000);
    try {
      const response = await fetch(`${this.baseUrl}/v2/runs/${encodeURIComponent(runId)}/timeline?calls=whole`, {
        headers, redirect: 'manual', signal: signal ? AbortSignal.any([signal, connection.signal]) : connection.signal,
      });
      await checkResponse(response);
      if (!response.body || !/^text\/event-stream\b/i.test(response.headers.get('content-type') ?? '')) {
        throw new AgentRunProtocolError('AgentRun did not return an event stream.');
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let partial = '';
      let event = '';
      let data: string[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return; // Ignore any partial frame. Resume from the last persisted page.
        watchdog.refresh();
        // A calls=whole frame can span many chunks. Scan only newly decoded text.
        let lines: string[];
        try {
          lines = decoder.decode(value, { stream: true }).split('\n');
        } catch {
          throw new AgentRunProtocolError('AgentRun returned invalid UTF-8 in the event stream.');
        }
        lines[0] = partial + lines[0];
        partial = lines.pop() ?? '';
        for (const raw of lines) {
          signal?.throwIfAborted();
          const line = raw.replace(/\r$/, '');
          if (!line) {
            if (event === 'end') return;
            if (event === 'rows') yield checkPage(runId, parseReply(data.join('\n')));
            event = '';
            data = [];
          } else if (line.startsWith('event:')) {
            event = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            data.push(line.slice(5).replace(/^ /, ''));
          }
        }
      }
    } finally {
      clearTimeout(watchdog);
      connection.abort();
    }
  }
}
