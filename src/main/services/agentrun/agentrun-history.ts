import { AGENTRUN_RUN_STATUSES, type AgentRunHistoryItem, type AgentRunHistoryPage, type AgentRunHistoryQuery,
  type AgentRunServer, type AgentRunSessionConfig, type Session } from '../../../shared/types';
import { latestIso } from '../../../shared/utils/session-archive';
import { AgentRunApiError, AgentRunProtocolError, type AgentRunClient, type AgentRunRun } from './agentrun-client';
import type { AgentRunServersService } from './agentrun-servers.service';

const ownerRequired = 'Sign in with the owner password in Settings → Connections to browse AgentRun chats.';
const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
const text = (value: unknown) => typeof value === 'string' && value.trim() || undefined;
const statuses = new Set<string>(AGENTRUN_RUN_STATUSES);
const pageSize = 12;

interface Definition { name?: string; harness?: string; model?: string }
interface Agent {
  agent_id: string;
  revision: string | null;
  archived_at?: string | null;
  external?: unknown;
  definition?: Definition;
}

export interface ExistingRun {
  config: AgentRunSessionConfig;
  title: string;
  createdAt?: string;
  lastActivity?: string;
}

function refusal(run: AgentRunRun): string | undefined {
  if (run.kind === 'workflow') return 'Workflow runs cannot take chat messages.';
  if (run.imported_from) return 'Imported history cannot take new messages.';
  if (run.sdk) return 'SDK runs are single tasks.';
  if (run.native) return 'Native jobs cannot take follow-up messages.';
  if (run.cli_learning || run.pane) return 'Continue in the original CLI session.';
  if (run.egress === 'open') return 'Only a server token can continue this run.';
  if (run.archived_at) return 'This run is archived on the server.';
  if (run.status === 'failed' || run.status === 'cancelled') return 'This run has ended and cannot continue.';
  if (run.kind !== 'agentic' || !statuses.has(run.status)) return 'The server did not report a supported chat type and status.';
}

// One request-local cache. Never reuse owner data after a sign-out or machine change.
export class HistoryReader {
  private readonly agents = new Map<string, Promise<Agent>>();
  private readonly revisions = new Map<string, Promise<Awaited<ReturnType<AgentRunClient['agentRevisions']>>>>();

  constructor(private client: AgentRunClient, readonly checkOwner: () => void) {}

  async definition(run: AgentRunRun) {
    const id = run.agent_id;
    if (!this.agents.has(id)) {
      this.agents.set(id, this.client.request<Agent>('GET', `/agents/${encodeURIComponent(id)}`));
    }
    const agent = await this.agents.get(id);
    this.checkOwner();
    if (!agent || agent.agent_id !== id) throw new AgentRunProtocolError('The server returned a different agent.');
    const external = !!agent.external;
    if (agent.archived_at) return { archived: true };
    // The agent may have changed harness since this run. Only use its pinned revision.
    if (!text(run.revision)) return {};
    if (agent.revision === run.revision) return { definition: agent.definition, external };
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const key = JSON.stringify([id, cursor]);
      if (seen.has(key)) throw new AgentRunProtocolError('AgentRun repeated a revision cursor.');
      seen.add(key);
      if (!this.revisions.has(key)) this.revisions.set(key, this.client.agentRevisions(id, cursor));
      const page = await this.revisions.get(key);
      this.checkOwner();
      if (!Array.isArray(page?.revisions)) throw new AgentRunProtocolError('AgentRun returned invalid revisions.');
      const found = page.revisions.find(entry => entry.revision === run.revision);
      if (found) return { definition: found.definition, external };
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    return {};
  }

  async read(id: string, summary?: AgentRunRun & { agent_name?: string }) {
    this.checkOwner();
    if (!validId(id)) throw new AgentRunProtocolError('Invalid AgentRun run ID.');
    const run = await this.client.getRun(id);
    this.checkOwner();
    if (run?.run_id !== id || !validId(run.agent_id) || (summary && summary.agent_id !== run.agent_id)) {
      throw new AgentRunProtocolError('The server returned a different run or agent.');
    }
    const item: AgentRunHistoryItem = {
      runId: id, agentId: run.agent_id, title: text(run.title) ?? text(summary?.title) ?? id,
      agentName: text(summary?.agent_name), status: text(run.status) ?? 'unknown',
      lastActivity: latestIso(run.updated_at, run.last_progress_at, run.ended_at),
      unavailableReason: refusal(run),
    };
    const { archived, definition } = await this.definition(run).catch(error => {
      if (!(error instanceof AgentRunApiError && [404, 410].includes(error.status))) throw error;
      item.unavailableReason ??= 'The agent or its revision is no longer available.';
      return { archived: false, definition: undefined };
    });
    item.agentName ??= text(definition?.name);
    item.harness = text(definition?.harness);
    if (archived) item.unavailableReason ??= 'This agent is archived on the server.';
    if (!item.harness) item.unavailableReason ??= 'The server did not provide the harness for this run’s revision.';
    return { item, model: text(definition?.model), effort: text(run.effort), createdAt: latestIso(run.created_at) };
  }

