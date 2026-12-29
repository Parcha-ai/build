import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AgentRunClientTool, AgentRunSessionConfig } from '../../../shared/types/agentrun';
import { AgentRunApiError, AgentRunClient, AgentRunProtocolError } from './agentrun-client';
import type { ToolData } from './tool-readers';
import type { RunStorage } from './run-storage';

type Tool = AgentRunClientTool;
export interface ToolBinding {
  owner: string;
  server: string;
  origin: string;
  chat: string;
  project?: string;
  harness: string;
  agent: string;
  grant: { version: 1; installation_id: string; tools: Tool[] };
}
interface Claim {
  installation_id: string;
  generation: number;
  call_id: string;
  turn: number;
  args_digest: string;
  deadline: number;
}
interface Pending extends Omit<Claim, 'installation_id'> { tool: Tool; arguments: unknown }
type Result = { status: 'denied' | 'unavailable' | 'outcome_unknown' } | ToolData;
export interface ToolJournal {
  binding: ToolBinding;
  attempted: Record<string, number>;
  saved?: { run: string; scope?: string; body: Claim & { result: Result } };
  revoked?: boolean;
}
export interface ToolReader {
  scope?: string;
  valid(): boolean;
  read(): Promise<Result>;
  cleanup(): void;
}
export interface ToolHost {
  current(): boolean;
  prepare(tool: Tool, signal: AbortSignal, deadline?: number): Promise<ToolReader | undefined>;
  approve(tool: Tool, deadline: number, signal: AbortSignal, result: ToolData): Promise<boolean | undefined>;
}

export function validateTools(tools: Tool[], client: AgentRunClient, offered: string[] | undefined, harness: string) {
  if (!client.toolOwner || !offered?.includes(harness) || !Array.isArray(tools) || !tools.length
      || new Set(tools).size !== tools.length || !tools.every(t => t === 'preview_snapshot' || t === 'captain_status')) {
    throw new Error('These Build tools require a supported harness and an owner signed in over HTTPS or a loopback connection. Review New Chat.');
  }
}

export function bindTools(chat: string, project: string | undefined, config: AgentRunSessionConfig, client: AgentRunClient): ToolJournal {
  const tools = config.clientTools;
  if (!tools || config.runId || !client.toolOwner || config.serverUrl !== client.baseUrl || (tools.includes('captain_status') && !project)) {
    throw new Error('Build tools need a new chat in the selected scope.');
  }
  return { binding: {
    owner: client.toolOwner, server: config.serverId, origin: config.serverUrl, chat, project, harness: config.harness,
    agent: config.agentId, grant: { version: 1, installation_id: randomUUID(), tools: [...tools] },
  }, attempted: {} };
}

export function matchesTools(b: ToolBinding, client: AgentRunClient, chat: string, project: string | undefined, config: AgentRunSessionConfig) {
  return client.toolOwner === b.owner && client.baseUrl === b.origin && b.origin === config.serverUrl && b.server === config.serverId
    && chat === b.chat && project === b.project && config.agentId === b.agent && config.harness === b.harness
    && JSON.stringify(b.grant.tools) === JSON.stringify(config.clientTools);
}

const emptyDigest = createHash('sha256').update('{}').digest('hex');
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const pathFor = (id: string) => '/runs/' + encodeURIComponent(id) + '/client-tools/';
const transient = (e: unknown) => e instanceof AgentRunApiError ? e.status === 429 || e.status >= 500
  : e instanceof TypeError || e instanceof AgentRunProtocolError || (e instanceof Error && e.name === 'TimeoutError');

export async function revokeTools(client: AgentRunClient, storage: RunStorage) {
  const record = storage.readTools();
  if (!record || record.revoked) return;
  storage.saveTools({ ...record, revoked: true, saved: undefined });
  const journal = storage.readJournal();
  const run = journal?.runId;
  const { owner, origin, grant } = record.binding;
  if (run && journal?.toolInstallation === grant.installation_id && client.toolOwner === owner && client.baseUrl === origin) {
    // Local revocation is final even if the remote lease has to time out.
    await client.request('POST', pathFor(run) + 'revoke', { installation_id: grant.installation_id }, { timeoutMs: 3000 }).catch(() => undefined);
  }
}

