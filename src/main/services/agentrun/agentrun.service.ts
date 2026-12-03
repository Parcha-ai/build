/**
 * Runs a Build chat's turns on an AgentRun server.
 *
 * A chat maps to one AgentRun run: the first message starts it, every later one
 * is `POST /runs/{id}/messages` (a follow-up reopens the same session on the
 * server). Build follows the run's timeline by long-poll and yields the same
 * stream events every other harness does, so the chat view, transcript and queue
 * need nothing special. The server owns durability: a turn survives Build
 * quitting, and the stored cursor picks the timeline up where Build left it.
 */
import type { AgentRunSessionConfig, ChatMessage, Session } from '../../../shared/types';
import { CachedStore } from '../../cached-store';
import { getSessionStoreName } from '../../store-names';
import { AgentRunApiError, type AgentRunClient, type AgentRunRun } from './agentrun-client';
import { agentRunServersService } from './agentrun-servers.service';
import { AGENTRUN_SETTLED_STATUSES, AgentRunTimelineMapper, type AgentRunStreamEvent } from './agentrun-timeline';
import { APP_NAME } from '../../../shared/constants/brand';

const sessionStore = new CachedStore({ name: getSessionStoreName() });

const POLL_WAIT_MS = 20_000;
/** How long a sent message may take to show up on the timeline before Build gives up on the turn. */
const TURN_START_TIMEOUT_MS = 90_000;

export type AgentRunChatEvent =
  | AgentRunStreamEvent
  | { type: 'system'; systemInfo: { tools: string[]; model: string } }
  | { type: 'permission_request'; sessionId: string; requestId: string; toolName: string; toolInput: Record<string, unknown>; approvalMessage?: string }
  | { type: 'message_complete'; message?: ChatMessage; resolvedModel?: string; usage?: { costUsd?: number } }
  | { type: 'error'; error: string; terminalFailure?: boolean };

interface PendingApproval {
  serverId: string;
  runId: string;
  approvalId: string;
}

function resolvedModelFor(config: AgentRunSessionConfig): string {
  return `custom:agentrun/${config.harness}${config.model ? `/${config.model}` : ''}`;
}

class AgentRunService {
  private active = new Map<string, { controller: AbortController; config: AgentRunSessionConfig }>();
  private approvals = new Map<string, PendingApproval>();

  private saveConfig(sessionId: string, patch: Partial<AgentRunSessionConfig>): AgentRunSessionConfig | undefined {
    const session = sessionStore.get(`sessions.${sessionId}`) as Session | undefined;
    if (!session?.agentrunConfig) return undefined;
    const next = { ...session.agentrunConfig, ...patch };
    sessionStore.set(`sessions.${sessionId}.agentrunConfig`, next);
    return next;
  }

  private authFailure(config: AgentRunSessionConfig, error: unknown): string | null {
    if (error instanceof AgentRunApiError && (error.status === 401 || (error.status === 403 && /sign/i.test(error.message)))) {
      agentRunServersService.markSignedOut(config.serverId);
      return `AgentRun (${new URL(config.serverUrl).host}) ended ${APP_NAME}'s sign-in. Sign in again in Settings → AgentRun.`;
    }
    return null;
  }

