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

/** One agent per machine, GitHub repository, harness and model. Chats start independent runs. */
export class AgentRunProjectAgents {
  private readonly pending = new Map<string, Promise<string>>();

  constructor(private readonly servers: AgentRunServersService) {}

  async confirmRoute(input: Pick<AgentRunCreateSessionInput, 'serverId' | 'harness' | 'model' | 'box' | 'payer'>) {
    // IPC inputs and stored capabilities may both be stale. Recheck the live route before any write.
    const server = await this.servers.refresh(input.serverId);
    const credential = this.servers.credential(server.id);
    if (!credential || server.connectionState !== 'connected') {
      throw new Error(server.lastError || `Sign in to ${server.label} first`);
    }
    const harness = server.capabilities?.harnesses.find((h) => h.id === input.harness && h.available);
    if (!harness) throw new Error('This harness is unavailable. Check the AgentRun connection and try again.');
    const { model, box } = input;
    if (!model || !harness.readyModels?.includes(model)) throw new Error(`This model is unavailable for ${harness.label}.`);
    if (!box || (box !== 'runner' && !server.capabilities?.boxes.some((b) => b.id === box && b.available))) {
      throw new Error('This AgentRun sandbox is unavailable.');
    }
    const payer = agentRunPayer(harness, model, box);
    if (!payer) throw new Error('The server did not confirm who pays for this model and sandbox.');
    if (input.payer !== payer) throw new Error('The payer changed. Review the account in New Chat before starting.');
    return { server, harness, model, box, payer };
  }

  async config(input: AgentRunCreateSessionInput): Promise<AgentRunSessionConfig> {
    const repo = normalizeGitHubRepo(input.repo ?? '');
    if (input.repo?.trim() && !repo) throw new Error('Enter a GitHub repository as owner/name.');
    const { server, harness, model, box, payer } = await this.confirmRoute(input);
    const credential = this.servers.credential(server.id);
    if (!credential) throw new Error(`Sign in to ${server.label} first`);

    // The older Settings API also permitted custom instructions and a specific execution place.
    // Never silently reuse those settings for a regular project chat.
    const instructions = input.instructions?.trim() || DEFAULT_INSTRUCTIONS;
    const key = createHash('sha256').update(JSON.stringify([
      server.id, repo, harness.id, model, box, input.instructions?.trim() || undefined,
    ])).digest('hex');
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
    return { serverId: server.id, serverUrl: server.url, agentId, harness: harness.id, model, repo, box, payer };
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