/** One worker per chat. A long poll or a human decision must never delay lease renewal. */
export class ClientTools {
  private controller = new AbortController();
  private generation = 0;
  leaseLost = false;
  private expires = 0;
  private expiryTimer?: NodeJS.Timeout;
  private readonly path: string;
  private readonly installation: string;
  private readonly signal = this.controller.signal;

  constructor(private client: AgentRunClient, private storage: RunStorage, private journal: ToolJournal,
    private run: string, private host: ToolHost) {
    this.path = pathFor(run);
    this.installation = journal.binding.grant.installation_id;
  }

  close() {
    this.controller.abort();
    clearTimeout(this.expiryTimer);
  }

  private valid() {
    const { owner, origin } = this.journal.binding;
    return !this.signal.aborted && !this.journal.revoked && this.client.toolOwner === owner && this.client.baseUrl === origin
      && (!this.generation || Date.now() < this.expires) && this.host.current();
  }

  private save() {
    this.signal.throwIfAborted();
    this.storage.saveTools(this.journal);
  }

  async start() {
    try {
      if (!this.valid()) return;
      await this.renew();
      void this.heartbeat().catch(() => this.close());
      const saved = this.journal.saved;
      if (saved) {
        // A saved approval can survive sleep. A replacement tab, even at
        // the same URL, cannot inherit a previous viewport approval.
        const { result } = saved.body;
        const reader = result.status === 'ok' ? await this.host.prepare('snapshot' in result ? 'preview_snapshot' : 'captain_status', this.signal) : undefined;
        try {
          await this.submit(() => !!reader?.valid() && saved.scope === reader.scope);
        } finally {
          reader?.cleanup();
        }
      }
      while (this.valid()) {
        const { calls } = await this.retry(() => this.client.request<{ calls: Pending[] }>('GET', this.path + 'pending', undefined, {
          installation: this.installation, signal: this.signal, timeoutMs: 20000,
          query: { generation: this.generation, wait_ms: 15000 },
        }));
        if (!Array.isArray(calls) || calls.length > 32) return;
        for (const call of calls) {
          if (!this.valid()) return;
          await this.handle(call);
        }
        await sleep(100, undefined, { signal: this.signal });
      }
    } catch {
      // Fail closed. Neither callback data nor installation IDs belong in logs.
    } finally {
      this.close();
    }
  }

  private async retry<T>(request: () => Promise<T>, signal = this.signal): Promise<T> {
    let delay = 250;
    while (this.valid() && !signal.aborted) {
      try { return await request(); } catch (e) {
        if (!transient(e)) throw e;
        await sleep(delay, undefined, { signal });
        delay = Math.min(delay * 2, 2000);
      }
    }
    throw new Error('Client tool scope expired.');
  }

  private async heartbeat() {
    while (this.valid()) {
      await sleep(10000, undefined, { signal: this.signal });
      await this.renew();
    }
  }

  private async renew() {
    const lease = await this.retry(() => this.client.request<{ generation: number; expires_at: number }>(
      'POST', this.path + 'lease', { installation_id: this.installation }, { signal: this.signal, timeoutMs: 5000 }));
    if (this.generation && positive(lease.generation) && lease.generation > this.generation) this.leaseLost = true;
    if (!this.valid() || Object.keys(lease).length !== 2 || !positive(lease.generation) || !positive(lease.expires_at) || lease.expires_at <= Date.now()
        || (this.generation && lease.generation !== this.generation)) throw new Error('Invalid lease.');
    this.generation = lease.generation;
    this.expires = lease.expires_at;
    clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(() => { this.leaseLost = true; this.close(); }, Math.min(this.expires - Date.now(), 30000));
  }