  async list(query: AgentRunHistoryQuery): Promise<AgentRunHistoryPage> {
    const { status, cursor } = query;
    if ((status !== undefined && !statuses.has(status)) || (cursor !== undefined && typeof cursor !== 'string')) {
      throw new Error('Invalid AgentRun status or cursor.');
    }
    const page = await this.client.listRuns({ status, cursor, limit: pageSize });
    this.checkOwner();
    if (!Array.isArray(page?.runs) || page.runs.length > pageSize ||
        !page.runs.every(run => validId(run?.run_id) && validId(run.agent_id) && text(run.status)) ||
        !(page.next_cursor === null || (text(page.next_cursor) && page.next_cursor !== cursor))) {
      throw new AgentRunProtocolError('AgentRun returned an invalid page of runs.');
    }
    const unique = [...new Map(page.runs.map(run => [run.run_id, run])).values()];
    const runs: AgentRunHistoryItem[] = [];
    // RunSummary omits updated_at and pane. Bound detail reads and preserve server order.
    for (let offset = 0; offset < unique.length; offset += 4) {
      runs.push(...await Promise.all(unique.slice(offset, offset + 4).map(async summary => {
        try {
          return (await this.read(summary.run_id, summary)).item;
        } catch (error) {
          if (!(error instanceof AgentRunApiError && [404, 410].includes(error.status))) throw error;
          return {
            runId: summary.run_id, title: text(summary.title) ?? summary.run_id, agentId: summary.agent_id,
            agentName: text(summary.agent_name), status: summary.status, lastActivity: latestIso(summary.ended_at),
            unavailableReason: 'This run or its agent is no longer available.',
          };
        }
      })));
    }
    return { runs, nextCursor: page.next_cursor };
  }
}

/** Verify a password-owner session on every page and again on open. No mutations on the server. */
export class AgentRunHistory {
  constructor(
    private servers: AgentRunServersService,
    private bind: (server: AgentRunServer, run: ExistingRun) => Session,
  ) {}

  private async owner<T>(id: string, read: (reader: HistoryReader, server: AgentRunServer) => Promise<T>): Promise<T> {
    const server = this.servers.get(id);
    const credential = server && this.servers.credential(id);
    if (!server?.signedIn || server.authKind !== 'session' || credential?.kind !== 'session' || !credential.cookie) {
      throw new Error(ownerRequired);
    }
    const current = () => this.servers.get(id)?.url === server.url && this.servers.credential(id) === credential;
    const check = () => {
      if (!current()) throw new Error('The AgentRun sign-in changed. Refresh the list.');
    };
    const client = this.servers.client(id);
    try {
      const auth = await client.authSession();
      check();
      if (auth.accounts !== true || auth.signed_in !== true) {
        if (auth.signed_in === false) this.servers.markSignedOut(id);
        throw new Error(ownerRequired);
      }
      const result = await read(new HistoryReader(client, check), server);
      check();
      return result;
    } catch (error) {
      if (error instanceof AgentRunApiError) {
        if (error.status === 401) {
          if (current()) this.servers.markSignedOut(id);
          throw new Error(ownerRequired);
        }
        if (error.status === 403) throw new Error('AgentRun refused access. Check the owner sign-in in Settings → Connections.');
        if ([404, 410].includes(error.status)) throw new Error('This run or its agent is no longer available.');
        if (error.status === 429) throw new Error('AgentRun is busy. Try again shortly.');
        throw new Error(`Could not read AgentRun history (HTTP ${error.status}). Try again.`);
      }
      if (error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError')) {
        throw new Error('AgentRun is offline or unreachable. Check the connection and retry.');
      }
      throw error;
    }
  }

  list(serverId: string, query: AgentRunHistoryQuery = {}): Promise<AgentRunHistoryPage> {
    return this.owner(serverId, reader => reader.list(query));
  }

  open(serverId: string, runId: string): Promise<Session> {
    return this.owner(serverId, async (reader, server) => {
      // Re-read the selected ID. Never trust metadata or continuation permission from the renderer.
      const { item, model, effort, createdAt } = await reader.read(runId);
      if (item.unavailableReason || !item.harness) throw new Error(item.unavailableReason || 'Run harness unavailable.');
      reader.checkOwner();
      return this.bind(server, {
        title: item.title, lastActivity: item.lastActivity, createdAt,
        config: { serverId, serverUrl: server.url, runId, agentId: item.agentId, harness: item.harness, model, effort },
      });
    });
  }
}