  async *streamAsChat(sessionId: string, prompt: string, initialConfig: AgentRunSessionConfig): AsyncGenerator<AgentRunChatEvent> {
    let config = initialConfig;
    const resolvedModel = resolvedModelFor(config);
    yield { type: 'system', systemInfo: { tools: [], model: `AgentRun · ${config.harness}${config.model ? ` · ${config.model}` : ''}` } };

    if (!agentRunServersService.credential(config.serverId)) {
      yield { type: 'error', error: `${APP_NAME} isn't signed in to AgentRun at ${new URL(config.serverUrl).host}. Sign in under Settings → AgentRun.`, terminalFailure: true };
      return;
    }
    const client = agentRunServersService.client(config.serverId);
    const controller = new AbortController();
    this.active.get(sessionId)?.controller.abort();
    this.active.set(sessionId, { controller, config });
    const mapper = new AgentRunTimelineMapper();

    try {
      let after = config.cursor;
      let runId = config.runId;
      let newRunNotice = '';

      if (runId) {
        // Anything already on the timeline was shown in an earlier turn: skip past it.
        for (;;) {
          const head = await client.timeline(runId, after, 0, controller.signal);
          mapper.primeSeen(head.rows);
          after = head.next_after;
          if (!head.has_more) break;
        }
        try {
          await client.sendMessage(runId, prompt);
        } catch (error) {
          if (error instanceof AgentRunApiError && error.status === 409) {
            // Failed or cancelled runs can't be continued: carry on in a fresh run of the same agent.
            newRunNotice = 'The previous AgentRun run had ended, so this message started a new run (it does not see the earlier turns).\n\n';
            runId = undefined;
            after = undefined;
          } else {
            throw error;
          }
        }
      }

      if (!runId) {
        const run = await client.createRun(config.agentId, {
          input: { content: prompt },
          ...(config.repo ? { repo: config.repo } : {}),
          labels: { source: 'build-desktop' },
        });
        runId = run.run_id;
        after = undefined;
        config = this.saveConfig(sessionId, { runId, cursor: undefined }) ?? { ...config, runId, cursor: undefined };
        this.active.set(sessionId, { controller, config });
        console.log(`[AgentRun] Started run ${runId} on ${config.serverUrl} for ${sessionId.slice(0, 8)}`);
      }
      if (newRunNotice) yield { type: 'text_delta', content: newRunNotice };

      const baselineUserSeq = mapper.lastUserMessageSeq;
      const sentAt = Date.now();
      let turnStarted = false;
      const raisedApprovals = new Set<string>();

      for (;;) {
        if (controller.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        const page = await client.timeline(runId, after, turnStarted ? POLL_WAIT_MS : 5_000, controller.signal);
        for (const event of mapper.map(page)) yield event;
        after = page.next_after;
        this.saveConfig(sessionId, { cursor: after });

        if (!turnStarted) {
          turnStarted = mapper.lastUserMessageSeq > baselineUserSeq || page.status === 'working' || page.status === 'queued';
          if (!turnStarted && Date.now() - sentAt > TURN_START_TIMEOUT_MS) {
            yield { type: 'error', error: 'AgentRun accepted the message but the run never started working on it.', terminalFailure: true };
            return;
          }
        }
        if (page.has_more) continue;
        if (!turnStarted || !AGENTRUN_SETTLED_STATUSES.has(page.status) || page.state === 'working') continue;

        const run: AgentRunRun = await client.getRun(runId, controller.signal);
        if (page.status === 'input_required' && run.pending?.kind === 'approval' && run.pending.id) {
          const requestId = `agentrun:${runId}:${run.pending.id}`;
          if (!raisedApprovals.has(requestId)) {
            raisedApprovals.add(requestId);
            this.approvals.set(requestId, { serverId: config.serverId, runId, approvalId: run.pending.id });
            let toolInput: Record<string, unknown> = {};
            try { toolInput = JSON.parse(run.pending.args_preview || '{}'); } catch { toolInput = { args: run.pending.args_preview }; }
            yield {
              type: 'permission_request',
              sessionId,
              requestId,
              toolName: run.pending.tool || 'tool',
              toolInput,
              approvalMessage: run.pending.summary || `AgentRun asks to run ${run.pending.tool || 'a tool'}`,
            };
          }
          continue; // the answer moves the run on; keep following
        }
        if (page.status === 'failed') {
          yield { type: 'error', error: run.error?.message || 'The AgentRun run failed.', terminalFailure: true };
          return;
        }
        if (page.status === 'paused' || run.pending?.kind === 'budget') {
          const cap = run.pending?.cap_usd;
          yield { type: 'text_delta', content: `\n\n⏸ AgentRun paused this run at its spend cap${cap != null ? ` ($${cap.toFixed(2)})` : ''}. Raise the cap in the AgentRun console to continue.` };
        }
        yield {
          type: 'message_complete',
          resolvedModel,
          ...(page.status === 'cancelled' ? { message: undefined } : {}),
          ...(mapper.costUsd != null ? { usage: { costUsd: mapper.costUsd } } : {}),
        };
        return;
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        yield { type: 'message_complete', resolvedModel };
        return;
      }
      const message = this.authFailure(config, error) || (error instanceof Error ? error.message : String(error));
      console.error('[AgentRun] Turn failed:', message);
      yield { type: 'error', error: message, terminalFailure: true };
    } finally {
      if (this.active.get(sessionId)?.controller === controller) this.active.delete(sessionId);
    }
  }

  /** Stop the turn (the run stays continuable) and stop following it. */
  cancel(sessionId: string): void {
    const active = this.active.get(sessionId);
    const session = sessionStore.get(`sessions.${sessionId}`) as Session | undefined;
    const config = active?.config ?? session?.agentrunConfig;
    active?.controller.abort();
    if (config?.runId) {
      let client: AgentRunClient | undefined;
      try { client = agentRunServersService.client(config.serverId); } catch { client = undefined; }
      client?.stop(config.runId).catch((error) => console.warn('[AgentRun] Stop failed:', error instanceof Error ? error.message : error));
    }
  }

  /** Answer an approval Build raised for an AgentRun run. Returns false when the request isn't ours. */
  handlePermissionResponse(response: { requestId: string; approved: boolean }): boolean {
    const pending = this.approvals.get(response.requestId);
    if (!pending) return response.requestId.startsWith('agentrun:');
    this.approvals.delete(response.requestId);
    agentRunServersService.client(pending.serverId)
      .answerApproval(pending.runId, pending.approvalId, response.approved ? 'allow' : 'deny')
      .catch((error) => console.error('[AgentRun] Approval answer failed:', error instanceof Error ? error.message : error));
    return true;
  }
}

export const agentRunService = new AgentRunService();
