import { validateTools } from './client-tools';
import { createHash } from 'node:crypto';
import { APP_NAME } from '../../../shared/constants/brand';
import type { AgentRunCreateSessionInput, AgentRunSessionConfig } from '../../../shared/types/agentrun';
import { agentRunPayer } from '../../../shared/utils/agentrun-payer';
import { normalizeGitHubRepo } from '../../../shared/utils/agentrun-project';
import { AgentRunServersService, agentRunServersService } from './agentrun-servers.service';

const DEFAULT_INSTRUCTIONS = [
  `You are a software engineering agent started from ${APP_NAME}, a desktop IDE.`,
  'Work carefully, explain what you change, and keep answers concise.',
].join(' ');

type Selection = Pick<AgentRunCreateSessionInput, 'serverId' | 'harness' | 'model' | 'box' | 'payer' | 'clientTools'>;
const digest = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const agentKey = (input: AgentRunCreateSessionInput) => digest([
  input.serverId, normalizeGitHubRepo(input.repo ?? ''), input.harness, input.model, input.box, input.instructions?.trim() || undefined,
]);
const billingKey = (input: Selection, agentId: string) =>
  digest([input.serverId, agentId, input.harness, input.model, input.box]);

/** One agent per machine, GitHub repository, harness and model. Chats start independent runs. */
export class AgentRunProjectAgents {
  private readonly pending = new Map<string, Promise<string>>();

  constructor(private readonly servers: AgentRunServersService) {}

  billingConfirmed(input: AgentRunCreateSessionInput): boolean {
    const saved = this.servers.agent(input.serverId, agentKey(input));
    return !!saved?.bound && this.servers.billingConfirmed(input.serverId, billingKey(input, saved.id));
  }

  async confirmRoute(input: Selection & { agentId?: string; serverUrl?: string }) {
    // IPC inputs and stored capabilities may both be stale. Recheck the live route before any write.
    const server = await this.servers.refresh(input.serverId);
    const credential = this.servers.credential(server.id);
    if (!credential || server.connectionState !== 'connected') {
      throw new Error(server.lastError || `Sign in to ${server.label} first`);
    }
    if ('agentId' in input && (!input.agentId || input.serverUrl !== server.url)) {
      throw new Error('The AgentRun connection changed. Review billing in New Chat.');
    }
    const harness = server.capabilities?.harnesses.find((h) => h.id === input.harness && h.available);
    if (!harness) throw new Error('This harness is unavailable. Check the AgentRun connection and try again.');
    if (input.clientTools !== undefined) {
      validateTools(input.clientTools, this.servers.client(server.id), server.capabilities?.clientToolHarnesses, harness.id);
    }
    const { model, box } = input;
    if (!model || !harness.readyModels?.includes(model)) throw new Error(`This model is unavailable for ${harness.label}.`);
    if (!box || (box !== 'runner' && !server.capabilities?.boxes.some((b) => b.id === box && b.available))) {
      throw new Error('This AgentRun sandbox is unavailable.');
    }
    const payer = agentRunPayer(harness, model, box);
    if (input.payer !== payer) throw new Error('The payer changed. Review the account in New Chat before starting.');
    if (!payer && harness.payers?.some(p => p.model === model && p.box === box)) {
      throw new Error('The server reported conflicting or unsupported payer information. Check the account before starting.');
    }
    // A first send (including a restored draft) must match the actual server-issued agent ID.
    if (!payer && input.agentId && !this.servers.billingConfirmed(server.id, billingKey(input, input.agentId))) {
      throw new Error('Review the billing warning in New Chat before starting.');
    }
    return { server, harness, model, box, payer };
  }

  async config(input: AgentRunCreateSessionInput): Promise<AgentRunSessionConfig> {
    const repo = normalizeGitHubRepo(input.repo ?? '');
    if (input.repo?.trim() && !repo) throw new Error('Enter a GitHub repository as owner/name.');
    const { server, harness, model, box, payer } = await this.confirmRoute(input);
    const accepted = input.confirmUnknownPayer === true;
    if (!payer && !accepted && !this.billingConfirmed(input)) {
      throw new Error('Confirm the billing warning before starting this chat.');
    }
    const credential = this.servers.credential(server.id);
    if (!credential) throw new Error(`Sign in to ${server.label} first`);

    // The older Settings API also permitted custom instructions and a specific execution place.
    // Never silently reuse those settings for a regular project chat.
    const instructions = input.instructions?.trim() || DEFAULT_INSTRUCTIONS;
    const key = agentKey(input);
    let pending = this.pending.get(key);
    if (!pending) {
      const definition = {
        name: `Build · ${repo || 'Chat'} · ${harness.label} · ${model || 'default'}`.slice(0, 120),
        description: `Created from ${APP_NAME}`,
        instructions,
        harness: harness.id,
        ...(model ? { model } : {}),
        ...(repo ? { checkout: 'repository' } : {}),
        place: box === 'runner' ? { mode: 'runner' } : { mode: 'sandbox', box },
      };
      pending = this.resolve(server.id, key, definition, repo).finally(() => this.pending.delete(key));
      this.pending.set(key, pending);
    }
    const agentId = await pending;
    if (!this.servers.get(server.id) || this.servers.credential(server.id) !== credential) {
      throw new Error('The AgentRun connection changed. Open a new chat to try again.');
    }
    if (!payer) {
      const confirmation = billingKey(input, agentId);
      if (accepted) this.servers.rememberBilling(server.id, confirmation);
      else if (!this.servers.billingConfirmed(server.id, confirmation)) throw new Error('The AgentRun agent changed. Review billing in New Chat.');
    }
    return { serverId: server.id, serverUrl: server.url, agentId, harness: harness.id, model, repo, box, payer, ...(input.clientTools ? { clientTools: input.clientTools } : {}) };
  }

  private async resolve(serverId: string, key: string, definition: Record<string, unknown>, repo?: string): Promise<string> {
    const client = this.servers.client(serverId);
    const saved = this.servers.agent(serverId, key);
    if (saved?.bound) return saved.id;
    let agentId = saved?.id;
    if (!agentId) {
      const agent = await client.request<{ agent_id?: string; id?: string }>(
        'POST', '/agents', { definition, note: `Created from ${APP_NAME}` }, { idempotencyKey: `build-agent-${key}` },
      );
      agentId = agent.agent_id || agent.id;
      if (!agentId) throw new Error('AgentRun created the agent but returned no id');
      // A failed binding can be retried without making another agent, even after restart.
      this.servers.rememberAgent(serverId, key, agentId, !repo);
    }
    if (repo) {
      // AgentRun v2 run-repo.ts derives bindings from *all* GitHub triggers, even disabled ones.
      // Never subscribe to real events. The target cap is required even for disabled triggers
      // and does not apply to manually started runs.
      await client.request('POST', '/triggers', {
        name: `Build repository · ${repo.slice(0, 64)} · ${key.slice(0, 12)}`,
        enabled: false,
        source: {
          kind: 'github',
          accept: [{ event: 'build_manual', where: [{ pointer: '/repository/full_name', in: [repo] }] }],
        },
        target: { kind: 'start_run', agent_id: agentId, input: { content: repo }, max_cost_usd: 0.01 },
      }, { idempotencyKey: `build-repo-${key}` });
      this.servers.rememberAgent(serverId, key, agentId, true);
    }
    return agentId;
  }
}

export const agentRunProjectAgents = new AgentRunProjectAgents(agentRunServersService);