  private async handle(call: Pending) {
    const { tool, generation, turn, call_id, args_digest, deadline } = call;
    const now = Date.now();
    if (Object.keys(call).length !== 7 || !this.journal.binding.grant.tools.includes(tool) || generation !== this.generation || !positive(turn)
        || typeof call_id !== 'string' || !/^[a-f0-9]{64}$/.test(call_id) || args_digest !== emptyDigest
        || JSON.stringify(call.arguments) !== '{}' || !positive(deadline) || deadline <= now || deadline > now + 60000
        || this.journal.attempted[call_id]) return;
    const claim = { installation_id: this.installation, generation, turn, call_id, args_digest, deadline };
    for (const [id, until] of Object.entries(this.journal.attempted)) if (until <= now) delete this.journal.attempted[id];
    // Persist even an uncertain claim. Neither a duplicate page nor a restart may repeat it.
    this.journal.attempted[call_id] = deadline;
    this.save();
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(deadline - now)]);
    const reply = await this.client.request<{ state: string }>('POST', this.path + 'claim', claim, { signal, timeoutMs: 5000 });
    if (reply?.state !== 'claimed' || Object.keys(reply).length !== 1 || !this.valid() || signal.aborted || Date.now() >= deadline) return;
    // After the wire deadline a claimed call can only become outcome_unknown.
    // Leave a small delivery budget for an explicit unavailable response.
    const reviewBy = deadline - Math.min(500, Math.ceil((deadline - Date.now()) / 10));
    const invalidated = new AbortController();
    const permission = AbortSignal.any([signal, invalidated.signal]);
    const timeout = setTimeout(() => invalidated.abort(), Math.max(0, reviewBy - Date.now()));
    let reader: ToolReader | undefined;
    let monitor: NodeJS.Timeout | undefined;
    const live = () => this.valid() && !permission.aborted && Date.now() < deadline && !!reader?.valid();
    const reviewing = () => Date.now() < reviewBy && live();
    let result: Result = { status: 'unavailable' };
    try {
      reader = await this.host.prepare(tool, permission, reviewBy);
      if (reader && reviewing()) {
        monitor = setInterval(() => {
          if (!live()) invalidated.abort();
        }, 100);
        // A stalled webview must not consume the time reserved for delivery.
        const cancelled = new Promise<undefined>(resolve => {
          permission.addEventListener('abort', () => resolve(undefined), { once: true });
        });
        const data = await Promise.race([reader.read(), cancelled]);
        if (reviewing() && data?.status === 'ok') {
          const accepted = await this.host.approve(tool, reviewBy, permission, data);
          if (reviewing() && accepted !== undefined) result = accepted ? data : { status: 'denied' };
        }
      }
      if (!this.valid() || signal.aborted || Date.now() >= deadline) return;
      // Approved bytes may still be retried during the delivery budget.
      clearTimeout(timeout);
      this.journal.saved = { run: this.run, scope: result.status === 'ok' ? reader?.scope : undefined, body: { ...claim, result } };
      this.save();
      await this.submit(live);
    } finally {
      clearTimeout(timeout);
      clearInterval(monitor);
      invalidated.abort();
      reader?.cleanup();
    }
  }

  private async submit(scope: () => boolean) {
    if (!this.journal.saved) return;
    const { body, run } = this.journal.saved;
    try {
      if (run !== this.run || body.generation !== this.generation || body.installation_id !== this.installation
          || body.deadline <= Date.now() || (body.result.status === 'ok' && !scope())) return;
      const signal = AbortSignal.any([this.signal, AbortSignal.timeout(Math.max(0, body.deadline - Date.now()))]);
      await this.retry(async () => {
        if (Date.now() >= body.deadline || (body.result.status === 'ok' && !scope())) return;
        const response = await this.client.request<{ state: string }>('POST', this.path + 'result', body, { signal, timeoutMs: 5000 });
        if (response?.state !== 'completed') throw new AgentRunProtocolError('Missing acknowledgement.');
      }, signal);
    } catch (error) {
      // Expiry ends this call. A healthy lease can still serve the next one.
      if (this.signal.aborted || Date.now() < body.deadline) throw error;
    } finally {
      if (!this.signal.aborted) {
        delete this.journal.saved;
        this.save();
      }
    }
  }
}
