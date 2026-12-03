/**
 * Minimal HTTP client for an AgentRun server (contract `agentrun.v2/0`).
 *
 * Two credentials:
 * - `session`: the owner's sign-in cookie from `POST /v2/auth/sign-in`. The server
 *   treats cookie writes as page writes, so every non-GET carries `Origin` set to
 *   the server's own origin and a JSON body (agentrun serve: page.ts `fromPage`).
 *   This is the only credential that may answer approvals.
 * - `bearer`: an `ar_key_…` API key, for everything but approvals and live views.
 */
import { randomUUID } from 'node:crypto';
import type { AgentRunCapabilitiesSummary } from '../../../shared/types/agentrun';

export type AgentRunCredential = { kind: 'session'; cookie: string } | { kind: 'bearer'; token: string };

export class AgentRunApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'AgentRunApiError';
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

export interface AgentRunRun {
  run_id: string;
  agent_id: string;
  status: string;
  state: string;
  title?: string;
  error?: { code?: string; message?: string } | null;
  result?: { text?: string; output?: unknown } | null;
  cost?: { usd?: number | null; basis?: string };
  pending?: AgentRunRunPending | null;
  console_url?: string;
}

export interface AgentRunTimelineRow {
  id: string;
  kind: string;
  seq: number;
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

function summarizeCapabilities(raw: Record<string, unknown>): AgentRunCapabilitiesSummary {
  const server = (raw.server || {}) as Record<string, unknown>;
  const places = (raw.places || {}) as Record<string, unknown>;
  const models = (raw.models || {}) as Record<string, unknown>;
  const harnesses = Array.isArray(raw.harnesses) ? raw.harnesses as Array<Record<string, unknown>> : [];
  const boxes = Array.isArray(places.boxes) ? places.boxes as Array<Record<string, unknown>> : [];
  const defaultPlace = (places.default_place || {}) as Record<string, unknown>;
  return {
    contract: String(raw.contract || ''),
    backend: String(raw.backend || 'local'),
    serverName: typeof server.name === 'string' ? server.name : undefined,
    serverVersion: typeof server.version === 'string' ? server.version : undefined,
    harnesses: harnesses.map((h) => ({
      id: String(h.id),
      label: String(h.label || h.id),
      available: h.available !== false,
      reason: typeof h.reason === 'string' ? h.reason : undefined,
      steer: h.steer === true,
      defaultModel: typeof h.default_model === 'string' ? h.default_model : undefined,
      models: Array.isArray(h.models) ? h.models.map(String) : [],
    })),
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

export class AgentRunClient {
  constructor(readonly baseUrl: string, private credential?: AgentRunCredential) {}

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

  async request<T>(method: string, path: string, body?: unknown, options?: { signal?: AbortSignal; timeoutMs?: number; idempotencyKey?: string; query?: Record<string, string | number | undefined> }): Promise<T> {
    const url = new URL(`${this.baseUrl}/v2${path}`);
    for (const [key, value] of Object.entries(options?.query || {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const extra: Record<string, string> = {};
    if (body !== undefined) extra['content-type'] = 'application/json';
    if (options?.idempotencyKey) extra['idempotency-key'] = options.idempotencyKey;
    const timeout = AbortSignal.timeout(options?.timeoutMs ?? 30_000);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const response = await fetch(url, {
      method,
      headers: this.headers(method, extra),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
      redirect: 'manual',
    });
    const text = await response.text();
    let json: unknown = undefined;
    try { json = text ? JSON.parse(text) : undefined; } catch { /* not JSON */ }
    if (!response.ok) {
      const error = (json as { error?: { code?: string; message?: string; retry_after_ms?: number } } | undefined)?.error;
      throw new AgentRunApiError(
        response.status,
        error?.code || `http_${response.status}`,
        error?.message || `AgentRun answered ${response.status}${text && !error ? `: ${text.slice(0, 200)}` : ''}`,
        error?.retry_after_ms,
      );
    }
    return json as T;
  }

  async capabilities(): Promise<AgentRunCapabilitiesSummary> {
    const raw = await this.request<Record<string, unknown>>('GET', '/capabilities', undefined, { timeoutMs: 15_000 });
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

  createRun(agentId: string, body: Record<string, unknown>): Promise<AgentRunRun> {
    return this.request('POST', `/agents/${encodeURIComponent(agentId)}/runs`, body, { idempotencyKey: randomUUID() });
  }

  getRun(runId: string, signal?: AbortSignal): Promise<AgentRunRun> {
    return this.request('GET', `/runs/${encodeURIComponent(runId)}`, undefined, { signal });
  }

  sendMessage(runId: string, content: string): Promise<{ kind?: string }> {
    return this.request('POST', `/runs/${encodeURIComponent(runId)}/messages`, { content }, { idempotencyKey: randomUUID() });
  }

  stop(runId: string): Promise<unknown> {
    return this.request('POST', `/runs/${encodeURIComponent(runId)}/stop`, {});
  }

  answerApproval(runId: string, approvalId: string, decision: 'allow' | 'deny', note?: string): Promise<unknown> {
    return this.request('POST', `/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(approvalId)}`, { decision, ...(note ? { note } : {}) });
  }

  /** Long-poll the timeline: returns as soon as anything changed after `after`, or after `waitMs`. */
  timeline(runId: string, after: number | undefined, waitMs: number, signal?: AbortSignal): Promise<AgentRunTimelinePage> {
    return this.request('GET', `/runs/${encodeURIComponent(runId)}/timeline`, undefined, {
      signal,
      timeoutMs: waitMs + 20_000,
      query: { after, wait_ms: waitMs, calls: 'whole' },
    });
  }
}
